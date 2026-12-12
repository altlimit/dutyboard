// The duty state machine. Every transition in the spec lives here and nowhere else —
// the browser has read-only access to the datastore, so this is the only code that can
// move a duty between states.
//
//                  ┌───────────┐
//                  │  queued   │◄──────────────┐
//                  └─────┬─────┘               │ resolve  (a human answers)
//              claim     │                     │
//                        ▼                     │
//                  ┌───────────┐          ┌────┴─────────────┐
//        ┌─────────┤  active   ├─────────►│  needs_decision  │
//        │         └─────┬─────┘ checkpoint└──────────────────┘
//        │ enqueue       │ complete / fail
//        │ (immediate)   ▼
//        │         ┌────────────┐  reopen   back to `queued`, carrying the note that says
//        ▼         │ done/failed├─────────► why — the one way out of a terminal state, and
//   ┌─────────┐    └─────┬──────┘           only a human may take it
//   │ blocked │◄─────────┘  the child finishing puts its blocked parent back in the queue
//   └─────────┘
//
// Two invariants hold everything together:
//
//   1. An agent holds at most one `active` duty. Unique indexes protect the assignment,
//      and duty-write.js guards the revisions of the duty and agent in the same transaction.
//   2. A duty that stops being the agent's problem — parked for a decision, blocked
//      behind a child, finished — frees the agent in the SAME transaction. Otherwise an
//      agent that asked a question would sit idle waiting for an answer, which is the
//      exact failure this whole design exists to avoid.
//
// And, for boards run by `dutyboard` daemons, a third:
//
//   3. A board with `runner.parallel` set has that many LANES, and an active duty occupies
//      one. A lane is `<board>#<n>` under a unique index, written in the claim's own
//      transaction — the same trick as `holder` — so two claims racing for the last free lane
//      cannot both win. A `setup` or `rules` duty needs the board to itself: it is claimed only
//      when nothing else is active, and nothing else is claimed while it is. A `setup` duty holds
//      the board from the moment it is filed: what it records (the toolchain, the test command, how
//      a worktree is prepared) is what every other duty lands against, so duties in progress when a
//      machine is linked are blocked behind it, nothing else is claimed until it finishes, and then
//      they go back to the front of the queue.

import { dutyAgentOptions, isFolderBoard } from "./profile.js";
import { olderRelease } from "./version.js";
import { notifyNeedsYou, notifyReport } from "./notify.js";
import { clearUnread, fileUnread, removeUnread, reportIdFor } from "./reports.js";
import { badRequest, conflict, forbidden, notFound, unavailable, str, prose, oneOf, intIn, clip } from "./http.js";
import { dutyId, threadId, ulid, sha256Hex } from "./ids.js";
import { rosterInForce, hasRoster, roleFor, roleContext, dutyOptions, intakeOf, settingsFrom, ROSTER_MIN_RELEASE, RISKS, RETRO_EVERY, SENT_BACKS_KEPT } from "./roster.js";
import { memoryOf } from "./memory.js";
import { deleteOp, isUniqueViolation, putOp, stripMeta } from "./store.js";
import { boardRev, writeBoard } from "./board-write.js";
import { affordable, canAfford } from "./budget.js";
import { changeNote, recordNotes, writeNotes } from "./note-write.js";
import { deleteDutyRow, putAgent, putDuty, writeDutyOps } from "./duty-write.js";
import { rowRev } from "./row-write.js";
import { resolveProject, projectOfDuty, requireHuman, requireAgent, authorOf, checkAgentId } from "./identity.js";
import { sweepAttachmentPage, MAX_ATTACHMENTS } from "./attachments.js";
import { indexFinished, unindexDuties } from "./searching.js";
import { machinesPresent } from "./live.js";
import { noteScheduleOutcome, noteQuietRun, rememberRoute } from "./schedules.js";
import { runnerPrefixes } from "./tokens.js";
import {
  DELIVERY_CHILD_LIMIT, acceptedContribution, changeDeliveryCounts, deliveryGeneration, deliveryGroup,
  deliveryMachineMatches, deliveryMember, deliveryOperationId, deliveryProof, deliveryRepositories,
  deliverySummary, deliveryView, emptyDeliveryCounts, excludedChild, machineDeliveryReady,
  requestDeliveryProtocol, requireDeliveryMachine, terminalDeliveryChild,
} from "./delivery.js";

// Drop the fields `flat()` added so a re-put writes the document and not our envelope. Defined beside
// `flat` in store.js; still exported here for the modules that have always imported it from here.
export { stripMeta };

export const STATUSES = ["note", "queued", "active", "needs_decision", "blocked", "done", "failed"];
export const STANDARD_PRIORITIES = ["immediate_blocker", "next", "backlog"];
export const PRIORITIES = [...STANDARD_PRIORITIES, "delayed"];
export const MAX_DELAY_SECONDS = 31536000;
/**
 * How long a duty a machine could not finish waits in the queue before it is tried again, by round.
 * A machine gives a duty back this way when its sessions keep stopping short (`set_status: "queued"`
 * on a checkpoint); once every round here is spent, the next give-back asks a person instead, so a
 * duty that fails every time stops spending. A person's answer starts the count again.
 */
export const RETRY_DELAYS_MS = Object.freeze([15 * 60 * 1000, 60 * 60 * 1000]);
const MAX_BRIEF = 4000;

// Only filing new work may introduce a deadline. Existing deadlines can only be removed.
function rejectDelayFields(body) {
  if (Object.hasOwn(body, "eligible_at")) throw badRequest("eligible_at is server-owned");
  if (Object.hasOwn(body, "delay_seconds")) throw badRequest("delay_seconds is only accepted when filing delayed work");
}

function filingDelay(body, priority, kind) {
  if (Object.hasOwn(body, "eligible_at")) throw badRequest("eligible_at is server-owned");
  if (priority !== "delayed") {
    rejectDelayFields(body);
    return null;
  }
  if (kind !== "work") throw badRequest("only new work duties can be delayed");
  if (!Number.isSafeInteger(body.delay_seconds) || body.delay_seconds < 1 || body.delay_seconds > MAX_DELAY_SECONDS) {
    throw badRequest(`delay_seconds must be an integer from 1 through ${MAX_DELAY_SECONDS}`);
  }
  return intIn(body.delay_seconds, "delay_seconds", 1, MAX_DELAY_SECONDS);
}

function delayBlocker(duty, now) {
  const deadline = duty.eligible_at;
  // Check stored deadlines even when a resolution has changed the visible priority.
  if (deadline != null && (!Number.isSafeInteger(deadline) || deadline <= 0)) return "invalid delayed duty deadline";
  if (duty.priority === "delayed" && (!Number.isSafeInteger(deadline) || deadline <= 0 ||
      !Number.isSafeInteger(duty.delay_seconds) || duty.delay_seconds < 1 || duty.delay_seconds > MAX_DELAY_SECONDS)) {
    return "invalid delayed duty deadline or duration";
  }
  return deadline > now ? `duty is delayed until ${deadline}` : null;
}
export const THREAD_KINDS = ["question", "resolution", "checkpoint", "note"];

/**
 * What a duty is for. `work` is everything a person files. `setup` and `rules` are how a daemon sets
 * a project up, and they change what every other duty on the board runs against — the toolchain,
 * the rules — which is why they are exclusive (invariant 3). `roster` drafts the board's team, and
 * `retro` reads what reviewers keep sending back and drafts changes to the team's charters and the
 * rules; what either hands in changes nothing until a person accepts it, so both run alongside
 * everything else.
 */
export const KINDS = ["work", "setup", "rules", "roster", "retro"];

/**
 * Agent session time one duty may use before a person is asked whether to go on, in minutes, when its
 * board does not say (`runner.duty_minutes`; 0 there means no limit). Time an agent's process actually
 * ran, as machines report it — not time waiting in a queue or on a usage limit.
 */
export const DEFAULT_DUTY_MINUTES = 600;

/**
 * How long a finished duty stays on the board, in days — for work nobody needs the record of once it
 * is done, like the fifth hundred run of a daily check. 0 keeps it. The clock starts when the duty is
 * done; a duty that comes back out of done keeps its setting and loses its clock. Failed duties are
 * never removed this way: a failure is something a person should see.
 */
export const MAX_EXPIRE_DAYS = 365;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
export const expireDays = (v, field = "expire_after_days") => intIn(v, field, 0, MAX_EXPIRE_DAYS, 0);

export function reportFlag(value, kind) {
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") throw badRequest("'report' must be true or false");
  if ((kind || "work") !== "work") throw badRequest("only work duties can be reports");
  return value;
}

/** When a duty in `status` is removed from the board, or null if it is not. */
export const expiresAt = (duty, status, now) => (status === "done" && duty.expire_after_days > 0 ? now + duty.expire_after_days * DAY_MS : null);
const EXCLUSIVE_KINDS = new Set(["setup", "rules"]);

/**
 * How long a parked duty waits for the machine that holds its worktree, when presence cannot say
 * whether that machine is online. Long enough for a laptop lid to close and open; short enough
 * that a machine that is gone does not strand the work.
 */
const AFFINITY_GRACE_MS = 30 * 60 * 1000;

/** Bounded index pages for long queues and parked backlogs. */
const SCHEDULER_PAGE = 100;

/** Active duties a claim reads to find a free lane. Far above any `parallel` a board may set. */
const MAX_ACTIVE_READ = 50;

/** Priority is an enum to people and a sort key to the scheduler. Alphabetical order of
 *  the names is wrong (`backlog` < `immediate_blocker`), so the rank is stored alongside. */
export const RANK = { immediate_blocker: 0, next: 1, delayed: 1, backlog: 2 };

/**
 * The three fields the console's agent strip shows, carried on the event that changed them.
 *
 * Only the four transitions that actually write an agent row send it. This is the whole
 * reason a live event costs one query instead of two: without it every open tab re-reads
 * the agents collection just to learn that one badge moved from "working" to "idle".
 */
const agentEvent = (id, activeDutyId, at) => ({ id, active: activeDutyId || null, seen: at });

/**
 * Bounds that exist to protect the account's bill, not to express a product opinion.
 *
 * Everything on this board is written by software running unattended, and our own operating
 * protocol tells an agent to enqueue whatever it finds rather than absorb it. That is right
 * up until something loops, and then the only thing between a bad afternoon and a bad
 * invoice is a number like these. They sit where a person has plainly already lost the
 * board — nobody triages 500 open duties — so hitting one is a signal, not a limit anyone
 * should be managing around.
 *
 * Each refusal names the number and what to do about it, because the caller is usually an
 * agent and "quota exceeded" is not something it can act on.
 */
export const MAX_OPEN_DUTIES = 500;
const MAX_THREAD_ENTRIES = 200;

/** Roles a duty remembers having passed through — far above any team's size, and a bound on the row. */
const MAX_ROLE_TRAIL = 12;

/** Statuses that still need someone. A finished board may hold any number of duties; it is
 *  the UNFINISHED pile that means work is being created faster than it is being done. */
export const UNFINISHED = ["queued", "active", "needs_decision", "blocked"];

/**
 * Who is holding this duty, as a value the datastore can refuse a duplicate of.
 *
 * A unique index on `duties.holder` is what stops ONE agent holding TWO duties — the
 * mirror of the constraint on agents.active_duty_id, and it needs its own because the two
 * failures are different writes. The board id is in the value because agent ids are only
 * unique within a board: `alpha` on two boards is two agents, and a bare id would have
 * them locking each other out.
 *
 * Null while the duty is not active, and null does not collide — so any number of duties
 * may be unheld. `assigned_agent_id` is left alone by all of this: it outlives the claim,
 * because "last worked by alpha" is worth showing on a finished duty.
 */
const holderKey = (projectKey, agentId) => `${projectKey}:${agentId}`;

/** Terminal and near-terminal states an agent is no longer holding. */
const FREES_AGENT = new Set(["needs_decision", "blocked", "done", "failed", "queued"]);

/**
 * A duty whose work has landed may wait for its deploy before it is done (docs/design/post-deploy.md):
 * `blocked`, with `waiting_on: "deploy"`, until the machine following the deploy reports it
 * (`/duty/deploy-report`) or the function's clock wakes it at `wake_at`. Every other change of its status
 * ends the wait, so a report that comes after a person has moved it changes nothing.
 */
const NOT_WAITING = Object.freeze({ waiting_on: null, waiting_for: null, wake_at: null, waiting_rev: null, parked_at: null });
/**
 * And a duty its session stops working: the report a wake left (`deploy_report`) was for that session.
 * It waits for no other duty either, unless the write says which (`blocked_by`, after this): a link is
 * live only on a `blocked` duty, and every write that changes a status ends or names it, so moving a
 * duty back to `blocked` later cannot bring an old link back.
 */
export const PARKED = Object.freeze({ ...NOT_WAITING, deploy_report: null, blocked_by: null });
const hasRecordedWait = duty => !!(duty.waiting_on || duty.waiting_for);
const waitingForDeploy = (duty) => duty.status === "blocked" && duty.waiting_on === "deploy";

/**
 * A duty's latest deploy wait as every answer gives it (docs/design/post-deploy-wait.md), or null when it
 * never had one. `deploy_wait` on the row is written only by the hold, an applied report and the clock's
 * wake; any other write that takes the duty out of its wait leaves it alone, and is read here as
 * `by: "moved"` with the status the duty has now.
 */
function deployWaitOf(duty) {
  const wait = duty.deploy_wait;
  if (!wait) return null;
  const waiting = waitingForDeploy(duty) && wait.by == null;
  const moved = !waiting && wait.by == null;
  return {
    id: wait.id,
    machine_id: wait.machine_id,
    waiting,
    by: moved ? "moved" : wait.by,
    report_id: wait.report_id || null,
    status: moved ? duty.status : wait.status,
  };
}

/** The row's `deploy_wait` once `by` ended it; a wait from before the record has none to end. */
const endedWait = (duty, by, status, at, reportId = null) =>
  duty.deploy_wait ? { ...duty.deploy_wait, by, report_id: reportId, status, at } : null;

/** Kept for the calling machine, which has the duty's worktree and its conversation (see claimBlocker). */
const machineAffinity = (ctx, now) => ({
  machine_id: ctx.caller.machineId,
  machine_name: (ctx.caller.machineRow && ctx.caller.machineRow.name) || "",
  at: now,
});

const BRIEF_IN_POLL = 220; // characters — poll answers straight into an agent's context
const AGENT_TOUCH_MS = 60_000;

const agentKey = (projectId, agentId) => `${projectId}:${agentId}`;
const laneKey = (projectKey, n) => `${projectKey}#${n}`;

/** Is `agentId` one of the agents a reservation names? A reservation is a machine's agent prefix,
 *  and every session on that machine is `<prefix>/<n>`. */
const reservedTo = (reserved, agentId) => !!agentId && (agentId === reserved || agentId.startsWith(reserved + "/"));

// --- reading --------------------------------------------------------------

/**
 * `POST /duty/poll` — the agent's whole view of the world in one call.
 *
 * Answers what it is holding (if anything) and the top of the runnable queue, with any
 * human resolution already folded in so the agent never has to fetch a thread to find
 * out what it was told.
 */
export async function pollDuties(ctx, body) {
  const project = await resolveProject(ctx.caller, body.project_id, ctx.store);
  const agentId = agentIdFrom(ctx, body, { required: false });
  const limit = intIn(body.limit, "limit", 1, 10, 3);
  const ready = await machineDeliveryReady(ctx, requestDeliveryProtocol(body));

  let active = null;
  if (agentId) {
    const key = agentKey(project.key, agentId);
    const now = Date.now();
    const existing = await ctx.store.get("agents", key);
    const agent = existing || newAgent(project, agentId, now);
    if (agent.active_duty_id) {
      const duty = await ctx.store.get("duties", agent.active_duty_id);
      // The agent row can lag: a human may have re-prioritised or cancelled the duty out
      // from under it. The duty row is the truth, so heal the agent row rather than
      // reporting an active duty that is not active.
      if (duty && duty.status === "active" && duty.assigned_agent_id === agentId) {
        active = duty;
      }
    }
    const activeId = active?.key ?? null;
    if (!existing || agent.active_duty_id !== activeId || now - (agent.last_seen_at || 0) >= AGENT_TOUCH_MS) {
      try {
        await writeDutyOps(ctx, putAgent(key, agent, { active_duty_id: activeId, last_seen_at: now }));
      } catch (err) {
        // A transition that won this race already updated the holder and its heartbeat.
        if (err.status !== 409) throw err;
      }
    }
  }

  const rows = await runnableDuties(ctx, project.key, agentId, limit, project, Date.now(), ready, !!active);
  return {
    project_id: project.key,
    active_duty: active && deliveryMachineMatches(ctx, active, ready) ? briefOf(active, { full: true }) : null,
    runnable_duties: rows.map((d) => briefOf(d)),
  };
}

/**
 * The top of a board's queue, as `agentId` may take it.
 *
 * Everything queued, highest priority then oldest — minus what this agent could not claim if it
 * tried: a duty reserved for another machine, and a parked duty whose worktree is on another
 * machine that is still around to resume it. Poll and claim apply the same rules through
 * `claimBlocker`, so nothing is offered that the claim would then refuse.
 */
export async function runnableDuties(ctx, projectKey, agentId, limit, project = null, now = Date.now(), deliveryReady = false, held = false) {
  const queue = await pollQueue(ctx, project || await ctx.store.get("projects", projectKey), agentId, limit, now, deliveryReady);
  return queue.rows.length || held ? queue.rows : queue.retry();
}

// Machine polls read every ordinary queue before spending the remaining request budget on parks.
export async function pollQueue(ctx, project, agentId, limit, now, deliveryReady, presence = new Map()) {
  const projectKey = project.key;
  const teamed = hasRoster(project);
  if (!canAfford(ctx, 1)) return { rows: [], retry: async () => [] };
  const settingUp = await hasUnfinished(ctx, projectKey, [{ field: "kind", op: "=", value: "setup" }]);
  const where = status => [
    { field: "project_id", op: "=", value: projectKey },
    { field: "status", op: "=", value: status },
  ];

  function laneReader(status) {
    let cursor = null;
    let scanned = 0;
    let exhausted = false;
    return async () => {
      if (exhausted || scanned >= MAX_OPEN_DUTIES || !canAfford(ctx, 4)) return null;
      const page = await ctx.store.query("duties", {
        where: where(status),
        order: [{ field: "prio_rank", dir: "asc" }, { field: "created_at", dir: "asc" }],
        limit: Math.min(status === "queued" && !cursor ? limit + 20 : SCHEDULER_PAGE, MAX_OPEN_DUTIES - scanned),
        ...(cursor ? { cursor } : {}),
      });
      scanned += page.rows.length;
      cursor = page.cursor;
      exhausted = !cursor;
      return page;
    };
  }

  async function eligible(rows) {
    const candidates = rows.filter(duty => deliveryMachineMatches(ctx, duty, deliveryReady) && (!settingUp || duty.kind === "setup"));
    const machineIds = foreignMachines(ctx, candidates).filter(id => !presence.has(id));
    if (!canAfford(ctx, machineIds.length + 1)) return null;
    for (const [id, online] of await machinesPresent(ctx, machineIds)) presence.set(id, online);
    const roots = await ctx.store.getMany("duties", [...new Set(candidates.map(duty => duty.delivery_parent_id).filter(Boolean))]);
    const matches = candidates.filter(duty => !claimBlocker(ctx, duty, agentId, presence, now, teamed) &&
      (!duty.delivery_parent_id || deliveryChildRunnable(duty, roots.get(duty.delivery_parent_id))));
    return firstThingsFirst(matches).map(duty => ({ duty, root: roots.get(duty.delivery_parent_id) }));
  }

  async function readQueued() {
    const matches = [];
    let drained = false;
    const nextPage = laneReader("queued");
    for (let page = await nextPage(); page; page = await nextPage()) {
      const found = await eligible(page.rows);
      if (!found) break;
      matches.push(...found.map(match => match.duty));
      drained = !page.cursor;
      if (matches.length >= limit) break;
    }
    return { rows: firstThingsFirst(matches).slice(0, limit), drained };
  }

  const queue = await readQueued();
  async function retry(active) {
    if (!queue.drained || !canAfford(ctx, 5)) return [];
    const busy = active ?? (await ctx.store.countAtMost("duties", where("active"), 1) > 0);
    const lastFinish = project.last_duty_finished_at || 0;
    const nextPage = laneReader("blocked");
    for (let page = await nextPage(); page; page = await nextPage()) {
      const parked = page.rows.filter(duty => !hasRecordedWait(duty));
      const blockers = await ctx.store.getMany("duties", [...new Set(parked.map(duty => duty.blocked_by).filter(Boolean))]);
      const due = parked.filter(duty => {
        if (!duty.blocked_by) return !busy && (!duty.parked_at || now >= duty.parked_at + HOUR_MS || lastFinish > duty.parked_at);
        const blocker = blockers.get(duty.blocked_by);
        return blocker?.project_id === projectKey && (blocker.status === "done" || blocker.status === "failed");
      });
      const matches = await eligible(due);
      if (!matches) return [];
      if (!matches.length) continue;
      const { duty, root } = matches[0];
      const blocker = blockers.get(duty.blocked_by);
      // A claim can move the previous retry from queued to active during the blocked scan.
      // Check in that order so a handover between the two reads cannot look like an idle board.
      if (!blocker) {
        const current = await readQueued();
        if (current.rows.length || !current.drained) return current.rows;
        if (!canAfford(ctx, 1) || await ctx.store.countAtMost("duties", where("active"), 1)) return [];
      }
      if (!canAfford(ctx, 14)) return []; // guarded write, conflict reads and webhook publication
      const ops = blocker ? releaseBlocker(duty, now) : putDuty(duty, {
        ...NOT_WAITING, status: "queued", blocked_by: null, holder: null, lane: null, updated_at: now,
      });
      if (blocker) ops.push(...putDuty(blocker, {}));
      if (root && root.key !== blocker?.key) ops.push(...putDuty(root, {}));
      try {
        await writeDutyOps(ctx, ops);
      } catch (err) {
        if (!err.details?.concurrent_write) throw err;
        return (await readQueued()).rows;
      }
      await ctx.publish(projectKey, duty.key, { t: "duty", id: duty.key, status: "queued" });
      return (await readQueued()).rows;
    }
    return [];
  }
  return { rows: queue.rows, retry };
}

async function hasUnfinished(ctx, projectKey, where) {
  const n = await ctx.store.countAtMost(
    "duties",
    [{ field: "project_id", op: "=", value: projectKey }, ...where, { field: "status", op: "in", value: UNFINISHED }],
    1,
  );
  return n > 0;
}

/**
 * Block every duty in progress on a board behind a setup duty being filed, as ops for the caller's
 * transaction, with the events to publish after it.
 *
 * Each keeps the machine that was working it (its worktree and conversation are there), and gets a
 * note saying why it stopped. The daemon holding it sees the status change and ends its session.
 */
export async function blockBehindSetup(ctx, project, setup, machineName, now = Date.now()) {
  const active = (await activeDuties(ctx, project.key)).filter((d) => d.kind !== "setup");
  if (!active.length) return { ops: [], events: [] };
  if (active.some(deliveryMember)) throw conflict("pause or finish the active delivery group before starting machine setup");
  const { rows: links } = await ctx.store.query("machine_links", {
    where: [{ field: "project_id", op: "=", value: project.key }],
    limit: 50,
  });
  const machineOf = (agentId) => links.find((l) => agentId && (agentId === l.agent_prefix || agentId.startsWith(l.agent_prefix + "/")));
  const ops = [];
  const events = [];
  for (const duty of active) {
    const holder = machineOf(duty.assigned_agent_id);
    ops.push(
      ...putDuty(duty, {
        ...PARKED,
        status: "blocked",
        blocked_by: setup.id,
        holder: null,
        lane: null,
        affinity: holder ? { machine_id: holder.machine_id, machine_name: holder.machine_name || "", at: now } : duty.affinity || null,
        updated_at: now,
      }),
      putOp("threads", threadId(), {
        duty_id: duty.key,
        project_id: project.key,
        owner_uid: project.owner_uid,
        author_type: "agent",
        author_id: "DutyBoard",
        kind: "note",
        message: `Paused: ${machineName} was put on this board, and its setup can change the toolchain, test command and worktree preparation this duty lands against. It picks up where it stopped${holder ? ` on ${holder.machine_name}` : ""} once "${setup.title}" is done.`,
        metadata: null,
        created_at: now,
      }),
    );
    if (duty.assigned_agent_id) {
      const aKey = agentKey(project.key, duty.assigned_agent_id);
      const agent = await ctx.store.get("agents", aKey);
      if (agent && agent.active_duty_id === duty.key) ops.push(...putAgent(aKey, agent, { active_duty_id: null, last_seen_at: now }));
    }
    events.push({
      id: duty.key,
      payload: { t: "duty", id: duty.key, status: "blocked", ...(duty.assigned_agent_id ? { ag: agentEvent(duty.assigned_agent_id, null, now) } : {}) },
    });
  }
  return { ops, events };
}

function releaseBlocker(duty, now) {
  return putDuty(duty, {
    ...NOT_WAITING, status: "queued", priority: "immediate_blocker", prio_rank: RANK.immediate_blocker,
    blocked_by: null, holder: null, lane: null, updated_at: now,
  });
}

/** Everything blocked behind `duty`, put back at the front of the queue, as ops. Answers their ids. */
async function unblockWaiting(ctx, duty, now, ops, except = null) {
  const { rows } = await ctx.store.query("duties", {
    where: [
      { field: "project_id", op: "=", value: duty.project_id },
      { field: "status", op: "=", value: "blocked" },
      { field: "blocked_by", op: "=", value: duty.key },
    ],
    limit: MAX_ACTIVE_READ,
  });
  const waitingDuties = rows.filter((row) => row.key !== except && !hasRecordedWait(row));
  for (const waiting of waitingDuties) ops.push(...releaseBlocker(waiting, now));
  return waitingDuties.map((r) => r.key);
}

/** The longest chain of blockers a new link is checked along. A longer one is refused, not trusted. */
export const MAX_BLOCKER_CHAIN = 20;
/**
 * The most duties one blocker is given to hold back. Its finish releases them in its own transaction
 * (`unblockWaiting`, which reads `MAX_ACTIVE_READ`), so one more than it can release would stay blocked.
 */
export const MAX_BLOCKED_BEHIND = 20;
/** The readiness item by which a daemon says it scopes and signs `duty_set_blocker` for its sessions. */
export const DUTY_LINKS_ITEM = "duty_links";
const isFinished = (duty) => duty.status === "done" || duty.status === "failed";

/**
 * Whether this caller's sessions may link duties. A machine's reach the board through its daemon, and
 * one from before this tool passes it through as it would any other: unsigned, so a session could
 * name another lane's duty as its own, and offered to a note review. Only a daemon that says it
 * guards the tool is let through. Anyone else is not a machine, and answers for its own agent id.
 *
 * It says so twice. On this request, in a header its transport sets (`ctx.clientGuards`): the stored
 * report alone outlives the daemon that made it, so one rolled back would be let through until its
 * own report replaced it. And in its readiness report, which is what the console shows.
 */
export async function linksDuties(ctx) {
  if (!ctx.caller.machineId) return true;
  if (!(ctx.clientGuards || []).includes(DUTY_LINKS_ITEM)) return false;
  const report = await ctx.store.get("machine_readiness", ctx.caller.machineId);
  return (report?.items || []).some((item) => item.key === DUTY_LINKS_ITEM && item.state === "ok");
}

/**
 * The blocker and everything it waits behind in turn, refusing a link that would make `duty` wait
 * for itself. Only a `blocked` duty waits: a `blocked_by` left on any other is not a link, and no
 * write that moves a duty to `blocked` keeps one (see `PARKED`).
 */
async function blockerChain(ctx, duty, blocker) {
  const chain = [blocker];
  for (let row = blocker; row.status === "blocked" && row.blocked_by;) {
    if (row.blocked_by === duty.key) {
      throw conflict(`duty '${blocker.key}' already waits for '${duty.key}', so each would wait for the other`, { cycle: [...chain.map((r) => r.key), duty.key] });
    }
    const next = await ctx.store.get("duties", row.blocked_by);
    if (!next || next.project_id !== duty.project_id || isFinished(next)) break;
    if (chain.length >= MAX_BLOCKER_CHAIN) {
      throw conflict(`duty '${blocker.key}' is at the end of more than ${MAX_BLOCKER_CHAIN} duties waiting for each other, which is too many to check for a loop`);
    }
    chain.push(next);
    row = next;
  }
  return chain;
}

/**
 * `POST /duty/blocker` — `{ duty_id, blocked_by, reason?, agent_id }`. Make one existing duty wait
 * for another: `duty_id` moves to `blocked` behind `blocked_by`, and returns to the front of the
 * queue when that one is done, failed or deleted, by the same release as a blocker filed with
 * `/duty/enqueue`. "A blocks B" is the same call with the two ids the other way round.
 *
 * An agent must be holding one of the two. Its own active duty parks and frees it; any other duty
 * can only be made to wait while nobody is working it. The link is written against the revision of
 * every duty in the blocker's chain, so two links that would close a loop between them cannot both
 * commit, and a blocker finishing meanwhile refuses the link instead of stranding the duty. A blocker
 * holds back at most `MAX_BLOCKED_BEHIND`, which is no more than its finish releases at once.
 */
export async function setDutyBlocker(ctx, body) {
  const duty = await loadDuty(ctx, body.duty_id);
  const project = await projectOfDuty(ctx.caller, duty, ctx.store);
  const blockerId = str(body.blocked_by, "blocked_by", { required: true, max: 64 });
  const reason = str(body.reason, "reason", { max: 500 });
  const agentId = agentIdFrom(ctx, body, { required: ctx.caller.kind === "agent" });
  const now = Date.now();
  if (!(await linksDuties(ctx))) {
    throw conflict("this machine runs a dutyboard that cannot link duties yet — update it: on it, run `alt update altlimit/dutyboard && dutyboard --service`");
  }

  if (blockerId === duty.key) throw badRequest("a duty cannot be blocked by itself");
  const blocker = await ctx.store.get("duties", blockerId);
  // A duty on another board is answered like one that does not exist: this caller has no view of it.
  if (!blocker || blocker.project_id !== project.key) throw notFound(`duty '${blockerId}' not found on this board`);
  if (blocker.kind === "note" || blocker.approval_required) throw conflict(`'${blocker.key}' is a note or an unapproved suggestion: nobody will work it, so nothing can wait for it`);
  if (isFinished(blocker)) throw conflict(`duty '${blocker.key}' is already ${blocker.status}, so there is nothing left to wait for`, { status: blocker.status });
  // Work waits for work. A review of notes, a setup or a rules duty is neither end of a link, so a
  // session holding one has nothing it may link.
  if ((duty.kind || "work") !== "work" || duty.approval_required || (blocker.kind || "work") !== "work") {
    throw conflict("only a work duty can be made to wait, and only for another work duty");
  }
  if (deliveryMember(duty) || deliveryMember(blocker)) {
    throw conflict("a delivery group orders its own duties: file the work as its child, or wait with duty_wait_children");
  }

  const result = { ok: true, duty_id: duty.key, status: "blocked", blocked_by: blocker.key };
  if (duty.status === "blocked" && duty.blocked_by === blocker.key && !hasRecordedWait(duty)) return { ...result, changed: false };

  const holds = (row) => row.status === "active" && row.assigned_agent_id === agentId;
  if (ctx.caller.kind === "agent" && !holds(duty) && !holds(blocker)) {
    throw conflict(`you are holding neither '${duty.key}' nor '${blocker.key}': an agent links only the duty it is working`);
  }
  if (duty.status === "active" && !(ctx.caller.kind === "agent" && holds(duty))) {
    throw conflict(`duty '${duty.key}' is being worked: only the agent holding it can park it`, { status: duty.status, assigned_agent_id: duty.assigned_agent_id || null });
  }
  if (duty.status !== "active" && duty.status !== "queued" && duty.status !== "blocked") {
    throw conflict(`duty '${duty.key}' is ${duty.status}, and cannot be made to wait`, { status: duty.status });
  }
  if (hasRecordedWait(duty)) throw conflict(`duty '${duty.key}' is already waiting for its ${duty.waiting_on || "deploy"}`);
  if (duty.status === "blocked" && duty.blocked_by) {
    const current = await ctx.store.get("duties", duty.blocked_by);
    if (current && current.project_id === project.key && !isFinished(current)) {
      throw conflict(`duty '${duty.key}' is already blocked by '${current.key}'`, { blocked_by: current.key });
    }
  }
  const chain = await blockerChain(ctx, duty, blocker);
  // Counted against the blocker's revision, which this write claims: two links cannot both be the last.
  const behind = await ctx.store.countAtMost("duties", [
    { field: "project_id", op: "=", value: project.key },
    { field: "status", op: "=", value: "blocked" },
    { field: "blocked_by", op: "=", value: blocker.key },
  ], MAX_BLOCKED_BEHIND);
  if (behind >= MAX_BLOCKED_BEHIND) {
    throw conflict(`duty '${blocker.key}' already has ${MAX_BLOCKED_BEHIND} duties waiting for it, which is the limit`, { waiting: behind });
  }
  const entries = await ctx.store.countAtMost("threads", [{ field: "duty_id", op: "=", value: duty.key }], MAX_THREAD_ENTRIES);
  if (entries >= MAX_THREAD_ENTRIES) {
    throw badRequest(`duty '${duty.key}' already has ${MAX_THREAD_ENTRIES} thread entries, which is the limit, so the link cannot be recorded on it`);
  }

  const parking = duty.status === "active";
  const ops = [
    ...putDuty(duty, {
      // Its own session parking it gives up the deploy report it was woken with. A duty nobody has
      // taken yet keeps the one waiting for whoever claims it.
      ...(parking ? PARKED : NOT_WAITING), status: "blocked", blocked_by: blocker.key, holder: null, lane: null, updated_at: now,
      // A daemon parking its own duty keeps it for the machine that has the worktree (see claimBlocker).
      ...(parking && body.affinity === true && ctx.caller.machineId ? { affinity: machineAffinity(ctx, now) } : {}),
    }),
    ...chain.flatMap((row) => putDuty(row, {})),
    putOp("threads", threadId(), {
      duty_id: duty.key,
      project_id: project.key,
      owner_uid: project.owner_uid,
      ...authorOf(ctx.caller, agentId),
      kind: "note",
      message: `Waiting for "${blocker.title}" (\`${blocker.key}\`) to be done or failed before this continues.${reason ? ` ${reason}` : ""}`,
      metadata: { blocked_by: blocker.key },
      created_at: now,
    }),
  ];
  let freed = null;
  if (parking) {
    const aKey = agentKey(project.key, agentId);
    const agent = await ctx.store.get("agents", aKey);
    if (agent && agent.active_duty_id === duty.key) {
      ops.push(...putAgent(aKey, agent, { active_duty_id: null, last_seen_at: now }));
      freed = agentId;
    }
  }
  await writeDutyOps(ctx, ops);
  await ctx.publish(project.key, duty.key, { t: "duty", id: duty.key, status: "blocked", ...(freed ? { ag: agentEvent(freed, null, now) } : {}) });
  return { ...result, changed: true };
}

/**
 * A machine's setup duty, then the board's rules duty, then everything else in queue order.
 *
 * Both change what every other duty runs against — the tools on the machine, the rules in the
 * prompt — and queue order alone put a newly linked machine to work on an older blocker before it
 * had installed anything. Stable, so the rest keep their priority and age order.
 */
const KIND_ORDER = { setup: 0, rules: 1 };
function firstThingsFirst(rows) {
  return rows
    .map((d, i) => ({ d, i, k: KIND_ORDER[d.kind] ?? 2 }))
    .sort((a, b) => a.k - b.k || a.i - b.i)
    .map((x) => x.d);
}

/** `status = active` on one board. Bounded: nothing about a board makes this large. */
export async function activeDuties(ctx, projectKey) {
  const { rows } = await ctx.store.query("duties", {
    where: [
      { field: "project_id", op: "=", value: projectKey },
      { field: "status", op: "=", value: "active" },
    ],
    limit: MAX_ACTIVE_READ,
  });
  return rows;
}

function foreignMachines(ctx, duties) {
  return [...new Set(duties.map(duty => duty.affinity?.machine_id)
    .filter(id => id && id !== ctx.caller.machineId))];
}

export function dutyRunnerTooOld(ctx, duty) {
  return duty.agent_options != null && ctx.caller.machineId && olderRelease(ctx.clientVersion || ctx.caller.machineRow?.cli_version, "2.30.0");
}

/**
 * Why `agentId` may not claim this duty, or null when it may.
 *
 * A reservation is absolute: a setup duty installs tools on ONE machine, and done anywhere else it
 * is done on the wrong computer. Affinity is not: it keeps a parked duty for the machine whose
 * worktree has the half-finished work, but only while that machine is there to pick it up.
 */
/**
 * A board with a team needs a runner that knows its role: an older one would work the duty as if it
 * were alone, and then be refused when it tried to finish what a reviewer has to see first.
 */
export function rosterTooOld(ctx, duty, teamed) {
  return teamed && (duty.kind || "work") === "work" && !!ctx.caller.machineId && olderRelease(ctx.clientVersion || ctx.caller.machineRow?.cli_version, ROSTER_MIN_RELEASE);
}

function claimBlocker(ctx, duty, agentId, present, now, teamed = false) {
  const delayed = delayBlocker(duty, now);
  if (delayed) return delayed;
  if (dutyRunnerTooOld(ctx, duty)) return "this duty's model priority requires dutyboard 2.30.0 or later";
  if (rosterTooOld(ctx, duty, teamed)) return `this board has a team, which needs dutyboard ${ROSTER_MIN_RELEASE} or later on the machine`;
  if (teamed && duty.agent_options == null && (duty.kind || "work") === "work" && ctx.caller.machineId) {
    const mine = ctx.caller.machineRow?.agent_options;
    if (Array.isArray(mine) && !mine.some((o) => !o.disabled)) return "this machine has no agent/model combination enabled to work a role with";
  }
  if (duty.agent_options != null && ctx.caller.machineId && !duty.agent_options.some((choice) =>
    (ctx.caller.machineRow?.agent_options || []).some((allowed) => !allowed.disabled && choice.agent === allowed.agent && (choice.model || "") === (allowed.model || "") && (choice.effort || "") === (allowed.effort || "")))) {
    return "this machine has no enabled combination matching this duty's model priority";
  }
  if (duty.kind === "note" || duty.approval_required) return "this note or suggestion needs human approval before it can be worked";
  if (duty.reserved_for && !reservedTo(duty.reserved_for, agentId)) {
    return `duty '${duty.key}' is reserved for '${duty.reserved_for}'`;
  }
  const affinity = duty.affinity;
  if (affinity && affinity.machine_id !== ctx.caller.machineId) {
    const online = present.get(affinity.machine_id);
    const waiting = online === true || (online == null && now - (affinity.at || 0) < AFFINITY_GRACE_MS);
    if (waiting) return `duty '${duty.key}' is parked on machine '${affinity.machine_name || affinity.machine_id}', which will resume it`;
  }
  return null;
}

// Group metadata and child/agent changes always commit against the same root revision.
async function deliveryRootOf(ctx, child) {
  const root = await ctx.store.get("duties", child.delivery_parent_id);
  if (!root || root.project_id !== child.project_id || root.delivery_parent_id ||
      deliveryGroup(root)?.machine_id !== child.delivery_machine_id ||
      !root.delivery_group?.members.includes(child.key)) {
    throw conflict("the delivery parent or its membership is unavailable");
  }
  return root;
}

async function deliveryChildrenOf(ctx, root) {
  const { members, machine_id: machine } = root.delivery_group;
  if (members.length > DELIVERY_CHILD_LIMIT) throw conflict("invalid delivery group size");
  const found = await ctx.store.getMany("duties", members);
  return members.map((id) => {
    const child = found.get(id);
    if (!child || child.project_id !== root.project_id || child.kind !== "work" ||
        child.delivery_parent_id !== root.key || child.delivery_machine_id !== machine ||
        child.delivery_protocol !== 1) throw conflict("a delivery child is unavailable");
    return child;
  });
}

const waitingForChildren = (duty) => duty.status === "blocked" && duty.waiting_on === "children";
const groupFinished = (counts) => counts.total === counts.terminal;
const deliveryChildRunnable = (child, root) => root && root.project_id === child.project_id &&
  waitingForChildren(root) && deliveryGroup(root)?.phase === "open" &&
  root.delivery_group.machine_id === child.delivery_machine_id && root.delivery_group.members.includes(child.key) &&
  !excludedChild(child);

function deliveryHeld(duty, agentId) {
  if (duty.status !== "active" || duty.assigned_agent_id !== agentId) {
    throw conflict("this delivery duty must be active and held by the requesting agent");
  }
}

function mutableDelivery(duty, group) {
  if (group.phase !== "open") throw conflict("the delivery group is frozen");
  if (group.pending?.duty_id === duty.key) throw conflict("settle this child's pending contribution first");
}

function releaseToChildren(ctx, now) {
  return {
    ...PARKED, status: "blocked", waiting_on: "children", blocked_by: null,
    holder: null, lane: null, affinity: machineAffinity(ctx, now), updated_at: now,
  };
}

function releaseFromChildren(now) {
  return {
    ...NOT_WAITING, status: "queued", blocked_by: null, holder: null, lane: null,
    priority: "immediate_blocker", prio_rank: RANK.immediate_blocker, updated_at: now,
  };
}

function pendingDeliveryContribution(duty) {
  const { previous, ...current } = duty.delivery_contribution;
  const receipt = acceptedContribution(duty) ? current : previous;
  return { state: "pending", ...(receipt ? { previous: receipt } : {}) };
}

function childTransition(root, duty, next, ops, now) {
  const group = root.delivery_group;
  mutableDelivery(duty, group);
  const counts = changeDeliveryCounts(group.counts, duty, next);
  const woke = waitingForChildren(root) && groupFinished(counts);
  const resumedWait = root.status === "queued" && groupFinished(group.counts) && !groupFinished(counts);
  ops.push(...putDuty(root, {
    delivery_group: { ...group, counts },
    ...(woke ? releaseFromChildren(now) : {}),
    ...(resumedWait ? { ...NOT_WAITING, status: "blocked", waiting_on: "children", blocked_by: null, updated_at: now } : {}),
  }));
  return { id: root.key, ...(woke || resumedWait ? { status: woke ? "queued" : "blocked" } : {}) };
}

async function publishDelivery(ctx, project, root) {
  await ctx.publish(project, root.id, { t: "duty", ...root });
}

/** Return children oldest first. A child whose parent expired retains its relationship. */
export async function listDeliveryChildren(ctx, body) {
  if (ctx.caller.scope === "submit") throw forbidden("submit credentials cannot read delivery groups");
  const duty = await loadDuty(ctx, body.duty_id);
  const project = await projectOfDuty(ctx.caller, duty, ctx.store);
  const limit = intIn(body.limit, "limit", 1, DELIVERY_CHILD_LIMIT, 20);
  const cursor = str(body.cursor, "cursor", { max: 4000 }) || undefined;
  const id = duty.delivery_parent_id || duty.key;
  const root = duty.delivery_parent_id ? await ctx.store.get("duties", id) : duty;
  if (!root || root.project_id !== project.key || !root.delivery_group) {
    return { parent_id: id, parent: null, counts: null, children: [], cursor: null };
  }
  const page = await ctx.store.query("duties", {
    where: [{ field: "project_id", op: "=", value: project.key }, { field: "delivery_parent_id", op: "=", value: id }],
    order: [{ field: "created_at", dir: "asc" }],
    limit, cursor,
  });
  return {
    parent_id: id,
    parent: { id, title: root.title, status: root.status, delivery_group: deliverySummary(root) },
    counts: root.delivery_group.counts,
    children: page.rows.map((child) => ({
      id: child.key, title: child.title, status: child.status, role: child.role || null,
      ...deliveryView(child),
      ...(excludedChild(child) ? { exclusion_reason: child.delivery_contribution.reason } : {}),
      outcome_summary: clip(child.outcome_summary, 400) || null,
    })),
    cursor: page.rows.length === limit ? page.cursor : null,
  };
}

export async function waitDeliveryChildren(ctx, body) {
  const agentId = agentIdFrom(ctx, body, { required: true });
  const root = await loadDuty(ctx, body.duty_id);
  const project = await projectOfDuty(ctx.caller, root, ctx.store);
  await requireDeliveryMachine(ctx, body, root);
  const group = deliveryGroup(root);
  if (group?.phase !== "open") throw conflict("an open delivery parent is required");
  const message = prose(body.message, "message", { required: true, max: 4000 });
  const reply = { ok: true, duty_id: root.key, delivery_protocol: 1, generation: group.generation };
  if (waitingForChildren(root) && root.assigned_agent_id === agentId) return { ...reply, status: "blocked", ready: false };
  deliveryHeld(root, agentId);
  if (groupFinished(group.counts)) return { ...reply, status: "active", ready: true };

  const entries = await ctx.store.countAtMost("threads", [{ field: "duty_id", op: "=", value: root.key }], MAX_THREAD_ENTRIES);
  if (entries >= MAX_THREAD_ENTRIES) throw conflict("this delivery parent's thread is full");
  const now = Date.now();
  const ops = [
    ...putDuty(root, releaseToChildren(ctx, now)),
    putOp("threads", threadId(), {
      duty_id: root.key, project_id: project.key, owner_uid: project.owner_uid,
      ...authorOf(ctx.caller, agentId), kind: "checkpoint", message, metadata: { waiting_on: "children" }, created_at: now,
    }),
  ];
  const key = agentKey(project.key, agentId);
  const agent = await ctx.store.get("agents", key);
  if (agent?.active_duty_id === root.key) ops.push(...putAgent(key, agent, { active_duty_id: null, last_seen_at: now }));
  await writeDutyOps(ctx, ops);
  await ctx.publish(project.key, root.key, { t: "duty", id: root.key, status: "blocked", ag: agentEvent(agentId, null, now) });
  return { ...reply, status: "blocked", ready: false };
}

export async function excludeDeliveryChild(ctx, body) {
  requireHuman(ctx.caller);
  const child = await loadDuty(ctx, body.duty_id);
  const project = await projectOfDuty(ctx.caller, child, ctx.store, { ownerOnly: true });
  const reason = prose(body.reason, "reason", { required: true, max: 1000 });
  if (!child.delivery_parent_id || !terminalDeliveryChild(child) ||
      child.delivery_contribution?.state !== "pending" || child.delivery_contribution.previous) {
    throw conflict("only a terminal delivery child that has never contributed may be excluded");
  }
  const now = Date.now();
  const next = { delivery_contribution: { state: "excluded", reason, at: now }, updated_at: now };
  const ops = [
    ...putDuty(child, next),
    putOp("threads", threadId(), {
      duty_id: child.key, project_id: project.key, owner_uid: project.owner_uid, ...authorOf(ctx.caller),
      kind: "checkpoint", message: reason, metadata: { delivery_contribution: "excluded" }, created_at: now,
    }),
  ];
  const parent = childTransition(await deliveryRootOf(ctx, child), child, { ...child, ...next }, ops, now);
  await writeDutyOps(ctx, ops);
  await publishDelivery(ctx, project.key, { id: child.key });
  await publishDelivery(ctx, project.key, parent);
  return { ok: true, duty_id: child.key, parent_id: parent.id, state: "excluded" };
}

const repoNames = (repos) => repos.map((repo) => repo.name);
const sameRepoNames = (left, right) => left.length === right.length && left.every((name, i) => name === right[i]);
const sameRepoHeads = (left, right) => left.length === right.length &&
  left.every(({ name, head }, i) => name === right[i].name && head === right[i].head);

// One bounded replay record per logical operation. Reserve settlement in the same record;
// an accepted begin or seal can always be acknowledged or rolled back even at the cap.
const DELIVERY_OPERATION_LIMITS = { prepare: 64, begin: 256, seal: 64, abandon: 64 };
const DELIVERY_SETTLEMENT_OF = { ack: "begin", abort: "begin", unseal: "seal", result: "seal" };
const deliveryOperationReceipt = (action, body) => {
  if (action === "prepare") return { unpublished: deliveryProof(body, "unpublished"), repos: deliveryRepositories(body.repos, action) };
  if (action === "ack") return { no_changes: oneOf(body.no_changes, "no_changes", [true, false]), repos: deliveryRepositories(body.repos, action) };
  if (action === "abort") return { refs_unchanged: deliveryProof(body, "refs_unchanged") };
  if (action === "unseal") return { unpublished: deliveryProof(body, "unpublished") };
  if (action === "seal" || action === "result") return { repos: deliveryRepositories(body.repos, action) };
  return {};
};

/** Machine-only actions. The daemon attests to local Git and test outcomes. */
export async function deliveryOperation(ctx, body, action) {
  const duty = await loadDuty(ctx, body.duty_id);
  const project = await projectOfDuty(ctx.caller, duty, ctx.store);
  await requireDeliveryMachine(ctx, body, duty);
  const agentId = agentIdFrom(ctx, body, { required: true });
  deliveryHeld(duty, agentId);
  const generation = deliveryGeneration(body.generation);
  const id = deliveryOperationId(body.operation_id);
  const receipt = deliveryOperationReceipt(action, body);
  const childAction = action === "begin" || action === "ack" || action === "abort";
  if (childAction ? !duty.delivery_parent_id : !!duty.delivery_parent_id) throw conflict("this delivery action requires the other duty type");
  const root = childAction ? await deliveryRootOf(ctx, duty) : duty;
  const group = deliveryGroup(root);
  const ledger = root.delivery_ops || [];
  const previous = ledger.find((entry) => entry.id === id);
  const digest = sha256Hex(JSON.stringify([duty.key, action, generation, receipt]));
  const settlement = DELIVERY_SETTLEMENT_OF[action];

  if (previous) {
    const replay = replayDeliveryOperation(previous, action, digest, duty.key, root.key);
    if (replay) return replay;
    if (previous.start.action !== settlement) throw conflict("operation_id already used for a different delivery request");
  } else if (settlement) {
    throw conflict("unknown delivery operation");
  } else if (ledger.filter((entry) => entry.start.action === action).length >= DELIVERY_OPERATION_LIMITS[action]) {
    throw conflict("this delivery group has reached its operation limit");
  }
  if (generation !== (group?.generation ?? 0)) throw conflict("delivery generation changed", { generation: group?.generation ?? 0 });
  if (action !== "prepare" && !group) throw conflict("prepare a delivery group first");

  const now = Date.now();
  const ops = [];
  const set = {};
  let board = null;
  const next = group ? { ...group } : {
    protocol: 1, phase: "open", machine_id: ctx.caller.machineId, generation: 0,
    members: [], counts: emptyDeliveryCounts(), pending: null, heads: [], seal: null,
  };
  if (action === "prepare") {
    board = await prepareDelivery(ctx, root, project, next, receipt.repos);
    set.delivery_parent_id = null;
    set.delivery_retained = true;
  } else if (action === "abandon") {
    // A group no child ever joined is given up, and its parent delivers as any other duty.
    if (next.phase !== "open" || next.pending || next.seal || next.counts.total || next.members.length) {
      throw conflict("only an open delivery group no child has joined can be abandoned");
    }
    set.delivery_retained = false;
  } else if (childAction) {
    if (action === "begin") await reviewDelivery(ctx, project, duty);
    const child = changeContribution(root, duty, next, id, action, receipt, now);
    if (action === "ack") next.counts = changeDeliveryCounts(next.counts, duty, { ...duty, ...child });
    // A begin/abort also guards the child so release of its holder cannot race this operation.
    ops.push(...putDuty(duty, child));
  } else {
    await changePublication(ctx, root, project, next, id, action, receipt.repos, set, now);
  }

  const step = { action, digest, generation: next.generation };
  set.delivery_ops = previous ? ledger.map((entry) => entry.id === id ? { ...entry, end: step } : entry)
    : [...ledger, { id, start: step }];
  // An abandoned group leaves only its abandonment to replay: a later group starts its history afresh.
  if (action === "abandon") set.delivery_ops = [{ id, start: step }];
  const writes = [...ops, ...putDuty(root, { ...set, delivery_group: action === "abandon" ? null : next, updated_at: now })];
  try {
    if (board) {
      const written = await writeDutyOps(ctx, writes, () => writeBoard(ctx, project.key, (current) => {
        if (boardRev(current) !== boardRev(board)) throw conflict("the board changed during delivery preparation; try again");
        return { set: {}, ops: writes };
      }));
      if (!written) throw conflict("the board is no longer available for delivery preparation");
    } else {
      await writeDutyOps(ctx, writes);
    }
  } catch (err) {
    if (err.status === 409) {
      const current = await ctx.store.get("duties", root.key);
      const saved = current?.delivery_ops?.find((entry) => entry.id === id);
      const replay = saved && replayDeliveryOperation(saved, action, digest, duty.key, root.key);
      if (replay) return replay;
    }
    throw err;
  }
  await publishDelivery(ctx, project.key, { id: root.key });
  if (childAction) await publishDelivery(ctx, project.key, { id: duty.key });
  return deliveryReply(action, duty.key, root.key, id, next.generation);
}

// Settlements that undo their start: replaying that start must not claim what was given back.
const DELIVERY_ROLLBACKS = new Set(["abort", "unseal"]);

function replayDeliveryOperation(entry, action, digest, dutyId, rootId) {
  // By value: a runtime may hand back a fresh object on every read of the same field.
  const isStart = entry.start.action === action;
  const step = isStart ? entry.start : entry.end;
  if (!step) return null;
  if (step.digest !== digest) throw conflict("operation_id already used for a different delivery request");
  if (isStart && entry.end) {
    if (DELIVERY_ROLLBACKS.has(entry.end.action)) {
      throw conflict(`this delivery ${action} was rolled back by ${entry.end.action}; start a new operation`,
        { reason: "rolled_back", settled_by: entry.end.action });
    }
    // A seal replayed after its result answers what the group is now: delivered.
    if (entry.end.action === "result") return deliveryReply("result", dutyId, rootId, entry.id, entry.end.generation);
  }
  return deliveryReply(action, dutyId, rootId, entry.id, step.generation);
}

function deliveryReply(action, dutyId, rootId, operationId, generation) {
  const phase = { seal: "sealed", result: "delivered", abandon: "abandoned" }[action] || "open";
  return {
    ok: true, duty_id: dutyId, parent_id: rootId, delivery_protocol: 1, generation, operation_id: operationId, phase,
    ...(action === "begin" ? { reserved_generation: generation + 1 } : {}),
  };
}

async function reviewDelivery(ctx, project, duty) {
  const roster = await rosterInForce(ctx, project.key);
  const role = roleFor(roster, duty);
  refuseUnreviewed(roster, role);
  if (roster?.roles.some((candidate) => candidate.reviews) && !role?.reviews) {
    throw conflict("a reviewer must accept this delivery");
  }
  await unreadNotes(ctx, duty, "done");
}

async function prepareDelivery(ctx, root, project, group, repos) {
  if ((root.kind || "work") !== "work" || root.approval_required || root.schedule_id || root.acceptance_of || root.acceptance_duty_id ||
      root.delivery_group && !deliveryGroup(root) || root.delivery_started || root.deploy_report || root.pending_outcome) {
    throw conflict("delivery groups start with unpublished work outside schedules and acceptance");
  }
  mutableDelivery(root, group);
  const board = await ctx.store.get("projects", project.key);
  if (!board || board.removing) throw conflict("the board is being removed");
  if (isFolderBoard(board)) throw conflict("delivery groups require a repository workspace");
  if (!root.delivery_group && (root.split_from || await ctx.store.countAtMost("duties", [
    { field: "project_id", op: "=", value: project.key },
    { field: "split_from", op: "=", value: root.key },
  ], 1))) throw conflict("finish the existing legacy split as a separate delivery");
  const profile = board.profile;
  const names = [...(profile?.repo_url ? ["_main"] : []), ...(profile?.repos || []).map((repo) => repo.name)].sort();
  if (!names.length || !sameRepoNames(repoNames(repos), names) || !repos.some((repo) => repo.head)) {
    throw conflict("prepare must name the configured repositories and at least one committed seed");
  }
  if (group.heads.length) {
    if (!sameRepoNames(repoNames(group.heads), names) || group.heads.some((repo, index) => repo.head && !repos[index].head)) {
      throw conflict("this group's repositories and existing seeds must be retained");
    }
    if (!sameRepoHeads(group.heads, repos)) group.generation++;
  }
  group.heads = repos;
  return board;
}

function changeContribution(root, duty, group, id, action, receipt, now) {
  if (group.phase !== "open" || !waitingForChildren(root) || duty.delivery_contribution.state !== "pending") {
    throw conflict("contributions require an open group waiting for an unfinished child");
  }
  if (action === "begin") {
    if (group.pending) throw conflict("another contribution is pending");
    group.pending = { duty_id: duty.key, operation_id: id, generation: group.generation + 1 };
    return {};
  }
  if (group.pending?.operation_id !== id || group.pending.duty_id !== duty.key) {
    throw conflict("this contribution reservation is no longer pending");
  }
  group.pending = null;
  if (action === "abort") return {};

  const bases = new Map(group.heads.map(({ name, head }) => [name, head]));
  const changed = receipt.repos.some(({ base, head }) => base !== head);
  if (receipt.repos.some(({ name, base }) => !bases.has(name) || (bases.get(name) && bases.get(name) !== base)) ||
      receipt.no_changes === changed) {
    throw conflict("the contribution must match the current repository seeds and its no_changes flag");
  }
  const heads = new Map(receipt.repos.map(({ name, head }) => [name, head]));
  group.heads = group.heads.map((repo) => heads.has(repo.name) ? { ...repo, head: heads.get(repo.name) } : repo);
  group.generation++;
  const { previous } = duty.delivery_contribution;
  return {
    delivery_contribution: {
      state: receipt.no_changes ? "no_changes" : "integrated", generation: group.generation,
      operation_id: id, repos: receipt.repos, at: now, ...(previous ? { previous } : {}),
    },
    updated_at: now,
  };
}

async function changePublication(ctx, root, project, group, id, action, repos, set, now) {
  if (action === "seal") {
    if (group.phase !== "open" || group.pending || !group.counts.total || !groupFinished(group.counts)) {
      throw conflict("delivery can only seal an open group whose children are all terminal");
    }
    await reviewDelivery(ctx, project, root);
    const children = await deliveryChildrenOf(ctx, root);
    if (children.some((child) => !excludedChild(child) && (child.status !== "done" || !acceptedContribution(child)))) {
      throw conflict("every child needs an accepted contribution or owner exclusion");
    }
    if (!sameRepoHeads(repos, group.heads.filter((repo) => repo.head))) throw conflict("seal HEADs must match the combined accumulator");
    group.phase = "sealed";
    group.seal = { operation_id: id, generation: group.generation, repos };
    return;
  }
  if (group.phase !== "sealed" || group.seal?.operation_id !== id) throw conflict("this delivery seal is no longer pending");
  if (action === "unseal") {
    group.phase = "open";
    group.seal = null;
    return;
  }
  if (!sameRepoNames(repoNames(repos), repoNames(group.seal.repos)) ||
      repos.some((repo, index) => repo.mode === "no_changes" && repo.head !== group.seal.repos[index].head)) {
    throw conflict("delivery result must settle every repository in the seal");
  }
  group.phase = "delivered";
  set.delivery_result = { operation_id: id, generation: group.generation, repos, at: now };
}

/**
 * `POST /duty/get` — one duty as it stands now.
 *
 * An agent otherwise only ever sees a duty through poll and claim, which is enough to work it and
 * not enough to supervise it: a daemon whose session has just exited needs to know whether the duty
 * was finished, parked, failed or is still held, and why.
 */
export async function getDuty(ctx, body) {
  const duty = await loadDuty(ctx, body.duty_id);
  await projectOfDuty(ctx.caller, duty, ctx.store);
  const project = duty.kind === "note" ? await ctx.store.get("projects", duty.project_id) : null;
  const linked = duty.kind === "note" ? await noteSuggestions(ctx, duty, body.suggestions_cursor) : null;
  // A session reading the duty it holds is told its role again: a runner that restarted reads the
  // duty here, not through a claim.
  const roster = ctx.caller.kind === "agent" && ctx.caller.scope !== "submit" && (duty.kind || "work") === "work" ? await rosterInForce(ctx, duty.project_id) : null;
  const deliveryDetails = ctx.caller.scope !== "submit";
  const deliveryParent = deliveryDetails && duty.delivery_parent_id
    ? await ctx.store.get("duties", duty.delivery_parent_id) : null;
  return {
    ...(roster ? { roster: roleContext(roster, duty) } : {}),
    ...(linked ? { suggestions: linked.rows.map(d => ({ ...briefOf(d, { full: true }), review_duty_id: d.spawned_by, outcome_summary: d.outcome_summary || null })), suggestions_cursor: linked.cursor } : {}),
    duty: {
      ...briefOf(duty, { full: true }),
      ...(deliveryDetails ? deliveryView(duty, true) : {}),
      ...(deliveryDetails && duty.delivery_parent_id ? {
        delivery_parent_available: deliveryParent?.project_id === duty.project_id && !!deliveryParent.delivery_group,
      } : {}),
      ...(deliveryDetails && duty.delivery_group ? {
        delivery_heads: duty.delivery_group.heads,
        delivery_pending: duty.delivery_group.pending,
        delivery_seal: duty.delivery_group.seal,
      } : {}),
      ...(roster ? { agent_options: dutyOptions(ctx, roster, duty), role: roleFor(roster, duty).id } : {}),
      handoffs: duty.handoffs || 0,
      bounces: duty.bounces || 0,
      role_trail: duty.role_trail || [],
      ...(duty.kind === "note" ? { has_suggestions: (await noteSuggestionFlags(ctx, duty.project_id, [duty], recordBudget(ctx, RECORD_CALLS, RECORD_MS))).flags.get(duty.key) } : {}),
      ...(duty.kind === "note" && project?.notes_review_duty_id ? { review_duty_id: project.notes_review_duty_id } : {}),
      outcome_summary: duty.outcome_summary || null,
      last_question: duty.last_question || null,
      attachment_count: duty.attachment_count || 0,
      expect_files: duty.expect_files || 0,
      expire_after_days: duty.expire_after_days || 0,
      expires_at: duty.expires_at || null,
      affinity: duty.affinity || null,
      // Waiting for its deploy, or woken with how it went (`/duty/deploy-wait`, `/duty/deploy-report`).
      waiting_on: duty.waiting_on || null,
      waiting_for: duty.waiting_for || null,
      wake_at: duty.wake_at || null,
      pending_outcome: duty.pending_outcome || null,
      pending_report: duty.pending_report || null,
      deploy_report: duty.deploy_report || null,
      spawned_by: duty.spawned_by || null,
      blocked_by: duty.blocked_by || null,
      // Set when a schedule filed this duty: the console says so rather than leaving a duty that
      // appeared at 9am on Monday looking like one nobody can account for.
      schedule_id: duty.schedule_id || null,
      // The duty this one was split out of, the duty that checks its pieces together, or the duty
      // whose pieces this one checks.
      split_from: duty.split_from || null,
      acceptance_duty_id: duty.acceptance_duty_id || null,
      acceptance_of: duty.acceptance_of || null,
      // How long agents' sessions have run on it, as their machines reported.
      usage: usageView(await ctx.store.get("duty_usage", duty.key)),
      external_ref: duty.external_ref || null,
      metadata: duty.metadata || null,
      created_by_name: duty.created_by_name || null,
      created_at: duty.created_at,
      updated_at: duty.updated_at,
    },
  };
}

const usageView = (row) => {
  const out = { ms: (row && row.ms) || 0, sessions: (row && row.sessions) || 0 };
  if (row && (row.input_tokens || row.cache_read_tokens || row.cache_create_tokens || row.output_tokens || row.cost_usd)) {
    out.input_tokens = row.input_tokens || 0;
    out.cache_read_tokens = row.cache_read_tokens || 0;
    out.cache_create_tokens = row.cache_create_tokens || 0;
    out.output_tokens = row.output_tokens || 0;
    out.cost_usd = row.cost_usd || 0;
  }
  return out;
};

/** Read a page of any lane without polling or touching an agent's state. */
export async function listDuties(ctx, body) {
  const project = await resolveProject(ctx.caller, body.project_id, ctx.store);
  const status = oneOf(body.status, "status", [...STATUSES, "any"], "any");
  const limit = intIn(body.limit, "limit", 1, 50, 25);
  const { rows, cursor } = await ctx.store.query("duties", {
    where: [{ field: "project_id", op: "=", value: project.key }, ...(status === "any" ? [] : [{ field: "status", op: "=", value: status }])],
    order: [{ field: "updated_at", dir: "desc" }], limit,
    cursor: str(body.cursor, "cursor", { max: 4000, fallback: "" }) || undefined,
  });
  return { project_id: project.key, duties: rows.map(d => ({ ...briefOf(d, { full: true }), outcome_summary: d.outcome_summary || null, last_question: d.last_question || null })), cursor: rows.length === limit ? cursor : null };
}

/** Duties per page of `/duty/changes`. */
const MAX_CHANGES = 100;

/**
 * `POST /duty/changes` — the duties this token filed that moved since `since`, oldest change first.
 *
 * Polling for what a webhook would have said, for a caller with nowhere to receive one: keep the
 * `next_since` it answers and pass it back. A duty that moves twice between polls is listed once,
 * as it stands now.
 */
export async function listChanges(ctx, body) {
  const caller = requireAgent(ctx.caller);
  await resolveProject(caller, body.project_id, ctx.store);
  if (!caller.tokenKey) throw forbidden("changes are listed per token — call this with a db_… project token");
  const since = intIn(body.since, "since", 0, Number.MAX_SAFE_INTEGER, 0);
  const limit = intIn(body.limit, "limit", 1, MAX_CHANGES, 50);
  const { rows } = await ctx.store.query("duties", {
    where: [
      { field: "filed_by_token", op: "=", value: caller.tokenKey },
      { field: "updated_at", op: ">", value: since },
    ],
    order: [{ field: "updated_at", dir: "asc" }],
    limit,
  });
  // One transition can stamp two of its duties with the same millisecond — finishing one puts its
  // parent back in the queue. A full page that ends inside such a millisecond would skip the rest
  // of it next time, so that millisecond is left for the next page whole.
  const more = rows.length === limit;
  const last = rows.length ? rows[rows.length - 1].updated_at : since;
  const page = more && rows[0].updated_at !== last ? rows.filter((d) => d.updated_at !== last) : rows;
  return {
    more,
    duties: page.map((d) => ({
      ...briefOf(d, { full: true }),
      outcome_summary: d.outcome_summary || null,
      last_question: d.last_question || null,
      attachment_count: d.attachment_count || 0,
      external_ref: d.external_ref || null,
      metadata: d.metadata || null,
      updated_at: d.updated_at,
    })),
    next_since: page.length ? page[page.length - 1].updated_at : since,
  };
}

/** `POST /duty/thread` — the decision log for one duty, oldest first. */
export async function listThread(ctx, body) {
  const duty = await loadDuty(ctx, body.duty_id);
  // This endpoint used to be the one duty-scoped route with no ownership check on it:
  // `loadDuty` trusted its callers to check, and this caller did not. Any signed-in
  // person, or any agent token for any board, could read any decision log by naming a
  // duty id. Ids are ULIDs and not guessable, which is not an access control.
  await projectOfDuty(ctx.caller, duty, ctx.store);
  const limit = intIn(body.limit, "limit", 1, 100, 20);
  const { rows } = await ctx.store.query("threads", {
    where: [{ field: "duty_id", op: "=", value: duty.key }],
    order: [{ field: "created_at", dir: "asc" }],
    limit,
  });
  return {
    duty_id: duty.key,
    entries: rows.map((t) => ({
      id: t.key,
      author_type: t.author_type,
      author_id: t.author_id,
      kind: t.kind,
      message: t.message,
      metadata: t.metadata || null,
      created_at: t.created_at,
    })),
  };
}

// --- transitions ----------------------------------------------------------

/** `POST /duty/claim` — queued → active, for exactly one agent. */
export async function claimDuty(ctx, body) {
  const agentId = agentIdFrom(ctx, body, { required: true });
  const duty = await loadDuty(ctx, body.duty_id);
  const project = await projectOfDuty(ctx.caller, duty, ctx.store);
  const now = Date.now();
  let deliveryRoot = null;
  const protocol = requestDeliveryProtocol(body);
  if (deliveryMember(duty)) {
    await requireDeliveryMachine(ctx, { delivery_protocol: protocol }, duty);
    if (duty.delivery_parent_id) {
      deliveryRoot = await deliveryRootOf(ctx, duty);
      if (!deliveryChildRunnable(duty, deliveryRoot)) throw conflict("the delivery parent is not waiting for children");
    }
  }

  if (duty.status !== "queued") {
    throw conflict(`duty '${duty.key}' is ${duty.status}, not queued`, { status: duty.status });
  }
  // The board row carries how many duties may be active at once, which rules are current and whether
  // it has a team — all of which a claim needs and `projectOfDuty` deliberately does not read.
  const board = await ctx.store.get("projects", project.key);
  const blocker = claimBlocker(ctx, duty, agentId, await machinesPresent(ctx, foreignMachines(ctx, [duty])), now, hasRoster(board));
  if (blocker) throw conflict(blocker, { eligible_at: duty.eligible_at ?? null, reserved_for: duty.reserved_for || null, affinity: duty.affinity || null });
  if (duty.kind !== "setup" && (await hasUnfinished(ctx, project.key, [{ field: "kind", op: "=", value: "setup" }]))) {
    // Worded like the exclusive refusal below, which a daemon already reads as "the board is busy".
    throw conflict("a machine's setup has the board to itself until it finishes", { waiting_for: "setup" });
  }

  await withinBudget(ctx, duty, board, project, now, deliveryRoot);
  const [active, roster] = await Promise.all([activeDuties(ctx, project.key), hasRoster(board) ? rosterInForce(ctx, project.key) : null]);
  const lane = pickLane(duty, board, active, project.key);
  // The role this claim works as. A duty filed before the board had a team, or naming a role the team
  // no longer has, starts with whoever reads new duties first.
  const role = roleFor(roster, duty);

  const aKey = agentKey(project.key, agentId);
  const agent = (await ctx.store.get("agents", aKey)) || newAgent(project, agentId, now);
  let activeId = agent.active_duty_id;
  if (activeId && activeId !== duty.key) {
    // The agent row can name a duty that is no longer this agent's — deleted, or moved by a person
    // — when nothing polled in between to heal it. The duty row is the truth, as in poll.
    const held = await ctx.store.get("duties", activeId);
    if (!held || held.status !== "active" || held.assigned_agent_id !== agentId) activeId = null;
  }
  if (activeId && activeId !== duty.key) {
    // The single-active invariant, reported so the agent knows what to finish first.
    throw conflict(`agent '${agentId}' already holds duty '${activeId}'`, {
      active_duty_id: activeId,
    });
  }

  // The mutex. A unique index on agents.active_duty_id means two agents cannot both hold
  // one duty: the second transaction to write that value is refused by the datastore, and
  // the whole transaction fails, so the duty is not modified either.
  //
  // This replaced a compare-after-write, which could not work and did not. Both claimers
  // wrote, then both read back — and whoever read before the other wrote saw itself and
  // walked away believing it had won. Two agents in ten got the same duty, measured, which
  // is the exact failure that check was written to prevent.
  //
  // Nulls do not collide, which is what makes this usable: every idle agent has
  // active_duty_id null, and any number of them may.
  await Promise.all([
    ctx.store.ensureUniqueIndex("agents", ["active_duty_id"]),
    ctx.store.ensureUniqueIndex("duties", ["holder"]),
    ctx.store.ensureUniqueIndex("duties", ["lane"]),
  ]);

  const claimed = {
    ...stripMeta(duty),
    ...NOT_WAITING,
    blocked_by: null,
    status: "active",
    assigned_agent_id: agentId,
    holder: holderKey(project.key, agentId),
    lane,
    // Whoever claims it now has the work; a worktree left on another machine is that machine's
    // to clean up, and the daemon that parks it again sets this again.
    affinity: null,
    // The claim hands over every note on the duty so far; finishing it is refused while there are
    // newer ones the session has not been shown (see unreadNotes).
    notes_seen_at: now,
    // When this claim started, kept apart from `updated_at`, which every checkpoint moves: "running
    // for 40m" on the boards page has to mean since the agent took it, not since it last spoke.
    claimed_at: now,
    updated_at: now,
    ...(role ? { role: role.id, role_trail: [...new Set([...(duty.role_trail || []), role.id])].slice(-MAX_ROLE_TRAIL) } : {}),
  };
  try {
    await writeDutyOps(ctx, [
      ...putDuty(duty, claimed),
      ...(deliveryRoot ? putDuty(deliveryRoot, {}) : []),
      ...putAgent(aKey, agent, { active_duty_id: duty.key, last_seen_at: now }),
    ]);
  } catch (err) {
    if (isUniqueViolation(err)) {
      // One of the two constraints refused it, and which one is worth saying: either
      // somebody else took this duty, or this agent already holds another. Re-read to find
      // out. Nothing was written — the transaction is atomic — so there is nothing to undo.
      const [now2, mine] = await Promise.all([
        ctx.store.get("duties", duty.key),
        ctx.store.get("agents", aKey),
      ]);
      if (mine && mine.active_duty_id && mine.active_duty_id !== duty.key) {
        throw conflict(`agent '${agentId}' already holds duty '${mine.active_duty_id}'`, {
          active_duty_id: mine.active_duty_id,
        });
      }
      // Still queued, so nobody took THIS duty: what refused it was the lane, taken by another
      // duty's claim in the same instant.
      if (lane && now2 && now2.status === "queued") {
        throw conflict(`another claim took this board's last free lane at the same moment — poll again`, {
          parallel: boardParallel(board),
        });
      }
      throw conflict(`duty '${duty.key}' was claimed by another agent`, {
        assigned_agent_id: now2 ? now2.assigned_agent_id || null : null,
      });
    }
    throw err;
  }

  await ctx.publish(project.key, duty.key, {
    t: "duty",
    id: duty.key,
    status: "active",
    ag: agentEvent(agentId, duty.key, now),
  });
  // `claimed` is the row that was just written, minus the envelope stripMeta removed — so
  // the key comes back from the duty it was built from rather than a re-read.
  const notes = await peopleNotes(ctx, duty.key);
  return {
    status: "active",
    duty_id: duty.key,
    duty: {
      ...briefOf({ ...claimed, key: duty.key }, { full: true }),
      ...(role ? { agent_options: dutyOptions(ctx, roster, claimed) } : {}),
      expect_files: claimed.expect_files || 0,
      notes,
    },
    // So a daemon can tell, from the claim alone, whether the rules it has are current.
    rules_version: (board && board.rules_version) || 0,
    // Who this session is on the board's team, and who it can hand the duty to.
    ...(role ? { roster: roleContext(roster, claimed) } : {}),
    // What the team has written down for whoever works here next.
    memory: await memoryOf(ctx, project.key),
  };
}

const boardParallel = (board) => (board && board.runner && board.runner.parallel) || null;

/**
 * The lane this claim will occupy, or null on a board that does not limit parallel work.
 *
 * Throws when the board has no room — which is a 409 the daemon expects and moves on from, not
 * an error. A board with no `runner.parallel` predates the setting and keeps its old behaviour:
 * any number of agents at once, and no lane written.
 */
function pickLane(duty, board, active, projectKey) {
  const exclusive = active.find((d) => EXCLUSIVE_KINDS.has(d.kind));
  if (exclusive) {
    throw conflict(`duty '${exclusive.key}' (${exclusive.kind}) has the board to itself until it finishes`, {
      exclusive_duty_id: exclusive.key,
    });
  }
  const parallel = boardParallel(board);
  if (EXCLUSIVE_KINDS.has(duty.kind)) {
    if (active.length) {
      throw conflict(`a ${duty.kind} duty needs the board to itself, and ${active.length} other duties are active`, {
        active: active.length,
      });
    }
    // Lane 1 always, so an exclusive claim and an ordinary one racing on an empty board collide
    // on the same key and only one lands.
    return laneKey(projectKey, 1);
  }
  if (!parallel) return null;
  if (active.length >= parallel) {
    throw conflict(`this board runs ${parallel} ${parallel === 1 ? "duty" : "duties"} at a time, and ${parallel === 1 ? "it is" : "all are"} taken`, {
      parallel,
    });
  }
  const used = new Set(active.map((d) => d.lane).filter(Boolean));
  for (let n = 1; n <= parallel; n++) {
    if (!used.has(laneKey(projectKey, n))) return laneKey(projectKey, n);
  }
  // Active rows from before lanes existed carry none, so the count above can pass while every
  // numbered lane is in use by rows that do. Full is full.
  throw conflict(`this board runs ${parallel} duties at a time, and all are taken`, { parallel });
}

// The first source retains the existing index, including suggestions made before
// multi-note reviews. Additional sources have independent links, written atomically.
async function noteSuggestions(ctx, note, value, since = 0) {
  const recent = since ? [{ field: "created_at", op: ">", value: since - 1 }] : [];
  const cursor = str(value, "suggestions_cursor", { max: 4000, fallback: "" });
  let rows = [];
  if (!cursor.startsWith("sources:")) {
    const page = await ctx.store.query("duties", {
      where: [{ field: "project_id", op: "=", value: note.project_id }, { field: "source_note_id", op: "=", value: note.key }, { field: "kind", op: "=", value: "work" }, ...recent],
      order: [{ field: "created_at", dir: "desc" }], limit: 25, cursor: cursor || undefined,
    });
    rows = page.rows;
    if (page.cursor && rows.length === 25) return page;
    if (rows.length === 25) return { rows, cursor: "sources:" };
  }
  const page = await ctx.store.query("note_sources", {
    where: [{ field: "project_id", op: "=", value: note.project_id }, { field: "note_id", op: "=", value: note.key }, ...recent],
    order: [{ field: "created_at", dir: "desc" }], limit: 25 - rows.length,
    cursor: cursor.startsWith("sources:") ? cursor.slice(8) || undefined : undefined,
  });
  const duties = await ctx.store.getMany("duties", page.rows.map(r => r.duty_id));
  return { rows: [...rows, ...page.rows.map(r => duties.get(r.duty_id)).filter(d => d?.project_id === note.project_id)], cursor: page.cursor ? `sources:${page.cursor}` : null };
}

// Clearing eligibility keeps provenance intact. Each new suggestion records the note's
// current round. Legacy proposals count until a note is explicitly cleared by this
// version (older clear actions did not detach suggestion links).
const isCurrentSuggestion = (note, d) =>
  (!note.suggestions_cleared_at || d.created_at >= note.suggestions_cleared_at) &&
  (d.source_note_rounds
    ? (d.source_note_rounds[note.key] || "initial") === (note.suggestion_round || "initial")
    : !note.suggestions_cleared_at);

/*
 * A note records its current suggestions on its own row, as `suggestion_ids`, so knowing whether it has
 * one costs nothing: working it out from the note's links is two queries a note or more, and a board's
 * notes are read a hundred at a time against the function's 500 datastore calls a request.
 *
 * Kept by every change to a link, in the transaction that makes it, through note-write.js: a suggestion
 * filed from a review adds itself to its source notes (`enqueueDuty`), Clear link empties the record
 * (`clearNoteSuggestions`), and a suggestion removed takes itself out (`removeDuty`). Ids rather than a
 * count, so the same removal made twice cannot take a second suggestion's place. A link made or removed
 * also moves the revision of a source note that has no record yet, and starts any progress on working it
 * out again, so a note being worked out while that happens is refused, and looked at again
 * (`recordLegacyNotes`).
 */
const hasSuggestionRecord = (note) => Array.isArray(note.suggestion_ids);

/** Datastore calls one request may spend recording notes from before the record; the rest wait for the next. */
const RECORD_CALLS = 300;
/** The same for the function's clock, whose run is shared with recurring duties and other boards' reviews. */
const CLOCK_RECORD_CALLS = 100;
/** And the time each may spend reading links. A run of the function is stopped at 30 seconds
 *  (`deadlineSeconds`, scripts/build-deploy.mjs), and one stopped records nothing; a call took about a
 *  tenth of a second on the emulator, so the calls alone could outlast it. */
const RECORD_MS = 10_000;
const CLOCK_RECORD_MS = 5_000;
/** Links read per call. One that names a note first is a whole duty row; any other source is a small one. */
const NAMED_PAGE = 100;
const SOURCES_PAGE = 200;
/** Duties read at once to judge a cleared note's other sources, as many as a finish reads its notes. */
const LINKED_READ = 50;

/** Calls kept back from reading links for recording what was read: a page of notes is two transactions,
 *  each of which may be refused and tried once more. */
const RECORD_RESERVE = 8;

/**
 * What one request may spend recording notes: `calls`, or fewer when the run cannot afford them all
 * (budget.js), and `ms`. `read()` is asked before each call that reads links, and answers false once only
 * the calls kept back for writing down what was read are left, or the time is up; `write()` before each
 * call that writes it down, which needs only a call.
 */
function recordBudget(ctx, calls, ms) {
  const until = Date.now() + ms;
  let left = affordable(ctx, 1, calls);
  const take = (keep) => (left > keep ? (left--, true) : false);
  return { read: () => Date.now() < until && take(RECORD_RESERVE), write: () => take(0) };
}

const byKey = (a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
/** Whether duty `d`, as it is now, is a current suggestion of `note`: work on the note's board, filed in its round. */
const isSuggestionOf = (note, d) => (d.kind || "work") === "work" && d.project_id === note.project_id && isCurrentSuggestion(note, d);

/**
 * Whether each of these notes has a current suggestion, by key: from its record, or for a note from
 * before the record, from its links, which records it so the next read is free. One whose links were not
 * all read answers true when one read so far is current; otherwise it is in `unknown` and answers true,
 * the safe way round: it is not offered for suggestions until it is known.
 */
async function noteSuggestionFlags(ctx, projectKey, notes, budget) {
  const flags = new Map();
  const unrecorded = [];
  for (const note of notes) {
    if (hasSuggestionRecord(note)) flags.set(note.key, note.suggestion_ids.length > 0);
    else unrecorded.push(note);
  }
  const known = unrecorded.length ? await recordLegacyNotes(ctx, projectKey, unrecorded, budget) : new Map();
  const unknown = [];
  for (const note of unrecorded) {
    const { ids, complete } = known.get(note.key) || { ids: note.suggestion_scan?.ids || [], complete: false };
    if (!complete && !ids.length) unknown.push(note.key);
    flags.set(note.key, ids.length > 0 || !complete);
  }
  return { flags, unknown };
}

/**
 * Work out the current suggestions of notes from before the record (`notes`, rows as read, none with
 * `suggestion_ids`) from their links, within `budget` (`recordBudget`), and record them.
 *
 * Notes not started are read in key order from two streams over their range: the suggestions that name
 * a note first (`duties.source_note_id`), and every other source (`note_sources`, by note, then duty).
 * That costs a call per hundred links or so rather than two or more per note. Each link is judged as its
 * page is read. A note is done once both streams are past it; its other sources need their duties read
 * (`judgeLinks`), each once a request however many notes it links (`linkedDuties`).
 *
 * A note has no bound on its links: suggestions that are finished stay until they are removed. So when
 * the calls or the time run out partway through a note, how far it got is kept on it (`suggestion_scan`):
 * which of the links judged are current (`ids`), and where to go on from — in its first-named
 * suggestions, the stream's place (`named`: the range it read and the datastore's cursor), and once past
 * them, its other sources up to one duty (`after`). A later request goes on from there, after any notes
 * not started, so every note is finished however many requests that takes. A link of the note made or
 * removed meanwhile starts it again (`linkSuggestion`); other notes' links do not move a cursor, which
 * holds the place of the last row it read rather than a count of rows.
 *
 * Answers, by key, what is known of each note looked at: `{ ids, complete }`.
 */
async function recordLegacyNotes(ctx, projectKey, notes, budget) {
  const duties = linkedDuties(ctx, budget.read);
  const known = new Map();
  // Notes not started first: one note with many links, partway through, then cannot keep the rest waiting.
  const fresh = notes.filter((n) => !n.suggestion_scan).sort(byKey);
  if (fresh.length) await scanNotes(ctx, projectKey, fresh, budget.read, duties, known);
  for (const note of notes.filter((n) => n.suggestion_scan)) known.set(note.key, await resumeNote(ctx, projectKey, note, budget.read, duties));
  const moved = notes.filter((n) => known.get(n.key)?.moved);
  const fields = new Map(moved.map((n) => {
    const { ids, complete, named, after } = known.get(n.key);
    return [n.key, complete ? { suggestion_ids: ids, suggestion_scan: null } : { suggestion_scan: { named, after, ids } }];
  }));
  try {
    await recordNotes(ctx, moved, fields, budget.write);
  } catch (err) {
    // What was worked out stands for this answer; these notes are looked at again next time.
    console.log("notes: could not record suggestions:", err && err.message);
  }
  return known;
}

/** A note's first-named suggestions as they are read: the current ones are added to `ids`. */
const firstNamed = (note, ids) => (rows) => {
  ids.push(...rows.filter((d) => isSuggestionOf(note, d)).map((d) => d.key));
  return true;
};

/** Notes not started, from the two streams in key order, until the budget runs out (see `recordLegacyNotes`). */
async function scanNotes(ctx, projectKey, notes, read, duties, known) {
  const range = [notes[0].key, notes.at(-1).key];
  const named = linkStream(ctx, read, "duties", ["source_note_id"], projectKey, range, NAMED_PAGE);
  const sources = linkStream(ctx, read, "note_sources", ["note_id", "duty_id"], projectKey, range, SOURCES_PAGE);
  for (const note of notes) {
    const ids = [];
    if (!(await named.take(note.key, firstNamed(note, ids)))) {
      // Every row the stream has read up to its cursor is judged, the note's own and those before it.
      if (named.cursor) known.set(note.key, { ids: [...new Set(ids)], complete: false, named: { range, cursor: named.cursor }, after: "", moved: true });
      return;
    }
    // Its other sources are judged a page at a time as they are read, so how far it got is worth keeping.
    let after = "";
    const complete = await sources.take(note.key, async (rows) => {
      const judged = await judgeLinks(note, rows, duties);
      ids.push(...judged.ids);
      if (judged.after != null) after = judged.after;
      return judged.all;
    });
    known.set(note.key, { ids: [...new Set(ids)], complete, named: null, after, moved: true });
    if (!complete) return;
  }
}

/**
 * A note partway through being worked out: the rest of its first-named suggestions, from the stream's
 * cursor, then its other sources after the last one judged, a page at a time.
 */
async function resumeNote(ctx, projectKey, note, read, duties) {
  const scan = note.suggestion_scan;
  const ids = [...scan.ids];
  if (scan.named) {
    const { range, cursor } = scan.named;
    const named = linkStream(ctx, read, "duties", ["source_note_id"], projectKey, range, NAMED_PAGE, cursor);
    if (!(await named.take(note.key, firstNamed(note, ids)))) {
      return { ids: [...new Set(ids)], complete: false, named: { range, cursor: named.cursor }, after: "", moved: named.cursor !== cursor };
    }
  }
  // Its other sources start from the first once its first-named suggestions are done.
  let after = scan.named ? "" : scan.after;
  let moved = Boolean(scan.named);
  while (read()) {
    const page = await ctx.store.query("note_sources", {
      where: [
        { field: "project_id", op: "=", value: projectKey },
        { field: "note_id", op: "=", value: note.key },
        { field: "duty_id", op: ">", value: after },
      ],
      order: [{ field: "duty_id", dir: "asc" }],
      limit: SOURCES_PAGE,
    });
    const judged = await judgeLinks(note, page.rows, duties);
    ids.push(...judged.ids);
    if (judged.after != null) {
      after = judged.after;
      moved = true;
    }
    if (!judged.all) break;
    // Only the cursor says there is no more: a page shorter than asked for is not the last one.
    if (!page.cursor || !page.rows.length) return { ids: [...new Set(ids)], complete: true, named: null, after, moved: true };
  }
  return { ids: [...new Set(ids)], complete: false, named: null, after, moved };
}

/**
 * Which of a note's other sources (`links`, `note_sources` rows in duty order) are current suggestions of
 * it, judged by their duties, read through `duties` as far as the calls last. Even for a note never
 * cleared, a link is not enough: it outlives its duty, since a removal deletes the duty's row before its
 * links (`removeDuty`, `removeLinks`), and one cut short leaves them behind. Answers the current ids, the
 * last link judged (`after`, null for none), and whether every link was (`all`).
 */
async function judgeLinks(note, links, duties) {
  // A link made before the note's last clear is not current whatever its duty says: only later ones are read.
  const later = (link) => !note.suggestions_cleared_at || link.created_at >= note.suggestions_cleared_at;
  await duties.load(links.filter(later).map((l) => l.duty_id));
  const ids = [];
  let after = null;
  for (const link of links) {
    if (later(link)) {
      if (!duties.has(link.duty_id)) return { ids, after, all: false };
      const d = duties.get(link.duty_id);
      if (d && isSuggestionOf(note, d)) ids.push(d.key);
    }
    after = link.duty_id;
  }
  return { ids, after, all: true };
}

/** The duties a request reads to judge links, each read once however many notes it links. */
function linkedDuties(ctx, read) {
  const rows = new Map();
  const asked = new Set();
  return {
    /** Read those of `ids` not read yet, in order and a batch at a time, as far as the calls last. */
    async load(ids) {
      const wanted = [...new Set(ids)].filter((id) => !asked.has(id));
      for (let i = 0; i < wanted.length; i += LINKED_READ) {
        if (!read()) return;
        const batch = wanted.slice(i, i + LINKED_READ);
        for (const [key, row] of await ctx.store.getMany("duties", batch)) rows.set(key, row);
        for (const id of batch) asked.add(id);
      }
    },
    has: (id) => asked.has(id),
    get: (id) => rows.get(id),
  };
}

/**
 * A board's links in note order, a page at a time, ordered by `fields` (the note first): `take(key, use)`
 * hands the links of note `key` to `use` as each page brings them — passing over any of notes before it —
 * and answers whether the stream got past the note. It stops early when the budget runs out, or when
 * `use` answers false. Keys are taken in ascending order.
 *
 * `cursor` is where the stream has read to. Given back with the same range and fields, from a later
 * request, the stream goes on from there: once a `take` that ran out of budget answers, `use` has been
 * handed every row up to it.
 */
function linkStream(ctx, spend, collection, fields, projectKey, [first], limit, from) {
  const [field] = fields;
  let rows = [];
  let at = 0;
  let cursor = from;
  let done = false;
  return {
    get cursor() {
      return cursor;
    },
    async take(key, use) {
      for (;;) {
        while (at < rows.length && rows[at][field] < key) at++;
        const mine = [];
        while (at < rows.length && rows[at][field] === key) mine.push(rows[at++]);
        if (mine.length && !(await use(mine))) return false;
        if (at < rows.length || done) return true;
        if (!spend()) return false;
        const page = await ctx.store.query(collection, {
          where: [
            { field: "project_id", op: "=", value: projectKey },
            // Hosted sorted queries allow one inequality. take() stops at the first key
            // beyond the requested note, so the query only needs the lower bound.
            { field, op: ">=", value: first },
          ],
          order: fields.map((f) => ({ field: f, dir: "asc" })),
          limit,
          cursor,
        });
        rows = page.rows;
        at = 0;
        cursor = page.cursor || undefined;
        // Only the cursor says there is no more: a page shorter than asked for is not the last one.
        done = !page.cursor || !page.rows.length;
      }
    },
  };
}

export const sourceNoteIDs = duty => duty.source_note_ids || (duty.source_note_id ? [duty.source_note_id] : []);

/**
 * A suggestion filed from notes, with the writes that link it to each (`rows`, its review and its notes
 * as they are now): added to the record of a note that keeps one, and any progress on working out one
 * from before the record started again. Refused when the review is no longer held, or a source note has
 * gone or had its link cleared since the review was checked (its round is not the one the suggestion
 * records): filed then, it would undo the clear.
 */
function linkSuggestion(rows, { review, agentId, sources, rounds, id, ops }) {
  const held = rows.get(review.key);
  if (!held || held.status !== "active" || held.assigned_agent_id !== agentId) throw conflict("this note review is no longer held; its session must stop");
  const set = {};
  for (const { key } of sources) {
    const note = rows.get(key);
    if (!note) throw conflict("a source note no longer exists on this board");
    if ((note.suggestion_round || "initial") !== rounds[key]) throw conflict("a source note's link was cleared since this review began, so nothing is suggested from it now");
    set[key] = hasSuggestionRecord(note) ? { suggestion_ids: [...new Set([...note.suggestion_ids, id])] } : { suggestion_scan: null };
  }
  return { set, ops };
}

/**
 * Removing suggestion `key`, with the writes that unlink it from its notes (`rows`, as they are now):
 * taken out of the record of each that lists it, and any progress on working out one from before the
 * record started again. Nothing when it has already gone.
 */
function unlinkSuggestion(rows, key, noteKeys, ops) {
  if (!rows.has(key)) return null;
  const set = {};
  for (const id of noteKeys) {
    const note = rows.get(id);
    if (!note || note.kind !== "note") continue;
    if (!hasSuggestionRecord(note)) set[id] = { suggestion_scan: null };
    else if (note.suggestion_ids.includes(key)) set[id] = { suggestion_ids: note.suggestion_ids.filter((s) => s !== key) };
  }
  return { set, ops };
}

/** One page of a board's notes, oldest first, with whether each has a current suggestion. */
async function notesPage(ctx, projectKey, cursor, budget) {
  const page = await ctx.store.query("duties", {
    where: [{ field: "project_id", op: "=", value: projectKey }, { field: "status", op: "=", value: "note" }],
    order: [{ field: "created_at", dir: "asc" }], limit: 100,
    cursor: cursor || undefined,
  });
  const { flags, unknown } = await noteSuggestionFlags(ctx, projectKey, page.rows, budget);
  return { rows: page.rows, flags, unknown, cursor: page.rows.length === 100 ? page.cursor : null };
}

/** Notes live outside the runnable queue, but share files, threads and board access. */
export async function listNotes(ctx, body) {
  const project = await resolveProject(ctx.caller, body.project_id, ctx.store);
  const page = await notesPage(ctx, project.key, str(body.cursor, "cursor", { max: 4000, fallback: "" }), recordBudget(ctx, RECORD_CALLS, RECORD_MS));
  const review = project.notes_review_duty_id ? await ctx.store.get("duties", project.notes_review_duty_id) : null;
  return { notes: page.rows.map(d => ({ ...briefOf(d, { full: true }), has_suggestions: page.flags.get(d.key), attachment_count: d.attachment_count || 0, created_at: d.created_at })),
    cursor: page.cursor,
    review: review && UNFINISHED.includes(review.status) ? briefOf(review, { full: true }) : null };
}

export async function moveNote(ctx, body) {
  requireHuman(ctx.caller);
  const note = await loadDuty(ctx, body.note_id);
  await projectOfDuty(ctx.caller, note, ctx.store);
  if (note.kind !== "note") throw conflict("this is not a board note");
  if (!Number.isInteger(body.x) || !Number.isInteger(body.y) || body.x < 0 || body.x > 10000 || body.y < 0 || body.y > 50000) throw badRequest("x and y must be whole-number positions within the notes board");
  const position = { x: body.x, y: body.y };
  await changeNote(ctx, note.key, () => ({ note_position: position }));
  await ctx.publish(note.project_id, note.key, { t: "duty", id: note.key, status: "note" });
  return { ok: true, note_position: position };
}

async function notesProject(ctx, body) {
  if (!body.note_id) return resolveProject(ctx.caller, body.project_id, ctx.store);
  const note = await loadDuty(ctx, body.note_id);
  if (note.kind !== "note") throw conflict("this is not a board note");
  await projectOfDuty(ctx.caller, note, ctx.store);
  return resolveProject(ctx.caller, note.project_id, ctx.store);
}

export async function createNote(ctx, body) {
  requireHuman(ctx.caller);
  const brief = prose(body.brief, "brief", { max: MAX_BRIEF, fallback: "" });
  if (!brief && !body.expect_files) throw badRequest("add note text or a file");
  return enqueueDuty(ctx, { project_id: body.project_id, title: body.title, brief: brief || "See attached files.", expect_files: body.expect_files }, { note: true });
}

/** Notes one duty's sessions may leave: enough for what they noticed, too few to flood the board. */
export const MAX_NOTES_PER_DUTY = 5;

/**
 * `POST /note/add` — an agent leaves a note on the board's Notes: something it noticed that is not
 * the duty in hand and need not happen now. A test that is missing next door, a dependency out of
 * date, a reviewer's finding that should not hold this work up.
 *
 * A note runs nothing. It waits beside the people's notes until someone asks for duties to be
 * suggested from them, and then a person approves each one — so what an agent thinks is worth doing
 * costs nothing until a person agrees. Only while holding real work on this board, and a few per
 * duty; the same title from the same duty answers the note already left.
 */
export async function addAgentNote(ctx, body) {
  requireAgent(ctx.caller);
  if (ctx.caller.scope === "submit" || ctx.caller.crossBoard) throw forbidden("notes are left by agents working on this board");
  const project = await resolveProject(ctx.caller, body.project_id, ctx.store);
  const agentId = agentIdFrom(ctx, body, { required: true });
  const agent = await ctx.store.get("agents", agentKey(project.key, agentId));
  const held = agent && agent.active_duty_id ? await ctx.store.get("duties", agent.active_duty_id) : null;
  if (!held || held.status !== "active" || held.project_id !== project.key) {
    throw conflict("a note is left from work in hand — hold an active duty on this board first");
  }
  if (held.kind === "note_review") throw forbidden("a note review reads notes and suggests duties from them; it does not add notes");
  const title = str(body.title, "title", { required: true, max: 200 });
  const brief = prose(body.brief, "brief", { required: true, max: MAX_BRIEF });

  const { rows } = await ctx.store.query("duties", {
    where: [{ field: "project_id", op: "=", value: project.key }, { field: "from_duty_id", op: "=", value: held.key }],
    limit: MAX_NOTES_PER_DUTY + 1,
  });
  const same = rows.find((n) => n.title === title);
  if (same) return { duty_id: same.key, status: "note", kind: "note", existing: true };
  if (rows.length >= MAX_NOTES_PER_DUTY) {
    throw conflict(
      `this duty has already left ${MAX_NOTES_PER_DUTY} notes, which is the limit. Put what matters most in your outcome instead, ` +
        "or merge it into a note you left — notes are for what someone should look at later, not a log.",
    );
  }
  const roster = held.role ? await rosterInForce(ctx, project.key) : null;
  const role = roleFor(roster, held);
  return enqueueDuty(ctx, { project_id: project.key, title, brief, agent_id: agentId }, {
    note: true,
    from: { from_duty_id: held.key, from_role: role ? role.id : null, created_by_name: role ? role.name : agentId },
  });
}

export async function processNote(ctx, body) {
  requireHuman(ctx.caller);
  const project = await notesProject(ctx, body);
  if (project.notes_review_duty_id) {
    const review = await ctx.store.get("duties", project.notes_review_duty_id);
    if (review && UNFINISHED.includes(review.status)) return filedAlready(review);
  }
  const notes = [];
  const linked = new Map();
  let unknown = 0;
  let cursor;
  // One budget across every page: they are one request's calls.
  const budget = recordBudget(ctx, RECORD_CALLS, RECORD_MS);
  do {
    const page = await notesPage(ctx, project.key, cursor, budget);
    notes.push(...page.rows);
    for (const [key, flag] of page.flags) linked.set(key, flag);
    unknown += page.unknown.length;
    cursor = page.cursor;
  } while (cursor && notes.length < MAX_OPEN_DUTIES);
  if (!notes.length) throw badRequest("add at least one note before suggesting duties");
  const legacyIDs = [...new Set(notes.map(n => n.review_duty_id).filter(Boolean))];
  const legacy = await ctx.store.getMany("duties", legacyIDs);
  if ([...legacy.values()].some(r => UNFINISHED.includes(r.status))) throw conflict("finish or cancel the existing note review first");
  // Those looked at so far are recorded, so the next attempt goes on from where this one stopped.
  if (unknown) throw unavailable(`${unknown} of this board's notes are still being prepared for suggestions — try again in a minute`);
  const eligible = notes.filter(n => !linked.get(n.key));
  if (!eligible.length) throw badRequest("all notes already have linked suggestions; clear a note link to suggest again");
  return enqueueDuty(ctx, { project_id: project.key, ...noteReviewText(eligible.length) }, {
    reviewNotes: eligible.map(n => n.key),
    reviewAfter: reviewRound(project),
    // Every note listed has now been looked at by a board review, so the clock leaves them be.
    reviewedThrough: Math.max(project.notes_reviewed_through || 0, ...notes.map(n => n.created_at || 0)),
  });
}

/** What every board review is called, whoever starts it: one text, so the two cannot drift apart. */
function noteReviewText(count, { automatic = false } = {}) {
  return {
    title: `Suggest duties from ${count} ${count === 1 ? "note" : "notes"}`,
    brief: (automatic ? "The board started this review by itself, under its Notes setting for automatic suggestions. " : "") +
      `This review includes only notes without a current linked suggestion. Review ALL source_note_ids on this review, including each note's files, discussion and linked suggestions. Consider related notes together; one proposed duty can use several notes. Use duty_suggest with source_note_ids naming the notes that support each proposal, a complete brief and an optional question. Avoid duplicating existing work. Every suggestion requires human approval. Do not implement, change accounts, schedule work, commit, integrate or deploy. Finish with duty_complete and the suggested IDs, or explain why none are needed. Notes added after this review was requested belong to the next review.`,
  };
}

/**
 * Which round of board reviews comes next: the review before it, or the round a person's clear
 * started. Part of every board review's `api_ref`, under a unique index, so two starts of the same
 * round — a person and the clock, or two clicks — file one review.
 */
const reviewRound = (project) => project.notes_review_duty_id || project.notes_review_round || "initial";

const notesSettingsOf = (project) => (project.profile && project.profile.notes) || {};

/** Notes one automatic review is given. More wait for the next, which comes an hour later. */
const AUTO_REVIEW_NOTES = 50;
/** Boards the function's clock starts reviews for per run. It shares the run's calls with
 *  recurring duties, so the rest wait for the next run, a minute later. */
const AUTO_REVIEW_BOARDS = 2;
/** How long a board whose turn failed waits for its next. Left due, it would be the longest overdue
 *  on every run, and two such boards would take every turn from the rest. */
const AUTO_REVIEW_RETRY_MS = HOUR_MS;
/** The most one board's turn can cost, in calls to the platform: what `autoReviewNotes` reads and writes
 *  for `AUTO_REVIEW_NOTES` notes (measured: 7, and at most `CLOCK_RECORD_CALLS` more recording notes from
 *  before their record: 107), its two events, and a lost race on the board's row. */
const AUTO_REVIEW_CALLS = 150;

/** Whether a board's automatic note review is due: what a machine's poll checks before asking anything. */
export const notesReviewDue = (project, now) => project.notes_auto_due_at > 0 && project.notes_auto_due_at <= now;

/**
 * Start the board reviews that are due under a board's Notes setting (`profile.notes.auto_suggest_hours`).
 *
 * Called from the function's clock, which reads the boards that are due with one indexed query, and
 * from a machine's poll with the board it already holds, for a deployment whose clock was never set.
 * Both may run at once: see `autoReviewNotes`. Answers a small summary rather than throwing, like the
 * schedules' tick: one board that cannot be reviewed must not stop the rest.
 */
export async function runDueNoteReviews(ctx, { now = Date.now(), project = null, limit = AUTO_REVIEW_BOARDS } = {}) {
  let boards;
  if (project) {
    boards = canAfford(ctx, AUTO_REVIEW_CALLS) && notesReviewDue(project, now) ? [project] : [];
  } else {
    // A board the run cannot afford stays due, and is the first in line for the next.
    const take = affordable(ctx, AUTO_REVIEW_CALLS, limit);
    if (!take) return { filed: 0, checked: 0 };
    ({ rows: boards } = await ctx.store.query("projects", {
      where: [
        { field: "notes_auto_due_at", op: ">", value: 0 },
        { field: "notes_auto_due_at", op: "<=", value: now },
      ],
      order: [{ field: "notes_auto_due_at", dir: "asc" }],
      limit: take,
    }));
  }
  let filed = 0;
  for (const board of boards) {
    try {
      if (await autoReviewNotes(ctx, board, now)) filed++;
    } catch (err) {
      console.log(`notes: ${board.key} automatic review failed, trying again in an hour:`, err && err.message);
      // Unless the turn got as far as moving the clock itself: then that stands.
      await moveNotesClock(ctx, board, { due: now + AUTO_REVIEW_RETRY_MS }).catch((e) =>
        console.log(`notes: ${board.key} could not move its clock on:`, e && e.message),
      );
    }
  }
  return { filed, checked: boards.length };
}

/**
 * One board's turn of the clock. Files a review only when there are notes no board review has looked
 * at yet: `notes_reviewed_through` is the newest note any board review was given, and every board
 * review moves it when it is filed. So a note a review made nothing from is not reviewed again by the
 * clock, and neither is a note whose suggestion was deleted — each note is reviewed automatically at
 * most once, and the clock never spends a session for ever on the same notes. A person's Suggest
 * duties still includes them.
 *
 * Never two reviews: one still running is a reason to wait; a person or another tick filing in the
 * same moment shares this review's `api_ref` under a unique index; and the board row is written
 * through `writeBoard`, which decides from the row as it is when the write commits.
 */
async function autoReviewNotes(ctx, project, now) {
  const hours = notesSettingsOf(project).auto_suggest_hours || 0;
  // Turned off after the stamp was written.
  if (!hours) return moveNotesClock(ctx, project, { due: null });
  const nextDue = now + hours * HOUR_MS;

  if (project.notes_review_duty_id) {
    const running = await ctx.store.get("duties", project.notes_review_duty_id);
    if (running && UNFINISHED.includes(running.status)) {
      // Notes it was not given still wait — the rest of a backlog, or new ones: look again in an hour, so
      // they are reviewed soon after it ends rather than an interval later.
      const waiting = await notesAfterMark(ctx, project, 1);
      return moveNotesClock(ctx, project, { due: waiting.length ? now + HOUR_MS : nextDue });
    }
  }

  const rows = await notesAfterMark(ctx, project, AUTO_REVIEW_NOTES + 1);
  const truncated = rows.length > AUTO_REVIEW_NOTES;
  let notes = rows.slice(0, AUTO_REVIEW_NOTES);
  // The mark is a time, so notes sharing the millisecond of the first one left out wait with it.
  if (truncated) {
    const earlier = notes.filter((n) => n.created_at < rows[AUTO_REVIEW_NOTES].created_at);
    if (earlier.length) notes = earlier;
  }
  // A backlog is worked through an hour at a time, not one interval at a time.
  const due = truncated ? now + HOUR_MS : nextDue;
  if (!notes.length) return moveNotesClock(ctx, project, { due });

  const legacyIDs = [...new Set(notes.map((n) => n.review_duty_id).filter(Boolean))];
  const legacy = await ctx.store.getMany("duties", legacyIDs);
  if ([...legacy.values()].some((r) => UNFINISHED.includes(r.status))) return moveNotesClock(ctx, project, { due });

  const linked = await noteSuggestionFlags(ctx, project.key, notes, recordBudget(ctx, CLOCK_RECORD_CALLS, CLOCK_RECORD_MS));
  // Notes from before their suggestions were recorded, not yet looked at: the next run goes on from them.
  if (linked.unknown.length) return moveNotesClock(ctx, project, { due: now + HOUR_MS });
  const eligible = notes.filter((n) => !linked.flags.get(n.key));
  const through = notes.at(-1).created_at;
  if (!eligible.length) return moveNotesClock(ctx, project, { due, through });

  const open = await ctx.store.countAtMost(
    "duties",
    [
      { field: "project_id", op: "=", value: project.key },
      { field: "status", op: "in", value: UNFINISHED },
    ],
    MAX_OPEN_DUTIES,
  );
  // Left for when the board has room: the mark stays, so these notes are still new then.
  if (open >= MAX_OPEN_DUTIES) return moveNotesClock(ctx, project, { due });

  await ctx.store.ensureUniqueIndex("duties", ["api_ref"]);
  let id = null;
  try {
    const filed = await writeBoard(ctx, project.key, (current) => {
      id = null;
      // Another tick, or the owner changing the setting, got there since this one read the row: theirs stands.
      if ((current.notes_auto_due_at ?? null) !== (project.notes_auto_due_at ?? null)) return null;
      // A person's review got there first and is the review: the clock moves on, as when both file at once.
      if ((current.notes_review_duty_id || null) !== (project.notes_review_duty_id || null)) return { set: { notes_auto_due_at: due } };
      const review = seedDuty({ ...current, key: project.key }, {
        ...noteReviewText(eligible.length, { automatic: true }),
        kind: "note_review",
        now,
        fields: {
          source_note_id: eligible[0].key,
          source_note_ids: eligible.map((n) => n.key),
          review_scope: "board",
          approval_required: false,
          api_ref: `notes-review:${project.key}:${reviewRound(current)}`,
          role: null,
          agent_options: null,
          expire_after_days: 0,
          expires_at: null,
        },
      });
      id = review.id;
      return {
        set: { notes_review_duty_id: id, notes_reviewed_through: Math.max(current.notes_reviewed_through || 0, through), notes_auto_due_at: due },
        ops: [review.op],
      };
    });
    if (!filed || !id) return false;
  } catch (err) {
    if (!isUniqueViolation(err)) throw err;
    // A person pressed Suggest duties in the same moment, and theirs is the review.
    return moveNotesClock(ctx, project, { due });
  }
  await ctx.publish(project.key, id, { t: "duty", id, status: "queued" });
  await ctx.publish(project.key, null, { t: "notes" });
  return true;
}

/** A board's notes that no board review has looked at yet, oldest first. */
async function notesAfterMark(ctx, project, limit) {
  const { rows } = await ctx.store.query("duties", {
    where: [
      { field: "project_id", op: "=", value: project.key },
      { field: "status", op: "=", value: "note" },
      { field: "created_at", op: ">", value: project.notes_reviewed_through || 0 },
    ],
    order: [{ field: "created_at", dir: "asc" }],
    limit,
  });
  return rows;
}

/**
 * Move the clock on: the next due time, and the mark when this tick looked at notes. Written onto the
 * board row as it is when the write commits (`writeBoard`), not as the tick first read it, because the
 * row also holds the profile and the team, and an owner's save in between must not be undone. When
 * someone else has moved the due time since, theirs stands; the mark only ever moves forward. Answers
 * false: nothing was filed.
 */
async function moveNotesClock(ctx, seen, { due, through = 0 }) {
  await writeBoard(ctx, seen.key, (row) =>
    (row.notes_auto_due_at ?? null) !== (seen.notes_auto_due_at ?? null)
      ? null
      : { set: { notes_auto_due_at: due, ...(through > (row.notes_reviewed_through || 0) ? { notes_reviewed_through: through } : {}) } },
  );
  return false;
}

export async function clearNoteSuggestions(ctx, body) {
  requireHuman(ctx.caller);
  const project = await notesProject(ctx, body);
  if (project.notes_review_duty_id) {
    const review = await ctx.store.get("duties", project.notes_review_duty_id);
    if (review && UNFINISHED.includes(review.status)) throw conflict("finish or cancel the current review before clearing it");
  }
  const note = body.note_id ? await loadDuty(ctx, body.note_id) : null;
  if (note?.review_duty_id) {
    const review = await ctx.store.get("duties", note.review_duty_id);
    if (review && UNFINISHED.includes(review.status)) throw conflict("finish or cancel the current review before clearing its link");
  }
  // note_id clears only this note's eligibility link. Keep the board review pointer
  // so retries of a new review still deduplicate against the same predecessor.
  if (note) {
    const now = Date.now();
    await changeNote(ctx, note.key, () => ({ review_duty_id: null, suggestion_round: dutyId(), suggestions_cleared_at: now, suggestion_ids: [], suggestion_scan: null, updated_at: now }));
  } else {
    await writeBoard(ctx, project.key, () => ({ set: { notes_review_duty_id: null, notes_review_round: dutyId() } }));
  }
  await ctx.publish(project.key, null, { t: "notes" });
  if (note) await ctx.publish(note.project_id, note.key, { t: "duty", id: note.key, status: "note" });
  return { ok: true, project_id: project.key, ...(note ? { note_id: note.key } : {}) };
}

export async function suggestDuty(ctx, body) {
  requireAgent(ctx.caller);
  return enqueueDuty(ctx, body, { suggest: true });
}

/**
 * `POST /duty/enqueue` — new work, from either side of the board.
 *
 * `immediate_blocker` from an agent that is holding something means "I cannot continue
 * until this is done": the held duty moves to `blocked` referencing the new child, and
 * the agent is freed to claim the child on its next poll. Filed `spawned_by` another duty
 * than the one held, it interrupts nothing: it is only first in the queue.
 */
function deliveryFilingId(body, held, spawning) {
  const named = str(body.delivery_parent_id, "delivery_parent_id", { max: 64 });
  const inferred = held?.delivery_parent_id || spawning?.delivery_parent_id;
  if (inferred && named && named !== inferred) throw conflict("a child files new work into its own delivery group");
  return inferred || named || null;
}

async function checkDeliveryFiling(ctx, body, project, deliveryId, held, kind, priority) {
  if (!deliveryId) {
    if (priority === "immediate_blocker" && held && deliveryGroup(held)) {
      throw conflict("file an interrupting child into the held delivery group");
    }
    return null;
  }
  if (kind !== "work") throw conflict("only ordinary work can join a delivery group");
  const root = await loadDuty(ctx, deliveryId);
  await projectOfDuty(ctx.caller, root, ctx.store);
  await requireDeliveryMachine(ctx, body, root);
  if (root.project_id !== project.key || deliveryGroup(root)?.protocol !== 1) {
    throw conflict("a prepared same-board delivery parent is required");
  }
  return root;
}

function addDeliveryChild(root, held, agentId, groupId, agent, priority, child, id, ops, ctx, now) {
  if (!held || (held.key !== groupId && held.delivery_parent_id !== groupId)) {
    throw conflict("hold this delivery parent or one of its children before filing");
  }
  deliveryHeld(held, agentId);
  const group = root.delivery_group;
  mutableDelivery(held, group);
  if (group.members.length >= DELIVERY_CHILD_LIMIT) throw conflict("a delivery group can have at most 50 children");
  const interrupt = priority === "immediate_blocker";
  if (interrupt && child.parent_id && child.parent_id !== held.key) {
    throw conflict("a delivery blocker can only interrupt its own held duty");
  }
  const set = {
    delivery_group: {
      ...group, members: [...group.members, id], counts: changeDeliveryCounts(group.counts, null, child),
    },
    updated_at: now,
  };
  if (held.key === root.key) {
    if (group.pending) throw conflict("settle the pending contribution before adding a batch");
    if (interrupt) Object.assign(set, releaseToChildren(ctx, now));
  } else {
    if (!deliveryChildRunnable(held, root)) throw conflict("the delivery parent is not waiting for children");
    ops.push(...putDuty(held, interrupt
      ? { ...PARKED, status: "blocked", blocked_by: id, holder: null, lane: null, updated_at: now } : {}));
  }
  if (interrupt) {
    child.parent_id = held.key;
    ops.push(...putAgent(agentKey(root.project_id, agentId), agent, { active_duty_id: null, last_seen_at: now }));
  }
  ops.push(...putDuty(root, set));
  return interrupt ? held.key : null;
}

function filedWithDelivery(existing, project, deliveryId) {
  if ((deliveryId || existing.delivery_parent_id) &&
      (existing.project_id !== project.key || (existing.delivery_parent_id || null) !== deliveryId)) {
    throw conflict("external_ref already belongs to a different delivery group or board");
  }
  return filedAlready(existing);
}

export async function enqueueDuty(ctx, body, internal = {}) {
  const project = await resolveProject(ctx.caller, body.project_id, ctx.store);
  const priority = oneOf(body.priority, "priority", PRIORITIES, "next");
  const kind = internal.note ? "note" : internal.reviewNotes ? "note_review" : oneOf(body.kind, "kind", KINDS, "work");
  const report = reportFlag(body.report, kind);
  const delaySeconds = filingDelay(body, priority, kind);
  const submit = ctx.caller.scope === "submit";
  const agentId = submit ? "" : agentIdFrom(ctx, body, { required: false });
  // A review can only file suggestions, even if it uses the ordinary enqueue tool.
  const agent = agentId ? await ctx.store.get("agents", agentKey(project.key, agentId)) : null;
  const held = agent?.active_duty_id ? await ctx.store.get("duties", agent.active_duty_id) : null;
  const spawningID = str(body.spawned_by, "spawned_by", { max: 64, fallback: "" });
  const spawning = spawningID ? await ctx.store.get("duties", spawningID) : null;
  if (spawning?.project_id === project.key && spawning.kind === "note_review" && (held?.key !== spawning.key || held.status !== "active")) {
    throw conflict("this note review is no longer held; its session must stop");
  }
  const groupId = deliveryFilingId(body, held, spawning?.project_id === project.key ? spawning : null);
  const deliveryRoot = await checkDeliveryFiling(ctx, body, project, groupId, held, kind, priority);
  const review = held?.status === "active" && held.kind === "note_review" ? held : null;
  if (internal.suggest && !review) throw conflict("claim a note review before suggesting duties");
  if (review && (body.kind && body.kind !== "work" || body.parent_id)) throw forbidden("a note review only creates suggested work");
  let sources = [];
  if (review) {
    const available = sourceNoteIDs(review);
    const requested = body.source_note_ids ?? (available.length === 1 ? available : null);
    if (!Array.isArray(requested) || !requested.length || requested.length > 50 || requested.some(id => typeof id !== "string" || !available.includes(id))) {
      throw badRequest("source_note_ids must name 1–50 notes from the held review");
    }
    const ids = [...new Set(requested)];
    const found = await ctx.store.getMany("duties", ids);
    sources = ids.map(id => found.get(id));
    if (sources.some(n => !n || n.kind !== "note" || n.project_id !== project.key)) throw conflict("a source note no longer exists on this board");
    if (review.review_scope === "board" ? project.notes_review_duty_id !== review.key : sources.some(n => n.review_duty_id !== review.key)) throw conflict("this note review is no longer current");
  } else if (body.source_note_ids != null) {
    throw forbidden("source notes can only be linked while holding their review");
  }

  // The caller's own name for this work — an order id, a CI run — under which filing it again
  // answers the duty already filed instead of filing a second. The unique index on `api_ref` is
  // what makes that hold when two retries race; the read first is what makes the common case
  // (a retry long after the first went through) an answer rather than an error.
  const externalRef = str(body.external_ref, "external_ref", { max: 128, fallback: "" }) || null;
  const apiRef = internal.reviewNotes ? `notes-review:${project.key}:${internal.reviewAfter || project.notes_review_round || "initial"}`
    : review ? `note-suggestion:${review.key}:${externalRef || str(body.title, "title", { required: true, max: 200 })}`
    : externalRef ? `${refOwner(ctx.caller)}:${externalRef}` : null;
  if (apiRef) {
    const existing = await dutyByRef(ctx, apiRef);
    if (existing) return filedWithDelivery(existing, project, groupId);
  }

  if (internal.note) {
    const count = await ctx.store.countAtMost("duties", [{ field: "project_id", op: "=", value: project.key }, { field: "status", op: "=", value: "note" }], MAX_OPEN_DUTIES);
    if (count >= MAX_OPEN_DUTIES) throw badRequest("this board has 500 notes; delete some before adding more");
  }
  // Counted before anything is written, so a loop is refused rather than recorded.
  const open = await ctx.store.countAtMost(
    "duties",
    [
      { field: "project_id", op: "=", value: project.key },
      { field: "status", op: "in", value: UNFINISHED },
    ],
    MAX_OPEN_DUTIES,
  );
  if (open >= MAX_OPEN_DUTIES) {
    throw badRequest(
      `this board has ${MAX_OPEN_DUTIES} unfinished duties, which is the limit. Finish or ` +
        `delete some before adding more. If you are an agent that has been enqueueing ` +
        `repeatedly, stop and report that instead of retrying.`,
    );
  }

  const now = Date.now();
  // A submit token is no agent: it holds nothing, so there is nothing for an interrupt to block.
  if (submit) {
    // What it files is work, standing on its own. Setup and rules duties change what every other
    // duty runs against; a parent or a spawning duty would tie it to work it cannot see.
    if (kind !== "work") throw forbidden("a submit token files work duties only");
    if (body.parent_id || body.spawned_by) throw forbidden("a submit token files duties of its own — no parent_id or spawned_by");
  }
  const reservedFor = await reservation(ctx, body, project.key);
  const metadata = metadataFrom(body.metadata);
  const role = await filedRole(ctx, body, project, { kind, held, outsider: submit || !!review || !!ctx.caller.crossBoard });
  const legacySplit = !deliveryRoot && role && body.role && held;
  if (legacySplit && deliveryGroup(held)) throw conflict("file grouped pieces with delivery_parent_id");

  const duty = {
    project_id: project.key,
    owner_uid: project.owner_uid,
    parent_id: str(body.parent_id, "parent_id", { max: 64, fallback: null }) || null,
    title: str(body.title, "title", { required: true, max: 200 }),
    brief: prose(body.brief, "brief", { required: true, max: MAX_BRIEF }),
    status: internal.note ? "note" : review ? "needs_decision" : "queued",
    source_note_id: sources[0]?.key || internal.reviewNotes?.[0] || null,
    source_note_ids: review ? sources.map(n => n.key) : internal.reviewNotes || null,
    ...(internal.reviewNotes ? { review_scope: "board" } : {}),
    ...(review ? { source_note_rounds: Object.fromEntries(sources.map(n => [n.key, n.suggestion_round || "initial"])) } : {}),
    // A note starts with nothing suggested from it (see `hasSuggestionRecord`).
    ...(internal.note ? { suggestion_ids: [] } : {}),
    approval_required: !!review,
    agent_options: dutyAgentOptions(body.agent_options),
    // A note an agent left from the duty it was working, and as which role (see addAgentNote).
    ...(internal.from ? { from_duty_id: internal.from.from_duty_id, from_role: internal.from.from_role } : {}),
    // Who on the board's team has it. Null on a board with none.
    role,
    // A piece an agent split out of the duty it held, naming who works it. When every piece of one
    // duty is finished, the whole is checked once more (see `acceptanceOps`).
    split_from: legacySplit ? held.key : null,
    ...(deliveryRoot ? {
      delivery_parent_id: groupId, delivery_machine_id: deliveryRoot.delivery_group.machine_id,
      delivery_protocol: 1, delivery_contribution: { state: "pending" }, delivery_retained: true,
    } : {}),
    priority,
    prio_rank: RANK[priority],
    ...(delaySeconds == null ? {} : { delay_seconds: delaySeconds, eligible_at: now + delaySeconds * 1000 }),
    origin_board_id: ctx.caller.crossBoard?.source || null,
    origin_duty_id: ctx.caller.crossBoard?.sourceDutyID || null,
    origin: submit ? "api" : ctx.caller.kind === "agent" ? "agent" : "human",
    // WHICH person. `origin` said "a human", which was the same thing as "the owner" until a
    // board could be shared; now a member files work too, and a card that says "from you" to
    // everyone who opens the board is wrong for all but one of them. From outside, the token's
    // name is the nearest thing to a who.
    created_by: ctx.caller.kind === "human" ? ctx.caller.uid : null,
    created_by_name: ctx.caller.kind === "human" ? ctx.caller.name : submit ? ctx.caller.tokenName || null : internal.from ? internal.from.created_by_name : null,
    // Filed by a person's chat (chats.md): the console links back to it, for them.
    ...(ctx.caller.chat ? { chat_id: ctx.caller.chat } : {}),
    // The token that filed it, by its hash: who a submit token may see, and whose webhook hears
    // about every move it makes.
    filed_by_token: ctx.caller.tokenKey || null,
    external_ref: externalRef,
    api_ref: apiRef,
    metadata,
    assigned_agent_id: null,
    outcome_summary: null,
    spawned_by: review?.key || str(body.spawned_by, "spawned_by", { max: 64, fallback: null }) || null,
    blocked_by: null,
    last_question: review ? str(body.question, "question", { max: 4000, fallback: `Created from ${sources.length === 1 ? "note" : "notes"}. Approve this suggested duty?` }) : null,
    last_resolution: null,
    kind,
    ...(kind === "work" ? { report: report ?? false } : {}),
    reserved_for: reservedFor,
    affinity: null,
    lane: null,
    // Files the person filing it is about to attach. The console adds them once the duty exists, and a
    // runner claims within seconds — so it waits for this many before it starts, rather than working
    // a duty whose input has not arrived.
    expect_files: intIn(body.expect_files, "expect_files", 0, MAX_ATTACHMENTS, 0),
    // Left out, a work duty takes the board's default. Setup and rules duties are kept: they are the
    // record of how the board came to be set up the way it is.
    expire_after_days:
      body.expire_after_days != null
        ? expireDays(body.expire_after_days)
        : kind === "work"
          ? (project.profile && project.profile.expire_after_days) || 0
          : 0,
    expires_at: null,
    created_at: now,
    updated_at: now,
  };
  const id = dutyId();
  const ops = [putOp("duties", id, duty)];
  for (const source of sources.slice(1)) ops.push(putOp("note_sources", `${source.key}:${id}`, {
    project_id: project.key, owner_uid: project.owner_uid, note_id: source.key, duty_id: id, created_at: now,
  }));
  if (review) ops.push(putOp("threads", threadId(), {
    duty_id: id, project_id: project.key, owner_uid: project.owner_uid,
    ...authorOf(ctx.caller, agentId), kind: "question", message: duty.last_question, created_at: now,
    metadata: { source_note_id: sources[0].key, source_note_ids: sources.map(n => n.key) },
  }));

  // Does this interrupt something the caller is holding?
  let blocked = null;
  if (deliveryRoot) {
    blocked = addDeliveryChild(deliveryRoot, held, agentId, groupId, agent, priority, duty, id, ops, ctx, now);
  } else if (priority === "immediate_blocker" && agentId && !review) {
    const aKey = agentKey(project.key, agentId);
    const agent = await ctx.store.get("agents", aKey);
    // Only the duty the filing comes from is interrupted: one spawned by another duty (a machine filing
    // the failed deploy of a duty whose lane has moved on) orders the queue and parks nothing.
    if (agent && agent.active_duty_id && (!spawningID || spawningID === agent.active_duty_id)) {
      const held = await ctx.store.get("duties", agent.active_duty_id);
      if (held && held.status === "active") {
        if (deliveryMember(held)) throw conflict("file an interrupting child into the held delivery group");
        duty.parent_id = duty.parent_id || held.key;
        ops.push(...putDuty(held, { ...PARKED, status: "blocked", blocked_by: id, holder: null, lane: null, updated_at: now }));
        ops.push(...putAgent(aKey, agent, { active_duty_id: null, last_seen_at: now }));
        blocked = held.key;
      }
    }
  }

  if (legacySplit && blocked !== held.key) ops.push(...putDuty(held, {}));
  if (apiRef) await ctx.store.ensureUniqueIndex("duties", ["api_ref"]);
  try {
    if (review) await writeNotes(ctx, [review.key, ...sources.map((n) => n.key)], (rows) => linkSuggestion(rows, { review, agentId, sources, rounds: duty.source_note_rounds, id, ops }));
    else if (!internal.reviewNotes) await writeDutyOps(ctx, ops);
    else {
      // The board's pointer to its review moves with the review.
      await writeDutyOps(ctx, ops, () => writeBoard(ctx, project.key, (row) => ({
        set: { notes_review_duty_id: id, notes_reviewed_through: Math.max(row.notes_reviewed_through || 0, internal.reviewedThrough || 0) },
        ops,
      })));
    }
  } catch (err) {
    // Two retries of one external_ref, at once: the other one's duty is the answer to both.
    const existing = apiRef && (isUniqueViolation(err) || err.status === 409) ? await dutyByRef(ctx, apiRef) : null;
    if (existing) return filedWithDelivery(existing, project, groupId);
    throw err;
  }
  await ctx.publish(project.key, id, { t: "duty", id, status: duty.status });
  if (deliveryRoot && blocked !== groupId) await publishDelivery(ctx, project.key, { id: groupId });
  if (internal.reviewNotes || review) await ctx.publish(project.key, null, { t: "notes" });
  if (review) await notifyNeedsYou(ctx, project, { ...duty, key: id }, duty.last_question);
  if (blocked) {
    // The interrupt released whoever it interrupted, in the same transaction.
    await ctx.publish(project.key, blocked, {
      t: "duty",
      id: blocked,
      status: "blocked",
      ag: agentEvent(agentId, null, now),
    });
  }

  return { duty_id: id, status: duty.status, priority, kind, delay_seconds: duty.delay_seconds ?? null, eligible_at: duty.eligible_at ?? null, reserved_for: reservedFor, blocked_duty_id: blocked, external_ref: externalRef, ...(groupId ? { delivery_parent_id: groupId } : {}) };
}

/**
 * The role a newly filed duty starts with. On a board with a team that is whoever reads new duties
 * first, and nobody filing work chooses otherwise — except an agent splitting the duty it holds,
 * which has just worked out who each piece is for and may say so.
 */
async function filedRole(ctx, body, project, { kind, held, outsider }) {
  const wanted = str(body.role, "role", { max: 32, fallback: "" });
  if (!hasRoster(project) || kind !== "work") {
    if (wanted) throw badRequest("this board has no team, so there is no role to name");
    return null;
  }
  if (!wanted) return project.roster.intake;
  if (ctx.caller.kind !== "agent" || outsider) {
    throw forbidden("file the duty without 'role': on this board the role that reads new duties first decides who works them");
  }
  if (!held || held.status !== "active" || held.project_id !== project.key) {
    throw conflict("name a role only for work you are splitting out of the duty you hold");
  }
  const roster = await rosterInForce(ctx, project.key);
  if (!roster || !roster.roles.some((r) => r.id === wanted)) {
    throw badRequest(`this board has no role '${wanted}' — its roles are: ${roster ? roster.roles.map((r) => r.id).join(", ") : "none"}`);
  }
  return wanted;
}

/** Whose namespace an `external_ref` is in: the token, machine or person filing. Two integrations
 *  that both call their work "build-42" are two duties. */
const refOwner = (caller) => caller.crossBoard ? caller.crossBoard.refOwner : caller.tokenKey || caller.machineId || caller.uid || "";

async function dutyByRef(ctx, apiRef) {
  const { rows } = await ctx.store.query("duties", { where: [{ field: "api_ref", op: "=", value: apiRef }], limit: 1 });
  return rows[0] || null;
}

const filedAlready = (duty) => ({
  duty_id: duty.key,
  status: duty.status,
  priority: duty.priority,
  delay_seconds: duty.delay_seconds ?? null,
  eligible_at: duty.eligible_at ?? null,
  kind: duty.kind || "work",
  reserved_for: duty.reserved_for || null,
  blocked_duty_id: null,
  external_ref: duty.external_ref || null,
  existing: true,
  ...(duty.delivery_parent_id ? { delivery_parent_id: duty.delivery_parent_id } : {}),
});

/** The caller's own fields, carried on the duty and handed back on every read and webhook. Small,
 *  because it is stored on a row the console reads whole. */
const MAX_METADATA_BYTES = 2048;

function metadataFrom(v) {
  if (v == null) return null;
  if (typeof v !== "object" || Array.isArray(v)) throw badRequest("'metadata' must be a JSON object");
  const json = JSON.stringify(v);
  if (json.length > MAX_METADATA_BYTES) throw badRequest(`'metadata' must be at most ${MAX_METADATA_BYTES} bytes as JSON`);
  return JSON.parse(json);
}

/**
 * Who a new duty is reserved for, if anyone.
 *
 * A machine may reserve work for itself — that is how a session that finds a missing tool asks
 * for a setup duty on its own computer. A person may reserve for any agent prefix.
 *
 * A project token may reserve for a machine linked to the board, and only that: a reservation to a
 * name no runner has would sit queued for ever with nothing to say why. A token the owner pinned to
 * one runner files everything there, and may not ask for anywhere else.
 */
async function reservation(ctx, body, projectKey) {
  const wanted = str(body.reserved_for, "reserved_for", { max: 64, fallback: "" });
  if (ctx.caller.kind === "human") return wanted || null;
  if (ctx.caller.machineId) {
    if (!wanted) return null;
    if (wanted !== ctx.caller.agentPrefix) {
      throw forbidden(`this machine can reserve work only for itself ('${ctx.caller.agentPrefix}')`);
    }
    return wanted;
  }
  const pin = ctx.caller.reserveFor || "";
  if (pin) {
    if (wanted && !reservedTo(pin, wanted)) throw forbidden(`this token's duties go to '${pin}' — the board's owner set that on the token`);
    return wanted || pin;
  }
  if (!wanted) return null;
  const prefixes = await runnerPrefixes(ctx, projectKey);
  if (!prefixes.some((p) => reservedTo(p, wanted))) {
    throw badRequest(
      prefixes.length
        ? `'reserved_for' must name one of this board's runners: ${prefixes.join(", ")}`
        : "this board has no runners to reserve work for — a person links a machine to it first",
    );
  }
  return wanted;
}

/**
 * A duty row for work the server files on its own — the rules duty a new board starts with, the
 * setup duty a newly linked machine gets. Returned as a put op so it lands in the caller's
 * transaction. Not counted against MAX_OPEN_DUTIES: each is bounded by what triggers it (one per
 * board, one per link).
 */
export function seedDuty(project, { title, brief, kind, priority = "next", reservedFor = null, now = Date.now(), fields = {} }) {
  oneOf(priority, "priority", STANDARD_PRIORITIES);
  rejectDelayFields(fields);
  if (fields.priority != null) oneOf(fields.priority, "priority", STANDARD_PRIORITIES);
  const id = dutyId();
  const op = putOp("duties", id, {
    project_id: project.key,
    owner_uid: project.owner_uid,
    parent_id: null,
    title,
    brief,
    status: "queued",
    priority,
    prio_rank: RANK[priority],
    origin: "human",
    created_by: null,
    created_by_name: "DutyBoard",
    assigned_agent_id: null,
    outcome_summary: null,
    spawned_by: null,
    blocked_by: null,
    last_question: null,
    last_resolution: null,
    kind,
    ...(kind === "work" ? { report: false } : {}),
    reserved_for: reservedFor,
    affinity: null,
    lane: null,
    created_at: now,
    updated_at: now,
    // What filed it, where the caller needs that recorded on the row itself — a recurring duty
    // carries the occurrence it belongs to, under a unique index, so one occurrence files one duty.
    ...fields,
  });
  return { id, op };
}

/**
 * `POST /duty/checkpoint` — record a question, a note, or a milestone.
 *
 * With `set_status: "needs_decision"` this is the non-blocking pause: the question goes
 * on the duty's thread, the duty parks, and the agent is released to claim other work.
 */
async function checkDeliveryRelease(ctx, body, duty, agentId, { resolution = false, decision = false } = {}) {
  if (!deliveryMember(duty)) return null;
  if (resolution) {
    if (waitingForChildren(duty)) throw conflict("the parent must wait for its children to finish");
  } else {
    await requireDeliveryMachine(ctx, body, duty);
    deliveryHeld(duty, agentId);
  }
  const root = duty.delivery_parent_id ? await deliveryRootOf(ctx, duty) : duty;
  const recovery = decision || (resolution && duty.status === "needs_decision");
  if (!recovery && (root.delivery_group.phase === "sealed" || root.delivery_group.pending?.duty_id === duty.key)) {
    throw conflict("settle the pending delivery operation before releasing this duty, or park for a recovery decision");
  }
  return duty.delivery_parent_id ? root : null;
}

export async function checkpointDuty(ctx, body) {
  const duty = await loadDuty(ctx, body.duty_id);
  const project = await projectOfDuty(ctx.caller, duty, ctx.store);
  const agentId = agentIdFrom(ctx, body, { required: false });
  const now = Date.now();

  if (body.set_status && (duty.kind === "note" || duty.approval_required)) throw forbidden("notes and unapproved suggestions cannot be activated; a person must approve the suggestion");
  const kind = oneOf(body.kind, "kind", THREAD_KINDS, "note");
  if (kind === "resolution" && ctx.caller.kind === "agent") {
    // Only a human resolves. Otherwise an agent could answer its own question and the
    // decision log would stop meaning what it says.
    throw forbidden("agents cannot post a 'resolution' — use /duty/resolve as a human");
  }
  let message = prose(body.message, "message", { required: true, max: 4000 });
  const options = suggestedOptions(body.suggested_options);
  let setStatus = body.set_status
    ? oneOf(body.set_status, "set_status", ["needs_decision", "blocked", "active", "queued"])
    : null;
  // Back to the queue is a machine giving up the duty it holds, for now: it waits a while and is
  // tried again — here or on another machine — until the rounds run out and a person is asked.
  let retryAt = null;
  let entryKind = kind;
  if (setStatus === "queued") {
    if (ctx.caller.kind !== "agent" || !ctx.caller.machineId) throw forbidden("only a machine gives a duty back to the queue to be tried again");
    if (duty.status !== "active" || !agentId || duty.assigned_agent_id !== agentId) {
      throw conflict(`duty '${duty.key}' is not one you are holding`, { status: duty.status, assigned_agent_id: duty.assigned_agent_id || null });
    }
    const round = duty.retry_rounds || 0;
    if (round < RETRY_DELAYS_MS.length) {
      retryAt = now + RETRY_DELAYS_MS[round];
      message += ` It goes back to the queue and is tried again in ${Math.round(RETRY_DELAYS_MS[round] / 60000)} minutes.`;
    } else {
      setStatus = "needs_decision";
      entryKind = "question";
      message += ` It has gone back to the queue ${round} times already. What should change before it is tried again?`;
    }
  }
  const humanNote = ctx.caller.kind === "human" && kind === "note";
  // A session stopping as its duty is cancelled can still get a last call in. That must not bring
  // the duty back: only a person takes a duty out of a terminal state.
  if (setStatus && ctx.caller.kind !== "human" && (duty.status === "done" || duty.status === "failed")) {
    throw conflict(`duty '${duty.key}' is already ${duty.status}`, { status: duty.status });
  }

  // Built once and returned below. A caller that has just written an entry should not
  // have to re-read the thread to find out what it wrote — that read is the single most
  // common one this API serves, and it is entirely avoidable.
  const entryKey = threadId();
  const entry = {
    duty_id: duty.key,
    project_id: project.key,
    owner_uid: project.owner_uid,
    ...authorOf(ctx.caller, agentId),
    kind: entryKind,
    message,
    metadata: options.length ? { suggested_options: options } : null,
    created_at: humanNote ? Math.max(now, (duty.notes_seen_at || 0) + 1) : now,
  };
  // One duty's thread is the other unbounded write path: an agent that checkpoints in a
  // loop grows a single document set forever, and unlike duties nothing else ever prunes it.
  const entries = await ctx.store.countAtMost(
    "threads",
    [{ field: "duty_id", op: "=", value: duty.key }],
    MAX_THREAD_ENTRIES,
  );
  if (entries >= MAX_THREAD_ENTRIES) {
    throw badRequest(
      `duty '${duty.key}' already has ${MAX_THREAD_ENTRIES} thread entries, which is the ` +
        `limit. A duty needing this much discussion should be finished, failed, or split ` +
        `into smaller ones with /duty/enqueue.`,
    );
  }

  const ops = [putOp("threads", entryKey, entry)];

  const deliveryRoot = setStatus && setStatus !== duty.status
    ? await checkDeliveryRelease(ctx, body, duty, agentId, { decision: setStatus === "needs_decision" }) : null;
  let state = duty.status;
  let freed = null; // set when this checkpoint releases the agent, for the live payload
  if (setStatus && setStatus !== duty.status) {
    state = setStatus;
    // Leaving `active` releases the holder slot, in the same write that changes the status.
    const next = { ...stripMeta(duty), ...(setStatus === "active" ? { ...NOT_WAITING, blocked_by: null } : PARKED), status: setStatus, updated_at: now };
    if (setStatus === "blocked") next.parked_at = now;
    if (retryAt) {
      // Open to every machine once it is due: the one that gave it back may be what is wrong.
      next.eligible_at = retryAt;
      next.delay_seconds = (retryAt - now) / 1000;
      next.retry_rounds = (duty.retry_rounds || 0) + 1;
      next.affinity = null;
    }
    if (setStatus !== "active") {
      next.holder = null;
      next.lane = null;
      // A daemon parking this keeps it for the machine that has the worktree (see claimBlocker).
      // Only a machine can ask, and only for itself; everyone else's park leaves it open to all.
      if (body.affinity === true && ctx.caller.machineId && !retryAt) next.affinity = machineAffinity(ctx, now);
    }
    if (setStatus === "needs_decision") {
      next.last_question = options.length ? `${message} Options: ${options.join(" / ")}` : message;
      next.last_resolution = null;
    }
    ops.push(...putDuty(duty, next));
    if (deliveryRoot) ops.push(...putDuty(deliveryRoot, {}));
    if (FREES_AGENT.has(setStatus) && duty.assigned_agent_id) {
      const aKey = agentKey(project.key, duty.assigned_agent_id);
      const agent = await ctx.store.get("agents", aKey);
      if (agent && agent.active_duty_id === duty.key) {
        ops.push(...putAgent(aKey, agent, { active_duty_id: null, last_seen_at: now }));
        freed = duty.assigned_agent_id;
      }
    }
  }

  if (state !== duty.status) await writeDutyOps(ctx, ops);
  else await writeDutyEntry(ctx, duty, ops);
  await ctx.publish(project.key, duty.key, {
    t: "thread",
    id: duty.key,
    status: state,
    ...(freed ? { ag: agentEvent(freed, null, now) } : {}),
    // A person wrote on a duty being worked: the machine holding it passes it to the session now
    // (see duty/notes), rather than at the end, when the work is done without it.
    ...(ctx.caller.kind === "human" && kind === "note" && state === "active" ? { pn: 1 } : {}),
  });
  if (setStatus === "needs_decision" && duty.status !== "needs_decision") {
    await notifyNeedsYou(ctx, project, duty, options.length ? `${message} (${options.join(" / ")})` : message);
  }
  return { ok: true, state, duty_id: duty.key, entry: { id: entryKey, ...entry } };
}

/**
 * `POST /duty/handoff` — `{ duty_id, to_role, note }`. The role holding a duty passes it to another.
 *
 * It stays the SAME duty: its thread, its files and — for a machine — the worktree its work is in
 * all carry over, which is the point. A builder hands work that has not landed to a reviewer who
 * verifies it where it sits, so nothing merges until it has been seen working; a reviewer hands it
 * straight back with findings, and the builder picks up the same branch.
 *
 * It goes back to the queue ahead of work nobody has started, since a duty in flight is worth
 * finishing first, and is kept for the machine that holds its workspace while that machine is around.
 *
 * Two handoffs stop for a person instead. A reviewer sending work back for the Nth time, where N is
 * the board's limit: two roles that cannot agree need someone to say what should change. And, when
 * the board asks for it, a plan: a person approves it before anyone builds it.
 */
export async function handoffDuty(ctx, body) {
  requireAgent(ctx.caller);
  if (ctx.caller.scope === "submit") throw forbidden("this credential works no duties, so it has none to hand on");
  const agentId = agentIdFrom(ctx, body, { required: true });
  const duty = await loadDuty(ctx, body.duty_id);
  const project = await projectOfDuty(ctx.caller, duty, ctx.store);
  const now = Date.now();

  if (duty.status !== "active" || duty.assigned_agent_id !== agentId) {
    throw conflict(`duty '${duty.key}' is not one you are holding`, { status: duty.status, assigned_agent_id: duty.assigned_agent_id || null });
  }
  const deliveryRoot = await checkDeliveryRelease(ctx, body, duty, agentId);
  const roster = (duty.kind || "work") === "work" ? await rosterInForce(ctx, project.key) : null;
  const from = roleFor(roster, duty);
  if (!from) throw conflict("this board has no team to hand a duty to — finish it yourself, or park it with a question");
  const toId = str(body.to_role, "to_role", { required: true, max: 32 });
  const to = roster.roles.find((r) => r.id === toId);
  const team = roster.roles.filter((r) => r.id !== from.id).map((r) => `'${r.id}' (${r.name})`).join(", ");
  if (!to) throw badRequest(`this board has no role '${toId}' — you can hand this duty to: ${team}`);
  if (to.id === from.id) throw badRequest(`you are ${from.name} already — hand it to another role (${team}), or carry on`);
  const note = prose(body.note, "note", { required: true, max: 4000 });
  await unreadNotes(ctx, duty, "handoff");

  const settings = settingsFrom(roster.settings);
  const sentBack = !!from.reviews && !!to.reviewed;
  const bounces = (duty.bounces || 0) + (sentBack ? 1 : 0);
  const handoffs = (duty.handoffs || 0) + 1;
  const stuck = sentBack && bounces % settings.max_bounces === 0;
  const plan = settings.plan_approval && !!from.plans && !to.plans;
  // Passed around without ever being finished: any two roles can do this, not only a reviewer and a builder.
  const circling = !stuck && !plan && handoffs % settings.max_handoffs === 0;
  const question = stuck
    ? `${from.name} has sent this back to ${to.name} ${bounces} times. The latest findings:\n\n${note}\n\nWhat should change before ${to.name} tries again?`
    : plan
      ? `${from.name} proposes this plan for ${to.name} to build:\n\n${note}\n\nApprove it, or say what to change.`
      : circling
        ? `This duty has been handed from role to role ${handoffs} times without being finished. ${from.name}'s latest note, for ${to.name}:\n\n${note}\n\nWhat should happen to it?`
        : null;
  const machine = !!ctx.caller.machineId;
  const risk = riskAfter(duty, from, body, machine);
  // What only the machine that ran the session can say, and so is taken only from one: which model
  // did the work, and that the project's checks passed on what is being handed over.
  const workedWith = machine && body.worked_with && typeof body.worked_with === "object"
    ? { agent: str(body.worked_with.agent, "worked_with.agent", { max: 40 }), model: str(body.worked_with.model, "worked_with.model", { max: 160 }) }
    : null;
  const checks = machine && body.checks && typeof body.checks === "object" && body.checks.passed === true
    ? { command: str(body.checks.command, "checks.command", { max: 500 }), commit: str(body.checks.commit, "checks.commit", { max: 64 }), at: now }
    : null;
  const status = question ? "needs_decision" : "queued";
  const base = RANK[duty.priority] ?? RANK.next;

  // The next holder may revise the work. Retain the receipt as evidence and let the
  // next reviewer attest to the accumulated work again.
  const contribution = deliveryRoot && acceptedContribution(duty) ? pendingDeliveryContribution(duty) : null;
  const next = {
    ...stripMeta(duty),
    ...PARKED,
    ...(contribution ? { delivery_contribution: contribution } : {}),
    status,
    role: to.id,
    handoff: { from: from.id, from_name: from.name, to: to.id, note, sent_back: sentBack, at: now, ...(workedWith ? { worked_with: workedWith } : {}), ...(checks ? { checks } : {}) },
    handoffs,
    bounces,
    risk,
    // Ahead of fresh work at the same priority, behind anything more urgent.
    prio_rank: Math.min(duty.prio_rank ?? base, base - 0.5),
    holder: null,
    lane: null,
    // The work is in this machine's worktree; the next role picks it up there while it is around.
    affinity: ctx.caller.machineId ? machineAffinity(ctx, now) : duty.affinity || null,
    ...(question ? { last_question: clip(question, 4000), last_resolution: null } : {}),
    updated_at: now,
  };
  const ops = [
    ...putDuty(duty, next),
    putOp("threads", threadId(), {
      duty_id: duty.key,
      project_id: project.key,
      owner_uid: project.owner_uid,
      ...authorOf(ctx.caller, agentId),
      kind: "checkpoint",
      message: note,
      metadata: {
        handoff: {
          from: from.id, from_name: from.name, to: to.id, to_name: to.name, sent_back: sentBack, risk,
          // What the machine said for itself: the model that did the work, and the tests it saw pass.
          ...(workedWith ? { worked_with: workedWith } : {}),
          ...(checks ? { checks: { command: checks.command, commit: checks.commit } } : {}),
        },
      },
      created_at: now,
    }),
    roleEventOp(project, duty, from, now, { stints: 1, ms: stintMs(duty, now), handoffs: 1 }),
  ];
  if (sentBack) ops.push(roleEventOp(project, duty, to, now, { sent_back: 1 }));
  // And the board remembers what its reviewers send back, for the next look at why (a retro duty).
  const retro = sentBack ? await noteSentBack(ctx, project, roster, duty, from, to, note, now, ops) : null;
  if (question) {
    ops.push(putOp("threads", threadId(), {
      duty_id: duty.key,
      project_id: project.key,
      owner_uid: project.owner_uid,
      author_type: "agent",
      author_id: "DutyBoard",
      kind: "question",
      message: stuck
        ? `${from.name} and ${to.name} have passed this back and forth ${bounces} times. What should change before it is tried again?`
        : plan
          ? `Approve ${from.name}'s plan before ${to.name} builds it?`
          : `This duty has been handed on ${handoffs} times without being finished. What should happen to it?`,
      metadata: plan ? { suggested_options: ["Approve the plan"] } : null,
      created_at: now + 1,
    }));
  }
  const aKey = agentKey(project.key, agentId);
  const agent = await ctx.store.get("agents", aKey);
  if (agent && agent.active_duty_id === duty.key) ops.push(...putAgent(aKey, agent, { active_duty_id: null, last_seen_at: now }));

  const parent = contribution ? childTransition(deliveryRoot, duty, next, ops, now) : null;
  if (deliveryRoot && !parent) ops.push(...putDuty(deliveryRoot, {}));
  await writeDutyOps(ctx, ops);
  if (parent) await publishDelivery(ctx, project.key, parent);
  await ctx.publish(project.key, duty.key, {
    t: "duty",
    id: duty.key,
    status,
    handoff: { from: from.id, to: to.id, sent_back: sentBack },
    ag: agentEvent(agentId, null, now),
  });
  if (question) await notifyNeedsYou(ctx, project, duty, question);
  if (retro) await ctx.publish(project.key, retro, { t: "duty", id: retro, status: "queued" });
  // A recurring duty remembers where the role that reads duties first sent it, so the next run goes
  // straight there instead of being read and routed again. After the handoff, and unable to fail it.
  if (duty.schedule_id && from.intake && !question) {
    await rememberRoute(ctx, duty.schedule_id, project.key, { role: to.id, risk, at: now }).catch((err) => console.log("remembering a schedule's route:", err && err.message));
  }

  return {
    ok: true,
    duty_id: duty.key,
    status,
    role: to.id,
    bounces,
    risk,
    message: question
      ? `Not handed on yet: a person is asked first${stuck ? " what should change" : plan ? " to approve the plan" : " what should happen to it"}. Stop this session now; ${to.name} takes it once they answer.`
      : `Handed to ${to.name}. It is no longer yours: stop this session now.`,
  };
}

const riskRank = (r) => Math.max(0, RISKS.indexOf(r || "normal"));

/**
 * How careful a duty's review should be after this handoff. The role that reads duties first, or one
 * that plans, sets it either way — they are the ones deciding what the work is. Anyone else may only
 * raise it. And a machine that saw the change touch one of the board's sensitive paths makes it high,
 * whatever anyone said.
 */
function riskAfter(duty, from, body, machine) {
  const current = duty.risk || "normal";
  if (machine && body.sensitive === true) return "high";
  if (body.risk == null || body.risk === "") return current;
  const wanted = oneOf(body.risk, "risk", RISKS);
  return from.intake || from.plans || riskRank(wanted) > riskRank(current) ? wanted : current;
}

/**
 * Remember a send-back on the board's roster row, as an op for the caller's transaction, and — every
 * `RETRO_EVERY` of them — file a retro duty to look at what keeps coming back. Answers the retro
 * duty's id when it filed one.
 */
async function noteSentBack(ctx, project, roster, duty, from, to, note, now, ops) {
  const recent = [...(roster.sent_backs || []), { duty_id: duty.key, title: duty.title, from: from.name, to: to.name, note: clip(note, 600), at: now }].slice(-SENT_BACKS_KEPT);
  let since = (roster.sent_back_since_retro || 0) + 1;
  let filed = null;
  if (since >= RETRO_EVERY && !(await hasUnfinished(ctx, project.key, [{ field: "kind", op: "=", value: "retro" }]))) {
    const seeded = seedDuty(project, { ...retroDuty(recent), kind: "retro", now });
    ops.push(seeded.op);
    filed = seeded.id;
    since = 0;
  }
  ops.push(putOp("rosters", project.key, { ...stripMeta(roster), sent_backs: recent, sent_back_since_retro: since }));
  return filed;
}

/** Give the reviewer a preview of each finding and a duty ID for the full thread. */
export function retroDuty(sentBacks) {
  const intro = "Reviewers on this board have sent work back these times lately:\n\n";
  const instructions =
    "\n\nFind what they have in common — the same kind of finding more than once is a standard nobody was told, or one that is too vague to follow. " +
    "Read the duties' threads for the full findings (duty_thread), and any duty a person reopened. " +
    "Then propose the smallest changes that would have prevented them: to a role's charter (board_roster_submit, with the whole team), " +
    "to the project's rules (board_rules_submit, with the whole rules), or both. A person accepts each before it takes effect. " +
    "If nothing repeats, say so and change nothing.";
  const recent = sentBacks.slice(-SENT_BACKS_KEPT);
  let listed = "- none recorded yet: read the board's recent duties for work that was sent back or reopened.";
  if (recent.length) {
    const budget = MAX_BRIEF - intro.length - instructions.length - (recent.length - 1);
    const perFinding = Math.floor(budget / recent.length);
    listed = recent.map(({ duty_id, title, from, to, note }) => {
      const reference = `- \`${duty_id}\` — `;
      const excerpt = `“${clip(title, 50)}”: ${from} sent it back to ${to} — ${note}`.replace(/\s+/g, " ");
      return reference + clip(excerpt, perFinding - reference.length);
    }).join("\n");
  }
  return {
    title: "Look at what keeps being sent back",
    brief: intro + listed + instructions,
  };
}

/**
 * Refuse a claim on a duty that has used its board's allowance of agent session time, and ask a
 * person whether to go on. The duty parks with the question; answering it grants the same allowance
 * again. A bound on the bill, in the spirit of MAX_OPEN_DUTIES: hitting it means something is looping.
 */
async function withinBudget(ctx, duty, board, project, now, deliveryRoot) {
  const minutes = board && board.runner && board.runner.duty_minutes != null ? board.runner.duty_minutes : DEFAULT_DUTY_MINUTES;
  if (!minutes || (duty.kind || "work") !== "work") return;
  const usage = await ctx.store.get("duty_usage", duty.key);
  const used = (usage && usage.ms) || 0;
  const allowed = minutes * 60000 + (duty.budget_extra_ms || 0);
  if (used < allowed) return;
  const hours = (ms) => `${Math.round(ms / 360000) / 10}h`;
  const question = `Agents have spent ${hours(used)} of session time on this duty, over this board's limit of ${hours(allowed)} for one duty. Answer to let it go on for as long again — or cancel it, or say what should change.`;
  await writeDutyOps(ctx, [
    ...(deliveryRoot ? putDuty(deliveryRoot, {}) : []),
    ...putDuty(duty, { ...PARKED, status: "needs_decision", last_question: question, last_resolution: null, budget_asked_ms: minutes * 60000, holder: null, lane: null, updated_at: now }),
    putOp("threads", threadId(), { duty_id: duty.key, project_id: project.key, owner_uid: project.owner_uid, author_type: "agent", author_id: "DutyBoard", kind: "question", message: question, metadata: null, created_at: now }),
  ]);
  await ctx.publish(project.key, duty.key, { t: "duty", id: duty.key, status: "needs_decision" });
  await notifyNeedsYou(ctx, project, duty, question);
  throw conflict(`duty '${duty.key}' is over its board's limit of agent time and is waiting for a person to say whether it goes on`, { used_ms: used, allowed_ms: allowed });
}

/**
 * `POST /duty/usage` — `{ duty_id, ms, delivery_protocol? }`. A machine reports how long its session lasted.
 * A grouped duty stays bound to the same machine after the session ends.
 *
 * Time is kept in a row of its own. Its write shares the duty revision so a late report cannot
 * recreate usage after the duty is removed.
 */
const MAX_REPORT_TOKENS = 1_000_000_000;
const MAX_REPORT_COST_USD = 10_000;

function costIn(v, field) {
  if (v == null) return 0;
  if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > MAX_REPORT_COST_USD) {
    throw badRequest(`'${field}' must be a number between 0 and ${MAX_REPORT_COST_USD}`);
  }
  return Math.round(v * 1e6) / 1e6;
}

export async function reportUsage(ctx, body) {
  if (!ctx.caller.machineId) throw forbidden("only the machine that ran a session reports its time");
  const duty = await loadDuty(ctx, body.duty_id);
  const project = await projectOfDuty(ctx.caller, duty, ctx.store);
  if (deliveryMember(duty)) await requireDeliveryMachine(ctx, body, duty);
  const ms = intIn(body.ms, "ms", 0, 24 * 60 * 60 * 1000, 0);
  const inTok = intIn(body.input_tokens, "input_tokens", 0, MAX_REPORT_TOKENS, 0);
  const cacheRead = intIn(body.cache_read_tokens, "cache_read_tokens", 0, MAX_REPORT_TOKENS, 0);
  const cacheCreate = intIn(body.cache_create_tokens, "cache_create_tokens", 0, MAX_REPORT_TOKENS, 0);
  const outTok = intIn(body.output_tokens, "output_tokens", 0, MAX_REPORT_TOKENS, 0);
  const cost = costIn(body.cost_usd, "cost_usd");
  const row = await ctx.store.get("duty_usage", duty.key);
  const hasTokenMetrics = !!(inTok || cacheRead || cacheCreate || outTok || cost ||
    (row && (row.input_tokens || row.cache_read_tokens || row.cache_create_tokens || row.output_tokens || row.cost_usd)));
  const next = {
    project_id: project.key,
    owner_uid: project.owner_uid,
    duty_id: duty.key,
    ms: ((row && row.ms) || 0) + ms,
    sessions: ((row && row.sessions) || 0) + 1,
    ...(hasTokenMetrics ? {
      input_tokens: ((row && row.input_tokens) || 0) + inTok,
      cache_read_tokens: ((row && row.cache_read_tokens) || 0) + cacheRead,
      cache_create_tokens: ((row && row.cache_create_tokens) || 0) + cacheCreate,
      output_tokens: ((row && row.output_tokens) || 0) + outTok,
      cost_usd: Math.round((((row && row.cost_usd) || 0) + cost) * 1e6) / 1e6,
    } : {}),
    updated_at: Date.now(),
  };
  await writeDutyEntry(ctx, duty, [putOp("duty_usage", duty.key, next)]);
  return {
    ok: true,
    duty_id: duty.key,
    ms: next.ms,
    sessions: next.sessions,
    ...(hasTokenMetrics ? {
      input_tokens: next.input_tokens,
      cache_read_tokens: next.cache_read_tokens,
      cache_create_tokens: next.cache_create_tokens,
      output_tokens: next.output_tokens,
      cost_usd: next.cost_usd,
    } : {}),
  };
}

/**
 * When the last piece of a split duty finishes, file one more: check the pieces together.
 *
 * A role that splits a duty finishes its own with the plan, and each piece is then built and
 * reviewed on its own — so nothing ever asked whether the pieces, together, did what the original
 * asked for. This asks it once, of a reviewer, when `finishing` is the last of them (or is the split
 * duty itself, finishing after all its pieces). Answers ops for the caller's transaction, and the new
 * duty's id.
 */
async function acceptanceOps(ctx, project, finishing, roster, now) {
  const parentKey = finishing.split_from || finishing.key;
  const parent = finishing.split_from ? await ctx.store.get("duties", finishing.split_from) : finishing;
  // Checked once; and a check of the whole that itself files follow-ups is not checked again in turn.
  if (!parent || parent.acceptance_duty_id || parent.acceptance_of || deliveryMember(parent)) return { ops: [], id: null };
  // The split duty has to be finished too: while its role is still filing pieces, the count is not final.
  if (finishing.split_from && parent.status !== "done" && parent.status !== "failed") return { ops: [], id: null };
  const { rows } = await ctx.store.query("duties", {
    where: [{ field: "project_id", op: "=", value: project.key }, { field: "split_from", op: "=", value: parentKey }],
    limit: 50,
  });
  const pieces = rows.map((d) => (d.key === finishing.key ? finishing : d));
  if (!pieces.length || pieces.some((d) => d.key !== finishing.key && UNFINISHED.includes(d.status))) return { ops: [], id: null };
  const stateOf = (d) => (d.key === finishing.key ? finishing.outcome_status : d.status);
  // Nothing was delivered — every piece failed or was cancelled — so there is no whole to check.
  if (!pieces.some((d) => stateOf(d) === "done")) return { ops: [], id: null };

  const reviewer = roster && (roster.roles.find((r) => r.reviews) || intakeOf(roster));
  const listed = pieces
    .map((d) => `- “${d.title}” (\`${d.key}\`, ${stateOf(d)}): ${clip(d.key === finishing.key ? finishing.outcome_text : d.outcome_summary || "no outcome recorded", 300)}`)
    .join("\n");
  const seeded = seedDuty(project, {
    title: clip(`Check the whole: ${parent.title}`, 200),
    brief: clip(
      `“${parent.title}” was split into ${pieces.length} ${pieces.length === 1 ? "piece" : "pieces"}, and the last of them has now finished. Each was built and reviewed on its own. ` +
        "Check what nobody has yet: that together they deliver what was originally asked. Use it the way the person who asked would, on what has actually landed; do not review each piece again.\n\n" +
        `**Originally asked**\n\n${parent.brief}\n\n**The pieces**\n\n${listed}\n\n` +
        "If it holds together, complete this duty saying what you checked. If something is missing or the pieces do not fit, file what is needed with duty_enqueue — saying what and why — and name it in your outcome.",
      4000,
    ),
    kind: "work",
    now,
    fields: { role: reviewer ? reviewer.id : null, acceptance_of: parentKey, risk: "high", agent_options: null },
  });
  const ops = [seeded.op];
  // Marked on the split duty, so a piece reopened and finished again does not file a second check.
  if (parent.key !== finishing.key) ops.push(...putDuty(parent, { acceptance_duty_id: seeded.id }));
  return { ops, id: seeded.id, onSelf: parent.key === finishing.key };
}

/**
 * Refuse the role holding a duty finishing it when that role's work is verified first, while the team has
 * someone to verify it: it hands the duty on instead.
 */
function refuseUnreviewed(roster, role) {
  if (!role || !role.reviewed) return;
  const reviewers = roster.roles.filter((r) => r.reviews);
  if (!reviewers.length) return;
  throw conflict(
    `as ${role.name} you do not finish this duty yourself: its work is verified first. Hand it on with duty_handoff to ` +
      `${reviewers.map((r) => `'${r.id}' (${r.name})`).join(" or ")}, with a note saying what changed, how you tested it and what to look at first. ` +
      `Nothing is landed or completed until they pass it.`,
    { role: role.id, hand_to: reviewers.map((r) => r.id) },
  );
}

/** `POST /duty/complete` — active → done, with the summary that outlives the run. */
export async function completeDuty(ctx, body) {
  return finishDuty(ctx, body, "done");
}

/** `POST /duty/fail` — the honest end. Not in the happy path, but `failed` is a
 *  state in the spec and a duty that cannot be done must be able to reach it. */
export async function failDuty(ctx, body) {
  return finishDuty(ctx, body, "failed");
}

/**
 * `POST /duty/cancel` — call a duty off.
 *
 * It ends `failed`, not deleted: the record of what was asked and why it was called off stays on
 * the board, and the webhook says so like any other ending.
 *
 * A person on the board may cancel a duty in any unfinished state. The status change is what stops
 * the work: the daemon holding it ends the session and everything it started, then removes the
 * duty's worktree or folder, and says so on the thread.
 *
 * The token that filed a duty may take it back too, but only while nobody is working it: a duty a
 * session holds is not that caller's to pull out from under it.
 */
export async function cancelDuty(ctx, body) {
  const caller = ctx.caller.kind === "human" ? ctx.caller : requireAgent(ctx.caller);
  const duty = await loadDuty(ctx, body.duty_id);
  await projectOfDuty(caller, duty, ctx.store);
  const reason = prose(body.reason, "reason", { max: 1000, fallback: "" });
  const said = reason ? `: ${reason}` : ".";
  if (caller.kind === "human") {
    return finishDuty(ctx, { duty_id: duty.key, reason: `Cancelled by ${caller.name}${said}` }, "failed", { duty, cancelled: true });
  }
  if (!caller.tokenKey || duty.filed_by_token !== caller.tokenKey) {
    throw forbidden(`duty '${duty.key}' was not filed by this token — only what it filed can it cancel`);
  }
  if (duty.status === "active") {
    throw conflict(`duty '${duty.key}' is being worked on — cancel it from the board, where whoever holds it can be stopped`, { status: duty.status });
  }
  return finishDuty(ctx, { duty_id: duty.key, reason: `Cancelled by ${caller.tokenName || "the token that filed it"}${said}` }, "failed", { duty, cancelled: true });
}

async function deliveryFinishAccess(ctx, body, duty, agentId, terminal, cancelled) {
  if (cancelled) {
    requireHuman(ctx.caller);
    await projectOfDuty(ctx.caller, duty, ctx.store, { ownerOnly: true });
  } else {
    await requireDeliveryMachine(ctx, body, duty);
    if (!(duty.delivery_group?.phase === "delivered" && waitingForDeploy(duty) && terminal === "done")) {
      deliveryHeld(duty, agentId);
    }
  }
  if (terminal !== "done") return;
  if (duty.delivery_parent_id ? !acceptedContribution(duty) : duty.delivery_group.phase !== "delivered") {
    throw conflict("the duty needs its acknowledged delivery receipt before completion");
  }
}

async function closeDeliveryGroup(ctx, root, summary, finished, ops, now) {
  const group = root.delivery_group;
  if (group.pending || group.phase === "sealed") {
    throw conflict("settle the pending contribution or publication before closing this group");
  }
  const children = await deliveryChildrenOf(ctx, root);
  let counts = group.counts;
  const stopping = children.filter((child) => !terminalDeliveryChild(child));
  const keys = stopping.filter((child) => child.status === "active" && child.assigned_agent_id)
    .map((child) => agentKey(root.project_id, child.assigned_agent_id));
  const agents = await ctx.store.getMany("agents", keys);
  const events = [];
  for (const child of children) {
    const stopped = !terminalDeliveryChild(child);
    const next = {
      delivery_retained: false,
      expires_at: expiresAt(child, child.status, now),
      ...(stopped ? {
        ...PARKED, status: "failed", holder: null, lane: null, affinity: null, blocked_by: null,
        outcome_summary: clip(`Delivery parent closed. ${summary}`, 4000),
        finished_at: now, updated_at: now,
      } : {}),
    };
    if (stopped) {
      const key = agentKey(root.project_id, child.assigned_agent_id);
      const agent = agents.get(key);
      const freed = agent?.active_duty_id === child.key;
      if (freed) ops.push(...putAgent(key, agent, { active_duty_id: null, last_seen_at: now }));
      counts = changeDeliveryCounts(counts, child, { ...child, ...next });
      events.push({
        t: "duty", id: child.key, status: next.status,
        ...(freed ? { ag: agentEvent(child.assigned_agent_id, null, now) } : {}),
      });
    }
    ops.push(...putDuty(child, next));
  }
  finished.delivery_retained = false;
  finished.delivery_group = { ...group, phase: root.delivery_result ? "delivered" : "cancelled", counts };
  return events;
}

async function finishDuty(ctx, body, terminal, { duty: held, cancelled = false, deployWait = null } = {}) {
  const duty = held || (await loadDuty(ctx, body.duty_id));
  const project = await projectOfDuty(ctx.caller, duty, ctx.store);
  // Only `/duty/complete` and `/duty/fail` come without a duty. The machine following the deploy ends
  // the wait with its report, so a session's finish cannot skip the check; a person still can.
  if (!held && ctx.caller.kind === "agent" && waitingForDeploy(duty)) {
    throw conflict(`duty '${duty.key}' is waiting for its deploy: it is finished or woken when the deploy is reported`, {
      reason: "waiting_for_deploy", deploy_wait: deployWaitOf(duty),
    });
  }
  // A complete sent before its machine landed more, arriving late: the machine raised the duty's
  // fence before it landed, so what this complete decided no longer covers what landed (`fenceDuty`).
  if (!held && terminal === "done") refuseFenced(duty, body);
  const agentId = agentIdFrom(ctx, body, { required: false });
  const now = Date.now();
  // A complete held for its deploy may have said it is a report (`pending_report`): its finish — by the
  // report, or by the woken session's complete that says nothing of it — makes the duty one.
  const report = terminal === "done" && (reportFlag(body.report, duty.kind) ?? (duty.pending_report === true || undefined));

  if (duty.kind === "note") throw conflict("notes stay in the notes lane; delete a note to remove it");
  if (duty.approval_required && ctx.caller.kind !== "human") throw forbidden("only a person may approve or reject this suggestion");
  const summaryField = terminal === "done" ? "outcome_summary" : "reason";
  let summary = prose(body[summaryField] ?? body.outcome_summary, summaryField, { required: true, max: 4000 });

  if (duty.status === "done" || duty.status === "failed") {
    throw conflict(`duty '${duty.key}' is already ${duty.status}`, { status: duty.status });
  }
  if (duty.assigned_agent_id && agentId && duty.assigned_agent_id !== agentId) {
    throw forbidden(`duty '${duty.key}' is assigned to agent '${duty.assigned_agent_id}'`);
  }
  const grouped = deliveryMember(duty);
  if (grouped) {
    await deliveryFinishAccess(ctx, body, duty, agentId, terminal, cancelled);
    if (duty.delivery_parent_id && terminal === "done") summary = `Integrated into parent; not deployed.

${clip(summary, 3960)}`;
  }
  // On a board with a team, the role holding the duty decides whether it may be the one to finish it.
  const roster = duty.role && (duty.kind || "work") === "work" ? await rosterInForce(ctx, project.key) : null;
  const role = roleFor(roster, duty);
  if (terminal === "done" && ctx.caller.kind === "agent" && duty.status === "active") refuseUnreviewed(roster, role);
  if (ctx.caller.kind === "agent" && duty.status === "active") await unreadNotes(ctx, duty, terminal);

  const finished = {
    ...PARKED,
    pending_outcome: null,
    pending_report: null,
    ...(deployWait ? { deploy_wait: deployWait } : {}),
    status: terminal,
    outcome_summary: summary,
    ...(report ? { report: true } : {}),
    holder: null,
    lane: null,
    affinity: null,
    expires_at: duty.delivery_parent_id ? null : expiresAt(duty, terminal, now),
    finished_at: now,
    updated_at: now,
  };
  // Which finish of a report this is, for the people it now waits unread for (reports.js).
  const reportId = reportIdFor(duty, { ...duty, ...finished }, now);
  if (reportId !== (duty.report_id ?? null)) finished.report_id = reportId;
  const ops = [
    putOp("threads", threadId(), {
      duty_id: duty.key,
      project_id: project.key,
      owner_uid: project.owner_uid,
      ...authorOf(ctx.caller, agentId),
      kind: "checkpoint",
      message: summary,
      metadata: { terminal },
      created_at: now,
    }),
  ];
  // Work that ended, counted for the boards page. A cancellation is somebody changing their mind
  // and a rejected suggestion was never work, so neither is counted as work that failed.
  if (!cancelled && !duty.approval_required) ops.push(finishOp(project, duty, terminal, now));
  // And for the team's own record: who finished it, and — when it is done — that every builder whose
  // work it carried got it past review, at the first attempt or not.
  if (!cancelled && role && ctx.caller.kind === "agent") {
    ops.push(roleEventOp(project, duty, role, now, { stints: 1, ms: stintMs(duty, now), [terminal]: 1 }));
    if (terminal === "done") {
      for (const built of roster.roles.filter((r) => r.reviewed && (duty.role_trail || []).includes(r.id))) {
        ops.push(roleEventOp(project, duty, built, now, { passed: 1, first_pass: duty.bounces ? 0 : 1 }));
      }
    }
  }

  // The last piece of a split duty: one more duty, to check the pieces together. Only a board with a
  // team splits work between roles, so only a duty that has a role is looked at.
  const whole = roster && !duty.acceptance_of && !grouped
    ? await acceptanceOps(ctx, project, { ...duty, outcome_status: terminal, outcome_text: summary }, roster, now)
    : { ops: [], id: null };
  ops.push(...whole.ops);
  if (whole.onSelf) finished.acceptance_duty_id = whole.id;
  const groupEvents = grouped && !duty.delivery_parent_id
    ? await closeDeliveryGroup(ctx, duty, summary, finished, ops, now) : [];
  const deliveryParent = duty.delivery_parent_id
    ? childTransition(await deliveryRootOf(ctx, duty), duty, { ...duty, ...finished }, ops, now) : null;
  ops.push(...putDuty(duty, finished));

  const holder = agentId || duty.assigned_agent_id;
  let freed = null;
  if (holder) {
    const aKey = agentKey(project.key, holder);
    const agent = await ctx.store.get("agents", aKey);
    if (agent && agent.active_duty_id === duty.key) {
      ops.push(...putAgent(aKey, agent, { active_duty_id: null, last_seen_at: now }));
      freed = holder;
    }
  }

  // Finishing a child that something is blocked behind puts the parent back at the front
  // of the queue. Without this the interrupt pattern is a one-way trip: the parent would
  // sit in `blocked` forever with nothing left to unblock it.
  const parent = await unblockParent(ctx, duty, now, ops);
  // And everything blocked behind it that is not its parent — the duties a setup paused — whether it
  // finished or failed: a failed setup must not hold the board for ever.
  const waiting = await unblockWaiting(ctx, duty, now, ops, parent);

  await writeFinishedDuty(ctx, project.key, now, ops);
  // A report waits, unread, for everyone on its board but a person who finished it themselves: after
  // the transaction, unable to fail the finish, and before its event, so a console that reads its
  // unread reports on that event finds this one.
  const unreadFor = reportId ? await fileUnread(ctx, project, duty, { reportId, except: ctx.caller.kind === "human" ? ctx.caller.uid : null, now }) : null;
  await ctx.publish(project.key, duty.key, {
    t: "duty",
    id: duty.key,
    status: terminal,
    ...(freed ? { ag: agentEvent(freed, null, now) } : {}),
  });
  if (deliveryParent) await publishDelivery(ctx, project.key, deliveryParent);
  // Notify child drawers and all affected queue columns in bounded batches.
  for (let i = 0; i < groupEvents.length; i += 10) {
    await Promise.all(groupEvents.slice(i, i + 10).map((event) => ctx.publish(project.key, event.id, event)));
  }
  if (parent) await ctx.publish(project.key, parent, { t: "duty", id: parent, status: "queued" });
  for (const id of waiting) await ctx.publish(project.key, id, { t: "duty", id, status: "queued" });
  if (whole.id) await ctx.publish(project.key, whole.id, { t: "duty", id: whole.id, status: "queued" });

  // After the transaction, never inside it: making a duty findable must not be able to fail
  // finishing one. This is the moment the outcome summary exists, which is the whole reason
  // a finished duty is worth finding.
  await indexFinished(ctx, duty, project, terminal, summary);
  // And, if a schedule filed this duty, what it should tell the next run. Same reasoning as the
  // line above: after the transaction, and unable to fail the finish.
  await noteScheduleOutcome(ctx, duty, summary);
  // Those a report is unread for who asked to hear of reports are told this one is ready. Same again.
  if (reportId) await notifyReport(ctx, project, { ...duty, outcome_summary: summary }, unreadFor);
  // And the notes it came from, when the board says a note goes once its work is done. Same again.
  await removeFinishedSourceNotes(ctx, project.key, duty, terminal);

  return { ok: true, status: terminal, duty_id: duty.key, unblocked_duty_id: parent };
}

/** Pages of a duty's thread, 200 entries each, that one cleanup pass deletes. A longer thread
 *  is removed over several calls, with the accepted deletion kept until cleanup finishes. */
const THREAD_PAGES_PER_REMOVAL = 5;
/** Pages of a duty's links to notes, 200 each, that cleanup deletes on each side. */
const LINK_PAGES_PER_REMOVAL = 2;
/**
 * The most one automatic removal costs, in calls to the platform: its thread pages at 2 each; its files at 3
 * (one page); its search entry and usage at 1 each; a report's unread rows (2); the duty and note guards (two indexes, a read and
 * the transaction; one that loses a race and goes again is what `RUN_RESERVE` is for); its link pages
 * at 2 each, on both sides; what it held up
 * and its holder at 2 each; retiring the cleanup row (1); and its event: two channels, and a webhook
 * with the reads behind it (4). A setup duty removed by a person also publishes every duty it lets go.
 */
export const REMOVAL_CALLS = 2 * THREAD_PAGES_PER_REMOVAL + 3 + 2 + 2 + 4 + 2 * 2 * LINK_PAGES_PER_REMOVAL + 4 + 1 + 6;

/** How far through a note's linked duties a judgement reads. A note with more is kept. */
const MAX_LINK_PAGES = 8;
/** Notes judged at once: by the request that ended a duty, or by one run of the clock. */
const NOTES_JUDGED_PER_RUN = 10;
/**
 * The most one note costs a run, in calls to the platform: judged (`MAX_LINK_PAGES` pages of its linked
 * duties at 3 each), removed (`REMOVAL_CALLS`), and its share of what is read and written around it — its
 * board, its entry's event, its row (6). A note that is gone costs only its row and its links. A run takes
 * a note only when it can afford this much, beside `RUN_RESERVE` for the writes that settle the batch.
 */
const NOTE_CALLS = 3 * MAX_LINK_PAGES + REMOVAL_CALLS + 6;
/**
 * Notes waiting to be judged, one function-only row per note and keyed by it: `{ project_id, duty_id,
 * due_at, announced }`. `duty_id` names the duty whose ending asked or, once `announced`, the done duty
 * whose thread says the note goes. Written before anything is removed, and deleted only once the note is
 * judged to stay, or is gone with its links: a finish's notes past what it can afford, a note a running
 * review holds, one whose removal failed or takes more than one run (a long thread), and each note a
 * request or a run is judging, so whatever a run cut short does not get through is still there for the
 * clock.
 */
export const NOTE_CLEANUPS = "note_cleanups";
/** How long a note a request is judging is left to that request before the clock may judge it: far
 *  longer than any request runs. */
const CLEANUP_GRACE_MS = 10 * 60 * 1000;
/** When a note a running review holds, or one whose removal failed, is looked at again. Not every
 *  minute: the clock takes the longest waiting first, and a few that keep waiting would take every turn. */
const CLEANUP_RETRY_MS = HOUR_MS;

const deletesNotesWhenDone = (board) => notesSettingsOf(board).delete_when_done === true;

/** `announced`: the thread of `askedBy` already says the note goes, so it is not said again. It decides
 *  nothing else: every judgement of a note reads all its links again. */
const cleanupOp = (board, noteKey, askedBy, dueAt, announced = false) =>
  putOp(NOTE_CLEANUPS, noteKey, { project_id: board.key, duty_id: askedBy, due_at: dueAt, ...(announced ? { announced: true } : {}) });

/**
 * Under the board's Notes setting `delete_when_done`, delete the notes a `work` duty came from once the
 * work from each is done. Called when the duty ends, by any path, and when it is deleted (`status` null).
 * A note goes when:
 *
 *   1. a current suggestion from it is done — the one ending counts. One from before a person cleared
 *      the note's link does not: they asked for new suggestions from it;
 *   2. no duty linked to it, of any round, is unfinished: a sibling still waiting, or waiting for
 *      approval, needs the note and its files;
 *   3. no review still running was given it.
 *
 * Judged whether the duty ended `done` or `failed`, or was deleted, so the answer does not depend on which
 * of two siblings ended first, or how. A `note_review` also carries `source_note_ids` and is never `work`:
 * ending one deletes none of its notes as such, but judges the notes that were waiting for it (rule 3).
 *
 * Every note is written to `note_cleanups` first, in one call, and as many as the request can still
 * afford (`NOTE_CALLS` each, `NOTES_JUDGED_PER_RUN` at most) are judged here: the rest of a broad
 * suggestion, a note a review still holds, and a request cut short are the clock's. Before deletion
 * commits, `sweepNoteCleanups` judges afresh from all the note's links, so reopened work can keep it.
 * After deletion commits, `sweepDutyDeletions` can finish its physical cleanup. The finish's transaction
 * is already committed, so a note cleanup cannot fail it.
 *
 * Two siblings ending at the same moment may each still see the other open, and then the note stays: the
 * safe way round. Or each may see the other done, and each says on its own thread that the note went:
 * both true, and not worth a key of a different shape in the threads to say it once.
 */
async function removeFinishedSourceNotes(ctx, projectKey, duty, status) {
  const kind = duty.kind || "work";
  if ((kind !== "work" && kind !== "note_review") || !sourceNoteIDs(duty).length) return;
  try {
    const board = await ctx.store.get("projects", projectKey);
    if (!board || !deletesNotesWhenDone(board)) return;
    const now = Date.now();
    if (kind === "note_review") {
      await sweepNoteCleanups(ctx, now, { board });
      return;
    }
    const ids = sourceNoteIDs(duty).slice(0, 50);
    const found = await ctx.store.getMany("duties", ids);
    const notes = ids.map((id) => found.get(id)).filter((n) => n && n.kind === "note" && n.project_id === board.key);
    if (!notes.length) return;
    const judged = notes.slice(0, affordable(ctx, NOTE_CALLS, NOTES_JUDGED_PER_RUN));
    await ctx.store.transaction(notes.map((note, i) => cleanupOp(board, note.key, duty.key, i < judged.length ? now + CLEANUP_GRACE_MS : now)));
    await judgeNotes(ctx, board, judged.map((note) => ({ note, asked_by: duty.key })), { ending: status ? { ...duty, status } : null, now });
  } catch (err) {
    // The note stays, and a person can delete it. Not worth failing a finished duty over.
    console.log(`notes: ${duty.key} could not judge the notes it came from:`, err && err.message);
  }
}

/**
 * Judge each `{ note, asked_by, announced }` — a note, the duty whose ending asked, and whether its going
 * was already said — by the rules of `removeFinishedSourceNotes`, and remove the notes whose work is done.
 * Only as many as the run can afford, at `NOTE_CALLS` each; the rest are left as they wait. Each note's row
 * in `note_cleanups` stays until the note is judged to stay or is gone; one a running review holds, or
 * whose deletion could not be accepted, is moved on by `CLEANUP_RETRY_MS`. A run with too few calls
 * to start the deletion leaves the note due again at once. Accepted deletions have a cleanup record.
 * `ending` is the duty ending now, with its new status, which a query may not show yet. Answers how many
 * notes went.
 */
async function judgeNotes(ctx, board, all, { ending = null, now }) {
  const items = all.slice(0, affordable(ctx, NOTE_CALLS, all.length));
  if (!items.length) return 0;
  const reviewing = await notesInRunningReviews(ctx, board, items.map((item) => item.note));
  const going = [];
  const kept = [];
  const later = [];
  const unfinished = [];
  for (const item of items) {
    if (reviewing.has(item.note.key)) {
      later.push(item);
      continue;
    }
    const doneBy = await doneWorkFromNote(ctx, item.note, ending, item.asked_by);
    if (doneBy) going.push({ ...item, asked_by: item.announced ? item.asked_by : doneBy });
    else kept.push(item);
  }
  await announceRemovedNotes(ctx, board, going.filter((item) => !item.announced), now);
  const settled = kept.map((item) => item.note.key);
  let removed = 0;
  for (const item of going) {
    // Asked again before each: what the run has spent so far is known, not estimated.
    if (!canAfford(ctx, REMOVAL_CALLS)) {
      unfinished.push({ ...item, announced: true });
      continue;
    }
    let pending;
    try {
      pending = await beginRemoval(ctx, item.note, "note");
      settled.push(item.note.key);
    } catch (err) {
      console.log(`notes: ${item.note.key} could not be removed, trying again in an hour:`, err && err.message);
      later.push({ ...item, announced: true });
      continue;
    }
    try {
      if (await cleanRemovedDuty(ctx, pending)) removed++;
    } catch (err) {
      console.log(`cleaning up deleted note ${item.note.key}:`, err && err.message);
    }
  }
  // Said to be going by an earlier run that was cut short, and kept now: its work was reopened meanwhile.
  await retractRemovedNotes(ctx, board, kept.filter((item) => item.announced), now);
  const ops = [
    ...settled.map((key) => deleteOp(NOTE_CLEANUPS, key)),
    ...later.map((item) => cleanupOp(board, item.note.key, item.asked_by, now + CLEANUP_RETRY_MS, item.announced)),
    ...unfinished.map((item) => cleanupOp(board, item.note.key, item.asked_by, now, true)),
  ];
  if (ops.length) await ctx.store.transaction(ops);
  if (removed) await ctx.publish(board.key, null, { t: "notes" });
  return removed;
}

/**
 * Say on each done duty that let notes go which they are, authored like the schedule's own notes — and,
 * in the same write and before anything is removed, mark each note's row in `note_cleanups` as said. A
 * run cut short has then told the duty what goes, and the run that finishes the removal does not say it
 * again. Due again after `CLEANUP_GRACE_MS`, so a run that is cut short is followed up, not repeated.
 */
async function announceRemovedNotes(ctx, board, going, now) {
  if (!going.length) return;
  const byDuty = new Map();
  for (const { note, asked_by } of going) byDuty.set(asked_by, [...(byDuty.get(asked_by) || []), note]);
  await ctx.store.transaction([
    ...[...byDuty].map(([dutyKey, notes]) =>
      noteEntryOp(board, dutyKey, notes, now, {
        message: `The work from ${notes.length === 1 ? "this note" : "these notes"} is done, so ${notes.length === 1 ? "it was" : "they were"} deleted, as the board's Notes settings ask: ${titlesOf(notes)}.`,
        metadata: { removed_note_ids: notes.map((n) => n.key) },
      }),
    ),
    ...going.map(({ note, asked_by }) => cleanupOp(board, note.key, asked_by, now + CLEANUP_GRACE_MS, true)),
  ]);
  // A thread event, not a duty one: the finish was already published, and its webhook already sent.
  for (const dutyKey of byDuty.keys()) await ctx.publish(board.key, dutyKey, { t: "thread", id: dutyKey, status: "done" });
}

/** Say on the duty that said notes were going that they stayed after all. */
async function retractRemovedNotes(ctx, board, kept, now) {
  if (!kept.length) return;
  const byDuty = new Map();
  for (const { note, asked_by } of kept) byDuty.set(asked_by, [...(byDuty.get(asked_by) || []), note]);
  await ctx.store.transaction(
    [...byDuty].map(([dutyKey, notes]) =>
      noteEntryOp(board, dutyKey, notes, now, {
        message: `${notes.length === 1 ? "This note was" : "These notes were"} kept after all: when ${notes.length === 1 ? "its" : "their"} removal was tried again, work from ${notes.length === 1 ? "it" : "them"} was no longer all done: ${titlesOf(notes)}.`,
        metadata: { kept_note_ids: notes.map((n) => n.key) },
      }),
    ),
  );
  for (const dutyKey of byDuty.keys()) await ctx.publish(board.key, dutyKey, { t: "thread", id: dutyKey, status: "done" });
}

const titlesOf = (notes) => notes.map((n) => `“${clip(n.title, 120)}”`).join(", ");

const noteEntryOp = (board, dutyKey, notes, now, { message, metadata }) =>
  putOp("threads", threadId(), {
    duty_id: dutyKey,
    project_id: board.key,
    owner_uid: board.owner_uid,
    author_type: "agent",
    author_id: "DutyBoard",
    kind: "note",
    message,
    metadata,
    created_at: now,
  });

/**
 * Judge the notes waiting in `note_cleanups` whose time has come, longest waiting first: the clock's share
 * of deleting notes whose work is done. With `board`, that board's waiting notes whatever their time —
 * what a review that has just ended was holding. A board whose turn fails has its notes moved on, so they
 * do not take every turn from the rest. Answers how many notes went.
 */
export async function sweepNoteCleanups(ctx, now = Date.now(), { board = null, limit = NOTES_JUDGED_PER_RUN } = {}) {
  // Those the run cannot afford stay due, and are the first in line for the next.
  const take = affordable(ctx, NOTE_CALLS, limit);
  if (!take) return 0;
  const where = board
    ? [{ field: "project_id", op: "=", value: board.key }]
    : [
        { field: "due_at", op: ">", value: 0 },
        { field: "due_at", op: "<=", value: now },
      ];
  const { rows } = await ctx.store.query(NOTE_CLEANUPS, { where, order: [{ field: "due_at", dir: "asc" }], limit: take });
  const byBoard = new Map();
  for (const row of rows) byBoard.set(row.project_id, [...(byBoard.get(row.project_id) || []), row]);
  let removed = 0;
  for (const [projectKey, waiting] of byBoard) {
    try {
      removed += await judgeWaitingNotes(ctx, board || (await ctx.store.get("projects", projectKey)), waiting, now);
    } catch (err) {
      console.log(`notes: ${projectKey} could not judge its waiting notes, trying again in an hour:`, err && err.message);
      await moveWaitingOn(ctx, projectKey, waiting, now + CLEANUP_RETRY_MS).catch((e) =>
        console.log(`notes: ${projectKey} could not move its waiting notes on:`, e && e.message),
      );
    }
  }
  return removed;
}

/**
 * Move the rows of `waiting` that are still there on to `dueAt`, as they stand now: the turn that failed
 * may have said a note goes (`announced`) or settled it before it failed, and the rows it started from no
 * longer say so.
 */
async function moveWaitingOn(ctx, projectKey, waiting, dueAt) {
  const current = await ctx.store.getMany(NOTE_CLEANUPS, waiting.map((w) => w.key));
  if (!current.size) return;
  await ctx.store.transaction([...current.values()].map((w) => cleanupOp({ key: projectKey }, w.key, w.duty_id, dueAt, w.announced === true)));
}

/**
 * One board's waiting notes: let go when the board, its setting or the note is gone; judged otherwise. A
 * note that is gone may have gone half way, its row removed and its links not yet (`removeDuty`): those
 * go first, and its row stays, due, while any are left.
 */
async function judgeWaitingNotes(ctx, board, waiting, now) {
  if (!board || !deletesNotesWhenDone(board)) {
    await ctx.store.delete(NOTE_CLEANUPS, waiting.map((w) => w.key));
    return 0;
  }
  const found = await ctx.store.getMany("duties", waiting.map((w) => w.key));
  const items = [];
  const gone = [];
  for (const w of waiting) {
    const note = found.get(w.key);
    if (note && note.kind === "note" && note.project_id === board.key) items.push({ note, asked_by: w.duty_id, announced: w.announced === true });
    else gone.push(w.key);
  }
  const through = [];
  for (const key of gone) if (found.has(key) || (await removeLinks(ctx, key))) through.push(key);
  if (through.length) await ctx.store.delete(NOTE_CLEANUPS, through);
  return judgeNotes(ctx, board, items, { now });
}

/** The notes a review that is still running was given: the board's review, or an older single-note one. */
async function notesInRunningReviews(ctx, board, notes) {
  const reviewIDs = [...new Set([board.notes_review_duty_id, ...notes.map((n) => n.review_duty_id)].filter(Boolean))];
  const reviews = await ctx.store.getMany("duties", reviewIDs);
  const running = new Set();
  for (const review of reviews.values()) {
    if (UNFINISHED.includes(review.status)) for (const id of sourceNoteIDs(review)) running.add(id);
  }
  return running;
}

/**
 * Rules 1 and 2 of `removeFinishedSourceNotes`, for one note: the done current suggestion that lets it
 * go — `prefer` when that is one — or null to keep it. `ending` carries its new status, which a query may
 * not show yet.
 */
async function doneWorkFromNote(ctx, note, ending, prefer) {
  let done = ending && ending.status === "done" && isCurrentSuggestion(note, ending) ? ending.key : null;
  let cursor;
  let pages = 0;
  do {
    const page = await noteSuggestions(ctx, note, cursor);
    for (const d of page.rows) {
      if (ending && d.key === ending.key) continue;
      if (UNFINISHED.includes(d.status)) return null;
      if (d.status === "done" && isCurrentSuggestion(note, d) && (!done || d.key === prefer)) done = d.key;
    }
    cursor = page.cursor;
  } while (cursor && ++pages < MAX_LINK_PAGES);
  // Not read to the end: kept, since an open duty may be on a page not read.
  return cursor ? null : done;
}

/**
 * `POST /duty/quiet` — a scheduled duty whose check found nothing to do.
 *
 * The machine holding it ran the schedule's check, which exited cleanly and printed nothing, so no
 * session is started and the duty is removed rather than finished: a check every fifteen minutes
 * would otherwise fill the Done column with runs that did nothing. The schedule counts it instead.
 * Refused once a person has written on the duty — they asked for something, so an agent wakes.
 */
export async function quietDuty(ctx, body) {
  const agentId = agentIdFrom(ctx, body, { required: true });
  const duty = await loadDuty(ctx, body.duty_id);
  await projectOfDuty(ctx.caller, duty, ctx.store);
  if (!ctx.caller.machineId) throw forbidden("only the machine that ran a duty's check can say it found nothing");
  if (!duty.check || duty.status !== "active" || duty.assigned_agent_id !== agentId) {
    throw conflict(`duty '${duty.key}' is not a checked duty that '${agentId}' holds`, { status: duty.status });
  }
  if ((await peopleNotes(ctx, duty.key)).length) {
    throw conflict(`a person wrote on duty '${duty.key}', so it is worked even though its check found nothing`, { notes: true });
  }
  await removeWholly(ctx, await beginRemoval(ctx, duty, "quiet"));
  return { ok: true, removed: duty.key };
}

/** How long a duty waits for its deploy before the clock wakes it, in minutes: what a machine may ask for, and the default. */
const DEPLOY_WAIT_MINUTES = { min: 15, max: 180, fallback: 90 };
/** A deploy's report, on the duty and its thread. */
const MAX_DEPLOY_REPORT = 4000;
const MAX_OUTCOME = 4000;

/** A machine's name for a deploy wait, or for one report of it. */
const DEPLOY_ID = /^[a-z0-9]{16,64}$/;
function deployId(value, field) {
  if (typeof value !== "string" || !DEPLOY_ID.test(value)) throw badRequest(`'${field}' is required: 16 to 64 characters of a-z and 0-9`);
  return value;
}

async function checkDeliveryDeploy(ctx, body, duty) {
  if (duty.delivery_parent_id) throw conflict("delivery children never deploy separately");
  if (!deliveryGroup(duty)) return;
  await requireDeliveryMachine(ctx, body, duty);
  if (duty.delivery_group.phase !== "delivered" ||
      !duty.delivery_result?.repos.some((repo) => repo.mode === "push" || repo.mode === "squash")) {
    throw conflict("the combined delivery must land before waiting for a deploy");
  }
}

/**
 * The answer to a hold that names the duty's latest wait again: held already, when it still waits in it
 * on the caller's machine, and otherwise refused: the latest wait, once ended, is not held again.
 */
function sameDeployWait(ctx, duty) {
  const wait = deployWaitOf(duty);
  if (wait.waiting && wait.machine_id === ctx.caller.machineId) {
    return { ok: true, duty_id: duty.key, status: "blocked", wake_at: duty.wake_at, repeated: true, deploy_wait: wait };
  }
  throw conflict(
    wait.waiting
      ? `duty '${duty.key}' is held in this deploy wait by another machine`
      : `duty '${duty.key}' was held in this deploy wait, which has ended; it is not held in it again`,
    { reason: "wait_ended", status: duty.status, assigned_agent_id: duty.assigned_agent_id || null, deploy_wait: wait },
  );
}

/** `landing_fence` as a machine sends it: absent (null), or a whole number from 0. */
function landingFence(body, required = false) {
  const value = body.landing_fence;
  if (value == null && !required) return null;
  if (!Number.isSafeInteger(value) || value < 0 || (required && value < 1)) {
    throw badRequest(`'landing_fence' must be a whole number from ${required ? 1 : 0}`);
  }
  return value;
}

/**
 * Refuses a complete — passed on, or asked as a hold — whose `landing_fence` is below the duty's: its
 * machine has landed more since it was sent. One with no fence (a machine from before fences) is not
 * looked at. The check and the write that follows it are one guarded write of the row, so a complete
 * and a raise of the fence never both take effect on what each read.
 */
function refuseFenced(duty, body) {
  const fence = landingFence(body);
  if (fence == null || fence >= (duty.landing_fence || 0)) return;
  throw conflict(
    `duty '${duty.key}' was completed by a request sent before its machine landed more; that request is refused — call duty_complete again`,
    { reason: "fenced", fence: duty.landing_fence, status: duty.status },
  );
}

/**
 * `POST /duty/fence` — `{ duty_id, agent_id, landing_fence }`. The machine running a duty's session
 * raises the duty's landing fence before it lands anything after a complete of that session that was
 * refused, or whose answer it never learned: from then on that complete, should it still arrive, is
 * refused (`refuseFenced`), and it cannot finish the duty without what lands next. The fence only rises
 * (`max`), so asking again is safe and answers the same. REST only, the machine's own.
 *
 * Refused (409, with `reason`) when the complete took effect first, so nothing may land: the duty is
 * finished (`finished`), or waits for its deploy (`waiting_for_deploy`, with its wait). And when the duty
 * is not active and this agent's (`not_held`): its session is being stopped. Every kind is fenced, as
 * every kind's complete is checked against the fence: a setup duty lands work too.
 */
export async function fenceDuty(ctx, body) {
  const agentId = agentIdFrom(ctx, body, { required: true });
  let duty = await loadDuty(ctx, body.duty_id);
  await projectOfDuty(ctx.caller, duty, ctx.store);
  if (!ctx.caller.machineId) throw forbidden("only the machine running a duty's session fences it");
  const fence = landingFence(body, true);
  for (let attempt = 1; ; attempt++) {
    const details = { status: duty.status, assigned_agent_id: duty.assigned_agent_id || null, fence: duty.landing_fence || 0 };
    if (duty.status === "done" || duty.status === "failed") {
      throw conflict(`duty '${duty.key}' is already ${duty.status}: nothing more of it lands`, { ...details, reason: "finished" });
    }
    if (waitingForDeploy(duty)) {
      throw conflict(`duty '${duty.key}' waits for its deploy: nothing more of it lands until then`, { ...details, reason: "waiting_for_deploy", deploy_wait: deployWaitOf(duty) });
    }
    if (duty.status !== "active" || duty.assigned_agent_id !== agentId) {
      throw conflict(`duty '${duty.key}' is not an active duty that '${agentId}' holds`, { ...details, reason: "not_held" });
    }
    if ((duty.landing_fence || 0) >= fence) return { ok: true, duty_id: duty.key, landing_fence: duty.landing_fence, raised: false };
    if (attempt > 3) throw unavailable("this duty is being changed — try fencing it again");
    try {
      await writeDutyOps(ctx, putDuty(duty, { landing_fence: fence }));
      return { ok: true, duty_id: duty.key, landing_fence: fence, raised: true };
    } catch (err) {
      if (!err.details?.concurrent_write) throw err;
      // A complete, a note or an edit won: read the duty again and answer from what it says now.
      const latest = await ctx.store.get("duties", duty.key);
      if (!latest) throw err;
      duty = latest;
    }
  }
}

const STACK_BRANCH = /^duty\/(?:duty|sch)_[0-9A-HJKMNP-TV-Z]{1,26}$/;
const STACK_BASE = /^(?!.*\.\.)(?!\/)(?!.*\/$)[A-Za-z0-9._\/-]{1,200}$/;
const STACK_HEAD = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

/** `stack` as a machine sends it: null to drop it, or the open pull request the duty's work builds on. */
function stackOf(body, ownBranch) {
  const s = body.stack;
  if (s === null) return null;
  if (!s || typeof s !== "object" || Array.isArray(s)) throw badRequest("'stack' must be an object or null");
  if (!Number.isSafeInteger(s.pr) || s.pr < 1) throw badRequest("'stack.pr' must be a pull request number");
  if (typeof s.branch !== "string" || !STACK_BRANCH.test(s.branch)) throw badRequest("'stack.branch' must be another duty's branch, duty/<duty id>, or a recurring duty's, duty/<schedule id>");
  if (s.branch === ownBranch) throw badRequest("a duty cannot build on its own branch");
  if (typeof s.base !== "string" || !STACK_BASE.test(s.base) || s.base === ownBranch) throw badRequest("'stack.base' must be the branch that pull request merges into");
  if (typeof s.head !== "string" || !STACK_HEAD.test(s.head)) throw badRequest("'stack.head' must be a commit id");
  return { pr: s.pr, branch: s.branch, base: s.base, head: s.head, at: Date.now() };
}

/**
 * `POST /duty/stack` — `{ duty_id, agent_id, stack }`. The machine running a work duty's session on a
 * board that delivers by pull request records that the duty's work builds on another duty's open pull
 * request (`stack: { pr, branch, base, head }`), or drops that (`stack: null`). Every later worktree,
 * review and pull request of the duty starts from that branch, not the board's (docs/design/stacked-prs.md).
 * REST only, never an MCP tool: the daemon checks the pull request before it asks.
 *
 * Refused (409, with `reason`) when the duty is not an active work duty this agent holds (`not_held`),
 * or is part of a delivery group (`delivery`), whose work only its parent delivers.
 */
export async function stackDuty(ctx, body) {
  const agentId = agentIdFrom(ctx, body, { required: true });
  let duty = await loadDuty(ctx, body.duty_id);
  await projectOfDuty(ctx.caller, duty, ctx.store);
  if (!ctx.caller.machineId) throw forbidden("only the machine running a duty's session stacks it");
  const stack = stackOf(body, `duty/${duty.key}`);
  for (let attempt = 1; ; attempt++) {
    const details = { status: duty.status, assigned_agent_id: duty.assigned_agent_id || null };
    if ((duty.kind || "work") !== "work" || duty.status !== "active" || duty.assigned_agent_id !== agentId) {
      throw conflict(`duty '${duty.key}' is not an active work duty that '${agentId}' holds`, { ...details, reason: "not_held" });
    }
    if (duty.delivery_parent_id || deliveryGroup(duty)) {
      throw conflict(`duty '${duty.key}' is part of a delivery group, whose parent alone delivers: it cannot build on another pull request`, { ...details, reason: "delivery" });
    }
    if (stack && duty.pr_branch) {
      throw conflict(`duty '${duty.key}' adds to the one pull request its schedule keeps: it cannot build on another`, { ...details, reason: "one_pr" });
    }
    const same = stack === null ? !duty.stack : duty.stack && ["pr", "branch", "base", "head"].every((k) => duty.stack[k] === stack[k]);
    if (same) return { ok: true, duty_id: duty.key, stack: duty.stack || null, changed: false };
    if (attempt > 3) throw unavailable("this duty is being changed — try stacking it again");
    try {
      await writeDutyOps(ctx, putDuty(duty, { stack }));
      return { ok: true, duty_id: duty.key, stack, changed: true };
    } catch (err) {
      if (!err.details?.concurrent_write) throw err;
      const latest = await ctx.store.get("duties", duty.key);
      if (!latest) throw err;
      duty = latest;
    }
  }
}

/**
 * `POST /duty/deploy-wait` — `{ duty_id, agent_id, wait_id, outcome_summary, waiting_for?, wait_minutes? }`.
 * The machine running a work duty's session holds the session's `duty_complete`, on a board that checks
 * each deploy before a duty is done, because the work it landed is deploying.
 *
 * Not done yet: no outcome, no finish counted, nothing a finish starts. The duty parks as `blocked` for
 * this machine, freeing its agent and lane in the same write, with what the session said it did kept as
 * `pending_outcome`, until this machine reports the deploy (`deployReportDuty`) or the clock wakes it at
 * `wake_at` (`wakeStalledDeploys`). Refused as a finish would be: to a role whose work is verified first,
 * and while a person's note is unread. REST only: a session must not park its own duty past its deploy.
 *
 * The machine names the wait (`wait_id`) from what landed, so asking again after a lost answer names the
 * same wait and is told what became of it (`sameDeployWait`) before anything else is looked at.
 */
export async function deployWaitDuty(ctx, body) {
  const agentId = agentIdFrom(ctx, body, { required: true });
  const waitId = deployId(body.wait_id, "wait_id");
  const duty = await loadDuty(ctx, body.duty_id);
  const project = await projectOfDuty(ctx.caller, duty, ctx.store);
  if (!ctx.caller.machineId) throw forbidden("only the machine running a duty's session holds it for its deploy");
  if (duty.deploy_wait?.id === waitId) return sameDeployWait(ctx, duty);
  // A hold asked for before the machine landed more, arriving late, is a complete that is fenced off.
  try {
    refuseFenced(duty, body);
  } catch (err) {
    if (err.status === 409) err.details = { ...err.details, deploy_wait: deployWaitOf(duty) };
    throw err;
  }
  const summary = prose(body.outcome_summary, "outcome_summary", { required: true, max: MAX_OUTCOME });
  // What the held complete said of being a report, kept for its finish (`finishDuty`); false or absent
  // leaves it as an earlier hold left it, as a complete leaves the flag.
  const report = reportFlag(body.report, duty.kind);
  const waitingFor = str(body.waiting_for, "waiting_for", { max: 500 });
  const minutes = intIn(body.wait_minutes, "wait_minutes", DEPLOY_WAIT_MINUTES.min, DEPLOY_WAIT_MINUTES.max, DEPLOY_WAIT_MINUTES.fallback);
  try {
    if ((duty.kind || "work") !== "work" || duty.status !== "active" || duty.assigned_agent_id !== agentId) {
      throw conflict(`duty '${duty.key}' is not an active work duty that '${agentId}' holds`, { status: duty.status, kind: duty.kind || "work" });
    }
    await checkDeliveryDeploy(ctx, body, duty);
    const roster = duty.role ? await rosterInForce(ctx, project.key) : null;
    refuseUnreviewed(roster, roleFor(roster, duty));
    await unreadNotes(ctx, duty, "done");
  } catch (err) {
    // A refused hold says where the duty is and which wait it has, so the machine need not read it to know.
    if (err.status === 409) err.details = { ...err.details, status: duty.status, deploy_wait: deployWaitOf(duty) };
    throw err;
  }

  const now = Date.now();
  const wakeAt = now + minutes * 60_000;
  const held = { id: waitId, machine_id: ctx.caller.machineId, by: null, report_id: null, status: null, at: now };
  const ops = [
    ...putDuty(duty, {
      ...PARKED,
      status: "blocked",
      waiting_on: "deploy",
      delivery_started: true,
      deploy_wait: held,
      // This hold and no other, also when a later one is given the same name: see `deployReportDuty`.
      waiting_rev: rowRev(duty) + 1,
      waiting_for: waitingFor || null,
      wake_at: wakeAt,
      pending_outcome: summary,
      pending_report: report === true || duty.pending_report === true || null,
      blocked_by: null,
      holder: null,
      lane: null,
      affinity: machineAffinity(ctx, now),
      updated_at: now,
    }),
    putOp("threads", threadId(), {
      duty_id: duty.key,
      project_id: project.key,
      owner_uid: project.owner_uid,
      ...authorOf(ctx.caller, agentId),
      kind: "checkpoint",
      message: `Landed; waiting for its deploy${waitingFor ? ` (${waitingFor})` : ""} before it is done. What it did: ${summary}`,
      metadata: { waiting_on: "deploy", wake_at: wakeAt },
      created_at: now,
    }),
  ];
  const aKey = agentKey(project.key, agentId);
  const agent = await ctx.store.get("agents", aKey);
  if (agent && agent.active_duty_id === duty.key) ops.push(...putAgent(aKey, agent, { active_duty_id: null, last_seen_at: now }));

  try {
    await writeDutyOps(ctx, ops);
  } catch (err) {
    if (!err.details?.concurrent_write) throw err;
    // The same hold, asked twice at once: the one that lost is answered as a repeat of the one that won.
    const latest = await ctx.store.get("duties", duty.key);
    if (latest?.deploy_wait?.id !== waitId) throw err;
    return sameDeployWait(ctx, latest);
  }
  await ctx.publish(project.key, duty.key, { t: "duty", id: duty.key, status: "blocked", ag: agentEvent(agentId, null, now) });
  return { ok: true, duty_id: duty.key, status: "blocked", wake_at: wakeAt, repeated: false, deploy_wait: deployWaitOf({ status: "blocked", waiting_on: "deploy", deploy_wait: held }) };
}

/**
 * `POST /duty/deploy-report` — `{ duty_id, agent_id, wait_id, report_id, report, complete? }`. The machine
 * a duty waits on says how its deploy went, once every workflow it followed has settled.
 *
 * The duty is woken: back at the front of the queue for this machine, with `report` as its
 * `deploy_report`, so the session it resumes checks the deployed work before completing. With
 * `complete: true`, because nothing deployed, it is finished as any duty is (`finishDuty`), with what its
 * session said it did and the report as its outcome, and no session — unless a person wrote on it while
 * it waited: then it is woken for them. The write records how the wait ended (`deploy_wait`).
 *
 * Safe to send again. A report for the duty's latest wait that has already ended, by this report, another,
 * the clock or a person, changes nothing and is answered `applied: false` with how it ended, and one that
 * names another wait than the duty's latest is refused as such. Both are answered from the row alone, to
 * the wait's own machine as to any other on the board, before the report or the delivery rules are looked
 * at: a machine whose first answer was lost must be able to learn it, whatever has changed since.
 *
 * The row keeps only its latest wait, so a name the duty had before that one can be held again. A report
 * is therefore pinned to the hold it first read (`waiting_rev`): a retry after a lost write never applies
 * to a later hold, even one of the same name on the same machine.
 */
export async function deployReportDuty(ctx, body) {
  const agentId = agentIdFrom(ctx, body, { required: true });
  const waitId = deployId(body.wait_id, "wait_id");
  const reportId = deployId(body.report_id, "report_id");
  let duty = await loadDuty(ctx, body.duty_id);
  const project = await projectOfDuty(ctx.caller, duty, ctx.store);
  if (!ctx.caller.machineId) throw forbidden("only the machine following a duty's deploy reports it");
  const hold = duty.waiting_rev;
  for (let attempt = 1; ; attempt++) {
    const wait = deployWaitOf(duty);
    if (wait?.id !== waitId) {
      throw conflict(`duty '${duty.key}' is not in the deploy wait this report is for`, { reason: "other_wait", status: duty.status, deploy_wait: wait });
    }
    if (!wait.waiting) return { ok: true, duty_id: duty.key, status: duty.status, applied: false, deploy_wait: wait };
    if (duty.waiting_rev !== hold) {
      throw conflict(`duty '${duty.key}' was held again under this name since this report was sent; the wait it was for has ended`, {
        reason: "other_wait", held_again: true, status: duty.status, deploy_wait: wait,
      });
    }
    if (wait.machine_id !== ctx.caller.machineId) throw forbidden(`another machine follows the deploy duty '${duty.key}' waits for`);
    // Only a report that can still be applied is held to what applying needs, and on every try: the
    // machine's readiness for a delivery can go between one write and the next.
    const payload = await deployReportPayload(ctx, body, duty);
    if (attempt > 3) throw unavailable("this deploy is still waiting, but its duty is being changed — try reporting again");
    try {
      return await recordDeployReport(ctx, project, duty, agentId, { ...payload, reportId });
    } catch (err) {
      if (!err.details?.concurrent_write) throw err;
      // An edit or a note can win without ending this wait, and anything else that won ended it: read
      // the duty again and answer from what it says now.
      const latest = await ctx.store.get("duties", duty.key);
      if (!latest) throw err;
      duty = latest;
    }
  }
}

async function deployReportPayload(ctx, body, duty) {
  await checkDeliveryDeploy(ctx, body, duty);
  const report = prose(body.report, "report", { required: true, max: MAX_DEPLOY_REPORT });
  if (body.complete != null && typeof body.complete !== "boolean") throw badRequest("'complete' must be true or false");
  return { report, complete: body.complete === true, protocol: body.delivery_protocol };
}

async function recordDeployReport(ctx, project, duty, agentId, { report, reportId, complete, protocol }) {
  const now = Date.now();
  const applied = (status, ended) => ({ ok: true, duty_id: duty.key, status, applied: true, deploy_wait: deployWaitOf({ status, deploy_wait: ended }) });
  if (complete && !(await notesSince(ctx, duty)).length) {
    // As the agent that held it, which is one of this machine's: the finish is that session's, held until now.
    // Keep both parts when their combined size exceeds an outcome's limit. The original summary is
    // also on the parking checkpoint; clipping only the concatenation could lose the whole report.
    const summary = duty.pending_outcome || "";
    const summaryLimit = MAX_OUTCOME - 2 - Math.min(report.length, MAX_OUTCOME / 2);
    const earlier = clip(summary, summaryLimit);
    const outcome = earlier ? `${earlier}\n\n${clip(report, MAX_OUTCOME - earlier.length - 2)}` : report;
    const finish = { duty_id: duty.key, agent_id: duty.assigned_agent_id || agentId, outcome_summary: outcome, delivery_protocol: protocol };
    const ended = endedWait(duty, "report", "done", now, reportId);
    await finishDuty(ctx, finish, "done", { duty, deployWait: ended });
    return applied("done", ended);
  }
  const ended = endedWait(duty, "report", "queued", now, reportId);
  await wakeDuty(ctx, project, duty, {
    message: complete ? `Nothing deployed, but a person wrote on it while it waited, so it is woken for them. ${report}` : `Its deploy has settled; woken to check it. ${report}`,
    report,
    author: authorOf(ctx.caller, agentId),
    affinity: machineAffinity(ctx, now),
    ended,
    now,
  });
  return applied("queued", ended);
}

/**
 * A duty waiting for its deploy, back at the front of the queue with `report` for the session that takes
 * it, kept for the machine `affinity` names (null: any machine), and `message` on its thread. `ended` is
 * its `deploy_wait` with how this wake ended it.
 */
async function wakeDuty(ctx, project, duty, { message, report, author, affinity, ended, now }) {
  const woken = {
    ...stripMeta(duty),
    ...NOT_WAITING,
    status: "queued",
    priority: "immediate_blocker",
    prio_rank: RANK.immediate_blocker,
    deploy_report: report,
    ...(ended ? { deploy_wait: ended } : {}),
    affinity,
    holder: null,
    lane: null,
    updated_at: now,
  };
  await writeDutyOps(ctx, [
    ...putDuty(duty, woken),
    putOp("threads", threadId(), {
      duty_id: duty.key,
      project_id: project.key,
      owner_uid: project.owner_uid,
      ...author,
      kind: "note",
      message: clip(message, MAX_DEPLOY_REPORT + 200),
      metadata: { deploy_report: true },
      created_at: now,
    }),
  ]);
  // With the row it wrote, so a webhook for the event does not read it again (see WAKE_CALLS).
  await ctx.publish(project.key, duty.key, { t: "duty", id: duty.key, status: "queued" }, { ...woken, key: duty.key });
}

/** Deploy waits the clock wakes per run; the rest on the next, a minute later. */
const WAKE_PER_TICK = 20;
/**
 * The most waking one duty costs: its row read again (1), the lock index if cold (1), the
 * guarded transaction (1), and its event (two channels and at most four calls for a webhook).
 * A refused write reads its current revision (1) and does not publish.
 */
export const WAKE_CALLS = 1 + 1 + 1 + 2 + 4;

/**
 * Wake the duties whose machine has not reported their deploy by `wake_at`, soonest first, as many as the
 * run can afford: each costs at most `WAKE_CALLS`, so what is affordable when it starts stays affordable to
 * the last. Each is read again before anything is written: one the machine reported, or a person moved,
 * since the query is left as it is. Woken for any machine: the one that was following it is gone, or
 * would have said. Answers how many were woken.
 */
export async function wakeStalledDeploys(ctx, now = Date.now(), limit = WAKE_PER_TICK) {
  const take = affordable(ctx, WAKE_CALLS, Math.min(limit, WAKE_PER_TICK));
  if (!take) return 0;
  const { rows } = await ctx.store.query("duties", {
    where: [
      { field: "wake_at", op: ">", value: 0 },
      { field: "wake_at", op: "<=", value: now },
    ],
    order: [{ field: "wake_at", dir: "asc" }],
    limit: take,
    keys_only: true,
  });
  let woken = 0;
  for (const { key } of rows) {
    try {
      if (await wakeStalled(ctx, key, now)) woken++;
    } catch (err) {
      if (err.status !== 409) console.log(`waking ${key}:`, err && err.message);
    }
  }
  return woken;
}

async function wakeStalled(ctx, key, now) {
  const duty = await ctx.store.get("duties", key);
  if (!duty || !(duty.wake_at > 0) || duty.wake_at > now) return false;
  if (!waitingForDeploy(duty)) {
    // A wait that a write left behind — a function from before waits, rolled back to while one waited —
    // would hold its place at the front of this read on every run, and with enough of them nothing would
    // be woken again. It is not waiting, so there is nothing to wake: what it left is cleared.
    await writeDutyOps(ctx, putDuty(duty, NOT_WAITING));
    return false;
  }
  const machine = (duty.affinity && (duty.affinity.machine_name || duty.affinity.machine_id)) || "the runner";
  const report =
    `The machine following this deploy (${machine}) did not report back${duty.waiting_for ? `; it was following ${duty.waiting_for}` : ""}. ` +
    "Check it yourself: `gh run list --commit <sha>` for the commit this duty landed, then `gh run view <run>`.";
  await wakeDuty(ctx, { key: duty.project_id, owner_uid: duty.owner_uid }, duty, {
    message: report,
    report: clip(report, MAX_DEPLOY_REPORT),
    author: { author_type: "agent", author_id: "DutyBoard" },
    affinity: null,
    ended: endedWait(duty, "clock", "queued", now),
    now,
  });
  return true;
}

/** How many of a duty's notes a claim carries: the newest, which are the ones still likely to matter. */
const NOTES_ON_CLAIM = 10;

/** The notes people have written on a duty, oldest first — what a session starting on it is shown. */
async function peopleNotes(ctx, dutyKey) {
  const { rows } = await ctx.store.query("threads", {
    where: [{ field: "duty_id", op: "=", value: dutyKey }],
    order: [{ field: "created_at", dir: "desc" }],
    limit: MAX_THREAD_ENTRIES,
  });
  return rows
    .filter((t) => t.author_type === "human" && t.kind === "note")
    .slice(0, NOTES_ON_CLAIM)
    .reverse()
    .map((t) => ({ from: t.author_name || "a person", message: t.message, created_at: t.created_at }));
}

/**
 * Refuses an agent's finish while people have written on the duty since its session was shown the
 * notes — a person who adds "also do X" while the work is under way would otherwise watch it be
 * marked done without X. The refusal carries the notes, and counts as showing them: the next
 * finish goes through unless someone writes again.
 */
async function unreadNotes(ctx, duty, terminal) {
  const verb = { done: "completed", failed: "failed", handoff: "handed on" }[terminal];
  const again = terminal === "handoff" ? "duty_handoff" : `duty_${terminal === "done" ? "complete" : "fail"}`;
  const notes = await notesSince(ctx, duty);
  if (!notes.length) return;
  await markNotesSeen(ctx, duty, notes);
  const listed = notes.map((t) => `- ${t.author_name || "A person"}: ${t.message}`).join("\n");
  throw conflict(
    `not ${verb} yet — a person wrote on this duty while you were working on it:\n` +
      `${listed}\n` +
      `Do what the note${notes.length > 1 ? "s ask" : " asks"} first. If that changes the work, land it again (commit and ` +
      `duty_integrate, put it in out/, or make it through the board's MCP servers), then call ${again} again — this refusal will not repeat for the same notes.`,
    { notes: notes.length },
  );
}

/** The notes people have written on a duty since its session was last shown them, oldest first. */
async function notesSince(ctx, duty) {
  const { rows } = await ctx.store.query("threads", {
    where: [
      { field: "duty_id", op: "=", value: duty.key },
      { field: "created_at", op: ">", value: duty.notes_seen_at || 0 },
    ],
    order: [{ field: "created_at", dir: "asc" }],
    limit: MAX_THREAD_ENTRIES,
  });
  return rows.filter((t) => t.author_type === "human" && t.kind === "note");
}

/**
 * Records that the session has been shown these notes, for the same active claim. A concurrent
 * cancel or other write can take the revision first, leaving this request to be retried.
 */
async function markNotesSeen(ctx, duty, notes) {
  const seen = notes[notes.length - 1].created_at;
  const current = await ctx.store.get("duties", duty.key);
  if (!current || current.status !== "active" || current.assigned_agent_id !== duty.assigned_agent_id || current.claimed_at !== duty.claimed_at) return;
  if ((current.notes_seen_at || 0) >= seen) return;
  if (deliveryMember(current) && !deliveryMember(duty)) {
    throw conflict("the duty joined a delivery group while its notes were being read; try again");
  }
  await writeDutyOps(ctx, putDuty(current, { notes_seen_at: seen }));
}

/**
 * `POST /duty/notes` — `{ duty_id, agent_id, delivery_protocol? }`. Read and acknowledge
 * new notes for the active session. The bound machine forwards them to the agent
 * while it works. Empty when there is nothing new.
 */
export async function newNotes(ctx, body) {
  requireAgent(ctx.caller);
  const agentId = agentIdFrom(ctx, body, { required: true });
  const duty = await loadDuty(ctx, body.duty_id);
  await projectOfDuty(ctx.caller, duty, ctx.store);
  if (deliveryMember(duty)) await requireDeliveryMachine(ctx, body, duty);
  if (duty.status !== "active" || duty.assigned_agent_id !== agentId) {
    throw conflict(`duty '${duty.key}' is not one you are holding`, { status: duty.status });
  }
  const notes = await notesSince(ctx, duty);
  if (notes.length) await markNotesSeen(ctx, duty, notes);
  return { notes: notes.map((t) => ({ from: t.author_name || "a person", message: t.message, created_at: t.created_at })) };
}

/**
 * `POST /duty/reopen` — done was wrong. Back to the queue, with a note saying why.
 *
 * The one transition out of a terminal state, and the reason it exists is that `done` is an
 * agent's claim, not a fact. Something ships, you use it, it does not work — and until now
 * the only moves were to edit the status by hand, which says nothing about what went wrong
 * and leaves the duty findable in search as finished work, or to file a new duty, which
 * starts a fresh history for the same job and loses the thread that explains it.
 *
 * The note is REQUIRED. A duty that comes back with no reason is worse than one that never
 * came back: the next agent to claim it re-reads an outcome summary saying the work is done,
 * and has nothing to tell it otherwise. So the note goes on the thread AND onto the row,
 * where `poll` and `claim` carry it into the agent's context without a thread fetch.
 *
 * HUMAN ONLY, like resolve. An agent that finds a problem in finished work enqueues a duty
 * for it — that is what the operating protocol tells it to do, and it keeps the board's
 * history honest: reopening is a verdict on somebody's work, and the person whose board it
 * is gets to pass it. It is also the one thing here that could loop: an agent able to
 * revive its own failures could churn a board forever, and no cap makes that behaviour
 * anything but a bug.
 */
export async function reopenDuty(ctx, body) {
  requireHuman(ctx.caller);
  const duty = await loadDuty(ctx, body.duty_id);
  const project = await projectOfDuty(ctx.caller, duty, ctx.store);
  const now = Date.now();
  if (deliveryMember(duty)) await projectOfDuty(ctx.caller, duty, ctx.store, { ownerOnly: true });
  if (deliveryGroup(duty) && duty.delivery_group.phase !== "delivered") {
    throw conflict("this delivery parent cannot reopen; file corrective work as a new duty");
  }
  if (excludedChild(duty)) throw conflict("an excluded delivery child cannot reopen; file new work");
  const note = prose(body.note ?? body.reason, "note", { required: true, max: 4000 });

  if (duty.status !== "done" && duty.status !== "failed") {
    throw conflict(`duty '${duty.key}' is ${duty.status}, so there is nothing to reopen`, { status: duty.status });
  }

  if (duty.approval_required) throw conflict("this suggestion was not approved; request a new suggestion from its note");

  // Reopening moves a duty from the finished pile back into the unfinished one, so it is
  // held to the same bound as creating one. Counted before anything is written.
  const open = await ctx.store.countAtMost(
    "duties",
    [
      { field: "project_id", op: "=", value: project.key },
      { field: "status", op: "in", value: UNFINISHED },
    ],
    MAX_OPEN_DUTIES,
  );
  if (open >= MAX_OPEN_DUTIES) {
    throw badRequest(
      `this board already has ${MAX_OPEN_DUTIES} unfinished duties, which is the limit. ` +
        `Finish or delete some before sending this one back.`,
    );
  }

  // Front of the queue by default: work that was delivered and does not work is the most
  // urgent thing on most boards, and it is why somebody is looking at this screen.
  rejectDelayFields(body);
  const priority = oneOf(body.priority, "priority", STANDARD_PRIORITIES, "immediate_blocker");
  const terminal = duty.status;
  // Work a person sent back starts again with whoever reads new duties first, who has the note saying
  // why and decides who should take it — and it counts against every role it had passed through.
  const roster = duty.role && (duty.kind || "work") === "work" ? await rosterInForce(ctx, project.key) : null;
  const usage = await ctx.store.get("duty_usage", duty.key);
  const usedMs = (usage && usage.ms) || 0;

  const contribution = duty.delivery_parent_id ? pendingDeliveryContribution(duty) : null;
  const ops = [
    putOp("threads", threadId(), {
      duty_id: duty.key,
      project_id: project.key,
      owner_uid: project.owner_uid,
      ...authorOf(ctx.caller),
      kind: "reopen",
      message: note,
      metadata: { reopened_from: terminal },
      created_at: now,
    }),
    ...putDuty(duty, {
      status: "queued",
      ...NOT_WAITING,
      blocked_by: null,
      delivery_started: false,
      ...(contribution ? { delivery_contribution: contribution } : {}),
      ...(duty.delivery_group ? { delivery_reopened: true } : {}),
      priority,
      prio_rank: RANK[priority],
      delay_seconds: null,
      eligible_at: null,
      // What it claimed, kept — but not as `outcome_summary`, which on this board means
      // "this is finished and here is what happened". Leaving it there would put an outcome
      // on a queued duty and show a green Outcome panel above a duty nobody has redone.
      outcome_summary: null,
      previous_outcome: duty.outcome_summary || duty.previous_outcome || null,
      reopen_note: note,
      reopened_from: terminal,
      reopened_at: now,
      finished_at: null,
      // Not a cap, a signal. Nothing refuses the fourth reopen — a person doing this is
      // paying attention by definition — but a duty that keeps coming back is worth being
      // able to see is coming back, on the duty and in the thread.
      reopen_count: (duty.reopen_count || 0) + 1,
      // A person asking for it again is a person saying it is worth more time: the allowance of
      // agent time counts from here, not from the first attempt.
      budget_extra_ms: usedMs,
      budget_asked_ms: 0,
      holder: null,
      lane: null,
      // Redone from scratch, in a fresh worktree: whatever the last one left is the old attempt.
      affinity: null,
      // Not finished any more, so not on its way off the board either.
      expires_at: null,
      // Nor the finish of a report that anyone is still to read.
      ...(duty.report_id ? { report_id: null } : {}),
      updated_at: now,
      ...(roster ? { role: intakeOf(roster).id, handoff: null } : {}),
    }),
  ];
  if (roster && terminal === "done") {
    for (const worked of roster.roles.filter((r) => (duty.role_trail || []).includes(r.id) && !r.intake)) {
      ops.push(roleEventOp(project, duty, worked, now, { reopened: 1 }));
    }
  }

  const parent = contribution
    ? childTransition(await deliveryRootOf(ctx, duty), duty, { ...duty, status: "queued", delivery_contribution: contribution }, ops, now) : null;
  await writeDutyOps(ctx, ops);
  if (parent) await publishDelivery(ctx, project.key, parent);
  await ctx.publish(project.key, duty.key, { t: "duty", id: duty.key, status: "queued" });

  // Out of the finished index, best-effort like everything else search does. It is not
  // finished any more, and a search for completed work that returns something sitting in
  // the queue is how an agent concludes a thing is done when it is not.
  await unindexDuties(ctx, [duty.key]);
  // Nor is it a report anyone has yet to read. Best-effort too.
  await clearUnread(ctx, duty);

  return { ok: true, status: "queued", duty_id: duty.key, priority, reopened_from: terminal, reopen_count: (duty.reopen_count || 0) + 1 };
}

/**
 * `POST /duty/resolve` — the human half of the loop.
 *
 * Appends the resolution to the thread and puts the duty back at the top of the queue
 * with the answer bound onto the row, so the next `poll` carries it without a lookup.
 */
export async function resolveDuty(ctx, body) {
  requireHuman(ctx.caller);
  const duty = await loadDuty(ctx, body.duty_id);
  const project = await projectOfDuty(ctx.caller, duty, ctx.store);
  const now = Date.now();
  if (duty.kind === "note") throw conflict("use Suggest duties to review a note");
  if (duty.approval_required && (body.approve !== true || duty.status !== "needs_decision")) throw conflict("explicitly approve this suggestion before queueing it");
  const text = str(body.resolution_text ?? body.message, "resolution_text", { required: true, max: 4000 });

  if (duty.status === "done" || duty.status === "failed") {
    throw conflict(`duty '${duty.key}' is already ${duty.status}`, { status: duty.status });
  }

  const deliveryRoot = await checkDeliveryRelease(ctx, body, duty, null, { resolution: true });
  const ops = [
    ...(deliveryRoot ? putDuty(deliveryRoot, {}) : []),
    putOp("threads", threadId(), {
      duty_id: duty.key,
      project_id: project.key,
      owner_uid: project.owner_uid,
      ...authorOf(ctx.caller),
      kind: "resolution",
      message: text,
      metadata: null,
      created_at: now,
    }),
    ...putDuty(duty, {
      ...PARKED,
      status: "queued",
      priority: duty.approval_required ? duty.priority : "immediate_blocker",
      prio_rank: duty.approval_required ? RANK[duty.priority] : RANK.immediate_blocker,
      last_resolution: text,
      approval_required: false,
      ...(duty.approval_required ? { approved_by: ctx.caller.uid, approved_at: now } : {}),
      // Asked whether a duty over its time limit should go on: the answer grants the same allowance again.
      ...(duty.budget_asked_ms ? { budget_extra_ms: (duty.budget_extra_ms || 0) + duty.budget_asked_ms, budget_asked_ms: 0 } : {}),
      resolved_at: now,
      // A person has said what should change: the duty gets its retries again, and does not sit out
      // the wait a retry put on it.
      retry_rounds: 0,
      ...(duty.retry_rounds && !duty.approval_required ? { eligible_at: null, delay_seconds: null } : {}),
      holder: null,
      lane: null,
      updated_at: now,
    }),
  ];

  const holder = duty.assigned_agent_id;
  let freed = false;
  if (holder && duty.status === "active") {
    const key = agentKey(project.key, holder);
    const agent = await ctx.store.get("agents", key);
    if (agent?.active_duty_id === duty.key) {
      ops.push(...putAgent(key, agent, { active_duty_id: null, last_seen_at: now }));
      freed = true;
    }
  }
  await writeDutyOps(ctx, ops);
  await ctx.publish(project.key, duty.key, { t: "duty", id: duty.key, status: "queued", ...(freed ? { ag: agentEvent(holder, null, now) } : {}) });
  return { ok: true, status: "queued", duty_id: duty.key };
}

/** The fields `next` changes from `row`: an edit, to be made onto the row as it is now. */
const editsOf = (row, next) => Object.fromEntries(Object.entries(next).filter(([field, value]) => JSON.stringify(value) !== JSON.stringify(row[field])));

/** `POST /duty/update` — the board's own edit path (title, brief, priority, status). */
export async function updateDuty(ctx, body) {
  requireHuman(ctx.caller);
  const duty = await loadDuty(ctx, body.duty_id);
  const project = await projectOfDuty(ctx.caller, duty, ctx.store);
  const now = Date.now();
  rejectDelayFields(body);
  const next = { ...stripMeta(duty), updated_at: now };

  if (Object.hasOwn(body, "agent_options")) next.agent_options = dutyAgentOptions(body.agent_options);
  if (Object.hasOwn(body, "report")) next.report = reportFlag(body.report, duty.kind);
  if (body.title != null) next.title = str(body.title, "title", { required: true, max: 200 });
  if (body.brief != null) next.brief = prose(body.brief, "brief", { required: true, max: MAX_BRIEF });
  if (body.priority != null) {
    next.priority = oneOf(body.priority, "priority", PRIORITIES);
    if (next.priority === "delayed" && duty.priority !== "delayed") throw badRequest("file new work to set a delay");
    if (next.priority !== "delayed") {
      next.delay_seconds = null;
      next.eligible_at = null;
    }
    if (next.priority !== "delayed") next.prio_rank = RANK[next.priority];
  }
  if (body.status != null && deliveryMember(duty) && body.status !== duty.status) {
    throw conflict("use the delivery lifecycle actions to change this duty's status");
  }
  if (body.status != null && !deliveryMember(duty)) {
    next.status = oneOf(body.status, "status", STATUSES);
    if ((duty.kind === "note" || next.status === "note") && next.status !== duty.status) throw conflict("notes cannot be moved into the work queue");
    if (duty.approval_required && next.status !== duty.status) throw conflict("use Approve or Reject for this suggestion");
    if (next.status !== "active") {
      next.assigned_agent_id = null;
      next.holder = null;
      next.lane = null;
    }
    if (next.status !== duty.status) {
      Object.assign(next, next.status === "active" ? { ...NOT_WAITING, blocked_by: null } : PARKED);
      if (next.status === "blocked") next.parked_at = now;
    }
    if (next.status === "done" || next.status === "failed") Object.assign(next, { affinity: null, pending_outcome: null, pending_report: null, deploy_report: null });
    // A person's move ends what a held complete decided: whether it was a report is the next finish's
    // to say. Its summary stays, for the next session to read.
    else if (next.status !== duty.status) next.pending_report = null;
    if (next.status !== duty.status) next.finished_at = next.status === "done" || next.status === "failed" ? now : null;
  }
  if (body.expire_after_days != null) next.expire_after_days = expireDays(body.expire_after_days);
  // The clock starts when it is done, and stops when it no longer is; a new setting on a duty that is
  // already done counts from now.
  if (next.status !== duty.status || next.expire_after_days !== (duty.expire_after_days || 0)) {
    next.expires_at = duty.delivery_retained ? null : expiresAt(next, next.status, now);
  }

  // A report that reaches done by hand is a finish to be read; one that stops being a done report is not.
  const reportId = reportIdFor(duty, next, now);
  if (reportId !== (duty.report_id ?? null)) next.report_id = reportId;

  const ops = [];
  if (duty.delivery_parent_id) {
    const root = await deliveryRootOf(ctx, duty);
    mutableDelivery(duty, root.delivery_group);
    ops.push(...putDuty(root, {}));
  }
  // Marked done by hand is still work done. Moved to failed by hand is a person calling it off,
  // which is what a cancellation is, and is not counted.
  if (next.status === "done" && duty.status !== "done") ops.push(finishOp(project, duty, "done", now));
  // Moving a duty off `active` by hand has to free whichever agent was holding it, or
  // that agent can never claim anything again.
  if (duty.assigned_agent_id && next.status !== "active") {
    const aKey = agentKey(project.key, duty.assigned_agent_id);
    const agent = await ctx.store.get("agents", aKey);
    if (agent && agent.active_duty_id === duty.key) {
      ops.push(...putAgent(aKey, agent, { active_duty_id: null, last_seen_at: now }));
    }
  }

  const wasTerminal = duty.status === "done" || duty.status === "failed";
  const isTerminal = next.status === "done" || next.status === "failed";
  const waiting = isTerminal && !wasTerminal ? await unblockWaiting(ctx, duty, now, ops) : [];

  // A note through its guard (note-write.js): what this edit changed, onto the note as it is now.
  if (duty.kind === "note") await changeNote(ctx, duty.key, () => editsOf(duty, next));
  else if (isTerminal && !wasTerminal) await writeFinishedDuty(ctx, project.key, now, [...putDuty(duty, next), ...ops]);
  else await writeDutyOps(ctx, [...putDuty(duty, next), ...ops]);
  // A report marked done by hand is unread for everyone else on the board: best-effort, after this
  // edit's write, and before its event, so a console that reads its unread reports on it finds this.
  const unreadFor = reportId && reportId !== duty.report_id ? await fileUnread(ctx, project, duty, { reportId, except: ctx.caller.uid, now }) : null;
  await ctx.publish(project.key, duty.key, { t: "duty", id: duty.key, status: next.status });

  for (const id of waiting) await ctx.publish(project.key, id, { t: "duty", id, status: "queued" });

  // The status dropdown can also move a duty out of `done`, without a note and without
  // meaning to — `/duty/reopen` is the path that says why, but this one exists and has to
  // leave the same world behind it. A duty that is no longer finished must not still be in
  // the index of finished work.
  if (wasTerminal && !isTerminal) await unindexDuties(ctx, [duty.key]);
  // Those it is now unread for who asked are told. One that left done, or stopped being a report, is
  // unread for nobody, and so is one already done whose flag is turned on. Best-effort too.
  if (unreadFor) await notifyReport(ctx, project, { ...next, key: duty.key }, unreadFor);
  else if (!reportId) await clearUnread(ctx, duty);
  // Finished by hand is finished: the notes it came from go as they would on duty_complete.
  if (isTerminal && next.status !== duty.status) await removeFinishedSourceNotes(ctx, project.key, duty, next.status);

  return { ok: true, duty_id: duty.key, status: next.status };
}

export const DUTY_DELETIONS = "duty_deletions";

/** `POST /duty/delete` — remove a duty and its thread. Repeated calls can resume cleanup. */
export async function deleteDuty(ctx, body) {
  requireHuman(ctx.caller);
  const key = str(body.duty_id, "duty_id", { required: true, max: 64 });
  const duty = await ctx.store.get("duties", key);
  let pending = duty ? null : await ctx.store.get(DUTY_DELETIONS, key);
  if (!duty && !pending) throw notFound(`duty '${key}' not found`);
  // Owner only. A member does the work on a board; removing work, and its whole decision log,
  // is the owner's call.
  await projectOfDuty(ctx.caller, duty || pending, ctx.store, { ownerOnly: true });
  if (duty) {
    try {
      pending = await beginRemoval(ctx, duty, "manual");
    } catch (err) {
      // A competing deletion already took the row. A competing edit or reopen still wins
      // over this stale request, leaving the live duty and its content alone.
      if (err.status !== 409 || await ctx.store.get("duties", key)) throw err;
      pending = await ctx.store.get(DUTY_DELETIONS, key);
    }
  }
  if (pending) await removeWholly(ctx, pending);
  return { ok: true, deleted: key };
}

/**
 * Accept the deletion before any thread or file work. Its revision and holder are changed
 * atomically with the durable cleanup record. If a reopen or another transition wins first,
 * or a required guard is unavailable, this leaves the duty and all its data in place.
 */
async function beginRemoval(ctx, duty, mode) {
  const projectKey = duty.project_id;
  const now = Date.now();
  if (duty.delivery_retained) throw conflict("close the delivery group before deleting its evidence");
  const pending = { ...stripMeta(duty), deletion_started_at: now, deletion_mode: mode };
  const ops = [putOp(DUTY_DELETIONS, duty.key, pending)];
  if (duty.kind !== "note") ops.push(...deleteDutyRow(duty));
  const waiting = await unblockWaiting(ctx, duty, now, ops);
  if (duty.status === "active" && duty.assigned_agent_id) {
    const aKey = agentKey(projectKey, duty.assigned_agent_id);
    const agent = await ctx.store.get("agents", aKey);
    if (agent && agent.active_duty_id === duty.key) {
      ops.push(...putAgent(aKey, agent, { active_duty_id: null, last_seen_at: now }));
    }
  }
  // Suggestions also leave their notes' records in the same transaction.
  const sourceNotes = (duty.kind || "work") === "work" ? sourceNoteIDs(duty).slice(0, 50) : [];
  if (duty.kind === "note") {
    await writeDutyOps(ctx, ops, () => writeNotes(ctx, [duty.key], (rows) => {
      const note = rows.get(duty.key);
      if (!note || rowRev(note) !== rowRev(duty)) throw conflict("this note changed before deletion — try again");
      return { remove: [duty.key], ops };
    }));
  } else if (sourceNotes.length) {
    const written = await writeDutyOps(ctx, ops, () => writeNotes(ctx, [duty.key, ...sourceNotes], (rows) => unlinkSuggestion(rows, duty.key, sourceNotes, ops)));
    if (!written) throw conflict("this duty was already removed — try again");
  } else {
    await writeDutyOps(ctx, ops);
  }
  for (const id of waiting) await ctx.publish(projectKey, id, { t: "duty", id, status: "queued" });
  return { ...pending, key: duty.key };
}

/**
 * Clean up a duty whose removal is already committed. Each pass is bounded and can be
 * repeated after an interruption. Only the request that retires the record publishes deletion.
 */
async function cleanRemovedDuty(ctx, duty) {
  if (!(await removeThread(ctx, duty.key))) return false;
  const attachments = await sweepAttachmentPage(ctx, { field: "duty_id", value: duty.key }, { retryBlobErrors: true });
  if (attachments.more) return false;
  await unindexDuties(ctx, [duty.key]);
  await ctx.store.delete("duty_usage", [duty.key]);
  await removeUnread(ctx, duty);
  if (!(await removeLinks(ctx, duty.key))) return false;
  if (await ctx.store.delete(DUTY_DELETIONS, [duty.key])) {
    await ctx.publish(duty.project_id, duty.key, { t: "duty", id: duty.key, status: "deleted" }, duty);
    if (duty.deletion_mode === "quiet") await noteQuietRun(ctx, duty);
    if (duty.deletion_mode === "manual") await removeFinishedSourceNotes(ctx, duty.project_id, duty, null);
  }
  return true;
}

/** Up to `THREAD_PAGES_PER_REMOVAL` pages of a duty's thread deleted, oldest first. Answers whether it is all gone. */
async function removeThread(ctx, dutyKey) {
  for (let page = 0; page < THREAD_PAGES_PER_REMOVAL; page++) {
    const { rows } = await ctx.store.query("threads", {
      where: [{ field: "duty_id", op: "=", value: dutyKey }],
      order: [{ field: "created_at", dir: "asc" }],
      limit: 200,
      keys_only: true,
    });
    if (!rows.length) return true;
    await ctx.store.delete("threads", rows.map((r) => r.key));
    if (rows.length < 200) return true;
  }
  return false;
}

/**
 * Continue until cleanup is complete or the request's calls are spent. The owner can resume
 * the accepted deletion by ID, and the clock can continue it even if the requester went away.
 */
async function removeWholly(ctx, duty) {
  while (!(await cleanRemovedDuty(ctx, duty))) {
    if (!canAfford(ctx, REMOVAL_CALLS)) {
      throw conflict(`duty '${duty.key}' has more data than this request can remove; delete the duty again to go on`, { partial: true });
    }
  }
}

/**
 * The `note_sources` rows linking a duty and the notes it came from, whichever side `key` is on, up to
 * `LINK_PAGES_PER_REMOVAL` pages a side. Removed after the duty row: while a note or a
 * duty exists, every link between them is there, so judging whether a note's work is done
 * (`removeFinishedSourceNotes`) cannot miss open work because a removal was cut short. A link left behind
 * names a row that is gone, which `noteSuggestions` skips; a note's are taken up again by the clock
 * (`judgeWaitingNotes`). Answers whether none is left.
 */
async function removeLinks(ctx, key) {
  let all = true;
  for (const field of ["duty_id", "note_id"]) {
    let page = 0;
    for (;;) {
      const { rows } = await ctx.store.query("note_sources", { where: [{ field, op: "=", value: key }], limit: 200, keys_only: true });
      if (!rows.length) break;
      await ctx.store.delete("note_sources", rows.map((r) => r.key));
      if (rows.length < 200) break;
      if (++page === LINK_PAGES_PER_REMOVAL) {
        all = false;
        break;
      }
    }
  }
  return all;
}

/** Finished duties removed per run of the function's clock; the rest go on the next, a minute later.
 *  Each removal is several calls, and a run of the function may make only so many. */
const EXPIRE_PER_TICK = 20;

/** Resume accepted deletions oldest first, one bounded cleanup pass each. */
export async function sweepDutyDeletions(ctx, now = Date.now()) {
  const take = affordable(ctx, REMOVAL_CALLS, EXPIRE_PER_TICK);
  if (!take) return 0;
  const { rows } = await ctx.store.query(DUTY_DELETIONS, {
    where: [{ field: "deletion_started_at", op: "<=", value: now }],
    order: [{ field: "deletion_started_at", dir: "asc" }],
    limit: take,
  });
  let removed = 0;
  for (const duty of rows) {
    if (!canAfford(ctx, REMOVAL_CALLS)) break;
    try {
      if (await cleanRemovedDuty(ctx, duty)) removed++;
    } catch (err) {
      console.log(`cleaning up deleted duty ${duty.key}:`, err && err.message);
    }
  }
  return removed;
}

/**
 * Remove the finished duties whose time on the board is up, as many as the run can afford, asked before
 * each. Once deletion commits, anything left goes through the cleanup queue. Answers how many went.
 */
export async function sweepExpiredDuties(ctx, now = Date.now(), limit = EXPIRE_PER_TICK) {
  const take = affordable(ctx, REMOVAL_CALLS, limit);
  if (!take) return 0;
  const { rows } = await ctx.store.query("duties", {
    where: [
      { field: "expires_at", op: ">", value: 0 },
      { field: "expires_at", op: "<=", value: now },
    ],
    order: [{ field: "expires_at", dir: "asc" }],
    limit: take,
  });
  let removed = 0;
  for (const duty of rows) {
    // A reopen after this query competes for the same revision as the deletion.
    if (duty.status !== "done") continue;
    if (!canAfford(ctx, REMOVAL_CALLS)) break;
    try {
      if (await cleanRemovedDuty(ctx, await beginRemoval(ctx, duty, "expiry"))) removed++;
    } catch (err) {
      if (err.status !== 409) console.log(`expiring ${duty.key}:`, err && err.message);
    }
  }
  return removed;
}

// --- finishes ---------------------------------------------------------------
//
// One small row per duty that ended, for the boards page's "finished per day". Counting the duty
// rows themselves cannot answer that: a board that removes done duties a day after they finish
// would only ever show today, and a deleted duty would take its history with it. These outlive
// both, for FINISHES_KEPT_MS.
//
// `hour` is the hour since the epoch the duty finished in. It is what the console groups on: a
// fortnight is 336 of them, inside one aggregate's 500 groups, and the browser folds hours into
// days in its own timezone — which the function does not know and a stored date would get wrong.

export const FINISHES_KEPT_MS = 90 * DAY_MS;
const FINISHES_SWEPT_PER_TICK = 100;

// A single board timestamp survives a duty being reopened or deleted. Competing
// finishes merge with board edits and cannot move the clock backwards.
async function writeFinishedDuty(ctx, projectKey, now, ops) {
  const board = await writeDutyOps(ctx, ops, () => writeBoard(ctx, projectKey, row => ({
    set: { last_duty_finished_at: Math.max(now, row.last_duty_finished_at || 0) }, ops,
  })));
  if (!board) throw conflict("the board was removed before this duty finished");
}

/**
 * The row that counts one finish. Keyed by the duty and how many times it has been reopened, so a
 * duty sent back and finished again counts each time it was finished, and a retried finish of the
 * same one writes the same row rather than a second.
 */
export function finishOp(project, duty, terminal, now) {
  return putOp("finishes", `${duty.key}-${duty.reopen_count || 0}`, {
    project_id: project.key,
    owner_uid: project.owner_uid,
    duty_id: duty.key,
    kind: duty.kind || null,
    agent_id: duty.assigned_agent_id || null,
    // Numbers rather than a status, so one aggregate sums both per hour instead of grouping by
    // status, which would double the groups and pass the 500 an aggregate returns.
    done: terminal === "done" ? 1 : 0,
    failed: terminal === "failed" ? 1 : 0,
    hour: Math.floor(now / HOUR_MS),
    claimed_at: duty.claimed_at || null,
    finished_at: now,
  });
}

/** Forget finishes older than the boards page ever shows. Answers how many went. */
export async function sweepOldFinishes(ctx, now = Date.now(), limit = FINISHES_SWEPT_PER_TICK) {
  // A query and a delete.
  if (!affordable(ctx, 2, 1)) return 0;
  const { rows } = await ctx.store.query("finishes", {
    where: [{ field: "finished_at", op: "<", value: now - FINISHES_KEPT_MS }],
    keys_only: true,
    limit,
  });
  if (!rows.length) return 0;
  await ctx.store.delete("finishes", rows.map((r) => r.key));
  return rows.length;
}

/** How long the role holding a duty has had it, for the team's record. */
const stintMs = (duty, now) => (duty.claimed_at ? Math.max(0, now - duty.claimed_at) : 0);

/**
 * One line of a role's record: a stint it worked, work of its that passed or was sent back, a duty
 * of its a person reopened. Append-only and all numbers, like `finishes`, so the console sums them
 * with one aggregate and two things happening at once never overwrite each other.
 */
export function roleEventOp(project, duty, role, now, counts) {
  return putOp("role_events", `re_${ulid(now)}`, {
    project_id: project.key,
    owner_uid: project.owner_uid,
    duty_id: duty.key,
    role: role.id,
    role_name: role.name,
    stints: 0,
    ms: 0,
    handoffs: 0,
    done: 0,
    failed: 0,
    passed: 0,
    first_pass: 0,
    sent_back: 0,
    reopened: 0,
    ...counts,
    hour: Math.floor(now / HOUR_MS),
    at: now,
  });
}

/** Forget role events as old as the finishes the boards page has stopped counting. */
export async function sweepOldRoleEvents(ctx, now = Date.now(), limit = FINISHES_SWEPT_PER_TICK) {
  // A query and a delete.
  if (!affordable(ctx, 2, 1)) return 0;
  const { rows } = await ctx.store.query("role_events", {
    where: [{ field: "at", op: "<", value: now - FINISHES_KEPT_MS }],
    keys_only: true,
    limit,
  });
  if (!rows.length) return 0;
  await ctx.store.delete("role_events", rows.map((r) => r.key));
  return rows.length;
}

// --- helpers --------------------------------------------------------------

/** Writes such as checkpoints take the duty revision even when they only add a related row. */
async function writeDutyEntry(ctx, duty, ops) {
  if (duty.kind === "note") {
    await changeNote(ctx, duty.key, () => ({}), ops);
  } else {
    await writeDutyOps(ctx, [...putDuty(duty, {}), ...ops]);
  }
}

export async function loadDuty(ctx, id) {
  const key = str(id, "duty_id", { required: true, max: 64 });
  const duty = await ctx.store.get("duties", key);
  if (!duty) throw notFound(`duty '${key}' not found`);
  // This does NOT check ownership. Every caller must follow it with `projectOfDuty`,
  // which does — and which is free, so there is no reason not to. The previous version of
  // this comment asserted that every caller already did; one of them did not, and reading
  // any board's decision log was a matter of naming a duty id.
  return duty;
}

async function unblockParent(ctx, duty, now, ops) {
  if (!duty.parent_id) return null;
  const parent = await ctx.store.get("duties", duty.parent_id);
  if (!parent || parent.project_id !== duty.project_id || hasRecordedWait(parent) ||
      parent.status !== "blocked" || parent.blocked_by !== duty.key) return null;
  ops.push(...releaseBlocker(parent, now));
  return parent.key;
}

function agentIdFrom(ctx, body, { required }) {
  const id = str(body.agent_id ?? ctx.defaultAgentId, "agent_id", { max: 64, fallback: "" });
  if (!id && required) throw badRequest("'agent_id' is required");
  return checkAgentId(ctx.caller, id);
}

// `owner_uid` is here for the console's sake, not this code's: the browser reads agent
// rows directly, and its row rule matches on exactly that field.
const newAgent = (project, agentId, now) => ({
  project_id: project.key,
  owner_uid: project.owner_uid,
  agent_id: agentId,
  active_duty_id: null,
  created_at: now,
  last_seen_at: now,
});

function suggestedOptions(v) {
  if (v == null) return [];
  if (!Array.isArray(v)) throw badRequest("'suggested_options' must be an array of strings");
  return v.slice(0, 8).map((o, i) => str(o, `suggested_options[${i}]`, { required: true, max: 200 }));
}

/**
 * The distilled form an agent receives. This is the token budget: title, a clipped
 * brief, how urgent, and — the part that makes the loop non-blocking — the question and
 * the answer, so a resumed duty carries its own context.
 */
function briefOf(duty, { full = false } = {}) {
  const out = {
    id: duty.key,
    title: duty.title,
    brief: full ? duty.brief : clip(duty.brief, BRIEF_IN_POLL),
    priority: duty.priority,
    delay_seconds: duty.delay_seconds ?? null,
    eligible_at: duty.eligible_at ?? null,
    origin: duty.origin,
    kind: duty.kind || "work",
    agent_options: duty.agent_options ?? null,
    unblocked_context: null,
    ...deliveryView(duty),
  };
  if (duty.origin_board_id) { out.origin_board_id = duty.origin_board_id; out.origin_duty_id = duty.origin_duty_id || null; }
  if (duty.source_note_id) out.source_note_id = duty.source_note_id;
  if (sourceNoteIDs(duty).length) out.source_note_ids = sourceNoteIDs(duty);
  if (duty.review_scope) out.review_scope = duty.review_scope;
  if (duty.note_position) out.note_position = duty.note_position;
  if (duty.kind === "note") out.review_duty_id = duty.review_duty_id || null;
  // A note an agent left: from which duty, and by whom, so a person can see why it was written.
  if (duty.from_duty_id) out.from = { duty_id: duty.from_duty_id, role: duty.from_role || null, name: duty.created_by_name || null };
  if (duty.approval_required) out.approval_required = true;
  if (duty.report === true) out.report = true;
  if (duty.reserved_for) out.reserved_for = duty.reserved_for;
  // Who on the board's team has it, and what the last role said when handing it on.
  if (duty.role) out.role = duty.role;
  if (duty.risk && duty.risk !== "normal") out.risk = duty.risk;
  // The note is the next role's brief, so the duty in hand carries it whole; the queue only says a
  // handoff happened, like the clipped brief beside it.
  if (duty.handoff) out.handoff = full ? duty.handoff : { from: duty.handoff.from, to: duty.handoff.to, sent_back: !!duty.handoff.sent_back };
  if (duty.last_resolution) {
    out.unblocked_context = {
      last_question: duty.last_question || null,
      human_resolution: duty.last_resolution,
    };
  }
  // A duty that was finished and came back. This is the difference between an agent
  // redoing the work from the brief and an agent reading what the last attempt claimed,
  // then the one line saying why that was wrong — which is the whole reason the note is
  // required and lives on the row rather than only on the thread.
  if (duty.reopen_note) {
    out.reopened = {
      note: duty.reopen_note,
      previously: duty.reopened_from || "done",
      previous_outcome: duty.previous_outcome || null,
      times: duty.reopen_count || 1,
    };
  }
  // Waiting for its deploy, or woken with how it went: what its session said it did, and the report the
  // session it wakes checks the deployed work against. Clipped in the queue, like the brief.
  if (duty.waiting_on) {
    out.waiting_on = duty.waiting_on;
    out.waiting_for = duty.waiting_for || null;
    out.wake_at = duty.wake_at || null;
  }
  // Its latest deploy wait, also once that has ended: the machine that named it asks how.
  if (duty.deploy_wait) out.deploy_wait = deployWaitOf(duty);
  // How far its machine has fenced it: a session's complete carries at least this (`fenceDuty`).
  if (duty.landing_fence) out.landing_fence = duty.landing_fence;
  // The open pull request its work builds on: its worktrees and its own pull request start there (`stackDuty`).
  if (duty.stack) out.stack = duty.stack;
  // The branch its schedule's runs keep one pull request on (docs/design/one-pull-request.md).
  if (duty.pr_branch) out.pr_branch = duty.pr_branch;
  if (duty.pending_outcome) out.pending_outcome = full ? duty.pending_outcome : clip(duty.pending_outcome, BRIEF_IN_POLL);
  if (duty.deploy_report) out.deploy_report = full ? duty.deploy_report : clip(duty.deploy_report, BRIEF_IN_POLL);
  // A scheduled duty with a check: the machine that claims it runs the check before any session.
  if (duty.check) {
    out.check = duty.check;
    out.schedule_id = duty.schedule_id || null;
  }
  if (full) {
    out.status = duty.status;
    out.parent_id = duty.parent_id || null;
    out.assigned_agent_id = duty.assigned_agent_id || null;
  }
  return out;
}
