package sandbox

import (
	"os"
	"path/filepath"
	"strings"
)

// Everyday are the places every session may write besides its own folders, as the environment the
// session starts with, env, names them: the temporary folders, the devices (/dev/null, a terminal,
// /dev/shm), /proc, and the caches and package stores of the usual toolchains. A cache is where the
// session's toolchain will look for it — where a registered tool's settings put it, say — not where the
// daemon's own environment would. A cache that the session's own `npm ci` or `go build` would make on
// first use is made here when it is missing: its parent, the home folder, is not one a session may
// write.
//
// /proc is where a process sets up its own: Chromium writes its renderers' OOM scores and, to sandbox
// them, their uid_map, and fails without. Nothing there outlives a process. Of another process of this
// user's, a sandboxed one is still refused its memory (Landlock refuses tracing one outside the
// sandbox), its name and the kernel's settings, but can raise its OOM score: a nuisance, not a loss.
func Everyday(env []string) []string {
	getenv := func(key string) string { return Getenv(env, key) }
	temp := getenv("TMPDIR")
	if temp == "" {
		temp = "/tmp"
	}
	// GOTMPDIR is where Go builds, when it is set: a temporary folder too.
	paths := []string{"/tmp", "/var/tmp", temp, getenv("GOTMPDIR"), "/dev", "/proc"}
	home := getenv("HOME")
	if home == "" {
		return paths
	}
	inHome := func(key, rel string) string {
		if p := getenv(key); p != "" {
			return p
		}
		return filepath.Join(home, rel)
	}

	cache := inHome("XDG_CACHE_HOME", ".cache") // Go's build cache, pip, Playwright's browsers
	npm := inHome("npm_config_cache", ".npm")
	if p := getenv("NPM_CONFIG_CACHE"); p != "" {
		npm = p
	}
	gopath := filepath.SplitList(inHome("GOPATH", "go"))
	goCaches := []string{getenv("GOCACHE"), getenv("GOMODCACHE")}
	makeMissing(cache)
	if onPath(getenv("PATH"), "npm") {
		makeMissing(npm)
	}
	if onPath(getenv("PATH"), "go") {
		for _, dir := range append([]string{gopath[0]}, goCaches...) {
			makeMissing(dir)
		}
	}

	paths = append(paths, cache, npm)
	paths = append(paths, gopath...)
	paths = append(paths, goCaches...)
	return append(paths,
		getenv("PLAYWRIGHT_BROWSERS_PATH"),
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

// Getenv is the value of key in env as a process started with env sees it: the last one, which is the
// one os/exec keeps of several. "" when it is not there.
func Getenv(env []string, key string) string {
	for i := len(env) - 1; i >= 0; i-- {
		if name, value, ok := strings.Cut(env[i], "="); ok && name == key {
			return value
		}
	}
	return ""
}

// onPath reports whether tool is a program in one of the folders of path, a PATH.
func onPath(path, tool string) bool {
	for _, dir := range filepath.SplitList(path) {
		if !filepath.IsAbs(dir) {
			continue
		}
		if fi, err := os.Stat(filepath.Join(dir, tool)); err == nil && !fi.IsDir() && fi.Mode()&0o111 != 0 {
			return true
		}
	}
	return false
}

// makeMissing makes a cache folder that is not there yet, as the toolchain would on first use. Only
// when its parent is there: a cache variable pointing somewhere odd is not a reason to make that place.
// The error is not wanted: finding it there is the usual case, and failing to make it leaves the
// session's toolchain to say for itself that it cannot make its cache.
func makeMissing(dir string) {
	if !filepath.IsAbs(dir) {
		return
	}
	if _, err := os.Stat(filepath.Dir(dir)); err == nil {
		_ = os.Mkdir(dir, 0o755)
	}
}
