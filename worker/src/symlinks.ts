import layout from "../../contract/r2-layout.json";
import type { AppContext } from "./middleware.ts";

export interface DirectoryEntry {
  name: string;
  isDir: boolean;
  size: number;
  mtime: string;
}

interface SymlinkMap {
  dirs: Record<string, string>;
  files: Record<string, string>;
}

const MIRROR_ROOT = layout.mirrorPrefix.replace(/\/$/, "");

// Purely in-memory rewrite for standard Arch repo symlinks (no R2 lookup).
// Any other distro path passes through unchanged.
export function guessDirectBucketPath(path: string): string {
  // Rewrite standard Arch repo symlinks without storing 32k+ entries in _meta/symlinks.json:
  //   <root>/<repo>/os/x86_64/<pkg>.pkg.tar.* -> <root>/pool/packages/<pkg>.pkg.tar.*
  //   <root>/<repo>/os/x86_64/<repo>.(db|files) -> <root>/<repo>/os/x86_64/<repo>.(db|files).tar.gz
  const parts = path.split("/");
  if (parts.length === 5 && parts[0] === MIRROR_ROOT && parts[2] === "os" && parts[3] === "x86_64") {
    const repo = parts[1]!;
    const file = parts[4]!;
    if (file.includes(".pkg.tar.")) return `${MIRROR_ROOT}/pool/packages/${file}`;
    if (file === `${repo}.db` || file === `${repo}.files`) return `${path}.tar.gz`;
  }
  return path;
}

export async function resolveSymlinkPath(c: AppContext, path: string): Promise<string> {
  const symlinks = await getSymlinkMap(c);

  // Follow any folder symlink first (e.g. archlinux/iso/latest/foo -> archlinux/iso/2026.12.01/foo).
  const resolved = expandFolderSymlink(path, symlinks.dirs);

  // Follow any exact file symlink recorded in _meta/symlinks.json.
  if (symlinks.files[resolved]) {
    return symlinks.files[resolved];
  }

  return guessDirectBucketPath(resolved);
}

export async function resolveDirectory(
  c: AppContext,
  requestedFolder: string,
): Promise<{ r2FolderPrefix: string; symlinkEntries: DirectoryEntry[] }> {
  const symlinks = await getSymlinkMap(c);
  const r2FolderPrefix = expandFolderSymlink(requestedFolder, symlinks.dirs);

  const folderName = r2FolderPrefix.replace(/\/$/, "") || layout.dirMetaRootName;
  const dirIndexKey = `${layout.dirMetaPrefix}${folderName}.json`;
  const symlinkEntries = (await readCachedJson<DirectoryEntry[]>(c, dirIndexKey)) ?? [];

  return { r2FolderPrefix, symlinkEntries };
}

export async function isSymlinkFolder(c: AppContext, folderPath: string): Promise<boolean> {
  const symlinks = await getSymlinkMap(c);
  return folderPath in symlinks.dirs;
}

function expandFolderSymlink(path: string, folderSymlinks: Record<string, string>): string {
  const longestFirst = Object.keys(folderSymlinks).sort((a, b) => b.length - a.length);
  for (const link of longestFirst) {
    const target = folderSymlinks[link];
    if (!target) continue;
    if (path === link) return target;
    if (path.startsWith(`${link}/`)) return target + path.slice(link.length);
  }
  return path;
}

async function getSymlinkMap(c: AppContext): Promise<SymlinkMap> {
  const data = await readCachedJson<Partial<SymlinkMap>>(c, layout.symlinksKey);
  return { dirs: data?.dirs ?? {}, files: data?.files ?? {} };
}

async function readCachedJson<T>(c: AppContext, key: string): Promise<T | null> {
  // caches.default requires a valid http(s) Request as a key; this synthetic host is never fetched.
  const cacheKey = new Request(`https://internal.flare-reflector/${key}`);
  const cached = await caches.default.match(cacheKey);
  if (cached) return (await cached.json()) as T;

  const object = await c.env.MIRROR_BUCKET.get(key);
  if (!object) return null;

  const text = await object.text();
  c.executionCtx.waitUntil(
    caches.default.put(
      cacheKey,
      new Response(text, {
        headers: {
          "Content-Type": "application/json",
          "Cache-Control": "public, max-age=300",
        },
      }),
    ),
  );
  return JSON.parse(text) as T;
}
