import layout from "../../contract/r2-layout.json";
import { isDirectory } from "./autoindex.ts";
import type { AppContext } from "./middleware.ts";
import { resolveKeys } from "./symlinks.ts";

const MAX_CACHE_BYTES = 500 * 1024 * 1024; // 500 MiB (under Cloudflare's 512 MiB edge cache limit)

const CONTENT_TYPES: ReadonlyArray<readonly [string, string]> = [
  [".sig", "application/pgp-signature"],
  [".asc", "application/pgp-signature"],
  [".zst", "application/zstd"],
  [".gz", "application/gzip"],
  [".xz", "application/x-xz"],
  [".iso", "application/x-iso9660-image"],
  [".txt", "text/plain; charset=utf-8"],
  ["lastsync", "text/plain; charset=utf-8"],
  ["lastupdate", "text/plain; charset=utf-8"],
];

export async function serveObject(c: AppContext): Promise<Response> {
  const rawKey = c.get("key");
  const isHead = c.req.method === "HEAD";
  const hasRange = c.req.raw.headers.has("Range");
  const isPkg = /\.pkg\.tar\.(zst|xz)(\.sig)?$/.test(rawKey);
  const isDatedImage =
    /^(archlinux\/(?:iso\/20|images\/v|wsl\/20))/.test(rawKey) &&
    /\.(iso|qcow2|tar\.zst)(\.sig)?$|\.(wsl|wsl\.bundle)$/.test(rawKey);
  const immutable = !rawKey.includes("/latest/") && (isPkg || isDatedImage);

  const cacheKey = new Request(c.req.url, { method: "GET" });
  if (immutable && !isHead && !hasRange) {
    const cached = await caches.default.match(cacheKey);
    if (cached) {
      const ifNoneMatch = c.req.header("If-None-Match");
      if (ifNoneMatch && cached.headers.get("ETag") === ifNoneMatch) {
        return new Response(null, { status: 304, headers: cached.headers });
      }
      return cached;
    }
  }

  const candidates = await resolveKeys(c, rawKey);
  let matchedKey = candidates[0] ?? rawKey;
  let obj: R2Object | R2ObjectBody | null = null;

  for (const key of candidates) {
    if (key.startsWith(layout.metaPrefix)) continue;
    matchedKey = key;
    obj = isHead
      ? await c.env.MIRROR_BUCKET.head(key)
      : await c.env.MIRROR_BUCKET.get(key, {
          range: c.req.raw.headers,
          onlyIf: c.req.raw.headers,
        });
    if (obj) break;
  }

  if (!obj) {
    if (await isDirectory(c, rawKey, matchedKey)) {
      return c.redirect(`${c.get("path")}/`, 301);
    }
    return c.text("404 Not Found\n", 404);
  }

  const headers = new Headers();
  obj.writeHttpMetadata(headers);
  if (!headers.has("Content-Type")) {
    const fallback = CONTENT_TYPES.find(([suffix]) => rawKey.endsWith(suffix))?.[1];
    headers.set("Content-Type", fallback ?? "application/octet-stream");
  }
  headers.set("ETag", obj.httpEtag);
  headers.set("Last-Modified", obj.uploaded.toUTCString());
  headers.set("Accept-Ranges", "bytes");
  headers.set("Content-Length", String(obj.size));
  headers.set("Cache-Control", immutable ? "public, max-age=31536000, immutable" : "no-store");

  if (isHead || !("body" in obj)) {
    return new Response(null, { status: isHead ? 200 : 304, headers });
  }

  let status = 200;
  if (hasRange && obj.range) {
    let offset = 0;
    let length = obj.size;
    if ("offset" in obj.range && obj.range.offset !== undefined) {
      offset = obj.range.offset;
      length = obj.range.length ?? obj.size - offset;
    } else if ("suffix" in obj.range && obj.range.suffix !== undefined) {
      length = Math.min(obj.range.suffix, obj.size);
      offset = obj.size - length;
    }
    headers.set("Content-Range", `bytes ${offset}-${offset + length - 1}/${obj.size}`);
    headers.set("Content-Length", String(length));
    status = 206;
  }

  const response = new Response((obj as R2ObjectBody).body, { status, headers });
  if (immutable && status === 200 && obj.size <= MAX_CACHE_BYTES) {
    c.executionCtx.waitUntil(caches.default.put(cacheKey, response.clone()));
  }
  return response;
}
