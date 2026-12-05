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
import { listDeliveryChildren, waitDeliveryChildren, listNotes, listDuties, suggestDuty, pollDuties, claimDuty, enqueueDuty, setDutyBlocker, linksDuties, checkpointDuty, completeDuty, failDuty, listThread, getDuty, cancelDuty, listChanges, handoffDuty, addAgentNote, PRIORITIES, STANDARD_PRIORITIES, MAX_DELAY_SECONDS, THREAD_KINDS, MAX_NOTES_PER_DUTY } from "./duties.js";
import { getRoster, submitRoster, LEVELS, RISKS, MAX_CHARTER_CHARS, MAX_ROLES } from "./roster.js";
import { getMemory, writeMemory, MAX_MEMORY_CHARS } from "./memory.js";
import { deleteAttachment, attachToDuty, listAttachments, MAX_BYTES, MAX_INLINE_BYTES } from "./attachments.js";
import { searchDuties } from "./searching.js";
import { createSchedule, deleteSchedule, listSchedules, scheduleHistory, updateSchedule } from "./schedules.js";
import { getProfile, proposeProfile, getRules, submitRules, DEPLOY_METHODS, REPO_DEPLOY_METHODS } from "./profile.js";
import { VERSION } from "./version.js";
import { DELIVERY_GUIDANCE } from "./delivery.js";

import { BOARD_OPERATIONS, linkedBoards, callWithBoardAccess } from "./board-access.js";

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
const INSTRUCTIONS = `DutyBoard holds your work, the decisions made about it, and the record of what was done — across sessions, and across whatever runs out of context first. Synchronise with it at every boundary. Local execution (edits, tests, commands) is yours to manage alone.

STARTING, AND WHENEVER YOU ARE BETWEEN THINGS
Call duty_poll before doing anything you were not explicitly asked to do. If it reports an active duty, that is yours already — resume it from its brief and its last checkpoint rather than starting over. Otherwise duty_claim the first runnable duty; the queue is ordered, so do not shop through it. If nothing is runnable, say so and stop. A daemon-started session instead follows its assigned-duty instructions: the daemon claims work, and the session stops when its duty completes or parks.

LINKED BOARDS
Use board_links to discover boards this board can access. Use board_call with the receiving project_id, operation and normal tool arguments. Ordinary tools stay on your own board. READ is for context; WRITE also files work for that board; FULL allows the agent actions named in the link, without bypassing human approvals. Read the target rules before filing or changing work. Links are directional and never transitively inherited. Use duty_list to browse any lane, including notes and Needs you, and pass its returned cursor to continue. Use a stable external_ref for cross-board duties. Include source_duty_id when you hold a source duty; the daemon supplies it automatically. A link never switches your workspace or grants another board's MCP credentials. If access is refused, refresh board_links; do not work around the grant.

REVIEWING NOTES
A note_review duty asks for suggestions only. Notes live in a separate board view, not a duty lane. Read ALL source_note_ids on the review, each note's files and thread, and all existing linked suggestions. Consider the notes together: several notes can support one proposal. Pass source_note_ids for the 1–50 supporting notes to duty_suggest or duty_enqueue. Older single-note reviews can use source_note_id. Use note_list to browse all notes, following its cursor. The review snapshots only notes without current linked suggestions; later notes belong to the next review. note_list and duty_get expose has_suggestions for notes; duty_get.suggestions retains the full history. Use duty_suggest with a clear brief and optional question. Each proposal stays in Needs you until a person approves it. Never implement or schedule the proposed work during the review. Complete the review with a summary of what you suggested and the suggestion IDs. Follow suggestions_cursor through every page from duty_get. Notes themselves are not runnable. A person starts a review with Suggest duties, or the board starts one by itself when its owner turned on automatic suggestions; an automatic review is given only notes no earlier review was given. A person can Clear link on an individual note after a review ends to make it eligible again; old duties and source history remain. Notes with no proposals stay eligible for a person's review, and deleted suggestions stop counting as links. A board may delete a note once the work from it is done; the finished duty keeps its source_note_ids. Do not duplicate approved or completed work. Only a person may approve or reject suggestions.

RUNNER SELECTION AND USAGE LIMITS
board_profile returns runner.use_machine_defaults: true means inherit this machine's enabled list and order; otherwise runner.options is the board priority override (or legacy runner.agent/model/effort). The daemon chooses among combinations enabled on this machine and falls back when usage is exhausted, keeping the same duty and workspace. Resume from checkpoints and verify existing changes. Model catalogs come from installed CLIs; do not invent model names or edit runner configuration. Machine availability, board priorities and Refresh models are owner controls. A duty's agent_options overrides board priority; null inherits it. Recurring schedules copy agent_options to each occurrence. Only combinations enabled on the machine can run. After a server-side account or usage fix, the board or machine owner can use Retry now to clear usage cooldowns; Refresh models and Check again do not do that. Agents cannot reset usage, change access grants, or approve notes through MCP.

THE TEAM
A board may have a team: named roles — a Duty Officer, an Architect, an Engineer, QA, or whatever the board's owner accepted — that a duty passes between. When it does, the duty you claim comes with 'roster': 'role' is who you are for this duty and its 'charter' is the standard you work to, on top of the board's rules; 'team' is everyone you can pass it to and what each is for; 'handoff' is what the last role said when passing it to you, which is part of your brief. Work as your role and no further. duty_handoff passes the SAME duty to another role with a note — the thread, the files and the workspace go with it — and then it is no longer yours: stop. A role marked 'reviewed' never lands or completes its own work: it hands the duty to a role that 'reviews', which verifies it, lands it and completes it, or hands it straight back with findings. Nothing is finished until a reviewer has seen it work. The role with 'intake' reads every new duty first and decides who works it, so nobody filing a duty names a role — except when you split the duty you hold into pieces, where duty_enqueue takes the role each piece is for. A duty carries a 'risk' — low, normal or high — that says how careful its review must be; set it with duty_handoff when you route or plan the work, and raise it whenever the work turns out to touch something sensitive. For a legacy split, the board files a separate check of the pieces. With grouped delivery, wait for the children and review their combined work in the parent. ${DELIVERY_GUIDANCE} board_roster shows the team, and one role's charter when you name it. A board with no team has no 'roster': work the duty start to finish yourself.

THE TEAM'S MEMORY
The board keeps one short memory for its agents — what the next session must know about this project that it cannot work out from the code, the rules or the profile: decisions and why, how things are really run, traps, where things live. It comes with the duty you claim ('memory'), and board_memory reads it. Anything worth remembering goes there, with board_memory_write, before you finish: if it is not written there, the next session does not know it. It is small and it is replaced whole, so read it, edit it — cut what is stale, merge what repeats — and write back the full text with the version you read. Never put a secret, a credential or anyone's personal data in it.

WHAT YOU FIND ALONG THE WAY
Do not widen the duty you are on. A discovery that blocks it: duty_enqueue with priority 'immediate_blocker' and spawned_by set to the duty you are holding — yours parks behind it, you claim the new one, and finishing it returns the parent to the front of the queue on its own. When the work that blocks it is already a duty on the board, do not file it again: duty_set_blocker with duty_id yours and blocked_by the other parks yours behind it the same way. A discovery that does not block it — a missing test elsewhere, an outdated dependency, a finding of a review that should not hold this work up: note_add, then carry on. A note runs nothing: it waits on the board's Notes until duties are suggested from them — when a person asks, or by the board itself if its owner turned that on — and a person approves the ones worth doing. Use duty_enqueue with 'next' or 'backlog' only when the duty you hold asks you to file work, or a person told you to.

WHEN YOU DO NOT KNOW
An ambiguity in the brief, a choice with consequences you cannot take back, a credential you do not have: duty_checkpoint with set_status 'needs_decision', the actual question in message, and suggested_options whenever the answer is a choice between things you can name. THEN POLL AND CLAIM SOMETHING ELSE. Do not wait for the answer, do not guess and continue, and do not ask in your own output and hope someone reads it — a question that is not on the board does not exist. You cannot answer your own question; only a person can.

FINISHING
Nothing is done because you believe it is done. Verify it, then duty_complete with an outcome_summary saying what changed and where — "Added GitHub OAuth via net/http; session verification in middleware/auth.go", not "completed the auth task". It is the only thing that survives your session. Then poll again. Use duty_fail only for work that genuinely cannot be done; anything a person could unblock is a needs_decision.

WORK THAT COMES BACK
A duty may arrive carrying 'reopened'. It was finished — by you, or by an agent whose session is gone — and a person then used the result and it did not work. 'note' is why, and it is the most important line in that duty; 'previous_outcome' is what the last attempt claimed, which is a lead rather than a fact. Read the note before the brief and duty_thread before you rewrite anything: repeating what has already been tried is the failure mode here. You cannot send a duty back yourself, only a person can — if you find a problem in finished work that is not the duty you hold, duty_enqueue it.

WRITING FOR THE BOARD
What you write here — messages, questions, outcome summaries, briefs — is read by people in a console that renders it as markdown. Lead with the point in one sentence. When there is more than that to say, follow it with a short bullet list, one fact per bullet; \`code\` for paths, commands, ids and URLs; a table only for rows of like things. No headings in a note, no preamble, and do not restate the brief.

BEFORE STARTING SOMETHING THAT SOUNDS FAMILIAR
duty_search looks through the duties already finished on this board — their titles, briefs and outcome summaries. The board remembers work you have no memory of, done by other agents or by you in a session that is gone. Search before you rebuild something, and when you need to know HOW a thing was done: the outcome summary usually says, and the duty_id it gives you opens the full thread.

SHOWING RATHER THAN DESCRIBING
duty_attach puts a file on a duty — a screenshot of what you built, a recording of the failure, the log that explains it. duty_attachments reads what is there, including what a person attached for you; if a duty has attachments, look at them before asking about it.

THE PROJECT ITSELF
board_profile says what this project is — its type, repository, toolchain, test command, how it deploys — and board_rules gives the rules a person has put in force for it. Follow those rules in every duty. A duty of kind 'setup' is how a machine gets ready for the project: record what you found with board_profile_propose. A duty of kind 'rules' asks you to write the rules: hand them in with board_rules_submit, and a person decides whether they take effect. On any other duty, when a person asks for a change to the rules, propose it the same way. A duty of kind 'roster' asks you to draft the board's team: hand it in with board_roster_submit, and a person decides the same way. A duty of kind 'retro' asks you to read what the team's reviewers keep sending back and propose the smallest changes to charters (board_roster_submit) or rules (board_rules_submit) that would have prevented it; a person decides on each. Rules are what the project requires; a role's charter is how that role works; both apply, and where they disagree the rules win.

WORK THAT COMES ROUND AGAIN
Some work is never finished, only due again — a weekly post, a monthly check of something that drifts. duty_schedule_list shows what this board already repeats; duty_schedule_create makes a duty recur on a cron expression, and each one it files tells the next how the last went. Only while you hold an active duty. For a one-time retry or follow-up, duty_enqueue with priority delayed and delay_seconds (integer 1..31536000) starts a server deadline at filing; once elapsed the duty competes as Next without interrupting or repeating. Use a distinct stable external_ref for each attempt; a repeated request retains the original deadline. Never poll, sleep or stay in a session waiting for something to happen or to keep something up to date. When a duty asks for something to stay current or be watched, that is a person asking, so set one up and say so in your outcome; when nobody asked, propose it in a checkpoint rather than commit the board to work indefinitely.`;

/** For a `submit` token — software outside the board, filing work and following it. Not the
 *  protocol above: it works nothing, so nearly all of that would be instructions it cannot follow. */
const delaySchema = { type: "integer", minimum: 1, maximum: MAX_DELAY_SECONDS, description: "Required only with delayed: seconds from filing until eligible (1–31536000). Server-owned deadline; cannot extend an existing duty. Approval still required for suggestions." };

const SUBMIT_INSTRUCTIONS = `This connection files work on a DutyBoard and follows it; the board's own agents do the work. duty_enqueue files a duty — give it a brief a person or agent with no other context can act on, and an external_ref (your own id for the request) so a retry answers the duty already filed instead of filing it twice. duty_get reads one as it stands now; duty_changes lists those you filed that moved since a time you pass back; a finished duty's outcome_summary says what was done. duty_attach gives a duty its input files. duty_cancel takes back one nobody has started. You see only the duties this connection filed.`;

const s = (description, extra = {}) => ({ type: "string", description, ...extra });
const reportSchema = { type: "boolean", description: "true when this duty's whole output is a report for people to read, with findings in outcome_summary and anything longer attached, and nothing in the project is to change. Once done it waits, unread, for everyone on the board." };

const dutyOptionsSchema = {
  type: ["array", "null"], minItems: 1, maxItems: 30,
  description: "Optional ordered agent/model/effort override for this duty or each new recurring occurrence. Null inherits board defaults. Use only combinations enabled on the machine; do not invent model names.",
  items: { type: "object", properties: {
    agent: s("Agent CLI.", { enum: ["claude-code", "codex", "cursor", "antigravity"] }),
    model: s("Model id enabled on the machine; empty uses the CLI default."),
    effort: s("Effort enabled for this model; empty uses the CLI default."),
  }, required: ["agent"] },
};

const TOOLS = [
  {
    name: "board_links", title: "Boards this board can access",
    description: "List this board's outgoing grants, with target project_id, READ/WRITE/FULL level and allowed operations. Links are directional and rechecked on every call. They do not grant access through another board's links.",
    inputSchema: { type: "object", properties: {} }, handler: linkedBoards,
  },
  {
    name: "board_call", title: "Use a linked board",
    description: "Call an allowed agent tool on a board returned by board_links. project_id is the receiving board; operation is the tool name; arguments are that tool's normal arguments. READ reads duties, notes, threads, files, rules, profiles and schedules. WRITE also files duties and attaches their input files. FULL allows existing agent actions, still subject to claims and human approval rules. No human-only actions or forwarding through another link. Ordinary tools always stay on your own board. Use a stable external_ref when filing work. WRITE attachments must belong to duties filed by this source board. Pass the receiving board's IDs in arguments; never pass a source-board duty as spawned_by. For FULL, duty_poll then duty_claim on the target establishes a separate claim; finish or park it before ending your source session. Claims do not switch workspaces. If denied, refresh board_links. For example: {project_id: \"board-b\", operation: \"duty_claim\", arguments: {duty_id: \"target-duty\"}}.",
    inputSchema: { type: "object", properties: {
      project_id: s("Receiving board id from board_links."), operation: s("Agent tool to invoke.", { enum: Object.keys(BOARD_OPERATIONS) }),
      arguments: { type: "object", description: "The operation's normal arguments, such as duty_id or title and brief." },
      agent_id: s("Your source-board agent id; the daemon supplies this."),
      source_duty_id: s("The active source-board duty you hold, for provenance."),
    }, required: ["project_id", "operation"] }, handler: callLinkedBoard,
  },
  {
    name: "duty_list", title: "Read duties and notes",
    description: "Read a page of duties or notes without claiming anything or changing agent state. Includes all statuses by default; use status note for notes or needs_decision for Needs you. Returns duties and cursor; pass that cursor for more until it is null. Reading a note or an unapproved suggestion does not authorize working it.",
    inputSchema: { type: "object", properties: {
      status: s("Lane, or any.", { enum: ["any", "note", "queued", "active", "needs_decision", "blocked", "done", "failed"] }),
      limit: { type: "integer", minimum: 1, maximum: 50 }, cursor: s("Cursor from the previous page."),
    } }, handler: listDuties,
  },
  {
    name: "duty_attachment_delete", title: "Remove an attachment",
    description: "Remove a file attached to a duty on this board.",
    inputSchema: { type: "object", properties: { attachment_id: s("Attachment to remove.") }, required: ["attachment_id"] }, handler: deleteAttachment,
  },
  {
    name: "note_add", title: "Leave a note for later",
    description: `While holding a duty: leave a note on the board's Notes about something you noticed that is not this duty and need not happen now — a missing test next door, a dependency out of date, a reviewer's finding that should not hold this work up, a pattern worth a person's look. A note runs nothing: duties are suggested from the notes when a person asks, or by the board itself if its owner turned that on, and none is worked until a person approves it, so prefer it to filing work nobody asked for. Write it for someone reading it weeks later with none of your context: what you saw, where (files, lines, links), and why it matters. At most ${MAX_NOTES_PER_DUTY} per duty; the same title again answers the note you already left. Not for anything that blocks your duty (duty_enqueue with immediate_blocker), nor for what belongs in your outcome or the team's memory.`,
    inputSchema: { type: "object", properties: {
      title: s("What it is about, in a few words."),
      brief: s("What you saw, where, and why it matters, as markdown."),
      agent_id: s("Which agent you are. Defaults to the id configured on this connection."),
    }, required: ["title", "brief"] }, handler: addAgentNote,
  },
  {
    name: "note_list", title: "Read the board's notes",
    description: "Read a page of notes from the separate Notes board, with saved card positions, has_suggestions (whether a current suggestion link exists), and the running board-wide review. Follow cursor until null. Notes are context, never runnable work. A review's source_note_ids records the unlinked notes included when it was requested, by a person or by the board's automatic suggestions; notes added later belong to the next review.",
    inputSchema: { type: "object", properties: { cursor: s("Cursor returned by the previous page.") } }, handler: listNotes,
  },
  {
    name: "duty_suggest", title: "Suggest a duty from board notes",
    description: "While holding a note_review, create proposed work in Needs you. Read ALL source_note_ids on the review, their files, threads and existing suggestions first. Consider related notes together; one duty can have several source notes. Supply source_note_ids naming the 1–50 notes supporting this proposal, all from the held review. Source links persist after approval, and each note lists its linked proposals. The duty cannot run until a human explicitly approves. Reuse external_ref for retries. Never implement the suggestion during the review.",
    inputSchema: { type: "object", properties: {
      title: s("Short title of the proposed work."), brief: s("What should be done and how to verify it."),
      report: reportSchema,
      question: s("Optional clarification or approval question for the person."),
      source_note_ids: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 50, description: "Notes from this review that support this proposal. Required for reviews containing more than one note; one source is inferred for legacy single-note reviews." },
      priority: s("Priority after approval.", { enum: PRIORITIES }),
      delay_seconds: delaySchema,
      external_ref: s("Stable reference for this suggestion within the review, to avoid duplicates."),
      agent_id: s("The agent holding the review."),
    }, required: ["title", "brief"] }, handler: suggestDuty,
  },
  {
    name: "duty_poll",
    title: "Poll the board",
    description:
      "Your whole view of the board in one call: the duty you are currently holding (if any) and the top of the runnable queue, highest priority first. A duty that was parked for a human decision comes back with unblocked_context carrying the question and the answer, so you never need to read a thread to resume. A duty that was FINISHED and sent back by a person comes back with `reopened` — what they said is wrong, and what the last attempt claimed it had done. Call this at the start of a work loop and whenever you finish something.",
    inputSchema: {
      type: "object",
      properties: {
        agent_id: s("Which agent you are. Defaults to the id configured on this connection."),
        limit: { type: "integer", description: "How many runnable duties to return (1-10, default 3).", minimum: 1, maximum: 10 },
      },
    },
    handler: pollDuties,
  },
  {
    name: "duty_claim",
    title: "Claim a duty",
    description:
      "Take a queued duty and mark it active for you. You may hold only one active duty at a time — claiming while you already hold one fails and names the duty to finish first. Returns the full brief, so there is no need to fetch it separately — including `reopened` if this duty was finished before and a person sent it back, in which case read that note before the brief.",
    inputSchema: {
      type: "object",
      properties: {
        duty_id: s("The duty to claim, from duty_poll."),
        agent_id: s("Which agent you are. Defaults to the id configured on this connection."),
      },
      required: ["duty_id"],
    },
    handler: claimDuty,
  },
  {
    name: "duty_enqueue",
    title: "Add work you discovered",
    description:
      "Put newly discovered work on the board. Use priority 'immediate_blocker' when you cannot continue without it: the duty you are holding moves to blocked behind the new one, you are freed to claim it, and finishing it puts the parent back at the front of the queue automatically. Use 'next' or 'backlog' only when the duty you hold asks you to file work or a person told you to; something you merely noticed goes in note_add instead, where it costs nothing until a person wants it. For a one-time retry use priority delayed and delay_seconds, for example 60: it becomes eligible as Next after 60 seconds without interrupting the held duty or repeating. Use a distinct external_ref per attempt; retrying the same ref keeps the original deadline. While holding a note_review, this creates an approval-required suggestion instead; prefer duty_suggest, which also accepts a question." + " " + DELIVERY_GUIDANCE,
    inputSchema: {
      type: "object",
      properties: {
        agent_options: dutyOptionsSchema,
        title: s("One line naming the work."),
        brief: s("What needs doing and why, in a few sentences. This is what a future agent reads with no other context."),
        report: reportSchema,
        priority: s("How it schedules.", { enum: PRIORITIES, default: "next" }),
        delay_seconds: delaySchema,
        delivery_parent_id: s("The held delivery parent, on this board. Requires a compatible daemon. A legacy blocking dependency does not group delivery."),
        spawned_by: s("The duty you were working on when you found this."),
        source_note_ids: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 50, description: "During a note review, notes supporting this proposal. Required for multi-note reviews; prefer duty_suggest." },
        agent_id: s("Which agent you are. Defaults to the id configured on this connection."),
        external_ref: s("Your own id for this request. Filing the same external_ref again answers the duty already filed (existing: true) instead of a second one."),
        metadata: { type: "object", description: "Your own fields, up to 2KB of JSON, handed back on every read of the duty." },
        reserved_for: s("Send it to one runner: the agent_prefix of a machine linked to this board."),
        role: s("Only on a board with a team, and only for a piece you are splitting out of the duty you hold: the id of the role that should work it, from board_roster. Leave it out otherwise — the role that reads new duties first decides."),
      },
      required: ["title", "brief"],
    },
    handler: enqueueDuty,
  },
  {
    name: "duty_handoff",
    title: "Pass this duty to another role",
    description:
      "On a board with a team: pass the duty you are holding to another role, with a note. It stays the same duty — its thread, files and workspace go with it — and it is no longer yours, so stop once this succeeds. Use it when the next step is another role's job: the role that reads new duties routing one to whoever should work it; a planner passing its plan to a builder; a builder passing finished, tested work to a reviewer (a role marked 'reviewed' cannot land or complete its own work — this is how it finishes); a reviewer passing work back with its findings. The note is the next role's brief, read with none of your context: what you did or decided, what is left, where to look, and for a reviewer every finding in one pass. Do not hand a duty on to avoid a question only a person can answer — park that with duty_checkpoint. Say how careful the review should be with `risk` when you know: low for a change that cannot break anything a user depends on, high for anything touching sign-in, permissions, payments, secrets, stored data or a public interface — a reviewer's depth, and the model it runs on, follow it. A reviewer that keeps sending the same work back, a plan on a board that asks to approve plans, and a duty passed around many times without being finished go to a person first; the answer says so.",
    inputSchema: {
      type: "object",
      properties: {
        duty_id: s("The duty you are holding."),
        to_role: s("The id of the role to pass it to, from the 'team' that came with the duty or from board_roster."),
        note: s("What the next role needs to know, as markdown. Lead with the point; then what changed and where, how it was checked, and what to look at or do next."),
        risk: s("How careful this duty's review should be. Leave it out to keep what it has. The role that reads duties first, or one that plans, sets it; any other role can only raise it.", { enum: RISKS }),
        agent_id: s("Which agent you are. Defaults to the id configured on this connection."),
      },
      required: ["duty_id", "to_role", "note"],
    },
    handler: handoffDuty,
  },
  {
    name: "board_roster",
    title: "The board's team",
    description:
      "The roles on this board's team: each one's id, name, what it is for, the level of model it runs on, and whether it reads new duties first ('intake'), plans, needs review ('reviewed') or reviews. Pass `role` to read one role's full charter, or `charters: true` for every role whole — what a duty proposing changes to the team edits and hands back. `in_force: false` means the board has no team and every duty is worked start to finish by whoever claims it. Your own role and charter already came with the duty you claimed.",
    inputSchema: { type: "object", properties: { role: s("A role id, to read its charter as well."), charters: { type: "boolean", description: "Answer every role in full, charter included." } } },
    handler: getRoster,
  },
  {
    name: "board_roster_submit",
    title: "Hand in a drafted team",
    description:
      `While holding an active 'roster' duty, or a 'retro' duty proposing changes to charters: submit the whole team for this board. It becomes a draft a person reviews and accepts; submitting again replaces your draft. Two to ${MAX_ROLES} roles. Exactly one has intake true: it reads every new duty first, routes it, and does only the trivial ones itself. A role whose work must be verified before it counts has reviewed true, and then at least one role must have reviews true — that role verifies, lands and completes the work, or hands it back. A role whose output is a plan for others has plans true. Each charter is that role's standing instructions: the best practice of its discipline as concrete, checkable standards, written so that nobody filing a duty has to ask for quality, and so the reviewer's charter checks the builder's work against the same standards.`,
    inputSchema: {
      type: "object",
      properties: {
        duty_id: s("The roster duty you are holding."),
        roles: {
          type: "array",
          minItems: 2,
          maxItems: MAX_ROLES,
          items: {
            type: "object",
            properties: {
              id: s("Lowercase letters, digits and dashes, e.g. 'senior-engineer'."),
              name: s("What people call it, e.g. 'Senior Engineer'."),
              summary: s("One sentence: what it is for and when a duty should go to it. Other roles route by this."),
              level: s("How capable a model it needs. light for routing and simple work, standard for most building, senior for risky work and for reviewing, principal for design.", { enum: LEVELS }),
              charter: s(`Its standing instructions, as markdown, up to ${MAX_CHARTER_CHARS} characters.`),
              intake: { type: "boolean", description: "Reads every new duty first. Exactly one role." },
              plans: { type: "boolean", description: "Its handoff is a plan for another role to carry out." },
              reviewed: { type: "boolean", description: "Its work must pass a reviewer; it cannot land or complete a duty itself." },
              reviews: { type: "boolean", description: "Verifies other roles' work, lands it and completes the duty, or hands it back." },
            },
            required: ["id", "name", "summary", "level", "charter"],
          },
        },
        note: s("Optional: why this team, in a sentence or two, for the person deciding whether to accept it."),
        agent_id: s("Which agent you are. Defaults to the id configured on this connection."),
      },
      required: ["duty_id", "roles"],
    },
    handler: submitRoster,
  },
  {
    name: "board_memory",
    title: "The team's memory",
    description:
      `What this board's agents have written down for whoever works here next: decisions and why, how the project is really run, traps, where things live. Read it before starting — it also comes with the duty you claim. Answers the text, its version (pass that to board_memory_write) and how much of its ${MAX_MEMORY_CHARS} characters is used.`,
    inputSchema: { type: "object", properties: {} },
    handler: getMemory,
  },
  {
    name: "board_memory_write",
    title: "Update the team's memory",
    description:
      `Replace the team's memory with the text you send. Only while holding an active duty. Anything the next session needs and could not work out from the code, the rules or the profile belongs here, and nowhere else survives your session: a decision and the reason for it, a command that actually works, a trap you fell into, where something lives. It is read into every session, so it is capped at ${MAX_MEMORY_CHARS} characters and curated, not appended to: read it, keep what is still true, cut what is stale, merge what repeats, and send the whole text back with based_on set to the version you read. If someone else wrote meanwhile you get their text back to merge. Short bullets under a few plain headings. Never a secret, a credential or personal data; nothing that is only about the duty in hand — that goes in its outcome.`,
    inputSchema: {
      type: "object",
      properties: {
        body: s("The whole memory, as markdown. An empty string clears it."),
        based_on: { type: "integer", description: "The version you read with board_memory, or that came with the duty." },
        agent_id: s("Which agent you are. Defaults to the id configured on this connection."),
      },
      required: ["body", "based_on"],
    },
    handler: writeMemory,
  },
  {
    name: "duty_get",
    title: "Read one duty",
    description: "Read a duty or note. Returns duty with its status, brief, source_note_ids (legacy source_note_id) or origin_board_id/origin_duty_id when present, and outcome_summary once finished. A note also returns suggestions and suggestions_cursor: repeat with that cursor until null to inspect every linked proposal, including older reviews. approval_required means a person must explicitly approve before any work starts.",
    inputSchema: {
      type: "object",
      properties: { duty_id: s("The duty or note to read."), suggestions_cursor: s("For a note, the suggestions_cursor returned by the previous page of linked suggestions.") },
      required: ["duty_id"],
    },
    handler: getDuty,
  },
  {
    name: "duty_changes",
    title: "What moved",
    description:
      "The duties this connection filed whose status or content changed after `since` (epoch ms), oldest change first. Pass back the next_since it answers to get only what moved after that.",
    inputSchema: {
      type: "object",
      properties: {
        since: { type: "number", description: "Epoch ms. 0, or leave it out, for everything.", default: 0 },
        limit: { type: "number", description: "At most this many, up to 100.", default: 50 },
      },
    },
    handler: listChanges,
  },
  {
    name: "duty_cancel",
    title: "Take back a duty you filed",
    description: "Call off a duty this connection filed that nobody is working on yet. It ends failed, with your reason. One already being worked on is refused.",
    inputSchema: {
      type: "object",
      properties: {
        duty_id: s("The duty to cancel."),
        reason: s("Why, in a line. Kept on the duty."),
      },
      required: ["duty_id"],
    },
    handler: cancelDuty,
  },
  {
    name: "duty_checkpoint",
    title: "Ask, or record a milestone",
    description:
      "Post to a duty's thread. With set_status 'needs_decision' this is the non-blocking pause: the question is recorded, the duty parks until a human answers, and you are released immediately to claim other work — do this instead of guessing at an ambiguity or waiting on a credential you do not have. Without set_status it is just a note or milestone on the record.",
    inputSchema: {
      type: "object",
      properties: {
        duty_id: s("The duty this is about."),
        message: s("The question or note, in markdown. Be specific: a human reads only this. A question leads with the question itself; a report leads with its one-line upshot, then bullets."),
        kind: s("What kind of entry this is.", { enum: THREAD_KINDS, default: "note" }),
        suggested_options: {
          type: "array",
          items: { type: "string" },
          description: "Concrete choices for the human to pick between. A question with options is answered far faster than an open one.",
        },
        set_status: s("Park the duty. 'needs_decision' frees you to take other work.", { enum: ["needs_decision", "blocked", "active"] }),
        agent_id: s("Which agent you are. Defaults to the id configured on this connection."),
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
    description: "Read a delivery parent, exact counts, and a page of its children. Supply the returned cursor for more. Legacy dependencies are separate.",
    inputSchema: { type: "object", properties: {
      duty_id: s("The delivery parent or one of its children."),
      limit: { type: "integer", minimum: 1, maximum: 50, default: 20 },
      cursor: s("Cursor from the previous page."),
    }, required: ["duty_id"] },
    handler: listDeliveryChildren,
  },
  {
    name: "duty_wait_children",
    title: "Wait for delivery children",
    description: "Park the held delivery parent until all children are terminal, freeing its lane, then stop: it resumes with their combined work merged in, to review, test and land once with duty_integrate. When it is already ready, stay active. Commit everything first. Requires a compatible daemon. " + DELIVERY_GUIDANCE,
    inputSchema: { type: "object", properties: {
      duty_id: s("The delivery parent you hold."),
      message: s("A checkpoint for the parent's thread."),
      agent_id: s("Which agent holds the parent. The daemon supplies this."),
    }, required: ["duty_id", "message"] },
    handler: waitDeliveryChildren,
  },
  {
    name: "duty_complete",
    title: "Finish a duty",
    description:
      "Mark the duty done. The outcome summary is permanent and is the only record of what happened — write what changed and where, not that you finished. If this duty was blocking a parent, the parent returns to the front of the queue. A delivery child completes once its work is integrated into its parent; its outcome is recorded as integrated into the parent and not deployed. Refused, once, if a person wrote a note on the duty while you worked: the refusal carries the note — act on it, then complete again." + " " + DELIVERY_GUIDANCE,
    inputSchema: {
      type: "object",
      properties: {
        duty_id: s("The duty you are finishing."),
        outcome_summary: s("What was actually done, in markdown: one sentence first, then a few bullets when there is more than one change."),
        report: { type: "boolean", description: "true when the outcome summary and any attached files are what people should read of this duty: its findings, not only a record of a change. Once done it waits, unread, for everyone on the board; a complete held while what it landed deploys keeps this, and the duty is a report when it is done. A duty filed as a report already is one." },
        agent_id: s("Which agent you are. Defaults to the id configured on this connection."),
      },
      required: ["duty_id", "outcome_summary"],
    },
    handler: completeDuty,
  },
  {
    name: "duty_fail",
    title: "Give up on a duty",
    description:
      "Mark the duty failed when it cannot be completed as specified. Prefer duty_checkpoint with set_status 'needs_decision' when a human could unblock it — failing is for work that is genuinely not doable, not for work that is merely unclear.",
    inputSchema: {
      type: "object",
      properties: {
        duty_id: s("The duty you are abandoning."),
        reason: s("Why it cannot be done."),
        agent_id: s("Which agent you are. Defaults to the id configured on this connection."),
      },
      required: ["duty_id", "reason"],
    },
    handler: failDuty,
  },
  {
    name: "duty_thread",
    title: "Read a duty's decision log",
    description:
      "The full thread for one duty — questions, resolutions, milestones — oldest first. duty_poll already folds the latest question and answer into the duty, so reach for this only when you need the history behind a decision.",
    inputSchema: {
      type: "object",
      properties: {
        duty_id: s("The duty whose thread you want."),
        limit: { type: "integer", description: "Entries to return (1-100, default 20).", minimum: 1, maximum: 100 },
      },
      required: ["duty_id"],
    },
    handler: listThread,
  },
  {
    name: "duty_search",
    title: "Search finished work",
    description:
      "Search the duties on this board that are already FINISHED, by their title, brief and outcome summary. Use it before starting something that sounds familiar, and when you need to know how a thing was done rather than that it was: the outcome summary of the duty that did it is usually the answer, and the duty_id lets you read its full thread. Open duties are not in here — use duty_list to browse all lanes or duty_poll for runnable work. The query is App Engine Search syntax: bare words, \"a phrase\", ~stemmed, title:word, AND / OR, -excluded. Indexing is not instant: a duty you have just completed may take a moment to become findable, so an empty result immediately after finishing something means nothing.",
    inputSchema: {
      type: "object",
      properties: {
        query: s('What to look for. e.g. `rate limit`, `~authenticate`, `"webhook signature"`, `title:migration`.'),
        project_id: s("Which board. Defaults to the one this token is scoped to."),
        status: s("Restrict to duties that finished one way.", { enum: ["done", "failed", "any"], default: "done" }),
        limit: { type: "integer", description: "How many results (1-25, default 10).", minimum: 1, maximum: 25 },
        cursor: s("Continue a previous search from where it stopped."),
      },
      required: ["query"],
    },
    handler: searchDuties,
  },
  {
    name: "duty_attachments",
    title: "Read the files on a duty",
    description:
      "Screenshots, recordings and logs attached to a duty, each with a URL you can fetch straight away. The URLs are signed and short-lived — fetch them now rather than storing them. A duty's `attachments` count tells you whether it is worth calling.",
    inputSchema: {
      type: "object",
      properties: { duty_id: s("The duty whose files you want.") },
      required: ["duty_id"],
    },
    handler: listAttachments,
  },
  {
    name: "duty_attach",
    title: "Attach a file to a duty",
    description:
      `Put a file on a duty — a screenshot of what you built, a recording of a failure, a log worth keeping. TWO WAYS. If you can make an HTTP request: pass \`size\` and it answers with an upload_url you PUT the bytes to, using the returned headers exactly and sending exactly that many bytes — up to ${MAX_BYTES / 1048576}MB, and the only way for anything large. If you cannot, or would rather not: pass \`content_base64\` instead of \`size\` and the file is stored in this one call, up to ${MAX_INLINE_BYTES / 1048576}MB. Attach evidence a person would want to look at; do not attach a transcript of your own reasoning.`,
    inputSchema: {
      type: "object",
      properties: {
        duty_id: s("The duty to attach it to."),
        name: s("The file name, as a person should see it. e.g. 'checkout-error.png'"),
        size: {
          type: "integer",
          description: "The file's size in bytes, for the upload_url path. Signed into the URL, so it must be exact. Omit when sending content_base64.",
          minimum: 1,
        },
        content_base64: s(
          "The file itself, base64. Use this when you cannot make an HTTP PUT — the bytes are stored in this call and there is nothing to send afterwards. Small files only; a large one is refused with a message telling you to use `size` instead.",
        ),
        content_type: s("The MIME type, e.g. 'image/png' or 'video/mp4'."),
        agent_id: s("Which agent is attaching it. Optional when the connection names one."),
      },
      // `size` is no longer required: one of size / content_base64 must be there, and the
      // handler says which is missing. A schema cannot express "exactly one of these" in a
      // way every client validates the same way, and a wrong refusal from the client side
      // is harder to act on than a clear one from ours.
      required: ["duty_id", "name"],
    },
    handler: attachToDuty,
  },
  {
    name: "board_profile",
    title: "What this project is",
    description:
      "The board's profile — project type, repository, stack, toolchain, test command, how it deploys, how a worktree for it is prepared, the names of its secrets (profile.secrets: never a value, which only machines hold) — and its runner settings, plus the version of the rules in force. runner.use_machine_defaults true inherits the current machine's enabled combinations and order. Otherwise runner.options is the board priority override; older boards use runner.agent/model/effort. A saved options list is inactive while machine defaults are enabled. This is configuration, not live availability or remaining usage. Only owners change runner settings. Read it before a setup or rules duty, and whenever you need the project's real commands rather than guessing them.",
    inputSchema: { type: "object", properties: {} },
    handler: getProfile,
  },
  {
    name: "board_profile_propose",
    title: "Record what setup found",
    description:
      "While holding an active 'setup' duty: write down what this project needs and how it is run, so every machine and every later session uses the same answers. Send only the parts you established. Takes effect at once; the board's owner can change any of it.",
    inputSchema: {
      type: "object",
      properties: {
        duty_id: s("The setup duty you are holding."),
        toolchain: {
          type: "array",
          description: "What the project needs installed, e.g. {name: 'godot', version: '4.7.1', why: 'engine; project.godot says 4.7'}.",
          items: {
            type: "object",
            properties: { name: s("Tool name."), version: s("Exact version, when it matters."), why: s("What needs it.") },
            required: ["name"],
          },
        },
        test_command: s("The command that runs the project's full test suite, from the project root."),
        deploy: {
          type: "object",
          description: "How the project ships.",
          properties: {
            method: s("How it deploys.", { enum: DEPLOY_METHODS }),
            workflows: {
              type: "array",
              items: { type: "string" },
              description: "For ci / ci-dispatch: every workflow file that deploys, most important first, e.g. ['deploy.yml', 'release.yml']. At most 5. A machine on an older dutyboard follows only the first.",
            },
            workflow: s("The single-workflow form of 'workflows': one workflow file, e.g. 'deploy.yml'. Ignored when 'workflows' is sent."),
            branch: s("The branch a push to deploys, when it is not the default branch."),
            command: s("For command: what to run."),
            altengine_targets: {
              type: "array",
              description: "For altengine: what this project may deploy to, and as what. Usually set by the board's owner; leave it out to keep theirs.",
              items: { type: "object", properties: { kind: s("static or functions.", { enum: ["static", "functions"] }), instance: s("The instance name.") }, required: ["kind", "instance"] },
            },
            secrets: {
              type: "array",
              items: { type: "string" },
              description: "For command: the board secrets the deploy command needs, by name, e.g. 'NPM_TOKEN'. Each must be one the board declares (profile.secrets). Leave it out to keep the owner's.",
            },
          },
        },
        worktree: {
          type: "object",
          description: "How a fresh checkout of this project is made ready to work in. Paths are relative to the project root.",
          properties: {
            prep: s("Command that prepares a fresh checkout, e.g. 'npm ci'."),
            prep_inputs: { type: "array", items: { type: "string" }, description: "Files whose change means prep must run again, e.g. 'package-lock.json'." },
            cache: { type: "array", items: { type: "string" }, description: "Expensive ignored folders worth handing from one checkout to the next, e.g. 'node_modules', '.godot'." },
            copy: { type: "array", items: { type: "string" }, description: "Files outside git a checkout needs, copied from the project folder, e.g. '.env'." },
          },
        },
        repos: {
          type: "array",
          description: "For a board with more repositories than its main one: what you found for each, by the name the board gives it.",
          items: {
            type: "object",
            properties: {
              name: s("The repository's name on the board."),
              test_command: s("The command that runs that repository's whole test suite, from its root."),
              worktree: { type: "object", description: "How a fresh checkout of that repository is made ready: prep, prep_inputs, cache, copy — as for the main repository." },
              deploy: {
                type: "object",
                description: "How that repository ships. Sent whole: what you leave out is cleared.",
                properties: {
                  method: s("How it deploys (not altengine: the board's altengine targets are the main repository's).", { enum: REPO_DEPLOY_METHODS }),
                  workflows: { type: "array", items: { type: "string" }, description: "For ci / ci-dispatch: its workflow files, most important first. At most 5." },
                  command: s("For command: what to run."),
                },
              },
            },
            required: ["name"],
          },
        },
        agent_id: s("Which agent you are. Defaults to the id configured on this connection."),
      },
      required: ["duty_id"],
    },
    handler: proposeProfile,
  },
  {
    name: "board_rules",
    title: "The project's rules",
    description:
      "The rules in force on this board, as markdown: what every duty here must respect — security, reuse, performance, testing, conventions. `has_draft` says whether proposed rules are waiting for a person; a draft is not in force.",
    inputSchema: { type: "object", properties: {} },
    handler: getRules,
  },
  {
    name: "board_rules_submit",
    title: "Hand in proposed rules",
    description:
      "While holding an active duty — a 'rules' duty, a 'retro' proposing changes to the rules, or any duty where a person asked for a rules change (not a note review): submit the whole rules, as markdown — the rules in force (board_rules) with your changes, not only the changes. They become a draft that a person reviews and accepts; nothing changes until then. A board keeps one draft: submitting replaces any draft already waiting (board_rules says has_draft), whichever duty handed it in, so say in your outcome when you replaced one. Make them specific to this project and checkable — real commands, real paths — not general advice.",
    inputSchema: {
      type: "object",
      properties: {
        duty_id: s("The duty you are holding."),
        body: s("The rules, as markdown."),
        agent_id: s("Which agent you are. Defaults to the id configured on this connection."),
      },
      required: ["duty_id", "body"],
    },
    handler: submitRules,
  },
  {
    name: "duty_schedule_list",
    title: "Recurring duties on this board",
    description:
      "The recurring duties set up on this board: what each one files, how often, and when it next comes round. Check this before setting one up, so the board does not grow two schedules doing the same thing.",
    inputSchema: { type: "object", properties: {} },
    handler: listSchedules,
  },
  {
    name: "duty_schedule_create",
    title: "Make a duty recur",
    description:
      "Set up work that should happen again and again on a clock — a weekly post, a monthly check of something that drifts — so it arrives as a fresh duty each time rather than being remembered by nobody. Only while you are holding an active duty: a schedule should come out of work you are actually doing, and the board records which agent asked for it. The repeat is a five-field cron expression read in the board's timezone, and two runs must be at least 15 minutes apart. Each duty it files carries a note of how the previous one turned out, so a recurring writing duty does not repeat itself. Use one for anything that must happen later or keep happening — refreshing data, watching for a change, looking back to see whether something worked — instead of waiting in a session. Each run knows only its brief and how the last one went, so the brief must carry every URL and step. When nobody asked for the work to repeat, propose it to a person in a checkpoint first.",
    inputSchema: {
      type: "object",
      properties: {
        agent_options: dutyOptionsSchema,
        title: s("One line naming the work, used as each filed duty's title."),
        brief: s("What needs doing, every time it comes round. Written for an agent with no other context."),
        report: reportSchema,
        cron: s("Five fields — minute, hour, day of the month, month, day of the week. '0 9 * * 1' is 9am every Monday."),
        priority: s("How each filed duty schedules.", { enum: STANDARD_PRIORITIES, default: "next" }),
        reserved_for: s("A machine's agent prefix, if the work can only be done on that machine."),
        expire_after_days: { type: "integer", minimum: 0, maximum: 365, description: "Remove each duty it files from the board this many days after it is done, for runs nobody needs the record of. 0, the default, keeps them." },
        check: s("Optional. A shell command the machine runs before waking an agent for each run, in the board's folder. Exit 0 printing nothing means there is nothing to do: no session starts and the run leaves no duty behind. Any output, or a failing exit, wakes an agent with that output in its brief. $DUTYBOARD_STATE_DIR is a folder kept between runs, for remembering what it has already seen."),
        agent_id: s("Which agent you are. Defaults to the id configured on this connection."),
      },
      required: ["title", "brief", "cron"],
    },
    handler: createSchedule,
  },
  {
    name: "duty_schedule_history",
    title: "What a recurring duty has filed",
    description:
      "The duties one schedule has already filed, newest first, with how each one went — so a recurring duty can see what the last few runs actually did rather than only the summary in its own brief. A page at a time: pass `cursor` from `next_cursor` for older ones, and stop when there is no cursor.",
    inputSchema: {
      type: "object",
      properties: {
        schedule_id: s("The schedule, from duty_schedule_list."),
        limit: { type: "integer", description: "How many to return (1-50, default 10).", minimum: 1, maximum: 50 },
        cursor: s("From a previous answer's next_cursor, for the page after it."),
      },
      required: ["schedule_id"],
    },
    handler: scheduleHistory,
  },
  {
    name: "duty_schedule_update",
    title: "Change or pause a recurring duty",
    description:
      "Change what a recurring duty says or how often it comes round, or turn it off with enabled false without deleting it. Only while you are holding an active duty. Changing the repeat re-aims it: the next run is worked out from now.",
    inputSchema: {
      type: "object",
      properties: {
        agent_options: dutyOptionsSchema,
        schedule_id: s("The schedule, from duty_schedule_list."),
        title: s("A new title for the duties it files."),
        brief: s("A new brief."),
        report: reportSchema,
        cron: s("A new five-field repeat."),
        priority: s("How each filed duty schedules.", { enum: STANDARD_PRIORITIES }),
        enabled: { type: "boolean", description: "False pauses it; true starts it again." },
        expire_after_days: { type: "integer", minimum: 0, maximum: 365, description: "Remove each duty it files this many days after it is done; 0 keeps them. Applies to the duties it files from now on." },
        check: s("An empty string removes it. A shell command the machine runs before waking an agent for each run, in the board's folder. Exit 0 printing nothing means there is nothing to do: no session starts and the run leaves no duty behind. Any output, or a failing exit, wakes an agent with that output in its brief. $DUTYBOARD_STATE_DIR is a folder kept between runs, for remembering what it has already seen."),

        agent_id: s("Which agent you are. Defaults to the id configured on this connection."),
      },
      required: ["schedule_id"],
    },
    handler: updateSchedule,
  },
  {
    name: "duty_schedule_delete",
    title: "Stop a recurring duty",
    description:
      "Remove a schedule for good. Duties it has already filed stay on the board. Only while you are holding an active duty — and if the schedule is one a person set up, ask them in a checkpoint first rather than deleting it.",
    inputSchema: {
      type: "object",
      properties: {
        schedule_id: s("The schedule, from duty_schedule_list."),
        agent_id: s("Which agent you are. Defaults to the id configured on this connection."),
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

const allowedTool = (ctx, name) => ctx.caller.scope !== "submit" || SUBMIT_TOOLS.has(name);

async function listing(ctx) {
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
        instructions: ctx.caller.scope === "submit" ? SUBMIT_INSTRUCTIONS : INSTRUCTIONS,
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
      const tool = allowedTool(ctx, name) ? BY_NAME.get(name) : null;
      if (!tool) return rpcErr(id, -32602, `unknown tool '${name}'`);
      try {
        const result = await tool.handler(ctx, (params && params.arguments) || {});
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
