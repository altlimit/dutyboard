package daemon

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"path/filepath"
	"slices"
	"strings"

	"github.com/altlimit/dutyboard/cli/internal/board"
	"github.com/altlimit/dutyboard/cli/internal/prompt"
	"github.com/altlimit/dutyboard/cli/internal/tools"
)

// session is who an MCP message came from.
type session struct {
	board string
	agent string
	run   *Run     // nil for an interactive session in a linked folder
	chat  *chatRun // a chat's session (chat.go): its tools are the chat's, answered by the board
}

// Tools that change a duty. A headless session may only change its own.
var dutyScoped = map[string]bool{
	"duty_checkpoint": true, "duty_complete": true, "duty_fail": true, "duty_attach": true,
	"board_profile_propose": true, "board_rules_submit": true, "duty_handoff": true, "board_roster_submit": true,
	"duty_wait_children": true,
}

// Tools that take an agent id, which the bridge fills in so a session cannot sign as anyone else.
var takesAgent = map[string]bool{
	"board_call": true, "duty_poll": true, "duty_claim": true, "duty_enqueue": true, "duty_suggest": true, "duty_checkpoint": true, "duty_complete": true,
	"duty_set_blocker": true,
	"duty_fail":        true, "duty_attach": true, "board_profile_propose": true, "board_rules_submit": true,
	"duty_handoff": true, "board_roster_submit": true, "board_memory_write": true, "note_add": true,
	"duty_wait_children": true,
}

var localTools = []map[string]any{
	{
		"name":  "duty_integrate",
		"title": "Land this duty's commits",
		"description": "Integrate the work committed on this duty's branch: rebase it onto the main branch, run the project's tests, and push — or open a pull request, if the board works that way. " +
			"Commit first; uncommitted changes are refused. If it reports conflicts, resolve them, `git add` them, `git rebase --continue`, and call it again. " +
			"If it reports failing tests, fix them, commit, and call it again. duty_complete is refused until this succeeds; a duty with no commits, or commits that cancel out, integrates as a no-op (and its earlier pull request, if any, is closed). " +
			"On a board with several repositories it lands the main one, then every one you opened, in the board's order, stopping at the first that does not land; call it again once that one is fixed, and what already landed is skipped.",
		"inputSchema": map[string]any{"type": "object", "properties": map[string]any{}},
	},
	{
		"name":  "duty_repo_open",
		"title": "Work in another of the board's repositories",
		"description": "Open this duty's worktree of one of the board's other repositories — on the same duty branch, prepared the way the board says — and answer where it is. " +
			"Read or change it there, commit there, and duty_integrate lands it with the rest. Opening one already open just answers where it is.",
		"inputSchema": map[string]any{
			"type":       "object",
			"properties": map[string]any{"name": map[string]any{"type": "string", "description": "The repository's name on the board."}},
			"required":   []string{"name"},
		},
	},
	{
		"name":        "tools_list",
		"title":       "Tools installed on this machine",
		"description": "The tools this machine has registered for its projects — name, version, folder, and how to check it works. Use these rather than installing another copy.",
		"inputSchema": map[string]any{"type": "object", "properties": map[string]any{}},
	},
	{
		"name":  "tools_register",
		"title": "Remember an installed tool",
		"description": "Record a tool you installed (or found already installed) so every later session on this machine gets it on PATH and uses it. " +
			"Install new tools under $DUTYBOARD_TOOLS/<name>/<version>/. The verify command is run now, with the tool's folder on PATH, and the tool is only registered if it succeeds.",
		"inputSchema": map[string]any{
			"type": "object",
			"properties": map[string]any{
				"name":    map[string]any{"type": "string", "description": "Lowercase name, e.g. 'godot'."},
				"version": map[string]any{"type": "string", "description": "Exact version, e.g. '4.7.1'."},
				"path":    map[string]any{"type": "string", "description": "Absolute folder holding the executables."},
				"env":     map[string]any{"type": "object", "description": "Variables sessions need, e.g. {\"GODOT_BIN\": \"/…/godot\"}.", "additionalProperties": map[string]any{"type": "string"}},
				"source":  map[string]any{"type": "string", "description": "Where it was downloaded from."},
				"sha256":  map[string]any{"type": "string", "description": "Checksum of what was downloaded, if published."},
				"verify":  map[string]any{"type": "string", "description": "A command that succeeds only if the tool works, e.g. 'godot --version'."},
			},
			"required": []string{"name", "version", "path", "verify"},
		},
	},
}

type rpc struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id,omitempty"`
	Method  string          `json:"method"`
	Params  json.RawMessage `json:"params,omitempty"`
}

// readRPC reads one message from a session the way the board will, and answers what to send it: the
// message as decoded here, written out again. The board reads exact field names and Go matches them
// in any case, so bytes passed through as a session wrote them can be one operation here and another
// there ({"method":"tools/call","Method":"ping"} is a ping here and a tool call there), and every
// request the bridge forwards carries the header that says its tool calls were checked. Only what was
// decoded is forwarded, so the board runs the operation the checks were made for. A message that
// could be read two ways is refused rather than guessed at: a field named twice, or one of the
// envelope's fields (or a tool call's) spelled other than exactly. So is anything but one object: no
// batches, which MCP no longer has and no agent sends.
func readRPC(raw json.RawMessage) (rpc, json.RawMessage, error) {
	var msg rpc
	if err := plainObject(raw, "jsonrpc", "id", "method", "params"); err != nil {
		return msg, nil, fmt.Errorf("not a JSON-RPC message the bridge forwards: %w", err)
	}
	if err := json.Unmarshal(raw, &msg); err != nil {
		return msg, nil, errors.New("not a JSON-RPC message")
	}
	if len(msg.Params) > 0 {
		if msg.Method == "tools/call" {
			if err := plainObject(msg.Params, "name", "arguments"); err != nil {
				return msg, nil, fmt.Errorf("not a tool call the bridge forwards: %w", err)
			}
		}
		// Written out again too, so nothing beneath the envelope is named twice either.
		dec := json.NewDecoder(bytes.NewReader(msg.Params))
		dec.UseNumber()
		var params any
		if err := dec.Decode(&params); err != nil {
			return msg, nil, errors.New("not a JSON-RPC message")
		}
		msg.Params, _ = json.Marshal(params)
	}
	forwarded, err := json.Marshal(msg)
	return msg, forwarded, err
}

// plainObject says why obj is not a JSON object whose fields each have one name and appear once, with
// any of fields spelled exactly. Only its own fields are looked at, not what they hold.
func plainObject(obj json.RawMessage, fields ...string) error {
	dec := json.NewDecoder(bytes.NewReader(obj))
	if t, err := dec.Token(); err != nil || t != json.Delim('{') {
		return errors.New("send one JSON object")
	}
	seen := map[string]bool{}
	for dec.More() {
		t, err := dec.Token()
		if err != nil {
			return errors.New("send one JSON object")
		}
		key, _ := t.(string)
		if seen[key] {
			return fmt.Errorf("%q is given twice", key)
		}
		seen[key] = true
		for _, f := range fields {
			// The same folding encoding/json matches field names by, so "paramſ" counts as "params".
			if key != f && strings.EqualFold(key, f) {
				return fmt.Errorf("%q must be spelled %q", key, f)
			}
		}
		var value json.RawMessage
		if err := dec.Decode(&value); err != nil {
			return errors.New("send one JSON object")
		}
	}
	return nil
}

func rpcResult(id json.RawMessage, result any) json.RawMessage {
	b, _ := json.Marshal(map[string]any{"jsonrpc": "2.0", "id": id, "result": result})
	return b
}

func toolText(id json.RawMessage, text string, isError bool) json.RawMessage {
	return rpcResult(id, map[string]any{"content": []any{map[string]any{"type": "text", "text": text}}, "isError": isError})
}

func toolJSON(id json.RawMessage, v any, isError bool) json.RawMessage {
	b, _ := json.Marshal(v)
	return rpcResult(id, map[string]any{"content": []any{map[string]any{"type": "text", "text": string(b)}}, "structuredContent": v, "isError": isError})
}

// sessionFor works out who is asking: a session this daemon started, by its token, or an interactive
// session in a linked folder (or one of its worktrees), by where it runs.
func (d *Daemon) sessionFor(runToken, cwd string) (*session, error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	if runToken != "" {
		if c := d.chatTokens[runToken]; c != nil {
			return &session{chat: c}, nil
		}
		run := d.tokens[runToken]
		if run == nil {
			return nil, errors.New("this session is not one the daemon is running — it may have been stopped")
		}
		return &session{board: run.Board, agent: run.Agent, run: run}, nil
	}
	if d.me == nil {
		return nil, errors.New("the daemon is still starting")
	}
	clean := filepath.Clean(cwd)
	for b, folder := range d.workspaces {
		dirs := append([]string{filepath.Clean(folder)}, d.wt.BoardDirs(b)...)
		if slices.ContainsFunc(dirs, func(dir string) bool { return within(clean, dir) }) {
			return &session{board: b, agent: d.me.Machine.AgentPrefix + "/i"}, nil
		}
	}
	return nil, fmt.Errorf("%s is not a folder linked to a DutyBoard on this machine — run `dutyboard` in the repository to link it", cwd)
}

func within(p, dir string) bool {
	rel, err := filepath.Rel(dir, p)
	return err == nil && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator))
}

// MCP answers one message from `dutyboard mcp`.
func (d *Daemon) MCP(ctx context.Context, runToken, cwd string, raw json.RawMessage) (json.RawMessage, error) {
	// From here on the session's own bytes are not sent anywhere: only what was decoded from them.
	msg, decoded, err := readRPC(raw)
	if err != nil {
		return nil, err
	}
	s, err := d.sessionFor(runToken, cwd)
	if err != nil {
		return nil, err
	}
	if s.chat != nil {
		// Every message goes to the chat's own tools, as decoded and checked: nothing local, no board.
		if msg.Method == "tools/call" && s.chat.stopped.Load() && len(msg.ID) > 0 && string(msg.ID) != "null" {
			return toolText(msg.ID, "this chat turn was stopped: stop now", true), nil
		}
		if msg.Method == "tools/call" {
			var p struct {
				Name      string         `json:"name"`
				Arguments map[string]any `json:"arguments"`
			}
			// A file to share is on this machine's disk, so this machine answers for it.
			if json.Unmarshal(msg.Params, &p) == nil && p.Name == "chat_share" {
				return d.withSteer(ctx, s.chat, d.shareChatFile(ctx, s.chat, msg.ID, p.Arguments)), nil
			}
		}
		reply, err := d.api.ChatMCP(ctx, s.chat.ID, decoded)
		if err != nil || msg.Method != "tools/call" {
			return reply, err
		}
		// What the person wrote since the session last looked is heard now, not after the answer.
		return d.withSteer(ctx, s.chat, reply), nil
	}

	switch msg.Method {
	case "initialize":
		reply, err := d.forwardMCP(ctx, s, decoded)
		if err != nil || reply == nil || s.run == nil {
			return reply, err
		}
		return sessionInstructions(reply, s)
	case "tools/list":
		reply, err := d.forwardMCP(ctx, s, decoded)
		if err != nil || reply == nil {
			return reply, err
		}
		return d.filterTools(reply, s)
	case "tools/call":
		var p struct {
			Name string `json:"name"`
		}
		_ = json.Unmarshal(msg.Params, &p)
		reply, err := d.callTool(ctx, s, msg)
		if err != nil || s.run == nil {
			return reply, err
		}
		// A person who wrote on the duty since the session last looked is heard now, not at the finish.
		return d.withNotes(ctx, s.run, p.Name, reply), nil
	default:
		return d.forwardMCP(ctx, s, decoded)
	}
}

// MCPProxy answers one JSON-RPC message from `dutyboard mcp --server <name>`, forwarding it to the
// session's daemon-side MCP gateway so credentials never leave the daemon.
func (d *Daemon) MCPProxy(ctx context.Context, runToken, server string, raw json.RawMessage) (json.RawMessage, error) {
	msg, decoded, err := readRPC(raw)
	if err != nil {
		return nil, err
	}
	if runToken == "" {
		return nil, errors.New("board MCP servers are only proxied for sessions started by the daemon")
	}
	d.mu.Lock()
	run := d.tokens[runToken]
	d.mu.Unlock()
	if run == nil {
		return nil, errors.New("this session is not one the daemon is running — it may have been stopped")
	}
	if run.byBoard.Load() {
		if msg.Method == "tools/call" && len(msg.ID) > 0 && string(msg.ID) != "null" {
			return toolText(msg.ID, "this duty was moved on the board and this session is being stopped: stop now", true), nil
		}
		return nil, errors.New("this duty was moved on the board and this session is being stopped")
	}
	gw := run.mcpGateway()
	if gw == nil {
		return nil, fmt.Errorf("MCP server %q is not active for this session", server)
	}
	return gw.Handle(ctx, server, decoded)
}

// callTool answers a tools/call: refused, answered here, or passed to the board with what only the
// daemon may fill in.
func (d *Daemon) callTool(ctx context.Context, s *session, msg rpc) (json.RawMessage, error) {
	var p struct {
		Name      string         `json:"name"`
		Arguments map[string]any `json:"arguments"`
	}
	if err := json.Unmarshal(msg.Params, &p); err != nil {
		return nil, err
	}
	if p.Arguments == nil {
		p.Arguments = map[string]any{}
	}
	// Stopping takes a moment, and in that moment the session must not land, deploy or file anything.
	if s.run != nil && s.run.byBoard.Load() {
		return toolText(msg.ID, "this duty was moved on the board and this session is being stopped: stop now", true), nil
	}
	// Only the daemon says it speaks the delivery protocol, and only for the sessions it runs. This is
	// the message readRPC decoded and checked, and is what is forwarded: no spelling of the field a
	// session wrote goes on, however the board would read it.
	for k := range p.Arguments {
		if strings.EqualFold(k, "delivery_protocol") {
			delete(p.Arguments, k)
		}
	}
	if refusal := guard(s, p.Name, p.Arguments); refusal != "" {
		return toolText(msg.ID, refusal, true), nil
	}
	if s.run != nil {
		if refusal := inlineAttachmentRefusal(s.run.masker(), p.Name, p.Arguments); refusal != "" {
			return toolText(msg.ID, refusal, true), nil
		}
	}
	if reply, handled := d.localTool(ctx, s, msg.ID, p.Name, p.Arguments); handled {
		return reply, nil
	}
	// finishing is the run whose complete goes to the board from here: what the board answers decides
	// whether anything of it lands again (passedOn).
	var finishing *Run
	if p.Name == "duty_complete" && s.run != nil {
		// Deciding whether a complete is held or passed on, and passing it on, are one step against
		// duty_integrate (holdMu): a landing waits for the board's answer to this complete and is then
		// decided by it, so it is either in what the decision saw or refused.
		s.run.holdMu.Lock()
		defer s.run.holdMu.Unlock()
		// On a board that checks each deploy before a duty is done, a duty whose landing deploys waits
		// for that deploy instead: the board is not told it is complete.
		if reply, held := d.holdForDeploy(ctx, s, msg.ID, p.Arguments); held {
			return reply, nil
		}
		finishing = s.run
		// What the board takes only from the machine: the fence this complete is sent under. Whatever
		// becomes of it, nothing lands after it until the fence is raised past it (raiseFence).
		p.Arguments["landing_fence"] = s.run.completeFence()
		s.run.fenceDue = true
	}
	if s.run != nil && s.run.Files && s.run.Kind != "note_review" && p.Name == "duty_complete" {
		// What the task made goes on the duty before the duty says it is done, so a person told it is
		// finished finds the files there. A file that cannot be attached stops the completion.
		names, err := d.attachOutputs(ctx, s.run)
		if err != nil {
			return toolText(msg.ID, "the files in out/ could not all be attached, so the duty is not complete yet: "+err.Error(), true), nil
		}
		markedReport, _ := p.Arguments["report"].(bool)
		// Attachment names already appear beside the report. Keep its entire summary budget for findings.
		if len(names) > 0 && !s.run.Report && !markedReport {
			summary, _ := p.Arguments["outcome_summary"].(string)
			p.Arguments["outcome_summary"] = strings.TrimSpace(summary + "\n\nAttached: " + strings.Join(names, ", "))
		}
	}
	if takesAgent[p.Name] {
		p.Arguments["agent_id"] = s.agent
	}
	if p.Name == "duty_handoff" && s.run != nil {
		// What the board takes only from the machine is said by the machine, never passed through.
		for _, k := range []string{"checks", "sensitive", "worked_with"} {
			delete(p.Arguments, k)
		}
		if refusal := d.beforeHandoff(ctx, s.run, p.Arguments); refusal != "" {
			return toolText(msg.ID, refusal, true), nil
		}
	}
	if s.run != nil {
		if p.Name == "board_call" {
			p.Arguments["source_duty_id"] = s.run.DutyID
		}
		// An immediate_blocker interrupts the duty it comes from, and the board parks only the duty
		// named as spawned_by, so a session's blocker always names its own duty.
		if (p.Name == "duty_enqueue" || p.Name == "duty_suggest") && (s.run.Kind == "note_review" || p.Arguments["spawned_by"] == nil || p.Arguments["priority"] == "immediate_blocker") {
			p.Arguments["spawned_by"] = s.run.DutyID
		}
		if p.Name == "duty_enqueue" {
			if refusal := d.beforeGroupedFiling(ctx, s.run, p.Arguments); refusal != "" {
				return toolText(msg.ID, s.run.mask(refusal), true), nil
			}
		}
		if p.Name == "duty_wait_children" {
			if refusal := d.beforeWaitChildren(ctx, s.run); refusal != "" {
				return toolText(msg.ID, s.run.mask(refusal), true), nil
			}
		}
		p.Arguments["delivery_protocol"] = board.DeliveryProtocol
		// A session parking its duty keeps it for this machine, where its worktree is.
		if p.Name == "duty_checkpoint" {
			st, _ := p.Arguments["set_status"].(string)
			if st == "needs_decision" || st == "blocked" {
				p.Arguments["affinity"] = true
			}
			// Back to the queue is the daemon's call, after sessions keep stopping short: a session
			// that cannot go on stops, or asks a person.
			if st == "queued" {
				return toolText(msg.ID, `set_status "queued" is not a session's to set: to ask a person, use "needs_decision"; otherwise stop, and the runner tries again`, true), nil
			}
		}
		// What the board takes only from the machine is said by the machine, never passed through.
		if p.Name == "duty_set_blocker" {
			delete(p.Arguments, "affinity")
			if id, _ := p.Arguments["duty_id"].(string); id == s.run.DutyID {
				p.Arguments["affinity"] = true
			}
		}
	}
	params, _ := json.Marshal(p)
	msg.Params = params
	forwarded, _ := json.Marshal(msg)
	reply, err := d.forwardMCP(ctx, s, forwarded)
	if finishing != nil {
		d.passedOn(ctx, finishing, reply, err)
	}
	if p.Name == "duty_wait_children" && s.run != nil && err == nil {
		reply = d.afterWaitChildren(ctx, s.run, reply)
	}
	return reply, err
}

// guard refuses what a headless session may not do. It answers the refusal as the agent will read it.
func guard(s *session, name string, args map[string]any) string {
	if s.run == nil {
		return ""
	}
	if name == "board_call" && s.run.Kind == "note_review" {
		op, _ := args["operation"].(string)
		if !reviewReadOperation(op) {
			return "a note review may read linked boards, but may not start or change their work"
		}
	}
	if s.run.Kind == "note_review" && reviewForbiddenTool(name) {
		return "this is a note review: suggest work for human approval; do not implement, deploy or schedule it"
	}
	if name == "duty_claim" {
		return "claiming is the daemon's job: this session holds exactly one duty, " + s.run.DutyID + ". Finish, park or fail it."
	}
	if dutyScoped[name] {
		if id, _ := args["duty_id"].(string); id != s.run.DutyID {
			return fmt.Sprintf("this session may only change its own duty, %s — not %q", s.run.DutyID, id)
		}
	}
	if name == "duty_set_blocker" {
		// Either side of the link, but always its own duty: it parks behind another, or holds another back.
		waiting, _ := args["duty_id"].(string)
		blocker, _ := args["blocked_by"].(string)
		if waiting != s.run.DutyID && blocker != s.run.DutyID {
			return fmt.Sprintf("this session may only link its own duty, %s: pass it as duty_id to wait for another duty, or as blocked_by to make another wait for it", s.run.DutyID)
		}
	}
	team := s.run.Team()
	if name == "duty_handoff" && team == nil {
		return "this duty is not being worked by a team, so there is no role to hand it to: finish it yourself, or put a question on the board"
	}
	if name == "board_profile_propose" && s.run.Kind != "setup" {
		return "only a setup duty records the project's profile"
	}
	if name == "board_roster_submit" && !proposesTeam(s.run.Kind) {
		return "only a duty that drafts the board's team, or proposes changes to it, hands one in"
	}
	if s.run.Child && strings.HasPrefix(name, "altengine_deploy_") {
		return childNoDeploy
	}
	if team.MustHandOff() && (name == "duty_integrate" || name == "duty_complete" || strings.HasPrefix(name, "altengine_deploy_")) {
		return fmt.Sprintf("as %s you do not land, deploy or complete this duty: its work is verified first. Commit it, then duty_handoff to %s with what changed, how you tested it and what to look at. Nothing is landed until they have seen it work.",
			team.Role.Name, roleNames(team.Reviewers()))
	}
	if name == "duty_complete" && s.run.Kind != "note_review" && !s.run.Files && s.run.integration() == nil {
		return "call duty_integrate first: a duty is complete only once its work has landed, and the outcome should name the commit or pull request it gives you"
	}
	return ""
}

// roleNames lists roles as a session should name them: "QA (`qa`) or Lead (`lead`)".
func roleNames(roles []board.Role) string {
	names := make([]string, 0, len(roles))
	for _, r := range roles {
		names = append(names, fmt.Sprintf("%s (`%s`)", r.Name, r.ID))
	}
	return strings.Join(names, " or ")
}

// handoffTool is duty_handoff as one session sees it: who it is, and exactly who it can pass its duty
// to and what each of them is for — so the choice is made from the tool, not remembered from a prompt.
func handoffTool(t map[string]any, team *board.Team) {
	var lines []string
	ids := make([]any, 0, len(team.Others))
	for _, r := range team.Others {
		ids = append(ids, r.ID)
		what := r.Summary
		if r.Reviews {
			what += " Verifies work, lands it and completes the duty."
		}
		lines = append(lines, fmt.Sprintf("`%s` (%s): %s", r.ID, r.Name, what))
	}
	desc := fmt.Sprintf("Pass this duty to another role on the team (you are working it as %s); thread, files and workspace go with it, then stop. ", team.Role.Name)
	switch {
	case team.MustHandOff():
		desc += fmt.Sprintf("You cannot land or complete it yourself; commit, check, and hand it to %s. ", roleNames(team.Reviewers()))
	case team.Role.Reviews:
		desc += "If it fails review, hand it back with every finding in one pass; if it passes, land and complete it yourself. "
	case team.Role.Intake:
		desc += "You read this duty first: route it to the right role. "
	}
	desc += "Roles: " + strings.Join(lines, " · ")
	t["description"] = desc
	schema, _ := t["inputSchema"].(map[string]any)
	properties, _ := schema["properties"].(map[string]any)
	if to, ok := properties["to_role"].(map[string]any); ok {
		to["enum"] = ids
	}
}

func (d *Daemon) filterTools(reply json.RawMessage, s *session) (json.RawMessage, error) {
	var env struct {
		JSONRPC string          `json:"jsonrpc"`
		ID      json.RawMessage `json:"id"`
		Result  struct {
			Tools []map[string]any `json:"tools"`
		} `json:"result"`
		Error json.RawMessage `json:"error,omitempty"`
	}
	if err := json.Unmarshal(reply, &env); err != nil || len(env.Error) > 0 {
		return reply, nil
	}
	var team *board.Team
	var intake, reviewer, noLinks bool
	if s.run != nil {
		team = s.run.Team()
		isWork := s.run.Kind == "" || s.run.Kind == "work"
		intake = team != nil && team.Role.Intake && isWork
		reviewer = team != nil && team.Role.Reviews && isWork
		if v := d.view(s.board); v.HasBoardLinks != nil && !*v.HasBoardLinks {
			noLinks = true
		}
	}
	var out []map[string]any
	for _, t := range env.Result.Tools {
		name, _ := t["name"].(string)
		if s.run != nil && (name == "duty_claim" || name == "duty_poll" || name == "duty_changes" || name == "duty_cancel") {
			continue
		}
		if s.run != nil && name == "board_profile_propose" && s.run.Kind != "setup" {
			continue
		}
		if noLinks && (name == "board_links" || name == "board_call") {
			continue
		}
		if s.run != nil && s.run.Kind == "note_review" && reviewForbiddenTool(name) {
			continue
		}
		if intake && (strings.HasPrefix(name, "duty_schedule_") || name == "board_rules_submit" || name == "duty_attachment_delete" || name == "duty_children" || name == "duty_wait_children") {
			continue
		}
		if reviewer && (name == "duty_schedule_create" || name == "duty_schedule_update" || name == "duty_schedule_delete") {
			continue
		}
		if s.run != nil && s.run.Kind == "note_review" && name == "board_call" {
			// The gateway stays available for context, but advertise only its read operations.
			schema, _ := t["inputSchema"].(map[string]any)
			properties, _ := schema["properties"].(map[string]any)
			operation, _ := properties["operation"].(map[string]any)
			values, _ := operation["enum"].([]any)
			var allowed []any
			for _, value := range values {
				if name, ok := value.(string); ok && reviewReadOperation(name) {
					allowed = append(allowed, value)
				}
			}
			if operation != nil {
				operation["enum"] = allowed
			}
			t["description"] = "Read context from a linked board during this note review. Use board_links to discover targets; pass project_id, operation and its normal arguments. Only the listed read operations are allowed. Suggest work on your own board with duty_suggest for human approval."
		}
		if s.run != nil && s.run.Kind != "note_review" && name == "duty_suggest" {
			continue
		}
		// What a session cannot use is not offered: a duty with no team has nobody to hand it to, only a
		// roster duty hands a team in, and a role whose work is reviewed does not complete it.
		if s.run != nil && (name == "duty_handoff" && team == nil || name == "board_roster_submit" && !proposesTeam(s.run.Kind) || name == "duty_complete" && team.MustHandOff()) {
			continue
		}
		if s.run != nil && s.run.Child && name == "duty_wait_children" {
			continue // a child has no children to wait for
		}
		if name == "duty_handoff" && team != nil {
			handoffTool(t, team)
		}
		if s.run != nil {
			// Strip fields the daemon fills in or that do not apply to this session kind, saving tokens on every turn.
			if takesAgent[name] {
				stripSchemaFields(t, "agent_id")
			}
			if name == "board_call" {
				stripSchemaFields(t, "source_duty_id")
			}
			if name == "duty_enqueue" {
				if s.run.Kind != "note_review" {
					stripSchemaFields(t, "source_note_ids")
				}
				if team == nil {
					stripSchemaFields(t, "role")
				}
			}
			switch name {
			case "duty_enqueue":
				if s.run.Kind == "note_review" {
					t["description"] = "Propose work from the note being reviewed. During this review, every enqueue is linked to the source note and stays in Needs you until a person approves it. Prefer duty_suggest to include a clarification question. Use a stable external_ref for retries. Never implement the proposal."
				} else if s.run.Child {
					t["description"] = "File work discovered outside this duty. While holding a delivery child, everything filed joins the same delivery parent (" + s.run.Parent + "), an immediate_blocker too; it cannot join another group or board. " + prompt.DeliveryGuidance + " Use a distinct external_ref per attempt."
				} else {
					t["description"] = "File work discovered outside this duty. Use next or backlog only when asked; immediate_blocker parks this duty behind the new one (stop so the daemon will schedule the blocker); the daemon supplies spawned_by. Priority delayed + delay_seconds (1–31536000) schedules a one-time follow-up; use distinct external_ref per attempt. " +
						"To deliver this duty in pieces, commit first, then file each piece with delivery_parent_id " + s.run.DutyID + " and call duty_wait_children: the daemon records your committed work as the group's starting point before the first piece is filed. " +
						prompt.DeliveryGuidance + " An immediate_blocker or parent_id is a legacy blocking dependency, not a delivery child: it lands on its own."
				}
			case "duty_set_blocker":
				t["description"] = "Link your assigned duty and another duty already on this board. With duty_id " + s.run.DutyID + " and blocked_by the other, your duty parks until that one is done or failed: commit what you have and stop this session; the daemon resumes it then. With blocked_by " + s.run.DutyID + " and duty_id the other, that duty waits for yours and you carry on; it must not be being worked. Use duty_enqueue with immediate_blocker instead when the work you depend on is not filed yet. Refused for a finished blocker, a link that would make duties wait for each other, and delivery group members."
			case "duty_complete":
				if s.run.Child {
					t["description"] = "Mark this delivery child done once duty_integrate has added its work to the parent's private work. The board records the outcome as integrated into the parent and not deployed. Refused, once, if a person wrote a note on the duty while you worked: act on it, then complete again. " + prompt.DeliveryGuidance
				}
			case "duty_wait_children":
				t["description"] = "After filing this duty's delivery children (duty_enqueue with delivery_parent_id), park it until they have all finished, then stop: the daemon resumes it with their combined work merged into this worktree, to review, test and land once with duty_integrate. If they have all finished already it stays active and merges their work now. Commit everything first. " + prompt.DeliveryGuidance
			case "duty_checkpoint":
				t["description"] = "Record a milestone or ask a question on your assigned duty. For a human decision, use set_status needs_decision, a concrete message and suggested_options, then stop this session."
			}
		}
		out = append(out, t)
	}
	for _, t := range localTools {
		if s.run != nil && s.run.Kind == "note_review" && reviewForbiddenTool(t["name"].(string)) {
			continue
		}
		if intake && (t["name"] == "tools_list" || t["name"] == "tools_register") {
			continue
		}
		if reviewer && t["name"] == "tools_register" {
			continue
		}
		if s.run == nil && (t["name"] == "duty_integrate" || t["name"] == "duty_repo_open") {
			continue
		}
		if t["name"] == "duty_repo_open" && len(boardRepos(d.view(s.board))) == 0 {
			continue
		}
		if s.run != nil && s.run.Files && (t["name"] == "duty_integrate" || t["name"] == "duty_repo_open") {
			continue // nothing to land: a task's files go on the duty when it completes
		}
		if s.run != nil && t["name"] == "duty_integrate" && s.run.Team().MustHandOff() {
			continue // landing it is the reviewer's
		}
		if s.run != nil && s.run.Child && t["name"] == "duty_integrate" {
			t = maps.Clone(t)
			t["description"] = "Integrate this delivery child's committed work into its parent's private work: merge the parent's combined work into this branch, run the project's tests and add the result to the parent's work on this machine. Nothing is pushed, no pull request is opened and nothing deploys; the answer says destination: parent. " +
				"Commit first. If it reports conflicts, resolve them, `git add` them, `git commit --no-edit`, and call it again; if tests fail, fix them, commit and call it again. duty_complete is refused until this succeeds. " + prompt.DeliveryGuidance
		}
		out = append(out, t)
	}
	// Building on another duty's pull request, only where this session's duty could (offersStack).
	if s.run != nil && !intake && d.offersStack(context.Background(), s.run) {
		out = append(out, stackToolDef)
	}
	// A delivery child is never offered a deploy (and refused one it asks for anyway: deployRefusal).
	if s.run != nil && s.run.Kind != "note_review" && !s.run.Team().MustHandOff() && !s.run.Child {
		// Only the tools for the kinds the board allows: a board that publishes a site is not offered a
		// function deploy it would only refuse.
		v := d.view(s.board)
		for _, t := range altengineTools {
			if kind := map[string]string{"altengine_deploy_static": "static", "altengine_deploy_function": "functions"}[t["name"].(string)]; deploysAs(v, kind) {
				out = append(out, t)
			}
		}
	}
	return rpcResult(env.ID, map[string]any{"tools": out}), nil
}

// stripSchemaFields removes properties (and any matching required entries) from a tool's inputSchema
// when the daemon supplies them itself or they do not apply to the session's duty kind.
func stripSchemaFields(t map[string]any, fields ...string) {
	schema, _ := t["inputSchema"].(map[string]any)
	if schema == nil {
		return
	}
	props, _ := schema["properties"].(map[string]any)
	for _, f := range fields {
		delete(props, f)
	}
	if req, ok := schema["required"].([]any); ok && len(req) > 0 {
		filtered := req[:0]
		for _, r := range req {
			if name, _ := r.(string); !slices.Contains(fields, name) {
				filtered = append(filtered, r)
			}
		}
		schema["required"] = filtered
	}
}

func (d *Daemon) localTool(ctx context.Context, s *session, id json.RawMessage, name string, args map[string]any) (json.RawMessage, bool) {
	switch name {
	case "duty_integrate":
		if s.run == nil {
			return toolText(id, "duty_integrate is for sessions the daemon started", true), true
		}
		if s.run.Files {
			return toolText(id, "this board has no repository, so there is nothing to integrate: put what the task produced in out/ and call duty_complete", true), true
		}
		run := s.run
		// One at a time with duty_complete — asking for a hold, or passing a complete on — and decided
		// by what the board answered it (landsNoMore).
		run.holdMu.Lock()
		defer run.holdMu.Unlock()
		v := d.view(run.Board)
		if run.Child {
			// A delivery child's work goes to its parent's private work, and nowhere else. It lands
			// nothing anyone deploys or waits for, so it raises no landing fence: the fence keeps a late
			// complete from finishing a duty past a landing whose deploy is unchecked, and a child has
			// none. Its parent's publication is a landing, and is fenced (landsNoMore below).
			if run.finish == finishDone {
				return toolText(id, finishedWords, true), true
			}
			run.set("integrating", "")
			d.report(ctx, run.Board)
			defer run.set("working", "")
			answer, refusal := d.contributeChild(ctx, run, v)
			if refusal != "" {
				return toolText(id, run.mask(refusal), true), true
			}
			return toolJSON(id, answer, false), true
		}
		if words, held := d.landsNoMore(ctx, run, s.agent); held {
			return toolText(id, words, true), true
		}
		run.set("integrating", "")
		d.report(ctx, run.Board)
		defer run.set("working", "")
		// A delivery parent — one prepared on this machine or claimed as one — delivers its group.
		if run.grouped.Load() {
			if answer, isErr, refusal := d.integrateGroup(ctx, run, v); refusal != "" {
				return toolText(id, run.mask(refusal), true), true
			} else if answer != nil {
				return toolJSON(id, answer, isErr), true
			}
		}
		if failed := d.prepared(ctx, run); failed != "" {
			run.set("working", "")
			return toolText(id, "this worktree was not prepared yet, and preparing it failed, so nothing was landed — get it ready (the board's prep command below), then integrate again:\n\n"+failed, true), true
		}
		// The pull request this duty builds on may have merged, or closed, since it was stacked.
		run.repoMu.Lock()
		stuck := d.settleStack(ctx, run, v, false)
		run.repoMu.Unlock()
		if stuck != "" {
			run.set("working", "")
			return toolText(id, run.mask(stuck), true), true
		}
		main, all, err := d.integrateAll(ctx, run, v, nil)
		run.set("working", "")
		if err != nil {
			return toolText(id, "integration failed: "+err.Error(), true), true
		}
		ok := len(all) > 0
		for _, r := range all {
			ok = ok && r.OK
		}
		answer := integrationAnswer(main, all, v)
		if ok {
			run.setIntegrated(main)
			if deploy := d.deploysOwed(ctx, run, v); len(deploy) > 0 {
				answer["deploy"] = deploy
			}
		}
		return toolJSON(id, answer, !ok), true
	case "duty_stack":
		if s.run == nil {
			return toolText(id, "duty_stack is for sessions the daemon started", true), true
		}
		answer, isErr := d.stackTool(ctx, s.run, s.agent, args)
		if words, ok := answer.(string); ok {
			return toolText(id, words, isErr), true
		}
		return toolJSON(id, answer, isErr), true
	case "duty_repo_open":
		if s.run == nil {
			return toolText(id, "duty_repo_open is for sessions the daemon started", true), true
		}
		repoName, _ := args["name"].(string)
		path, failed, err := d.openRepo(ctx, s.run, d.view(s.run.Board), repoName)
		if err != nil {
			return toolText(id, err.Error(), true), true
		}
		res := map[string]any{"name": repoName, "path": path, "branch": s.run.Spec.Branch()}
		if failed != "" {
			res["prep_failed"] = failed + "\nGet it ready yourself before working in it."
		}
		return toolJSON(id, res, false), true
	case "altengine_deploy_static", "altengine_deploy_function":
		if s.run == nil {
			return toolText(id, name+" is for sessions the daemon started", true), true
		}
		res, err := d.altengineDeploy(ctx, s, name, args)
		if err != nil {
			return toolText(id, err.Error(), true), true
		}
		return toolJSON(id, res, false), true
	case "tools_list":
		return toolJSON(id, map[string]any{"tools_folder": tools.Dir(), "tools": d.tools.List()}, false), true
	case "tools_register":
		b, _ := json.Marshal(args)
		var t tools.Tool
		if err := json.Unmarshal(b, &t); err != nil {
			return toolText(id, "bad arguments: "+err.Error(), true), true
		}
		if d.hidden(t.Path) {
			return toolText(id, "that folder is not one sessions are given tools from: install the tool under $DUTYBOARD_TOOLS", true), true
		}
		out, err := d.tools.Register(ctx, t)
		if err != nil {
			return toolText(id, err.Error()+"\n"+out, true), true
		}
		return toolJSON(id, map[string]any{"registered": t.Name + " " + t.Version, "verify_output": out}, false), true
	}
	return nil, false
}
