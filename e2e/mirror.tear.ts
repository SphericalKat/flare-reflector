import { choice, expect, host, test, type Choice } from "@anomaly/tear/mbt";
import { Miniflare } from "../worker/node_modules/miniflare/dist/src/index.js";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

// Cross-tier model: tear mutates a real upstream Arch tree on disk, the real Go syncer seeds it
// into Miniflare R2, and the real Worker must serve exactly what the filesystem says.
// The oracle is the filesystem (readFileSync follows symlinks), not a re-implementation.

const repoRoot = resolve(import.meta.dir, "..");
const workerDir = join(repoRoot, "worker");
const bundlePath = join(workerDir, ".cloudflare/output/v1/workers/default/bundle/index.js");
const SYNTHETIC_CACHE_HOST = "https://internal.flare-reflector/";

type Repo = "core" | "extra";
type Act =
  | { op: "addPkg"; repo: Repo; name: string; ver: number }
  | { op: "removePkg"; name: string }
  | { op: "unlinkFromRepo"; repo: Repo; name: string }
  | { op: "aliasLatest" }
  | { op: "realRepoFile"; repo: Repo }
  | { op: "newIso"; date: string }
  | { op: "removeIso"; date: string };

interface Snap {
  wrongFile: string[];
  removedStillServed: string[];
  phantomDir: string[];
  missingDirEntry: string[];
}

interface Rig {
  mf: Miniflare;
  url: string;
  bucket: Awaited<ReturnType<Miniflare["getR2Bucket"]>>;
  s3: ReturnType<typeof Bun.serve>;
  binary: string;
  tmp: string;
}

let rigPromise: Promise<Rig> | undefined;

interface App {
  rig: Rig;
  root: string;
  clock: number;
  seenFiles: Set<string>;
  seenDirs: Set<string>;
  seenMetaKeys: Set<string>;
}

const mirror = host<App, Act, { exitCode: number; stderr: string }, Snap>({
  async open() {
    const rig = await (rigPromise ??= startRig());
    await resetRig(rig);
    const root = mkdtempSync(join(rig.tmp, "upstream-"));
    const app: App = { rig, root, clock: 1_800_000_000, seenFiles: new Set(), seenDirs: new Set(), seenMetaKeys: new Set() };
    writeUpstream(app, "lastupdate", `${app.clock}\n`);
    const seeded = await runSeed(app);
    if (seeded.exitCode !== 0) throw new Error(`initial seed failed: ${seeded.stderr}`);
    await purgeMetaCache(app);
    return app;
  },
  async act(app, a) {
    mutateUpstream(app, a);
    app.clock += 100;
    writeUpstream(app, "lastupdate", `${app.clock}\n`);
    const res = await runSeed(app);
    await purgeMetaCache(app);
    return res;
  },
  observe: (app) => verifyServed(app),
  close(app) {
    rmSync(app.root, { recursive: true, force: true });
  },
});

export default test<Act, undefined, { mirror: typeof mirror }>({
  id: "mirror-serves-upstream",
  maxSteps: 8,
  hosts: { mirror },
  choices(w): Choice<Act>[] {
    const out: Choice<Act>[] = [];
    for (const repo of ["core", "extra"] as const) {
      for (const name of ["a", "b"]) {
        for (const ver of [1, 2]) out.push(choice<Act>({ op: "addPkg", repo, name, ver }));
      }
      out.push(choice<Act>({ op: "realRepoFile", repo }, 1));
      for (const name of ["a", "b"]) out.push(choice<Act>({ op: "unlinkFromRepo", repo, name }));
    }
    for (const name of ["a", "b"]) out.push(choice<Act>({ op: "removePkg", name }, 2));
    if (existsSync(join(w.apps.mirror.root, "iso/latest"))) out.push(choice<Act>({ op: "aliasLatest" }));
    for (const date of ["2026.10.01", "2026.11.01", "2026.12.01"]) {
      out.push(choice<Act>({ op: "newIso", date }, 2));
      // Arch rotates out old ISOs; it never deletes the folder iso/latest points to.
      if (date !== latestIso(w.apps.mirror)) out.push(choice<Act>({ op: "removeIso", date }, 2));
    }
    return out;
  },
  act(w, a) {
    w.hosts.mirror.send(a);
  },
  reply(_w, _sent, reply) {
    const r = reply as { exitCode: number; stderr: string };
    expect(r.exitCode, "sync-succeeds").toEqual(0);
  },
  check(w) {
    const s = w.snapshots.mirror;
    expect(s.wrongFile, "file-served-as-upstream").toEqual([]);
    expect(s.removedStillServed, "removed-file-404").toEqual([]);
    expect(s.phantomDir, "removed-dir-404").toEqual([]);
    expect(s.missingDirEntry, "dir-lists-upstream-entries").toEqual([]);
  },
});

// --- Upstream tree mutations ---

function mutateUpstream(app: App, a: Act): void {
  switch (a.op) {
    case "addPkg": {
      const file = `${a.name}-${a.ver}-1-x86_64.pkg.tar.zst`;
      ensureRepoDb(app, a.repo);
      writeUpstream(app, `pool/packages/${file}`, `pkg ${a.name} v${a.ver}\n`);
      linkUpstream(app, `${a.repo}/os/x86_64/${file}`, `../../../pool/packages/${file}`);
      return;
    }
    case "removePkg":
      for (const dir of ["pool/packages", "core/os/x86_64", "extra/os/x86_64"]) {
        const full = join(app.root, dir);
        if (!existsSync(full)) continue;
        for (const f of readdirSync(full)) {
          if (f.startsWith(`${a.name}-`)) rmSync(join(full, f), { force: true });
        }
      }
      return;
    case "unlinkFromRepo": {
      const full = join(app.root, `${a.repo}/os/x86_64`);
      if (!existsSync(full)) return;
      for (const f of readdirSync(full)) {
        if (f.startsWith(`${a.name}-`)) rmSync(join(full, f), { force: true });
      }
      return;
    }
    case "aliasLatest":
      linkUpstream(app, "iso/current", "latest");
      return;
    case "realRepoFile":
      ensureRepoDb(app, a.repo);
      writeUpstream(app, `${a.repo}/os/x86_64/r-9-1-x86_64.pkg.tar.zst`, `real file in ${a.repo}\n`);
      return;
    case "newIso": {
      const iso = `archlinux-${a.date}-x86_64.iso`;
      writeUpstream(app, `iso/${a.date}/${iso}`, `iso ${a.date}\n`);
      linkUpstream(app, `iso/${a.date}/archlinux-x86_64.iso`, iso);
      linkUpstream(app, "iso/latest", a.date);
      return;
    }
    case "removeIso":
      rmSync(join(app.root, "iso", a.date), { recursive: true, force: true });
      return;
  }
}

function latestIso(app: App): string | null {
  try {
    return readlinkSync(join(app.root, "iso/latest"));
  } catch {
    return null;
  }
}

// Every real Arch repo dir holds its database as a regular file plus a <repo>.db symlink.
function ensureRepoDb(app: App, repo: Repo): void {
  if (existsSync(join(app.root, `${repo}/os/x86_64/${repo}.db.tar.gz`))) return;
  writeUpstream(app, `${repo}/os/x86_64/${repo}.db.tar.gz`, `${repo} db\n`);
  linkUpstream(app, `${repo}/os/x86_64/${repo}.db`, `${repo}.db.tar.gz`);
}

function writeUpstream(app: App, rel: string, body: string): void {
  const full = join(app.root, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, body);
  // The syncer diffs by size + mtime seconds; give every write a distinct, deterministic mtime.
  utimesSync(full, app.clock, app.clock);
}

function linkUpstream(app: App, rel: string, target: string): void {
  const full = join(app.root, rel);
  mkdirSync(dirname(full), { recursive: true });
  rmSync(full, { force: true });
  symlinkSync(target, full);
}

// --- Oracle: walk the upstream tree and compare with what the Worker serves ---

interface Upstream {
  files: Map<string, string | null>; // null = dangling symlink
  dirs: Map<string, string[]>; // expected listing names (dirs end with "/")
}

function walkUpstream(root: string): Upstream {
  const up: Upstream = { files: new Map(), dirs: new Map() };
  const visit = (rel: string): boolean => {
    const names: string[] = [];
    for (const name of readdirSync(join(root, rel)).sort()) {
      const childRel = rel ? `${rel}/${name}` : name;
      const full = join(root, childRel);
      const isLink = lstatSync(full).isSymbolicLink();
      let st: ReturnType<typeof statSync> | undefined;
      try {
        st = statSync(full);
      } catch {
        st = undefined;
      }
      if (!st) {
        up.files.set(childRel, null);
        names.push(name);
      } else if (st.isDirectory()) {
        if (visit(childRel) || isLink) names.push(`${name}/`);
      } else {
        up.files.set(childRel, readFileSync(full, "utf8"));
        names.push(name);
      }
    }
    if (names.length > 0) up.dirs.set(rel, names);
    return names.length > 0;
  };
  visit("");
  return up;
}

// The Worker maps any <repo>/os/x86_64/<pkg> to pool/packages/<pkg> without checking repo
// membership, so it keeps serving a package under a repo that dropped it while pool/ still has it.
function servedFromPoolByDesign(app: App, rel: string): boolean {
  const m = /^[^/]+\/os\/x86_64\/([^/]+\.pkg\.tar\.[^/]+)$/.exec(rel);
  return m !== null && existsSync(join(app.root, "pool/packages", m[1]!));
}

async function verifyServed(app: App): Promise<Snap> {
  const snap: Snap = { wrongFile: [], removedStillServed: [], phantomDir: [], missingDirEntry: [] };
  const up = walkUpstream(app.root);
  const get = (rel: string, method = "GET") =>
    app.rig.mf.dispatchFetch(`${app.rig.url}/archlinux/${rel}`, { method, redirect: "manual" });

  for (const [rel, body] of up.files) {
    app.seenFiles.add(rel);
    const res = await get(rel);
    const text = await res.text();
    if (body === null) {
      if (res.status !== 404) snap.wrongFile.push(`${rel}: dangling upstream, got ${res.status}`);
    } else if (res.status !== 200 || text !== body) {
      snap.wrongFile.push(`${rel}: want 200 ${JSON.stringify(body)}, got ${res.status} ${JSON.stringify(text.slice(0, 60))}`);
    }
  }
  for (const rel of app.seenFiles) {
    if (up.files.has(rel) || servedFromPoolByDesign(app, rel)) continue;
    // HEAD skips the Worker's immutable edge cache, which by design outlives upstream deletes.
    const res = await get(rel, "HEAD");
    if (res.status !== 404) snap.removedStillServed.push(`${rel}: got ${res.status}`);
  }

  for (const [rel, names] of up.dirs) {
    app.seenDirs.add(rel);
    const res = await get(rel ? `${rel}/` : "");
    const html = await res.text();
    const listed = new Set([...html.matchAll(/<a href="[^"]*">([^<]*)<\/a>/g)].map((m) => m[1]));
    const missing = names.filter((n) => !listed.has(n));
    if (res.status !== 200 || missing.length > 0) {
      snap.missingDirEntry.push(`${rel}/: status ${res.status}, missing ${JSON.stringify(missing)}`);
    }
  }
  for (const rel of app.seenDirs) {
    if (up.dirs.has(rel) || existsSync(join(app.root, rel))) continue;
    const res = await get(`${rel}/`);
    const html = await res.text();
    if (res.status !== 404) {
      const listed = [...html.matchAll(/<a href="[^"]*">([^<]*)<\/a>/g)].map((m) => m[1]).filter((n) => n !== "../");
      snap.phantomDir.push(`${rel}/: got ${res.status} listing ${JSON.stringify(listed)}`);
    }
  }
  return snap;
}

// --- Rig: Go syncer binary, Miniflare (workerd + R2), and an S3 bridge into its R2 ---

async function runSeed(app: App): Promise<{ exitCode: number; stderr: string }> {
  const proc = Bun.spawn([app.rig.binary, "seed", "--source", app.root, "--concurrency", "4"], {
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      R2_ENDPOINT: `http://127.0.0.1:${app.rig.s3.port}`,
      R2_BUCKET: "flare-reflector",
      R2_ACCESS_KEY_ID: "tear",
      R2_SECRET_ACCESS_KEY: "tear",
    },
  });
  const [exitCode, , stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { exitCode, stderr: exitCode === 0 ? "" : stderr.slice(-400) };
}

// The Worker caches _meta/*.json for 300 s by design; purge it so each check sees this sync's metadata.
// Keys the sync just deleted count too, or their cached copies would outlive them.
async function purgeMetaCache(app: App): Promise<void> {
  const caches = await app.rig.mf.getCaches();
  const listed = await app.rig.bucket.list({ prefix: "_meta/", limit: 1000 });
  for (const o of listed.objects) app.seenMetaKeys.add(o.key);
  for (const key of app.seenMetaKeys) await caches.default.delete(new Request(SYNTHETIC_CACHE_HOST + key));
}

async function resetRig(rig: Rig): Promise<void> {
  const caches = await rig.mf.getCaches();
  for (;;) {
    const listed = await rig.bucket.list({ limit: 1000 });
    if (listed.objects.length === 0) break;
    const keys = listed.objects.map((o) => o.key);
    await rig.bucket.delete(keys);
    for (const k of keys) {
      await caches.default.delete(new Request(SYNTHETIC_CACHE_HOST + k));
      await caches.default.delete(new Request(`${rig.url}/${k}`));
    }
  }
}

async function startRig(): Promise<Rig> {
  const tmp = mkdtempSync(join(tmpdir(), "flare-reflector-tear-"));
  const binary = join(tmp, "flare-reflector");
  const go = Bun.spawnSync(["go", "build", "-o", binary, "./cmd/flare-reflector"], { cwd: join(repoRoot, "syncer") });
  if (go.exitCode !== 0) throw new Error(`go build failed:\n${go.stderr.toString()}`);
  const vite = Bun.spawnSync(["./node_modules/.bin/vite", "build"], { cwd: workerDir });
  if (vite.exitCode !== 0) throw new Error(`vite build failed:\n${vite.stderr.toString()}`);

  const mf = new Miniflare({
    cf: { country: "IN", colo: "BOM" },
    workers: [
      {
        config: {
          name: "flare-reflector",
          compatibilityDate: "2026-12-17",
          compatibilityFlags: ["nodejs_compat"],
          env: { MIRROR_BUCKET: { type: "r2", name: "flare-reflector" } },
          manifest: {
            mainModule: "index.js",
            modules: { "index.js": { type: "esm", contents: readFileSync(bundlePath, "utf8") } },
          },
        },
      },
    ],
  });
  const url = (await mf.ready).toString().replace(/\/$/, "");
  const bucket = await mf.getR2Bucket("MIRROR_BUCKET");
  return { mf, url, bucket, s3: startS3Bridge(bucket), binary, tmp };
}

function startS3Bridge(bucket: Rig["bucket"]) {
  return Bun.serve({
    port: 0,
    async fetch(req: Request): Promise<Response> {
      const url = new URL(req.url);
      const segments = url.pathname.replace(/^\/+/, "").split("/");
      const key = decodeURIComponent(segments.slice(1).join("/"));

      if (req.method === "GET" && key === "" && url.searchParams.get("list-type") === "2") {
        const listed = await bucket.list({ prefix: url.searchParams.get("prefix") ?? "", limit: 1000 });
        const contents = listed.objects
          .map(
            (o) =>
              `<Contents><Key>${xmlEscape(o.key)}</Key><LastModified>${o.uploaded.toISOString()}</LastModified><Size>${o.size}</Size></Contents>`,
          )
          .join("");
        return new Response(
          `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><KeyCount>${listed.objects.length}</KeyCount><IsTruncated>false</IsTruncated>${contents}</ListBucketResult>`,
          { headers: { "Content-Type": "application/xml" } },
        );
      }
      if (req.method === "POST" && key === "" && url.searchParams.has("delete")) {
        const keys = [...(await req.text()).matchAll(/<Key>([^<]+)<\/Key>/g)].map((m) => m[1]!);
        if (keys.length > 0) await bucket.delete(keys);
        const deleted = keys.map((k) => `<Deleted><Key>${xmlEscape(k)}</Key></Deleted>`).join("");
        return new Response(
          `<?xml version="1.0" encoding="UTF-8"?><DeleteResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">${deleted}</DeleteResult>`,
          { headers: { "Content-Type": "application/xml" } },
        );
      }
      if (req.method === "PUT" && key !== "") {
        const put = await bucket.put(key, await req.arrayBuffer(), {
          httpMetadata: { contentType: req.headers.get("Content-Type") ?? "application/octet-stream" },
        });
        return new Response(null, { headers: { ETag: put?.httpEtag ?? '""' } });
      }
      if (req.method === "GET" && key !== "") {
        const obj = await bucket.get(key);
        if (!obj) {
          return new Response(
            `<?xml version="1.0" encoding="UTF-8"?><Error><Code>NoSuchKey</Code><Message>Not found</Message></Error>`,
            { status: 404, headers: { "Content-Type": "application/xml" } },
          );
        }
        return new Response(await obj.arrayBuffer(), {
          headers: { ETag: obj.httpEtag, "Content-Length": String(obj.size) },
        });
      }
      return new Response("Not implemented", { status: 405 });
    },
  });
}

function xmlEscape(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
