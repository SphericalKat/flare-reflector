import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Miniflare } from "../worker/node_modules/miniflare/dist/src/index.js";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

// True cross-tier E2E test using real Miniflare (workerd + R2):
//   Local Arch tree (disk)
//     --[real Go `flare-reflector seed` via AWS SDK v2]--> S3 HTTP bridge -> Miniflare R2Bucket
//     --[real workerd Worker bundle]--> HTTP
//     <--[real Go `flare-reflector verify` + fetch assertions]--

const repoRoot = resolve(import.meta.dir, "..");
const syncerDir = join(repoRoot, "syncer");
const workerDir = join(repoRoot, "worker");
const bundlePath = join(
  workerDir,
  ".cloudflare/output/v1/workers/default/bundle/index.js",
);

let tempDir: string;
let binaryPath: string;
let mirrorDir: string;
let mf: Miniflare;
let workerURL: string;
let s3Server: ReturnType<typeof Bun.serve>;

function startS3Bridge(bucket: Awaited<ReturnType<Miniflare["getR2Bucket"]>>) {
  return Bun.serve({
    port: 0,
    async fetch(req: Request): Promise<Response> {
      const url = new URL(req.url);
      const segments = url.pathname.replace(/^\/+/, "").split("/");
      const bucketName = segments[0] ?? "";
      const key = decodeURIComponent(segments.slice(1).join("/"));
      if (!bucketName) return new Response("Missing bucket", { status: 400 });

      if (req.method === "GET" && key === "" && url.searchParams.get("list-type") === "2") {
        const prefix = url.searchParams.get("prefix") ?? "";
        const listed = await bucket.list({ prefix, limit: 1000 });
        const contentsXml = listed.objects
          .map(
            (o) =>
              `<Contents><Key>${xmlEscape(o.key)}</Key><LastModified>${o.uploaded.toISOString()}</LastModified><ETag>${xmlEscape(o.httpEtag)}</ETag><Size>${o.size}</Size></Contents>`,
          )
          .join("");
        const xml = `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Name>${xmlEscape(bucketName)}</Name><Prefix>${xmlEscape(prefix)}</Prefix><KeyCount>${listed.objects.length}</KeyCount><IsTruncated>false</IsTruncated>${contentsXml}</ListBucketResult>`;
        return new Response(xml, { status: 200, headers: { "Content-Type": "application/xml" } });
      }

      if (req.method === "POST" && key === "" && url.searchParams.has("delete")) {
        const body = await req.text();
        const keys: string[] = [];
        for (const match of body.matchAll(/<Key>([^<]+)<\/Key>/g)) {
          if (match[1]) keys.push(match[1]);
        }
        if (keys.length > 0) await bucket.delete(keys);
        const deletedXml = keys.map((k) => `<Deleted><Key>${xmlEscape(k)}</Key></Deleted>`).join("");
        return new Response(
          `<?xml version="1.0" encoding="UTF-8"?><DeleteResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">${deletedXml}</DeleteResult>`,
          { status: 200, headers: { "Content-Type": "application/xml" } },
        );
      }

      if (req.method === "PUT" && key !== "") {
        const bytes = await req.arrayBuffer();
        const putObj = await bucket.put(key, bytes, {
          httpMetadata: {
            contentType: req.headers.get("Content-Type") ?? "application/octet-stream",
          },
        });
        return new Response(null, { status: 200, headers: { ETag: putObj?.httpEtag ?? '""' } });
      }

      if (req.method === "GET" && key !== "") {
        const obj = await bucket.get(key);
        if (!obj) {
          return new Response(
            `<?xml version="1.0" encoding="UTF-8"?><Error><Code>NoSuchKey</Code><Message>Not found</Message></Error>`,
            { status: 404, headers: { "Content-Type": "application/xml" } },
          );
        }
        const headers = new Headers({ ETag: obj.httpEtag, "Content-Length": String(obj.size) });
        obj.writeHttpMetadata(headers);
        return new Response(await obj.arrayBuffer(), { status: 200, headers });
      }

      return new Response("Not implemented", { status: 405 });
    },
  });
}

function xmlEscape(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

async function runSyncer(
  args: string[],
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn([binaryPath, ...args], {
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      R2_ENDPOINT: `http://127.0.0.1:${s3Server.port}`,
      R2_BUCKET: "flare-reflector",
      R2_ACCESS_KEY_ID: "e2e-test-key",
      R2_SECRET_ACCESS_KEY: "e2e-test-secret",
    },
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { exitCode, stdout, stderr };
}

function populateLocalArchMirror(root: string): void {
  for (const d of [
    "pool/packages",
    "pool/custom",
    "core/os/x86_64",
    "extra/os/x86_64",
    "iso/2026.12.01",
    "other",
    "sources",
  ]) {
    mkdirSync(join(root, d), { recursive: true });
  }

  writeFileSync(join(root, "lastupdate"), "1797474794\n");
  writeFileSync(
    join(root, "pool/packages/acl-2.4.0-1-x86_64.pkg.tar.zst"),
    "e2e-pkg-payload-0123456789abcdef",
  );
  writeFileSync(join(root, "pool/packages/acl-2.4.0-1-x86_64.pkg.tar.zst.sig"), "e2e-sig-bytes");
  writeFileSync(join(root, "pool/custom/special-1.0-1-x86_64.pkg.tar.zst"), "e2e-custom-pool-pkg");
  writeFileSync(join(root, "core/os/x86_64/core.db.tar.gz"), "e2e-core-db-tar-gz");
  writeFileSync(join(root, "core/os/x86_64/core.links.tar.gz"), "excluded-links");
  writeFileSync(join(root, "iso/2026.12.01/archlinux-2026.12.01-x86_64.iso"), "e2e-iso-contents");
  writeFileSync(join(root, "other/legacy.txt"), "excluded-other");
  writeFileSync(join(root, "sources/src.tar.gz"), "excluded-sources");

  symlinkSync(
    "../../../pool/packages/acl-2.4.0-1-x86_64.pkg.tar.zst",
    join(root, "core/os/x86_64/acl-2.4.0-1-x86_64.pkg.tar.zst"),
  );
  symlinkSync(
    "../../../pool/packages/acl-2.4.0-1-x86_64.pkg.tar.zst.sig",
    join(root, "core/os/x86_64/acl-2.4.0-1-x86_64.pkg.tar.zst.sig"),
  );
  symlinkSync("core.db.tar.gz", join(root, "core/os/x86_64/core.db"));
  symlinkSync(
    "../../../pool/custom/special-1.0-1-x86_64.pkg.tar.zst",
    join(root, "extra/os/x86_64/special-1.0-1-x86_64.pkg.tar.zst"),
  );
  symlinkSync("2026.12.01", join(root, "iso/latest"));
  symlinkSync("archlinux-2026.12.01-x86_64.iso", join(root, "iso/2026.12.01/archlinux-x86_64.iso"));
}

beforeAll(async () => {
  tempDir = mkdtempSync(join(tmpdir(), "flare-reflector-e2e-"));
  binaryPath = join(tempDir, "flare-reflector");
  mirrorDir = join(tempDir, "archlinux");
  mkdirSync(mirrorDir, { recursive: true });
  populateLocalArchMirror(mirrorDir);

  const goBuild = Bun.spawnSync(["go", "build", "-o", binaryPath, "./cmd/flare-reflector"], {
    cwd: syncerDir,
  });
  if (goBuild.exitCode !== 0) {
    throw new Error(`go build failed:\n${goBuild.stderr.toString()}`);
  }

  const workerBuild = Bun.spawnSync(["./node_modules/.bin/vite", "build"], { cwd: workerDir });
  if (workerBuild.exitCode !== 0) {
    throw new Error(`vite build failed:\n${workerBuild.stderr.toString()}`);
  }

  const bundle = readFileSync(bundlePath, "utf8");
  mf = new Miniflare({
    workers: [
      {
        config: {
          name: "flare-reflector",
          compatibilityDate: "2026-12-17",
          compatibilityFlags: ["nodejs_compat"],
          env: { MIRROR_BUCKET: { type: "r2", name: "flare-reflector" } },
          manifest: {
            mainModule: "index.js",
            modules: { "index.js": { type: "esm", contents: bundle } },
          },
        },
      },
    ],
  });
  workerURL = (await mf.ready).toString().replace(/\/$/, "");
  const bucket = await mf.getR2Bucket("MIRROR_BUCKET");
  s3Server = startS3Bridge(bucket);
});

afterAll(async () => {
  s3Server?.stop(true);
  await mf?.dispose();
  if (tempDir) rmSync(tempDir, { recursive: true, force: true });
});

describe("flare-reflector end-to-end (Go syncer -> Miniflare R2 -> workerd -> Go verify)", () => {
  test("seeds local Arch mirror, passes Go verify, and serves all endpoints accurately", async () => {
    const seed = await runSyncer(["seed", "--source", mirrorDir, "--concurrency", "4"]);
    expect(seed.exitCode).toBe(0);
    expect(seed.stdout).toContain("seed done: uploaded=6");

    const verify = await runSyncer(["verify", "--url", workerURL]);
    expect(verify.exitCode).toBe(0);
    expect(verify.stdout).toContain("[PASS] robots.txt");
    expect(verify.stdout).toContain("[PASS] core.db symlink");
    expect(verify.stdout).toContain("[PASS] iso/latest symlink");

    const pkgURL = `${workerURL}/archlinux/core/os/x86_64/acl-2.4.0-1-x86_64.pkg.tar.zst`;
    const pkg1 = await fetch(pkgURL);
    expect(pkg1.status).toBe(200);
    expect(await pkg1.text()).toBe("e2e-pkg-payload-0123456789abcdef");
    expect(pkg1.headers.get("Cache-Control")).toContain("immutable");

    const rangeResp = await fetch(pkgURL, { headers: { Range: "bytes=0-6" } });
    expect(rangeResp.status).toBe(206);
    expect(rangeResp.headers.get("Content-Range")).toBe("bytes 0-6/32");
    expect(await rangeResp.text()).toBe("e2e-pkg");

    const etag = pkg1.headers.get("ETag")!;
    const notMod = await fetch(pkgURL, { headers: { "If-None-Match": etag } });
    expect(notMod.status).toBe(304);

    const isoResp = await fetch(`${workerURL}/archlinux/iso/latest/archlinux-x86_64.iso`);
    expect(isoResp.status).toBe(200);
    expect(await isoResp.text()).toBe("e2e-iso-contents");
    expect(isoResp.headers.get("Cache-Control")).toBe("no-store");

    const customPkgResp = await fetch(
      `${workerURL}/archlinux/extra/os/x86_64/special-1.0-1-x86_64.pkg.tar.zst`,
    );
    expect(customPkgResp.status).toBe(200);
    expect(await customPkgResp.text()).toBe("e2e-custom-pool-pkg");

    expect((await fetch(`${workerURL}/archlinux/other/legacy.txt`)).status).toBe(404);
    expect((await fetch(`${workerURL}/archlinux/sources/src.tar.gz`)).status).toBe(404);
    expect((await fetch(`${workerURL}/archlinux/core/os/x86_64/core.links.tar.gz`)).status).toBe(404);
    expect((await fetch(`${workerURL}/_meta/manifest.json`)).status).toBe(404);

    const coreIdx = await fetch(`${workerURL}/archlinux/core/os/x86_64/`);
    const coreHtml = await coreIdx.text();
    expect(coreIdx.status).toBe(200);
    expect(coreHtml).toContain("core.db.tar.gz");
    expect(coreHtml).toContain("acl-2.4.0-1-x86_64.pkg.tar.zst");

    const reconcile = await runSyncer(["reconcile"]);
    expect(reconcile.exitCode).toBe(0);
    expect(reconcile.stdout).toContain("reconciled manifest with 7 objects");
  }, 30_000);
});
