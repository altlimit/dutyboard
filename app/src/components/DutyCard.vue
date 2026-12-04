<script setup>
import { computed, inject } from "vue";
import { useClock } from "../lib/useClock.js";
import QuotaRetry from "./QuotaRetry.vue";
import { dutyRoleId, roleNameFromId } from "../lib/team.js";
import { ago, delayLabel, dutyStatusLabel, exactTime, isDeploying, originLabel, priorityLabel } from "../lib/duties.js";
import { activityLine } from "../lib/runners.js";
import { plain } from "../lib/markdown.js";
import { user } from "../lib/session.js";
import { useOpenDuty } from "../lib/useDutyPanel.js";
import { deliveryBadges } from "../lib/delivery.js";

defineEmits(["change-priority"]);
const props = defineProps({
  duty: { type: Object, required: true },
  projectId: { type: String, required: true },
  activity: { type: Object, default: null }, // { machine, state, detail } while a machine works it
  priorityTarget: { type: String, default: null },
  priorityDisabled: { type: Boolean, default: false },
  priorityError: { type: String, default: "" },
});
const clock = useClock();
const now = computed(() => (props.duty.status === "active" && props.activity ? activityLine(props.activity) : ""));

const d = computed(() => props.duty);
// Normal priorities need no extra badge; delays explain why a queued duty waits.
const showPriority = computed(() => ["immediate_blocker", "delayed"].includes(d.value.priority));
const priorityAction = computed(() => `Move to ${priorityLabel(props.priorityTarget)}`);
// A delivery parent's progress and a child's contribution, from the row in hand: never a read per card.
const delivery = computed(() => deliveryBadges(d.value));

// On a board with a team: which role has this duty. The board page provides the team; a card shown
// anywhere else simply has no role to name.
const team = inject("team", null);
// On a page that reads duties in a panel, a plain click opens it there.
const openDuty = useOpenDuty();
const role = computed(() => {
  if (!team || d.value.status === "done" || d.value.status === "failed") return "";
  const id = dutyRoleId(d.value, team.pointer.value);
  return id ? team.names.value[id] || roleNameFromId(id) : "";
});
</script>

<template>
  <article class="duty">
    <router-link v-slot="{ href, navigate }" custom :to="{ name: 'duty', params: { projectId, dutyId: d.key } }">
    <a class="duty__link" :href="href" @click="openDuty($event, projectId, d.key, navigate)">
      <span class="duty__title">{{ d.title }}</span>

      <span class="duty__meta">
        <span v-if="isDeploying(d)" class="badge badge--active" title="Its work landed; it is done once its deploy has been checked">{{ dutyStatusLabel(d) }}</span>
        <span v-for="b in delivery" :key="b.text" class="badge" :class="b.tone && `badge--${b.tone}`" :title="b.title">{{ b.text }}</span>
        <span v-if="showPriority" class="badge" :class="`badge--${d.priority}`">{{ priorityLabel(d.priority) }}</span>
        <span v-if="d.kind === 'setup' || d.kind === 'rules'" class="badge badge--active">{{ d.kind }}</span>
        <span v-if="d.kind === 'roster'" class="badge badge--active" title="Drafts the board's team for its owner to accept">team</span>
        <span v-if="d.report === true" class="badge">report</span>
        <span v-if="role" class="badge badge--role" :title="d.status === 'active' ? `${role} is working it` : `With ${role}`">{{ role }}</span>
        <span v-if="d.bounces && d.status !== 'done'" class="badge" :title="`A reviewer has sent this back ${d.bounces} time${d.bounces === 1 ? '' : 's'}`">sent back ×{{ d.bounces }}</span>
        <span class="badge">{{ originLabel(d, user) }}</span>
        <span v-if="d.source_note_ids?.length || d.source_note_id" class="badge">Created from {{ d.source_note_ids?.length || 1 }} {{ (d.source_note_ids?.length || 1) === 1 ? 'note' : 'notes' }}</span>
        <span v-if="d.assigned_agent_id" class="nowrap">
          <span class="sr-only">{{ d.status === "active" ? "held by " : "last worked by " }}</span>{{ d.assigned_agent_id }}
        </span>
        <span v-if="d.attachment_count" class="nowrap" :title="`${d.attachment_count} file${d.attachment_count === 1 ? '' : 's'}`">
          <span aria-hidden="true">📎</span>
          <span class="sr-only">{{ d.attachment_count }} file{{ d.attachment_count === 1 ? "" : "s" }}</span>
          {{ d.attachment_count }}
        </span>
        <span class="nowrap">{{ ago(d.updated_at) }}</span>
      </span>

      <span v-if="d.eligible_at != null || d.priority === 'delayed'" class="duty__now">
        {{ delayLabel(d, clock) }} · {{ d.delay_seconds }} seconds · {{ exactTime(d.eligible_at) }}
      </span>
      <span v-if="now" class="duty__now" :title="`On ${activity.machine}`">{{ now }}</span>

      <span v-if="d.status === 'needs_decision' && d.last_question" class="duty__ask">{{ plain(d.last_question) }}</span>
      <!-- Work that was delivered and came back. Worth seeing from the board: a queued card
           that looks new is a different thing from one somebody has already had to reject. -->
      <span v-else-if="d.reopen_note && d.status === 'queued'" class="duty__ask" style="border-left-color: var(--danger)">
        {{ plain(d.reopen_note) }}
      </span>
      <span v-else-if="d.status === 'done' && d.outcome_summary" class="duty__ask" style="border-left-color: var(--ok)">
        {{ plain(d.outcome_summary) }}
      </span>
    </a>
    </router-link>
    <button
      v-if="priorityTarget"
      type="button"
      class="duty__priority-action"
      :aria-label="priorityAction"
      :title="priorityAction"
      :aria-disabled="priorityDisabled || undefined"
      @click="$emit('change-priority', d.key, priorityTarget, $event.currentTarget)"
    >
      <span aria-hidden="true">{{ priorityTarget === "next" ? "↑" : "↓" }}</span>
    </button>
    <p v-if="priorityError" class="duty__priority-error notice notice--error" role="alert">{{ priorityError }}</p>
    <QuotaRetry v-if="d.status === 'active'" :activity="activity" :project-id="projectId" :owner-uid="d.owner_uid" />
  </article>
</template>
