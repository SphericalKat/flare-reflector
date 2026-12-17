package source

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/sphericalkat/flare-reflector/syncer/internal/mirror"
)

// UpstreamConfig configures a remote Arch Linux mirror for diskless sync.
type UpstreamConfig struct {
	RsyncURL    string // e.g. rsync://ossmirror.mycloud.services/linux/archlinux/
	HTTPBaseURL string // Optional HTTPS base URL for streaming downloads
	HTTPClient  *http.Client
	Timeout     time.Duration
}

// Local returns a mirror.Source backed by a local Arch Linux mirror directory.
func Local(root string) mirror.Source {
	return &localSource{root: root}
}

// Upstream returns a diskless mirror.Source using `rsync --list-only` and HTTPS/rsync fetching.
func Upstream(cfg UpstreamConfig) mirror.Source {
	timeout := cfg.Timeout
	if timeout <= 0 {
		timeout = 5 * time.Minute
	}
	client := cfg.HTTPClient
	if client == nil {
		client = &http.Client{Timeout: timeout}
	}
	return &rsyncSource{
		rsyncURL:    cfg.RsyncURL,
		httpBaseURL: cfg.HTTPBaseURL,
		httpClient:  client,
		timeout:     timeout,
	}
}

// --- Local filesystem adapter ---

type localSource struct {
	root string
}

func (l *localSource) FetchLastUpdate(_ context.Context) (string, error) {
	data, err := os.ReadFile(filepath.Join(l.root, "lastupdate"))
	if err != nil {
		return "", fmt.Errorf("local source: read lastupdate: %w", err)
	}
	return strings.TrimSpace(string(data)), nil
}

func (l *localSource) Scan(ctx context.Context) ([]mirror.SourceEntry, error) {
	var entries []mirror.SourceEntry
	err := filepath.WalkDir(l.root, func(fullPath string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if err := ctx.Err(); err != nil {
			return err
		}

		rel, err := filepath.Rel(l.root, fullPath)
		if err != nil {
			return err
		}
		rel = filepath.ToSlash(rel)
		if rel == "." {
			return nil
		}
		if d.IsDir() && (rel == "other" || rel == "sources" || rel == "archive" || rel == "pool/packages-debug" || (!strings.Contains(rel, "/") && strings.HasSuffix(rel, "-debug"))) {
			return filepath.SkipDir
		}

		info, err := d.Info()
		if err != nil {
			return err
		}

		switch {
		case d.Type()&fs.ModeSymlink != 0:
			target, err := os.Readlink(fullPath)
			if err != nil {
				return fmt.Errorf("readlink %q: %w", fullPath, err)
			}
			entries = append(entries, mirror.SourceEntry{
				RelPath: rel,
				Kind:    mirror.EntrySymlink,
				ModTime: info.ModTime().UTC(),
				Target:  filepath.ToSlash(target),
			})
		case d.IsDir():
			entries = append(entries, mirror.SourceEntry{
				RelPath: rel,
				Kind:    mirror.EntryDir,
				ModTime: info.ModTime().UTC(),
			})
		case d.Type().IsRegular():
			entries = append(entries, mirror.SourceEntry{
				RelPath: rel,
				Kind:    mirror.EntryFile,
				Size:    info.Size(),
				ModTime: info.ModTime().UTC(),
			})
		}
		return nil
	})
	if err != nil {
		return nil, fmt.Errorf("local source: scan %q: %w", l.root, err)
	}
	return entries, nil
}

func (l *localSource) Open(_ context.Context, relPath string) (io.ReadCloser, int64, error) {
	fullPath := filepath.Join(l.root, filepath.FromSlash(relPath))
	f, err := os.Open(fullPath)
	if err != nil {
		return nil, 0, fmt.Errorf("local source: open %q: %w", relPath, err)
	}
	info, err := f.Stat()
	if err != nil {
		_ = f.Close()
		return nil, 0, fmt.Errorf("local source: stat %q: %w", relPath, err)
	}
	return f, info.Size(), nil
}

// --- Remote rsync/HTTPS adapter ---

type rsyncSource struct {
	rsyncURL    string
	httpBaseURL string
	httpClient  *http.Client
	timeout     time.Duration
}

func (r *rsyncSource) FetchLastUpdate(ctx context.Context) (string, error) {
	if r.httpBaseURL != "" {
		body, err := r.httpGetBytes(ctx, "lastupdate")
		if err == nil {
			return strings.TrimSpace(string(body)), nil
		}
	}

	rc, _, err := r.openViaRsync(ctx, "lastupdate")
	if err != nil {
		return "", fmt.Errorf("rsync source: fetch lastupdate: %w", err)
	}
	defer rc.Close()

	data, err := io.ReadAll(rc)
	if err != nil {
		return "", fmt.Errorf("rsync source: read lastupdate: %w", err)
	}
	return strings.TrimSpace(string(data)), nil
}

func (r *rsyncSource) Scan(ctx context.Context) ([]mirror.SourceEntry, error) {
	sourceURL := ensureTrailingSlash(r.rsyncURL)
	timeoutSecs := int(r.timeout.Seconds())

	args := []string{
		"--list-only",
		"-rlt",
		"--no-motd",
		fmt.Sprintf("--timeout=%d", timeoutSecs),
		"--exclude=*.links.tar.gz*",
		"--exclude=/other",
		"--exclude=/sources",
		"--exclude=/archive",
		"--exclude=/pool/packages-debug",
		"--exclude=/*-debug",
		"--exclude=.~tmp~",
		sourceURL,
	}

	cmd := exec.CommandContext(ctx, "rsync", args...)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr

	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return nil, fmt.Errorf("rsync source: stdout pipe: %w", err)
	}
	if err := cmd.Start(); err != nil {
		return nil, fmt.Errorf("rsync source: start rsync: %w", err)
	}

	entries, parseErr := parseRsyncListing(stdout)
	waitErr := cmd.Wait()
	if parseErr != nil {
		return nil, fmt.Errorf("rsync source: parse listing: %w", parseErr)
	}
	if waitErr != nil {
		return nil, fmt.Errorf("rsync source: rsync --list-only failed: %w (%s)", waitErr, strings.TrimSpace(stderr.String()))
	}
	return entries, nil
}

func (r *rsyncSource) Open(ctx context.Context, relPath string) (io.ReadCloser, int64, error) {
	if r.httpBaseURL != "" {
		rc, size, err := r.openViaHTTP(ctx, relPath)
		if err == nil {
			return rc, size, nil
		}
	}
	return r.openViaRsync(ctx, relPath)
}

func (r *rsyncSource) openViaHTTP(ctx context.Context, relPath string) (io.ReadCloser, int64, error) {
	url := ensureTrailingSlash(r.httpBaseURL) + strings.TrimPrefix(relPath, "/")
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return nil, 0, err
	}
	resp, err := r.httpClient.Do(req)
	if err != nil {
		return nil, 0, err
	}
	if resp.StatusCode != http.StatusOK {
		_ = resp.Body.Close()
		return nil, 0, fmt.Errorf("http status %d for %s", resp.StatusCode, url)
	}
	return resp.Body, resp.ContentLength, nil
}

func (r *rsyncSource) httpGetBytes(ctx context.Context, relPath string) ([]byte, error) {
	rc, _, err := r.openViaHTTP(ctx, relPath)
	if err != nil {
		return nil, err
	}
	defer rc.Close()
	return io.ReadAll(rc)
}

func (r *rsyncSource) openViaRsync(ctx context.Context, relPath string) (io.ReadCloser, int64, error) {
	tmpFile, err := os.CreateTemp("", "flare-reflector-*")
	if err != nil {
		return nil, 0, fmt.Errorf("create temp file: %w", err)
	}
	tmpPath := tmpFile.Name()
	_ = tmpFile.Close()

	src := ensureTrailingSlash(r.rsyncURL) + strings.TrimPrefix(relPath, "/")
	timeoutSecs := int(r.timeout.Seconds())

	cmd := exec.CommandContext(ctx, "rsync",
		"-lt",
		"--no-motd",
		"--quiet",
		fmt.Sprintf("--timeout=%d", timeoutSecs),
		src,
		tmpPath,
	)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		_ = os.Remove(tmpPath)
		return nil, 0, fmt.Errorf("rsync fetch %q: %w (%s)", relPath, err, strings.TrimSpace(stderr.String()))
	}

	f, err := os.Open(tmpPath)
	if err != nil {
		_ = os.Remove(tmpPath)
		return nil, 0, err
	}
	info, err := f.Stat()
	if err != nil {
		_ = f.Close()
		_ = os.Remove(tmpPath)
		return nil, 0, err
	}
	return &tempFileCloser{File: f, path: tmpPath}, info.Size(), nil
}

type tempFileCloser struct {
	*os.File
	path string
}

func (t *tempFileCloser) Close() error {
	closeErr := t.File.Close()
	removeErr := os.Remove(t.path)
	return errors.Join(closeErr, removeErr)
}

func parseRsyncListing(r io.Reader) ([]mirror.SourceEntry, error) {
	var entries []mirror.SourceEntry
	scanner := bufio.NewScanner(r)
	scanner.Buffer(make([]byte, 64*1024), 4*1024*1024)

	for scanner.Scan() {
		ent, ok := parseRsyncLine(scanner.Text())
		if !ok || ent.RelPath == "." || ent.RelPath == "" {
			continue
		}
		entries = append(entries, ent)
	}
	if err := scanner.Err(); err != nil {
		return nil, err
	}
	return entries, nil
}

func parseRsyncLine(line string) (mirror.SourceEntry, bool) {
	if len(line) < 10 {
		return mirror.SourceEntry{}, false
	}

	var kind mirror.EntryKind
	switch line[0] {
	case '-':
		kind = mirror.EntryFile
	case 'd':
		kind = mirror.EntryDir
	case 'l':
		kind = mirror.EntrySymlink
	default:
		return mirror.SourceEntry{}, false
	}

	fields := strings.Fields(line)
	if len(fields) < 5 {
		return mirror.SourceEntry{}, false
	}

	sizeStr := strings.ReplaceAll(fields[1], ",", "")
	size, err := strconv.ParseInt(sizeStr, 10, 64)
	if err != nil {
		return mirror.SourceEntry{}, false
	}

	modTime, err := time.Parse("2006/01/02 15:04:05", fields[2]+" "+fields[3])
	if err != nil {
		return mirror.SourceEntry{}, false
	}

	timeIdx := strings.Index(line, fields[3])
	if timeIdx < 0 {
		return mirror.SourceEntry{}, false
	}
	rest := strings.TrimSpace(line[timeIdx+len(fields[3]):])
	if rest == "" {
		return mirror.SourceEntry{}, false
	}

	ent := mirror.SourceEntry{
		Kind:    kind,
		Size:    size,
		ModTime: modTime.UTC(),
	}

	if kind == mirror.EntrySymlink {
		parts := strings.SplitN(rest, " -> ", 2)
		if len(parts) != 2 {
			return mirror.SourceEntry{}, false
		}
		ent.RelPath = path.Clean(parts[0])
		ent.Target = parts[1]
	} else {
		ent.RelPath = path.Clean(rest)
	}

	return ent, true
}

func ensureTrailingSlash(s string) string {
	if strings.HasSuffix(s, "/") {
		return s
	}
	return s + "/"
}
