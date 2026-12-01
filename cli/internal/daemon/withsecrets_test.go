package daemon

import (
	"context"
	"fmt"
	"strings"
	"testing"

	"github.com/altlimit/dutyboard/cli/internal/board"
	"github.com/altlimit/dutyboard/cli/internal/localmcp"
	"github.com/altlimit/dutyboard/cli/internal/prompt"
	"github.com/altlimit/dutyboard/cli/internal/state"
)

const (
	npmToken   = "npm_shopvalue_123"
	signingKey = "-----BEGIN KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC\n-----END KEY-----\n"
	stripeKey  = "rk_live_mcpserver_456"
	otherToken = "other_board_value_789"
)

// grantingDaemon is a daemon running sessions on two boards: shop declares NPM_TOKEN (set),
// SIGNING_KEY (a file, set) and UNSET_TOKEN, and an MCP server with a secret; other declares
// OTHER_TOKEN, set too. A value is also kept for a name shop no longer declares.
func grantingDaemon(t *testing.T) (*Daemon, *syncBuffer) {
	t.Helper()
	d, logs := secretsDaemon(t, &secretsBoardServer{})
	shop := declaring("shop",
		board.BoardSecret{Name: "NPM_TOKEN", Note: "publishes the package"},
		board.BoardSecret{Name: "SIGNING_KEY", As: board.SecretFile},
		board.BoardSecret{Name: "UNSET_TOKEN"},
	)
	shop.Profile.MCPServers = []board.MCPServer{{Name: "stripe", Command: "stripe-mcp", Secrets: []string{"STRIPE_KEY"}}}
	d.views["shop"] = shop
	d.views["other"] = declaring("other", board.BoardSecret{Name: "OTHER_TOKEN"})
	for _, s := range []struct{ board, name, value string }{
		{"shop", "NPM_TOKEN", npmToken}, {"shop", "SIGNING_KEY", signingKey},
		{"shop", "DROPPED_TOKEN", "dropped_value_000"}, {"other", "OTHER_TOKEN", otherToken},
	} {
		if err := state.SetBoardSecret(s.board, s.name, s.value); err != nil {
			t.Fatal(err)
		}
	}
	if err := state.SetCredential(state.MCPSecret("shop", "stripe", "STRIPE_KEY"), stripeKey); err != nil {
		t.Fatal(err)
	}
	d.tokens = map[string]*Run{}
	for kind, token := range map[string]string{
		"work": "tok-work", "setup": "tok-setup", "note_review": "tok-review",
		"rules": "tok-rules", "roster": "tok-roster", "retro": "tok-retro",
	} {
		d.tokens[token] = &Run{Board: "shop", DutyID: "duty_" + kind, Kind: kind, Title: "Publish v2", Token: token}
	}
	d.tokens["tok-legacy"] = &Run{Board: "shop", DutyID: "duty_legacy", Title: "Old work", Token: "tok-legacy"}
	d.tokens["tok-other"] = &Run{Board: "other", DutyID: "duty_o", Kind: "work", Title: "Other work", Token: "tok-other"}
	return d, logs
}

func TestASessionIsGivenItsBoardsSecretsAndEveryValueToMask(t *testing.T) {
	d, logs := grantingDaemon(t)
	grant, err := d.Secrets(context.Background(), "tok-work", []string{"NPM_TOKEN", "SIGNING_KEY", "NPM_TOKEN"})
	if err != nil {
		t.Fatal(err)
	}
	want := []localmcp.Secret{{Name: "NPM_TOKEN", As: "env", Value: npmToken}, {Name: "SIGNING_KEY", As: "file", Value: signingKey}}
	if fmt.Sprint(grant.Secrets) != fmt.Sprint(want) {
		t.Fatalf("given %+v", grant.Secrets)
	}
	masked := map[string]string{}
	for _, m := range grant.Mask {
		masked[m.Label] = m.Value
	}
	wantMask := map[string]string{"NPM_TOKEN": npmToken, "SIGNING_KEY": signingKey, "stripe/STRIPE_KEY": stripeKey, "DUTYBOARD_RUN_TOKEN": "tok-work"}
	if fmt.Sprint(masked) != fmt.Sprint(wantMask) {
		t.Fatalf("masked %v, want %v", masked, wantMask)
	}
	if line := logs.String(); line != "shop: gave NPM_TOKEN, SIGNING_KEY to a command of \"Publish v2\"\n" {
		t.Fatalf("logged %q", line)
	}

	// Setup sessions, and a duty from a board too old to say its kind, are given them too.
	for _, token := range []string{"tok-setup", "tok-legacy"} {
		if _, err := d.Secrets(context.Background(), token, []string{"NPM_TOKEN"}); err != nil {
			t.Fatalf("%s: %v", token, err)
		}
	}
}

func TestSecretsAreRefusedNamingNamesNeverValues(t *testing.T) {
	d, logs := grantingDaemon(t)
	tooMany := make([]string, localmcp.MaxSecretNames+1)
	for i := range tooMany {
		tooMany[i] = "NPM_TOKEN"
	}
	d.tokens["tok-stopping"] = &Run{Board: "shop", Kind: "work", Token: "tok-stopping"}
	d.tokens["tok-stopping"].byBoard.Store(true)

	cases := []struct {
		name, token string
		names       []string
		want        string
	}{
		{"no token", "", []string{"NPM_TOKEN"}, "not a session the dutyboard daemon is running"},
		{"a token no session holds", "tok-gone", []string{"NPM_TOKEN"}, "not a session the dutyboard daemon is running"},
		{"a session being stopped", "tok-stopping", []string{"NPM_TOKEN"}, "being stopped"},
		{"a note review", "tok-review", []string{"NPM_TOKEN"}, "a note review session is not given secrets"},
		{"a rules session", "tok-rules", []string{"NPM_TOKEN"}, "a rules session is not given secrets"},
		{"a roster session", "tok-roster", []string{"NPM_TOKEN"}, "a roster session is not given secrets"},
		{"a retro session", "tok-retro", []string{"NPM_TOKEN"}, "a retro session is not given secrets"},
		{"no names", "tok-work", nil, "name at least one secret"},
		{"too many names", "tok-work", tooMany, "at most 30 secrets"},
		{"an unknown name", "tok-work", []string{"NPM_TOKEN", "NOPE"}, "board shop declares no secret NOPE; it declares NPM_TOKEN, SIGNING_KEY, UNSET_TOKEN"},
		{"another board's name", "tok-work", []string{"OTHER_TOKEN"}, "board shop declares no secret OTHER_TOKEN"},
		{"a name the board dropped", "tok-work", []string{"DROPPED_TOKEN"}, "board shop declares no secret DROPPED_TOKEN"},
		{"an MCP server's secret", "tok-work", []string{"STRIPE_KEY"}, "board shop declares no secret STRIPE_KEY"},
		{"a value where a name goes", "tok-work", []string{npmToken}, "declares no secret (a name no secret can have)"},
		{"an unset name", "tok-work", []string{"NPM_TOKEN", "UNSET_TOKEN"}, "this machine has no value for UNSET_TOKEN — ask on the board for the owner to set it under board settings → Secrets"},
		{"the other board's session asking for this one's", "tok-other", []string{"NPM_TOKEN"}, "board other declares no secret NPM_TOKEN; it declares OTHER_TOKEN"},
	}
	for _, c := range cases {
		grant, err := d.Secrets(context.Background(), c.token, c.names)
		if err == nil {
			t.Errorf("%s: given %+v", c.name, grant)
			continue
		}
		if !strings.Contains(err.Error(), c.want) {
			t.Errorf("%s: refused with %q, want %q", c.name, err, c.want)
		}
		for _, value := range []string{npmToken, signingKey, stripeKey, otherToken, "dropped_value_000", "MIIEvQIBADANBgkqhkiG9w0BAQEFAASC"} {
			if strings.Contains(err.Error(), value) {
				t.Errorf("%s: the refusal repeats a value: %q", c.name, err)
			}
		}
	}
	if logs.String() != "" {
		t.Fatalf("a refusal was logged as a grant: %q", logs.String())
	}
}

func TestSessionsAreToldWhichSecretsThisMachineHas(t *testing.T) {
	d, _ := grantingDaemon(t)
	got := promptSecrets(d.views["shop"])
	want := []prompt.Secret{
		{Name: "NPM_TOKEN", As: "env", Note: "publishes the package", Set: true},
		{Name: "SIGNING_KEY", As: "file", Set: true},
		{Name: "UNSET_TOKEN", As: "env", Set: false},
	}
	if fmt.Sprint(got) != fmt.Sprint(want) {
		t.Fatalf("told %+v", got)
	}
	if promptSecrets(board.BoardView{ProjectID: "none", Profile: &board.Profile{}}) != nil {
		t.Fatal("a board with no secrets has a secrets section")
	}
	for kind, uses := range map[string]bool{"": true, "work": true, "setup": true, "note_review": false, "rules": false, "roster": false, "retro": false} {
		if usesSecrets(kind) != uses {
			t.Errorf("usesSecrets(%q) = %v", kind, !uses)
		}
	}
}
