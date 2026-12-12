package prompt

import (
	"strings"
	"testing"

	"github.com/altlimit/dutyboard/cli/internal/board"
	"github.com/altlimit/dutyboard/cli/internal/hints"
	"github.com/altlimit/dutyboard/cli/internal/worktree"
)

func TestCodexGitApprovalInstructions(t *testing.T) {
	for _, tc := range []struct {
		agent, mode string
		want        bool
	}{
		{"codex", "acceptEdits", true},
		{"codex", "", true},
		{"codex", "bypassPermissions", false},
		{"claude-code", "acceptEdits", false},
		{"cursor", "acceptEdits", false},
	} {
		in := Input{Board: board.BoardView{Runner: &board.Runner{Agent: tc.agent, PermissionMode: tc.mode}}}
		out, err := System(in)
		if err != nil {
			t.Fatal(err)
		}
		if got := strings.Contains(out, "Codex approval requests are handled by its automatic reviewer"); got != tc.want {
			t.Errorf("%s/%s: automatic review instructions = %v, want %v", tc.agent, tc.mode, got, tc.want)
		}
		if tc.want && !strings.Contains(out, "respect the denial and do not work around it") {
			t.Error("instructions must distinguish a sandbox error from a review denial")
		}
	}
}

func TestEveryKindRenders(t *testing.T) {
	p := &board.Profile{Type: "game", Description: "A game", TestCommand: "tools/test.sh", Stack: []string{"Godot"}}
	p.Deploy.Method = "altengine"
	p.Deploy.AltengineInstances = []string{"cadence"}
	in := Input{
		Duty:  board.Duty{ID: "duty_01ABC", Title: "Add a pause menu", Brief: "Esc opens it.", Kind: "work"},
		Board: board.BoardView{Profile: p, Runner: &board.Runner{Instructions: "Screens fit a 320px phone."}},
		Rules: "- Keep it small.", RulesAt: 3, Branch: "duty/duty_01ABC", Worktree: "/w", Mode: "push",
		Tools: "- godot 4.7.1", Hints: hints.For("game"), Detected: "no workflow that deploys was found",
	}
	sys, err := System(in)
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"duty/duty_01ABC", "version 3", "Keep it small", "tools/test.sh", "altengine_deploy_static", "cadence", "godot 4.7.1", "320px"} {
		if !strings.Contains(sys, want) {
			t.Errorf("system prompt is missing %q:\n%s", want, sys)
		}
	}
	p.Deploy.AltengineInstances = nil
	p.Deploy.AltengineTargets = []board.AltengineTarget{{Kind: "static", Instance: "cadence"}, {Kind: "functions", Instance: "cadence-api"}}
	if sys, _ := System(in); !strings.Contains(sys, "static site `cadence` with `altengine_deploy_static`") || !strings.Contains(sys, "functions instance `cadence-api` with `altengine_deploy_function`") {
		t.Errorf("typed deploy targets are not named with their tools:\n%s", sys)
	}
	in.MCPServers = []MCPServer{{Name: "playwright", Note: "screenshots of UI changes", Tools: []string{"browser_take_screenshot"}}}
	if sys, _ := System(in); !strings.Contains(sys, "**playwright** — screenshots of UI changes (tools you may use: browser_take_screenshot)") {
		t.Errorf("the board's MCP servers are not named to the session:\n%s", sys)
	}
	in.MCPServers = nil
	in.PrepFailed = "Command: npm ci\nError: exit status 1"
	if sys, _ := System(in); !strings.Contains(sys, "not prepared yet") || !strings.Contains(sys, "npm ci") {
		t.Errorf("a failed prep is not handed to the session:\n%s", sys)
	}
	in.PrepFailed = ""
	for _, kind := range []string{"work", "setup", "rules"} {
		in.Duty.Kind = kind
		out, err := Duty(in)
		if err != nil {
			t.Fatalf("%s: %v", kind, err)
		}
		if !strings.Contains(out, "`duty_01ABC`") {
			t.Errorf("%s prompt does not name the duty the way the fake agent and a person read it:\n%s", kind, out)
		}
		if kind != "work" && !strings.Contains(out, "Frame time") {
			t.Errorf("%s prompt is missing the game hints", kind)
		}
	}

	in.Duty.Kind, in.Fresh = "setup", true
	out, err := Duty(in)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(out, "build its first version") || !strings.Contains(out, "tools_register") || !strings.Contains(out, "`duty_01ABC`") {
		t.Errorf("a setup on a new repository should build the project and then do setup's steps:\n%s", out)
	}
	in.Fresh = false
	if out, _ := Duty(in); strings.Contains(out, "first version") || !strings.Contains(out, "tools_register") || !strings.Contains(out, "\n7. This duty normally") {
		t.Errorf("a setup on an existing repository reads it, and keeps its steps in order:\n%s", out)
	}

	in.Duty.Kind, in.Fresh = "work", false
	in.Files = &Files{Dir: "/w/duty_01ABC", In: "/w/duty_01ABC/in", Out: "/w/duty_01ABC/out", Inputs: []string{"menu.pdf"}, Missing: 1}
	sys, _ = System(in)
	task, _ := Duty(in)
	if !strings.Contains(sys, "there is no repository") || strings.Contains(sys, "duty_integrate") || strings.Contains(sys, "Full test suite") {
		t.Errorf("a task's session works in its folder, and is told nothing about landing commits:\n%s", sys)
	}
	if !strings.Contains(task, "`in/`: menu.pdf") || !strings.Contains(task, "1 more were still being uploaded") || !strings.Contains(task, "put what it produces in `out/`") || strings.Contains(task, "duty_integrate") {
		t.Errorf("a task names its files and where what it makes goes:\n%s", task)
	}

	in.Files = &Files{Dir: "/w/duty_01ABC", In: "/w/duty_01ABC/in", Out: "/w/duty_01ABC/out", Service: true, Keep: "/p/shop/local"}
	in.MCPServers = []MCPServer{{Name: "shop"}}
	sys, _ = System(in)
	task, _ = Duty(in)
	if !strings.Contains(sys, "`/p/shop/local`") || !strings.Contains(sys, "Never attach a screenshot") || !strings.Contains(sys, "not around them") ||
		strings.Contains(sys, "what you make goes in `out/`") || strings.Contains(sys, "duty_integrate") {
		t.Errorf("a session on an account works through its servers, keeps its sources, and attaches only what a person uses:\n%s", sys)
	}
	if strings.Contains(task, "No files came with it") || strings.Contains(task, "put what it produces in `out/`") || !strings.Contains(task, "check it in the account") {
		t.Errorf("a duty on an account is done in the account, not in out/:\n%s", task)
	}
	in.Files, in.MCPServers = nil, nil

	in.Duty.Kind, in.Resuming = "work", true
	in.Duty.UnblockedContext = &struct {
		LastQuestion    string `json:"last_question"`
		HumanResolution string `json:"human_resolution"`
	}{"Esc or P?", "Esc."}
	out, _ = Duty(in)
	if !strings.Contains(out, "resuming") || !strings.Contains(out, "Answer: Esc.") || !strings.Contains(out, "in the same worktree") {
		t.Errorf("a resumed duty should carry the answer:\n%s", out)
	}
	in.Moved = true
	if out, _ := Duty(in); strings.Contains(out, "same worktree") || !strings.Contains(out, "has moved to a new place") || !strings.Contains(out, "this is a new conversation") || !strings.Contains(out, "Answer: Esc.") {
		t.Errorf("a session resuming in a worktree that moved is told it is in the same one, or not that its conversation is new:\n%s", out)
	}
	in.Moved = false

	in.Duty.Notes = []board.Note{{From: "Sam", Message: "Make P pause too."}}
	if out, _ := Duty(in); !strings.Contains(out, "- Sam: Make P pause too.") {
		t.Errorf("people's notes on the duty are not handed to the session:\n%s", out)
	}

	told, err := System(in)
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"Never poll", "`duty_schedule_create`", "fetches what it needs for itself", "do not keep trying it"} {
		if !strings.Contains(told, want) {
			t.Errorf("sessions are not told %q:\n%s", want, told)
		}
	}

	in.Duty.Check, in.Check = "scripts/inbox.sh", "2 new emails from billing@"
	if out, _ := Duty(in); !strings.Contains(out, "`scripts/inbox.sh`") || !strings.Contains(out, "2 new emails from billing@") {
		t.Errorf("what the schedule's check found is not handed to the session:\n%s", out)
	}
}

func TestDutyPromptSaysItCarriesOnAPullRequest(t *testing.T) {
	in := Input{Duty: board.Duty{ID: "duty_01ABC", Title: "Triage", Brief: "Fix what is new.", Kind: "work", PRBranch: "duty/sch_01S"}, Worktree: "/w", Mode: "pr"}
	if out, err := Duty(in); err != nil || strings.Contains(out, "still open") {
		t.Fatalf("a run that started from the base has nothing to carry on: %v\n%s", err, out)
	}
	in.Carried = &worktree.Carried{Start: "abc123", Base: "origin/main"}
	out, err := Duty(in)
	if err != nil || !strings.Contains(out, "this recurring duty's runs share") || !strings.Contains(out, "up to `abc123`") || strings.Contains(out, "git merge") {
		t.Fatalf("it should say what is already there: %v\n%s", err, out)
	}
	in.Duty.PRBranch, in.Carried.Conflicts = "", true
	if out, _ = Duty(in); !strings.Contains(out, "this duty opened before") || !strings.Contains(out, "git merge origin/main") {
		t.Fatalf("a duty sent back is told of its own, and of the conflict:\n%s", out)
	}
}

func TestReportDutyPrompt(t *testing.T) {
	const summary = "call `duty_complete` with the report as `outcome_summary`"
	const integrate = "call `duty_integrate` with a clean worktree"
	const attach = "Attach anything longer with `duty_attach`."
	const output = "Put anything longer in `out/`"
	const handoff = "`duty_handoff` to the reviewer with the report summary"
	for _, tc := range []struct {
		name string
		in   Input
		want []string
		omit []string
	}{
		{name: "repository", want: []string{attach, integrate, summary}, omit: []string{output, handoff}},
		{name: "files", in: Input{Files: &Files{}}, want: []string{output, summary}, omit: []string{attach, integrate, handoff}},
		{name: "service", in: Input{Files: &Files{Service: true}}, want: []string{output, summary}, omit: []string{attach, integrate, handoff}},
		{name: "engineer", in: Input{Duty: board.Duty{Team: teamAs("engineer")}}, want: []string{attach, handoff}, omit: []string{output, integrate, summary}},
		{name: "routing", in: Input{Slim: true, Duty: board.Duty{Team: teamAs("duty-officer")}}, want: []string{attach, integrate, summary}, omit: []string{output, handoff}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			in := tc.in
			in.Duty.Kind = "work"
			const report = "**This duty is a report.**"
			const systemReport = "Follow the report's finishing instructions in the duty brief."
			ordinary, err := Duty(in)
			if err != nil {
				t.Fatal(err)
			}
			sys, err := System(in)
			if err != nil {
				t.Fatal(err)
			}
			if strings.Contains(ordinary, report) || strings.Contains(sys, systemReport) {
				t.Fatal("ordinary work received report instructions")
			}

			in.Duty.Report = true
			out, err := Duty(in)
			if err != nil {
				t.Fatal(err)
			}
			sys, err = System(in)
			if err != nil {
				t.Fatal(err)
			}
			if !strings.Contains(sys, systemReport) || strings.Contains(sys, "- When your work is done:") || strings.Contains(sys, "- When the work is done") {
				t.Error("the system prompt should defer report completion to the duty brief")
			}
			for _, want := range append(tc.want,
				report,
				"outcome summary is what people read in Unread reports",
				"Lead with the answer, then give the evidence, within 4000 characters",
				"Change nothing in the project",
				"File any findings as the brief allows",
			) {
				if !strings.Contains(out, want) {
					t.Errorf("report prompt lacks %q:\n%s", want, out)
				}
			}
			for _, omit := range append(tc.omit, "When it is done:", "commit,") {
				if strings.Contains(out, omit) {
					t.Errorf("report prompt includes %q:\n%s", omit, out)
				}
			}
		})
	}
}

func TestNoteReviewAndApprovedWorkCarrySource(t *testing.T) {
	in := Input{Duty: board.Duty{ID: "review", Kind: "note_review", Title: "Review note", SourceNoteID: "note_1"}, Rules: "Keep private material private."}
	sys, err := System(in)
	if err != nil {
		t.Fatal(err)
	}
	task, err := Duty(in)
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"duty_suggest", "person approves", "Do not integrate", in.Rules} {
		if !strings.Contains(sys, want) {
			t.Errorf("review instructions missing %q", want)
		}
	}
	if !strings.Contains(task, "note_1") || !strings.Contains(task, "suggestions_cursor") {
		t.Fatal("review is missing source or history pagination")
	}
	in.Duty.SourceNoteIDs = []string{"note_1", "note_2"}
	task, err = Duty(in)
	if err != nil || !strings.Contains(task, "note_2") || !strings.Contains(task, "source_note_ids") {
		t.Fatal("combined review lost source notes or suggestion provenance instructions")
	}
	in.Duty.Kind = "work"
	task, err = Duty(in)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(task, "note_1") || !strings.Contains(task, "note_2") || !strings.Contains(task, "approved by a person") {
		t.Fatal("approved work lost its source")
	}
}

func teamAs(id string) *board.Team {
	roles := []board.Role{
		{ID: "duty-officer", Name: "Duty Officer", Summary: "Reads every new duty first.", Intake: true, Charter: "Route it."},
		{ID: "architect", Name: "Architect", Summary: "Designs before code.", Plans: true, Charter: "Plan it."},
		{ID: "engineer", Name: "Engineer", Summary: "Builds changes.", Reviewed: true, Charter: "Validate every external input."},
		{ID: "qa", Name: "QA", Summary: "Verifies the work.", Reviews: true, Charter: "Read the whole diff."},
	}
	t := &board.Team{}
	t.Settings.MaxBounces = 3
	for _, r := range roles {
		if r.ID == id {
			t.Role = r
		} else {
			r.Charter = "" // only a session's own role carries its charter
			t.Others = append(t.Others, r)
		}
	}
	return t
}

// A session on a board with a team is told who it is, the standard it works to, who else is there,
// and — the part that keeps unverified work off the main branch — whether it lands its own work.
func TestRolePrompts(t *testing.T) {
	base := Input{
		Duty:  board.Duty{ID: "duty_1", Title: "Add export", Brief: "CSV of orders.", Kind: "work"},
		Board: board.BoardView{Profile: &board.Profile{Type: "webapp"}},
		Rules: "- Keep it small.", RulesAt: 1, Branch: "duty/duty_1", Worktree: "/w", Mode: "push",
	}
	render := func(in Input) (string, string) {
		t.Helper()
		sys, err := System(in)
		if err != nil {
			t.Fatal(err)
		}
		task, err := Duty(in)
		if err != nil {
			t.Fatal(err)
		}
		return sys, task
	}
	mustSay := func(what, text string, wants ...string) {
		t.Helper()
		for _, want := range wants {
			if !strings.Contains(text, want) {
				t.Errorf("%s does not say %q:\n%s", what, want, text)
			}
		}
	}
	mustNotSay := func(what, text string, unwanted ...string) {
		t.Helper()
		for _, u := range unwanted {
			if strings.Contains(text, u) {
				t.Errorf("%s says %q", what, u)
			}
		}
	}

	// No team: nothing about roles, and the duty is finished by whoever holds it, as before.
	sys, task := render(base)
	mustNotSay("a duty with no team", sys+task, "# Your role", "duty_handoff", "The team's memory")
	mustSay("a duty with no team", sys+task, "`duty_integrate`", "`duty_complete`")

	builder := base
	builder.Duty.Team = teamAs("engineer")
	builder.Duty.Team.Handoff = &board.Handoff{From: "duty-officer", FromName: "Duty Officer", Note: "Goal: a download button on /orders."}
	sys, task = render(builder)
	mustSay("the Engineer's system prompt", sys,
		"# Your role: Engineer", "Validate every external input.", "**QA** (`qa`) — Verifies the work. It verifies work, lands it and completes the duty.",
		"**You do not land or complete this duty.**", "hand it to **QA** (`qa`)", "the reviewer's, once they have seen it work in this same worktree",
		"The project's rules", "win where the two disagree")
	mustNotSay("the Engineer's system prompt", sys, "Read the whole diff.", "call `duty_integrate` (it lands your commits")
	mustSay("the Engineer's duty", task, "**Duty Officer handed this to you.**", "a download button on /orders", "do not start over", "then `duty_handoff` to the reviewer")
	mustNotSay("the Engineer's duty", task, "then `duty_complete`")

	sentBack := builder
	sentBack.Duty.Team = teamAs("engineer")
	sentBack.Duty.Team.Handoff = &board.Handoff{From: "qa", FromName: "QA", Note: "1. orders.js:40 has no ownership check.", SentBack: true}
	_, task = render(sentBack)
	mustSay("work that was sent back", task, "**QA reviewed this and sent it back.**", "every one", "no ownership check")

	reviewer := base
	reviewer.Duty.Team = teamAs("qa")
	reviewer.Duty.Team.Bounces = 2
	sys, task = render(reviewer)
	mustSay("QA's prompt", sys+task, "# Your role: QA", "Read the whole diff.", "**You are the check before this counts.**", "land it with `duty_integrate` and complete the duty",
		"already been sent back 2 time(s); at 3 a person is asked", "commit, `duty_integrate`, then `duty_complete`")
	mustNotSay("QA's prompt", sys, "You do not land or complete this duty")

	officer := base
	officer.Duty.Team = teamAs("duty-officer")
	sys, task = render(officer)
	mustSay("the Duty Officer's prompt", sys+task, "**You read this duty first.**", "Hand it to the role that should work it with `duty_handoff`", "only if it is trivial and safe")

	planner := base
	planner.Duty.Team = teamAs("architect")
	planner.Duty.Team.Settings.PlanApproval = true
	sys, _ = render(planner)
	mustSay("the Architect's prompt", sys, "This board's owner approves plans before they are built", "`duty_enqueue` each piece with `role` set")
	planner.Duty.Team.Settings.PlanApproval = false
	if sys, _ = render(planner); strings.Contains(sys, "approves plans") {
		t.Error("a board that does not ask to approve plans says it does")
	}

	// Boards with no repository hand files or account changes on the same way.
	files := builder
	files.Files = &Files{Dir: "/t", In: "/t/in", Out: "/t/out"}
	sys, task = render(files)
	mustSay("a task's builder", sys+task, "put each file it produces in `out/`", "then `duty_handoff` to the reviewer", "this folder go with it")
	mustNotSay("a task's builder", sys+task, "`duty_integrate`", "(`git log`")
	account := builder
	account.Files = &Files{Dir: "/t", Service: true, Keep: "/k"}
	sys, task = render(account)
	mustSay("an account's operator", sys+task, "check it in the account itself", "then `duty_handoff` to the reviewer")
}

// The memory is in every working session's prompt, with the version to write back and its bounds.
func TestMemoryPrompt(t *testing.T) {
	in := Input{
		Duty:   board.Duty{ID: "duty_1", Title: "T", Brief: "B", Kind: "work"},
		Board:  board.BoardView{Profile: &board.Profile{Type: "webapp"}},
		Branch: "duty/duty_1", Worktree: "/w", Mode: "push",
		Memory: &board.Memory{Body: "## Decisions\n- Orders export streams.", Version: 4, Chars: 38, MaxChars: 6000},
	}
	sys, err := System(in)
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"# The team's memory", "Orders export streams.", "`based_on: 4`", "holds 6000 characters (38 used)", "must be written there before you finish", "Never a secret"} {
		if !strings.Contains(sys, want) {
			t.Errorf("the memory section does not say %q:\n%s", want, sys)
		}
	}
	in.Memory = &board.Memory{MaxChars: 6000}
	if sys, _ = System(in); !strings.Contains(sys, "nothing yet") || !strings.Contains(sys, "`based_on: 0`") {
		t.Errorf("an empty memory:\n%s", sys)
	}
	in.Memory = nil
	if sys, _ = System(in); strings.Contains(sys, "The team's memory") {
		t.Error("a board too old to keep a memory is told to write one")
	}
}

// A roster duty is told how to draft a team that the board will accept.
func TestRosterDutyPrompt(t *testing.T) {
	in := Input{
		Duty:   board.Duty{ID: "duty_r", Title: "Draft this board's team", Brief: "Read what this board is for.", Kind: "roster"},
		Board:  board.BoardView{Profile: &board.Profile{Type: "webapp"}},
		Branch: "duty/duty_r", Worktree: "/w", Mode: "push",
	}
	task, err := Duty(in)
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"**draft this board's team.**", "**Exactly one** role with `intake: true`", "`reviewed: true`", "`reviews: true`", "`board_roster_submit`", "`duty_integrate` will report nothing to integrate", "Read what this board is for.", "1,200–2,500 chars", "scaling depth to `risk`", "note_add"} {
		if !strings.Contains(task, want) {
			t.Errorf("the roster duty does not say %q:\n%s", want, task)
		}
	}
}

// What changes from one duty to the next comes last in the system prompt, so the part before it is the
// same for every duty a role works on a board and can be reused between sessions rather than paid
// for again.
func TestSystemPromptPutsWhatChangesLast(t *testing.T) {
	in := func(id, worktree string, memory string) Input {
		team := teamAs("engineer")
		return Input{
			Duty:  board.Duty{ID: id, Title: "T " + id, Brief: "B", Kind: "work", Team: team},
			Board: board.BoardView{Profile: &board.Profile{Type: "webapp", TestCommand: "npm test"}},
			Rules: "- Keep it small.", RulesAt: 3, Branch: "duty/" + id, Worktree: worktree, Mode: "push",
			Tools: "- node 22", Memory: &board.Memory{Body: memory, Version: 2, MaxChars: 6000},
			Repos: []Repo{{Name: "api", URL: "git@example.com:api.git", Path: worktree + "-api"}},
		}
	}
	one, err := System(in("duty_1", "/w/duty_1", "- one thing"))
	if err != nil {
		t.Fatal(err)
	}
	two, _ := System(in("duty_2", "/w/duty_2", "- one thing\n- and another"))
	shared := 0
	for shared < len(one) && shared < len(two) && one[shared] == two[shared] {
		shared++
	}
	for _, stable := range []string{"# The project's rules", "Keep it small.", "# Tools on this machine", "# Your role: Engineer", "## Passing the duty on", "# Linked boards"} {
		if i := strings.Index(one, stable); i < 0 || i >= shared {
			t.Errorf("%q is not in the part two duties share (it ends at %d of %d)", stable, shared, len(one))
		}
	}
	for _, changing := range []string{"/w/duty_1", "duty/duty_1", "- one thing"} {
		if i := strings.Index(one, changing); i+len(changing) <= shared {
			t.Errorf("%q is in the shared part, at %d", changing, i)
		}
	}
	if !strings.HasSuffix(strings.TrimSpace(one), "- Branch: `duty/duty_1`") {
		t.Errorf("the prompt does not end with where the session works:\n%s", one[len(one)-300:])
	}
}

// The role that routes duties is given what routing needs, and pointed at the rest.
func TestRoutingPromptIsSlim(t *testing.T) {
	in := Input{
		Duty:  board.Duty{ID: "duty_1", Title: "T", Brief: "B", Kind: "work", Team: teamAs("duty-officer")},
		Board: board.BoardView{Profile: &board.Profile{Type: "webapp"}},
		Rules: "- A long rule nobody routing needs.", RulesAt: 5, Branch: "duty/duty_1", Worktree: "/w", Mode: "push",
		Tools: "- node 22", Memory: &board.Memory{Body: "- routing hint", Version: 1, MaxChars: 6000},
	}
	full, _ := System(in)
	in.Slim = true
	slim, _ := System(in)
	for _, gone := range []string{"A long rule nobody routing needs.", "# Linked boards", "# Notes and runner handoffs", "# Tools on this machine"} {
		if !strings.Contains(full, gone) {
			t.Errorf("the full prompt lacks %q", gone)
		}
		if strings.Contains(slim, gone) {
			t.Errorf("the routing prompt still has %q", gone)
		}
	}
	for _, kept := range []string{"Rules (version 5) are in force", "`board_rules`", "**You read this duty first.**", "`risk` on `duty_handoff`", "- routing hint", "# Your role: Duty Officer"} {
		if !strings.Contains(slim, kept) {
			t.Errorf("the routing prompt lacks %q", kept)
		}
	}
	// Here the rules are one line; on a real board they, and the tools, are most of what is saved.
	if len(full)-len(slim) < 1500 {
		t.Errorf("the routing prompt is %d characters, the full one %d", len(slim), len(full))
	}
}

// A reviewer is told how careful to be, and when the machine has already seen the tests pass.
func TestReviewerIsToldRiskAndChecks(t *testing.T) {
	in := Input{
		Duty:   board.Duty{ID: "duty_1", Title: "T", Brief: "B", Kind: "work", Team: teamAs("qa")},
		Board:  board.BoardView{Profile: &board.Profile{Type: "webapp"}},
		Branch: "duty/duty_1", Worktree: "/w", Mode: "push",
	}
	in.Duty.Team.Handoff = &board.Handoff{From: "engineer", FromName: "Engineer", Note: "Built.", Checks: &board.Checks{Command: "npm test", Commit: "abc123"}}
	in.Duty.Team.Risk = "high"
	task, _ := Duty(in)
	for _, want := range []string{"**This duty is high risk.**", "line by line", "(`npm test`) on commit `abc123`", "Do not run the whole suite again"} {
		if !strings.Contains(task, want) {
			t.Errorf("the high-risk review does not say %q:\n%s", want, task)
		}
	}
	in.Duty.Team.Risk, in.Duty.Team.Handoff.Checks = "low", nil
	task, _ = Duty(in)
	if !strings.Contains(task, "This duty is low risk") || strings.Contains(task, "Do not run the whole suite") {
		t.Errorf("the low-risk review:\n%s", task)
	}
	// The builder is told nothing about how its work will be reviewed.
	in.Duty.Team = teamAs("engineer")
	in.Duty.Team.Risk = "high"
	if task, _ = Duty(in); strings.Contains(task, "high risk") {
		t.Error("the builder was given the reviewer's instructions")
	}
}

// A retro duty is told where to put what it finds, and that nothing changes until a person accepts.
func TestRetroDutyPrompt(t *testing.T) {
	in := Input{
		Duty:   board.Duty{ID: "duty_x", Title: "Look at what keeps being sent back", Brief: "- “Export” (`d1`): QA sent it back to Engineer — 1. No ownership check.", Kind: "retro"},
		Board:  board.BoardView{Profile: &board.Profile{Type: "webapp"}},
		Branch: "duty/duty_x", Worktree: "/w", Mode: "push",
	}
	task, err := Duty(in)
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"`board_roster_submit`", "`board_rules_submit`", "`board_memory_write`", "`charters: true`", "never weaken a standard", "No ownership check", "nothing repeats"} {
		if !strings.Contains(task, want) {
			t.Errorf("the retro duty does not say %q:\n%s", want, task)
		}
	}
}

// A board that declares secrets tells its sessions what each is, whether this machine has it, the
// command that gives one, and how never to handle one.
func TestSecretsSection(t *testing.T) {
	in := Input{
		Duty:   board.Duty{ID: "duty_1", Title: "Publish", Brief: "B", Kind: "work"},
		Board:  board.BoardView{Profile: &board.Profile{Type: "library"}},
		Branch: "duty/duty_1", Worktree: "/w", Mode: "push",
	}
	without, err := System(in)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(without, "with-secrets") || strings.Contains(without, "# Secrets") {
		t.Fatalf("a board with no secrets is told about them:\n%s", without)
	}

	in.Secrets = []Secret{
		{Name: "NPM_TOKEN", As: "env", Note: "publishes the package", Set: true},
		{Name: "SIGNING_KEY", As: "file", Set: false},
	}
	in.WithSecrets = `"/opt/dutyboard/bin/dutyboard" with-secrets`
	system, err := System(in)
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{
		"# Secrets on this board",
		"- `NPM_TOKEN` — publishes the package\n",
		"- `SIGNING_KEY` (a file: the variable holds its path) — **not set on this machine**\n",
		"\"/opt/dutyboard/bin/dutyboard\" with-secrets NAME [NAME…] -- command [args…]",
		`"/opt/dutyboard/bin/dutyboard" with-secrets API_KEY -- sh -c 'curl -H "Authorization: Bearer $API_KEY" https://…'`,
		"Use a secret only through `with-secrets`",
		"Never print, echo, copy or write one to a file, commit one, or post one on the board, and never read one any other way.",
		"ask on the board for the owner to set it under board settings → Secrets",
		"Never ask for the value itself.",
	} {
		if !strings.Contains(system, want) {
			t.Errorf("the secrets section does not say %q:\n%s", want, system)
		}
	}
	if strings.Contains(system, "NPM_TOKEN` — publishes the package — **not set") {
		t.Error("a secret this machine has is called not set")
	}
}

// A sandboxed session is told where it can write, and that "Permission denied" elsewhere is the
// sandbox; one that is not sandboxed hears nothing of it.
func TestASandboxedSessionIsToldWhereItCanWrite(t *testing.T) {
	work := Input{
		Duty:  board.Duty{ID: "duty_1", Title: "T", Brief: "B", Kind: "work"},
		Board: board.BoardView{Profile: &board.Profile{Type: "webapp"}}, Branch: "duty/duty_1", Worktree: "/w", Mode: "push",
	}
	files := work
	files.Files = &Files{Dir: "/f", In: "/f/in", Out: "/f/out"}
	for _, c := range []struct {
		name string
		in   Input
		git  bool
	}{{"a worktree", work, true}, {"a folder", files, false}} {
		plain, _ := System(c.in)
		c.in.Sandboxed = true
		sandboxed, err := System(c.in)
		if err != nil {
			t.Fatal(err)
		}
		if strings.Contains(plain, "sandbox") {
			t.Errorf("%s: a session without the sandbox is told of one", c.name)
		}
		if !strings.Contains(sandboxed, "This machine sandboxes what you write.") || !strings.Contains(sandboxed, `answers "Permission denied": that is the sandbox`) {
			t.Errorf("%s: not told of the sandbox:\n%s", c.name, sandboxed[strings.Index(sandboxed, "# Where you are working"):])
		}
		if strings.Contains(sandboxed, "its repository's git folder") != c.git {
			t.Errorf("%s: told of a git folder: %t", c.name, !c.git)
		}
	}
}

// A Codex session told how its own sandbox treats git is not told so on a machine whose sandbox takes
// its place.
func TestCodexIsToldOfItsOwnSandboxOnlyWhenItRunsIt(t *testing.T) {
	in := Input{
		Duty:  board.Duty{ID: "duty_1", Title: "T", Brief: "B", Kind: "work"},
		Board: board.BoardView{Profile: &board.Profile{Type: "webapp"}, Runner: &board.Runner{Agent: "codex"}}, Branch: "duty/duty_1", Worktree: "/w", Mode: "push",
	}
	own, _ := System(in)
	in.Sandboxed = true
	machines, _ := System(in)
	if !strings.Contains(own, "Codex approval requests") || strings.Contains(machines, "Codex approval requests") {
		t.Errorf("told of Codex's sandbox: %t on its own, %t inside the machine's", strings.Contains(own, "Codex approval requests"), strings.Contains(machines, "Codex approval requests"))
	}
}

func TestCommandDeployPrompt(t *testing.T) {
	for _, tc := range []struct {
		name, command, want string
		secrets             []string
	}{
		{"no secrets", "npm run deploy", "npm run deploy", nil},
		{"two secrets", "npm run deploy", "'dutyboard' with-secrets CERT API_KEY -- sh -c 'npm run deploy'", []string{"CERT", "API_KEY"}},
		{"quote", "echo 'shipping' && npm run deploy", "'dutyboard' with-secrets API_KEY -- sh -c 'echo '\\''shipping'\\'' && npm run deploy'", []string{"API_KEY"}},
		{"stale and repeated names", "npm run deploy", "'dutyboard' with-secrets CERT API_KEY -- sh -c 'npm run deploy'", []string{"REMOVED", "CERT", "CERT", "API_KEY", "PATH", "BAD;NAME", "SOCKET"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			in := Input{Duty: board.Duty{Kind: "work"}, Mode: "push", Board: board.BoardView{Profile: &board.Profile{
				Deploy:  board.Deploy{Method: "command", Command: tc.command, Secrets: tc.secrets},
				Secrets: []board.BoardSecret{{Name: "API_KEY"}, {Name: "CERT", As: "file"}, {Name: "PATH"}, {Name: "BAD;NAME"}, {Name: "SOCKET", As: "socket"}},
			}}, WithSecrets: "'dutyboard' with-secrets"}
			// Fix the host for this table; Windows shell selection is exercised below.
			line, err := deployCommand(in, "linux", "")
			if err != nil || line != tc.want {
				t.Fatalf("line = %q, %v; want %q", line, err, tc.want)
			}
			sys, err := System(in)
			if err != nil {
				t.Fatal(err)
			}
			if !strings.Contains(sys, "deploy from the worktree with:") {
				t.Fatal("missing deploy instruction")
			}
			actual, err := in.DeployCommand()
			if err != nil || !strings.Contains(sys, "\n"+actual+"\n") {
				t.Fatalf("rendered command missing: %q, %v", actual, err)
			}
		})
	}
}

func TestWindowsDeployQuoting(t *testing.T) {
	for _, tc := range []struct{ name, bash, command, prefix, want string }{
		{"Git Bash", `C:\Program Files\Git\bin\bash.exe`, `echo 'ship' "$API_KEY"`, `'C:/O'\''Brien/dutyboard.exe' with-secrets`, `'C:/Program Files/Git/bin/bash.exe' -c 'echo '\''ship'\'' "$API_KEY"'`},
		{"PowerShell", "", `echo 'ship' "$API_KEY"`, `& 'C:/O''Brien/dutyboard.exe' with-secrets`, `powershell -NoProfile -NonInteractive -EncodedCommand 'ZQBjAGgAbwAgACcAcwBoAGkAcAAnACAAIgAkAEEAUABJAF8ASwBFAFkAIgA='`},
		{"PowerShell Unicode", "", `Write-Output "été 🧪"; Write-Output $env:API_KEY`, `& 'C:/O''Brien/dutyboard.exe' with-secrets`, `powershell -NoProfile -NonInteractive -EncodedCommand 'VwByAGkAdABlAC0ATwB1AHQAcAB1AHQAIAAiAOkAdADpACAAPtjq3SIAOwAgAFcAcgBpAHQAZQAtAE8AdQB0AHAAdQB0ACAAJABlAG4AdgA6AEEAUABJAF8ASwBFAFkA'`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			prefix := withSecretsCommand(`C:\O'Brien\dutyboard.exe`, "windows", tc.bash)
			if prefix != tc.prefix {
				t.Fatalf("prefix = %q, want %q", prefix, tc.prefix)
			}
			in := Input{Board: board.BoardView{Profile: &board.Profile{Deploy: board.Deploy{Method: "command", Command: tc.command, Secrets: []string{"API_KEY"}}, Secrets: []board.BoardSecret{{Name: "API_KEY"}}}}, WithSecrets: prefix}
			got, err := deployCommand(in, "windows", tc.bash)
			if err != nil || got != prefix+" API_KEY -- "+tc.want {
				t.Fatalf("line = %q, %v", got, err)
			}
		})
	}
}

func TestDeployChecksOnlyWhenRequested(t *testing.T) {
	for _, method := range []string{"command", "altengine", "ci", "ci-dispatch", "none"} {
		for _, enabled := range []bool{false, true} {
			for _, note := range []string{"", "Open https://example.test/health and check the version."} {
				in := Input{Duty: board.Duty{Kind: "work"}, Mode: "push", Board: board.BoardView{Profile: &board.Profile{
					Deploy: board.Deploy{Method: method, Command: "npm run deploy", AltengineInstances: []string{"demo"}, CheckAfter: enabled, CheckNote: note},
				}}}
				out, err := System(in)
				if err != nil {
					t.Fatal(err)
				}
				want := enabled && (method == "command" || method == "altengine")
				if strings.Contains(out, "After that deploy succeeds, check that this duty's changes work where they were deployed, and only then call `duty_complete`.") != want {
					t.Fatalf("%s check_after=%v: wrong check instruction", method, enabled)
				}
				if strings.Contains(out, "What to check:") != (want && note != "") {
					t.Fatalf("%s check_after=%v: wrong check note", method, enabled)
				}
				if want && note != "" && !strings.Contains(out, note) {
					t.Fatal("lost check note")
				}
				if (method == "ci" || method == "ci-dispatch") && !strings.Contains(out, "the daemon watches CI after your work lands; do not trigger or wait for it yourself.") {
					t.Fatal("changed CI instruction")
				}
			}
		}
	}
}

func TestDeploySecretsNeedWrapper(t *testing.T) {
	in := Input{Duty: board.Duty{Kind: "work"}, Mode: "push", Board: board.BoardView{Profile: &board.Profile{Deploy: board.Deploy{Method: "command", Command: "npm run deploy", Secrets: []string{"API_KEY"}}, Secrets: []board.BoardSecret{{Name: "API_KEY"}}}}}
	if _, err := System(in); err == nil {
		t.Fatal("rendered deploy secrets without with-secrets")
	}
	if got, err := (Input{}).DeployCommand(); err != nil || got != "" {
		t.Fatalf("missing profile: %q, %v", got, err)
	}
}

func TestDeployPromptRequiresLanding(t *testing.T) {
	reviewed := &board.Team{Role: board.Role{Reviewed: true}, Others: []board.Role{{ID: "qa", Name: "QA", Reviews: true}}}
	reviewer := &board.Team{Role: board.Role{ID: "qa", Name: "QA", Reviews: true}}
	for _, tc := range []struct {
		name, kind, mode string
		team             *board.Team
		wantDeploy       bool
	}{
		{name: "push", kind: "work", mode: "push", wantDeploy: true},
		{name: "default work kind", mode: "push", wantDeploy: true},
		{name: "squash as QA", kind: "work", mode: "squash", team: reviewer, wantDeploy: true},
		{name: "reviewed engineer", kind: "work", mode: "push", team: reviewed},
		{name: "pull request", kind: "work", mode: "pr"},
		{name: "local branch", kind: "work", mode: "branch"},
		{name: "rules", kind: "rules", mode: "push"},
		{name: "setup", kind: "setup", mode: "push"},
	} {
		for _, method := range []string{"command", "altengine"} {
			t.Run(tc.name+"/"+method, func(t *testing.T) {
				deploy := board.Deploy{Method: method, CheckAfter: true, CheckNote: "Check the live build ID."}
				var action string
				gate := []string{
					"Deploy only if `duty_integrate` succeeds (`ok: true`) and lands deployable changes for this duty",
					"(`mode` is `push` or `squash`, it returns a `commit`, and `no_op` is absent or false)",
				}
				if method == "command" {
					deploy.Command = "npm run deploy"
					deploy.Secrets = []string{"DEPLOY_TOKEN"}
					action = "with-secrets DEPLOY_TOKEN --"
					// The daemon names the landed repositories: a command runs only for what changed.
					gate = []string{"Deploy only if `duty_integrate` lists this worktree under `deploy` (it lists only repositories that landed new commits)"}
				} else {
					deploy.AltengineTargets = []board.AltengineTarget{{Kind: "static", Instance: "demo"}}
					action = "`altengine_deploy_static`"
				}
				in := Input{
					Duty: board.Duty{Kind: tc.kind, Team: tc.team}, Mode: tc.mode,
					Board: board.BoardView{Profile: &board.Profile{
						Deploy: deploy, Secrets: []board.BoardSecret{{Name: "DEPLOY_TOKEN"}},
					}},
					WithSecrets: "dutyboard with-secrets",
				}
				out, err := System(in)
				if err != nil {
					t.Fatal(err)
				}
				if !strings.Contains(out, "- Deploys by: "+method) {
					t.Fatal("missing deploy method description")
				}
				for _, instruction := range append(gate,
					action,
					"After that deploy succeeds, check that this duty's changes work where they were deployed, and only then call `duty_complete`.",
					deploy.CheckNote,
				) {
					if strings.Contains(out, instruction) != tc.wantDeploy {
						t.Errorf("instruction %q present = %v, want %v", instruction, !tc.wantDeploy, tc.wantDeploy)
					}
				}
			})
		}
	}
}

func TestBlankDeployCommand(t *testing.T) {
	for _, tc := range []struct {
		name, command string
		secrets       []string
	}{
		{name: "no secrets"},
		{name: "with secrets", secrets: []string{"DEPLOY_TOKEN"}},
		{name: "only whitespace", command: " \t\n", secrets: []string{"DEPLOY_TOKEN"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			in := Input{
				Duty: board.Duty{Kind: "work"}, Mode: "push",
				Board: board.BoardView{Profile: &board.Profile{
					Deploy:  board.Deploy{Method: "command", Command: tc.command, Secrets: tc.secrets, CheckAfter: true, CheckNote: "Check the live build ID."},
					Secrets: []board.BoardSecret{{Name: "DEPLOY_TOKEN"}},
				}},
				WithSecrets: "dutyboard with-secrets",
			}
			if line, err := in.DeployCommand(); err != nil || line != "" {
				t.Errorf("blank deploy command = %q, %v", line, err)
			}
			out, err := System(in)
			if err != nil {
				t.Fatal(err)
			}
			if !strings.Contains(out, "- Deploys by: command (no deploy command configured)") {
				t.Error("missing configuration notice")
			}
			for _, instruction := range []string{"deploy from the worktree", "~~~sh", "Deploy only if", "Check the live build ID."} {
				if strings.Contains(out, instruction) {
					t.Errorf("blank command rendered %q", instruction)
				}
			}
		})
	}
}

func TestAltengineDeployNeedsATarget(t *testing.T) {
	in := Input{
		Duty: board.Duty{Kind: "work"}, Mode: "push",
		Board: board.BoardView{Profile: &board.Profile{
			Deploy: board.Deploy{Method: "altengine", CheckAfter: true, CheckNote: "Check the live build ID."},
		}},
	}
	out, err := System(in)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(out, "- Deploys by: altengine\n") {
		t.Fatal("missing deploy method description")
	}
	if strings.Contains(out, "Deploy only if") || strings.Contains(out, "Check the live build ID.") {
		t.Error("altengine deploy or check instruction rendered without a target")
	}
}

func TestDeployCheckPrompts(t *testing.T) {
	const waits = "`duty_complete` answers that the duty waits for its deploy"
	for _, method := range []string{"ci", "ci-dispatch", "command", "altengine", "none"} {
		for _, ticked := range []bool{true, false} {
			deploy := board.Deploy{Method: method, Workflows: []string{"deploy.yml"}, CheckAfter: ticked}
			got, err := System(Input{Board: board.BoardView{Profile: &board.Profile{Deploy: deploy}}})
			if want := ticked && deploy.WatchesCI(); err != nil || strings.Contains(got, waits) != want {
				t.Errorf("%s, ticked %t: says the duty waits for its deploy: %t; want %t (%v)", method, ticked, !want, want, err)
			}
		}
	}

	in := Input{Board: board.BoardView{Profile: &board.Profile{Deploy: board.Deploy{Method: "ci", CheckAfter: true, CheckNote: "The health page shows the new version."}}}}
	in.Duty.ID, in.Duty.Title, in.Duty.Brief = "duty_1", "Ship it", "Do the thing."
	plain, err := Duty(in)
	if err != nil || strings.Contains(plain, "followed its deploy") || strings.Contains(plain, "The health page") {
		t.Fatalf("a duty that was not woken for a deploy is told about one (%v):\n%s", err, plain)
	}
	in.Resuming = true
	in.Duty.DeployReport = "Deployed: deploy.yml passed for 0123456789ab — https://example.test/run/1"
	in.Duty.PendingOutcome = "Added the banner in 0123456789ab."
	woken, err := Duty(in)
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{
		"You are resuming duty `duty_1` in the same worktree",
		"Your work landed, and the runner followed its deploy. This is how it went:\n\n" + in.Duty.DeployReport,
		"This board checks each deploy before a duty is done. What to check: The health page shows the new version.",
		"Your earlier summary was: Added the banner in 0123456789ab. Add what you checked.",
		"integrate again: the runner follows that deploy too",
		"Never wait for or poll a deploy yourself.",
		"# Ship it",
	} {
		if !strings.Contains(woken, want) {
			t.Errorf("the woken session's prompt is missing %q:\n%s", want, woken)
		}
	}
	// Woken by the board's clock on another machine: a new conversation, told the same.
	in.Resuming, in.Duty.PendingOutcome, in.Board.Profile.Deploy.CheckNote = false, "", ""
	if other, _ := Duty(in); !strings.Contains(other, "This is how it went:") || strings.Contains(other, "Your earlier summary") || strings.Contains(other, "What to check") {
		t.Errorf("a new conversation woken for a deploy was told:\n%s", other)
	}
}

func TestSystemNamesWatchedWorkflows(t *testing.T) {
	for _, tc := range []struct {
		name   string
		deploy board.Deploy
		want   string
	}{
		{"list", board.Deploy{Method: "ci", Workflows: []string{"deploy-site.yml", "release.yml"}, Workflow: "ignored.yml"},
			"- Deploys by: ci (deploy-site.yml, release.yml) — the daemon watches CI"},
		{"legacy", board.Deploy{Method: "ci-dispatch", Workflow: "deploy.yml"},
			"- Deploys by: ci-dispatch (deploy.yml) — the daemon watches CI"},
		{"unnamed", board.Deploy{Method: "ci"}, "- Deploys by: ci — the daemon watches CI"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got, err := System(Input{Board: board.BoardView{Profile: &board.Profile{Deploy: tc.deploy}}})
			if err != nil || !strings.Contains(got, tc.want) {
				t.Fatalf("prompt is missing %q (%v)", tc.want, err)
			}
		})
	}
}

func TestRepositoryDeployPrompts(t *testing.T) {
	in := Input{
		Duty:     board.Duty{Kind: "setup"},
		Detected: "Main deploy evidence",
		Repos: []Repo{
			{Name: "tools", Open: true, Path: "/w/tools", Detected: "Tools deploy evidence",
				Deploy: board.Deploy{Method: "ci", Workflows: []string{"binary.yml", "docs.yml"}}},
			{Name: "site", Deploy: board.Deploy{Method: "command", Command: "npm run publish"}},
			{Name: "old"},
		},
	}
	system, err := System(in)
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{
		"open at `/w/tools`. Ships by ci (binary.yml, docs.yml).",
		"Ships by command (`npm run publish`).",
		"Ships by none.",
	} {
		if !strings.Contains(system, want) {
			t.Errorf("system prompt lacks %q", want)
		}
	}
	for _, fresh := range []bool{false, true} {
		in.Fresh = fresh
		task, err := Duty(in)
		if err != nil {
			t.Fatal(err)
		}
		for _, want := range []string{
			"how the main repository ships",
			"workflow filenames in `workflows`",
			"its `test_command`, `worktree` and `deploy` under `repos`",
			"- Main repository — Main deploy evidence.",
			"- `tools` — Tools deploy evidence.",
		} {
			if !strings.Contains(task, want) {
				t.Errorf("setup (fresh = %t) prompt lacks %q", fresh, want)
			}
		}
	}
}

func TestOtherRepoDeployCommandWaitsForItsLanding(t *testing.T) {
	site := Repo{Name: "site", URL: "git@x:site", Path: "/w/site", Deploy: board.Deploy{Method: "command", Command: "./ship.sh"}}
	for _, tc := range []struct {
		name, mode string
		want       bool
	}{{"push", "push", true}, {"pull request", "pr", false}} {
		in := Input{Duty: board.Duty{Kind: "work"}, Mode: tc.mode, Board: board.BoardView{Profile: &board.Profile{}}, Repos: []Repo{site}}
		out, err := System(in)
		if err != nil {
			t.Fatal(err)
		}
		if !strings.Contains(out, "(`./ship.sh`") {
			t.Fatalf("%s: the repository's deploy command is missing", tc.name)
		}
		if got := strings.Contains(out, "run it in that worktree only when `duty_integrate` lists it under `deploy`"); got != tc.want {
			t.Errorf("%s: landing rule present = %v, want %v", tc.name, got, tc.want)
		}
	}
}
