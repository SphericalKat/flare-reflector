package mirror

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"time"
)

// ErrVerifyFailed is returned when one or more live verification checks fail.
var ErrVerifyFailed = errors.New("verification checks failed")

// ObjectInfo describes an object stored in the mirror bucket.
type ObjectInfo struct {
	Key          string
	Size         int64
	LastModified int64 // Unix seconds
}

// Store is the object storage seam owned by mirror.
type Store interface {
	Get(ctx context.Context, key string) ([]byte, bool, error)
	Put(ctx context.Context, key string, body io.Reader, size int64, contentType string) error
	Delete(ctx context.Context, keys []string) error
	List(ctx context.Context, prefix string) ([]ObjectInfo, error)
}

// EntryKind distinguishes files, directories, and symlinks scanned from a Source.
type EntryKind uint8

const (
	EntryFile EntryKind = iota
	EntryDir
	EntrySymlink
)

// SourceEntry is one item yielded by Source.Scan.
type SourceEntry struct {
	RelPath string    // Clean POSIX path relative to mirror root
	Kind    EntryKind // File, Dir, or Symlink
	Size    int64     // Byte size for EntryFile
	ModTime time.Time // UTC modification time
	Target  string    // Raw symlink target for EntrySymlink
}

// Source is the upstream mirror seam implemented by local and rsync/HTTP adapters.
type Source interface {
	FetchLastUpdate(ctx context.Context) (string, error)
	Scan(ctx context.Context) ([]SourceEntry, error)
	Open(ctx context.Context, relPath string) (io.ReadCloser, int64, error)
}

// HTTPDoer is the HTTP transport seam for Verify.
type HTTPDoer interface {
	Do(req *http.Request) (*http.Response, error)
}

// SyncOptions controls concurrency, retries, dry-run behavior, and safety flags.
type SyncOptions struct {
	Concurrency int          // <= 0 defaults to 16
	MaxRetries  int          // <= 0 defaults to 3 attempts per file upload
	DryRun      bool         // Compute plan without opening streams or writing to Store
	Force       bool         // Bypass lastupdate pre-check (e.g. local seed resume)
	SkipDelete  bool         // Retain Store objects absent from Source
	Logger      *slog.Logger // nil defaults to slog.Default()
}

// SyncStats summarizes work performed during a Sync run.
type SyncStats struct {
	Skipped       bool
	UploadedFiles int
	UploadedBytes int64
	DeletedFiles  int
	MetaWritten   int
	Duration      time.Duration
}

// VerifyCheck represents one live verification probe.
type VerifyCheck struct {
	Name   string
	URL    string
	Status int
	OK     bool
	Detail string
}

// VerifyReport aggregates all checks from Verify.
type VerifyReport struct {
	BaseURL string
	Checks  []VerifyCheck
}

// AllOK reports whether every check in the report passed.
func (r VerifyReport) AllOK() bool {
	for _, c := range r.Checks {
		if !c.OK {
			return false
		}
	}
	return len(r.Checks) > 0
}

// --- Internal domain models ---

type tree struct {
	files    map[string]SourceEntry
	symlinks map[string]SourceEntry
	dirs     map[string]SourceEntry
}

type manifest struct {
	Version   int                      `json:"version"`
	UpdatedAt time.Time                `json:"updatedAt"`
	Files     map[string]manifestEntry `json:"files"`
}

type manifestEntry struct {
	Size    int64 `json:"size"`
	ModTime int64 `json:"mtime"` // Unix seconds
}

type symlinkManifest struct {
	Dirs  map[string]string `json:"dirs"`
	Files map[string]string `json:"files"`
}

type dirEntry struct {
	Name  string `json:"name"`
	IsDir bool   `json:"isDir"`
	Size  int64  `json:"size"`
	Mtime string `json:"mtime"`
}
