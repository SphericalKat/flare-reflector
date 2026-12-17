// R2 has no native symlinks, so this module maps an Arch mirror URL to its real R2 object path:
//   1. Explicit symlinks in _meta/symlinks.json (iso/latest, versionless ISOs, non-standard links)
//   2. Standard Arch rules in contract/r2-layout.json (packages -> pool/packages/, *.db -> *.db.tar.gz)
//   3. Otherwise the path itself (regular files like lastsync, lastupdate, *.db.tar.gz)

import layout from "../../contract/r2-layout.json";
import type { AppContext } from "./middleware.ts";

const METADATA_CACHE_SECONDS = 60;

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

const PATTERN_RULES = layout.symlinkRules.map((rule) => ({
  ...rule,
  regex: new RegExp(rule.pathRegex),
}));

/** Maps a requested Arch mirror path (e.g. "archlinux/core/os/x86_64/core.db") to its real R2 object path. */
export async function resolveBucketPath(c: AppContext, requestedPath: string): Promise<string> {
  // 1. Check explicit symlinks recorded by the syncer in _meta/symlinks.json.
  const symlinkMap = await loadSymlinkMap(c);
  const afterFolderSymlink = rewriteFolderSymlink(requestedPath, symlinkMap.dirs);
  if (afterFolderSymlink in symlinkMap.files) {
    return symlinkMap.files[afterFolderSymlink]!;
  }
  if (afterFolderSymlink !== requestedPath) {
    return afterFolderSymlink;
  }

  // 2. Apply standard Arch symlink rules (packages -> pool/packages/, repo.db -> repo.db.tar.gz).
  if (requestedPath.startsWith(layout.mirrorPrefix)) {
    const pathInsideMirror = requestedPath.slice(layout.mirrorPrefix.length);
    for (const rule of PATTERN_RULES) {
      const match = rule.regex.exec(pathInsideMirror);
      if (!match) continue;

      // equalCaptures checks that two capture groups matched the same text (e.g. repo == db name)
      // without regex backreferences, so the same JSON rule runs in both Go RE2 and JS RegExp.
      const capturesEqual = rule.equalCaptures.every(
        ([a, b]) =>
          a !== undefined && b !== undefined && match[a] !== undefined && match[a] === match[b],
      );
      if (!capturesEqual) continue;

      const expandedTarget = rule.targetTemplate.replace(
        /\$(\d+)/g,
        (_, groupIndex: string) => match[Number(groupIndex)] ?? "",
      );
      return `${layout.mirrorPrefix}${expandedTarget}`;
    }
  }

  // 3. Regular file stored directly at its requested path.
  return requestedPath;
}

/**
 * Resolves a folder symlink (e.g. "archlinux/iso/latest/" -> "archlinux/iso/2026.12.01/")
 * and loads the symlink entries that belong in that folder from _meta/dirs/<folder>.json.
 */
export async function resolveDirectory(
  c: AppContext,
  requestedFolder: string,
): Promise<{ r2FolderPrefix: string; symlinkEntries: DirectoryEntry[] }> {
  const symlinkMap = await loadSymlinkMap(c);
  const r2FolderPrefix = rewriteFolderSymlink(requestedFolder, symlinkMap.dirs);

  const folderName = r2FolderPrefix.replace(/\/$/, "") || layout.dirMetaRootName;
  const dirIndexKey = `${layout.dirMetaPrefix}${folderName}.json`;
  const symlinkEntries = (await readCachedJson<DirectoryEntry[]>(c, dirIndexKey)) ?? [];

  return { r2FolderPrefix, symlinkEntries };
}

export async function isSymlinkFolder(c: AppContext, folderPath: string): Promise<boolean> {
  const symlinkMap = await loadSymlinkMap(c);
  return folderPath in symlinkMap.dirs;
}

function rewriteFolderSymlink(path: string, folderSymlinks: Record<string, string>): string {
  const endsWithSlash = path.endsWith("/");
  const withoutSlash = endsWithSlash ? path.slice(0, -1) : path;

  // Match longest prefix first so nested folder symlinks resolve to the most specific target.
  const sortedLinks = Object.keys(folderSymlinks).sort((a, b) => b.length - a.length);
  for (const link of sortedLinks) {
    const target = folderSymlinks[link];
    if (!target) continue;
    if (withoutSlash === link) return endsWithSlash ? `${target}/` : target;
    if (path.startsWith(`${link}/`)) return `${target}${path.slice(link.length)}`;
  }
  return path;
}

async function loadSymlinkMap(c: AppContext): Promise<SymlinkMap> {
  const data = await readCachedJson<Partial<SymlinkMap>>(c, layout.symlinksKey);
  return { dirs: data?.dirs ?? {}, files: data?.files ?? {} };
}

async function readCachedJson<T>(c: AppContext, metadataKey: string): Promise<T | null> {
  // caches.default requires a valid http(s) Request as a key; this synthetic host is never fetched.
  const cacheKey = new Request(`https://internal.flare-reflector/${metadataKey}`);
  const cached = await caches.default.match(cacheKey);
  if (cached) return (await cached.json()) as T;

  const object = await c.env.MIRROR_BUCKET.get(metadataKey);
  if (!object) return null;

  const jsonText = await object.text();
  c.executionCtx.waitUntil(
    caches.default.put(
      cacheKey,
      new Response(jsonText, {
        headers: {
          "Content-Type": "application/json",
          "Cache-Control": `public, max-age=${METADATA_CACHE_SECONDS}`,
        },
      }),
    ),
  );
  return JSON.parse(jsonText) as T;
}
