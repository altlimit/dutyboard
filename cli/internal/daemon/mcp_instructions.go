package daemon

import (
	"encoding/json"
	"fmt"
	"strings"
)

// The remote server describes an interactive poll/claim loop. A daemon session
// already holds its one duty, so its MCP initialization must describe that mode.
func sessionInstructions(reply json.RawMessage, s *session) (json.RawMessage, error) {
	var env map[string]json.RawMessage
	if err := json.Unmarshal(reply, &env); err != nil {
		return nil, err
	}
	if s.run == nil || len(env["error"]) > 0 {
		return reply, nil
	}
	var result map[string]json.RawMessage
	if err := json.Unmarshal(env["result"], &result); err != nil {
		return nil, err
	}
	// Keep daemon MCP instructions compact — full protocol lives in the system prompt (system.md).
	instructions := fmt.Sprintf(
		`Daemon session holding duty %q on board %q; do not poll or claim another source-board duty. Follow your system prompt. `+
			`The daemon supplies agent identity and provenance. Use duty_checkpoint (set_status needs_decision for human decisions) and stop once completed, failed, handed off, or parked. `+
			`Notes are read-only context (note_list, duty_get with suggestions_cursor); only note_review may call duty_suggest. `+
			`Use board_links + board_call for linked boards (directional grants). `+
			`Runner fallback (runner.options / Retry now) is owner-managed.`, s.run.DutyID, s.board)
	if team := s.run.Team(); team != nil {
		instructions += fmt.Sprintf("\n\nThis board is worked by a team; you are its %s (%s). Use duty_handoff to pass this duty on, then stop.", team.Role.Name, team.Role.Summary)
		switch {
		case team.MustHandOff():
			instructions += fmt.Sprintf(" You do not land, deploy or complete this duty: commit, verify, and hand it to %s.", roleNames(team.Reviewers()))
		case team.Role.Reviews:
			instructions += " You are the check before this counts: verify where it sits, then land and complete, or hand back all findings in one pass."
		case team.Role.Intake:
			instructions += " You read this duty first: route it quickly, or finish only trivial safe work yourself."
		}
	}
	if s.run.Kind != "note_review" {
		instructions += "\n\nRecord durable project knowledge in team memory via board_memory_write (full curated text + based_on, never secrets)."
	}
	if s.run.Kind == "note_review" {
		instructions += "\n\nNOTE REVIEW ONLY: read all source_note_ids, files, threads, and suggestions (following suggestions_cursor). Propose work via duty_suggest with source_note_ids and stable external_ref; do not implement, integrate, deploy, or schedule. Linked boards are read-only. Complete with suggestion IDs."
	}
	result["instructions"], _ = json.Marshal(instructions)
	env["result"], _ = json.Marshal(result)
	return json.Marshal(env)
}

// Keep the advertised review tools consistent with the execution guard.
func reviewForbiddenTool(name string) bool {
	return name == "duty_integrate" || strings.HasPrefix(name, "altengine_deploy_") ||
		strings.HasPrefix(name, "duty_schedule_") && name != "duty_schedule_list" && name != "duty_schedule_history" ||
		name == "board_profile_propose" || name == "board_rules_submit" || name == "tools_register" ||
		name == "duty_attachment_delete" || name == "duty_cancel" || name == "duty_set_blocker" ||
		name == "duty_handoff" || name == "board_roster_submit" || name == "board_memory_write" || name == "note_add"
}

func reviewReadOperation(name string) bool {
	switch name {
	case "note_list", "duty_list", "duty_get", "duty_thread", "duty_search", "duty_attachments", "board_profile", "board_rules", "board_roster", "board_memory", "duty_schedule_list", "duty_schedule_history":
		return true
	}
	return false
}
