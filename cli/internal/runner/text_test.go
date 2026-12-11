package runner

import "testing"

func TestStreamText(t *testing.T) {
	c := &claudeStream{mask: func(s string) string { return s }}
	cases := []struct {
		line, kind, text string
	}{
		{`{"type":"assistant","message":{"content":[{"type":"text","text":" Let me look at the README. "}]}}`, "text", "Let me look at the README."},
		{`{"type":"assistant","message":{"content":[{"type":"thinking","thinking":"The bug is in the parser."}]}}`, "thinking", "The bug is in the parser."},
		{`{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Read","input":{}}]}}`, "", ""},
		{`{"type":"result","result":"done"}`, "", ""},
	}
	for _, tc := range cases {
		if k, txt := c.Text([]byte(tc.line)); k != tc.kind || txt != tc.text {
			t.Errorf("%s: got %q %q", tc.line, k, txt)
		}
	}
	x := &codexStream{}
	if k, txt := x.Text([]byte(`{"type":"item.completed","item":{"type":"reasoning","text":"**Checking** the tests"}}`)); k != "thinking" || txt != "**Checking** the tests" {
		t.Errorf("codex reasoning: %q %q", k, txt)
	}
	if _, txt := x.Text([]byte(`{"type":"item.completed","item":{"type":"agent_message","text":"Answer"}}`)); txt != "" {
		t.Error("the answer is the reply, not a step")
	}
}
