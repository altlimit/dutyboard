package readiness

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"

	"github.com/altlimit/dutyboard/cli/internal/board"
	"github.com/altlimit/dutyboard/cli/internal/state"
	"github.com/zalando/go-keyring"
)

func secretsBoard(id string, secrets ...board.BoardSecret) board.BoardView {
	return board.BoardView{ProjectID: id, Profile: &board.Profile{Secrets: secrets}}
}

func TestBoardSecretsItemListsSetAndMissingByNameOnly(t *testing.T) {
	keyring.MockInit()
	t.Setenv("DUTYBOARD_HOME", t.TempDir())
	if err := state.SetBoardSecret("shop", "NPM_TOKEN", "npm_secretvalue1"); err != nil {
		t.Fatal(err)
	}
	if err := state.SetBoardSecret("shop", "SIGNING_KEY", "old1234\n"); err != nil {
		t.Fatal(err)
	}
	linked := []board.BoardView{
		secretsBoard("shop", board.BoardSecret{Name: "NPM_TOKEN"}, board.BoardSecret{Name: "SIGNING_KEY", As: board.SecretFile}),
		secretsBoard("blog"),
		{ProjectID: "no-profile"},
	}

	it, ok := boardSecretsItem(linked)
	if !ok || it.Key != "board_secrets" || it.Label != "Board secrets" || it.State != Todo || !it.Needed || it.Fix != "dutyboard --secrets" {
		t.Fatalf("item = %+v", it)
	}
	if len(it.Boards) != 1 || it.Boards[0] != "shop" {
		t.Fatalf("boards = %v, want only the board that declares any", it.Boards)
	}
	want := []BoardSecretState{{Board: "shop", Name: "NPM_TOKEN", As: "env", Set: true}, {Board: "shop", Name: "SIGNING_KEY", As: "file", Set: false}}
	if len(it.BoardSecrets) != 2 || it.BoardSecrets[0] != want[0] || it.BoardSecrets[1] != want[1] {
		t.Fatalf("board_secrets = %+v, want %+v", it.BoardSecrets, want)
	}
	if !strings.Contains(it.Detail, "shop SIGNING_KEY") || strings.Contains(it.Detail, "NPM_TOKEN") {
		t.Fatalf("detail = %q, want only the missing one", it.Detail)
	}
	// The MCP fields an older board validates stay empty, so it cannot refuse the report over them.
	body, _ := json.Marshal(it)
	if strings.Contains(string(body), "secretvalue") || strings.Contains(string(body), "old1234") || strings.Contains(string(body), `"secrets"`) || strings.Contains(string(body), `"stored"`) {
		t.Fatalf("report = %s", body)
	}

	if err := state.SetBoardSecret("shop", "SIGNING_KEY", "new12345\n"); err != nil {
		t.Fatal(err)
	}
	if it, _ := boardSecretsItem(linked); it.State != OK || it.Fix != "" || !it.BoardSecrets[1].Set {
		t.Fatalf("with both set: %+v", it)
	}
}

func TestNoBoardSecretsNoItem(t *testing.T) {
	keyring.MockInit()
	t.Setenv("DUTYBOARD_HOME", t.TempDir())
	// A board from before board secrets: its profile has no such field.
	var old board.BoardView
	if err := json.Unmarshal([]byte(`{"project_id":"shop","profile":{"mcp_servers":[{"name":"mail","command":"mail-mcp","secrets":["MAIL_TOKEN"]}]}}`), &old); err != nil {
		t.Fatal(err)
	}
	if it, ok := boardSecretsItem([]board.BoardView{old, {ProjectID: "no-profile"}}); ok {
		t.Fatalf("an item with no board secrets declared: %+v", it)
	}
	// Nor does the field appear on any other item.
	mcp, _ := mcpSecretsItem([]board.BoardView{old})
	if body, _ := json.Marshal(mcp); strings.Contains(string(body), "board_secrets") {
		t.Fatalf("the MCP item carries board_secrets: %s", body)
	}
}

func TestBoardSecretsItemStaysWithinWhatTheBoardTakes(t *testing.T) {
	keyring.MockInit()
	t.Setenv("DUTYBOARD_HOME", t.TempDir())
	var linked []board.BoardView
	for b := 0; b < 8; b++ {
		var secrets []board.BoardSecret
		for n := 0; n < 30; n++ {
			secrets = append(secrets, board.BoardSecret{Name: fmt.Sprintf("SECRET_%d", n)})
		}
		linked = append(linked, secretsBoard(fmt.Sprintf("board-%d", b), secrets...))
	}
	it, _ := boardSecretsItem(linked)
	if len(it.BoardSecrets) != maxBoardSecretStates {
		t.Fatalf("%d entries; the board refuses a report with more than %d", len(it.BoardSecrets), maxBoardSecretStates)
	}
}
