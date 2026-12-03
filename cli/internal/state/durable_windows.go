package state

import "os"

// The file itself was flushed before replacement. Go's rename handles extended Windows paths.
func replaceDurable(from, to string) error { return os.Rename(from, to) }
