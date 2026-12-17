import { describe, expect, test } from "bun:test";
import conformance from "../../contract/conformance.json";
import { dirMetaKey, resolveSymlinkPattern } from "./contract.ts";
import {
  serveMirrorRequest,
  type ListPage,
  type MirrorBucket,
  type MirrorCache,
  type MirrorDeps,
  type ObjectGetResult,
  type ObjectMeta,
} from "./mirror.ts";

// --- In-memory test adapters (same seam as production) ---

interface StoredItem {
  bytes: Uint8Array;
  etag: string;
  uploaded: Date;
  contentType?: string;
}

function createMemoryBucket(initial: Record<string, string | Uint8Array>) {
  const store = new Map<string, StoredItem>();
  const uploaded = new Date("2026-12-17T03:15:00Z");
  let getCount = 0;

  for (const [key, val] of Object.entries(initial)) {
    const bytes = typeof val === "string" ? new TextEncoder().encode(val) : val;
    store.set(key, {
      bytes,
      etag: `"etag-${key}"`,
      uploaded,
    });
  }

  const bucket: MirrorBucket = {
    async head(key: string): Promise<ObjectMeta | null> {
      const item = store.get(key);
      if (!item) return null;
      return {
        key,
        size: item.bytes.byteLength,
        etag: item.etag,
        uploaded: item.uploaded,
        contentType: item.contentType,
      };
    },

    async get(key, options): Promise<ObjectGetResult | null> {
      getCount++;
      const item = store.get(key);
      if (!item) return null;

      const meta: ObjectMeta = {
        key,
        size: item.bytes.byteLength,
        etag: item.etag,
        uploaded: item.uploaded,
        contentType: item.contentType,
      };

      const ifNoneMatch = options?.onlyIf?.get("If-None-Match");
      if (ifNoneMatch && ifNoneMatch === item.etag) {
        return { meta };
      }

      const rangeHeader = options?.range?.get("Range");
      if (rangeHeader?.startsWith("bytes=")) {
        const [startStr, endStr] = rangeHeader.slice(6).split("-");
        const start = Number(startStr);
        const end = endStr ? Number(endStr) : item.bytes.byteLength - 1;
        const slice = item.bytes.slice(start, end + 1);
        return {
          meta,
          body: new Response(slice).body!,
          range: { offset: start, length: slice.byteLength },
        };
      }

      return {
        meta,
        body: new Response(item.bytes).body!,
      };
    },

    async list({ prefix, delimiter }): Promise<ListPage> {
      const objects: Array<{ key: string; size: number; uploaded: Date }> = [];
      const prefixSet = new Set<string>();

      for (const [key, item] of store.entries()) {
        if (!key.startsWith(prefix)) continue;
        const rest = key.slice(prefix.length);
        if (delimiter && rest.includes(delimiter)) {
          const dir = prefix + rest.slice(0, rest.indexOf(delimiter) + 1);
          prefixSet.add(dir);
        } else {
          objects.push({ key, size: item.bytes.byteLength, uploaded: item.uploaded });
        }
      }

      return {
        objects: objects.sort((a, b) => a.key.localeCompare(b.key)),
        prefixes: Array.from(prefixSet).sort(),
      };
    },
  };

  return { bucket, getCalls: () => getCount };
}

function createMemoryCache(): MirrorCache {
  const entries = new Map<string, Response>();
  return {
    async match(request: Request): Promise<Response | undefined> {
      const hit = entries.get(request.url);
      return hit ? hit.clone() : undefined;
    },
    async put(request: Request, response: Response): Promise<void> {
      entries.set(request.url, response.clone());
    },
  };
}

function makeDeps(files: Record<string, string>) {
  const mem = createMemoryBucket(files);
  const deps: MirrorDeps = {
    bucket: mem.bucket,
    cache: createMemoryCache(),
  };
  return { deps, getCalls: mem.getCalls };
}

// --- Contract conformance tests ---

describe("cross-tier contract conformance", () => {
  test("matches all symlinkPatternCases from contract/conformance.json", () => {
    for (const tc of conformance.symlinkPatternCases) {
      const resolved = resolveSymlinkPattern(tc.relPath);
      expect(resolved !== null).toBe(tc.matched);
      expect(resolved ?? "").toBe(tc.expectedRel);
    }
  });

  test("matches all dirMetaKeyCases from contract/conformance.json", () => {
    for (const tc of conformance.dirMetaKeyCases) {
      expect(dirMetaKey(tc.resolvedPrefix)).toBe(tc.expectedKey);
    }
  });
});

// --- Worker interface tests ---

describe("serveMirrorRequest", () => {
  const baseFiles: Record<string, string> = {
    "archlinux/lastupdate": "1797474794\n",
    "archlinux/lastsync": "1797474865\n",
    "archlinux/pool/packages/acl-2.4.0-1-x86_64.pkg.tar.zst": "0123456789abcdef",
    "archlinux/core/os/x86_64/core.db.tar.gz": "core-db-payload",
    "archlinux/iso/2026.12.01/archlinux-2026.12.01-x86_64.iso": "iso-bytes-here",
    "_meta/symlinks.json": JSON.stringify({
      dirs: {
        "archlinux/iso/latest": "archlinux/iso/2026.12.01",
      },
      files: {
        "archlinux/iso/2026.12.01/archlinux-x86_64.iso":
          "archlinux/iso/2026.12.01/archlinux-2026.12.01-x86_64.iso",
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
    "_meta/dirs/archlinux/iso.json": JSON.stringify([
      {
        name: "latest",
        isDir: true,
        size: 0,
        mtime: "01-Dec-2026 17:29",
      },
    ]),
  };

  test("enforces method guard, bot blocking, traversal guard, and _meta isolation", async () => {
    const { deps } = makeDeps(baseFiles);

    const postResp = await serveMirrorRequest(
      new Request("https://mirror.bom.kat.cx/archlinux/lastupdate", { method: "POST" }),
      deps,
    );
    expect(postResp.status).toBe(405);
    expect(postResp.headers.get("Allow")).toBe("GET, HEAD");

    const botResp = await serveMirrorRequest(
      new Request("https://mirror.bom.kat.cx/archlinux/lastupdate", {
        headers: { "User-Agent": "GPTBot/1.0" },
      }),
      deps,
    );
    expect(botResp.status).toBe(403);

    const robotsResp = await serveMirrorRequest(
      new Request("https://mirror.bom.kat.cx/robots.txt"),
      deps,
    );
    expect(robotsResp.status).toBe(200);
    expect(await robotsResp.text()).toContain("Disallow: /");

    const metaResp = await serveMirrorRequest(
      new Request("https://mirror.bom.kat.cx/_meta/symlinks.json"),
      deps,
    );
    expect(metaResp.status).toBe(404);

    const travResp = await serveMirrorRequest(
      new Request("https://mirror.bom.kat.cx/archlinux/%2e%2e/_meta/symlinks.json"),
      deps,
    );
    expect(travResp.status).toBe(404);

    const nullByteResp = await serveMirrorRequest(
      new Request("https://mirror.bom.kat.cx/archlinux/%00bad"),
      deps,
    );
    expect(nullByteResp.status).toBe(400);

    const badPctResp = await serveMirrorRequest(
      new Request("https://mirror.bom.kat.cx/archlinux/%ZZbad"),
      deps,
    );
    expect(badPctResp.status).toBe(400);
  });

  test("resolves package symlinks to pool/packages and caches immutable responses", async () => {
    const { deps, getCalls } = makeDeps(baseFiles);
    const url = "https://mirror.bom.kat.cx/archlinux/core/os/x86_64/acl-2.4.0-1-x86_64.pkg.tar.zst";

    const first = await serveMirrorRequest(new Request(url), deps);
    expect(first.status).toBe(200);
    expect(await first.text()).toBe("0123456789abcdef");
    expect(first.headers.get("Cache-Control")).toContain("immutable");
    expect(getCalls()).toBe(1);

    const second = await serveMirrorRequest(new Request(url), deps);
    expect(second.status).toBe(200);
    expect(await second.text()).toBe("0123456789abcdef");
    expect(getCalls()).toBe(1); // served from MirrorCache
  });

  test("resolves repo db symlinks and chained iso/latest symlinks with no-store", async () => {
    const { deps } = makeDeps(baseFiles);

    const dbResp = await serveMirrorRequest(
      new Request("https://mirror.bom.kat.cx/archlinux/core/os/x86_64/core.db"),
      deps,
    );
    expect(dbResp.status).toBe(200);
    expect(await dbResp.text()).toBe("core-db-payload");
    expect(dbResp.headers.get("Cache-Control")).toBe("no-store");

    const isoResp = await serveMirrorRequest(
      new Request("https://mirror.bom.kat.cx/archlinux/iso/latest/archlinux-x86_64.iso"),
      deps,
    );
    expect(isoResp.status).toBe(200);
    expect(await isoResp.text()).toBe("iso-bytes-here");
    expect(isoResp.headers.get("Cache-Control")).toBe("no-store");
  });

  test("supports Range (206), HEAD (200), and If-None-Match (304)", async () => {
    const { deps } = makeDeps(baseFiles);
    const url = "https://mirror.bom.kat.cx/archlinux/core/os/x86_64/acl-2.4.0-1-x86_64.pkg.tar.zst";

    const rangeResp = await serveMirrorRequest(
      new Request(url, { headers: { Range: "bytes=2-5" } }),
      deps,
    );
    expect(rangeResp.status).toBe(206);
    expect(rangeResp.headers.get("Content-Range")).toBe("bytes 2-5/16");
    expect(await rangeResp.text()).toBe("2345");

    const headResp = await serveMirrorRequest(new Request(url, { method: "HEAD" }), deps);
    expect(headResp.status).toBe(200);
    expect(headResp.headers.get("Content-Length")).toBe("16");
    expect(await headResp.text()).toBe("");

    const etag = headResp.headers.get("ETag")!;
    const notModResp = await serveMirrorRequest(
      new Request(url, { headers: { "If-None-Match": etag } }),
      deps,
    );
    expect(notModResp.status).toBe(304);
  });

  test("renders autoindex merging real R2 entries and virtual symlinks without leaking _meta", async () => {
    const { deps } = makeDeps(baseFiles);

    const rootResp = await serveMirrorRequest(
      new Request("https://mirror.bom.kat.cx/"),
      deps,
    );
    const rootHtml = await rootResp.text();
    expect(rootResp.status).toBe(200);
    expect(rootHtml).toContain("archlinux/");
    expect(rootHtml).not.toContain("_meta/");

    const coreResp = await serveMirrorRequest(
      new Request("https://mirror.bom.kat.cx/archlinux/core/os/x86_64/"),
      deps,
    );
    const coreHtml = await coreResp.text();
    expect(coreHtml).toContain("core.db.tar.gz");
    expect(coreHtml).toContain("acl-2.4.0-1-x86_64.pkg.tar.zst");

    const isoRedirect = await serveMirrorRequest(
      new Request("https://mirror.bom.kat.cx/archlinux/iso/latest"),
      deps,
    );
    expect(isoRedirect.status).toBe(301);
    expect(isoRedirect.headers.get("Location")).toBe("https://mirror.bom.kat.cx/archlinux/iso/latest/");
  });
});
