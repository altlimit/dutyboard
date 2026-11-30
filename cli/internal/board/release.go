package board

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"regexp"
	"time"
)

// ReleaseStatus is the hosted product's own update decision, never a CLI comparison.
type ReleaseStatus struct {
	Current         string  `json:"current"`
	Latest          *string `json:"latest"`
	UpdateAvailable *bool   `json:"update_available"`
}

var releaseVersion = regexp.MustCompile(`^v?(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$`)

func validReleaseVersion(v string) bool { return len(v) <= 32 && releaseVersion.MatchString(v) }

// Release reads the public endpoint without sending a machine credential. Limit both time and bytes;
// an older server, proxy error or incomplete response means that upgrade availability is unknown.
func (c *Client) Release(ctx context.Context) (*ReleaseStatus, error) {
	ctx, cancel := context.WithTimeout(ctx, 6*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, c.Server+"/release", nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("accept", "application/json")
	client := *c.HTTP
	client.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	res, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("release status: HTTP %d", res.StatusCode)
	}
	const limit = 16 * 1024
	raw, err := io.ReadAll(io.LimitReader(res.Body, limit+1))
	if err != nil {
		return nil, err
	}
	if len(raw) > limit {
		return nil, fmt.Errorf("release status exceeds limit")
	}
	var status ReleaseStatus
	if err := json.Unmarshal(raw, &status); err != nil {
		return nil, err
	}
	if !validReleaseVersion(status.Current) || status.UpdateAvailable == nil ||
		(status.Latest != nil && !validReleaseVersion(*status.Latest)) ||
		(*status.UpdateAvailable && status.Latest == nil) {
		return nil, fmt.Errorf("invalid release status")
	}
	return &status, nil
}
