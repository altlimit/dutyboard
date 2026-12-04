// Parent–child delivery, as the console says it (docs/design/parent-child-delivery.md).
//
// Everything here reads a duty row the page already has. A board card can say where a group stands
// without a read of its own, because the parent's row carries the group's exact counts and each
// child's row carries its own contribution state.
//
// The function is authoritative for every rule below. These only decide what to offer and what to
// say: a button the server would refuse is replaced by the reason it would give, in words a person can
// act on, and a refusal that arrives anyway is still shown as the server's message.
import { isWaitingForChildren } from "./duties.js";

/** The words every child carries: its own Done never ships anything. */
export const CHILD_COPY = "Delivered with parent; never deploys separately.";

/** What a legacy `parent_id` is, so it is never mistaken for a delivery child. */
export const BLOCKER_COPY = "Not a delivery child: it ships on its own. If that duty is blocked behind this one, finishing this puts it back in the queue.";

/** The children shown at once, and the most the function returns on one page. */
export const CHILD_PAGE = 20;
export const CHILD_LIMIT = 50;

/** The group a parent runs now. A delivered parent that was reopened keeps its group as history only. */
export const activeGroup = (duty) => (duty && !duty.delivery_reopened ? duty.delivery_group || null : null);

/** "parent", "child", or null for a duty outside any delivery group. A reopened parent is still a
 *  parent here, with a historical group. */
export function deliveryRole(duty) {
  if (!duty) return null;
  if (duty.delivery_parent_id) return "child";
  return duty.delivery_group ? "parent" : null;
}

const CONTRIBUTIONS = {
  pending: "Not integrated yet",
  integrated: "Integrated",
  no_changes: "Integrated, no changes",
  excluded: "Excluded",
};

/** A child's contribution state in words. A child with no state yet has contributed nothing. */
export const contributionLabel = (state) => CONTRIBUTIONS[state || "pending"] || state;

export const contributionState = (duty) => (duty && duty.delivery_contribution && duty.delivery_contribution.state) || "pending";

/**
 * A group's progress, from its exact counts. Integrated means an accepted contribution, with or without
 * changes. An excluded child needs none, so it leaves the total rather than counting as integrated.
 */
export function deliveryProgress(counts) {
  const c = { total: 0, terminal: 0, integrated: 0, no_changes: 0, excluded: 0, failed: 0, ...(counts || {}) };
  const integrated = c.integrated + c.no_changes;
  const of = Math.max(c.total - c.excluded, 0);
  const running = Math.max(c.total - c.terminal, 0);
  const notes = [];
  if (c.no_changes) notes.push(`${c.no_changes} with no changes`);
  if (c.excluded) notes.push(`${c.excluded} excluded`);
  if (c.failed) notes.push(`${c.failed} failed`);
  if (running) notes.push(`${running} not finished`);
  return {
    integrated,
    of,
    total: c.total,
    failed: c.failed,
    text: c.total ? `${integrated} of ${of} integrated` : "No children yet",
    notes,
  };
}

/**
 * Where a parent's group stands, as a short label and a sentence. Separate from the parent's own
 * status: a parent can be Blocked while waiting for children, In progress while it delivers, or Done
 * after it delivered.
 */
export function groupPhase(row) {
  const group = row && row.delivery_group;
  if (!group) return null;
  if (row.delivery_reopened) {
    return {
      key: "history",
      label: "Earlier delivery",
      text: "Reopened as corrective work. Its delivered group is kept as history, and its children do not run again.",
    };
  }
  if (group.phase === "sealed") {
    return {
      key: "sealed",
      label: "Delivering combined work",
      text: "The children's combined work is sealed and the parent is delivering it. The group is frozen.",
    };
  }
  if (group.phase === "delivered") {
    return {
      key: "delivered",
      label: "Combined work delivered",
      text: "The parent delivered its children's combined work once. No child deployed anything itself.",
    };
  }
  if (group.phase === "cancelled") {
    return {
      key: "cancelled",
      label: "Closed without delivery",
      text: "The parent ended before it delivered. Nothing its children integrated was deployed.",
    };
  }
  if (isWaitingForChildren(row)) {
    return {
      key: "waiting",
      label: "Waiting for children",
      text: "The parent is parked until every child finishes. Then it reviews their combined work.",
    };
  }
  const c = group.counts || {};
  if (c.total && c.total === c.terminal) {
    return {
      key: "review",
      label: "Reviewing combined work",
      text: "Every child has finished. The parent reviews their combined work before it delivers it once.",
    };
  }
  return {
    key: "open",
    label: "Group open",
    text: "Its children are queued. They start once the parent waits for them.",
  };
}

const MODES = {
  push: "pushed to the delivery branch",
  squash: "squashed onto the delivery branch",
  branch: "kept on a branch for manual delivery",
  no_changes: "no changes to deliver",
};

/** One line per repository of a parent's delivery result. PR and branch results are not deployed. */
export function resultLines(result) {
  return ((result && result.repos) || []).map((repo) => ({
    name: repo.name === "_main" ? "Main repository" : repo.name,
    head: repo.head ? repo.head.slice(0, 12) : "",
    text: repo.mode === "pr" ? `opened PR #${repo.number}, awaiting merge` : MODES[repo.mode] || repo.mode,
  }));
}

/**
 * The machine a group is bound to, as a person needs to know it: which one, and whether it is there.
 * `runners` is the board's runners as `/board/runners` gives them, or null before they are read.
 */
export function boundMachine(machineId, runners) {
  if (!machineId) return null;
  if (!runners) return { id: machineId, name: "", state: "unknown", text: "" };
  const runner = runners.find((r) => r.machine_id === machineId);
  if (!runner) {
    return {
      id: machineId,
      name: "",
      state: "unlinked",
      text: "Its bound machine is no longer linked to this board. Only that machine can run this group's work; link it again to continue.",
    };
  }
  const name = runner.machine_name || machineId;
  if (runner.online === false) {
    return {
      id: machineId,
      name,
      state: "offline",
      text: `Bound to ${name}, which is offline. Only ${name} can run this group's work; it never moves to another machine.`,
    };
  }
  return { id: machineId, name, state: runner.online ? "online" : "unknown", text: `Bound to ${name}. Only this machine runs this group's work.` };
}

const finishedStatus = (duty) => duty.status === "done" || duty.status === "failed";

/** Why a child's group cannot change now, or null when it can. `parent` is the parent's row, or null
 *  when it is unavailable. */
function childFrozen(duty, parent) {
  if (!parent) return "Its delivery parent is unavailable, so this group cannot change. File new work instead.";
  const group = activeGroup(parent);
  if (!group || group.phase === "cancelled") return "Its parent's group closed without delivery. File a fresh duty for more work.";
  if (group.phase === "sealed") return "Its parent is delivering the combined work, so the group is frozen. File a follow-up duty instead.";
  if (group.phase === "delivered") return "Its parent already delivered the combined work, so the group is frozen. File a follow-up duty instead.";
  if (group.pending && group.pending.duty_id === duty.key) return "Its contribution is being integrated on the bound machine. Wait for that to settle.";
  return null;
}

/**
 * What a person may do to a duty in a delivery group, as a reason per action, null where nothing in
 * the group stands in the way. `owner` is whether the reader owns the board. `parent` is a child's
 * parent row, or null when it could not be found; it is ignored for any other duty.
 */
export function deliveryGuards(duty, { owner = false, parent = null } = {}) {
  const child = !!duty.delivery_parent_id;
  const group = activeGroup(duty);
  const out = { member: child || !!group, reopen: null, remove: null, status: null, edit: null, cancel: null, exclude: null, canExclude: false };
  if (duty.delivery_retained) {
    out.remove = child
      ? "Kept as evidence of its parent's delivery. It can be deleted once the parent is finished or cancelled."
      : "Kept as evidence of its delivery group. Finish or cancel this parent before deleting it.";
  }
  if (!out.member) return out;
  out.status = "Its status follows the delivery: only its bound machine moves it, and the owner can cancel it.";
  const frozen = child ? childFrozen(duty, parent) : null;
  const excluded = contributionState(duty) === "excluded";
  if (finishedStatus(duty)) {
    if (!owner) out.reopen = "Only the board's owner can send back work in a delivery group.";
    else if (group && group.phase !== "delivered") out.reopen = "A delivery parent that never delivered cannot be sent back. File corrective work as a new duty.";
    else if (excluded) out.reopen = "An excluded child cannot be sent back. File new work instead.";
    else out.reopen = frozen;
  } else if (!owner) {
    out.cancel = "Only the board's owner can cancel work in a delivery group.";
  } else if (group && (group.pending || group.phase === "sealed")) {
    out.cancel = "Its bound machine must first settle the contribution or delivery under way.";
  } else {
    out.cancel = frozen;
  }
  if (child) out.edit = frozen;
  if (child && finishedStatus(duty) && !excluded) {
    const contribution = duty.delivery_contribution || {};
    if (contribution.state && contribution.state !== "pending") out.exclude = null;
    else if (contribution.previous) out.exclude = "It contributed before, so it cannot be excluded. Integrated work needs a corrective child or parent commit.";
    else if (!owner) out.exclude = "Only the board's owner can exclude a child from the delivery.";
    else out.exclude = frozen;
    out.canExclude = (!contribution.state || contribution.state === "pending") && !out.exclude;
  }
  return out;
}

/** A card's column is narrow: the contribution in a word, with the full sentence in its title. */
const CARD_STATES = { pending: "pending", integrated: "integrated", no_changes: "no changes", excluded: "excluded" };

/**
 * The badges a board card shows for a duty in a group, from its own row alone. A parent says where its
 * group stands and its progress; a child says it is one, and what it has contributed.
 */
export function deliveryBadges(duty) {
  const role = deliveryRole(duty);
  if (role === "child") {
    const state = contributionState(duty);
    return [{
      text: `Child · ${CARD_STATES[state] || state}`,
      tone: state === "integrated" || state === "no_changes" ? "done" : "",
      title: CHILD_COPY,
    }];
  }
  if (role !== "parent") return [];
  const phase = groupPhase(duty);
  const progress = deliveryProgress(duty.delivery_group.counts);
  const badges = [];
  if (phase.key !== "open" && phase.key !== "history") {
    badges.push({ text: phase.label, tone: phase.key === "cancelled" ? "failed" : phase.key === "delivered" ? "done" : "active", title: phase.text });
  }
  badges.push({
    text: `Parent · ${progress.text}`,
    tone: "",
    title: ["Delivers its children's combined work once", ...progress.notes].join("; "),
  });
  return badges;
}
