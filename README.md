# flare-reflector

`flare-reflector` runs an Arch Linux mirror on Cloudflare R2 and Cloudflare Workers.
It replaces a traditional VPS + nginx + local disk mirror so you pay for ~125 GB of R2 storage instead of a big server and bandwidth bills.

There are two parts to the repo:

- `syncer/` is a Go CLI that copies an Arch Linux mirror into R2.
  It can seed from an existing local mirror on disk, or run diskless hourly syncs directly from an upstream `rsync` mirror.
- `worker/` is a small Hono Cloudflare Worker sitting in front of the R2 bucket.
  It serves packages, repo databases, ISOs, and HTML directory listings over HTTPS.

## How it works

R2 is flat object storage.
It has no symlinks and no built-in directory listings, while an Arch Linux mirror relies heavily on both.
On disk, `archlinux/core/os/x86_64/acl-2.4.0-1-x86_64.pkg.tar.zst` is a symlink to `archlinux/pool/packages/acl-2.4.0-1-x86_64.pkg.tar.zst`, `core.db` is a symlink to `core.db.tar.gz`, and `iso/latest` points to the current monthly ISO folder.

Duplicating all 32,000+ package symlinks in R2 would double storage and upload volume.
Instead, `flare-reflector` stores each real file once and resolves symlinks in the Worker:

1. `contract/r2-layout.json` defines the two predictable Arch patterns (packages under `*/os/x86_64/*.pkg.tar.*` map to `pool/packages/`, and `<repo>.(db|files)` maps to `<repo>.(db|files).tar.gz`).
   Both the Go syncer and the TypeScript Worker share this file.
2. Everything else (`iso/latest`, `images/latest`, `wsl/latest`, versionless ISO/image names, and any non-standard symlink) is recorded by the syncer in `_meta/symlinks.json`.
3. For browsable HTML directory listings (`autoindex`), the syncer writes the symlink entries for each directory into `_meta/dirs/<path>.json`.
   The Worker merges those with `bucket.list()` when a request ends in `/`.
4. Requests to `/_meta/*` return `404` so internal bookkeeping files are never exposed.

During each sync, `flare-reflector` uploads in Arch-safe order so `pacman` never sees a repo database pointing at a package that is not in `pool/` yet:

1. Upload new or changed files in `pool/`, `iso/`, `images/`, and `wsl/`.
2. Upload updated repo databases (`*.db.tar.gz`, `*.files.tar.gz`).
3. Write `_meta/symlinks.json` and `_meta/dirs/*.json`.
4. Upload `lastupdate` and write a fresh UTC `lastsync`.
5. Delete removed objects and stale `_meta/dirs/*.json` listings, and save `_meta/manifest.json`.

Immutable files (`*.pkg.tar.*` and dated releases under `iso/`, `images/`, and `wsl/` up to 500 MiB) are served with `Cache-Control: public, max-age=31536000, immutable` and cached in the local Cloudflare POP via `caches.default`.
Mutable files (`lastsync`, `lastupdate`, `*.db*`, `*.files*`, `*/latest/*`, and HTML directory listings) are served with `Cache-Control: no-store`.

## Requirements

- A Cloudflare account with R2 enabled (Workers Paid $5/mo plan is recommended so traffic spikes do not hit the free daily request cap).
- The [Cloudflare CLI (`cf`)](https://developers.cloudflare.com/cf/), [Bun](https://bun.sh/), Go 1.24+, and `rsync`.
- An R2 S3 API token scoped to **Object Read & Write** on your bucket.

## Setup and deployment

### 1. Create the R2 bucket and credentials

Create the bucket:

```sh
cf r2 buckets create --name flare-reflector
```

Create an R2 Account API token in the Cloudflare Dashboard with **Object Read & Write** permission on `flare-reflector`.
Copy `.env.example` and fill in `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, and `R2_SECRET_ACCESS_KEY`.

### 2. Deploy the Worker to a preview URL

Edit `worker/cloudflare.config.ts` if you want a different bucket name or production hostname.
Deploy to `*.workers.dev` first so you can test before touching DNS:

```sh
cd worker
bun install
cf deploy --mode preview
```

Note that `cf deploy` defaults `mode` to `"production"`, which binds the custom domain in `cloudflare.config.ts`.
Always pass `--mode preview` until you are ready to cut over DNS.

### 3. Seed the bucket

If you already run an Arch mirror on a VPS, seed directly from disk instead of pulling ~125 GB from an upstream mirror.
Build a static Linux binary and copy it over:

```sh
cd syncer
CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -ldflags="-s -w" -o ../bin/flare-reflector ./cmd/flare-reflector
scp ../bin/flare-reflector root@your-vps:/usr/local/bin/flare-reflector
```

Put your R2 credentials in `/etc/flare-reflector.env` (`chmod 600`) and run the seed:

```sh
set -a && source /etc/flare-reflector.env && set +a
flare-reflector seed --source /var/www/html/archlinux --concurrency 24
```

`seed` checkpoints `_meta/manifest.json` if interrupted, so re-running it picks up where it left off.
If you are starting from scratch with no local mirror, run `flare-reflector sync --force` instead.

### 4. Verify the preview deployment

Run the built-in verifier against your preview URL:

```sh
flare-reflector verify --url https://flare-reflector.<your-subdomain>.workers.dev
```

It checks `/robots.txt`, `lastupdate`, `lastsync`, `core.db` symlink resolution, the `/archlinux/` directory index, and `iso/latest/`.

### 5. Cut over your domain

In Cloudflare DNS, remove any existing `A` and `AAAA` records for your mirror hostname (for example `mirror.bom.kat.cx`) so the Worker custom domain can bind cleanly.
Then deploy in production mode:

```sh
cd worker
cf deploy --mode production
```

Verify the production URL:

```sh
flare-reflector verify --url https://mirror.bom.kat.cx
```

If you want to block AI scrapers, turn on Cloudflare's built-in **Block AI Scrapers and Crawlers** toggle in the dashboard rather than adding bot lists to the Worker.

## Ongoing hourly sync

Once seeded, `flare-reflector sync` runs without keeping a copy of the mirror on disk.
It checks upstream `lastupdate` against R2 and exits immediately if nothing changed.
When upstream has changed, it runs `rsync --list-only` to get the file tree, diffs against `_meta/manifest.json`, and streams only the changed files into R2.

You can run it two ways:

- **GitHub Actions (no VPS needed)**: `.github/workflows/sync.yml` runs `flare-reflector sync` every hour.
  Add `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, and `R2_SECRET_ACCESS_KEY` as repository Actions secrets.
- **Linux host (systemd timer)**: install `deploy/flare-reflector-sync.service` and `deploy/flare-reflector-sync.timer` into `/etc/systemd/system/` and run `systemctl enable --now flare-reflector-sync.timer`.
  There is also a `syncer/Dockerfile` if you prefer running it in a container.

If `_meta/manifest.json` ever gets out of sync with the bucket, rebuild it from R2 with:

```sh
flare-reflector reconcile
```

## Development and tests

Worker tests run against real Miniflare (`workerd` + R2), and the end-to-end test compiles the Go syncer, seeds a temporary Arch tree into Miniflare's R2 bucket through an S3 bridge, and verifies it against the built Worker.

```sh
# Worker tests, typecheck, and build
cd worker && bun test && bun run typecheck && cf build

# Go syncer tests, vet, and build
cd syncer && go test -race ./... && go vet ./... && go build ./...

# Cross-tier end-to-end test (from repo root)
bun test e2e/e2e.test.ts
```

## Limitations

- **HTTP/HTTPS only**: Cloudflare Workers cannot serve raw TCP port 873 (`rsync://`).
  `pacman` only uses HTTP/HTTPS, so this works fine for end users, but downstream mirrors cannot `rsync` from you.
- **512 MB per-file edge cache limit**: Cloudflare's Cache API caps cached objects at 512 MB on Free/Pro plans.
  Files larger than 500 MiB (like the Arch ISO) bypass `caches.default` and stream straight from R2.
