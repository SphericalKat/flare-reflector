import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Miniflare } from "miniflare";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const workerDir = resolve(import.meta.dir, "..");
const bundlePath = resolve(
  workerDir,
  ".cloudflare/output/v1/workers/default/bundle/index.js",
);

let mf: Miniflare;
let baseURL: string;

beforeAll(async () => {
  const build = Bun.spawnSync(["./node_modules/.bin/vite", "build"], { cwd: workerDir });
  if (build.exitCode !== 0) {
    throw new Error(`vite build failed:\n${build.stderr.toString()}`);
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

  baseURL = (await mf.ready).toString().replace(/\/$/, "");
  const bucket = await mf.getR2Bucket("MIRROR_BUCKET");
  const files: Record<string, string> = {
    "archlinux/lastupdate": "1797474794\n",
    "archlinux/lastsync": "1797474865\n",
    "archlinux/pool/packages/acl-2.4.0-1-x86_64.pkg.tar.zst": "0123456789abcdef",
    "archlinux/pool/custom/special-1.0-1-x86_64.pkg.tar.zst": "custom-pool-pkg",
    "archlinux/core/os/x86_64/core.db.tar.gz": "core-db-payload",
    "archlinux/iso/2026.12.01/archlinux-2026.12.01-x86_64.iso": "iso-bytes-here",
    "_meta/symlinks.json": JSON.stringify({
      dirs: { "archlinux/iso/latest": "archlinux/iso/2026.12.01" },
      files: {
        "archlinux/iso/2026.12.01/archlinux-x86_64.iso":
          "archlinux/iso/2026.12.01/archlinux-2026.12.01-x86_64.iso",
        "archlinux/extra/os/x86_64/special-1.0-1-x86_64.pkg.tar.zst":
          "archlinux/pool/custom/special-1.0-1-x86_64.pkg.tar.zst",
      },
    }),
    "_meta/dirs/archlinux/core/os/x86_64.json": JSON.stringify([
      {
        name: "acl-2.4.0-1-x86_64.pkg.tar.zst",
        isDir: false,
        size: 16,
        mtime: "17-Dec-2026 03:15",
      },
    ]),
  };

  for (const [key, body] of Object.entries(files)) {
    await bucket.put(key, body);
  }
});

afterAll(async () => {
  await mf?.dispose();
});

describe("flare-reflector Worker (Miniflare)", () => {
  test("enforces method guard, traversal guard, and _meta isolation", async () => {
    const post = await mf.dispatchFetch(`${baseURL}/archlinux/lastupdate`, {
      method: "POST",
    });
    expect(post.status).toBe(405);
    expect(post.headers.get("Allow")).toBe("GET, HEAD");

    const robots = await mf.dispatchFetch(`${baseURL}/robots.txt`);
    expect(robots.status).toBe(200);
    expect(await robots.text()).toContain("Disallow: /");

    const meta = await mf.dispatchFetch(`${baseURL}/_meta/symlinks.json`);
    expect(meta.status).toBe(404);

    const badPct = await mf.dispatchFetch(`${baseURL}/archlinux/%ZZbad`);
    expect(badPct.status).toBe(400);
  });

  test("resolves package, repo db, chained iso/latest, and non-standard symlinks", async () => {
    const pkg = await mf.dispatchFetch(
      `${baseURL}/archlinux/core/os/x86_64/acl-2.4.0-1-x86_64.pkg.tar.zst`,
    );
    expect(pkg.status).toBe(200);
    expect(await pkg.text()).toBe("0123456789abcdef");
    expect(pkg.headers.get("Cache-Control")).toContain("immutable");

    const db = await mf.dispatchFetch(`${baseURL}/archlinux/core/os/x86_64/core.db`);
    expect(db.status).toBe(200);
    expect(await db.text()).toBe("core-db-payload");
    expect(db.headers.get("Cache-Control")).toBe("no-store");

    const iso = await mf.dispatchFetch(
      `${baseURL}/archlinux/iso/latest/archlinux-x86_64.iso`,
    );
    expect(iso.status).toBe(200);
    expect(await iso.text()).toBe("iso-bytes-here");
    expect(iso.headers.get("Cache-Control")).toBe("no-store");

    const custom = await mf.dispatchFetch(
      `${baseURL}/archlinux/extra/os/x86_64/special-1.0-1-x86_64.pkg.tar.zst`,
    );
    expect(custom.status).toBe(200);
    expect(await custom.text()).toBe("custom-pool-pkg");
  });

  test("supports Range (206), HEAD (200), and If-None-Match (304)", async () => {
    const url = `${baseURL}/archlinux/core/os/x86_64/acl-2.4.0-1-x86_64.pkg.tar.zst`;

    const range = await mf.dispatchFetch(url, { headers: { Range: "bytes=2-5" } });
    expect(range.status).toBe(206);
    expect(range.headers.get("Content-Range")).toBe("bytes 2-5/16");
    expect(await range.text()).toBe("2345");

    const head = await mf.dispatchFetch(url, { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(head.headers.get("Content-Length")).toBe("16");
    expect(await head.text()).toBe("");

    const etag = head.headers.get("ETag")!;
    const notMod = await mf.dispatchFetch(url, { headers: { "If-None-Match": etag } });
    expect(notMod.status).toBe(304);
  });

  test("renders autoindex merging real R2 entries and virtual symlinks without leaking _meta", async () => {
    const root = await mf.dispatchFetch(`${baseURL}/`);
    const rootHtml = await root.text();
    expect(root.status).toBe(200);
    expect(rootHtml).toContain("archlinux/");
    expect(rootHtml).not.toContain("_meta/");

    const core = await mf.dispatchFetch(`${baseURL}/archlinux/core/os/x86_64/`);
    const coreHtml = await core.text();
    expect(coreHtml).toContain("core.db.tar.gz");
    expect(coreHtml).toContain("acl-2.4.0-1-x86_64.pkg.tar.zst");

    const redirect = await mf.dispatchFetch(`${baseURL}/archlinux/iso/latest`, {
      redirect: "manual",
    });
    expect(redirect.status).toBe(301);
    expect(redirect.headers.get("Location")).toBe("/archlinux/iso/latest/");
  });
});
