package mirror

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"path"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// Sync performs an Arch-safe phased sync (or initial seed when opts.Force is true)
// from src into store.
func Sync(ctx context.Context, src Source, store Store, opts SyncOptions) (SyncStats, error) {
	start := time.Now()
	logger := opts.Logger
	if logger == nil {
		logger = slog.Default()
	}
	if opts.Concurrency <= 0 {
		opts.Concurrency = 16
	}
	if opts.MaxRetries <= 0 {
		opts.MaxRetries = 3
	}

	if !opts.Force {
		changed, err := hasUpstreamChanged(ctx, src, store)
		if err != nil {
			logger.Warn("lastupdate pre-check failed, proceeding with full scan", "error", err)
		} else if !changed {
			logger.Info("upstream lastupdate unchanged, skipping sync")
			return SyncStats{Skipped: true, Duration: time.Since(start)}, nil
		}
	}

	logger.Info("scanning source mirror tree")
	rawEntries, err := src.Scan(ctx)
	if err != nil {
		return SyncStats{}, fmt.Errorf("scan source: %w", err)
	}
	tr, err := buildTree(rawEntries)
	if err != nil {
		return SyncStats{}, fmt.Errorf("validate source tree: %w", err)
	}
	logger.Info("source scan complete",
		"files", len(tr.files),
		"symlinks", len(tr.symlinks),
		"dirs", len(tr.dirs),
	)

	m, err := loadManifest(ctx, store)
	if err != nil {
		return SyncStats{}, fmt.Errorf("load manifest: %w", err)
	}

	plan := buildSyncPlan(tr, m)
	logger.Info("sync plan computed",
		"payloadUploads", len(plan.payloadUploads),
		"dbUploads", len(plan.dbUploads),
		"timestampUploads", len(plan.timestampUploads),
		"deletes", len(plan.deletes),
	)

	if opts.DryRun {
		return SyncStats{
			UploadedFiles: len(plan.payloadUploads) + len(plan.dbUploads) + len(plan.timestampUploads),
			DeletedFiles:  len(plan.deletes),
			Duration:      time.Since(start),
		}, nil
	}

	var stats SyncStats

	// Phase 1: Payload files (pool/, iso/, images/, wsl/, etc.)
	n, bytesUploaded, err := uploadEntries(ctx, src, store, plan.payloadUploads, opts.Concurrency, opts.MaxRetries, m, logger)
	stats.UploadedFiles += n
	stats.UploadedBytes += bytesUploaded
	if err != nil {
		_ = saveManifest(ctx, store, m)
		return stats, fmt.Errorf("phase 1 (payloads): %w", err)
	}

	// Phase 2: Repo databases (*.db.tar.gz, *.files.tar.gz, .old)
	n, bytesUploaded, err = uploadEntries(ctx, src, store, plan.dbUploads, opts.Concurrency, opts.MaxRetries, m, logger)
	stats.UploadedFiles += n
	stats.UploadedBytes += bytesUploaded
	if err != nil {
		_ = saveManifest(ctx, store, m)
		return stats, fmt.Errorf("phase 2 (repo dbs): %w", err)
	}

	// Phase 3: Worker metadata (_meta/symlinks.json + _meta/dirs/*.json)
	metaKeys, err := writeWorkerMetadata(ctx, store, tr)
	stats.MetaWritten = len(metaKeys)
	if err != nil {
		return stats, fmt.Errorf("phase 3 (worker metadata): %w", err)
	}

	// Phase 4: Timestamps (lastupdate, lastsync)
	n, bytesUploaded, err = uploadEntries(ctx, src, store, plan.timestampUploads, 2, opts.MaxRetries, m, logger)
	stats.UploadedFiles += n
	stats.UploadedBytes += bytesUploaded
	if err != nil {
		return stats, fmt.Errorf("phase 4 (timestamps): %w", err)
	}

	// Always write a fresh lastsync reflecting when our R2 mirror finished syncing.
	nowUnix := strconv.FormatInt(time.Now().UTC().Unix(), 10) + "\n"
	if err := putBytes(ctx, store, layout.MirrorPrefix+"lastsync", []byte(nowUnix), "text/plain; charset=utf-8"); err != nil {
		return stats, fmt.Errorf("phase 4 (write lastsync): %w", err)
	}

	// Phase 5: Delete removed objects, and listings of folders that no longer hold symlinks
	if !opts.SkipDelete {
		deleteKeys := make([]string, 0, len(plan.deletes))
		for _, rel := range plan.deletes {
			deleteKeys = append(deleteKeys, layout.MirrorPrefix+rel)
		}
		staleMeta, err := staleDirMetaKeys(ctx, store, metaKeys)
		if err != nil {
			return stats, fmt.Errorf("phase 5 (list dir metadata): %w", err)
		}
		deleteKeys = append(deleteKeys, staleMeta...)
		if len(deleteKeys) > 0 {
			if err := store.Delete(ctx, deleteKeys); err != nil {
				return stats, fmt.Errorf("phase 5 (deletes): %w", err)
			}
		}
		for _, rel := range plan.deletes {
			delete(m.Files, rel)
		}
		stats.DeletedFiles = len(plan.deletes)
	}

	m.UpdatedAt = time.Now().UTC()
	if err := saveManifest(ctx, store, m); err != nil {
		return stats, fmt.Errorf("save manifest: %w", err)
	}

	stats.Duration = time.Since(start)
	logger.Info("sync complete",
		"uploaded", stats.UploadedFiles,
		"bytes", stats.UploadedBytes,
		"deleted", stats.DeletedFiles,
		"metaFiles", stats.MetaWritten,
		"duration", stats.Duration.Round(time.Millisecond),
	)
	return stats, nil
}

// Reconcile rebuilds _meta/manifest.json from Store.List inventory.
func Reconcile(ctx context.Context, store Store) (int, error) {
	objs, err := store.List(ctx, layout.MirrorPrefix)
	if err != nil {
		return 0, fmt.Errorf("reconcile: list bucket: %w", err)
	}

	m := &manifest{
		Version:   1,
		UpdatedAt: time.Now().UTC(),
		Files:     make(map[string]manifestEntry, len(objs)),
	}
	for _, obj := range objs {
		rel := strings.TrimPrefix(obj.Key, layout.MirrorPrefix)
		m.Files[rel] = manifestEntry{
			Size:    obj.Size,
			ModTime: obj.LastModified,
		}
	}

	if err := saveManifest(ctx, store, m); err != nil {
		return 0, err
	}
	return len(m.Files), nil
}

// Verify runs live HTTP probes against a deployed flare-reflector Worker URL.
// If client is nil, a default 20-second no-redirect *http.Client is used.
func Verify(ctx context.Context, baseURL string, client HTTPDoer) (VerifyReport, error) {
	base := strings.TrimRight(strings.TrimSpace(baseURL), "/")
	if base == "" {
		return VerifyReport{}, fmt.Errorf("verify: baseURL is required")
	}
	if client == nil {
		client = &http.Client{
			Timeout: 20 * time.Second,
			CheckRedirect: func(_ *http.Request, _ []*http.Request) error {
				return http.ErrUseLastResponse
			},
		}
	}

	report := VerifyReport{BaseURL: base}
	probe := func(name, reqPath, userAgent string, expectStatus int, validate func(*http.Response, []byte) (bool, string)) {
		fullURL := base + reqPath
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, fullURL, nil)
		if err != nil {
			report.Checks = append(report.Checks, VerifyCheck{Name: name, URL: fullURL, OK: false, Detail: err.Error()})
			return
		}
		if userAgent != "" {
			req.Header.Set("User-Agent", userAgent)
		}
		resp, err := client.Do(req)
		if err != nil {
			report.Checks = append(report.Checks, VerifyCheck{Name: name, URL: fullURL, OK: false, Detail: err.Error()})
			return
		}
		defer resp.Body.Close()

		body, _ := io.ReadAll(io.LimitReader(resp.Body, 256*1024))
		if resp.StatusCode != expectStatus {
			report.Checks = append(report.Checks, VerifyCheck{
				Name:   name,
				URL:    fullURL,
				Status: resp.StatusCode,
				OK:     false,
				Detail: fmt.Sprintf("expected HTTP %d, got %d", expectStatus, resp.StatusCode),
			})
			return
		}
		ok, detail := true, "ok"
		if validate != nil {
			ok, detail = validate(resp, body)
		}
		report.Checks = append(report.Checks, VerifyCheck{
			Name:   name,
			URL:    fullURL,
			Status: resp.StatusCode,
			OK:     ok,
			Detail: detail,
		})
	}

	prefix := "/" + layout.MirrorPrefix
	probe("robots.txt", "/robots.txt", "", http.StatusOK, func(_ *http.Response, body []byte) (bool, string) {
		return strings.Contains(string(body), "Disallow: /"), "Disallow rule present"
	})
	probe("lastupdate", prefix+"lastupdate", "", http.StatusOK, func(resp *http.Response, body []byte) (bool, string) {
		ts := strings.TrimSpace(string(body))
		_, err := strconv.ParseInt(ts, 10, 64)
		return err == nil && strings.Contains(resp.Header.Get("Cache-Control"), "no-store"), "ts=" + ts
	})
	probe("lastsync", prefix+"lastsync", "", http.StatusOK, func(_ *http.Response, body []byte) (bool, string) {
		ts := strings.TrimSpace(string(body))
		_, err := strconv.ParseInt(ts, 10, 64)
		return err == nil, "ts=" + ts
	})
	probe("core.db symlink", prefix+"core/os/x86_64/core.db", "pacman/7.0.0", http.StatusOK, func(resp *http.Response, body []byte) (bool, string) {
		size := resp.ContentLength
		if size < 0 {
			size = int64(len(body))
		}
		return size > 0, fmt.Sprintf("bytes=%d", size)
	})
	probe("autoindex root", prefix, "", http.StatusOK, func(_ *http.Response, body []byte) (bool, string) {
		s := string(body)
		return strings.Contains(s, "Index of "+prefix) && strings.Contains(s, "core/"), "contains core/"
	})
	probe("iso/latest symlink", prefix+"iso/latest/", "", http.StatusOK, func(_ *http.Response, body []byte) (bool, string) {
		return strings.Contains(string(body), ".iso"), "lists iso files"
	})

	return report, nil
}

// --- Tree validation & planning ---

func buildTree(entries []SourceEntry) (*tree, error) {
	tr := &tree{
		files:    make(map[string]SourceEntry),
		symlinks: make(map[string]SourceEntry),
		dirs:     make(map[string]SourceEntry),
	}

	for _, ent := range entries {
		clean := path.Clean(ent.RelPath)
		if clean == "." || clean == "" {
			continue
		}
		if strings.HasPrefix(clean, "/") || clean == ".." || strings.HasPrefix(clean, "../") {
			return nil, fmt.Errorf("invalid relative path %q", ent.RelPath)
		}
		if isExcludedPath(clean) {
			continue
		}
		ent.RelPath = clean
		ent.ModTime = ent.ModTime.UTC()

		switch ent.Kind {
		case EntryFile:
			tr.files[clean] = ent
		case EntrySymlink:
			tr.symlinks[clean] = ent
		case EntryDir:
			tr.dirs[clean] = ent
		}
	}
	return tr, nil
}

type syncPlan struct {
	payloadUploads   []SourceEntry
	dbUploads        []SourceEntry
	timestampUploads []SourceEntry
	deletes          []string
}

func buildSyncPlan(tr *tree, m *manifest) syncPlan {
	var plan syncPlan

	for rel, ent := range tr.files {
		prev, exists := m.Files[rel]
		if exists && prev.Size == ent.Size && prev.ModTime == ent.ModTime.Unix() {
			continue
		}
		switch {
		case rel == "lastupdate" || rel == "lastsync":
			plan.timestampUploads = append(plan.timestampUploads, ent)
		case isRepoMetadataFile(rel):
			plan.dbUploads = append(plan.dbUploads, ent)
		default:
			plan.payloadUploads = append(plan.payloadUploads, ent)
		}
	}

	for rel := range m.Files {
		if rel == "lastsync" {
			continue
		}
		if _, exists := tr.files[rel]; !exists {
			plan.deletes = append(plan.deletes, rel)
		}
	}

	sortEntries(plan.payloadUploads)
	sortEntries(plan.dbUploads)
	sortEntries(plan.timestampUploads)
	sort.Strings(plan.deletes)
	return plan
}

// --- Upload worker pool with transient retry ---

func uploadEntries(
	ctx context.Context,
	src Source,
	store Store,
	entries []SourceEntry,
	concurrency int,
	maxRetries int,
	m *manifest,
	logger *slog.Logger,
) (int, int64, error) {
	if len(entries) == 0 {
		return 0, 0, nil
	}

	ctx, cancel := context.WithCancel(ctx)
	defer cancel()

	jobs := make(chan SourceEntry)
	var (
		wg            sync.WaitGroup
		manifestMu    sync.Mutex
		uploadedCount atomic.Int64
		uploadedBytes atomic.Int64
		firstErr      error
		errOnce       sync.Once
	)

	workerCount := min(concurrency, len(entries))
	for range workerCount {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for ent := range jobs {
				if err := uploadWithRetry(ctx, src, store, ent, maxRetries); err != nil {
					errOnce.Do(func() {
						firstErr = err
						cancel()
					})
					return
				}
				manifestMu.Lock()
				m.Files[ent.RelPath] = manifestEntry{
					Size:    ent.Size,
					ModTime: ent.ModTime.Unix(),
				}
				manifestMu.Unlock()

				count := uploadedCount.Add(1)
				uploadedBytes.Add(ent.Size)
				if count%250 == 0 {
					logger.Info("upload progress",
						"completed", count,
						"total", len(entries),
					)
				}
			}
		}()
	}

	for _, ent := range entries {
		select {
		case jobs <- ent:
		case <-ctx.Done():
			break
		}
	}
	close(jobs)
	wg.Wait()

	return int(uploadedCount.Load()), uploadedBytes.Load(), firstErr
}

func uploadWithRetry(ctx context.Context, src Source, store Store, ent SourceEntry, maxAttempts int) error {
	var lastErr error
	for attempt := 1; attempt <= maxAttempts; attempt++ {
		if err := ctx.Err(); err != nil {
			return err
		}
		if err := uploadOne(ctx, src, store, ent); err != nil {
			lastErr = err
			if attempt < maxAttempts {
				backoff := time.Duration(attempt) * 200 * time.Millisecond
				select {
				case <-time.After(backoff):
				case <-ctx.Done():
					return ctx.Err()
				}
			}
			continue
		}
		return nil
	}
	return lastErr
}

func uploadOne(ctx context.Context, src Source, store Store, ent SourceEntry) error {
	rc, size, err := src.Open(ctx, ent.RelPath)
	if err != nil {
		return fmt.Errorf("open %q: %w", ent.RelPath, err)
	}
	defer rc.Close()

	if size < 0 {
		size = ent.Size
	}
	return store.Put(ctx, layout.MirrorPrefix+ent.RelPath, rc, size, guessContentType(ent.RelPath))
}

// --- Worker metadata synthesis ---

// writeWorkerMetadata returns the keys it wrote, including those written before an error.
func writeWorkerMetadata(ctx context.Context, store Store, tr *tree) (map[string]bool, error) {
	symlinks, dirListings := buildWorkerMetadata(tr)
	written := make(map[string]bool, len(dirListings)+1)

	symBytes, err := json.Marshal(symlinks)
	if err != nil {
		return written, fmt.Errorf("marshal symlinks.json: %w", err)
	}
	if err := putBytes(ctx, store, layout.SymlinksKey, symBytes, "application/json"); err != nil {
		return written, err
	}
	written[layout.SymlinksKey] = true

	dirKeys := make([]string, 0, len(dirListings))
	for k := range dirListings {
		dirKeys = append(dirKeys, k)
	}
	sort.Strings(dirKeys)

	for _, dirPrefix := range dirKeys {
		data, err := json.Marshal(dirListings[dirPrefix])
		if err != nil {
			return written, fmt.Errorf("marshal dir listing %q: %w", dirPrefix, err)
		}
		key := dirMetaKey(dirPrefix)
		if err := putBytes(ctx, store, key, data, "application/json"); err != nil {
			return written, err
		}
		written[key] = true
	}

	return written, nil
}

// staleDirMetaKeys lists the _meta/dirs/ keys this sync did not write.
func staleDirMetaKeys(ctx context.Context, store Store, written map[string]bool) ([]string, error) {
	objs, err := store.List(ctx, layout.DirMetaPrefix)
	if err != nil {
		return nil, err
	}
	var stale []string
	for _, obj := range objs {
		if !written[obj.Key] {
			stale = append(stale, obj.Key)
		}
	}
	return stale, nil
}

func buildWorkerMetadata(tr *tree) (symlinkManifest, map[string][]dirEntry) {
	sm := symlinkManifest{
		Dirs:  make(map[string]string),
		Files: make(map[string]string),
	}
	dirListings := make(map[string][]dirEntry)

	for rel, sym := range tr.symlinks {
		parent := path.Dir(rel)
		name := path.Base(rel)
		resolvedRel := resolveLinks(tr, path.Join(parent, sym.Target))

		_, targetIsDir := tr.dirs[resolvedRel]
		targetFile, targetIsFile := tr.files[resolvedRel]

		dirPrefix := layout.MirrorPrefix
		if parent != "." {
			dirPrefix = layout.MirrorPrefix + parent + "/"
		}
		size := int64(0)
		mtime := formatIndexDate(sym.ModTime)
		if targetIsFile {
			size = targetFile.Size
			mtime = formatIndexDate(targetFile.ModTime)
		}
		dirListings[dirPrefix] = append(dirListings[dirPrefix], dirEntry{
			Name:  name,
			IsDir: targetIsDir,
			Size:  size,
			Mtime: mtime,
		})

		// Omit from _meta/symlinks.json only when the shared contract rule matches
		// AND expands to the exact resolved target on disk.
		if ruleTarget, matched := matchSymlinkPattern(rel); matched && ruleTarget == resolvedRel {
			continue
		}

		if targetIsDir {
			sm.Dirs[layout.MirrorPrefix+rel] = layout.MirrorPrefix + resolvedRel
		} else {
			sm.Files[layout.MirrorPrefix+rel] = layout.MirrorPrefix + resolvedRel
		}
	}

	for dirPrefix := range dirListings {
		sort.Slice(dirListings[dirPrefix], func(i, j int) bool {
			return dirListings[dirPrefix][i].Name < dirListings[dirPrefix][j].Name
		})
	}

	return sm, dirListings
}

// maxSymlinkHops matches Linux's limit on symlinks followed in one path lookup.
const maxSymlinkHops = 40

// resolveLinks follows symlinks in rel, in any path component, until it names a non-link
// (or a link loop gives up). The Worker resolves only one hop, so it needs the final target.
func resolveLinks(tr *tree, rel string) string {
	rel = path.Clean(rel)
	for range maxSymlinkHops {
		link, rest, found := firstSymlinkComponent(tr, rel)
		if !found {
			return rel
		}
		rel = path.Clean(path.Join(path.Dir(link), tr.symlinks[link].Target, rest))
	}
	return rel
}

// firstSymlinkComponent returns the shortest prefix of rel that is a symlink, and the rest of rel.
func firstSymlinkComponent(tr *tree, rel string) (link, rest string, found bool) {
	parts := strings.Split(rel, "/")
	for i := range parts {
		prefix := strings.Join(parts[:i+1], "/")
		if _, ok := tr.symlinks[prefix]; ok {
			return prefix, strings.Join(parts[i+1:], "/"), true
		}
	}
	return "", "", false
}

// --- Manifest & store helpers ---

func hasUpstreamChanged(ctx context.Context, src Source, store Store) (bool, error) {
	upstream, err := src.FetchLastUpdate(ctx)
	if err != nil {
		return true, err
	}
	currentBytes, found, err := store.Get(ctx, layout.MirrorPrefix+"lastupdate")
	if err != nil {
		return true, err
	}
	if !found {
		return true, nil
	}
	return strings.TrimSpace(string(currentBytes)) != strings.TrimSpace(upstream), nil
}

func loadManifest(ctx context.Context, store Store) (*manifest, error) {
	data, found, err := store.Get(ctx, layout.ManifestKey)
	if err != nil {
		return nil, err
	}
	if !found {
		return &manifest{Version: 1, Files: make(map[string]manifestEntry)}, nil
	}
	var m manifest
	if err := json.Unmarshal(data, &m); err != nil {
		return nil, fmt.Errorf("parse manifest: %w", err)
	}
	if m.Files == nil {
		m.Files = make(map[string]manifestEntry)
	}
	return &m, nil
}

func saveManifest(ctx context.Context, store Store, m *manifest) error {
	data, err := json.Marshal(m)
	if err != nil {
		return fmt.Errorf("marshal manifest: %w", err)
	}
	return putBytes(ctx, store, layout.ManifestKey, data, "application/json")
}

func putBytes(ctx context.Context, store Store, key string, data []byte, contentType string) error {
	return store.Put(ctx, key, bytes.NewReader(data), int64(len(data)), contentType)
}

// --- Pure helpers ---

func isExcludedPath(rel string) bool {
	top, _, _ := strings.Cut(rel, "/")
	if top == "other" || top == "sources" || top == "archive" || strings.HasSuffix(top, "-debug") {
		return true
	}
	if rel == "pool/packages-debug" || strings.HasPrefix(rel, "pool/packages-debug/") {
		return true
	}
	if strings.Contains(path.Base(rel), ".links.tar.gz") {
		return true
	}
	if strings.Contains(rel, ".~tmp~") {
		return true
	}
	return false
}

func isRepoMetadataFile(rel string) bool {
	base := path.Base(rel)
	return strings.Contains(base, ".db.") || strings.Contains(base, ".files.")
}

func sortEntries(entries []SourceEntry) {
	sort.Slice(entries, func(i, j int) bool {
		return entries[i].RelPath < entries[j].RelPath
	})
}

func guessContentType(rel string) string {
	switch {
	case strings.HasSuffix(rel, ".sig"), strings.HasSuffix(rel, ".asc"):
		return "application/pgp-signature"
	case strings.HasSuffix(rel, ".zst"):
		return "application/zstd"
	case strings.HasSuffix(rel, ".gz"):
		return "application/gzip"
	case strings.HasSuffix(rel, ".xz"):
		return "application/x-xz"
	case strings.HasSuffix(rel, ".iso"):
		return "application/x-iso9660-image"
	case strings.HasSuffix(rel, ".txt"), rel == "lastupdate", rel == "lastsync":
		return "text/plain; charset=utf-8"
	default:
		return "application/octet-stream"
	}
}

func formatIndexDate(t time.Time) string {
	return t.UTC().Format("02-Jan-2006 15:04")
}
