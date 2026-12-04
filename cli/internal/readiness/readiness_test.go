package readiness

import (
	"slices"
	"testing"

	"github.com/altlimit/dutyboard/cli/internal/board"
	"github.com/altlimit/dutyboard/cli/internal/runner"
)

func TestGitHubCLIRequiredForAnyRepository(t *testing.T) {
	t.Setenv("PATH", t.TempDir())
	view := func(id, main string, others ...string) board.BoardView {
		profile := &board.Profile{Deploy: board.Deploy{Method: main}}
		for _, method := range others {
			profile.Repos = append(profile.Repos, board.Repo{Deploy: board.Deploy{Method: method}})
		}
		return board.BoardView{ProjectID: id, Profile: profile}
	}
	report := Check(t.Context(), []board.BoardView{
		view("secondary-ci", "", "command", "ci", "ci-dispatch"),
		view("secondary-dispatch", "none", "ci-dispatch"),
		view("main-ci", "ci", "ci"),
		view("without-ci", "command", "command", "none", ""),
	}, nil)
	for _, item := range report.Items {
		if item.Key != "gh" {
			continue
		}
		if want := []string{"secondary-ci", "secondary-dispatch", "main-ci"}; !item.Needed || !slices.Equal(item.Boards, want) {
			t.Fatalf("GitHub CLI readiness: %+v; want needed for %v", item, want)
		}
		return
	}
	t.Fatal("GitHub CLI readiness missing")
}

func TestAgentItem(t *testing.T) {
	yes, no := true, false
	for _, c := range []struct {
		name    string
		s       runner.Status
		state   string
		actions []string
	}{
		{"missing", runner.Status{Agent: "codex"}, Todo, []string{ActionInstall}},
		{"signed out", runner.Status{Agent: "codex", Installed: true, SignedIn: &no}, Todo, []string{ActionSignIn}},
		{"cannot say", runner.Status{Agent: "claude-code", Installed: true}, Unknown, nil},
		{"ready", runner.Status{Agent: "cursor", Installed: true, SignedIn: &yes}, OK, nil},
	} {
		it := agentItem(c.s)
		if it.State != c.state || len(it.Actions) != len(c.actions) || (len(c.actions) > 0 && it.Actions[0] != c.actions[0]) {
			t.Errorf("%s: got %s %v, want %s %v", c.name, it.State, it.Actions, c.state, c.actions)
		}
	}
}

func TestTodoAndRank(t *testing.T) {
	r := Report{Items: []Item{
		{Key: "a", State: OK, Needed: true},
		{Key: "b", State: Todo, Needed: false},
		{Key: "c", State: Todo, Needed: true},
	}}
	todo := r.Todo()
	if len(todo) != 1 || todo[0].Key != "c" {
		t.Fatalf("Todo() = %v, want just c", todo)
	}
	if !(rank(r.Items[2]) < rank(r.Items[0]) && rank(r.Items[0]) < rank(r.Items[1])) {
		t.Fatal("a needed todo should rank before a needed ok, before anything not needed")
	}
}

func TestAgentAlternativesAreNotRequirements(t *testing.T) {
	yes, no := true, false
	ready := runner.Status{Agent: "codex", Installed: true, SignedIn: &yes}
	missing := runner.Status{Agent: "cursor"}
	signedOut := runner.Status{Agent: "claude-code", Installed: true, SignedIn: &no}
	codex, cursor, claude := board.AgentOption{Agent: "codex"}, board.AgentOption{Agent: "cursor"}, board.AgentOption{Agent: "claude-code"}
	enabled := []board.AgentOption{cursor, claude, codex}
	linked := []board.BoardView{{ProjectID: "inherited", Runner: &board.Runner{UseMachineDefaults: true}}, {ProjectID: "override", Runner: &board.Runner{Options: enabled}}}
	required, anyReady := requiredAgents([]runner.Status{missing, signedOut, ready}, linked, enabled)
	if !anyReady || len(required["cursor"]) != 0 || len(required["claude-code"]) != 0 || len(required["codex"]) != 2 {
		t.Fatalf("optional fallback is blocking: %v", required)
	}
	// Explicit single-agent overrides still need their selected agent.
	linked = []board.BoardView{{ProjectID: "pinned", Runner: &board.Runner{Options: []board.AgentOption{cursor}}}}
	required, _ = requiredAgents([]runner.Status{missing, ready}, linked, enabled)
	if len(required["cursor"]) != 1 {
		t.Fatal("unusable explicit override hidden")
	}
	// A ready CLI not enabled on this machine is not a usable fallback.
	linked[0].Runner.Options = []board.AgentOption{cursor, codex}
	required, _ = requiredAgents([]runner.Status{missing, ready}, linked, []board.AgentOption{cursor})
	if len(required["cursor"]) != 1 || len(required["codex"]) != 0 {
		t.Fatal("disabled agent counted as a fallback")
	}
	// Unknown sign-in status is usable, matching the runner's existing behavior.
	ready.SignedIn = nil
	required, _ = requiredAgents([]runner.Status{missing, ready}, linked, enabled)
	if len(required["cursor"]) != 0 {
		t.Fatal("unknown sign-in status blocked fallback")
	}
	// None ready asks for one agent, not three separate mandatory installs.
	for _, linked := range [][]board.BoardView{nil, linked} {
		required, anyReady = requiredAgents([]runner.Status{{Agent: "codex"}, missing, signedOut}, linked, enabled)
		if anyReady || len(required) != 0 {
			t.Fatal("all unavailable should use the aggregate setup prompt")
		}
	}
}

// The board lets a machine's sessions link duties only when its report has this item, and ready.
func TestDutyLinksItemSaysThisDaemonGuardsTheTool(t *testing.T) {
	it := dutyLinksItem()
	if it.Key != "duty_links" || it.State != OK || it.Needed || it.Label == "" {
		t.Fatalf("duty links item = %+v", it)
	}
}

// The console reads the item's absence to name machines that complete duties without checking the
// deploy, so every machine that holds them says so, whatever its boards ask for.
func TestDeployChecksItem(t *testing.T) {
	ticked := board.BoardView{ProjectID: "checks", Profile: &board.Profile{Deploy: board.Deploy{Method: "ci", CheckAfter: true}}}
	plain := board.BoardView{ProjectID: "plain", Profile: &board.Profile{Deploy: board.Deploy{Method: "ci"}}}
	for _, linked := range [][]board.BoardView{nil, {plain, {ProjectID: "bare"}}, {plain, ticked}} {
		it := deployChecksItem(linked)
		var want []string
		if len(linked) == 2 && linked[1].ProjectID == "checks" {
			want = []string{"checks"}
		}
		if it.Key != "deploy_checks" || it.State != OK || it.Needed || it.Label == "" || !slices.Equal(it.Boards, want) {
			t.Fatalf("deploy checks item for %d boards: %+v; want ready, not needed, for %v", len(linked), it, want)
		}
	}
	t.Setenv("PATH", t.TempDir())
	t.Setenv("DUTYBOARD_HOME", t.TempDir())
	report := Check(t.Context(), nil, nil)
	if !slices.ContainsFunc(report.Items, func(it Item) bool { return it.Key == "deploy_checks" }) {
		t.Fatalf("the checklist does not say this machine holds duties for their deploy: %+v", report.Items)
	}
}

// A machine's report says it guards duty links, holds duties for their deploy and speaks grouped
// delivery, each a ready item: the board offers a link, a hold or a delivery child only on these.
func TestTheReportCarriesEveryProtocolItem(t *testing.T) {
	it := deliveryItem()
	if it.Key != DeliveryKey || DeliveryKey != "parent_child_delivery_v1" || it.State != OK || it.Needed || it.Label == "" {
		t.Fatalf("delivery item = %+v", it)
	}
	t.Setenv("PATH", t.TempDir())
	t.Setenv("DUTYBOARD_HOME", t.TempDir())
	report := Check(t.Context(), nil, nil)
	for _, key := range []string{"duty_links", "deploy_checks", DeliveryKey} {
		if !slices.ContainsFunc(report.Items, func(it Item) bool { return it.Key == key && it.State == OK }) {
			t.Fatalf("the checklist lacks a ready %s item: %+v", key, report.Items)
		}
	}
}
