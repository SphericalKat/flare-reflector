package source

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/sphericalkat/flare-reflector/syncer/internal/mirror"
)

func TestLocalSourceScanAndOpen(t *testing.T) {
	root := t.TempDir()
	mustWrite := func(rel, content string) {
		t.Helper()
		full := filepath.Join(root, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(full, []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}

	mustWrite("lastupdate", "1797474794\n")
	mustWrite("pool/packages/acl-2.4.0-1-x86_64.pkg.tar.zst", "pkg-bytes")
	mustWrite("other/ignored.txt", "skip")
	mustWrite("sources/ignored.tar.gz", "skip")

	coreDir := filepath.Join(root, "core", "os", "x86_64")
	if err := os.MkdirAll(coreDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("../../../pool/packages/acl-2.4.0-1-x86_64.pkg.tar.zst", filepath.Join(coreDir, "acl-2.4.0-1-x86_64.pkg.tar.zst")); err != nil {
		t.Fatal(err)
	}

	src := Local(root)
	lu, err := src.FetchLastUpdate(context.Background())
	if err != nil || lu != "1797474794" {
		t.Fatalf("FetchLastUpdate = (%q, %v), want 1797474794", lu, err)
	}

	entries, err := src.Scan(context.Background())
	if err != nil {
		t.Fatalf("Scan failed: %v", err)
	}

	var foundPkg, foundLink bool
	for _, e := range entries {
		if strings.HasPrefix(e.RelPath, "other") || strings.HasPrefix(e.RelPath, "sources") {
			t.Errorf("excluded dir leaked into Scan: %q", e.RelPath)
		}
		if e.RelPath == "pool/packages/acl-2.4.0-1-x86_64.pkg.tar.zst" && e.Kind == mirror.EntryFile {
			foundPkg = true
		}
		if e.RelPath == "core/os/x86_64/acl-2.4.0-1-x86_64.pkg.tar.zst" && e.Kind == mirror.EntrySymlink {
			foundLink = true
		}
	}
	if !foundPkg || !foundLink {
		t.Fatalf("expected both package file and symlink (foundPkg=%v, foundLink=%v)", foundPkg, foundLink)
	}

	rc, size, err := src.Open(context.Background(), "pool/packages/acl-2.4.0-1-x86_64.pkg.tar.zst")
	if err != nil {
		t.Fatalf("Open failed: %v", err)
	}
	defer rc.Close()
	data, _ := io.ReadAll(rc)
	if size != 9 || string(data) != "pkg-bytes" {
		t.Fatalf("Open returned (%d, %q), want (9, pkg-bytes)", size, string(data))
	}
}

func TestParseRsyncListing(t *testing.T) {
	raw := strings.Join([]string{
		"drwxr-xr-x          4,096 2026/12/17 03:15:00 .",
		"-rw-rw-r--             11 2026/12/17 03:14:00 lastupdate",
		"-rw-r--r--      1,234,567 2026/12/16 12:00:00 pool/packages/linux-6.12.pkg.tar.zst",
		"lrwxrwxrwx             10 2026/12/01 17:29:00 iso/latest -> 2026.12.01",
	}, "\n")

	entries, err := parseRsyncListing(strings.NewReader(raw))
	if err != nil {
		t.Fatalf("parseRsyncListing failed: %v", err)
	}
	if len(entries) != 3 {
		t.Fatalf("expected 3 entries, got %d: %+v", len(entries), entries)
	}
	if entries[1].Size != 1234567 || entries[1].Kind != mirror.EntryFile {
		t.Errorf("unexpected parsed file entry: %+v", entries[1])
	}
	if entries[2].Kind != mirror.EntrySymlink || entries[2].Target != "2026.12.01" {
		t.Errorf("unexpected parsed symlink entry: %+v", entries[2])
	}
}

func TestUpstreamHTTPFetch(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/lastupdate":
			_, _ = w.Write([]byte("1797474794\n"))
		case "/pool/packages/a.pkg.tar.zst":
			_, _ = w.Write([]byte("streamed-pkg"))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	src := Upstream(UpstreamConfig{
		RsyncURL:    "rsync://unused.example/archlinux/",
		HTTPBaseURL: srv.URL,
		HTTPClient:  srv.Client(),
	})

	lu, err := src.FetchLastUpdate(context.Background())
	if err != nil || lu != "1797474794" {
		t.Fatalf("FetchLastUpdate = (%q, %v)", lu, err)
	}

	rc, size, err := src.Open(context.Background(), "pool/packages/a.pkg.tar.zst")
	if err != nil {
		t.Fatalf("Open failed: %v", err)
	}
	defer rc.Close()
	body, _ := io.ReadAll(rc)
	if size != 12 || string(body) != "streamed-pkg" {
		t.Fatalf("Open returned (%d, %q)", size, string(body))
	}
}
