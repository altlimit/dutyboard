package board

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"net/http"
	"os"
	"path"
	"strings"
)

// Files on a duty, as a machine moves them: a board of one-off tasks hands its session the files a
// person attached, in a folder, and puts the files the session made back on the duty.

// Attachment is one file on a duty, with a short-lived URL to fetch it by while it is not Pending.
type Attachment struct {
	ID          string `json:"id"`
	Name        string `json:"name"`
	ContentType string `json:"content_type"`
	Size        int64  `json:"size"`
	AuthorType  string `json:"author_type"` // "human" or "agent"
	URL         string `json:"url"`
	Pending     bool   `json:"pending"` // reserved, and its bytes not arrived yet
}

// Attachments lists the files on a duty.
func (c *Client) Attachments(ctx context.Context, board, dutyID string) ([]Attachment, error) {
	var out struct {
		Attachments []Attachment `json:"attachments"`
	}
	return out.Attachments, c.Call(ctx, "/duty/attachments", board, map[string]any{"duty_id": dutyID}, &out)
}

// DeleteAttachment removes a file from a duty.
func (c *Client) DeleteAttachment(ctx context.Context, board, attachmentID string) error {
	return c.Call(ctx, "/duty/attachment/delete", board, map[string]any{"attachment_id": attachmentID}, nil)
}

// transfers move file bodies, which can take longer than an API call is allowed; the caller's context
// bounds them instead.
var transfers = &http.Client{}

// Download saves an attachment to path.
func (c *Client) Download(ctx context.Context, a Attachment, path string) error {
	if a.URL == "" {
		return fmt.Errorf("%s has no URL to fetch it by yet", a.Name)
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, a.URL, nil)
	if err != nil {
		return err
	}
	res, err := transfers.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	if res.StatusCode >= 300 {
		return fmt.Errorf("fetching %s: %s", a.Name, res.Status)
	}
	tmp := path + ".part"
	f, err := os.Create(tmp)
	if err != nil {
		return err
	}
	if _, err := io.Copy(f, res.Body); err != nil {
		f.Close()
		os.Remove(tmp)
		return fmt.Errorf("fetching %s: %w", a.Name, err)
	}
	if err := f.Close(); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}

// Attachment limits match functions/src/attachments.js. Larger files go through signed storage.
const (
	InlineAttachmentLimit = 2 << 20
	AttachmentLimit       = 50 << 20
)

// AttachFile puts the caller's checked bytes on a duty, using inline or signed storage by size.
func (c *Client) AttachFile(ctx context.Context, board, dutyID, agentID, name string, data []byte) error {
	if len(data) == 0 {
		return fmt.Errorf("%s is empty", name)
	}
	contentType := contentTypeOf(name, data)
	if len(data) <= InlineAttachmentLimit {
		return c.Attach(ctx, board, dutyID, agentID, name, contentType, data)
	}
	var minted struct {
		UploadURL       string            `json:"upload_url"`
		RequiredHeaders map[string]string `json:"required_headers"`
	}
	if err := c.Call(ctx, "/duty/attach", board, map[string]any{
		"duty_id": dutyID, "agent_id": agentID, "name": name, "content_type": contentType, "size": len(data),
	}, &minted); err != nil {
		return err
	}
	return putUpload(ctx, minted.UploadURL, minted.RequiredHeaders, name, contentType, data)
}

// putUpload sends a file's bytes to the signed URL the board minted for them.
func putUpload(ctx context.Context, url string, headers map[string]string, name, contentType string, data []byte) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodPut, url, bytes.NewReader(data))
	if err != nil {
		return err
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	if req.Header.Get("content-type") == "" {
		req.Header.Set("content-type", contentType)
	}
	res, err := transfers.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	if res.StatusCode >= 300 {
		body, _ := io.ReadAll(io.LimitReader(res.Body, 2000))
		return fmt.Errorf("uploading %s: %s %s", name, res.Status, strings.TrimSpace(string(body)))
	}
	return nil
}

// contentTypeOf names a file's type from its first bytes, and its extension where those say little.
func contentTypeOf(name string, data []byte) string {
	sniffed := http.DetectContentType(data)
	if sniffed != "application/octet-stream" && !strings.HasPrefix(sniffed, "text/plain") {
		return sniffed
	}
	switch strings.ToLower(path.Ext(name)) {
	case ".md":
		return "text/markdown; charset=utf-8"
	case ".csv":
		return "text/csv; charset=utf-8"
	case ".json":
		return "application/json"
	case ".docx":
		return "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
	case ".xlsx":
		return "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
	case ".pptx":
		return "application/vnd.openxmlformats-officedocument.presentationml.presentation"
	}
	return sniffed
}
