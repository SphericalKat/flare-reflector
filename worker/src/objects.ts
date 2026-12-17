// Serves individual files (packages, repo databases, ISOs, lastsync, lastupdate) from R2.
// Handles symlink resolution, HEAD requests, conditional 304 responses, and HTTP Range (206)
// for pacman download resume.

import { isExistingFolder } from "./autoindex.ts";
import type { AppContext } from "./middleware.ts";
import { resolveBucketPath } from "./symlinks.ts";

export async function serveMirrorFile(c: AppContext): Promise<Response> {
  const requestedPath = c.req.path.slice(1);
  const isHead = c.req.method === "HEAD";

  // 1. Resolve any Arch mirror symlink to the real R2 object path and fetch it.
  const r2Path = await resolveBucketPath(c, requestedPath);

  const r2Object = isHead
    ? await c.env.MIRROR_BUCKET.head(r2Path)
    : // R2 parses Range and If-None-Match/If-Modified-Since natively when passed a Headers object.
      await c.env.MIRROR_BUCKET.get(r2Path, {
        range: c.req.raw.headers,
        onlyIf: c.req.raw.headers,
      });

  // If no file exists here, check whether it's a folder missing its trailing "/".
  if (!r2Object) {
    if (await isExistingFolder(c, requestedPath, r2Path)) {
      return c.redirect(`${c.req.path}/`, 301);
    }
    return c.text("404 Not Found\n", 404);
  }

  const headers = new Headers();
  // Copies HTTP metadata saved on upload (such as Content-Type from the Go syncer) into the response headers.
  r2Object.writeHttpMetadata(headers);
  headers.set("ETag", r2Object.httpEtag);
  headers.set("Last-Modified", r2Object.uploaded.toUTCString());
  headers.set("Accept-Ranges", "bytes");
  headers.set("Content-Length", String(r2Object.size));
  headers.set(
    "Cache-Control",
    isImmutableArtifact(requestedPath) ? "public, max-age=31536000, immutable" : "no-store",
  );

  // R2 omits `body` when `onlyIf` (If-None-Match / If-Modified-Since) matched -> 304 Not Modified.
  if (isHead || !("body" in r2Object)) {
    return new Response(null, { status: isHead ? 200 : 304, headers });
  }

  // 3. If the client sent an HTTP Range header (e.g. pacman resuming a download), return 206.
  let status = 200;
  if (c.req.header("Range") && r2Object.range) {
    const rangeStart =
      "suffix" in r2Object.range && r2Object.range.suffix !== undefined
        ? Math.max(0, r2Object.size - r2Object.range.suffix)
        : ("offset" in r2Object.range ? (r2Object.range.offset ?? 0) : 0);
    const rangeLength =
      "length" in r2Object.range && r2Object.range.length !== undefined
        ? r2Object.range.length
        : r2Object.size - rangeStart;
    const rangeEnd = rangeStart + rangeLength - 1;

    headers.set("Content-Range", `bytes ${rangeStart}-${rangeEnd}/${r2Object.size}`);
    headers.set("Content-Length", String(rangeLength));
    status = 206;
  }

  return new Response((r2Object as R2ObjectBody).body, { status, headers });
}

// Packages and dated releases are content-immutable once published; latest/, *.db*, *.files*,
// lastsync, and lastupdate change in place and must be served with Cache-Control: no-store.
function isImmutableArtifact(bucketPath: string): boolean {
  if (bucketPath.includes("/latest/")) return false;
  return (
    bucketPath.includes(".pkg.tar.") ||
    /^archlinux\/(iso\/20|images\/v|wsl\/20)/.test(bucketPath)
  );
}
