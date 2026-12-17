// Deep module for serving an Arch Linux mirror from object storage.
// Owns its narrow ports (MirrorBucket, MirrorCache) with zero Cloudflare
// runtime globals so production and tests cross the exact same seam.

import {
  dirMetaKey,
  LAYOUT,
  parseDirListing,
  parseSymlinkManifest,
  resolveSymlinkPattern,
  type DirEntry,
  type SymlinkManifest,
} from "./contract.ts";

export interface ObjectMeta {
  readonly key: string;
  readonly size: number;
  readonly etag: string;
  readonly uploaded: Date;
  readonly contentType?: string;
}

export interface ObjectRange {
  readonly offset: number;
  readonly length: number;
}

export interface ObjectGetResult {
  readonly meta: ObjectMeta;
  /** Absent when conditional headers (If-None-Match / If-Modified-Since) match -> 304. */
  readonly body?: ReadableStream<Uint8Array>;
  readonly range?: ObjectRange;
}

export interface ListPage {
  readonly objects: ReadonlyArray<{
    readonly key: string;
    readonly size: number;
    readonly uploaded: Date;
  }>;
  readonly prefixes: readonly string[];
  readonly cursor?: string;
}

export interface MirrorBucket {
  head(key: string): Promise<ObjectMeta | null>;
  get(
    key: string,
    options?: { readonly range?: Headers; readonly onlyIf?: Headers },
  ): Promise<ObjectGetResult | null>;
  list(options: {
    readonly prefix: string;
    readonly delimiter?: string;
    readonly cursor?: string;
    readonly limit?: number;
  }): Promise<ListPage>;
}

export interface MirrorCache {
  match(request: Request): Promise<Response | undefined>;
  put(request: Request, response: Response): Promise<void>;
}

export interface MirrorDeps {
  readonly bucket: MirrorBucket;
  readonly cache: MirrorCache;
  readonly waitUntil?: (promise: Promise<unknown>) => void;
}

const MAX_CACHE_BYTES = 500 * 1024 * 1024; // 500 MiB (under Cloudflare 512 MiB edge cache limit)
const META_CACHE_TTL_SECONDS = 60;

const AI_BOT_TOKENS = [
  "gptbot",
  "claudebot",
  "anthropic-ai",
  "google-extended",
  "ccbot",
  "bytespider",
  "amazonbot",
  "meta-externalagent",
  "perplexitybot",
  "oai-searchbot",
  "diffbot",
  "applebot-extended",
  "cohere-ai",
  "omgilibot",
] as const;

const ROBOTS_TXT = `User-agent: *
Disallow: /

User-agent: Googlebot
Disallow: /

User-agent: Google-Extended
Disallow: /

User-agent: GPTBot
Disallow: /

User-agent: anthropic-ai
Disallow: /

User-agent: ClaudeBot
Disallow: /

User-agent: CCBot
Disallow: /
`;

export async function serveMirrorRequest(
  request: Request,
  deps: MirrorDeps,
): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response("Method Not Allowed\n", {
      status: 405,
      headers: {
        Allow: "GET, HEAD",
        "Content-Type": "text/plain; charset=utf-8",
      },
    });
  }

  if (isBlockedBot(request.headers.get("User-Agent"))) {
    return new Response("Forbidden\n", {
      status: 403,
      headers: { "Content-Type": "text/plain; charset=utf-8" },
    });
  }

  const url = new URL(request.url);
  const normalizedPath = normalizePath(url.pathname);
  if (normalizedPath === null) {
    return new Response("Bad Request\n", {
      status: 400,
      headers: { "Content-Type": "text/plain; charset=utf-8" },
    });
  }

  if (normalizedPath === "/robots.txt") {
    return new Response(request.method === "HEAD" ? null : ROBOTS_TXT, {
      status: 200,
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "public, max-age=3600",
      },
    });
  }

  const rawKey = normalizedPath.slice(1);
  const metaDir = LAYOUT.metaPrefix.replace(/\/$/, "");
  if (rawKey.startsWith(LAYOUT.metaPrefix) || rawKey === metaDir) {
    return notFound();
  }

  const mirrorDir = LAYOUT.mirrorPrefix.replace(/\/$/, "");
  if (rawKey === mirrorDir) {
    return redirectTo(url, `/${LAYOUT.mirrorPrefix}`);
  }

  if (normalizedPath.endsWith("/")) {
    return serveDirectory(request, url, rawKey, deps);
  }

  return serveObject(request, url, rawKey, deps);
}

// --- Object serving ---

async function serveObject(
  request: Request,
  url: URL,
  rawKey: string,
  deps: MirrorDeps,
): Promise<Response> {
  const immutable = isImmutablePath(rawKey);
  const hasRange = request.headers.has("Range");
  const cacheKey = new Request(url.toString(), { method: "GET" });

  if (immutable && request.method === "GET" && !hasRange) {
    const cached = await deps.cache.match(cacheKey);
    if (cached) {
      return cached;
    }
  }

  const resolvedKey = await resolveObjectKey(rawKey, deps);
  if (resolvedKey.startsWith(LAYOUT.metaPrefix)) {
    return notFound();
  }

  if (request.method === "HEAD") {
    const head = await deps.bucket.head(resolvedKey);
    if (!head) {
      if (await isDirectoryPrefix(rawKey, resolvedKey, deps)) {
        return redirectTo(url, `${url.pathname}/`);
      }
      return notFound();
    }
    const headers = buildObjectHeaders(head, rawKey, immutable);
    return new Response(null, { status: 200, headers });
  }

  const result = await deps.bucket.get(resolvedKey, {
    range: request.headers,
    onlyIf: request.headers,
  });

  if (!result) {
    if (await isDirectoryPrefix(rawKey, resolvedKey, deps)) {
      return redirectTo(url, `${url.pathname}/`);
    }
    return notFound();
  }

  const headers = buildObjectHeaders(result.meta, rawKey, immutable);

  if (!result.body) {
    return new Response(null, { status: 304, headers });
  }

  const status = applyRangeHeaders(headers, result.meta.size, result.range, hasRange);
  const response = new Response(result.body, { status, headers });

  if (immutable && status === 200 && result.meta.size <= MAX_CACHE_BYTES) {
    await scheduleTask(deps, deps.cache.put(cacheKey, response.clone()));
  }

  return response;
}

function buildObjectHeaders(
  meta: ObjectMeta,
  rawKey: string,
  immutable: boolean,
): Headers {
  const headers = new Headers();
  headers.set("Content-Type", meta.contentType ?? guessContentType(rawKey));
  headers.set("ETag", meta.etag);
  headers.set("Last-Modified", meta.uploaded.toUTCString());
  headers.set("Accept-Ranges", "bytes");
  headers.set("Content-Length", String(meta.size));
  headers.set(
    "Cache-Control",
    immutable ? "public, max-age=31536000, immutable" : "no-store",
  );
  return headers;
}

function applyRangeHeaders(
  headers: Headers,
  totalSize: number,
  range: ObjectRange | undefined,
  hasRange: boolean,
): number {
  if (!hasRange || !range) {
    return 200;
  }
  const end = range.offset + range.length - 1;
  headers.set("Content-Range", `bytes ${range.offset}-${end}/${totalSize}`);
  headers.set("Content-Length", String(range.length));
  return 206;
}

// --- Symlink resolution ---

async function resolveObjectKey(
  rawKey: string,
  deps: MirrorDeps,
): Promise<string> {
  if (rawKey.startsWith(LAYOUT.mirrorPrefix)) {
    const rel = rawKey.slice(LAYOUT.mirrorPrefix.length);
    const patternTarget = resolveSymlinkPattern(rel);
    if (patternTarget !== null) {
      return `${LAYOUT.mirrorPrefix}${patternTarget}`;
    }
  }

  const manifest = await loadSymlinkManifest(deps);
  let resolved = resolveDirPrefix(rawKey, manifest.dirs);

  const fileTarget = manifest.files[resolved];
  if (fileTarget) {
    resolved = fileTarget;
  }

  return resolved;
}

function resolveDirPrefix(
  key: string,
  dirSymlinks: Record<string, string>,
): string {
  const hasTrailingSlash = key.endsWith("/");
  const trimmed = hasTrailingSlash ? key.slice(0, -1) : key;

  // Match longest prefix first so nested directory symlinks are deterministic.
  const links = Object.keys(dirSymlinks).sort((a, b) => b.length - a.length);
  for (const link of links) {
    const target = dirSymlinks[link];
    if (!target) continue;
    if (trimmed === link) {
      return hasTrailingSlash ? `${target}/` : target;
    }
    if (key.startsWith(`${link}/`)) {
      return `${target}${key.slice(link.length)}`;
    }
  }
  return key;
}

async function loadSymlinkManifest(deps: MirrorDeps): Promise<SymlinkManifest> {
  const raw = await loadMetaJson(LAYOUT.symlinksKey, deps);
  if (raw === null) {
    return { dirs: {}, files: {} };
  }
  return parseSymlinkManifest(raw);
}

// --- Directory listings (autoindex) ---

async function serveDirectory(
  request: Request,
  url: URL,
  rawPrefix: string,
  deps: MirrorDeps,
): Promise<Response> {
  const manifest = await loadSymlinkManifest(deps);
  const resolvedPrefix = resolveDirPrefix(rawPrefix, manifest.dirs);

  const entries = new Map<string, DirEntry>();

  let cursor: string | undefined;
  do {
    const listed = await deps.bucket.list({
      prefix: resolvedPrefix,
      delimiter: "/",
      cursor,
      limit: 1000,
    });

    for (const prefix of listed.prefixes) {
      if (prefix === LAYOUT.metaPrefix) continue;
      const name = prefix.slice(resolvedPrefix.length);
      if (!name) continue;
      entries.set(name, { name, isDir: true, size: 0, mtime: "-" });
    }

    for (const obj of listed.objects) {
      const name = obj.key.slice(resolvedPrefix.length);
      if (!name || name.includes("/")) continue;
      entries.set(name, {
        name,
        isDir: false,
        size: obj.size,
        mtime: formatIndexDate(obj.uploaded),
      });
    }

    cursor = listed.cursor;
  } while (cursor);

  const rawVirtual = await loadMetaJson(dirMetaKey(resolvedPrefix), deps);
  if (rawVirtual !== null) {
    for (const entry of parseDirListing(rawVirtual)) {
      const key =
        entry.isDir && !entry.name.endsWith("/") ? `${entry.name}/` : entry.name;
      if (!entries.has(key)) {
        entries.set(key, { ...entry, name: key });
      }
    }
  }

  if (entries.size === 0 && rawPrefix !== "") {
    return notFound();
  }

  const sorted = Array.from(entries.values()).sort((a, b) => {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
    return a.name.localeCompare(b.name);
  });

  const html = renderAutoindex(url.pathname, sorted);
  return new Response(request.method === "HEAD" ? null : html, {
    status: 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

async function isDirectoryPrefix(
  rawKey: string,
  resolvedKey: string,
  deps: MirrorDeps,
): Promise<boolean> {
  const manifest = await loadSymlinkManifest(deps);
  if (rawKey in manifest.dirs || resolvedKey in manifest.dirs) {
    return true;
  }
  const listed = await deps.bucket.list({
    prefix: `${resolvedKey}/`,
    limit: 1,
  });
  return listed.objects.length > 0 || listed.prefixes.length > 0;
}

function renderAutoindex(pathname: string, entries: DirEntry[]): string {
  const escapedPath = escapeHtml(pathname);
  const lines: string[] = [
    "<!DOCTYPE html>",
    "<html>",
    `<head><meta charset="utf-8"><title>Index of ${escapedPath}</title></head>`,
    "<body>",
    `<h1>Index of ${escapedPath}</h1><hr><pre>`,
  ];

  if (pathname !== "/") {
    lines.push('<a href="../">../</a>');
  }

  for (const entry of entries) {
    const href = encodeURI(entry.name);
    const display = escapeHtml(entry.name);
    const pad = " ".repeat(Math.max(1, 52 - entry.name.length));
    const sizeStr = entry.isDir ? "-" : String(entry.size);
    lines.push(
      `<a href="${href}">${display}</a>${pad}${entry.mtime.padEnd(20, " ")}${sizeStr.padStart(16, " ")}`,
    );
  }

  lines.push("</pre><hr></body>", "</html>", "");
  return lines.join("\n");
}

// --- Metadata cache helpers ---

async function loadMetaJson(
  key: string,
  deps: MirrorDeps,
): Promise<unknown | null> {
  const cacheKey = new Request(`https://internal.flare-reflector/${key}`);
  const cached = await deps.cache.match(cacheKey);
  if (cached) {
    return await cached.json();
  }

  const result = await deps.bucket.get(key);
  if (!result?.body) {
    return null;
  }

  const text = await new Response(result.body).text();
  const parsed: unknown = JSON.parse(text);
  const cacheResponse = new Response(text, {
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": `public, max-age=${META_CACHE_TTL_SECONDS}`,
    },
  });
  await scheduleTask(deps, deps.cache.put(cacheKey, cacheResponse));
  return parsed;
}

async function scheduleTask(
  deps: MirrorDeps,
  promise: Promise<unknown>,
): Promise<void> {
  if (deps.waitUntil) {
    deps.waitUntil(promise);
    return;
  }
  await promise;
}

// --- Pure helpers ---

function normalizePath(pathname: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }

  if (decoded.includes("\0")) {
    return null;
  }

  const collapsed = decoded.replace(/\/{2,}/g, "/");
  for (const seg of collapsed.split("/")) {
    if (seg === ".." || seg === ".") {
      return null;
    }
  }
  return collapsed;
}

function isImmutablePath(rawKey: string): boolean {
  if (rawKey.includes("/latest/")) {
    return false;
  }
  if (
    rawKey.endsWith(".pkg.tar.zst") ||
    rawKey.endsWith(".pkg.tar.zst.sig") ||
    rawKey.endsWith(".pkg.tar.xz") ||
    rawKey.endsWith(".pkg.tar.xz.sig")
  ) {
    return true;
  }
  if (
    (rawKey.startsWith(`${LAYOUT.mirrorPrefix}iso/20`) ||
      rawKey.startsWith(`${LAYOUT.mirrorPrefix}images/v`) ||
      rawKey.startsWith(`${LAYOUT.mirrorPrefix}wsl/20`)) &&
    (rawKey.endsWith(".iso") ||
      rawKey.endsWith(".iso.sig") ||
      rawKey.endsWith(".qcow2") ||
      rawKey.endsWith(".qcow2.sig") ||
      rawKey.endsWith(".tar.zst") ||
      rawKey.endsWith(".tar.zst.sig") ||
      rawKey.endsWith(".wsl") ||
      rawKey.endsWith(".wsl.bundle"))
  ) {
    return true;
  }
  return false;
}

function isBlockedBot(userAgent: string | null): boolean {
  if (!userAgent) return false;
  const lower = userAgent.toLowerCase();
  return AI_BOT_TOKENS.some((token) => lower.includes(token));
}

function guessContentType(key: string): string {
  if (key.endsWith(".sig") || key.endsWith(".asc")) return "application/pgp-signature";
  if (key.endsWith(".zst")) return "application/zstd";
  if (key.endsWith(".gz")) return "application/gzip";
  if (key.endsWith(".xz")) return "application/x-xz";
  if (key.endsWith(".iso")) return "application/x-iso9660-image";
  if (key.endsWith(".txt") || key.endsWith("lastsync") || key.endsWith("lastupdate")) {
    return "text/plain; charset=utf-8";
  }
  return "application/octet-stream";
}

function formatIndexDate(date: Date): string {
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const dd = String(date.getUTCDate()).padStart(2, "0");
  const mon = months[date.getUTCMonth()] ?? "Jan";
  const yyyy = date.getUTCFullYear();
  const hh = String(date.getUTCHours()).padStart(2, "0");
  const mm = String(date.getUTCMinutes()).padStart(2, "0");
  return `${dd}-${mon}-${yyyy} ${hh}:${mm}`;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function redirectTo(url: URL, location: string): Response {
  const target = new URL(location, url.origin);
  return Response.redirect(target.toString(), 301);
}

function notFound(): Response {
  return new Response("404 Not Found\n", {
    status: 404,
    headers: { "Content-Type": "text/plain; charset=utf-8" },
  });
}
