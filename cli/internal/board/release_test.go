package board

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

type releaseTransport func(*http.Request) (*http.Response, error)

func (f releaseTransport) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func TestReleaseBoundedAndPublic(t *testing.T) {
	c := New("https://board.example", "private-test-key")
	c.HTTP.Transport = releaseTransport(func(r *http.Request) (*http.Response, error) {
		deadline, ok := r.Context().Deadline()
		if !ok || time.Until(deadline) > 6*time.Second {
			t.Error("request lacks bounded deadline")
		}
		if r.Header.Get("Authorization") != "" {
			t.Error("credential sent to public endpoint")
		}
		return nil, errors.New("offline")
	})
	if _, err := c.Release(context.Background()); err == nil {
		t.Fatal("network failure accepted")
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := c.Release(ctx); err == nil {
		t.Fatal("cancellation accepted")
	}
}

func TestReleaseDoesNotFollowRedirect(t *testing.T) {
	hit := false
	destination := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { hit = true }))
	defer destination.Close()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { http.Redirect(w, r, destination.URL, http.StatusFound) }))
	defer server.Close()
	if _, err := New(server.URL, "").Release(context.Background()); err == nil {
		t.Fatal("redirect accepted")
	}
	if hit {
		t.Fatal("followed release redirect")
	}
}
