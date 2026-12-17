// Generates nginx-style HTML directory listings ("autoindex") for URLs ending in "/".
// Combines real objects/subfolders in R2 with symlink entries recorded by the Go syncer
// under _meta/dirs/*.json (for example, package symlinks inside core/os/x86_64/ and iso/latest/).

import layout from "../../contract/r2-layout.json";
import type { AppContext } from "./middleware.ts";
import { isSymlinkFolder, resolveDirectory, type DirectoryEntry } from "./symlinks.ts";

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export async function serveDirectoryListing(c: AppContext): Promise<Response> {
  const requestedFolder = c.req.path.slice(1);
  const { r2FolderPrefix, symlinkEntries } = await resolveDirectory(c, requestedFolder);
  const entriesByName = new Map<string, DirectoryEntry>();

  // 1. List real subfolders and files stored in R2 under this prefix.
  let cursor: string | undefined;
  do {
    const page = await c.env.MIRROR_BUCKET.list({
      prefix: r2FolderPrefix,
      delimiter: "/",
      cursor,
      limit: 1000,
    });

    for (const subfolder of page.delimitedPrefixes) {
      // Hide the syncer's internal _meta/ bookkeeping folder from the root directory listing.
      if (subfolder === layout.metaPrefix) continue;
      const name = subfolder.slice(r2FolderPrefix.length);
      if (name) {
        entriesByName.set(name, { name, isDir: true, size: 0, mtime: "-" });
      }
    }

    for (const file of page.objects) {
      const name = file.key.slice(r2FolderPrefix.length);
      if (!name || name.includes("/")) continue;
      const uploaded = file.uploaded;
      const mtime =
        `${String(uploaded.getUTCDate()).padStart(2, "0")}-${MONTHS[uploaded.getUTCMonth()] ?? "Jan"}-${uploaded.getUTCFullYear()} ` +
        `${String(uploaded.getUTCHours()).padStart(2, "0")}:${String(uploaded.getUTCMinutes()).padStart(2, "0")}`;
      entriesByName.set(name, { name, isDir: false, size: file.size, mtime });
    }

    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);

  // 2. Merge symlinks that belong in this folder (real R2 files take precedence on name collision).
  for (const entry of symlinkEntries) {
    const displayName = entry.isDir && !entry.name.endsWith("/") ? `${entry.name}/` : entry.name;
    if (!entriesByName.has(displayName)) {
      entriesByName.set(displayName, { ...entry, name: displayName });
    }
  }

  // Return 404 for unknown subdirectories, while still allowing an empty root "/" page.
  if (entriesByName.size === 0 && requestedFolder !== "") {
    return c.text("404 Not Found\n", 404);
  }

  // 3. Render nginx-style HTML index (folders first, then files alphabetically).
  const sortedEntries = Array.from(entriesByName.values()).sort((a, b) =>
    a.isDir !== b.isDir ? (a.isDir ? -1 : 1) : a.name.localeCompare(b.name),
  );

  const requestPath = c.req.path;
  const escapeHtml = (s: string) =>
    s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

  const lines = sortedEntries.map((entry) => {
    const padding = " ".repeat(Math.max(1, 52 - entry.name.length));
    const sizeText = entry.isDir ? "-" : String(entry.size);
    return `<a href="${encodeURI(entry.name)}">${escapeHtml(entry.name)}</a>${padding}${entry.mtime.padEnd(20, " ")}${sizeText.padStart(16, " ")}`;
  });

  const parentLink = requestPath === "/" ? "" : '<a href="../">../</a>\n';
  const html =
    `<!DOCTYPE html>\n<html>\n` +
    `<head><meta charset="utf-8"><title>Index of ${escapeHtml(requestPath)}</title></head>\n` +
    `<body>\n<h1>Index of ${escapeHtml(requestPath)}</h1><hr><pre>\n` +
    `${parentLink}${lines.join("\n")}\n</pre><hr></body>\n</html>\n`;

  c.header("Cache-Control", "no-store");
  return c.html(html);
}

/** Reports whether a path without a trailing "/" actually refers to a folder (so we can 301 redirect). */
export async function isExistingFolder(
  c: AppContext,
  requestedPath: string,
  resolvedPath: string,
): Promise<boolean> {
  if ((await isSymlinkFolder(c, requestedPath)) || (await isSymlinkFolder(c, resolvedPath))) {
    return true;
  }
  const page = await c.env.MIRROR_BUCKET.list({ prefix: `${resolvedPath}/`, limit: 1 });
  return page.objects.length > 0 || page.delimitedPrefixes.length > 0;
}
