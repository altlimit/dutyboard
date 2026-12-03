package redact

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"math/rand"
	"net/url"
	"strings"
	"testing"
)

func TestEveryFormOfAValueIsMasked(t *testing.T) {
	const value = `pa"ss\w/rd<&>+ é=:@?`
	m := New([]Entry{{Label: "API_KEY", Value: value}})

	goJSON, _ := json.Marshal(value)
	var jsJSON bytes.Buffer
	enc := json.NewEncoder(&jsJSON)
	enc.SetEscapeHTML(false)
	_ = enc.Encode(value)
	jsInner := strings.Trim(strings.TrimSpace(jsJSON.String()), `"`)
	cases := map[string]string{
		"plain":                    value,
		"JSON, as JavaScript":      jsInner,
		"JSON, as Go":              strings.Trim(string(goJSON), `"`),
		"JSON, as Python":          strings.ReplaceAll(jsInner, "é", `\u00e9`),
		"JSON, as PHP":             strings.ReplaceAll(jsInner, "/", `\/`),
		"base64":                   base64.StdEncoding.EncodeToString([]byte(value)),
		"base64, unpadded":         base64.RawStdEncoding.EncodeToString([]byte(value)),
		"base64 URL":               base64.URLEncoding.EncodeToString([]byte(value)),
		"base64 URL, unpadded":     base64.RawURLEncoding.EncodeToString([]byte(value)),
		"query escaped":            url.QueryEscape(value),
		"percent, %20 for a space": strings.ReplaceAll(url.QueryEscape(value), "+", "%20"),
		"path escaped":             url.PathEscape(value),
	}
	for name, text := range cases {
		got := m.String("before " + text + " after")
		if got != "before [secret:API_KEY] after" {
			t.Errorf("%s: %q masked as %q", name, text, got)
		}
	}
}

// Each URL tool percent-encodes a different set of characters; these are what Python, Node and .NET
// print for the value.
func TestEveryPercentEncodingIsMasked(t *testing.T) {
	const value = "Ab9+/=!(x)*'~ é"
	m := New([]Entry{{Label: "K", Value: value}})
	cases := map[string]string{
		"Python quote_plus, Go QueryEscape": "Ab9%2B%2F%3D%21%28x%29%2A%27~+%C3%A9",
		"Python quote with safe=''":         "Ab9%2B%2F%3D%21%28x%29%2A%27~%20%C3%A9",
		"Python quote, which keeps /":       "Ab9%2B/%3D%21%28x%29%2A%27~%20%C3%A9",
		"JavaScript encodeURIComponent":     "Ab9%2B%2F%3D!(x)*'~%20%C3%A9",
		"URLSearchParams":                   "Ab9%2B%2F%3D%21%28x%29*%27%7E+%C3%A9",
		".NET HttpUtility.UrlEncode":        "Ab9%2b%2f%3d!(x)*%27%7e+%c3%a9",
		"lowercase hex":                     "Ab9%2b%2f%3d%21%28x%29%2a%27~%20%c3%a9",
		"Go PathEscape":                     url.PathEscape(value),
	}
	for name, text := range cases {
		if got := m.String("?k=" + text + "&n=1"); got != "?k=[secret:K]&n=1" {
			t.Errorf("%s: %q masked as %q", name, text, got)
		}
	}
}

func TestAValueInsideALargerBase64TextIsMasked(t *testing.T) {
	const token = "ghp_R4nd0mT0k3nV4lu3"
	m := New([]Entry{{Label: "GH_TOKEN", Value: token}})
	// An HTTP Basic credential: the token sits at whatever place in a group of three the user name
	// leaves it.
	const head, marker = "Authorization: Basic ", "[secret:GH_TOKEN]"
	for _, user := range []string{"x", "xy", "xyz", "x-access-token"} {
		for _, enc := range []*base64.Encoding{base64.StdEncoding, base64.URLEncoding} {
			basic := enc.EncodeToString([]byte(user + ":" + token + "\n"))
			got := m.String(head + basic)
			at := strings.Index(got, marker)
			if at < 0 {
				t.Fatalf("user %q: %q was not masked", user, basic)
			}
			// What is left showing is the characters that also encode the user name, and those that
			// also encode the line break after the token, with the padding.
			before, after := got[len(head):at], got[at+len(marker):]
			if userChars := (len(user)+1)*8/6 + 1; len(before) > userChars || !strings.HasPrefix(basic, before) {
				t.Fatalf("user %q: %q is showing before the mask, more than the user name's %d characters", user, before, userChars)
			}
			if len(after) > 5 || !strings.HasSuffix(basic, after) {
				t.Fatalf("user %q: %q is showing after the mask", user, after)
			}
		}
	}
}

func TestEachLongLineOfAValueOfSeveralLinesIsMasked(t *testing.T) {
	pem := "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC\n  BKcwggSjAgEAAoIBAQC7  \nshort\n-----END PRIVATE KEY-----\n"
	m := New([]Entry{{Label: "SIGNING_KEY", Value: pem}})

	if got := m.String("key: " + pem + "next"); got != "key: [secret:SIGNING_KEY]\nnext" {
		t.Fatalf("the whole value masked as %q", got)
	}
	if got := m.String("line 2 is MIIEvQIBADANBgkqhkiG9w0BAQEFAASC."); got != "line 2 is [secret:SIGNING_KEY]." {
		t.Fatalf("a long line masked as %q", got)
	}
	if got := m.String("BKcwggSjAgEAAoIBAQC7 was indented"); got != "[secret:SIGNING_KEY] was indented" {
		t.Fatalf("a line is matched without the spaces around it, got %q", got)
	}
	if got := m.String("a short line: short"); got != "a short line: short" {
		t.Fatalf("a line under 16 characters is ordinary text, got %q", got)
	}
}

func TestAFileValueIsMaskedWithoutItsLastLineBreak(t *testing.T) {
	m := New([]Entry{{Label: "TOKEN_FILE", Value: "tok3n-in-a-file\n"}})
	// $(cat file) drops the line break a file ends with.
	if got := m.String(`token="tok3n-in-a-file"`); got != `token="[secret:TOKEN_FILE]"` {
		t.Fatalf("masked as %q", got)
	}
	// cat file keeps it, and so does the mask: it is the output's line, not the secret.
	if got := m.String("tok3n-in-a-file\nnext line"); got != "[secret:TOKEN_FILE]\nnext line" {
		t.Fatalf("masked as %q", got)
	}
	// Encoded, the line break is part of what is masked.
	if got := m.String(`{"token":"tok3n-in-a-file\n"}`); got != `{"token":"[secret:TOKEN_FILE]"}` {
		t.Fatalf("masked as %q", got)
	}
	// What is inside the whitespace must still be long enough to tell apart from ordinary text.
	short := New([]Entry{{Label: "S", Value: "abc1234\n"}})
	if got := short.String("abc1234 and abc1234\n"); got != "abc1234 and [secret:S]" {
		t.Fatalf("masked as %q", got)
	}
}

func TestAShortValueIsIgnored(t *testing.T) {
	m := New([]Entry{
		{Label: "SEVEN", Value: "abc1234"},
		{Label: "WIDE", Value: "ééééééé"}, // 7 characters, 14 bytes: characters are counted
		{Label: "EMPTY", Value: ""},
	})
	for _, s := range []string{"abc1234", "ééééééé", base64.StdEncoding.EncodeToString([]byte("abc1234"))} {
		if got := m.String("x " + s + " y"); got != "x "+s+" y" {
			t.Fatalf("a value under 8 characters was masked: %q", got)
		}
	}
	if _, found := m.Contains("abc1234"); found {
		t.Fatal("Contains found a value under 8 characters")
	}
	eight := New([]Entry{{Label: "EIGHT", Value: "abc12345"}})
	if got := eight.String("abc12345"); got != "[secret:EIGHT]" {
		t.Fatalf("an 8-character value masked as %q", got)
	}
}

func TestAValueInsideAnotherIsMaskedWhole(t *testing.T) {
	m := New([]Entry{
		{Label: "INNER", Value: "token-123456"},
		{Label: "OUTER", Value: "secret-token-123456-xyz"},
	})
	if got := m.String("a secret-token-123456-xyz b"); got != "a [secret:OUTER] b" {
		t.Fatalf("the longer value lost to the shorter: %q", got)
	}
	if got := m.String("a token-123456 b"); got != "a [secret:INNER] b" {
		t.Fatalf("the shorter value alone masked as %q", got)
	}
}

func TestOverlappingValuesLeaveNoByteOfEither(t *testing.T) {
	m := New([]Entry{{Label: "A", Value: "abcdefgh1234"}, {Label: "B", Value: "1234wxyz5678-long"}})
	got := m.String("<abcdefgh1234wxyz5678-long>")
	if got != "<[secret:B]>" {
		t.Fatalf("masked as %q", got)
	}
}

func TestLookAlikeTextIsLeftAlone(t *testing.T) {
	m := New([]Entry{{Label: "K", Value: "Zx9kLm2Qp7"}})
	for _, s := range []string{"Zx9kLm2Qp", "x9kLm2Qp7", "Zx9kLm2Qp 7", "zx9klm2qp7", "ordinary output\n"} {
		if got := m.String(s); got != s {
			t.Fatalf("%q was changed to %q", s, got)
		}
	}
}

func TestContainsReportsTheFirstLabel(t *testing.T) {
	m := New([]Entry{{Label: "FIRST", Value: "first-value-1"}, {Label: "SECOND", Value: "second-value-2"}})
	if label, found := m.Contains("x second-value-2 y first-value-1"); !found || label != "SECOND" {
		t.Fatalf("Contains = %q, %v", label, found)
	}
	if label, found := m.Contains("nothing here"); found || label != "" {
		t.Fatalf("Contains on clean text = %q, %v", label, found)
	}
}

func TestBytesLeavesItsInputAlone(t *testing.T) {
	m := New([]Entry{{Label: "K", Value: "value-12345"}})
	in := []byte("a value-12345 b")
	if got := string(m.Bytes(in)); got != "a [secret:K] b" {
		t.Fatalf("masked as %q", got)
	}
	if string(in) != "a value-12345 b" {
		t.Fatalf("the input was changed: %q", in)
	}
}

func TestNoEntriesPassesEverythingThrough(t *testing.T) {
	var out bytes.Buffer
	w := New(nil).Writer(&out)
	_, _ = w.Write([]byte("anything at all"))
	if out.String() != "anything at all" {
		t.Fatalf("passed on %q", out.String())
	}
}

func TestAValueSplitAcrossWritesIsMasked(t *testing.T) {
	const value = "split-secret-42"
	m := New([]Entry{{Label: "S", Value: value}})
	text := "before " + value + " after"
	for i := 0; i <= len(text); i++ {
		for j := i; j <= len(text); j++ {
			var out bytes.Buffer
			w := m.Writer(&out)
			for _, part := range []string{text[:i], text[i:j], text[j:]} {
				if _, err := w.Write([]byte(part)); err != nil {
					t.Fatal(err)
				}
			}
			if err := w.Close(); err != nil {
				t.Fatal(err)
			}
			if out.String() != "before [secret:S] after" {
				t.Fatalf("split at %d and %d: %q", i, j, out.String())
			}
		}
	}
}

func TestAValueWrittenAByteAtATimeIsMasked(t *testing.T) {
	m := New([]Entry{{Label: "S", Value: "one-byte-at-a-time"}})
	var out bytes.Buffer
	w := m.Writer(&out)
	for _, b := range []byte("x one-byte-at-a-time y") {
		_, _ = w.Write([]byte{b})
		if strings.Contains(out.String(), "one-byte") {
			t.Fatalf("part of the value was passed on: %q", out.String())
		}
	}
	_ = w.Close()
	if out.String() != "x [secret:S] y" {
		t.Fatalf("passed on %q", out.String())
	}
}

func TestWriterKeepsASplitValueAndMasksNewValuesAcrossRotation(t *testing.T) {
	old := Entry{Label: "TOKEN", Value: "previous-test-token"}
	current := New([]Entry{old})
	var out bytes.Buffer
	w := NewWriter(&out, func() *Masker { return current })
	if _, err := io.WriteString(w, "before "+old.Value[:9]); err != nil {
		t.Fatal(err)
	}
	if out.String() != "before " {
		t.Fatal("a possible secret prefix left the stream")
	}
	rotated := Entry{Label: "TOKEN", Value: "rotated-test-token"}
	current = New([]Entry{old, rotated})
	if _, err := io.WriteString(w, old.Value[9:]+" and "+rotated.Value); err != nil {
		t.Fatal(err)
	}
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	if out.String() != "before [secret:TOKEN] and [secret:TOKEN]" {
		t.Fatal("the stream missed the split old value or the rotated value")
	}
}

func TestAQuietStreamIsNotHeldBack(t *testing.T) {
	m := New([]Entry{{Label: "S", Value: "support-token-9"}})
	var out bytes.Buffer
	w := m.Writer(&out)

	_, _ = w.Write([]byte("build finished\n"))
	if out.String() != "build finished\n" {
		t.Fatalf("ordinary output was held back: %q", out.String())
	}
	// Only what could be the start of the value waits for more.
	_, _ = w.Write([]byte("waiting for sup"))
	if out.String() != "build finished\nwaiting for " {
		t.Fatalf("held back more than could start the value: %q", out.String())
	}
	_, _ = w.Write([]byte("per\n"))
	if out.String() != "build finished\nwaiting for supper\n" {
		t.Fatalf("what turned out not to be the value was not passed on: %q", out.String())
	}
	_, _ = w.Write([]byte("last: sup"))
	_ = w.Close()
	if !strings.HasSuffix(out.String(), "last: sup") {
		t.Fatalf("Close did not pass on what was held: %q", out.String())
	}
}

func TestAValueThatMayGrowIntoALongerOneWaits(t *testing.T) {
	m := New([]Entry{{Label: "SHORT", Value: "abcdefgh"}, {Label: "LONG", Value: "abcdefgh-and-more"}})
	write := func(parts ...string) string {
		var out bytes.Buffer
		w := m.Writer(&out)
		for _, p := range parts {
			_, _ = w.Write([]byte(p))
		}
		_ = w.Close()
		return out.String()
	}
	if got := write("x abcdefgh", "-and-more y"); got != "x [secret:LONG] y" {
		t.Fatalf("the longer value was split: %q", got)
	}
	if got := write("x abcdefgh", " y"); got != "x [secret:SHORT] y" {
		t.Fatalf("the shorter value masked as %q", got)
	}
}

// Writing in any pieces passes on exactly what masking the whole would.
func TestWritingInPiecesMasksAsTheWhole(t *testing.T) {
	entries := []Entry{
		{Label: "A", Value: "alpha-value-1"},
		{Label: "B", Value: "value-1-beta-22"},
		{Label: "C", Value: "c\"quoted/value\n"},
		{Label: "D", Value: "MIIEvQIBADANBgkqhkiG9w0B\nAQEFAASCBKcwggSjAgEAAoIB\n"},
	}
	m := New(entries)
	r := rand.New(rand.NewSource(1))
	pieces := []string{"alpha-", "value-1", "-beta-22", "c\\\"quoted\\/value\\n", "MIIEvQIBADANBgkqhkiG9w0B", " ", "\n", "plain text ", "v", "a", "-"}
	for i := 0; i < 2000; i++ {
		var text strings.Builder
		for n := r.Intn(30); n > 0; n-- {
			text.WriteString(pieces[r.Intn(len(pieces))])
		}
		for _, e := range entries {
			if r.Intn(3) == 0 {
				text.WriteString(e.Value)
			}
		}
		whole := text.String()
		var out bytes.Buffer
		w := m.Writer(&out)
		for rest := whole; rest != ""; {
			n := min(len(rest), 1+r.Intn(12))
			_, _ = w.Write([]byte(rest[:n]))
			rest = rest[n:]
		}
		_ = w.Close()
		if want := m.String(whole); out.String() != want {
			t.Fatalf("%q\nwritten in pieces: %q\nmasked whole:      %q", whole, out.String(), want)
		}
	}
}

func TestAFailingWriterBelowIsReported(t *testing.T) {
	w := New(nil).Writer(failing{})
	if _, err := w.Write([]byte("x")); err == nil {
		t.Fatal("the failure was not reported")
	}
}

type failing struct{}

func (failing) Write([]byte) (int, error) { return 0, fmt.Errorf("closed") }

// BenchmarkWriter is a long build log through a masker holding a board's worth of values.
func BenchmarkWriter(b *testing.B) {
	var entries []Entry
	for i := range 60 {
		entries = append(entries, Entry{Label: fmt.Sprintf("S%d", i), Value: fmt.Sprintf("tok_%08x%08x", i*7919, i*104729)})
	}
	m := New(entries)
	line := []byte("2026-12-01T10:00:00Z compiling github.com/example/project/internal/package_name ... ok\n")
	b.SetBytes(int64(len(line)))
	w := m.Writer(io.Discard)
	b.ResetTimer()
	for range b.N {
		_, _ = w.Write(line)
	}
}
