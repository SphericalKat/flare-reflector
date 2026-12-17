import layout from "../../contract/r2-layout.json";
import type { AppContext } from "./middleware.ts";

const META_CACHE_TTL = 60;

export interface DirEntry {
  name: string;
  isDir: boolean;
  size: number;
  mtime: string;
}

interface SymlinkManifest {
  dirs: Record<string, string>;
  files: Record<string, string>;
}

const SYMLINK_RULES = layout.symlinkRules.map((rule) => ({
  ...rule,
  regex: new RegExp(rule.pathRegex),
}));

// Resolves candidate R2 keys for a requested path: pattern rule first (no R2 read),
// then _meta/symlinks.json as fallback for non-standard symlinks.
export async function resolveKeys(c: AppContext, rawKey: string): Promise<string[]> {
  const candidates: string[] = [];

  if (rawKey.startsWith(layout.mirrorPrefix)) {
    const relPath = rawKey.slice(layout.mirrorPrefix.length);
    for (const rule of SYMLINK_RULES) {
      const match = rule.regex.exec(relPath);
      if (!match) continue;
      const capturesMatch = rule.equalCaptures.every(
        ([a, b]) =>
          a !== undefined && b !== undefined && match[a] !== undefined && match[a] === match[b],
      );
      if (!capturesMatch) continue;
      const target = rule.targetTemplate.replace(
        /\$(\d+)/g,
        (_, i: string) => match[Number(i)] ?? "",
      );
      candidates.push(`${layout.mirrorPrefix}${target}`);
      break;
    }
  }

  const manifest = await loadSymlinks(c);
  const dirResolved = rewriteDirPrefix(rawKey, manifest.dirs);
  const manifestKey = manifest.files[dirResolved] ?? dirResolved;
  if (!candidates.includes(manifestKey)) {
    candidates.push(manifestKey);
  }

  return candidates;
}

// Resolves a directory prefix through _meta/symlinks.json and loads any virtual
// symlink entries from _meta/dirs/<prefix>.json for autoindex.
export async function resolveDir(
  c: AppContext,
  rawPrefix: string,
): Promise<{ prefix: string; virtualEntries: DirEntry[] }> {
  const manifest = await loadSymlinks(c);
  const prefix = rewriteDirPrefix(rawPrefix, manifest.dirs);
  const dirKey = `${layout.dirMetaPrefix}${prefix.replace(/\/$/, "") || layout.dirMetaRootName}.json`;
  const virtualEntries = (await loadMetaJson<DirEntry[]>(c, dirKey)) ?? [];
  return { prefix, virtualEntries };
}

export async function isSymlinkDir(c: AppContext, key: string): Promise<boolean> {
  const manifest = await loadSymlinks(c);
  return key in manifest.dirs;
}

function rewriteDirPrefix(key: string, dirs: Record<string, string>): string {
  const trailing = key.endsWith("/");
  const trimmed = trailing ? key.slice(0, -1) : key;
  for (const link of Object.keys(dirs).sort((a, b) => b.length - a.length)) {
    const target = dirs[link];
    if (!target) continue;
    if (trimmed === link) return trailing ? `${target}/` : target;
    if (key.startsWith(`${link}/`)) return `${target}${key.slice(link.length)}`;
  }
  return key;
}

async function loadSymlinks(c: AppContext): Promise<SymlinkManifest> {
  const data = await loadMetaJson<Partial<SymlinkManifest>>(c, layout.symlinksKey);
  return { dirs: data?.dirs ?? {}, files: data?.files ?? {} };
}

async function loadMetaJson<T>(c: AppContext, key: string): Promise<T | null> {
  const cacheKey = new Request(`https://internal.flare-reflector/${key}`);
  const cached = await caches.default.match(cacheKey);
  if (cached) return (await cached.json()) as T;

  const obj = await c.env.MIRROR_BUCKET.get(key);
  if (!obj) return null;

  const text = await obj.text();
  c.executionCtx.waitUntil(
    caches.default.put(
      cacheKey,
      new Response(text, {
        headers: {
          "Content-Type": "application/json",
          "Cache-Control": `public, max-age=${META_CACHE_TTL}`,
        },
      }),
    ),
  );
  return JSON.parse(text) as T;
}
