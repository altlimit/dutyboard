package deploy

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/altlimit/dutyboard/cli/internal/redact"
)

func TestCIMasksTheLogAndCommandErrorsBeforeShortening(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("the fake gh executable is a POSIX shell script")
	}
	const value = "test-ci-secret-do-not-print"
	const marker = "[secret:CI_KEY]"
	const logLimit = 2400
	const fragment = 12
	dir := t.TempDir()
	t.Setenv("PATH", dir+string(os.PathListSeparator)+os.Getenv("PATH"))
	// Put the secret at the head of the log tail and across the stderr capture boundary.
	script := fmt.Sprintf(`#!/bin/sh
if [ "$1" = workflow ]; then
  printf '%%*s%%s' %d '' '%s' >&2
  exit 1
fi
printf '%%s' '%s%s'
`, (64<<10)-fragment, value, value, strings.Repeat("x", logLimit-fragment))
	if err := os.WriteFile(filepath.Join(dir, "gh"), []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	m := redact.New([]redact.Entry{{Label: "CI_KEY", Value: value}})
	mask := func() *redact.Masker { return m }
	t.Run("failing log", func(t *testing.T) {
		got := FailedLog(ctx, dir, 1, logLimit, mask)
		if strings.Contains(got, value[len(value)-fragment:]) ||
			!strings.HasPrefix(got, "…"+marker[len(marker)-fragment:]) {
			t.Fatal("the downloadable log tail retained a credential fragment")
		}
	})
	t.Run("workflow error", func(t *testing.T) {
		err := Dispatch(ctx, dir, "test.yml", "main", mask)
		if err == nil || strings.Contains(err.Error(), value[:fragment]) ||
			!strings.Contains(err.Error(), marker[:fragment]) {
			t.Fatal("the CI command error did not retain the redacted diagnostic")
		}
	})
}
