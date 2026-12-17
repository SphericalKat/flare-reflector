package mirror

import (
	_ "embed"
	"encoding/json"
	"fmt"
	"regexp"
	"strconv"
	"strings"
)

//go:embed r2-layout.json
var rawLayoutJSON []byte

type symlinkRuleSpec struct {
	ID             string   `json:"id"`
	PathRegex      string   `json:"pathRegex"`
	EqualCaptures  [][2]int `json:"equalCaptures"`
	TargetTemplate string   `json:"targetTemplate"`
}

type r2Layout struct {
	Version         int               `json:"version"`
	MirrorPrefix    string            `json:"mirrorPrefix"`
	MetaPrefix      string            `json:"metaPrefix"`
	ManifestKey     string            `json:"manifestKey"`
	SymlinksKey     string            `json:"symlinksKey"`
	DirMetaPrefix   string            `json:"dirMetaPrefix"`
	DirMetaRootName string            `json:"dirMetaRootName"`
	SymlinkRules    []symlinkRuleSpec `json:"symlinkRules"`
}

type compiledSymlinkRule struct {
	spec  symlinkRuleSpec
	regex *regexp.Regexp
}

var (
	layout        r2Layout
	compiledRules []compiledSymlinkRule
	templateVarRe = regexp.MustCompile(`\$(\d+)`)
)

func init() {
	if err := json.Unmarshal(rawLayoutJSON, &layout); err != nil {
		panic(fmt.Sprintf("mirror: invalid embedded r2-layout.json: %v", err))
	}
	compiledRules = make([]compiledSymlinkRule, 0, len(layout.SymlinkRules))
	for _, spec := range layout.SymlinkRules {
		compiledRules = append(compiledRules, compiledSymlinkRule{
			spec:  spec,
			regex: regexp.MustCompile(spec.PathRegex),
		})
	}
}

// matchSymlinkPattern evaluates declarative symlink rules on a path relative to
// layout.MirrorPrefix. Returns (resolvedRel, true) on match.
func matchSymlinkPattern(relPath string) (string, bool) {
	for _, r := range compiledRules {
		matches := r.regex.FindStringSubmatch(relPath)
		if matches == nil {
			continue
		}

		capturesOK := true
		for _, pair := range r.spec.EqualCaptures {
			a, b := pair[0], pair[1]
			if a >= len(matches) || b >= len(matches) || matches[a] != matches[b] {
				capturesOK = false
				break
			}
		}
		if !capturesOK {
			continue
		}

		resolved := templateVarRe.ReplaceAllStringFunc(r.spec.TargetTemplate, func(tok string) string {
			idx, err := strconv.Atoi(tok[1:])
			if err != nil || idx < 0 || idx >= len(matches) {
				return ""
			}
			return matches[idx]
		})
		return resolved, true
	}
	return "", false
}

// dirMetaKey maps a resolved R2 directory prefix (e.g. "archlinux/core/os/x86_64/" or "")
// to its virtual autoindex metadata key.
func dirMetaKey(resolvedPrefix string) string {
	trimmed := strings.TrimSuffix(resolvedPrefix, "/")
	if trimmed == "" {
		trimmed = layout.DirMetaRootName
	}
	return layout.DirMetaPrefix + trimmed + ".json"
}
