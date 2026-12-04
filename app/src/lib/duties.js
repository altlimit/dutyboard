// Board vocabulary, shared by every view.
//
// Status is shown as a word, never as a colour alone — the colours here are an accent on
// text that already says the same thing.

/**
 * How each column is ordered, and why it is not all the same.
 *
 * `queued` follows the scheduler's priority rank and creation age. Future delayed duties
 * remain visible in that order; agents skip them and any other unmet claim requirements.
 *
 * `needs_decision` is oldest-first because the question waiting longest is the one that has
 * been blocking someone longest, and newest-first buries it.
 *
 * Everything else is most-recently-touched, which is what "what is happening" means.
 */
const ORDERS = {
  queued: [
    { field: "prio_rank", dir: "asc" },
    { field: "created_at", dir: "asc" },
  ],
  needs_decision: [{ field: "updated_at", dir: "asc" }],
};
const RECENT_FIRST = [{ field: "updated_at", dir: "desc" }];

/** The `order` clause for one column's query. */
export const columnOrder = (status) => ORDERS[status] || RECENT_FIRST;

/** The same ordering, applied to rows already in hand — the working set arrives as one
 *  query in a single order and has to be sorted per column after it is bucketed. */
export function sortColumn(status, rows) {
  const order = columnOrder(status);
  return rows.sort((a, b) => {
    for (const { field, dir } of order) {
      const av = a[field] ?? 0;
      const bv = b[field] ?? 0;
      if (av === bv) continue;
      return (av < bv ? -1 : 1) * (dir === "desc" ? -1 : 1);
    }
    return 0;
  });
}

export const STATUS_COLUMNS = [
  {
    key: "needs_decision",
    label: "Needs you",
    hint: "Questions and suggested duties awaiting your answer or approval.",
  },
  { key: "queued", label: "Queued", hint: "Ordered by priority and age. Agents skip duties whose delay or other claim requirements are still pending." },
  { key: "active", label: "In progress", hint: "Claimed by an agent right now." },
  { key: "blocked", label: "Blocked", hint: "Waiting on a blocking dependency an agent filed, on its delivery children, or on its deploy." },
  { key: "done", label: "Done", hint: "Finished, with a permanent outcome summary. Open one to send it back if it did not work." },
  // `whenUsed`: rendered only while it has something in it. Failure is a real state an
  // agent can reach and it must be visible when it happens — but on most boards it never
  // does, and a permanently empty column costs every other column a share of the width.
  {
    key: "failed",
    label: "Failed",
    hint: "Ended without finishing. The agent's reason is on the duty's thread.",
    whenUsed: true,
  },
];

export const PRIORITIES = [
  { key: "immediate_blocker", label: "Blocker", hint: "Interrupts: taken before anything else." },
  { key: "next", label: "Next", hint: "The normal queue." },
  { key: "delayed", label: "Delayed", hint: "Eligible as Next after a one-time delay." },
  { key: "backlog", label: "Backlog", hint: "Picked up when nothing else is waiting." },
];

/** How long a finished duty stays on the board, as the console offers it. 0 keeps it. */
export const EXPIRY_CHOICES = [
  { days: 0, label: "Keep it on the board" },
  { days: 1, label: "Remove it a day after it is done" },
  { days: 3, label: "Remove it 3 days after it is done" },
  { days: 7, label: "Remove it a week after it is done" },
  { days: 14, label: "Remove it 2 weeks after it is done" },
  { days: 30, label: "Remove it a month after it is done" },
  { days: 90, label: "Remove it 3 months after it is done" },
];

/** The choices, with `days` among them even when it is not one of the usual ones (set by an agent). */
export function expiryChoices(days) {
  if (!days || EXPIRY_CHOICES.some((c) => c.days === days)) return EXPIRY_CHOICES;
  return [...EXPIRY_CHOICES, { days, label: `Remove it ${days} days after it is done` }].sort((a, b) => a.days - b.days);
}

/** How often a board reviews its new notes by itself, as the console offers it. 0 waits for a person. */
export const NOTES_REVIEW_CHOICES = [
  { hours: 0, label: "Only when someone asks" },
  { hours: 1, label: "Every hour" },
  { hours: 6, label: "Every 6 hours" },
  { hours: 24, label: "Every day" },
  { hours: 168, label: "Every week" },
];

/** The choices, with `hours` among them even when it was set some other way (the function takes 0 to 720). */
export function notesReviewChoices(hours) {
  if (!hours || NOTES_REVIEW_CHOICES.some((c) => c.hours === hours)) return NOTES_REVIEW_CHOICES;
  return [...NOTES_REVIEW_CHOICES, { hours, label: `Every ${hours} hours` }].sort((a, b) => a.hours - b.hours);
}

/** "every day", for a sentence. */
export const notesReviewEvery = (hours) => notesReviewChoices(hours).find((c) => c.hours === hours).label.toLowerCase();

export const ALL_STATUSES = ["queued", "active", "needs_decision", "blocked", "done", "failed"];

const LABELS = {
  note: "Note",
  queued: "Queued",
  active: "In progress",
  needs_decision: "Needs you",
  blocked: "Blocked",
  done: "Done",
  failed: "Failed",
};

export const statusLabel = (s) => LABELS[s] || s;

/** Whether a duty's work has landed and it is held, not done, until its deploy is checked (docs/design/post-deploy.md). */
export const isDeploying = (duty) => duty.status === "blocked" && duty.waiting_on === "deploy";

/** Whether a delivery parent is parked until its children finish (docs/design/parent-child-delivery.md). */
export const isWaitingForChildren = (duty) => duty.status === "blocked" && duty.waiting_on === "children";

/** A duty's status as a person reads it: a Blocked duty waiting for its deploy or its children says so. */
export const dutyStatusLabel = (duty) =>
  isDeploying(duty) ? "Deploying" : isWaitingForChildren(duty) ? "Waiting for children" : statusLabel(duty.status);

/** What a waiting duty's page says about the wait, with `wake_at` on the reader's own clock. */
export const deployingNote = (duty) =>
  `Landed; waiting for its deploy before it is done. If the machine following it does not report back, it is woken at ${exactTime(duty.wake_at)}.`;

export const priorityLabel = (p) => (PRIORITIES.find((x) => x.key === p) || { label: p }).label;

export function queuedPriorityTarget(duty) {
  if (duty.status !== "queued" || duty.eligible_at != null) return null;
  if (duty.priority === "backlog") return "next";
  if (duty.priority === "next") return "backlog";
  return null;
}

/**
 * Who a duty came from, as the person looking at it should read it — "from you", "from Ada",
 * "from an agent", or "from ci (API)" for one filed through a token by software outside the board.
 * `verb` is "from" on a card and "raised by" on the duty page.
 *
 * A duty filed before boards could be shared has no `created_by`, and needs none: until then only
 * a board's owner could add one, so its creator IS the owner the row already names.
 */
export function originLabel(duty, me, verb = "from") {
  if (duty.source_note_id && duty.kind !== "note_review") return "created from note";
  if (duty.origin_board_id) return `${verb} board ${duty.origin_board_id}`;
  if (duty.origin === "agent") return `${verb} an agent`;
  if (duty.origin === "api") return `${verb} ${duty.created_by_name || "an integration"} (API)`;
  const creator = duty.created_by || duty.owner_uid;
  if (me && creator === me.uid) return `${verb} you`;
  return duty.created_by_name ? `${verb} ${duty.created_by_name}` : `${verb} the board's owner`;
}

export const THREAD_KIND_LABELS = {
  question: "Question",
  resolution: "Your answer",
  checkpoint: "Checkpoint",
  note: "Note",
  reopen: "Sent back",
};

/** Relative time, for a board where "3m ago" is more useful than a timestamp. */
export function ago(ms) {
  if (!ms) return "";
  const secs = Math.round((Date.now() - ms) / 1000);
  if (secs < 45) return "just now";
  const mins = Math.round(secs / 60);
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.round(hours / 24);
  if (days < 30) return `${days}d ago`;
  return new Date(ms).toLocaleDateString();
}

/** `ago`'s other half, for what has not happened yet: "in 40m", "in 3h", "in 2d". */
export function until(ms, now = Date.now()) {
  if (!ms) return "";
  const secs = Math.round((ms - now) / 1000);
  // Due, or a minute late: a tick that has not run yet is still "now" to the person reading.
  if (secs < 60) return "due now";
  const mins = Math.round(secs / 60);
  if (mins < 60) return `in ${mins}m`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `in ${hours}h`;
  return `in ${Math.round(hours / 24)}d`;
}

/** A time this week as the reader's own clock shows it: "Tue 09:00". */
export function localWhen(ms) {
  if (!ms) return "";
  return new Intl.DateTimeFormat(undefined, { weekday: "short", hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date(ms));
}

export const exactTime = (ms) => (ms ? new Date(ms).toLocaleString() : "");

/** Delay labels keep sub-minute waits distinct from eligibility. */
export function delayLabel(duty, now = Date.now()) {
  if (duty.eligible_at == null && duty.priority !== "delayed") return "";
  if (!Number.isSafeInteger(duty.eligible_at) || duty.eligible_at <= 0) return "Invalid delay — needs correction";
  const seconds = Math.ceil((duty.eligible_at - now) / 1000);
  if (seconds <= 0) return "Delay elapsed";
  if (seconds < 60) return `Available in ${seconds}s`;
  if (seconds < 3600) return `Available in ${Math.ceil(seconds / 60)}m`;
  if (seconds < 86400) return `Available in ${Math.ceil(seconds / 3600)}h`;
  return `Available in ${Math.ceil(seconds / 86400)}d`;
}
