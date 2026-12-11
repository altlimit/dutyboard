package board

import (
	"context"
	"fmt"
)

// Chats (docs/design/chats.md): a person talking with an agent on this machine, outside any duty. The
// board queues a turn and wakes the machine; the machine claims it, runs the agent, and replies.

// ChatMessage is one message of a chat.
type ChatMessage struct {
	Role string `json:"role"` // user, agent, error, card (a duty the agent filed, a change it proposed), or note (the chat switched agents)
	Text string `json:"text"`
	Seq  int    `json:"seq"`
	At   int64  `json:"at"`
	// Files are what the person attached; URL is set on those the agent is to read now.
	Files []ChatFile `json:"files,omitempty"`
}

// ChatFile is a file attached to a chat message.
type ChatFile struct {
	FileID      string `json:"file_id"`
	Name        string `json:"name"`
	ContentType string `json:"content_type"`
	Size        int64  `json:"size"`
	URL         string `json:"url,omitempty"`
	// Path is where this machine put it, relative to the chat's folder; empty when it could not.
	Path string `json:"-"`
}

// ChatBoard is a board a chat reaches.
type ChatBoard struct {
	ProjectID string `json:"project_id"`
	Name      string `json:"name"`
	Role      string `json:"role"`
}

// ChatTurn is a claimed turn: what the agent needs to answer it.
type ChatTurn struct {
	ChatID string `json:"chat_id"`
	TurnID string `json:"turn_id"`
	// Session is the agent's conversation to resume; empty for a chat's first turn.
	Session string      `json:"session"`
	Option  AgentOption `json:"option"`
	Person  string      `json:"person"`
	// Own is whether the person owns this machine.
	Own bool `json:"own"`
	// Pending are the person's messages since the agent last answered; Recent the chat's last messages,
	// for a conversation that has to start again.
	Pending []ChatMessage `json:"pending"`
	Recent  []ChatMessage `json:"recent"`
	// Decisions are the person's answers to the agent's proposals since the last turn.
	Decisions []ChatDecision `json:"decisions"`
	// Focus is the board the chat was started about, if any; it is first in Boards.
	Focus  string      `json:"focus"`
	Boards []ChatBoard `json:"boards"`
}

// ChatDecision is what the person did with a proposal card.
type ChatDecision struct {
	Summary   string `json:"summary"`
	Action    string `json:"action"`
	ProjectID string `json:"project_id"`
	State     string `json:"state"` // approved, declined or failed
	Error     string `json:"error"`
}

// ClaimChat takes a chat's waiting turn.
func (c *Client) ClaimChat(ctx context.Context, chatID string) (*ChatTurn, error) {
	var t ChatTurn
	return &t, c.Call(ctx, "/machine/chat/claim", "", map[string]any{"chat_id": chatID}, &t)
}

// ChatActivity tells the person what the agent is doing now, and answers whether they asked it to stop,
// and whether they wrote something the session has not been shown (steer).
func (c *Client) ChatActivity(ctx context.Context, chatID, turnID string, steps []ChatStep) (stopping, steer bool, err error) {
	var out struct {
		Stopping bool `json:"stopping"`
		Steer    bool `json:"steer"`
	}
	if steps == nil {
		steps = []ChatStep{}
	}
	err = c.Call(ctx, "/machine/chat/activity", "", map[string]any{"chat_id": chatID, "turn_id": turnID, "steps": steps}, &out)
	return out.Stopping, out.Steer, err
}

// ChatStep is one thing the agent did on its way to an answer: a tool it started, what it wrote
// between steps, or its thinking.
type ChatStep struct {
	Kind string `json:"k"` // tool, text or thinking
	Text string `json:"t"`
	At   int64  `json:"at"`
}

// ChatSteer takes what the person wrote while the turn runs, which the board then counts as shown.
func (c *Client) ChatSteer(ctx context.Context, chatID, turnID string) ([]ChatMessage, error) {
	var out struct {
		Messages []ChatMessage `json:"messages"`
	}
	err := c.Call(ctx, "/machine/chat/steer", "", map[string]any{"chat_id": chatID, "turn_id": turnID}, &out)
	return out.Messages, err
}

// ReplyChat ends a turn with the agent's answer, or with why there is none (failed), and keeps the
// conversation the next turn resumes.
func (c *Client) ReplyChat(ctx context.Context, chatID, turnID, text, session string, failed bool, steps []ChatStep, fileIDs []string) error {
	return c.Call(ctx, "/machine/chat/reply", "", map[string]any{"chat_id": chatID, "turn_id": turnID, "text": text, "session": session, "failed": failed, "steps": steps, "file_ids": fileIDs}, nil)
}

// ShareChatFile puts a file the chat's agent made in the chat, for its answer: its file_id.
func (c *Client) ShareChatFile(ctx context.Context, chatID, turnID, name string, data []byte) (string, error) {
	if len(data) == 0 {
		return "", fmt.Errorf("%s is empty", name)
	}
	contentType := contentTypeOf(name, data)
	var minted struct {
		FileID          string            `json:"file_id"`
		UploadURL       string            `json:"upload_url"`
		RequiredHeaders map[string]string `json:"required_headers"`
	}
	if err := c.Call(ctx, "/machine/chat/share", "", map[string]any{"chat_id": chatID, "turn_id": turnID, "name": name, "content_type": contentType, "size": len(data)}, &minted); err != nil {
		return "", err
	}
	return minted.FileID, putUpload(ctx, minted.UploadURL, minted.RequiredHeaders, name, contentType, data)
}

// KnownChats answers which of these chats are still this machine's: the folders of the rest can go.
func (c *Client) KnownChats(ctx context.Context, ids []string) ([]string, error) {
	var out struct {
		ChatIDs []string `json:"chat_ids"`
	}
	err := c.Call(ctx, "/machine/chats/known", "", map[string]any{"chat_ids": ids}, &out)
	return out.ChatIDs, err
}

// ChatMCP forwards one JSON-RPC message from a chat's session to the chat's tools, which act as its
// person. Like RawMCP, msg must be what the bridge decoded and checked, written out again.
func (c *Client) ChatMCP(ctx context.Context, chatID string, msg []byte) ([]byte, error) {
	return c.rawMCP(ctx, "/chat/mcp", "x-dutyboard-chat", chatID, msg)
}
