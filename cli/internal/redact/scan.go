package redact

import (
	"errors"
	"io"
)

const scanBlock = 32 << 10

// Scanner reuses one block plus space for the longest form across input streams.
// Use one per reader goroutine.
type Scanner struct {
	mask *Masker
	buf  []byte
}

func (m *Masker) Scanner() *Scanner {
	s := &Scanner{mask: m}
	if !m.Empty() {
		s.buf = make([]byte, scanBlock+m.longest-1)
	}
	return s
}

// Scan returns the first match and its 1-based line in r, or a zero line at EOF.
func (s *Scanner) Scan(r io.Reader) (label string, line int, err error) {
	if len(s.buf) == 0 {
		return "", 0, nil
	}
	buf, m := s.buf, s.mask
	line = 1
	held := 0
	for {
		n, err := io.ReadFull(r, buf[held:held+scanBlock])
		end := held + n
		cut := max(0, end-m.longest+1)
		done := errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF)
		if done {
			cut = end
		} else if err != nil {
			return "", 0, err
		}
		for i, b := range buf[:cut] {
			if f, ok := m.longestAt(buf[i:end]); ok {
				return f.label, line, nil
			}
			if b == '\n' {
				line++
			}
		}
		if done {
			return "", 0, nil
		}
		held = copy(buf, buf[cut:end])
	}
}
