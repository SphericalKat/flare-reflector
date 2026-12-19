// Serves individual files (packages, repo databases, ISOs, lastsync, lastupdate) from R2.
// Handles local edge caching for immutable files, symlink resolution, HEAD requests,
// conditional 304 responses, and HTTP Range (206) for pacman download resume.

import layout from "../../contract/r2-layout.json";
import { isExistingFolder } from "./autoindex.tsx";
import type { AppContext } from "./middleware.ts";
import { guessDirectBucketPath, resolveSymlinkPath } from "./symlinks.ts";

// Cloudflare's Cache API caps individual cached objects at 512 MB on Free/Pro plans.
const MAX_EDGE_CACHE_BYTES = 500 * 1024 * 1024;
const DATED_RELEASE_PREFIXES = ["iso/20", "images/v", "wsl/20"].map((p) => `${layout.mirrorPrefix}${p}`);

export async function serveMirrorFile(c: AppContext): Promise<Response> {
  const requestedPath = c.req.path.slice(1);
  const isHead = c.req.method === "HEAD";
  const hasRange = c.req.raw.headers.has("Range");
  const immutable = isImmutableArtifact(requestedPath);

  // 1. Serve immutable full-file GETs from the local Cloudflare POP cache when available.
  const cacheKey = new Request(c.req.url, { method: "GET" });
  if (immutable && !isHead && !hasRange) {
    const cached = await caches.default.match(cacheKey);
    if (cached) {
      // Because cacheKey strips request headers, check If-None-Match against the cached ETag manually.
      const ifNoneMatch = c.req.header("If-None-Match");
      if (ifNoneMatch && cached.headers.get("ETag") === ifNoneMatch) {
        return new Response(null, { status: 304, headers: cached.headers });
      }
      return cached;
    }
  }

  // 2. Try the direct/standard R2 path first so 99% of requests skip _meta/symlinks.json.
  //    Fall back to _meta/symlinks.json only on a miss (or for /latest/ symlinks).
  let r2Path = guessDirectBucketPath(requestedPath);
  let r2Object = requestedPath.includes("/latest/")
    ? null
    : await fetchR2Object(c, r2Path, isHead);

  if (!r2Object) {
    const symlinkTarget = await resolveSymlinkPath(c, requestedPath);
    if (symlinkTarget !== r2Path) {
      r2Path = symlinkTarget;
      r2Object = await fetchR2Object(c, r2Path, isHead);
    }
  }

  // The contract rewrite only holds for symlinks; a regular file upstream keeps its own key.
  if (!r2Object && r2Path !== requestedPath) {
    r2Object = await fetchR2Object(c, requestedPath, isHead);
    if (r2Object) r2Path = requestedPath;
  }

  // If no file exists here, check whether it's a folder missing its trailing "/".
  if (!r2Object) {
    if (await isExistingFolder(c, requestedPath, r2Path)) {
      return c.redirect(`${c.req.path}/`, 301);
    }
    return c.text("404 Not Found\n", 404);
  }

  // 3. Build response headers.
  const headers = new Headers();
  // Copies HTTP metadata saved on upload (such as Content-Type from the Go syncer) into the response headers.
  r2Object.writeHttpMetadata(headers);
  headers.set("ETag", r2Object.httpEtag);
  headers.set("Last-Modified", r2Object.uploaded.toUTCString());
  headers.set("Accept-Ranges", "bytes");
  headers.set("Content-Length", String(r2Object.size));
  headers.set(
    "Cache-Control",
    immutable ? "public, max-age=31536000, immutable" : "no-store",
  );

  // R2 omits `body` when `onlyIf` (If-None-Match / If-Modified-Since) matched -> 304 Not Modified.
  if (isHead || !("body" in r2Object)) {
    return new Response(null, { status: isHead ? 200 : 304, headers });
  }

  // 4. If the client sent an HTTP Range header (e.g. pacman resuming a download), return 206.
  let status = 200;
  if (hasRange && r2Object.range) {
    let rangeStart = 0;
    let rangeLength = r2Object.size;
    if ("suffix" in r2Object.range && r2Object.range.suffix !== undefined) {
      rangeLength = Math.min(r2Object.range.suffix, r2Object.size);
      rangeStart = r2Object.size - rangeLength;
    } else if ("offset" in r2Object.range && r2Object.range.offset !== undefined) {
      rangeStart = r2Object.range.offset;
      rangeLength = r2Object.range.length ?? r2Object.size - rangeStart;
    }

    const rangeEnd = rangeStart + rangeLength - 1;
    headers.set("Content-Range", `bytes ${rangeStart}-${rangeEnd}/${r2Object.size}`);
    headers.set("Content-Length", String(rangeLength));
    status = 206;
  }

  const response = new Response((r2Object as R2ObjectBody).body, { status, headers });

  // 5. Save full 200 responses for immutable files under 500 MiB into the local POP cache in the background.
  if (immutable && status === 200 && r2Object.size <= MAX_EDGE_CACHE_BYTES) {
    c.executionCtx.waitUntil(caches.default.put(cacheKey, response.clone()));
  }

  return response;
}

function fetchR2Object(
  c: AppContext,
  r2Path: string,
  isHead: boolean,
): Promise<R2Object | R2ObjectBody | null> {
  if (isHead) return c.env.MIRROR_BUCKET.head(r2Path);
  // R2 parses Range and If-None-Match/If-Modified-Since natively when passed a Headers object.
  return c.env.MIRROR_BUCKET.get(r2Path, {
    range: c.req.raw.headers,
    onlyIf: c.req.raw.headers,
  });
}

// Packages and dated releases are content-immutable once published; latest/, *.db*, *.files*,
// lastsync, and lastupdate change in place and must be served with Cache-Control: no-store.
function isImmutableArtifact(bucketPath: string): boolean {
  if (bucketPath.includes("/latest/")) return false;
  if (bucketPath.includes(".pkg.tar.")) return true;
  return DATED_RELEASE_PREFIXES.some((prefix) => bucketPath.startsWith(prefix));
}
