package sandbox

import (
	"os"
	"os/exec"
	"path/filepath"
)

// Everyday are the places every session may write besides its own folders: the temporary folders, the
// devices (/dev/null, a terminal, /dev/shm), /proc, and the caches and package stores the usual
// toolchains keep in the home folder. A cache that the session's own `npm ci` or `go build` would make
// on first use is made here when it is missing: its parent, the home folder, is not one a session may
// write.
//
// /proc is where a process sets up its own: Chromium writes its renderers' OOM scores and, to sandbox
// them, their uid_map, and fails without. Nothing there outlives a process. Of another process of this
// user's, a sandboxed one is still refused its memory (Landlock refuses tracing one outside the
// sandbox), its name and the kernel's settings, but can raise its OOM score: a nuisance, not a loss.
func Everyday() []string {
	paths := []string{"/tmp", "/var/tmp", os.TempDir(), "/dev", "/proc"}
	home, err := os.UserHomeDir()
	if err != nil {
		return paths
	}
	inHome := func(env, rel string) string {
		if p := os.Getenv(env); p != "" {
			return p
		}
		return filepath.Join(home, rel)
	}

	cache := inHome("XDG_CACHE_HOME", ".cache") // Go's build cache, pip, Playwright's browsers
	npm := inHome("npm_config_cache", ".npm")
	if p := os.Getenv("NPM_CONFIG_CACHE"); p != "" {
		npm = p
	}
	gopath := filepath.SplitList(inHome("GOPATH", "go"))
	makeMissing(cache)
	if onPath("npm") {
		makeMissing(npm)
	}
	if onPath("go") && len(gopath) > 0 {
		makeMissing(gopath[0])
	}

	paths = append(paths, cache, npm)
	paths = append(paths, gopath...)
	for _, env := range []string{"GOCACHE", "GOMODCACHE", "PLAYWRIGHT_BROWSERS_PATH"} {
		if p := os.Getenv(env); p != "" {
			paths = append(paths, p)
		}
	}
	return append(paths,
		filepath.Join(home, ".yarn"),
		filepath.Join(home, ".pnpm-store"),
		inHome("PNPM_HOME", filepath.Join(".local", "share", "pnpm")),
		inHome("BUN_INSTALL", ".bun"),
		inHome("DENO_DIR", ".deno"),
		inHome("CARGO_HOME", ".cargo"),
		inHome("RUSTUP_HOME", ".rustup"),
		inHome("GRADLE_USER_HOME", ".gradle"),
		filepath.Join(home, ".m2"),
	)
}

func onPath(tool string) bool {
	_, err := exec.LookPath(tool)
	return err == nil
}

// makeMissing makes a cache folder that is not there yet, as the toolchain would on first use. Only
// when its parent is there: a cache variable pointing somewhere odd is not a reason to make that place.
// The error is not wanted: finding it there is the usual case, and failing to make it leaves the
// session's toolchain to say for itself that it cannot make its cache.
func makeMissing(dir string) {
	if _, err := os.Stat(filepath.Dir(dir)); err == nil {
		_ = os.Mkdir(dir, 0o755)
	}
}
