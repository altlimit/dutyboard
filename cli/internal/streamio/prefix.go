package streamio

import "io"

// Prefix writes the first limit bytes of a stream and consumes the rest, so a subprocess
// can finish writing without holding more output in memory.
func Prefix(dst io.Writer, limit int) io.Writer {
	return &prefixWriter{dst: dst, remaining: limit}
}

type prefixWriter struct {
	dst       io.Writer
	remaining int
}

func (w *prefixWriter) Write(p []byte) (int, error) {
	if w.remaining <= 0 {
		return len(p), nil
	}
	kept := p[:min(len(p), w.remaining)]
	n, err := w.dst.Write(kept)
	w.remaining -= n
	if err != nil {
		return n, err
	}
	if n != len(kept) {
		return n, io.ErrShortWrite
	}
	return len(p), nil
}
