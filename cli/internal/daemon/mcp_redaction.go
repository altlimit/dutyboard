package daemon

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"strings"
	"unicode"

	"github.com/altlimit/dutyboard/cli/internal/board"
	"github.com/altlimit/dutyboard/cli/internal/redact"
)

func inlineAttachmentRefusal(mask *redact.Masker, tool string, args map[string]any) string {
	if tool == "board_call" {
		tool, _ = args["operation"].(string)
		args, _ = args["arguments"].(map[string]any)
	}
	if tool != "duty_attach" || args["content_base64"] == nil {
		return ""
	}
	content, ok := args["content_base64"].(string)
	if !ok {
		return "attachment refused: content_base64 must be a string"
	}
	if label, found := mask.Contains(content); found {
		return fmt.Sprintf("attachment refused: its inline data contains [secret:%s]", label)
	}
	// Match the board's decoder: data URLs, whitespace, padding and either base64 alphabet.
	if header, rest, ok := strings.Cut(content, ";base64,"); ok && strings.HasPrefix(header, "data:") && !strings.Contains(header, ";") {
		content = rest
	}
	content = strings.Map(func(r rune) rune {
		switch {
		case unicode.IsSpace(r) || r == '\uFEFF' || r == '=':
			return -1
		case r == '-':
			return '+'
		case r == '_':
			return '/'
		default:
			return r
		}
	}, content)
	if len(content) > base64.RawStdEncoding.EncodedLen(board.InlineAttachmentLimit) {
		return "attachment refused: inline data exceeds 2 MiB"
	}
	decoded, err := base64.RawStdEncoding.DecodeString(content)
	if err != nil {
		return "attachment refused: content_base64 is invalid"
	}
	if label, found := mask.ContainsBytes(decoded); found {
		return fmt.Sprintf("attachment refused: its inline data contains [secret:%s]", label)
	}
	return ""
}

const secretNotice = "DutyBoard masked a secret value in the request. Use the placeholder or the secret's name in future board writes."

// forwardMCP checks the complete outgoing JSON message, including nested tool arguments, object
// keys, and protocol metadata. Local authorization always sees the original call.
func (d *Daemon) forwardMCP(ctx context.Context, s *session, raw json.RawMessage) (json.RawMessage, error) {
	if s.run == nil || s.run.masker().Empty() {
		return d.api.RawMCP(ctx, s.board, raw)
	}
	var request map[string]any
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	if err := dec.Decode(&request); err != nil {
		return nil, err
	}
	id, hasID := request["id"]
	mask := s.run.masker()
	clean, changed := maskMCPValue(mask, request)
	if !changed {
		return d.api.RawMCP(ctx, s.board, raw)
	}
	forwarded, err := json.Marshal(clean)
	if err != nil {
		return nil, err
	}
	reply, err := d.api.RawMCP(ctx, s.board, forwarded)
	if err != nil {
		return nil, fmt.Errorf("%s %s", secretNotice, mask.String(err.Error()))
	}
	if len(reply) == 0 {
		return reply, nil
	}

	var response map[string]any
	dec = json.NewDecoder(bytes.NewReader(reply))
	dec.UseNumber()
	if err := dec.Decode(&response); err != nil {
		return nil, err
	}
	// Only the local caller sees the original ID, so its JSON-RPC correlation still works.
	if hasID {
		response["id"] = id
	}
	if result, ok := response["result"].(map[string]any); ok {
		part := map[string]any{"type": "text", "text": secretNotice}
		if content, ok := result["content"].([]any); ok {
			result["content"] = append(content, part)
		}
	} else if rpcErr, ok := response["error"].(map[string]any); ok {
		message, _ := rpcErr["message"].(string)
		rpcErr["message"] = message + "\n" + secretNotice
	}
	return json.Marshal(response)
}

func maskMCPValue(mask *redact.Masker, value any) (any, bool) {
	switch v := value.(type) {
	case string:
		safe := mask.String(v)
		return safe, safe != v
	case json.Number:
		safe := mask.String(v.String())
		if safe != v.String() {
			return safe, true
		}
	case map[string]any:
		clean := make(map[string]any, len(v))
		changed := false
		for key, child := range v {
			safeKey := mask.String(key)
			safeChild, masked := maskMCPValue(mask, child)
			clean[safeKey] = safeChild
			changed = changed || masked || safeKey != key
		}
		return clean, changed
	case []any:
		changed := false
		for i, child := range v {
			safe, masked := maskMCPValue(mask, child)
			v[i] = safe
			changed = changed || masked
		}
		return v, changed
	}
	return value, false
}
