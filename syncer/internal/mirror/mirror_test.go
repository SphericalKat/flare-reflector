package mirror

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"
)

// --- In-memory Store adapter ---

type memStore struct {
	mu       sync.Mutex
	objects  map[string][]byte
	putOrder []string
	delOrder []string
	failKeys map[string]int // remaining failures per key
}

func newMemStore() *memStore {
	return &memStore{
		objects:  make(map[string][]byte),
		failKeys: make(map[string]int),
	}
}

func (m *memStore) Get(_ context.Context, key string) ([]byte, bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	data, ok := m.objects[key]
	if !ok {
		return nil, false, nil
	}
	cp := make([]byte, len(data))
	copy(cp, data)
	return cp, true, nil
}

func (m *memStore) Put(_ context.Context, key string, body io.Reader, _ int64, _ string) error {
	data, err := io.ReadAll(body)
	if err != nil {
		return err
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if rem := m.failKeys[key]; rem > 0 {
		m.failKeys[key] = rem - 1
		return errors.New("injected transient put error")
	}
	m.objects[key] = data
	m.putOrder = append(m.putOrder, key)
	return nil
}

func (m *memStore) Delete(_ context.Context, keys []string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, k := range keys {
		delete(m.objects, k)
		m.delOrder = append(m.delOrder, k)
	}
	return nil
}

func (m *memStore) List(_ context.Context, prefix string) ([]ObjectInfo, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	var out []ObjectInfo
	for k, v := range m.objects {
		if strings.HasPrefix(k, prefix) {
			out = append(out, ObjectInfo{Key: k, Size: int64(len(v)), LastModified: 1700000000})
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Key < out[j].Key })
	return out, nil
}

// --- In-memory Source adapter ---

type fakeSource struct {
	lastUpdate string
	entries    []SourceEntry
	files      map[string][]byte
	scanCalls  int
}

func (f *fakeSource) FetchLastUpdate(_ context.Context) (string, error) {
	return f.lastUpdate, nil
}

func (f *fakeSource) Scan(_ context.Context) ([]SourceEntry, error) {
	f.scanCalls++
	return f.entries, nil
}

func (f *fakeSource) Open(_ context.Context, relPath string) (io.ReadCloser, int64, error) {
	data, ok := f.files[relPath]
	if !ok {
		return nil, 0, errors.New("missing file: " + relPath)
	}
	return io.NopCloser(bytes.NewReader(data)), int64(len(data)), nil
}

// --- Contract drift & conformance tests ---

func TestContractMatchesCanonicalRepoFile(t *testing.T) {
	canonicalPath := filepath.Join("..", "..", "..", "contract", "r2-layout.json")
	canonical, err := os.ReadFile(canonicalPath)
	if err != nil {
		t.Fatalf("read canonical contract: %v", err)
	}
	if !bytes.Equal(bytes.TrimSpace(rawLayoutJSON), bytes.TrimSpace(canonical)) {
		t.Fatalf("syncer/internal/mirror/r2-layout.json has drifted from contract/r2-layout.json")
	}
}

func TestContractConformance(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("..", "..", "..", "contract", "conformance.json"))
	if err != nil {
		t.Fatalf("read conformance.json: %v", err)
	}
	var cases struct {
		SymlinkPatternCases []struct {
			RelPath     string `json:"relPath"`
			ExpectedRel string `json:"expectedRel"`
			Matched     bool   `json:"matched"`
		} `json:"symlinkPatternCases"`
		DirMetaKeyCases []struct {
			ResolvedPrefix string `json:"resolvedPrefix"`
			ExpectedKey    string `json:"expectedKey"`
		} `json:"dirMetaKeyCases"`
	}
	if err := json.Unmarshal(raw, &cases); err != nil {
		t.Fatalf("parse conformance.json: %v", err)
	}

	for _, tc := range cases.SymlinkPatternCases {
		got, matched := matchSymlinkPattern(tc.RelPath)
		if matched != tc.Matched || got != tc.ExpectedRel {
			t.Errorf("matchSymlinkPattern(%q) = (%q, %v), want (%q, %v)", tc.RelPath, got, matched, tc.ExpectedRel, tc.Matched)
		}
	}
	for _, tc := range cases.DirMetaKeyCases {
		if got := dirMetaKey(tc.ResolvedPrefix); got != tc.ExpectedKey {
			t.Errorf("dirMetaKey(%q) = %q, want %q", tc.ResolvedPrefix, got, tc.ExpectedKey)
		}
	}
}

// --- Sync interface tests ---

func TestSyncPhasedOrderingAndMetadata(t *testing.T) {
	now := time.Date(2026, 12, 17, 10, 0, 0, 0, time.UTC)
	store := newMemStore()

	// Seed a stale file in manifest + store to verify Phase 5 deletion.
	store.objects["archlinux/pool/packages/stale-1.0.pkg.tar.zst"] = []byte("old")
	initialManifest, _ := json.Marshal(manifest{
		Version: 1,
		Files: map[string]manifestEntry{
			"pool/packages/stale-1.0.pkg.tar.zst": {Size: 3, ModTime: 100},
		},
	})
	store.objects["_meta/manifest.json"] = initialManifest

	src := &fakeSource{
		lastUpdate: "1797474794",
		entries: []SourceEntry{
			{RelPath: "pool/packages/acl-2.4.0-1-x86_64.pkg.tar.zst", Kind: EntryFile, Size: 11, ModTime: now},
			{RelPath: "core/os/x86_64/core.db.tar.gz", Kind: EntryFile, Size: 9, ModTime: now},
			{RelPath: "iso/2026.12.01", Kind: EntryDir, ModTime: now},
			{RelPath: "iso/2026.12.01/archlinux-2026.12.01-x86_64.iso", Kind: EntryFile, Size: 12, ModTime: now},
			{RelPath: "lastupdate", Kind: EntryFile, Size: 11, ModTime: now},
			// Excluded paths must be dropped by mirror.Sync:
			{RelPath: "other/legacy.txt", Kind: EntryFile, Size: 4, ModTime: now},
			{RelPath: "sources/pkg.src.tar.gz", Kind: EntryFile, Size: 4, ModTime: now},
			{RelPath: "core/os/x86_64/core.links.tar.gz", Kind: EntryFile, Size: 4, ModTime: now},
			// Symlinks:
			// 1. Standard pattern symlinks (omitted from _meta/symlinks.json, included in _meta/dirs/*.json)
			{RelPath: "core/os/x86_64/acl-2.4.0-1-x86_64.pkg.tar.zst", Kind: EntrySymlink, Target: "../../../pool/packages/acl-2.4.0-1-x86_64.pkg.tar.zst", ModTime: now},
			{RelPath: "core/os/x86_64/core.db", Kind: EntrySymlink, Target: "core.db.tar.gz", ModTime: now},
			// 2. Non-standard target matching pkg regex -> MUST be preserved in _meta/symlinks.json!
			{RelPath: "extra/os/x86_64/custom-1.0-1-x86_64.pkg.tar.zst", Kind: EntrySymlink, Target: "../../../pool/custom/custom-1.0-1-x86_64.pkg.tar.zst", ModTime: now},
			// 3. Release dir and versionless file symlinks:
			{RelPath: "iso/latest", Kind: EntrySymlink, Target: "2026.12.01", ModTime: now},
			{RelPath: "iso/2026.12.01/archlinux-x86_64.iso", Kind: EntrySymlink, Target: "archlinux-2026.12.01-x86_64.iso", ModTime: now},
		},
		files: map[string][]byte{
			"pool/packages/acl-2.4.0-1-x86_64.pkg.tar.zst":  []byte("pkg-payload"),
			"core/os/x86_64/core.db.tar.gz":                 []byte("db-tar-gz"),
			"iso/2026.12.01/archlinux-2026.12.01-x86_64.iso": []byte("iso-contents"),
			"lastupdate":                                    []byte("1797474794\n"),
		},
	}

	stats, err := Sync(context.Background(), src, store, SyncOptions{Concurrency: 1, Force: true})
	if err != nil {
		t.Fatalf("Sync failed: %v", err)
	}
	if stats.UploadedFiles != 4 || stats.DeletedFiles != 1 {
		t.Fatalf("unexpected stats: %+v", stats)
	}

	// Verify strict phase ordering: payload < repo db < _meta/symlinks.json < lastupdate < lastsync < manifest.
	idx := func(key string) int {
		for i, k := range store.putOrder {
			if k == key {
				return i
			}
		}
		return -1
	}
	pkgIdx := idx("archlinux/pool/packages/acl-2.4.0-1-x86_64.pkg.tar.zst")
	dbIdx := idx("archlinux/core/os/x86_64/core.db.tar.gz")
	symIdx := idx("_meta/symlinks.json")
	luIdx := idx("archlinux/lastupdate")
	lsIdx := idx("archlinux/lastsync")
	manIdx := idx("_meta/manifest.json")

	if !(pkgIdx < dbIdx && dbIdx < symIdx && symIdx < luIdx && luIdx < lsIdx && lsIdx < manIdx) {
		t.Fatalf("phase order violated: putOrder=%v", store.putOrder)
	}

	// Verify exclusions were never uploaded.
	for _, excluded := range []string{
		"archlinux/other/legacy.txt",
		"archlinux/sources/pkg.src.tar.gz",
		"archlinux/core/os/x86_64/core.links.tar.gz",
	} {
		if _, exists := store.objects[excluded]; exists {
			t.Errorf("excluded key %q was unexpectedly uploaded", excluded)
		}
	}

	// Verify _meta/symlinks.json contents.
	var sm symlinkManifest
	if err := json.Unmarshal(store.objects["_meta/symlinks.json"], &sm); err != nil {
		t.Fatalf("parse _meta/symlinks.json: %v", err)
	}
	if sm.Dirs["archlinux/iso/latest"] != "archlinux/iso/2026.12.01" {
		t.Errorf("expected iso/latest dir symlink, got %v", sm.Dirs)
	}
	if sm.Files["archlinux/iso/2026.12.01/archlinux-x86_64.iso"] != "archlinux/iso/2026.12.01/archlinux-2026.12.01-x86_64.iso" {
		t.Errorf("expected versionless iso file symlink, got %v", sm.Files)
	}
	if sm.Files["archlinux/extra/os/x86_64/custom-1.0-1-x86_64.pkg.tar.zst"] != "archlinux/pool/custom/custom-1.0-1-x86_64.pkg.tar.zst" {
		t.Errorf("expected non-standard target symlink to be preserved in manifest, got %v", sm.Files)
	}
	if _, leaked := sm.Files["archlinux/core/os/x86_64/acl-2.4.0-1-x86_64.pkg.tar.zst"]; leaked {
		t.Errorf("standard pool package symlink should be omitted from _meta/symlinks.json")
	}
	if _, leaked := sm.Files["archlinux/core/os/x86_64/core.db"]; leaked {
		t.Errorf("standard repo db symlink should be omitted from _meta/symlinks.json")
	}

	// Verify virtual directory entries for autoindex.
	var coreDir []dirEntry
	if err := json.Unmarshal(store.objects["_meta/dirs/archlinux/core/os/x86_64.json"], &coreDir); err != nil {
		t.Fatalf("parse core dir meta: %v", err)
	}
	if len(coreDir) != 2 || coreDir[0].Name != "acl-2.4.0-1-x86_64.pkg.tar.zst" || coreDir[0].Size != 11 {
		t.Errorf("unexpected core dir entries: %+v", coreDir)
	}
}

func TestSyncSkipsWhenLastUpdateUnchanged(t *testing.T) {
	store := newMemStore()
	store.objects["archlinux/lastupdate"] = []byte("1797474794\n")
	src := &fakeSource{lastUpdate: "1797474794"}

	stats, err := Sync(context.Background(), src, store, SyncOptions{})
	if err != nil {
		t.Fatalf("Sync error: %v", err)
	}
	if !stats.Skipped {
		t.Fatalf("expected sync to be skipped")
	}
	if src.scanCalls != 0 {
		t.Fatalf("expected 0 Scan calls when skipped, got %d", src.scanCalls)
	}
}

func TestSyncRetriesTransientUploadFailure(t *testing.T) {
	now := time.Now().UTC()
	store := newMemStore()
	store.failKeys["archlinux/pool/packages/a.pkg.tar.zst"] = 2 // fail twice, succeed on 3rd

	src := &fakeSource{
		lastUpdate: "1",
		entries: []SourceEntry{
			{RelPath: "pool/packages/a.pkg.tar.zst", Kind: EntryFile, Size: 3, ModTime: now},
		},
		files: map[string][]byte{
			"pool/packages/a.pkg.tar.zst": []byte("abc"),
		},
	}

	stats, err := Sync(context.Background(), src, store, SyncOptions{Force: true, MaxRetries: 3})
	if err != nil {
		t.Fatalf("expected retry to succeed, got error: %v", err)
	}
	if stats.UploadedFiles != 1 {
		t.Fatalf("expected 1 uploaded file, got %d", stats.UploadedFiles)
	}
}

func TestReconcileRebuildsManifestFromStore(t *testing.T) {
	store := newMemStore()
	store.objects["archlinux/pool/packages/a.pkg.tar.zst"] = []byte("12345")
	store.objects["archlinux/lastupdate"] = []byte("1797474794\n")
	store.objects["_meta/symlinks.json"] = []byte("{}")

	count, err := Reconcile(context.Background(), store)
	if err != nil {
		t.Fatalf("Reconcile error: %v", err)
	}
	if count != 2 {
		t.Fatalf("expected 2 reconciled objects, got %d", count)
	}

	var m manifest
	if err := json.Unmarshal(store.objects["_meta/manifest.json"], &m); err != nil {
		t.Fatalf("parse reconciled manifest: %v", err)
	}
	if m.Files["pool/packages/a.pkg.tar.zst"].Size != 5 {
		t.Errorf("unexpected manifest entry: %+v", m.Files)
	}
}

func TestVerifyAgainstTestServer(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.Contains(r.UserAgent(), "GPTBot") {
			w.WriteHeader(http.StatusForbidden)
			return
		}
		switch r.URL.Path {
		case "/robots.txt":
			_, _ = w.Write([]byte("User-agent: *\nDisallow: /\n"))
		case "/archlinux/lastupdate":
			w.Header().Set("Cache-Control", "no-store")
			_, _ = w.Write([]byte("1797474794\n"))
		case "/archlinux/lastsync":
			_, _ = w.Write([]byte("1797474865\n"))
		case "/archlinux/core/os/x86_64/core.db":
			_, _ = w.Write([]byte("gzip-db-bytes"))
		case "/archlinux/":
			_, _ = w.Write([]byte("<h1>Index of /archlinux/</h1><a href=\"core/\">core/</a>"))
		case "/archlinux/iso/latest/":
			_, _ = w.Write([]byte("<a href=\"archlinux-x86_64.iso\">archlinux-x86_64.iso</a>"))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	report, err := Verify(context.Background(), srv.URL, srv.Client())
	if err != nil {
		t.Fatalf("Verify error: %v", err)
	}
	if !report.AllOK() {
		t.Fatalf("expected all Verify checks to pass, got: %+v", report.Checks)
	}
}
