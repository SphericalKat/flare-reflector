import rawLayout from "../../contract/r2-layout.json";

export interface SymlinkRuleSpec {
  readonly id: string;
  readonly pathRegex: string;
  readonly equalCaptures: ReadonlyArray<readonly number[]>;
  readonly targetTemplate: string;
}

export interface R2Layout {
  readonly version: number;
  readonly mirrorPrefix: string;
  readonly metaPrefix: string;
  readonly manifestKey: string;
  readonly symlinksKey: string;
  readonly dirMetaPrefix: string;
  readonly dirMetaRootName: string;
  readonly symlinkRules: readonly SymlinkRuleSpec[];
}

export interface SymlinkManifest {
  readonly dirs: Record<string, string>;
  readonly files: Record<string, string>;
}

export interface DirEntry {
  readonly name: string;
  readonly isDir: boolean;
  readonly size: number;
  readonly mtime: string;
}

export const LAYOUT: R2Layout = rawLayout;

const compiledRules = LAYOUT.symlinkRules.map((rule) => ({
  spec: rule,
  regex: new RegExp(rule.pathRegex),
}));

/**
 * Resolves a path relative to LAYOUT.mirrorPrefix (e.g. "core/os/x86_64/core.db")
 * against declarative symlink rules. Returns null if no rule matches.
 */
export function resolveSymlinkPattern(relPath: string): string | null {
  for (const { spec, regex } of compiledRules) {
    const match = regex.exec(relPath);
    if (!match) continue;

    let capturesMatch = true;
    for (const pair of spec.equalCaptures) {
      const a = pair[0];
      const b = pair[1];
      if (a === undefined || b === undefined || match[a] === undefined || match[a] !== match[b]) {
        capturesMatch = false;
        break;
      }
    }
    if (!capturesMatch) continue;

    return spec.targetTemplate.replace(/\$(\d+)/g, (_, idx: string) => {
      return match[Number(idx)] ?? "";
    });
  }
  return null;
}

/**
 * Maps a resolved R2 directory prefix (e.g. "archlinux/core/os/x86_64/" or "")
 * to its virtual autoindex metadata key.
 */
export function dirMetaKey(resolvedPrefix: string): string {
  const trimmed = resolvedPrefix.replace(/\/$/, "");
  return `${LAYOUT.dirMetaPrefix}${trimmed || LAYOUT.dirMetaRootName}.json`;
}

export function parseSymlinkManifest(raw: unknown): SymlinkManifest {
  if (!raw || typeof raw !== "object") {
    throw new Error("invalid symlinks manifest: expected object");
  }
  const obj = raw as Record<string, unknown>;
  return {
    dirs: toStringMap(obj.dirs, "dirs"),
    files: toStringMap(obj.files, "files"),
  };
}

export function parseDirListing(raw: unknown): readonly DirEntry[] {
  if (!Array.isArray(raw)) {
    throw new Error("invalid dir listing: expected array");
  }
  return raw.map((item, idx) => {
    if (!item || typeof item !== "object") {
      throw new Error(`invalid dir entry at index ${idx}`);
    }
    const rec = item as Record<string, unknown>;
    if (
      typeof rec.name !== "string" ||
      typeof rec.isDir !== "boolean" ||
      typeof rec.size !== "number" ||
      typeof rec.mtime !== "string"
    ) {
      throw new Error(`malformed dir entry at index ${idx}`);
    }
    return {
      name: rec.name,
      isDir: rec.isDir,
      size: rec.size,
      mtime: rec.mtime,
    };
  });
}

function toStringMap(value: unknown, field: string): Record<string, string> {
  if (value === undefined || value === null) {
    return {};
  }
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`invalid symlinks manifest.${field}: expected object`);
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (typeof v !== "string") {
      throw new Error(`invalid symlinks manifest.${field}[${k}]: expected string`);
    }
    out[k] = v;
  }
  return out;
}
