package assets

import (
	"os"
	"path/filepath"
	"testing"
)

func TestSourceBuildVersion(t *testing.T) {
	repo := t.TempDir()
	dist := filepath.Join(repo, "functions", "dist")
	if err := os.MkdirAll(dist, 0700); err != nil {
		t.Fatal(err)
	}
	put := func(path, body string) {
		t.Helper()
		if err := os.WriteFile(path, []byte(body), 0600); err != nil {
			t.Fatal(err)
		}
	}
	put(filepath.Join(repo, "package.json"), `{"name":"dutyboard","version":"2.40.0"}`)
	put(filepath.Join(dist, "bundle.js"), `export default {}`)
	for _, version := range []string{"", "2.1.0", "2.900.0"} {
		want := version
		if version == "" {
			want = "2.40.0"
		} else {
			put(filepath.Join(dist, "build-info.json"), `{"version":"`+version+`","track":"cli"}`)
		}
		b, err := FromSource(repo)
		if err != nil {
			t.Fatal(err)
		}
		if b.Version != want {
			t.Fatalf("version = %s, want %s", b.Version, want)
		}
	}
	put(filepath.Join(dist, "build-info.json"), `{`)
	if _, err := FromSource(repo); err == nil {
		t.Fatal("invalid stamp accepted")
	}
}
