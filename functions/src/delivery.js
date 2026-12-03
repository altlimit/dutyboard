// Validation and views for protocol 1. Duty and holder transitions live in duties.js.
import { badRequest, conflict, forbidden, intIn, oneOf, str } from "./http.js";
import { MAX_REPOS, REPO_NAME } from "./profile.js";

export const DELIVERY_GUIDANCE = "Delivery children never deploy. Their verified changes accumulate in their parent's private work; only the parent delivers the combined result.";
export const DELIVERY_CHILD_LIMIT = 50;
export const DELIVERY_RECEIPT_BYTES = 16 * 1024;

export const deliveryGroup = (duty) => duty.delivery_reopened ? null : duty.delivery_group;
export const deliveryMember = (duty) => !!(duty.delivery_parent_id || deliveryGroup(duty));
export const terminalDeliveryChild = (duty) => duty.status === "done" || duty.status === "failed";
export const acceptedContribution = (duty) => ["integrated", "no_changes"].includes(duty.delivery_contribution?.state);
export const excludedChild = (duty) => duty.delivery_contribution?.state === "excluded";
export const emptyDeliveryCounts = () => ({ total: 0, terminal: 0, integrated: 0, no_changes: 0, excluded: 0, failed: 0 });

export function changeDeliveryCounts(counts, before, after) {
  const next = { ...counts };
  for (const [duty, delta] of [[before, -1], [after, 1]]) {
    if (!duty) continue;
    next.total += delta;
    if (terminalDeliveryChild(duty)) next.terminal += delta;
    if (excludedChild(duty)) next.excluded += delta;
    else if (duty.status === "failed") next.failed += delta;
    if (acceptedContribution(duty)) next[duty.delivery_contribution.state] += delta;
  }
  return next;
}

export function deliverySummary(duty) {
  const group = duty.delivery_group;
  if (!group) return null;
  const { protocol, phase, machine_id, generation, counts } = group;
  return { protocol, phase, machine_id, generation, counts, pending: !!group.pending, historical: !!duty.delivery_reopened };
}

export function deliveryView(duty, detail = false) {
  const summary = deliverySummary(duty);
  if (summary) return {
    delivery_parent_id: null,
    delivery_group: summary,
    ...(detail ? { delivery_result: duty.delivery_result || null } : {}),
  };
  if (!duty.delivery_parent_id) return {};
  const contribution = duty.delivery_contribution || { state: "pending" };
  return {
    delivery_parent_id: duty.delivery_parent_id,
    delivery_protocol: duty.delivery_protocol,
    delivery_machine_id: duty.delivery_machine_id,
    delivery_contribution: detail ? contribution : { state: contribution.state },
  };
}

export function requestDeliveryProtocol(body) {
  if (body.delivery_protocol == null) return null;
  return oneOf(body.delivery_protocol, "delivery_protocol", [1]);
}

export async function machineDeliveryReady(ctx, protocol) {
  if (protocol !== 1 || !ctx.caller.machineId || ctx.caller.crossBoard) return false;
  const report = await ctx.store.get("machine_readiness", ctx.caller.machineId);
  return (report?.items || []).some((item) => item.key === "parent_child_delivery_v1" && item.state === "ok");
}

export function deliveryMachineMatches(ctx, duty, ready) {
  return !deliveryMember(duty) || (ready && ctx.caller.machineId ===
    (duty.delivery_machine_id || deliveryGroup(duty)?.machine_id));
}

export async function requireDeliveryMachine(ctx, body, duty) {
  if (!ctx.caller.machineId || ctx.caller.crossBoard) throw forbidden("delivery groups require a board-linked machine");
  if (!await machineDeliveryReady(ctx, requestDeliveryProtocol(body))) {
    throw conflict("delivery groups require machine readiness and delivery_protocol: 1 on this request");
  }
  if (!deliveryMachineMatches(ctx, duty, true)) throw forbidden("delivery group is bound to another machine");
}

export function deliveryGeneration(value) {
  if (!Number.isSafeInteger(value) || value < 0 || value >= Number.MAX_SAFE_INTEGER) {
    throw badRequest("'generation' must be a non-negative safe integer");
  }
  return value;
}

export function deliveryOperationId(value) {
  const id = str(value, "operation_id", { required: true, max: 64 });
  if (!/^[a-zA-Z0-9_-]+$/.test(id) || id !== value) throw badRequest("invalid 'operation_id'");
  return id;
}

export function deliveryProof(body, field) {
  if (body[field] !== true) throw badRequest(`'${field}' must be true`);
  return true;
}

function deliveryHead(value, field, allowNull = false) {
  const head = str(value, field, { required: !allowNull || value !== null, max: 64, fallback: null });
  if (head !== null && (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(head) || /^0+$/.test(head) || value !== head)) {
    throw badRequest(`'${field}' must be a full Git object ID`);
  }
  return head;
}

export function deliveryRepositories(value, kind) {
  if (!Array.isArray(value) || value.length > 1 + MAX_REPOS) {
    throw badRequest(`'repos' must be an array of at most ${1 + MAX_REPOS} repositories`);
  }
  // Only bounded, canonical ASCII fields survive this boundary. Bound the submitted envelope too.
  if (new TextEncoder().encode(JSON.stringify(value)).length > DELIVERY_RECEIPT_BYTES) throw badRequest("'repos' exceeds the 16 KiB receipt limit");
  const names = new Set();
  return value.map((repo) => {
    if (!repo || typeof repo !== "object" || Array.isArray(repo)) throw badRequest("invalid repository receipt");
    const name = str(repo.name, "repos.name", { required: true, max: 32 });
    if ((name !== "_main" && !REPO_NAME.test(name)) || repo.name !== name || names.has(name)) throw badRequest("invalid or duplicate repository name");
    names.add(name);
    const head = deliveryHead(repo.head, "repos.head", kind === "prepare");
    if (kind === "ack") return { name, head, base: deliveryHead(repo.base, "repos.base") };
    if (kind !== "result") return { name, head };
    const mode = oneOf(repo.mode, "repos.mode", ["push", "squash", "pr", "branch", "no_changes"]);
    if (mode !== "pr") return { name, head, mode };
    const number = intIn(repo.number, "repos.number", 1, 2147483647, 0);
    if (number !== repo.number || !number) throw badRequest("'repos.number' must be a positive PR number");
    return { name, head, mode, number };
  }).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
}
