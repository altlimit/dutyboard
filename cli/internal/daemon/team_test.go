package daemon

import (
	"encoding/json"
	"path/filepath"
	"strings"
	"testing"

	"github.com/altlimit/dutyboard/cli/internal/board"
	"github.com/altlimit/dutyboard/cli/internal/state"
)

func softwareTeam(as string) *board.Team {
	roles := []board.Role{
		{ID: "duty-officer", Name: "Duty Officer", Summary: "Reads every new duty first.", Intake: true},
		{ID: "engineer", Name: "Engineer", Summary: "Builds changes.", Reviewed: true},
		{ID: "qa", Name: "QA", Summary: "Verifies the work.", Reviews: true},
	}
	t := &board.Team{}
	t.Settings.MaxBounces = 3
	for _, r := range roles {
		if r.ID == as {
			t.Role = r
		} else {
			t.Others = append(t.Others, r)
		}
	}
	return t
}

// A role whose work is reviewed cannot land, deploy or complete it — and is told who to hand it to.
func TestBuilderCannotLandItsOwnWork(t *testing.T) {
	builder := &session{board: "b", run: &Run{DutyID: "d1", Kind: "work", team: softwareTeam("engineer")}}
	for _, name := range []string{"duty_integrate", "duty_complete", "altengine_deploy_static", "altengine_deploy_function"} {
		got := guard(builder, name, map[string]any{"duty_id": "d1"})
		if !strings.Contains(got, "QA (`qa`)") || !strings.Contains(got, "duty_handoff") {
			t.Errorf("%s as Engineer: %q", name, got)
		}
	}
	for _, name := range []string{"duty_handoff", "duty_checkpoint", "duty_fail", "board_memory_write"} {
		if got := guard(builder, name, map[string]any{"duty_id": "d1"}); got != "" {
			t.Errorf("%s as Engineer was refused: %s", name, got)
		}
	}
	if got := guard(builder, "duty_handoff", map[string]any{"duty_id": "other"}); got == "" {
		t.Error("a session handed on a duty that is not its own")
	}

	// The reviewer lands it, by the usual rule: integrate first.
	reviewer := &session{board: "b", run: &Run{DutyID: "d1", Kind: "work", team: softwareTeam("qa")}}
	if got := guard(reviewer, "duty_integrate", nil); got != "" {
		t.Errorf("QA could not land: %s", got)
	}
	if got := guard(reviewer, "duty_complete", map[string]any{"duty_id": "d1"}); !strings.Contains(got, "duty_integrate first") {
		t.Errorf("QA completing before landing: %q", got)
	}
	// The role that reads duties first may finish the trivial ones itself.
	officer := &session{board: "b", run: &Run{DutyID: "d1", Kind: "work", team: softwareTeam("duty-officer")}}
	if got := guard(officer, "duty_integrate", nil); got != "" {
		t.Errorf("the Duty Officer could not land a trivial change: %s", got)
	}

	// No team: nothing to hand on to, and nothing else changes.
	alone := &session{board: "b", run: &Run{DutyID: "d1", Kind: "work"}}
	if got := guard(alone, "duty_handoff", map[string]any{"duty_id": "d1"}); !strings.Contains(got, "not being worked by a team") {
		t.Errorf("handoff with no team: %q", got)
	}
	if got := guard(alone, "duty_integrate", nil); got != "" {
		t.Errorf("a duty with no team could not land: %s", got)
	}
	if got := guard(alone, "board_roster_submit", map[string]any{"duty_id": "d1"}); got == "" {
		t.Error("ordinary work handed in a team")
	}
	drafting := &session{board: "b", run: &Run{DutyID: "d1", Kind: "roster"}}
	if got := guard(drafting, "board_roster_submit", map[string]any{"duty_id": "d1"}); got != "" {
		t.Errorf("a roster duty could not hand its team in: %s", got)
	}
}

// What a session is offered matches what it may do, and duty_handoff names exactly who it can go to.
func TestToolsOfferedFollowTheRole(t *testing.T) {
	d := &Daemon{views: map[string]board.BoardView{}}
	raw := json.RawMessage(`{"jsonrpc":"2.0","id":1,"result":{"tools":[
 {"name":"duty_complete"},{"name":"duty_fail"},{"name":"duty_checkpoint"},{"name":"board_roster_submit"},
 {"name":"board_memory"},{"name":"board_memory_write"},{"name":"board_roster"},
 {"name":"duty_handoff","description":"generic","inputSchema":{"properties":{"to_role":{"type":"string"}}}}
 ]}}`)
	offered := func(s *session) (map[string]string, []string) {
		t.Helper()
		out, err := d.filterTools(raw, s)
		if err != nil {
			t.Fatal(err)
		}
		var env struct {
			Result struct {
				Tools []struct {
					Name, Description string
					InputSchema       struct {
						Properties struct {
							ToRole struct{ Enum []string } `json:"to_role"`
						}
					}
				}
			}
		}
		if err := json.Unmarshal(out, &env); err != nil {
			t.Fatal(err)
		}
		found := map[string]string{}
		var to []string
		for _, tool := range env.Result.Tools {
			found[tool.Name] = tool.Description
			if tool.Name == "duty_handoff" {
				to = tool.InputSchema.Properties.ToRole.Enum
			}
		}
		return found, to
	}
	has := func(m map[string]string, name string) bool { _, ok := m[name]; return ok }

	builder, to := offered(&session{board: "b", run: &Run{DutyID: "d1", Kind: "work", team: softwareTeam("engineer")}})
	if has(builder, "duty_complete") || has(builder, "duty_integrate") || has(builder, "board_roster_submit") {
		t.Errorf("the Engineer was offered what it may not call: %v", builder)
	}
	if strings.Join(to, ",") != "duty-officer,qa" {
		t.Errorf("the Engineer can hand to %v", to)
	}
	for _, want := range []string{"working it as Engineer", "cannot land or complete it yourself", "QA (`qa`)", "`qa` (QA): Verifies the work."} {
		if !strings.Contains(builder["duty_handoff"], want) {
			t.Errorf("duty_handoff for the Engineer does not say %q:\n%s", want, builder["duty_handoff"])
		}
	}
	for _, name := range []string{"duty_fail", "duty_checkpoint", "board_memory", "board_memory_write", "board_roster", "tools_list"} {
		if !has(builder, name) {
			t.Errorf("the Engineer is missing %s", name)
		}
	}

	reviewer, _ := offered(&session{board: "b", run: &Run{DutyID: "d1", Kind: "work", team: softwareTeam("qa")}})
	if !has(reviewer, "duty_complete") || !has(reviewer, "duty_integrate") || !strings.Contains(reviewer["duty_handoff"], "hand it back") {
		t.Errorf("QA's tools: %v", reviewer)
	}
	officer, _ := offered(&session{board: "b", run: &Run{DutyID: "d1", Kind: "work", team: softwareTeam("duty-officer")}})
	if !strings.Contains(officer["duty_handoff"], "You read this duty first") {
		t.Errorf("the Duty Officer's handoff: %s", officer["duty_handoff"])
	}

	alone, _ := offered(&session{board: "b", run: &Run{DutyID: "d1", Kind: "work"}})
	if has(alone, "duty_handoff") || has(alone, "board_roster_submit") || !has(alone, "duty_complete") || !has(alone, "board_memory_write") {
		t.Errorf("a duty with no team: %v", alone)
	}
	drafting, _ := offered(&session{board: "b", run: &Run{DutyID: "d1", Kind: "roster"}})
	if !has(drafting, "board_roster_submit") || has(drafting, "duty_handoff") {
		t.Errorf("a roster duty: %v", drafting)
	}
	review, _ := offered(&session{board: "b", run: &Run{DutyID: "d1", Kind: "note_review"}})
	if has(review, "board_memory_write") || has(review, "duty_handoff") || has(review, "board_roster_submit") || !has(review, "board_memory") {
		t.Errorf("a note review: %v", review)
	}
}

// Daemon tool filtering omits tools and schema fields that do not apply to the session's kind or role.
func TestDaemonToolFilteringTrimsContextOverhead(t *testing.T) {
	d := &Daemon{views: map[string]board.BoardView{}}
	raw := json.RawMessage(`{"jsonrpc":"2.0","id":1,"result":{"tools":[
		{"name":"board_profile_propose","inputSchema":{"type":"object","properties":{"duty_id":{"type":"string"},"agent_id":{"type":"string"}},"required":["duty_id"]}},
		{"name":"duty_poll"},{"name":"duty_changes"},{"name":"duty_cancel"},
		{"name":"duty_schedule_create"},{"name":"duty_schedule_update"},{"name":"duty_schedule_delete"},{"name":"duty_schedule_list"},{"name":"board_rules_submit"},
		{"name":"board_links"},{"name":"board_call","inputSchema":{"type":"object","properties":{"project_id":{"type":"string"},"operation":{"type":"string"},"source_duty_id":{"type":"string"}}}},
		{"name":"duty_enqueue","inputSchema":{"type":"object","properties":{"title":{"type":"string"},"agent_id":{"type":"string"},"source_note_ids":{"type":"array"},"role":{"type":"string"}},"required":["title"]}},
		{"name":"duty_handoff","description":"generic","inputSchema":{"type":"object","properties":{"to_role":{"type":"string"},"agent_id":{"type":"string"}}}}
	]}}`)

	parse := func(s *session) map[string]map[string]any {
		t.Helper()
		out, err := d.filterTools(raw, s)
		if err != nil {
			t.Fatal(err)
		}
		var env struct {
			Result struct {
				Tools []map[string]any `json:"tools"`
			} `json:"result"`
		}
		if err := json.Unmarshal(out, &env); err != nil {
			t.Fatal(err)
		}
		m := map[string]map[string]any{}
		for _, tool := range env.Result.Tools {
			m[tool["name"].(string)] = tool
		}
		return m
	}

	work := parse(&session{board: "b", run: &Run{DutyID: "d1", Kind: "work"}})
	for _, hidden := range []string{"board_profile_propose", "duty_poll", "duty_changes", "duty_cancel"} {
		if _, ok := work[hidden]; ok {
			t.Errorf("work session should not be advertised %s", hidden)
		}
	}
	enqProps := work["duty_enqueue"]["inputSchema"].(map[string]any)["properties"].(map[string]any)
	for _, stripped := range []string{"agent_id", "source_note_ids", "role"} {
		if _, ok := enqProps[stripped]; ok {
			t.Errorf("work duty_enqueue should strip %s", stripped)
		}
	}

	setup := parse(&session{board: "b", run: &Run{DutyID: "d1", Kind: "setup"}})
	if _, ok := setup["board_profile_propose"]; !ok {
		t.Error("setup session must keep board_profile_propose")
	}

	intake := parse(&session{board: "b", run: &Run{DutyID: "d1", Kind: "work", team: softwareTeam("duty-officer")}})
	for _, hidden := range []string{"duty_schedule_create", "duty_schedule_list", "board_rules_submit", "tools_list", "tools_register"} {
		if _, ok := intake[hidden]; ok {
			t.Errorf("intake session should not be advertised %s", hidden)
		}
	}

	qa := parse(&session{board: "b", run: &Run{DutyID: "d1", Kind: "work", team: softwareTeam("qa")}})
	for _, hidden := range []string{"duty_schedule_create", "duty_schedule_update", "duty_schedule_delete", "tools_register"} {
		if _, ok := qa[hidden]; ok {
			t.Errorf("reviewer session should not be advertised %s", hidden)
		}
	}
	if _, ok := qa["duty_schedule_list"]; !ok {
		t.Error("reviewer session should still read schedules with duty_schedule_list")
	}

	// Older servers (HasBoardLinks == nil) keep board_links/board_call visible.
	if _, ok := work["board_links"]; !ok {
		t.Error("work session with unknown board links should keep board_links")
	}
	if _, ok := work["board_call"]; !ok {
		t.Error("work session with unknown board links should keep board_call")
	}
	noLinks, hasLinks := false, true
	d.views["b"] = board.BoardView{ProjectID: "b", HasBoardLinks: &noLinks}
	unlinked := parse(&session{board: "b", run: &Run{DutyID: "d1", Kind: "work"}})
	for _, hidden := range []string{"board_links", "board_call"} {
		if _, ok := unlinked[hidden]; ok {
			t.Errorf("unlinked board should not advertise %s", hidden)
		}
	}
	d.views["b"] = board.BoardView{ProjectID: "b", HasBoardLinks: &hasLinks}
	linked := parse(&session{board: "b", run: &Run{DutyID: "d1", Kind: "work"}})
	for _, shown := range []string{"board_links", "board_call"} {
		if _, ok := linked[shown]; !ok {
			t.Errorf("linked board should advertise %s", shown)
		}
	}
}

// The instructions a session's MCP connection opens with say who it is and what to write down.
func TestSessionInstructionsNameTheRole(t *testing.T) {
	reply := json.RawMessage(`{"jsonrpc":"2.0","id":1,"result":{"instructions":"generic"}}`)
	said := func(s *session) string {
		t.Helper()
		out, err := sessionInstructions(reply, s)
		if err != nil {
			t.Fatal(err)
		}
		var env struct{ Result struct{ Instructions string } }
		if err := json.Unmarshal(out, &env); err != nil {
			t.Fatal(err)
		}
		return env.Result.Instructions
	}
	builder := said(&session{board: "b", run: &Run{DutyID: "d1", Kind: "work", team: softwareTeam("engineer")}})
	for _, want := range []string{"you are its Engineer", "You do not land, deploy or complete this duty", "QA (`qa`)", "board_memory_write"} {
		if !strings.Contains(builder, want) {
			t.Errorf("the Engineer's instructions do not say %q", want)
		}
	}
	if got := said(&session{board: "b", run: &Run{DutyID: "d1", Kind: "work", team: softwareTeam("qa")}}); !strings.Contains(got, "You are the check before this counts") {
		t.Error("QA is not told it is the check")
	}
	alone := said(&session{board: "b", run: &Run{DutyID: "d1", Kind: "work"}})
	if strings.Contains(alone, "worked by a team") || !strings.Contains(alone, "board_memory_write") {
		t.Errorf("a duty with no team: %s", alone)
	}
	if got := said(&session{board: "b", run: &Run{DutyID: "d1", Kind: "note_review"}}); strings.Contains(got, "board_memory_write") {
		t.Error("a note review is told to write the memory it may not write")
	}
}

// One role's conversation is never resumed by another; the same role's is — including when the duty
// comes back to it.
func TestAnotherRoleStartsItsOwnSession(t *testing.T) {
	rec := state.RunRecord{Session: "first"}
	if resume, fresh := prepareRole(&rec, "duty-officer", false); resume || fresh || rec.Role != "duty-officer" || rec.Session != "first" {
		t.Fatalf("a first session: %#v", rec)
	}
	rec.Session, rec.Attempts, rec.ExecutionAgent, rec.ExecutionModel = "officer-session", 2, "claude-code", "haiku"
	if resume, _ := prepareRole(&rec, "duty-officer", true); !resume || rec.Session != "officer-session" || rec.Attempts != 2 {
		t.Fatalf("the same role did not resume its own session: %#v", rec)
	}
	resume, fresh := prepareRole(&rec, "engineer", true)
	if resume || !fresh || rec.Session == "officer-session" || rec.Attempts != 0 || rec.Role != "engineer" || rec.ExecutionAgent != "" {
		t.Fatalf("the Engineer resumed the Duty Officer's session: %#v", rec)
	}
	rec.Session, rec.ExecutionAgent, rec.ExecutionModel, rec.ExecutionEffort, rec.Attempts = "engineer-session", "claude-code", "opus", "high", 1
	if resume, fresh := prepareRole(&rec, "qa", false); resume || !fresh || rec.Session == "engineer-session" {
		t.Fatalf("QA was given the Engineer's session: %#v", rec)
	}
	rec.Session, rec.ExecutionAgent, rec.ExecutionModel = "qa-session", "codex", "gpt-x"
	// Sent back: the Engineer picks up its own conversation, with what it ran on, and QA's is kept.
	if resume, fresh := prepareRole(&rec, "engineer", false); !resume || fresh || rec.Session != "engineer-session" || rec.ExecutionModel != "opus" || rec.ExecutionEffort != "high" || rec.Attempts != 0 {
		t.Fatalf("the Engineer did not pick its own session up again: %#v", rec)
	}
	if rec.Sessions["qa"].Session != "qa-session" || rec.Sessions["qa"].Agent != "codex" {
		t.Fatalf("QA's session was not kept: %#v", rec.Sessions)
	}
	// And a different model for the Engineer this time starts afresh after all.
	if resume, switched := prepareChoice(&rec, board.AgentOption{Agent: "claude-code", Model: "fable", Effort: "high"}, true); resume || !switched {
		t.Fatalf("resumed a conversation on another model: %#v", rec)
	}
	// A board with no team, before and after: nothing is disturbed.
	plain := state.RunRecord{Session: "s", Attempts: 1}
	if resume, fresh := prepareRole(&plain, "", true); !resume || fresh || plain.Session != "s" || plain.Attempts != 1 {
		t.Fatalf("a duty with no team lost its session: %#v", plain)
	}
}

// A conversation is continued only in the folder it was had in. A worktree moved out of the daemon's
// home, or a record from a dutyboard that did not say where its sessions ran, starts the next session in
// a conversation of its own, told it is resuming — and no role takes back one it had before the move.
func TestAConversationIsContinuedOnlyWhereItWasHad(t *testing.T) {
	here, there := filepath.Join("projects", "_worktrees", "b", "duty_1"), filepath.Join("home", "worktrees", "b", "duty_1")

	fresh := state.RunRecord{}
	if resume, _, continuing := prepareSessions(&fresh, "", here, true, false); resume || continuing || fresh.Worktree != here || fresh.Session == "" {
		t.Fatalf("a duty's first session: resume %v continuing %v %#v", resume, continuing, fresh)
	}

	same := state.RunRecord{Session: "s1", Worktree: here}
	if resume, _, continuing := prepareSessions(&same, "", here, false, true); !resume || continuing || same.Session != "s1" {
		t.Fatalf("a session in the same folder did not resume: %#v", same)
	}

	for _, recorded := range []string{there, ""} {
		rec := state.RunRecord{Session: "s1", Worktree: recorded, Role: "engineer", Sessions: map[string]state.RoleSession{"qa": {Session: "q1"}}}
		resume, newRole, continuing := prepareSessions(&rec, "engineer", here, false, true)
		if resume || newRole || !continuing || rec.Session == "s1" || rec.Sessions != nil || rec.Worktree != here {
			t.Fatalf("recorded in %q: resume %v newRole %v continuing %v %#v", recorded, resume, newRole, continuing, rec)
		}
		// The next session, in the folder it now has, continues the new conversation.
		next := rec.Session
		if resume, _, continuing := prepareSessions(&rec, "engineer", here, false, true); !resume || continuing || rec.Session != next {
			t.Fatalf("after the move: resume %v continuing %v %#v", resume, continuing, rec)
		}
	}

	// A role the duty comes back to does not take back the conversation it had in the old folder.
	back := state.RunRecord{Session: "q2", Worktree: there, Role: "qa", Sessions: map[string]state.RoleSession{"engineer": {Session: "e1"}}}
	resume, newRole, continuing := prepareSessions(&back, "engineer", here, false, false)
	if resume || newRole || !continuing || back.Session == "e1" || back.Session == "q2" || back.Sessions != nil {
		t.Fatalf("a returning role took back its conversation from the old folder: resume %v newRole %v %#v", resume, newRole, back)
	}
	// A role new to the duty starts its own, as it would have anyway, and keeps nothing from there.
	other := state.RunRecord{Session: "e1", Worktree: there, Role: "engineer"}
	if resume, newRole, continuing := prepareSessions(&other, "qa", here, false, false); resume || !newRole || continuing || other.Sessions != nil {
		t.Fatalf("a new role after the move: resume %v newRole %v continuing %v %#v", resume, newRole, continuing, other)
	}
}
