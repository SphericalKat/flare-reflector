// Serves individual files (packages, repo databases, ISOs, lastsync, lastupdate) from R2.
// Handles local edge caching for immutable files, symlink resolution, HEAD requests,
// RFC 9110 preconditions (304/412), and HTTP Range (206/416) for pacman download resume.

import layout from "../../contract/r2-layout.json";
import { isExistingFolder } from "./autoindex.tsx";
import type { AppContext } from "./middleware.ts";
import { guessDirectBucketPath, resolveSymlinkPath } from "./symlinks.ts";

// Cloudflare's Cache API caps individual cached objects at 512 MB on Free/Pro plans.
const MAX_EDGE_CACHE_BYTES = 500 * 1024 * 1024;
const DATED_RELEASE_PREFIXES = ["iso/20", "images/v", "wsl/20"].map((p) => `${layout.mirrorPrefix}${p}`);

type ByteRange = { start: number; last?: number } | { suffix: number };

export async function serveMirrorFile(c: AppContext): Promise<Response> {
  const requestedPath = c.req.path.slice(1);
  const isHead = c.req.method === "HEAD";
  const range = isHead ? null : parseRange(c.req.header("Range") ?? null);
  const immutable = isImmutableArtifact(requestedPath);

  // 1. Serve immutable full-file GETs from the local Cloudflare POP cache when available.
  const cacheKey = new Request(c.req.url, { method: "GET" });
  if (immutable && !isHead && !range) {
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
    : await fetchR2Object(c, r2Path, isHead, range);

  if (!r2Object) {
    const symlinkTarget = await resolveSymlinkPath(c, requestedPath);
    if (symlinkTarget !== r2Path) {
      r2Path = symlinkTarget;
      r2Object = await fetchR2Object(c, r2Path, isHead, range);
    }
  }

  // The contract rewrite only holds for symlinks; a regular file upstream keeps its own key.
  if (!r2Object && r2Path !== requestedPath) {
    r2Object = await fetchR2Object(c, requestedPath, isHead, range);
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

  // 4. If the client sent a single byte range (e.g. pacman resuming a download), return 206 or 416.
  if (range) {
    const span = resolveRange(range, r2Object.size);
    if (!span) {
      await body?.cancel();
      return new Response("Range Not Satisfiable\n", {
        status: 416,
        headers: { "Content-Range": `bytes */${r2Object.size}` },
      });
    }
    headers.set("Content-Range", `bytes ${span.start}-${span.end}/${r2Object.size}`);
    headers.set("Content-Length", String(span.end - span.start + 1));
    return new Response(body, { status: 206, headers });
  }

  const response = new Response(body, { status: 200, headers });

  // 5. Save full 200 responses for immutable files under 500 MiB into the local POP cache in the background.
  if (immutable && r2Object.size <= MAX_EDGE_CACHE_BYTES) {
    c.executionCtx.waitUntil(caches.default.put(cacheKey, response.clone()));
  }

  return response;
}

async function fetchR2Object(
  c: AppContext,
  r2Path: string,
  isHead: boolean,
  range: ByteRange | null,
): Promise<R2Object | R2ObjectBody | null> {
  const bucket = c.env.MIRROR_BUCKET;
  // A zero-length suffix can never be satisfied; the 416 needs only the object's size.
  if (isHead || (range && "suffix" in range && range.suffix === 0)) return bucket.head(r2Path);
  if (!range) return bucket.get(r2Path);
  try {
    return await bucket.get(r2Path, {
      range:
        "suffix" in range
          ? { suffix: range.suffix }
          : range.last === undefined
            ? { offset: range.start }
            : { offset: range.start, length: range.last - range.start + 1 },
    });
  } catch (err) {
    // R2 throws (error 10039 in production) when a range starts at or past the end of the object.
    const head = await bucket.head(r2Path);
    if (head && !resolveRange(range, head.size)) return head;
    throw err;
  }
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

// Accepts one "bytes=" range. RFC 9110 §14.2 lets a server ignore any other Range header
// (other units, several ranges, malformed), which then gets the full 200 response.
function parseRange(header: string | null): ByteRange | null {
  if (header === null) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m || (m[1] === "" && m[2] === "")) return null;
  const first = m[1] === "" ? undefined : Number(m[1]);
  const last = m[2] === "" ? undefined : Number(m[2]);
  if ((first !== undefined && !Number.isSafeInteger(first)) || (last !== undefined && !Number.isSafeInteger(last))) {
    return null;
  }
  if (first === undefined) return { suffix: last! };
  if (last !== undefined && last < first) return null;
  return last === undefined ? { start: first } : { start: first, last };
}

function resolveRange(range: ByteRange, size: number): { start: number; end: number } | null {
  if ("suffix" in range) {
    return range.suffix > 0 && size > 0 ? { start: Math.max(0, size - range.suffix), end: size - 1 } : null;
  }
  if (range.start >= size) return null;
  return { start: range.start, end: Math.min(range.last ?? size - 1, size - 1) };
}

// Packages and dated releases are content-immutable once published; latest/, *.db*, *.files*,
// lastsync, and lastupdate change in place and must be served with Cache-Control: no-store.
function isImmutableArtifact(bucketPath: string): boolean {
  if (bucketPath.includes("/latest/")) return false;
  if (bucketPath.includes(".pkg.tar.")) return true;
  return DATED_RELEASE_PREFIXES.some((prefix) => bucketPath.startsWith(prefix));
}
