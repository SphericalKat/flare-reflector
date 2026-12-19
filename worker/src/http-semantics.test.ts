import { afterAll, beforeAll, expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { Miniflare } from "miniflare";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

// RFC 9110 preconditions and single-range semantics, checked against the real Worker in Miniflare.

const workerDir = resolve(import.meta.dir, "..");
const bundlePath = resolve(workerDir, ".cloudflare/output/v1/workers/default/bundle/index.js");
const BODY = "0123456789abcdef";
const CONDITIONS = [
  "none",
  "if-none-match:same",
  "if-none-match:other",
  "if-match:same",
  "if-match:other",
  "if-modified-since:last-modified",
  "if-modified-since:past",
  "if-unmodified-since:last-modified",
  "if-unmodified-since:past",
] as const;
type Condition = (typeof CONDITIONS)[number];
type Kind = "immutable" | "mutable";

let mf: Miniflare;
let baseURL: string;
let bucket: Awaited<ReturnType<Miniflare["getR2Bucket"]>>;
let caseNo = 0;

beforeAll(async () => {
  const build = Bun.spawnSync(["./node_modules/.bin/vite", "build"], { cwd: workerDir });
  if (build.exitCode !== 0) throw new Error(`vite build failed:\n${build.stderr.toString()}`);
  mf = new Miniflare({
    cf: { country: "IN" },
    workers: [
      {
        config: {
          name: "flare-reflector",
          compatibilityDate: "2026-12-17",
          compatibilityFlags: ["nodejs_compat"],
          env: { MIRROR_BUCKET: { type: "r2", name: "flare-reflector" } },
          manifest: {
            mainModule: "index.js",
            modules: { "index.js": { type: "esm", contents: readFileSync(bundlePath, "utf8") } },
          },
        },
      },
    ],
  });
  baseURL = (await mf.ready).toString().replace(/\/$/, "");
  bucket = await mf.getR2Bucket("MIRROR_BUCKET");
});

afterAll(async () => {
  await mf?.dispose();
});

const rangeGen = gen.oneOf(
  gen.constantFrom<string | null>(null, "bytes=0-1,3-4", "bytes=abc", "items=0-1"),
  gen.tuple(gen.int({ min: 0, max: 20 }), gen.int({ min: 0, max: 20 })).map(([a, b]) => `bytes=${a}-${b}`),
  gen.int({ min: 0, max: 20 }).map((a) => `bytes=${a}-`),
  gen.int({ min: 0, max: 20 }).map((k) => `bytes=-${k}`),
);

propTest(
  "a file response follows RFC 9110 preconditions and Range",
  { timeout: 120_000 },
  property(
    gen.constantFrom<Kind>("immutable", "mutable"),
    gen.bool(),
    gen.constantFrom<Condition>(...CONDITIONS),
    rangeGen,
    async (kind, warmCache, condition, range, cx) => {
      cx.collect(`${kind}/${warmCache ? "warm" : "cold"}/${condition.split(":")[0]}`);
      // A fresh object per case keeps the edge cache cold unless warmCache says otherwise.
      caseNo += 1;
      const key =
        kind === "immutable"
          ? `archlinux/pool/packages/p${caseNo}-1-1-x86_64.pkg.tar.zst`
          : `archlinux/r${caseNo}/os/x86_64/r${caseNo}.db.tar.gz`;
      await bucket.put(key, BODY);
      const url = `${baseURL}/${key}`;
      const head = await mf.dispatchFetch(url, { method: "HEAD" });
      const etag = head.headers.get("ETag")!;
      const lastModified = head.headers.get("Last-Modified")!;
      if (warmCache) await (await mf.dispatchFetch(url)).text();

      const headers = new Headers();
      const [name, arg] = condition.split(":") as [string, string | undefined];
      if (name !== "none") {
        const past = new Date(Date.parse(lastModified) - 86_400_000).toUTCString();
        headers.set(name, arg === "same" ? etag : arg === "other" ? '"other"' : arg === "past" ? past : lastModified);
      }
      if (range !== null) headers.set("Range", range);

      const res = await mf.dispatchFetch(url, { headers });
      const got = `${res.status} ${await res.text()} ${res.headers.get("Content-Range") ?? ""}`.trim();
      expect(got, `${kind} warm=${warmCache} ${condition} ${range}`).toBe(expectedResponse(condition, range));
    },
  ),
);

function expectedResponse(condition: Condition, range: string | null): string {
  const size = BODY.length;
  const full = `200 ${BODY}`;
  if (condition === "if-match:other" || condition === "if-unmodified-since:past") return "412 Precondition Failed";
  if (condition === "if-none-match:same" || condition === "if-modified-since:last-modified") return "304";
  if (range === null) return full;
  const m = /^bytes=(\d*)-(\d*)$/.exec(range);
  if (!m || (m[1] === "" && m[2] === "")) return full;
  const unsatisfiable = `416 Range Not Satisfiable\n bytes */${size}`;
  let start: number;
  let end: number;
  if (m[1] === "") {
    const suffix = Number(m[2]);
    if (suffix === 0) return unsatisfiable;
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(m[1]);
    if (m[2] !== "" && Number(m[2]) < start) return full;
    if (start >= size) return unsatisfiable;
    end = m[2] === "" ? size - 1 : Math.min(Number(m[2]), size - 1);
  }
  return `206 ${BODY.slice(start, end + 1)} bytes ${start}-${end}/${size}`;
}
