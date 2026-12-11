package runner

import (
	"os"
	"runtime"
)

// permIs reports whether got is the permission want reads as here. Windows keeps no Unix mode: Go
// reports a writable file as 0666 and a read-only one as 0444, and keeps a file private by the
// profile folder's access list instead.
func permIs(got, want os.FileMode) bool {
	if runtime.GOOS != "windows" {
		return got.Perm() == want
	}
	if want&0o200 != 0 {
		return got.Perm() == 0o666
	}
	return got.Perm() == 0o444
}
