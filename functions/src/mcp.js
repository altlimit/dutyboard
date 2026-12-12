// MCP over streamable HTTP, at POST /mcp.
//
// The same handlers the REST routes call, exposed as tools so an agent runtime can add
// DutyBoard as a server and get `duty_poll` / `duty_claim` / … with no shim in between:
//
//   claude mcp add --transport http dutyboard-<board> \
//     "https://<sub>-fn.altengine.app/board/mcp?agent=alpha" \
//     --header "Authorization: Bearer db_…"
//
// Stateless by design: every request carries its own bearer token, so there is no
// session to keep and nothing to resume. GET (the server→client SSE stream) is answered
// 405, which the transport spec allows for a server with nothing to push.
//
// A tool that fails answers `isError: true` with the message as text rather than a
// JSON-RPC error. The model is the one that has to recover — being told "duty is
// needs_decision, not queued" is what lets it, and a protocol-level error would instead
// look to most clients like the server broke. Two refusals also answer what REST would, as
// `structuredContent.error`: a finish of a duty that waits for its deploy, and a finish fenced off
// because its machine landed more since it was sent, which the daemon between the session and this
// endpoint acts on (docs/design/post-deploy-wait.md). Every other refusal stays the text alone, as
// clients have always had it.

import { HttpError, badRequest, json, readBoundedText } from "./http.js";
import { createNote, listDeliveryChildren, waitDeliveryChildren, listNotes, listDuties, suggestDuty, pollDuties, claimDuty, enqueueDuty, setDutyBlocker, linksDuties, checkpointDuty, completeDuty, failDuty, listThread, getDuty, cancelDuty, listChanges, handoffDuty, addAgentNote, PRIORITIES, STANDARD_PRIORITIES, MAX_DELAY_SECONDS, THREAD_KINDS, MAX_NOTES_PER_DUTY } from "./duties.js";
import { getRoster, submitRoster, LEVELS, RISKS, MAX_CHARTER_CHARS, MAX_ROLES } from "./roster.js";
import { getMemory, writeMemory, MAX_MEMORY_CHARS } from "./memory.js";
import { deleteAttachment, attachToDuty, listAttachments, MAX_BYTES, MAX_INLINE_BYTES } from "./attachments.js";
import { searchDuties } from "./searching.js";
import { createSchedule, deleteSchedule, listSchedules, scheduleHistory, updateSchedule } from "./schedules.js";
import { getProfile, proposeProfile, getRules, submitRules, DEPLOY_METHODS, REPO_DEPLOY_METHODS } from "./profile.js";
import { VERSION } from "./version.js";
import { DELIVERY_GUIDANCE } from "./delivery.js";

import { BOARD_OPERATIONS, linkedBoards, callWithBoardAccess } from "./board-access.js";
import { PROPOSAL_ACTIONS, cardForDuty, chatBoards, chatFilesToDuty, proposeChange } from "./chats.js";

const PROTOCOL_VERSION = "2025-06-18";
const SERVER_INFO = { name: "dutyboard", title: "DutyBoard", version: VERSION };

/**
 * The operating protocol, handed to the model at `initialize`.
 *
 * This is the one place the whole loop can be stated to an agent with no setup on its
 * side — no file to add, no system prompt to edit. Clients that surface server
 * instructions put it in front of the model automatically. Not all of them do, which is
 * why the same protocol is also a file: agent/OPERATING.md in the repo, served at
 * https://www.dutyboard.com/agent.md for anything that would rather be given a URL.
 *
 * Keep it a PROTOCOL, not a tour. Each tool already describes itself in tools/list; what
 * cannot be said there is when to reach for which, and what never to do — the two things
 * an agent gets wrong in ways nobody notices until a board is full of half-finished work.
 */
const INSTRUCTIONS = `DutyBoard holds your work, decisions, and outcomes across sessions. Synchronise at every boundary; manage local edits, tests, and commands yourself.

LOOP
Call duty_poll first. If an active duty is yours, resume it from its brief and checkpoint. Otherwise duty_claim the top runnable duty (do not shop the queue). Daemon-started sessions instead follow their assigned-duty prompt and stop when their duty completes, hands off, or parks.

LINKED BOARDS
Discover directional grants with board_links and invoke allowed tools with board_call (project_id, operation, arguments). Read target rules before filing or changing work. Links are non-transitive and never switch workspaces or MCP credentials. Use duty_list (with cursor) for any lane and stable external_ref for cross-board filings.

REVIEWING NOTES
Notes live outside the runnable queue (note_list / duty_list status note). During a note_review duty, read all source_note_ids, files, threads, and existing suggestions (following suggestions_cursor via duty_get). Call duty_suggest with source_note_ids (1–50) and stable external_ref; every proposal waits in Needs you until a person approves it. Never implement or schedule proposed work during a review.

RUNNER SELECTION
board_profile exposes runner.use_machine_defaults (machine order) or runner.options (board override). The daemon handles fallback on usage limits, keeping the duty and workspace. Owners manage catalogs, priorities, and Retry now (Refresh models / Check again do not clear cooldowns).

THE TEAM
On a teamed board, claimed duties include 'roster' (your 'role' + 'charter', 'team', 'handoff', 'risk'). Work only your role. duty_handoff passes the SAME duty (thread, files, workspace) to another role, then stop. A role marked 'reviewed' never lands or completes its own work — hand it to a reviewer ('reviews'). 'intake' routes new duties first; set 'risk' (low/normal/high) when routing or planning, and raise it for sensitive work. ${DELIVERY_GUIDANCE} board_roster reads the team.

THE TEAM'S MEMORY
Read durable project context from 'memory' or board_memory. Before finishing, curate and write back the full text with board_memory_write and based_on (never secrets or duty-only details).

DISCOVERED WORK & QUESTIONS
Do not widen your duty. Blocking work: duty_enqueue with priority 'immediate_blocker' and spawned_by your duty; if that work is already a duty, duty_set_blocker (duty_id yours, blocked_by it) instead. Work that does not block it — leave a note with note_add; a person decides later. Only use 'next'/'backlog' when asked.
Ambiguities, irreversible choices, or missing credentials: duty_checkpoint with set_status 'needs_decision', concrete question, and suggested_options, then poll another duty (or stop in daemon mode). Only a person can resolve questions.

FINISHING & REOPENED WORK
Verify, then duty_complete with a concrete markdown outcome_summary (lead with one sentence, then short bullets; no headings or preamble). Use duty_fail only when genuinely undoable. For a 'reopened' duty, read 'note', 'previous_outcome', and duty_thread before rewriting. Check duty_search before rebuilding familiar work and duty_attachments when files exist.

PROJECT & SCHEDULES
Follow board_rules and board_profile. Drafts via board_rules_submit / board_roster_submit wait for a person; setup uses board_profile_propose. For recurring work use duty_schedule_create (cron, ≥15m apart; check command when mostly idle). For one-time follow-ups use duty_enqueue priority 'delayed' with delay_seconds (1..31536000) and distinct external_ref. Never poll or sleep waiting in a session.`;

/** For a `submit` token — software outside the board, filing work and following it. Not the
 *  protocol above: it works nothing, so nearly all of that would be instructions it cannot follow. */
const delaySchema = { type: "integer", minimum: 1, maximum: MAX_DELAY_SECONDS, description: "With delayed only: seconds until eligible (1–31536000)." };

const SUBMIT_INSTRUCTIONS = `Files work on DutyBoard and tracks it. Use duty_enqueue with a self-contained brief and stable external_ref (deduplicates retries), duty_get/duty_changes to track status and outcome_summary, duty_attach for inputs, and duty_cancel before work starts.`;

const s = (description, extra = {}) => ({ type: "string", description, ...extra });
const reportSchema = { type: "boolean", description: "True for report-only duties (findings in outcome_summary + attachments, no project changes)." };
const onePrSchema = { type: "boolean", description: "PR boards: all runs share one open pull request." };

const dutyOptionsSchema = {
  type: ["array", "null"], minItems: 1, maxItems: 30,
  description: "Optional ordered agent/model/effort override (null inherits board defaults; enabled combinations only).",
  items: { type: "object", properties: {
    agent: s("Agent CLI.", { enum: ["claude-code", "codex", "cursor", "antigravity"] }),
    model: s("Enabled model id (empty = CLI default)."),
    effort: s("Enabled effort (empty = CLI default)."),
  }, required: ["agent"] },
};

const TOOLS = [
  {
    name: "board_links", title: "Boards this board can access",
    description: "List outgoing board grants (project_id, READ/WRITE/FULL level, allowed operations). Directional, non-transitive.",
    inputSchema: { type: "object", properties: {} }, handler: linkedBoards,
  },
  {
    name: "board_call", title: "Use a linked board",
    description: "Run an allowed agent tool on a linked board (from board_links). Pass target project_id, operation, and target-board arguments. Never switches local workspace or bypasses human approvals.",
    inputSchema: { type: "object", properties: {
      project_id: s("Target board id from board_links."), operation: s("Tool name.", { enum: Object.keys(BOARD_OPERATIONS) }),
      arguments: { type: "object", description: "Target tool arguments." },
      agent_id: s("Source-board agent id."),
      source_duty_id: s("Active source duty id for provenance."),
    }, required: ["project_id", "operation"] }, handler: callLinkedBoard,
  },
  {
    name: "duty_list", title: "Read duties and notes",
    description: "List a page of duties or notes without claiming (status 'note' for Notes, 'needs_decision' for Needs you). Follow cursor until null.",
    inputSchema: { type: "object", properties: {
      status: s("Lane or any.", { enum: ["any", "note", "queued", "active", "needs_decision", "blocked", "done", "failed"] }),
      limit: { type: "integer", minimum: 1, maximum: 50 }, cursor: s("Previous page cursor."),
    } }, handler: listDuties,
  },
  {
    name: "duty_attachment_delete", title: "Remove an attachment",
    description: "Delete an attachment on this board.",
    inputSchema: { type: "object", properties: { attachment_id: s("Attachment id.") }, required: ["attachment_id"] }, handler: deleteAttachment,
  },
  {
    name: "note_add", title: "Leave a note for later",
    description: `While holding a duty: leave a non-blocking note on Notes (what you saw, where, why). A note runs nothing — none is worked until a person approves it. At most ${MAX_NOTES_PER_DUTY} per duty; same title updates existing.`,
    inputSchema: { type: "object", properties: {
      title: s("Short topic."),
      brief: s("What you saw, where, and why (markdown)."),
      agent_id: s("Agent id."),
    }, required: ["title", "brief"] }, handler: addAgentNote,
  },
  {
    name: "note_list", title: "Read the board's notes",
    description: "List a page of Notes with has_suggestions and active review info. Follow cursor until null. Notes are context, not runnable work.",
    inputSchema: { type: "object", properties: { cursor: s("Previous page cursor.") } }, handler: listNotes,
  },
  {
    name: "duty_suggest", title: "Suggest a duty from board notes",
    description: "During note_review: propose work in Needs you for human approval. Read all source_note_ids, threads, files, and existing suggestions first; reuse external_ref on retry. Never implement during review.",
    inputSchema: { type: "object", properties: {
      title: s("Short title."), brief: s("What to do and how to verify."),
      report: reportSchema,
      question: s("Optional approval/clarification question."),
      source_note_ids: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 50, description: "1–50 supporting notes from this review." },
      priority: s("Priority after approval.", { enum: PRIORITIES }),
      delay_seconds: delaySchema,
      external_ref: s("Stable retry id."),
      agent_id: s("Agent id."),
    }, required: ["title", "brief"] }, handler: suggestDuty,
  },
  {
    name: "duty_poll",
    title: "Poll the board",
    description: "Return your held active duty (with unblocked_context / reopened folded in) and top runnable duties.",
    inputSchema: {
      type: "object",
      properties: {
        agent_id: s("Agent id."),
        limit: { type: "integer", description: "Runnable duties to return (1-10, default 3).", minimum: 1, maximum: 10 },
      },
    },
    handler: pollDuties,
  },
  {
    name: "duty_claim",
    title: "Claim a duty",
    description: "Claim one queued duty (max one active per agent) and return its full brief, roster, and context.",
    inputSchema: {
      type: "object",
      properties: {
        duty_id: s("Duty id from duty_poll."),
        agent_id: s("Agent id."),
      },
      required: ["duty_id"],
    },
    handler: claimDuty,
  },
  {
    name: "duty_enqueue",
    title: "Add work you discovered",
    description: `File work. Use 'immediate_blocker' for blockers (parks held duty until done); 'next'/'backlog' only when asked (use note_add for observations); 'delayed' + delay_seconds for one-time follow-ups with distinct external_ref. During note_review creates an approval-required suggestion. ${DELIVERY_GUIDANCE}`,
    inputSchema: {
      type: "object",
      properties: {
        agent_options: dutyOptionsSchema,
        title: s("One-line title."),
        brief: s("Self-contained brief and done criteria."),
        report: reportSchema,
        priority: s("Scheduling priority.", { enum: PRIORITIES, default: "next" }),
        delay_seconds: delaySchema,
        delivery_parent_id: s("Held delivery parent id on this board."),
        spawned_by: s("Parent duty id."),
        source_note_ids: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 50, description: "Note review supporting notes (prefer duty_suggest)." },
        agent_id: s("Agent id."),
        external_ref: s("Stable deduplication id."),
        metadata: { type: "object", description: "Custom JSON metadata (≤2KB)." },
        reserved_for: s("Target machine agent_prefix."),
        role: s("Split piece target role id from board_roster (only when splitting your held duty)."),
      },
      required: ["title", "brief"],
    },
    handler: enqueueDuty,
  },
  {
    name: "duty_handoff",
    title: "Pass this duty to another role",
    description: "Pass your held duty (same thread, files, workspace) to another team role with a brief note, then stop. Set risk (low/normal/high) when routing or planning; any role may raise it. Questions for people use duty_checkpoint instead.",
    inputSchema: {
      type: "object",
      properties: {
        duty_id: s("Held duty id."),
        to_role: s("Target role id."),
        note: s("Brief for next role (markdown): point first, changes/files, checks run, next steps or numbered findings."),
        risk: s("Review depth (low/normal/high); omit to keep current.", { enum: RISKS }),
        agent_id: s("Agent id."),
      },
      required: ["duty_id", "to_role", "note"],
    },
    handler: handoffDuty,
  },
  {
    name: "board_roster",
    title: "The board's team",
    description: "List team roles and settings. Pass role for one charter, or charters: true for all charters.",
    inputSchema: { type: "object", properties: { role: s("Role id for its charter."), charters: { type: "boolean", description: "Include all full charters." } } },
    handler: getRoster,
  },
  {
    name: "board_roster_submit",
    title: "Hand in a drafted team",
    description: `During a roster or retro duty: submit the full team draft (2–${MAX_ROLES} roles, exactly one intake, reviewer if any role is reviewed) for owner approval.`,
    inputSchema: {
      type: "object",
      properties: {
        duty_id: s("Held roster/retro duty id."),
        roles: {
          type: "array",
          minItems: 2,
          maxItems: MAX_ROLES,
          items: {
            type: "object",
            properties: {
              id: s("Lowercase slug, e.g. 'senior-engineer'."),
              name: s("Display name."),
              summary: s("One-sentence role summary."),
              level: s("Model tier (light/standard/senior/principal).", { enum: LEVELS }),
              charter: s(`Role charter markdown (≤${MAX_CHARTER_CHARS} chars).`),
              intake: { type: "boolean", description: "Routes new duties first (exactly one)." },
              plans: { type: "boolean", description: "Produces plans." },
              reviewed: { type: "boolean", description: "Must pass a reviewer." },
              reviews: { type: "boolean", description: "Verifies, lands, and completes work." },
            },
            required: ["id", "name", "summary", "level", "charter"],
          },
        },
        note: s("Optional short rationale for owner."),
        agent_id: s("Agent id."),
      },
      required: ["duty_id", "roles"],
    },
    handler: submitRoster,
  },
  {
    name: "board_memory",
    title: "The team's memory",
    description: `Read curated team memory, version (for based_on), and char count (cap ${MAX_MEMORY_CHARS}).`,
    inputSchema: { type: "object", properties: {} },
    handler: getMemory,
  },
  {
    name: "board_memory_write",
    title: "Update the team's memory",
    description: `While holding a duty: replace team memory whole (≤${MAX_MEMORY_CHARS} chars) with curated durable project knowledge and based_on version. Never secrets or duty-only notes.`,
    inputSchema: {
      type: "object",
      properties: {
        body: s("Full memory markdown (empty clears)."),
        based_on: { type: "integer", description: "Version read from memory." },
        agent_id: s("Agent id."),
      },
      required: ["body", "based_on"],
    },
    handler: writeMemory,
  },
  {
    name: "duty_get",
    title: "Read one duty",
    description: "Read a duty or note (status, brief, source_note_ids, outcome_summary, and for notes: suggestions + suggestions_cursor).",
    inputSchema: {
      type: "object",
      properties: { duty_id: s("Duty or note id."), suggestions_cursor: s("Cursor for next page of note suggestions.") },
      required: ["duty_id"],
    },
    handler: getDuty,
  },
  {
    name: "duty_changes",
    title: "What moved",
    description: "List duties filed by this connection that changed after since (epoch ms); pass next_since for subsequent calls.",
    inputSchema: {
      type: "object",
      properties: {
        since: { type: "number", description: "Epoch ms (default 0).", default: 0 },
        limit: { type: "number", description: "Max items (≤100, default 50).", default: 50 },
      },
    },
    handler: listChanges,
  },
  {
    name: "duty_cancel",
    title: "Take back a duty you filed",
    description: "Cancel an unstarted duty filed by this connection.",
    inputSchema: {
      type: "object",
      properties: {
        duty_id: s("Duty id."),
        reason: s("One-line reason."),
      },
      required: ["duty_id"],
    },
    handler: cancelDuty,
  },
  {
    name: "duty_checkpoint",
    title: "Ask, or record a milestone",
    description: "Post to a duty's thread. Set set_status 'needs_decision' with a concrete question and suggested_options to park for a person and release your hold.",
    inputSchema: {
      type: "object",
      properties: {
        duty_id: s("Duty id."),
        message: s("Specific question or milestone (markdown)."),
        kind: s("Entry kind.", { enum: THREAD_KINDS, default: "note" }),
        suggested_options: { type: "array", items: { type: "string" }, description: "Concrete choices for the human." },
        set_status: s("Optional status transition.", { enum: ["needs_decision", "blocked", "active"] }),
        agent_id: s("Agent id."),
      },
      required: ["duty_id", "message"],
    },
    handler: checkpointDuty,
  },
  {
    name: "duty_set_blocker",
    title: "Make a duty wait for another",
    description:
      "Link two duties already on the board: duty_id moves to blocked and waits for blocked_by, then returns to the front of the queue when that one is done or failed. To say that A blocks B, pass duty_id B and blocked_by A. You must be holding one of the two. When duty_id is the duty you hold, it parks and you are released: stop working it. Any other duty can be made to wait only while nobody is working it. Use this when the work you depend on is already filed; file it with duty_enqueue as 'immediate_blocker' when it is not. Both must be work duties: a note review links nothing. Refused for a blocker that is already finished or already has 20 duties waiting for it, a link that would make duties wait for each other, a duty on another board, and delivery group members. A person moving the waiting duty to another status ends the link.",
    inputSchema: {
      type: "object",
      properties: {
        duty_id: s("The duty that waits."),
        blocked_by: s("The duty it waits for, on the same board."),
        reason: s("Why it has to wait, in a line. Kept on the waiting duty's thread."),
        agent_id: s("Which agent you are. Defaults to the id configured on this connection."),
      },
      required: ["duty_id", "blocked_by"],
    },
    handler: setDutyBlocker,
  },
  {
    name: "duty_children",
    title: "Read a delivery group",
    description: "Read a delivery parent, counts, and a page of children (follow cursor).",
    inputSchema: { type: "object", properties: {
      duty_id: s("Delivery parent or child id."),
      limit: { type: "integer", minimum: 1, maximum: 50, default: 20 },
      cursor: s("Previous page cursor."),
    }, required: ["duty_id"] },
    handler: listDeliveryChildren,
  },
  {
    name: "duty_wait_children",
    title: "Wait for delivery children",
    description: `Park held delivery parent until children finish (stays active if already ready); commit first, then stop. ${DELIVERY_GUIDANCE}`,
    inputSchema: { type: "object", properties: {
      duty_id: s("Held delivery parent id."),
      message: s("Thread checkpoint message."),
      agent_id: s("Agent id."),
    }, required: ["duty_id", "message"] },
    handler: waitDeliveryChildren,
  },
  {
    name: "duty_complete",
    title: "Finish a duty",
    description: `Mark duty done with permanent outcome_summary (unblocks any parent; refused once if unread human notes exist). ${DELIVERY_GUIDANCE}`,
    inputSchema: {
      type: "object",
      properties: {
        duty_id: s("Duty id."),
        outcome_summary: s("What changed and where (markdown)."),
        report: { type: "boolean", description: "True when outcome_summary and attachments are findings people should read; it then waits unread on the board. Kept through a deploy hold." },
        agent_id: s("Agent id."),
      },
      required: ["duty_id", "outcome_summary"],
    },
    handler: completeDuty,
  },
  {
    name: "duty_fail",
    title: "Give up on a duty",
    description: "Mark duty failed only when genuinely undoable (use duty_checkpoint needs_decision if a person can unblock).",
    inputSchema: {
      type: "object",
      properties: {
        duty_id: s("Duty id."),
        reason: s("Why it cannot be done."),
        agent_id: s("Agent id."),
      },
      required: ["duty_id", "reason"],
    },
    handler: failDuty,
  },
  {
    name: "duty_thread",
    title: "Read a duty's decision log",
    description: "Read a duty's thread oldest first (questions, resolutions, checkpoints).",
    inputSchema: {
      type: "object",
      properties: {
        duty_id: s("Duty id."),
        limit: { type: "integer", description: "Max entries (1-100, default 20).", minimum: 1, maximum: 100 },
      },
      required: ["duty_id"],
    },
    handler: listThread,
  },
  {
    name: "duty_search",
    title: "Search finished work",
    description: "Search finished duties (title, brief, outcome_summary) using search syntax (words, \"phrase\", ~stem, title:word, AND/OR, -term).",
    inputSchema: {
      type: "object",
      properties: {
        query: s("Search query."),
        project_id: s("Board id (defaults to token board)."),
        status: s("Filter status.", { enum: ["done", "failed", "any"], default: "done" }),
        limit: { type: "integer", description: "Max results (1-25, default 10).", minimum: 1, maximum: 25 },
        cursor: s("Pagination cursor."),
      },
      required: ["query"],
    },
    handler: searchDuties,
  },
  {
    name: "duty_attachments",
    title: "Read the files on a duty",
    description: "List duty attachments with short-lived signed download URLs.",
    inputSchema: {
      type: "object",
      properties: { duty_id: s("Duty id.") },
      required: ["duty_id"],
    },
    handler: listAttachments,
  },
  {
    name: "duty_attach",
    title: "Attach a file to a duty",
    description: `Attach evidence to a duty: pass size (≤${MAX_BYTES / 1048576}MB) for a signed PUT upload_url, or content_base64 (≤${MAX_INLINE_BYTES / 1048576}MB) inline.`,
    inputSchema: {
      type: "object",
      properties: {
        duty_id: s("Duty id."),
        name: s("Filename, e.g. 'error.png'."),
        size: { type: "integer", description: "Exact byte size for PUT upload_url.", minimum: 1 },
        content_base64: s("Inline base64 file (small files only)."),
        content_type: s("MIME type."),
        agent_id: s("Agent id."),
      },
      required: ["duty_id", "name"],
    },
    handler: attachToDuty,
  },
  {
    name: "board_profile",
    title: "What this project is",
    description: "Read board profile (repo, stack, toolchain, test_command, deploy, worktree, secret names), runner config (use_machine_defaults / options), and rules_version.",
    inputSchema: { type: "object", properties: {} },
    handler: getProfile,
  },
  {
    name: "board_profile_propose",
    title: "Record what setup found",
    description: "During an active setup duty: record toolchain, test_command, deploy, worktree, and extra repos.",
    inputSchema: {
      type: "object",
      properties: {
        duty_id: s("Held setup duty id."),
        toolchain: {
          type: "array",
          description: "Required tools ({name, version, why}).",
          items: { type: "object", properties: { name: s("Name."), version: s("Version."), why: s("Reason.") }, required: ["name"] },
        },
        test_command: s("Full test suite command from repo root."),
        deploy: {
          type: "object",
          description: "Deploy config.",
          properties: {
            method: s("Deploy method.", { enum: DEPLOY_METHODS }),
            workflows: { type: "array", items: { type: "string" }, description: "CI workflow files (≤5, primary first)." },
            workflow: s("Legacy single-workflow form."),
            branch: s("Deploy branch if non-default."),
            command: s("Deploy shell command."),
            altengine_targets: {
              type: "array",
              description: "Allowed altengine targets.",
              items: { type: "object", properties: { kind: s("Target kind.", { enum: ["static", "functions"] }), instance: s("Instance name.") }, required: ["kind", "instance"] },
            },
            secrets: { type: "array", items: { type: "string" }, description: "Declared board secret names needed by deploy command." },
          },
        },
        worktree: {
          type: "object",
          description: "Worktree prep config (relative paths).",
          properties: {
            prep: s("Prep command, e.g. 'npm ci'."),
            prep_inputs: { type: "array", items: { type: "string" }, description: "Files triggering re-prep." },
            cache: { type: "array", items: { type: "string" }, description: "Ignored dirs to cache." },
            copy: { type: "array", items: { type: "string" }, description: "Untracked files to copy from local/." },
          },
        },
        repos: {
          type: "array",
          description: "Setup config for extra board repos by name.",
          items: {
            type: "object",
            properties: {
              name: s("Repo name."),
              test_command: s("Repo test command."),
              worktree: { type: "object", description: "Repo worktree config (prep/prep_inputs/cache/copy)." },
              deploy: {
                type: "object",
                description: "Repo deploy config.",
                properties: {
                  method: s("Deploy method.", { enum: REPO_DEPLOY_METHODS }),
                  workflows: { type: "array", items: { type: "string" }, description: "CI workflow files (≤5)." },
                  command: s("Deploy command."),
                },
              },
            },
            required: ["name"],
          },
        },
        agent_id: s("Agent id."),
      },
      required: ["duty_id"],
    },
    handler: proposeProfile,
  },
  {
    name: "board_rules",
    title: "The project's rules",
    description: "Read board rules in force (markdown) and whether a pending draft exists (has_draft).",
    inputSchema: { type: "object", properties: {} },
    handler: getRules,
  },
  {
    name: "board_rules_submit",
    title: "Hand in proposed rules",
    description: "While holding a rules duty, retro duty, or any duty where a person asked for a rules change (not a note review): submit the whole rules markdown as a draft for owner approval (replaces any draft already waiting).",
    inputSchema: {
      type: "object",
      properties: {
        duty_id: s("The duty you are holding."),
        body: s("Full rules markdown."),
        agent_id: s("Agent id."),
      },
      required: ["duty_id", "body"],
    },
    handler: submitRules,
  },
  {
    name: "duty_schedule_list",
    title: "Recurring duties on this board",
    description: "List recurring schedules on this board.",
    inputSchema: { type: "object", properties: {} },
    handler: listSchedules,
  },
  {
    name: "duty_schedule_create",
    title: "Make a duty recur",
    description: "While holding a duty: create a recurring cron schedule (board TZ, ≥15m apart; optional check command using $DUTYBOARD_STATE_DIR). Propose first if nobody asked.",
    inputSchema: {
      type: "object",
      properties: {
        agent_options: dutyOptionsSchema,
        title: s("Duty title."),
        brief: s("Self-contained recurring brief."),
        report: reportSchema,
        cron: s("5-field cron expression."),
        priority: s("Priority.", { enum: STANDARD_PRIORITIES, default: "next" }),
        reserved_for: s("Machine agent_prefix."),
        expire_after_days: { type: "integer", minimum: 0, maximum: 365, description: "Days after done before expiry (0 keeps)." },
        one_pr: onePrSchema,
        check: s("Optional pre-wake shell check (exit 0 + empty stdout skips run; $DUTYBOARD_STATE_DIR persists)."),
        agent_id: s("Agent id."),
      },
      required: ["title", "brief", "cron"],
    },
    handler: createSchedule,
  },
  {
    name: "duty_schedule_history",
    title: "What a recurring duty has filed",
    description: "List duties filed by a schedule, newest first (follow next_cursor).",
    inputSchema: {
      type: "object",
      properties: {
        schedule_id: s("Schedule id."),
        limit: { type: "integer", description: "Max items (1-50, default 10).", minimum: 1, maximum: 50 },
        cursor: s("Previous next_cursor."),
      },
      required: ["schedule_id"],
    },
    handler: scheduleHistory,
  },
  {
    name: "duty_schedule_update",
    title: "Change or pause a recurring duty",
    description: "While holding a duty: update or pause (enabled: false) a recurring schedule.",
    inputSchema: {
      type: "object",
      properties: {
        agent_options: dutyOptionsSchema,
        schedule_id: s("Schedule id."),
        title: s("New title."),
        brief: s("New brief."),
        report: reportSchema,
        cron: s("New 5-field cron."),
        priority: s("Priority.", { enum: STANDARD_PRIORITIES }),
        enabled: { type: "boolean", description: "Enable or pause schedule." },
        expire_after_days: { type: "integer", minimum: 0, maximum: 365, description: "Days after done before expiry (0 keeps)." },
        one_pr: onePrSchema,
        check: s("Pre-wake check command (empty clears)."),
        agent_id: s("Agent id."),
      },
      required: ["schedule_id"],
    },
    handler: updateSchedule,
  },
  {
    name: "duty_schedule_delete",
    title: "Stop a recurring duty",
    description: "While holding a duty: delete a recurring schedule (ask first if a person created it).",
    inputSchema: {
      type: "object",
      properties: {
        schedule_id: s("Schedule id."),
        agent_id: s("Agent id."),
      },
      required: ["schedule_id"],
    },
    handler: deleteSchedule,
  },
];

const BY_NAME = new Map(TOOLS.map((t) => [t.name, t]));

/** What a `submit` token's connection has — the same set as its REST routes (index.js). */
const SUBMIT_TOOLS = new Set(["duty_enqueue", "duty_get", "duty_changes", "duty_cancel", "duty_thread", "duty_attach", "duty_attachments"]);

/** Fields a submit token's tools leave out: it holds no duty, so there is no agent_id or
 *  spawned_by for it to fill in. */
const SUBMIT_HIDDEN_FIELDS = new Set(["agent_id", "spawned_by", "delivery_parent_id"]);

/**
 * A chat's tools (docs/design/chats.md): the person it is talking with acts through them, on the boards
 * the chat reaches, so each takes the board it is about. Reading, filing a duty and leaving a note —
 * nothing that changes or removes work already on a board.
 */
const CHAT_INSTRUCTIONS = `You are talking with a person, not working a duty. Answer from what you find: read the boards (chat_boards first) and the repository folders you were given before answering. You cannot change a project: its changes are duties. File one with duty_enqueue only when the person asks for it — a self-contained brief with done criteria — and give its duty_id. note_add leaves a note for later. To change or remove what is already on a board, chat_propose it: the person approves it on a card.`;
const CHAT_HIDDEN_FIELDS = new Set(["agent_id", "spawned_by", "delivery_parent_id", "source_note_ids", "role", "reserved_for", "project_id"]);
const boardArg = s("Board id from chat_boards.");
function forChat(name, { board = true, ...over } = {}) {
  const tool = BY_NAME.get(name);
  const props = Object.fromEntries(Object.entries(tool.inputSchema.properties || {}).filter(([k]) => !CHAT_HIDDEN_FIELDS.has(k)));
  const required = (tool.inputSchema.required || []).filter((k) => Object.hasOwn(props, k));
  return {
    ...tool,
    ...over,
    inputSchema: { type: "object", properties: board ? { project_id: boardArg, ...props } : props, required: board ? ["project_id", ...required] : required },
  };
}
const withProps = (tool, props) => ({ ...tool, inputSchema: { ...tool.inputSchema, properties: { ...tool.inputSchema.properties, ...props } } });
const CHAT_TOOLS = new Map([
  {
    name: "chat_boards", title: "Boards this chat reaches",
    description: "The boards you can read and file duties on here (project_id, name, role, description, repo_url).",
    inputSchema: { type: "object", properties: {} }, handler: chatBoards,
  },
  ...["duty_list", "duty_search", "note_list", "board_memory", "board_profile", "board_rules", "board_roster", "duty_schedule_list"].map((n) => forChat(n)),
  ...["duty_get", "duty_thread", "duty_attachments"].map((n) => forChat(n, { board: false })),
  withProps(forChat("duty_enqueue", {
    title: "File a duty",
    description: "File a duty on a board in the person's name, when they ask for it. Self-contained brief and done criteria; 'delayed' + delay_seconds for a one-time follow-up; stable external_ref.",
    handler: async (ctx, args) => {
      const { file_ids: fileIds, ...rest } = args;
      const filed = await enqueueDuty(ctx, rest);
      await cardForDuty(ctx, filed, rest);
      return fileIds?.length ? { ...filed, files: await chatFilesToDuty(ctx, filed.duty_id, fileIds) } : filed;
    },
  }), { file_ids: { type: "array", items: { type: "string" }, description: "file_id of the person's chat files to attach." } }),
  {
    name: "chat_attach", title: "Attach the chat's files to a duty",
    description: "Attach files of this chat (file_id from a message, or one you shared) to a duty on a board this chat reaches.",
    inputSchema: {
      type: "object",
      properties: { duty_id: s("Duty id."), file_ids: { type: "array", items: { type: "string" }, description: "file_id of each." } },
      required: ["duty_id", "file_ids"],
    },
    handler: (ctx, args) => chatFilesToDuty(ctx, args.duty_id, args.file_ids),
  },
  {
    name: "chat_share", title: "Share a file you made with the person",
    description: "Share a file from your own folder: it shows on your answer, and chat_attach can put it on a duty. Returns its file_id.",
    inputSchema: { type: "object", properties: { path: s("Its path, in your folder.") }, required: ["path"] },
    // The machine answers this one, from the file on its disk; one that does not cannot share.
    handler: () => { throw badRequest("this machine's dutyboard cannot share files yet — update it"); },
  },
  {
    name: "chat_propose", title: "Propose a change for the person to approve",
    description: "Put an approve card in the chat for a change to what is on a board; it runs as the person when they approve it. Returns at once; their decision comes with their next message. args by action: duty_cancel {duty_id, reason} · duty_reopen {duty_id, note} · duty_update {duty_id, title?, brief?, priority?} · duty_delete {duty_id} · schedule_create {title, brief, cron, priority?} · schedule_update {schedule_id, title?, brief?, cron?, priority?, enabled?} · schedule_delete {schedule_id} · memory_write {body, based_on} (the whole memory).",
    inputSchema: {
      type: "object",
      properties: {
        project_id: boardArg,
        action: s("What to do.", { enum: PROPOSAL_ACTIONS }),
        args: { type: "object", description: "The action's fields." },
        summary: s("One line the person reads on the card."),
      },
      required: ["project_id", "action", "args", "summary"],
    },
    handler: proposeChange,
  },
  forChat("note_add", {
    title: "Leave a note",
    description: "Leave a note on a board's Notes in the person's name: an idea or finding for later. A note runs nothing.",
    handler: createNote,
  }),
].map((t) => [t.name, t]));

const isChat = (ctx) => !!ctx.caller.chat;
/** What a tool is called with. A chat's, only the fields its schema names: one it hides (agent_id,
 *  spawned_by…) would otherwise still reach the handler, and act on a duty some agent holds. */
function toolArguments(ctx, tool, args) {
  const given = args && typeof args === "object" && !Array.isArray(args) ? args : {};
  if (!isChat(ctx)) return given;
  return Object.fromEntries(Object.entries(given).filter(([k]) => Object.hasOwn(tool.inputSchema.properties, k)));
}
const allowedTool = (ctx, name) => (isChat(ctx) ? CHAT_TOOLS.has(name) : ctx.caller.scope !== "submit" || SUBMIT_TOOLS.has(name));
const toolNamed = (ctx, name) => (isChat(ctx) ? CHAT_TOOLS.get(name) : BY_NAME.get(name));

async function listing(ctx) {
  if (isChat(ctx)) return [...CHAT_TOOLS.values()].map(({ name, title, description, inputSchema }) => ({ name, title, description, inputSchema }));
  const submit = ctx.caller.scope === "submit";
  // Not offered through a daemon that would pass it to its sessions unguarded (see `linksDuties`).
  const links = submit || await linksDuties(ctx);
  return TOOLS.filter((t) => allowedTool(ctx, t.name) && (links || t.name !== "duty_set_blocker")).map(({ name, title, description, inputSchema }) => {
    if (!submit || !inputSchema.properties) return { name, title, description, inputSchema };
    const properties = Object.fromEntries(Object.entries(inputSchema.properties).filter(([k]) => !SUBMIT_HIDDEN_FIELDS.has(k)));
    return { name, title, description, inputSchema: { ...inputSchema, properties } };
  });
}

const rpcOk = (id, result) => ({ jsonrpc: "2.0", id, result });
const rpcErr = (id, code, message) => ({ jsonrpc: "2.0", id, error: { code, message } });

/** Handle one JSON-RPC message. Returns null for a notification (nothing to answer). */
async function dispatch(ctx, msg) {
  if (!msg || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
    return rpcErr(msg && msg.id != null ? msg.id : null, -32600, "invalid request");
  }
  const { id, method, params } = msg;
  const isNotification = id === undefined || id === null;

  switch (method) {
    case "initialize":
      return rpcOk(id, {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
        instructions: isChat(ctx) ? CHAT_INSTRUCTIONS : ctx.caller.scope === "submit" ? SUBMIT_INSTRUCTIONS : INSTRUCTIONS,
      });
    case "notifications/initialized":
    case "notifications/cancelled":
      return null;
    case "ping":
      return isNotification ? null : rpcOk(id, {});
    case "tools/list":
      return rpcOk(id, { tools: await listing(ctx) });
    case "tools/call": {
      const name = params && params.name;
      const tool = allowedTool(ctx, name) ? toolNamed(ctx, name) : null;
      if (!tool) return rpcErr(id, -32602, `unknown tool '${name}'`);
      try {
        const result = await tool.handler(ctx, toolArguments(ctx, tool, params && params.arguments));
        return rpcOk(id, {
          content: [{ type: "text", text: JSON.stringify(result) }],
          structuredContent: result,
        });
      } catch (err) {
        const message = err instanceof HttpError ? `${err.code}: ${err.message}` : "internal error";
        if (!(err instanceof HttpError)) console.log("mcp tool failed:", name, err && err.stack);
        const refusal = err instanceof HttpError && (err.details?.reason === "waiting_for_deploy" || err.details?.reason === "fenced")
          ? { error: { code: err.code, message: err.message, details: err.details } } : null;
        return rpcOk(id, { content: [{ type: "text", text: message }], isError: true, ...(refusal ? { structuredContent: refusal } : {}) });
      }
    }
    default:
      return isNotification ? null : rpcErr(id, -32601, `method '${method}' not found`);
  }
}

/** Same authorized gateway for MCP and REST; nested calls are never permitted. */
export async function callLinkedBoard(ctx, body) {
  const tool = BOARD_OPERATIONS[body.operation] && BY_NAME.get(body.operation);
  if (!tool) throw badRequest("that operation is not available through a board link");
  return callWithBoardAccess(ctx, body, tool.handler);
}

export async function handleMcp(ctx, request, maxBody) {
  if (request.method === "GET") {
    // No server-initiated messages, so there is no stream to open.
    return new Response("this MCP endpoint is POST-only", { status: 405, headers: { allow: "POST" } });
  }
  // Bounded. This used to be a bare request.text(), which was a hole straight through the
  // body limit on the door most of this API's traffic arrives at. Too large throws an
  // HttpError and comes back as a 413 rather than a JSON-RPC error, because a body that was
  // never read is not a message that can carry an id to answer.
  const text = await readBoundedText(request, maxBody);
  let msg;
  try {
    msg = JSON.parse(text);
  } catch {
    return json(rpcErr(null, -32700, "parse error"), 200);
  }

  if (Array.isArray(msg)) {
    const out = [];
    for (const m of msg) {
      const r = await dispatch(ctx, m);
      if (r) out.push(r);
    }
    return out.length ? json(out) : new Response(null, { status: 202 });
  }

  const res = await dispatch(ctx, msg);
  return res ? json(res) : new Response(null, { status: 202 });
}
