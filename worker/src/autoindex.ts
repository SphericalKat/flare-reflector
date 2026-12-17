import layout from "../../contract/r2-layout.json";
import type { AppContext } from "./middleware.ts";
import { isSymlinkDir, resolveDir, type DirEntry } from "./symlinks.ts";

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export async function serveDirectory(c: AppContext): Promise<Response> {
  const rawPrefix = c.get("key");
  const { prefix, virtualEntries } = await resolveDir(c, rawPrefix);
  const entries = new Map<string, DirEntry>();

  let cursor: string | undefined;
  do {
    const listed = await c.env.MIRROR_BUCKET.list({ prefix, delimiter: "/", cursor, limit: 1000 });

    for (const p of listed.delimitedPrefixes) {
      if (p === layout.metaPrefix) continue;
      const name = p.slice(prefix.length);
      if (name) entries.set(name, { name, isDir: true, size: 0, mtime: "-" });
    }

    for (const obj of listed.objects) {
      const name = obj.key.slice(prefix.length);
      if (!name || name.includes("/")) continue;
      const d = obj.uploaded;
      const mtime =
        `${String(d.getUTCDate()).padStart(2, "0")}-${MONTHS[d.getUTCMonth()] ?? "Jan"}-${d.getUTCFullYear()} ` +
        `${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}`;
      entries.set(name, { name, isDir: false, size: obj.size, mtime });
    }

    cursor = listed.truncated ? listed.cursor : undefined;
  } while (cursor);

  for (const entry of virtualEntries) {
    const name = entry.isDir && !entry.name.endsWith("/") ? `${entry.name}/` : entry.name;
    if (!entries.has(name)) {
      entries.set(name, { ...entry, name });
    }
  }

  if (entries.size === 0 && rawPrefix !== "") {
    return c.text("404 Not Found\n", 404);
  }

  const sorted = Array.from(entries.values()).sort((a, b) =>
    a.isDir !== b.isDir ? (a.isDir ? -1 : 1) : a.name.localeCompare(b.name),
  );

  const pathname = c.get("path");
  const escape = (s: string) =>
    s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  const rows = sorted.map((e) => {
    const pad = " ".repeat(Math.max(1, 52 - e.name.length));
    const size = e.isDir ? "-" : String(e.size);
    return `<a href="${encodeURI(e.name)}">${escape(e.name)}</a>${pad}${e.mtime.padEnd(20, " ")}${size.padStart(16, " ")}`;
  });
  const parent = pathname === "/" ? "" : '<a href="../">../</a>\n';
  const html = `<!DOCTYPE html>\n<html>\n<head><meta charset="utf-8"><title>Index of ${escape(pathname)}</title></head>\n<body>\n<h1>Index of ${escape(pathname)}</h1><hr><pre>\n${parent}${rows.join("\n")}\n</pre><hr></body>\n</html>\n`;

  c.header("Cache-Control", "no-store");
  return c.html(html);
}

export async function isDirectory(
  c: AppContext,
  rawKey: string,
  resolvedKey: string,
): Promise<boolean> {
  if ((await isSymlinkDir(c, rawKey)) || (await isSymlinkDir(c, resolvedKey))) {
    return true;
  }
  const listed = await c.env.MIRROR_BUCKET.list({ prefix: `${resolvedKey}/`, limit: 1 });
  return listed.objects.length > 0 || listed.delimitedPrefixes.length > 0;
}
