// Package redact masks secret values in text a session reads: a command's output, a log line.
//
// Masking is for accidents, not for a session that sets out to leak: it finds a value printed as it
// is or in the encodings a tool commonly prints it in, and replaces it with [secret:LABEL]
// (docs/design/board-secrets.md, "Masking").
package redact

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/url"
	"sort"
	"strings"
	"unicode/utf8"
)

// MinChars is the shortest value masked. A shorter one cannot be told apart from ordinary text, and
// masking it would damage output.
const MinChars = 8

// minLineChars is the shortest line of a value of several lines that is masked on its own. A short
// line, such as a PEM's closing dashes, is ordinary text.
const minLineChars = 16

// Entry is a value to mask and the label that stands in its place.
type Entry struct {
	Label string
	Value string
}

// form is one way a value can appear in text.
type form struct {
	text  []byte
	label string
}

// Masker finds and replaces secret values. It is safe for concurrent use: nothing in it changes once
// New returns.
type Masker struct {
	// byStart holds every form by its first two bytes, longest first, so the forms that could match at
	// a position are found without trying them all. starts has a bit set for each two bytes some form
	// starts with, which rules out most positions of ordinary text without a lookup.
	byStart map[uint16][]form
	starts  [1 << 16 / 64]uint64
	// first is each byte some form starts with.
	first [256]bool
	// longest is the length of the longest form. A Writer never holds back that much.
	longest int
}

func startOf(b []byte) uint16 { return uint16(b[0])<<8 | uint16(b[1]) }

// New builds a masker for entries. Values shorter than MinChars characters are ignored.
func New(entries []Entry) *Masker {
	m := &Masker{byStart: map[uint16][]form{}}
	seen := map[string]bool{}
	var forms []form
	for _, e := range entries {
		for _, text := range formsOf(e.Value) {
			if len(text) < MinChars || seen[text] {
				continue
			}
			seen[text] = true
			forms = append(forms, form{text: []byte(text), label: e.Label})
		}
	}
	// Longer forms win over shorter ones: a value that contains another is masked whole.
	sort.SliceStable(forms, func(i, j int) bool { return len(forms[i].text) > len(forms[j].text) })
	for _, f := range forms {
		start := startOf(f.text)
		m.byStart[start] = append(m.byStart[start], f)
		m.starts[start/64] |= 1 << (start % 64)
		m.first[f.text[0]] = true
		m.longest = max(m.longest, len(f.text))
	}
	return m
}

// formsOf is every way value is matched: as it is printed, JSON-escaped, in base64 and
// percent-encoded, each also without the whitespace around the value (a file's last line break, which
// a shell drops); and each long line of a value of several lines. None for a value too short to mask.
func formsOf(value string) []string {
	if utf8.RuneCountInString(value) < MinChars {
		return nil
	}
	trimmed := strings.TrimSpace(value)
	// Printed, the whitespace around a value is the output's own line structure: it is left showing,
	// unless what is inside it is too short to be told apart from ordinary text.
	plain := trimmed
	if utf8.RuneCountInString(trimmed) < MinChars {
		plain = value
	}
	forms := []string{plain}
	for _, v := range []string{value, trimmed} {
		if utf8.RuneCountInString(v) < MinChars {
			continue
		}
		forms = append(forms, jsonForms(v)...)
		forms = append(forms, base64Forms(v)...)
		forms = append(forms, percentForms(v)...)
	}
	if strings.Contains(value, "\n") {
		for _, line := range strings.Split(value, "\n") {
			if line = strings.TrimSpace(line); utf8.RuneCountInString(line) >= minLineChars {
				forms = append(forms, line)
			}
		}
	}
	return forms
}

// jsonForms are value inside a JSON string, without its quotes, as the common encoders write it:
// JavaScript's, Python's (everything outside ASCII as \u escapes), Go's (which also escapes <, > and
// &), and PHP's (which also escapes /).
func jsonForms(value string) []string {
	var plain bytes.Buffer
	enc := json.NewEncoder(&plain)
	enc.SetEscapeHTML(false)
	_ = enc.Encode(value) // a string always encodes
	unquoted := unquote(plain.String())
	html, _ := json.Marshal(value)
	return []string{
		unquoted,
		unquote(string(html)),
		asciiOnly(unquoted),
		strings.ReplaceAll(unquoted, "/", `\/`),
	}
}

func unquote(encoded string) string {
	encoded = strings.TrimSpace(encoded)
	return encoded[1 : len(encoded)-1]
}

// asciiOnly writes every character of a JSON string outside ASCII as \u escapes, as Python's json
// does by default.
func asciiOnly(s string) string {
	var b strings.Builder
	for _, r := range s {
		switch {
		case r < utf8.RuneSelf:
			b.WriteRune(r)
		case r > 0xFFFF:
			r -= 0x10000
			fmt.Fprintf(&b, `\u%04x\u%04x`, 0xD800+(r>>10), 0xDC00+(r&0x3FF))
		default:
			fmt.Fprintf(&b, `\u%04x`, r)
		}
	}
	return b.String()
}

// base64Forms are value in base64, standard and URL-safe, padded and not — and, so that a value
// inside a larger encoded text is found too (a token in an HTTP Basic credential), the characters
// that encode only the value's own bytes when it starts at each of the three places a byte can have
// in a group of three.
func base64Forms(value string) []string {
	var forms []string
	for _, enc := range []*base64.Encoding{base64.StdEncoding, base64.URLEncoding} {
		raw := enc.WithPadding(base64.NoPadding)
		forms = append(forms, enc.EncodeToString([]byte(value)), raw.EncodeToString([]byte(value)))
		for shift := range 3 {
			forms = append(forms, base64Core(raw, value, shift))
		}
	}
	return forms
}

// base64Core encodes value after shift bytes of something else, and keeps only the characters no
// byte but the value's decides: it drops those that also hold bits of the bytes before, and the last
// one when it also holds bits of whatever comes after.
func base64Core(raw *base64.Encoding, value string, shift int) string {
	encoded := raw.EncodeToString(append(make([]byte, shift), value...))
	lead := []int{0, 2, 3}[shift]
	end := len(encoded)
	if (shift+len(value))%3 != 0 {
		end--
	}
	if end <= lead {
		return ""
	}
	return encoded[lead:end]
}

// percentEncoders are how the common URL tools percent-encode a value: the characters besides ASCII
// letters and digits each leaves as they are, and how it writes a space.
var percentEncoders = []struct{ keep, space string }{
	{"-_.~", "+"},        // Go's QueryEscape, Python's quote_plus
	{"-_.~", "%20"},      // Python's quote with safe=''
	{"-_.~/", "%20"},     // Python's quote
	{"-_.!~*'()", "%20"}, // JavaScript's encodeURIComponent
	{"-_.*", "+"},        // URLSearchParams and HTML forms
	{"-_.!*()", "+"},     // .NET's HttpUtility.UrlEncode
}

// percentForms are value percent-encoded as each of percentEncoders writes it, with uppercase and with
// lowercase hex, and as Go's PathEscape writes it. An encoder that leaves another set of characters
// as they are is not matched.
func percentForms(value string) []string {
	forms := []string{url.PathEscape(value)}
	for _, e := range percentEncoders {
		for _, hex := range []string{"0123456789ABCDEF", "0123456789abcdef"} {
			forms = append(forms, percentEncode(value, e.keep, e.space, hex))
		}
	}
	return forms
}

// percentEncode writes every byte of value as %XX in the given hex digits, except ASCII letters and
// digits and the characters in keep, which stay as they are, and a space, which is written as space.
func percentEncode(value, keep, space, hex string) string {
	var b strings.Builder
	for i := 0; i < len(value); i++ {
		c := value[i]
		switch {
		case 'a' <= c && c <= 'z', 'A' <= c && c <= 'Z', '0' <= c && c <= '9', strings.IndexByte(keep, c) >= 0:
			b.WriteByte(c)
		case c == ' ':
			b.WriteString(space)
		default:
			b.WriteByte('%')
			b.WriteByte(hex[c>>4])
			b.WriteByte(hex[c&15])
		}
	}
	return b.String()
}

// String is s with every value masked.
func (m *Masker) String(s string) string {
	if m.Empty() {
		return s
	}
	return string(m.Bytes([]byte(s)))
}

// Bytes is b with every value masked. b itself is not changed.
func (m *Masker) Bytes(b []byte) []byte {
	if m.Empty() {
		return b
	}
	matches := m.find(b)
	if len(matches) == 0 {
		return b
	}
	return replace(b, matches, len(b))
}

// Contains reports the label of the first value found in s.
func (m *Masker) Contains(s string) (label string, found bool) {
	return m.ContainsBytes([]byte(s))
}

// Empty reports whether there are any forms to match. A nil masker is empty.
func (m *Masker) Empty() bool { return m == nil || m.longest == 0 }

// ContainsBytes returns the first match without collecting matches in the rest of b.
func (m *Masker) ContainsBytes(b []byte) (label string, found bool) {
	if !m.Empty() {
		for i := range b {
			if f, ok := m.longestAt(b[i:]); ok {
				return f.label, true
			}
		}
	}
	return "", false
}

// match is a stretch of text to replace, and the label of the longest form found in it.
type match struct {
	start, end int
	label      string
	size       int
}

// find is every stretch of b that holds a value, in order. Where two values' matches overlap, the
// stretch covers both and takes the longer one's label, so no byte of either is left showing.
func (m *Masker) find(b []byte) []match {
	var out []match
	for i := range b {
		f, ok := m.longestAt(b[i:])
		if !ok {
			continue
		}
		end := i + len(f.text)
		if n := len(out); n > 0 && i < out[n-1].end {
			last := &out[n-1]
			last.end = max(last.end, end)
			if len(f.text) > last.size {
				last.label, last.size = f.label, len(f.text)
			}
			continue
		}
		out = append(out, match{start: i, end: end, label: f.label, size: len(f.text)})
	}
	return out
}

// startingLike are the forms that start with b's first two bytes; none when b is shorter.
func (m *Masker) startingLike(b []byte) []form {
	if len(b) < 2 {
		return nil
	}
	start := startOf(b)
	if m.starts[start/64]&(1<<(start%64)) == 0 {
		return nil
	}
	return m.byStart[start]
}

// longestAt is the longest form b starts with.
func (m *Masker) longestAt(b []byte) (form, bool) {
	if len(b) < MinChars {
		return form{}, false
	}
	for _, f := range m.startingLike(b) {
		if bytes.HasPrefix(b, f.text) {
			return f, true
		}
	}
	return form{}, false
}

// couldStart reports whether b is the beginning of a form, and not all of one.
func (m *Masker) couldStart(b []byte) bool {
	if len(b) == 1 {
		return m.first[b[0]]
	}
	for _, f := range m.startingLike(b) {
		if len(f.text) > len(b) && bytes.HasPrefix(f.text, b) {
			return true
		}
	}
	return false
}

// replace is b[:upTo] with each match in it replaced. No match may cross upTo.
func replace(b []byte, matches []match, upTo int) []byte {
	out := make([]byte, 0, upTo)
	at := 0
	for _, mt := range matches {
		if mt.end > upTo {
			break
		}
		out = append(out, b[at:mt.start]...)
		out = append(out, "[secret:"+mt.label+"]"...)
		at = mt.end
	}
	return append(out, b[at:upTo]...)
}

// Writer masks what is written through it before passing it on. A value split across two writes is
// still masked: it holds back only the end of what was written that could be the start of a value,
// and passes everything else on at once, so a stream that goes quiet is not left waiting. Close
// passes on what is held back.
//
// A Writer is not safe for concurrent use; give each stream its own.
type Writer struct {
	mask    func() *Masker
	w       io.Writer
	pending []byte
}

// Writer returns a Writer that masks what is written to w.
func (m *Masker) Writer(w io.Writer) *Writer {
	return NewWriter(w, func() *Masker { return m })
}

// NewWriter reads the current matcher on each write. The provider must retain all values from
// earlier matchers so a rotation cannot unmask a value split across writes.
func NewWriter(w io.Writer, mask func() *Masker) *Writer {
	return &Writer{mask: mask, w: w}
}

// Write masks p and passes on all of it that cannot be the start of a value. It reports p as written
// in full unless the writer below fails.
func (w *Writer) Write(p []byte) (int, error) {
	m := w.mask()
	if m.Empty() {
		return w.w.Write(p)
	}
	buf := append(w.pending, p...)
	matches := m.find(buf)
	cut := m.safeCut(buf, matches)
	out := replace(buf, matches, cut)
	w.pending = append([]byte(nil), buf[cut:]...)
	if len(out) == 0 {
		return len(p), nil
	}
	if _, err := w.w.Write(out); err != nil {
		return 0, err
	}
	return len(p), nil
}

// safeCut is how much of buf can be passed on now: everything before the longest end of it that could
// be the start of a value, and before a value found that reaches into that end — the bytes still to
// come may make it part of a longer one.
func (m *Masker) safeCut(buf []byte, matches []match) int {
	cut := len(buf)
	for i := max(0, len(buf)-m.longest+1); i < len(buf); i++ {
		if m.couldStart(buf[i:]) {
			cut = i
			break
		}
	}
	for _, mt := range matches {
		if mt.start < cut && mt.end > cut {
			return mt.start
		}
	}
	return cut
}

// Close passes on what is held back, masked. It does not close the writer below.
func (w *Writer) Close() error {
	if len(w.pending) == 0 {
		return nil
	}
	out := w.mask().Bytes(w.pending)
	w.pending = nil
	_, err := w.w.Write(out)
	return err
}
