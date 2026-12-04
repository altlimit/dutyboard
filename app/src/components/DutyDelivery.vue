<script setup>
// A duty's place in a delivery group, on its page (docs/design/parent-child-delivery.md): a child's
// parent and what it has contributed, or a parent's progress, where its group stands and a page of
// its children. Read-only; the duty page owns the reads and the one write a person makes here.
import { computed } from "vue";
import DutyLink from "./DutyLink.vue";
import { dutyStatusLabel } from "../lib/duties.js";
import { roleNameFromId } from "../lib/team.js";
import { plain } from "../lib/markdown.js";
import {
  CHILD_COPY, activeGroup, boundMachine, contributionLabel, contributionState, deliveryProgress, deliveryRole, groupPhase, resultLines,
} from "../lib/delivery.js";

const props = defineProps({
  projectId: { type: String, required: true },
  duty: { type: Object, required: true },
  // A child's parent: `{ checked, row, error }`, where a checked null row is a parent that is gone.
  parent: { type: Object, default: null },
  // A parent's children: `{ rows, cursor, loading, error, loaded }`, as `/duty/children` pages them.
  children: { type: Object, default: null },
  // The board's runners, or null until they are read.
  runners: { type: Array, default: null },
});
const emit = defineEmits(["more", "retry"]);

const role = computed(() => deliveryRole(props.duty));
/** The row whose group this is: the duty itself, or a child's parent. */
const groupRow = computed(() => (role.value === "parent" ? props.duty : props.parent?.row || null));
const phase = computed(() => (groupRow.value ? groupPhase(groupRow.value) : null));
const progress = computed(() => deliveryProgress(groupRow.value?.delivery_group?.counts));
const phaseTone = computed(() => {
  const key = phase.value?.key;
  return key === "cancelled" ? "badge--failed" : key === "delivered" ? "badge--done" : key === "history" ? "" : "badge--active";
});
/** Only a group that can still run needs its machine. */
const machine = computed(() => {
  const group = groupRow.value && activeGroup(groupRow.value);
  if (!group || (group.phase !== "open" && group.phase !== "sealed")) return null;
  if (role.value === "child" && (props.duty.status === "done" || props.duty.status === "failed")) return null;
  return boundMachine(props.duty.delivery_machine_id || group.machine_id, props.runners);
});
const result = computed(() => (role.value === "parent" ? resultLines(props.duty.delivery_result) : []));

const state = computed(() => contributionState(props.duty));
const parentDelivered = computed(() => groupRow.value?.delivery_group?.phase === "delivered");
/** What this child's state means for delivery, in one sentence. */
const childNote = computed(() => {
  const d = props.duty;
  if (state.value === "excluded") return "The board's owner excluded it, so the parent delivers without it. Its link, reason and history are kept.";
  if (d.status === "done" && parentDelivered.value) return "Its work was delivered with the parent's combined work.";
  if (d.status === "done") return "Done here means its work is integrated into the parent's private work. Nothing is deployed until the parent delivers the combined work.";
  if (d.status === "failed") return "It ended without contributing. The parent cannot deliver until its work is redone, or the board's owner excludes it.";
  return "When it finishes, its verified changes join the parent's private work. It never deploys or opens a pull request itself.";
});

const childRows = computed(() => props.children?.rows || []);
const more = computed(() => !!props.children?.cursor && childRows.value.length < progress.value.total);
/** Children the group still counts but the board no longer has: expired or deleted after the group closed. */
const missing = computed(() => {
  const c = props.children;
  if (!c || !c.loaded || c.cursor || c.error) return 0;
  return Math.max(progress.value.total - childRows.value.length, 0);
});
const contributionTone = (s) => (s === "integrated" || s === "no_changes" ? "badge--done" : s === "excluded" ? "badge--failed" : "");
const statusTone = (c) => (c.status === "failed" ? "badge--failed" : c.status === "done" ? "badge--done" : c.status === "active" ? "badge--active" : "");
</script>

<template>
  <section class="panel delivery" aria-labelledby="delivery-h">
    <div class="panel__head">
      <h2 id="delivery-h">{{ role === "child" ? "Delivery parent" : "Delivery group" }}</h2>
      <span v-if="phase" class="badge" :class="phaseTone">{{ phase.label }}</span>
    </div>

    <template v-if="role === 'child'">
      <p class="delivery__lead"><strong>{{ CHILD_COPY }}</strong></p>
      <p v-if="!parent || !parent.checked" class="muted small" role="status">Reading its parent…</p>
      <p v-else-if="parent.error" class="notice notice--error" role="alert">
        Its parent could not be read: {{ parent.error }}
        <button type="button" class="link" @click="emit('retry')">Try again</button>
      </p>
      <p v-else-if="parent.row" class="delivery__text">
        Part of <DutyLink class="delivery__parent" :project-id="projectId" :duty-id="duty.delivery_parent_id">{{ parent.row.title }}</DutyLink>,
        whose group has {{ progress.text }}.
      </p>
      <p v-else class="delivery__text">
        Its parent is unavailable: deleted, or expired from the board
        (<span class="mono">{{ duty.delivery_parent_id }}</span>). This is still a delivery child, and nothing it did was deployed by itself.
      </p>
      <p class="delivery__line">
        <span class="muted">Contribution</span>
        <span class="badge" :class="contributionTone(state)">{{ contributionLabel(state) }}</span>
      </p>
      <p class="small" style="margin: 0">{{ childNote }}</p>
      <p v-if="state === 'excluded' && duty.delivery_contribution.reason" class="delivery__failure">Why: {{ duty.delivery_contribution.reason }}</p>
      <p v-if="phase && parent && parent.row" class="hint">{{ phase.text }}</p>
    </template>

    <template v-else>
      <p class="delivery__progress">
        <strong>{{ progress.text }}</strong>
        <span v-for="n in progress.notes" :key="n" class="muted"> · {{ n }}</span>
      </p>
      <progress v-if="progress.of" class="delivery__bar" :value="progress.integrated" :max="progress.of" :aria-label="progress.text"></progress>
      <p v-if="phase" class="small" style="margin: 0">{{ phase.text }}</p>
      <div v-if="result.length" class="delivery__result">
        <h3 class="delivery__h">Delivery result</h3>
        <ul>
          <li v-for="r in result" :key="r.name"><strong>{{ r.name }}</strong>: {{ r.text }} <span v-if="r.head" class="mono muted">{{ r.head }}</span></li>
        </ul>
      </div>
    </template>

    <p v-if="machine && machine.text" class="small delivery__machine" :role="machine.state === 'offline' || machine.state === 'unlinked' ? 'status' : undefined">
      <span class="livedot" :class="machine.state === 'online' ? 'livedot--live' : machine.state === 'unknown' ? '' : 'livedot--warn'">{{ machine.text }}</span>
    </p>

    <template v-if="role === 'parent'">
      <h3 id="delivery-children-h" class="delivery__h">Children</h3>
      <p v-if="children && children.error" class="notice notice--error" role="alert">
        Its children could not be read: {{ children.error }}
        <button type="button" class="link" :disabled="children.loading" @click="emit('retry')">Try again</button>
      </p>
      <p v-if="children && children.loading && !childRows.length" class="muted small" role="status">Loading children…</p>
      <p v-else-if="children && children.loaded && !childRows.length && !progress.total" class="empty">No children filed yet.</p>
      <ul v-if="childRows.length" class="delivery__children" aria-labelledby="delivery-children-h">
        <li v-for="c in childRows" :key="c.id">
          <DutyLink class="delivery__child" :project-id="projectId" :duty-id="c.id">{{ c.title }}</DutyLink>
          <span class="delivery__meta">
            <span class="badge" :class="statusTone(c)">{{ dutyStatusLabel(c) }}</span>
            <span v-if="c.role" class="badge badge--role">{{ roleNameFromId(c.role) }}</span>
            <span class="badge" :class="contributionTone(c.delivery_contribution?.state)">{{ contributionLabel(c.delivery_contribution?.state) }}</span>
          </span>
          <span v-if="c.exclusion_reason" class="delivery__failure">Excluded: {{ c.exclusion_reason }}</span>
          <span v-else-if="c.status === 'failed' && c.outcome_summary" class="delivery__failure">Failed: {{ plain(c.outcome_summary) }}</span>
        </li>
      </ul>
      <p v-if="missing" class="small muted">
        {{ missing }} {{ missing === 1 ? "child is" : "children are" }} no longer on the board: expired or deleted after the group closed. The counts above still include {{ missing === 1 ? "it" : "them" }}.
      </p>
      <button v-if="more" type="button" class="delivery__more" :disabled="children.loading" @click="emit('more')">
        {{ children.loading ? "Loading…" : `Show more children (${childRows.length} of ${progress.total})` }}
      </button>
    </template>
  </section>
</template>

<style scoped>
.delivery { border-left: 3px solid var(--accent); display: grid; gap: 0.5rem; }
.delivery > p { margin: 0; }
.delivery__lead { margin: 0; }
.delivery__text { overflow-wrap: anywhere; }
.delivery__line { display: flex; flex-wrap: wrap; gap: 0.4rem; align-items: baseline; overflow-wrap: anywhere; }
.delivery__progress { margin: 0; }
.delivery__bar { width: 100%; height: 0.5rem; accent-color: var(--ok); }
.delivery__h { font-size: 0.95rem; margin: 0.4rem 0 0; }
.delivery__result ul { margin: 0.2rem 0 0; padding-left: 1.2rem; overflow-wrap: anywhere; }
.delivery__machine { margin: 0; }
.delivery__machine .livedot { white-space: normal; }
.delivery__children { list-style: none; margin: 0; padding: 0; display: grid; gap: 0.4rem; }
.delivery__children li {
  display: grid; gap: 0.25rem; padding: 0.45rem 0.6rem;
  border: 1px solid var(--border); border-radius: 8px; background: var(--surface);
}
.delivery__child { font-weight: 600; overflow-wrap: anywhere; }
.delivery__meta { display: flex; flex-wrap: wrap; gap: 0.35rem; }
.delivery__failure { font-size: 0.85rem; color: var(--text-dim); border-left: 2px solid var(--danger); padding-left: 0.5rem; overflow-wrap: anywhere; }
.delivery__more { justify-self: start; }
</style>
