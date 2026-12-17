package main

import (
	"context"
	"flag"
	"fmt"
	"log/slog"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/sphericalkat/flare-reflector/syncer/internal/mirror"
	"github.com/sphericalkat/flare-reflector/syncer/internal/r2store"
	"github.com/sphericalkat/flare-reflector/syncer/internal/source"
)

func main() {
	if err := run(os.Args[1:]); err != nil {
		fmt.Fprintf(os.Stderr, "error: %v\n", err)
		os.Exit(1)
	}
}

func run(args []string) error {
	if len(args) == 0 {
		printUsage()
		return nil
	}

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	logger := slog.New(slog.NewTextHandler(os.Stderr, &slog.HandlerOptions{Level: slog.LevelInfo}))

	switch args[0] {
	case "seed":
		return runSeed(ctx, logger, args[1:])
	case "sync":
		return runSync(ctx, logger, args[1:])
	case "reconcile":
		return runReconcile(ctx, args[1:])
	case "verify":
		return runVerify(ctx, args[1:])
	case "-h", "--help", "help":
		printUsage()
		return nil
	default:
		printUsage()
		return fmt.Errorf("unknown command %q", args[0])
	}
}

func runSeed(ctx context.Context, logger *slog.Logger, args []string) error {
	fs := flag.NewFlagSet("seed", flag.ContinueOnError)
	r2Cfg := bindR2Flags(fs)
	sourceDir := fs.String("source", "/var/www/html/archlinux", "Local Arch Linux mirror directory")
	concurrency := fs.Int("concurrency", 16, "Concurrent R2 upload workers")
	dryRun := fs.Bool("dry-run", false, "Compute plan without writing to R2")
	skipDelete := fs.Bool("skip-delete", false, "Do not delete objects absent from source")
	if err := fs.Parse(args); err != nil {
		return err
	}

	store, err := r2store.New(ctx, *r2Cfg)
	if err != nil {
		return err
	}

	stats, err := mirror.Sync(ctx, source.Local(*sourceDir), store, mirror.SyncOptions{
		Concurrency: *concurrency,
		DryRun:      *dryRun,
		Force:       true,
		SkipDelete:  *skipDelete,
		Logger:      logger,
	})
	if err != nil {
		return err
	}

	fmt.Printf("seed done: uploaded=%d bytes=%d deleted=%d meta=%d duration=%s\n",
		stats.UploadedFiles, stats.UploadedBytes, stats.DeletedFiles, stats.MetaWritten, stats.Duration.Round(time.Millisecond))
	return nil
}

func runSync(ctx context.Context, logger *slog.Logger, args []string) error {
	fs := flag.NewFlagSet("sync", flag.ContinueOnError)
	r2Cfg := bindR2Flags(fs)
	rsyncURL := fs.String("rsync-url", envOrDefault("UPSTREAM_RSYNC_URL", "rsync://ossmirror.mycloud.services/linux/archlinux/"), "Upstream rsync URL")
	httpURL := fs.String("http-url", envOrDefault("UPSTREAM_HTTP_URL", ""), "Optional upstream HTTPS base URL for streaming downloads")
	concurrency := fs.Int("concurrency", 16, "Concurrent upload workers")
	dryRun := fs.Bool("dry-run", false, "Compute plan without writing to R2")
	force := fs.Bool("force", false, "Sync even if lastupdate is unchanged")
	skipDelete := fs.Bool("skip-delete", false, "Do not delete removed objects from R2")
	if err := fs.Parse(args); err != nil {
		return err
	}

	store, err := r2store.New(ctx, *r2Cfg)
	if err != nil {
		return err
	}

	src := source.Upstream(source.UpstreamConfig{
		RsyncURL:    *rsyncURL,
		HTTPBaseURL: *httpURL,
	})
	stats, err := mirror.Sync(ctx, src, store, mirror.SyncOptions{
		Concurrency: *concurrency,
		DryRun:      *dryRun,
		Force:       *force,
		SkipDelete:  *skipDelete,
		Logger:      logger,
	})
	if err != nil {
		return err
	}

	if stats.Skipped {
		fmt.Printf("sync skipped (up to date) in %s\n", stats.Duration.Round(time.Millisecond))
		return nil
	}
	fmt.Printf("sync done: uploaded=%d bytes=%d deleted=%d meta=%d duration=%s\n",
		stats.UploadedFiles, stats.UploadedBytes, stats.DeletedFiles, stats.MetaWritten, stats.Duration.Round(time.Millisecond))
	return nil
}

func runReconcile(ctx context.Context, args []string) error {
	fs := flag.NewFlagSet("reconcile", flag.ContinueOnError)
	r2Cfg := bindR2Flags(fs)
	if err := fs.Parse(args); err != nil {
		return err
	}

	store, err := r2store.New(ctx, *r2Cfg)
	if err != nil {
		return err
	}

	count, err := mirror.Reconcile(ctx, store)
	if err != nil {
		return err
	}
	fmt.Printf("reconciled manifest with %d objects\n", count)
	return nil
}

func runVerify(ctx context.Context, args []string) error {
	fs := flag.NewFlagSet("verify", flag.ContinueOnError)
	baseURL := fs.String("url", "https://mirror.bom.kat.cx", "Base URL of the deployed mirror")
	if err := fs.Parse(args); err != nil {
		return err
	}

	report, err := mirror.Verify(ctx, *baseURL, nil)
	if err != nil {
		return err
	}

	for _, c := range report.Checks {
		mark := "PASS"
		if !c.OK {
			mark = "FAIL"
		}
		fmt.Printf("[%s] %-18s HTTP %-3d  %s (%s)\n", mark, c.Name, c.Status, c.Detail, c.URL)
	}
	if !report.AllOK() {
		return mirror.ErrVerifyFailed
	}
	return nil
}

func bindR2Flags(fs *flag.FlagSet) *r2store.Config {
	cfg := &r2store.Config{}
	fs.StringVar(&cfg.AccountID, "account-id", os.Getenv("R2_ACCOUNT_ID"), "Cloudflare Account ID (env: R2_ACCOUNT_ID)")
	fs.StringVar(&cfg.Bucket, "bucket", envOrDefault("R2_BUCKET", "flare-reflector"), "R2 bucket name (env: R2_BUCKET)")
	fs.StringVar(&cfg.AccessKeyID, "access-key-id", os.Getenv("R2_ACCESS_KEY_ID"), "R2 S3 Access Key ID (env: R2_ACCESS_KEY_ID)")
	fs.StringVar(&cfg.SecretAccessKey, "secret-access-key", os.Getenv("R2_SECRET_ACCESS_KEY"), "R2 S3 Secret Access Key (env: R2_SECRET_ACCESS_KEY)")
	fs.StringVar(&cfg.Endpoint, "endpoint", os.Getenv("R2_ENDPOINT"), "Optional custom S3 endpoint (env: R2_ENDPOINT)")
	return cfg
}

func envOrDefault(key, fallback string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return fallback
}

func printUsage() {
	fmt.Println(`flare-reflector - Arch Linux mirror syncer for Cloudflare R2

Usage:
  flare-reflector <command> [flags]

Commands:
  seed       Resumable initial upload from a local Arch mirror directory
  sync       Diskless incremental sync from an upstream rsync mirror to R2
  reconcile  Rebuild _meta/manifest.json by listing R2 objects
  verify     Run live HTTP checks against a deployed flare-reflector Worker

Run "flare-reflector <command> -h" for command-specific flags.`)
}
