// Serves individual files (packages, repo databases, ISOs, lastsync, lastupdate) from R2.
// Handles local edge caching for immutable files, symlink resolution, HEAD requests,
// RFC 9110 preconditions (304/412), and HTTP Range (206) for pacman download resume.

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
      // cacheKey strips request headers, so evaluate preconditions against the cached validators here.
      const lastModified = Date.parse(cached.headers.get("Last-Modified") ?? "");
      const status = preconditionStatus(c.req.raw.headers, cached.headers.get("ETag"), lastModified);
      if (status === null) return cached;
      await cached.body?.cancel();
      return status === 304
        ? new Response(null, { status: 304, headers: cached.headers })
        : c.text("Precondition Failed\n", 412);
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

  const body = "body" in r2Object ? (r2Object as R2ObjectBody).body : null;
  const precondition = preconditionStatus(c.req.raw.headers, r2Object.httpEtag, r2Object.uploaded.getTime());
  if (precondition !== null) {
    await body?.cancel();
    return precondition === 304
      ? new Response(null, { status: 304, headers })
      : c.text("Precondition Failed\n", 412);
  }
  if (isHead) {
    return new Response(null, { status: 200, headers });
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

  const response = new Response(body, { status, headers });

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
  // R2 parses the Range header natively when passed a Headers object.
  return c.env.MIRROR_BUCKET.get(r2Path, { range: c.req.raw.headers });
}

// RFC 9110 §13.2.2 evaluation order for GET and HEAD. HTTP dates have one-second precision,
// so compare R2's millisecond upload time in whole seconds.
function preconditionStatus(req: Headers, etag: string | null, lastModifiedMs: number): 304 | 412 | null {
  const modifiedSec = Math.floor(lastModifiedMs / 1000);
  const ifMatch = req.get("If-Match");
  if (ifMatch !== null) {
    if (!etagListMatches(ifMatch, etag, "strong")) return 412;
  } else {
    const since = httpDateSeconds(req.get("If-Unmodified-Since"));
    if (since !== null && modifiedSec > since) return 412;
  }

  const ifNoneMatch = req.get("If-None-Match");
  if (ifNoneMatch !== null) {
    if (etagListMatches(ifNoneMatch, etag, "weak")) return 304;
  } else {
    const since = httpDateSeconds(req.get("If-Modified-Since"));
    if (since !== null && modifiedSec <= since) return 304;
  }
  return null;
}

function etagListMatches(header: string, etag: string | null, comparison: "strong" | "weak"): boolean {
  if (etag === null) return false;
  if (header.trim() === "*") return true;
  const opaque = (tag: string) => tag.replace(/^W\//, "");
  return header.split(",").some((raw) => {
    const tag = raw.trim();
    if (comparison === "weak") return opaque(tag) === opaque(etag);
    return !tag.startsWith("W/") && !etag.startsWith("W/") && tag === etag;
  });
}

function httpDateSeconds(value: string | null): number | null {
  if (value === null) return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : Math.floor(ms / 1000);
}

// Packages and dated releases are content-immutable once published; latest/, *.db*, *.files*,
// lastsync, and lastupdate change in place and must be served with Cache-Control: no-store.
function isImmutableArtifact(bucketPath: string): boolean {
  if (bucketPath.includes("/latest/")) return false;
  if (bucketPath.includes(".pkg.tar.")) return true;
  return DATED_RELEASE_PREFIXES.some((prefix) => bucketPath.startsWith(prefix));
}
