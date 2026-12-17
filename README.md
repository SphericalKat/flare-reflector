# flare-reflector

Cloudflare R2 + Workers Arch Linux mirror with a diskless Go syncer.

## Architecture

- **`worker/`**: TypeScript Cloudflare Worker configured with `cloudflare.config.ts` and the `cf` CLI.
  It serves `/archlinux/*` from R2, resolves package/DB/`latest` symlinks transparently, renders nginx-style `autoindex`, supports `Range` and conditional requests, caches immutable packages at the edge, and blocks AI scrapers.
- **`syncer/`**: Go CLI (`flare-reflector`) that seeds R2 from an existing local mirror and runs diskless hourly incremental syncs via `rsync --list-only` and streaming uploads.

## Cutover Steps

### 1. Create the R2 bucket and credentials

```bash
cf r2 buckets create --name flare-reflector
```

Create an R2 S3 API token with Object Read & Write permissions on `flare-reflector`, then fill in `/etc/flare-reflector.env` on the sync host (see `.env.example`).

### 2. Deploy the Worker to a preview URL

```bash
cd worker
bun install
cf deploy
```

This deploys to `flare-reflector.<your-subdomain>.workers.dev` without touching `mirror.bom.kat.cx`.

### 3. Build and seed from the existing VPS mirror

Cross-compile the syncer for Linux and copy it to the VPS:

```bash
cd syncer
CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -ldflags="-s -w" -o ../bin/flare-reflector ./cmd/flare-reflector
scp ../bin/flare-reflector root@94.136.188.62:/usr/local/bin/flare-reflector
```

On the VPS, seed R2 directly from `/var/www/html/archlinux` (resumable if interrupted):

```bash
set -a && source /etc/flare-reflector.env && set +a
flare-reflector seed --source /var/www/html/archlinux --concurrency 24
```

### 4. Verify before DNS cutover

```bash
flare-reflector verify --url https://flare-reflector.<your-subdomain>.workers.dev
```

Confirm all checks (`robots.txt`, AI bot block, `lastupdate`, `lastsync`, `core.db`, `autoindex`, `iso/latest/`) pass.

### 5. Cut over `mirror.bom.kat.cx`

Remove the existing `A` and `AAAA` DNS records for `mirror.bom.kat.cx` in Cloudflare DNS (so the Worker custom domain can bind cleanly), then deploy in production mode:

```bash
cd worker
cf deploy --mode production
```

Verify the production domain:

```bash
flare-reflector verify --url https://mirror.bom.kat.cx
```

### 6. Enable hourly diskless sync and retire old VPS mirrors

Install the systemd units from `deploy/`:

```bash
cp deploy/flare-reflector-sync.service deploy/flare-reflector-sync.timer /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now flare-reflector-sync.timer
```

Once verified, remove the old OpenMirror cron entries (`archlinux`, `ctan`, `termux`, `goaccess`) and `/var/www/html/{archlinux,ctan,termux}` from the VPS.
