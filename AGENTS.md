# AGENTS.md

`flare-reflector` mirrors Arch Linux into Cloudflare R2 via a diskless Go syncer (`syncer/`) and serves it via a TypeScript Cloudflare Worker (`worker/`).

## Cloudflare Tooling
- Use the `cf` CLI (`cloudflare.config.ts` + `@cloudflare/vite-plugin`), `cf workers types`, `cf build`, and `cf deploy`.
- Keep the production custom domain (`mirror.bom.kat.cx`) gated behind `mode === "production"` in `worker/cloudflare.config.ts`, and deploy previews with `cf deploy --mode preview` (since `cf deploy` defaults `mode` to `"production"`).

## Architecture & Seams
- **Deep modules**: hide orchestration, parsing, and policy behind small interfaces (`mirror.Sync`, `mirror.Reconcile`, `mirror.Verify` in Go; Hono route table in `worker/src/index.ts`, guard in `middleware.ts`, handlers in `objects.ts` / `autoindex.ts`, and symlink resolution in `symlinks.ts`). Leave AI bot blocking to Cloudflare Dashboard rather than Worker code.
- **Inward dependencies**: `syncer/internal/mirror` owns its ports (`Store`, `Source`, `HTTPDoer`, `ObjectInfo`). Adapters (`internal/r2store`, `internal/source`) depend on `mirror`.
- **Direct Cloudflare runtime in Worker**: use `env.MIRROR_BUCKET` (`R2Bucket`), `caches.default`, and `ctx.waitUntil` directly in `worker/src/`, and test against real `Miniflare` (`worker/src/index.test.ts`, `e2e/e2e.test.ts`) instead of hand-rolling R2/Cache wrapper interfaces.
- **Interface-level tests**: test Go syncer seams with in-memory adapters (`mirror_test.go`, `source_test.go`), and test the Worker + cross-tier flow against Miniflare.

## Cross-Tier Contract
- **When editing R2 keys, `_meta/` schemas, or symlink rewrite rules**: edit `contract/r2-layout.json`, copy the identical JSON to `syncer/internal/mirror/r2-layout.json` (required for standalone `syncer/Dockerfile` `//go:embed` builds), and update `contract/conformance.json`.
- Keep `symlinkRules` regexes compatible with both Go RE2 and JS `RegExp` (use `equalCaptures` instead of backreferences).

## Arch Mirror Invariants
- **5-phase sync order**: upload payloads (`pool/`, `iso/`, `images/`, `wsl/`) -> repo databases (`*.db.*`, `*.files.*`) -> Worker metadata (`_meta/symlinks.json`, `_meta/dirs/*.json`) -> `lastupdate` and fresh UTC `lastsync` -> deletes and `_meta/manifest.json`.
- **Target-verified symlink omission**: omit a symlink from `_meta/symlinks.json` only when a contract pattern rule matches AND expands to the exact resolved target.
- **Cache policy**: serve immutable artifacts (`*.pkg.tar.*`, dated `iso/`/`images/`/`wsl/` <= 500 MiB) with `public, max-age=31536000, immutable` and edge caching; serve `lastsync`, `lastupdate`, `*.db*`, `*.files*`, `*/latest/*`, and HTML autoindex with `no-store`.
- **When planning cutover or VPS migration**: read `README.md`.

## Verification
Before concluding any code change, every check must pass:
- `worker/`: `bun test && bun run typecheck && cf build`
- `syncer/`: `go test -race ./... && go vet ./... && go build ./...`
- repo root: `bun test e2e/e2e.test.ts`
