<script setup>
import DutyLink from "../components/DutyLink.vue";
import DutyAgentPriority from "../components/DutyAgentPriority.vue";
import DutyReportField from "../components/DutyReportField.vue";
import BoardNav from "../components/BoardNav.vue";
import { computed, nextTick, onUnmounted, ref, watch } from "vue";
import { useRouter } from "vue-router";
import { announceDutyWrite, useDutyWrites } from "../lib/useDutyPanel.js";
import { api, getDocs, query, subscribeLive } from "../lib/altengine.js";
import { dutyRoleId, roleNameFromId, duration } from "../lib/team.js";
import { useClock } from "../lib/useClock.js";
import { ALL_STATUSES, PRIORITIES, delayLabel, deployingNote, dutyStatusLabel, isDeploying, THREAD_KIND_LABELS, ago, exactTime, expiryChoices, originLabel, priorityLabel, statusLabel } from "../lib/duties.js";
import { activityByDuty, activityLine, optionLabel } from "../lib/runners.js";
import NoteActions from "../components/NoteActions.vue";
import QuotaRetry from "../components/QuotaRetry.vue";
import Attachments from "../components/Attachments.vue";
import DutyDelivery from "../components/DutyDelivery.vue";
import { BLOCKER_COPY, CHILD_LIMIT, CHILD_PAGE, deliveryGuards, deliveryRole } from "../lib/delivery.js";
import { markdown, plain } from "../lib/markdown.js";
import { user } from "../lib/session.js";
import { markRead } from "../lib/reports.js";
import { clearToast, focusToast, toastError, toastOk, useToastAnchor } from "../lib/toast.js";

const props = defineProps({
  projectId: { type: String, required: true },
  dutyId: { type: String, required: true },
  // Shown inside the office, in a panel over it: no board navigation, and deleting it closes the panel.
  embedded: { type: Boolean, default: false },
});
const emit = defineEmits(["close"]);
const router = useRouter();

/** One page of the decision log. Newest first, because almost every visit is about the
 *  last thing that happened, and older pages are fetched only if someone asks for them. */
const PAGE = 25;

const duty = ref(null);
const clock = useClock();
const usage = ref(null); // the duty_usage row: agent session time on this duty
const boardRunner = ref(null);
/** Whether the board has a team, and who reads new duties first — from its profile. */
const boardRoster = ref(null);
/**
 * Which role has this duty, by name. The thread's handoffs carry the names the team uses; a duty
 * nobody has handed on yet is named from the role's id.
 */
const roleLabel = computed(() => {
  if (!duty.value || duty.value.status === "done" || duty.value.status === "failed") return "";
  const id = dutyRoleId(duty.value, boardRoster.value);
  if (!id) return "";
  const named = entries.value.map((e) => e.metadata && e.metadata.handoff).find((h) => h && (h.to === id || h.from === id));
  return (named && (named.to === id ? named.to_name : named.from_name)) || roleNameFromId(id);
});
const machines = ref([]);
const sourceNotes = ref([]);
const entries = ref([]);
const attachments = ref([]);
const olderCursor = ref(null);
const loadingOlder = ref(false);
// A failure to read the duty. What a write here did, or why it failed, goes to the app's toast, drawn
// beside the brief's form while this view is open.
const error = ref("");
const toastAnchor = useToastAnchor();
let viewOpen = true;
onUnmounted(() => (viewOpen = false));
const loading = ref(true);
const answer = ref("");
const note = ref("");
const sendBack = ref("");
const posting = ref(false);
const editing = ref(false);
const editButton = ref(null);
const saveButton = ref(null);
const KEEP_DELAY = "keep_delay";
const MAX_BRIEF = 4000;
const edit = ref({ title: "", brief: "", priority: "next", status: "queued" });
let originalBrief = "";
let originalReport = false;

let socket = null;
let refreshTimer = null;
let relationsTouched = false;
let relationsFor = null;
let dutyRead = 0;
let displayedRead = 0;
// Notes added here that a read has not shown yet: a read that started before the note was posted
// would otherwise drop it from the log, and this tab never hears its own write's echo.
let pendingEntries = [];

const flat = (doc) => ({ ...doc.data, key: String(doc.key) });

/**
 * The duty's delivery group, when it is in one (docs/design/parent-child-delivery.md). A child reads its
 * parent's row, which the board's read rules already cover; a parent pages its children through the
 * function, which returns them clipped, oldest first. Neither is read for a duty outside a group.
 */
const deliveryParent = ref(null); // a child's parent: { checked, row, error }; a null row is a parent that is gone
const deliveryChildren = ref(null); // a parent's children: { rows, cursor, loading, error, loaded }
let relationsRead = 0;
const role = computed(() => deliveryRole(duty.value));
/** What the group allows a person to do here, once a child knows its parent. Null when that is not known yet. */
const guards = computed(() => {
  if (!duty.value) return null;
  if (role.value === "child" && !deliveryParent.value?.checked) return null;
  return deliveryGuards(duty.value, { owner: canDelete.value, parent: deliveryParent.value?.row || null });
});
/** Actions a group might refuse wait until it is known whether it does. */
const guardsKnown = computed(() => role.value !== "child" || !!guards.value);

async function loadParent(d, read) {
  try {
    const res = await getDocs("duties", [d.delivery_parent_id]);
    if (read !== relationsRead) return;
    const row = (res.documents || []).map(flat)[0] || null;
    // The same test the function makes for `delivery_parent_available`: on this board, and still a group.
    deliveryParent.value = { checked: true, row: row && row.project_id === d.project_id && row.delivery_group ? row : null, error: "" };
  } catch (err) {
    if (read !== relationsRead) return;
    deliveryParent.value = { checked: true, row: deliveryParent.value?.row || null, error: err.message };
  }
}

/** A page of children. A refresh re-reads as deep as the list already goes, so a live event never
 *  collapses a list someone expanded; a group holds at most fifty, which is one request. */
async function loadChildren({ more = false } = {}) {
  const read = ++relationsRead;
  const current = deliveryChildren.value || { rows: [], cursor: null, loaded: false };
  deliveryChildren.value = { ...current, loading: true, error: "" };
  const limit = more ? CHILD_PAGE : Math.min(Math.max(CHILD_PAGE, current.rows.length), CHILD_LIMIT);
  try {
    const res = await api("/duty/children", { duty_id: props.dutyId, limit, ...(more && current.cursor ? { cursor: current.cursor } : {}) });
    if (read !== relationsRead) return;
    deliveryChildren.value = { rows: more ? [...current.rows, ...res.children] : res.children || [], cursor: res.cursor || null, loading: false, error: "", loaded: true };
  } catch (err) {
    if (read !== relationsRead) return;
    deliveryChildren.value = { ...current, loading: false, error: err.message };
  }
}

/** Re-read the duty's relationships, or forget them when it is in no group. */
async function loadRelations(d) {
  const kind = deliveryRole(d);
  if (kind !== "child") deliveryParent.value = null;
  if (kind !== "parent") deliveryChildren.value = null;
  if (kind === "child") await loadParent(d, ++relationsRead);
  else if (kind === "parent") await loadChildren();
  else relationsRead++;
}

/** Whether a live event can have changed what the relationship panel shows: this duty, its parent, a
 *  child on the list, or an event this page cannot read. Every count change publishes the parent's id. */
function touchesRelations(ev) {
  if (!ev || !ev.id) return true;
  const d = duty.value;
  if (!d || !deliveryRole(d)) return false;
  return ev.id === d.key || ev.id === d.delivery_parent_id || !!deliveryChildren.value?.rows.some((c) => c.id === ev.id);
}

const needsAnswer = computed(() => duty.value && duty.value.status === "needs_decision");

/** Deleting a duty is the board owner's alone; a member does the work but does not remove it.
 *  The row names its board's owner, so this needs no request. */
const canDelete = computed(() => !!(duty.value && user.value && duty.value.owner_uid === user.value.uid));

/** Finished, one way or the other — the only state a duty can be sent back from. */
const finished = computed(() => duty.value && (duty.value.status === "done" || duty.value.status === "failed"));

/** Still someone's to work, so still something to call off. */
const canCancel = computed(() => duty.value && duty.value.kind !== "note" && !finished.value);

/** The options an agent offered, if it offered any — answering with one click is the
 *  difference between a question answered in seconds and one answered tomorrow.
 *
 *  `entries` is newest-first, so this walks forward from the most recent entry and stops
 *  at a resolution: once a question has been answered its options are history. */
const options = computed(() => {
  for (const e of entries.value) {
    if (e.kind === "resolution") return [];
    if (e.metadata && Array.isArray(e.metadata.suggested_options)) return e.metadata.suggested_options;
  }
  return [];
});

function applyDutyRead(read, apply) {
  // A refresh can finish while an older read is still waiting for a response.
  if (read < displayedRead) return;
  displayedRead = read;
  apply();
}

/** `complete`: resolve only once everything the page shows is read — the group and the files too —
 *  for a write that waits to say it is done until the page shows what it did. */
async function load({ relations = true, complete = false } = {}) {
  const read = ++dutyRead;
  const rest = [];
  error.value = "";
  try {
    const [dutyRes, threadRes, boardRes, usageRes] = await Promise.all([
      getDocs("duties", [props.dutyId]),
      query("threads", {
        where: [{ field: "duty_id", op: "=", value: props.dutyId }],
        order: [{ field: "created_at", dir: "desc" }],
        limit: PAGE,
      }),
      api("/board/profile", { project_id: props.projectId }),
      // How long agents' sessions have run on it, kept apart from the duty (see reportUsage). A
      // DutyBoard too old to keep it simply has none.
      getDocs("duty_usage", [props.dutyId]).catch(() => null),
    ]);
    const nextDuty = (dutyRes.documents || []).map(flat)[0] || null;
    applyDutyRead(read, () => {
      usage.value = ((usageRes && usageRes.documents) || []).map(flat)[0] || null;
      boardRunner.value = boardRes.runner || null;
      boardRoster.value = boardRes.roster || null;
      duty.value = nextDuty;
      // The log with the row it belongs to: a duty answered or sent back shows its new entry with
      // its new status, not a round trip later.
      const rows = (threadRes.documents || []).map(flat);
      const shown = new Set(rows.map((r) => r.key));
      pendingEntries = pendingEntries.filter((e) => !shown.has(e.key));
      entries.value = [...pendingEntries, ...rows];
      // A full page means there may be another. Only then is there anything to offer —
      // a "show more" over rows already in memory hides them for no reason.
      olderCursor.value = rows.length === PAGE ? threadRes.cursor || null : null;
      // Only reset the edit form when it is not open: a live refresh landing mid-sentence
      // must not overwrite what someone is typing.
      if (duty.value && !editing.value) resetEdit();
    });
    readReport(nextDuty);
    // Read when asked, and whenever the duty's place in a group changed under the page.
    if (read === displayedRead && (relations || deliveryRole(nextDuty) !== relationsFor)) {
      relationsFor = deliveryRole(nextDuty);
      rest.push(loadRelations(nextDuty));
    }
    const ids = nextDuty?.source_note_ids || (nextDuty?.source_note_id ? [nextDuty.source_note_id] : []);
    const sources = [];
    for (let i = 0; i < ids.length; i += 100) {
      const res = await getDocs("duties", ids.slice(i, i + 100));
      sources.push(...(res.documents || []).map(flat));
    }
    applyDutyRead(read, () => {
      sourceNotes.value = ids.map(id => ({ id, title: sources.find(n => n.key === id)?.title || "Deleted or unavailable note", exists: sources.some(n => n.key === id) }));
      // Only when the duty says there is something to list. The count is maintained with the
      // rows, so an empty duty costs nothing — and listing mints a signed URL per file, which
      // is not work to do on the chance that someone attached one.
      rest.push(loadAttachments(read));
    });
    if (complete) await Promise.all(rest);
  } catch (err) {
    applyDutyRead(read, () => { error.value = err.message; });
  } finally {
    applyDutyRead(read, () => { loading.value = false; });
  }
}

/** The finish of this report already looked up among the reader's unread ones, so a refresh does not
 *  ask again. */
let reportLookedUp = null;

/** Opening a report reads it: when this finish is unread for the reader, it no longer is. Best-effort —
 *  it stays unread if this fails, and the next refresh tries again. Only a done report carries a
 *  `report_id`: every write that takes it out of done, or turns the flag off, clears it. */
async function readReport(d) {
  if (!d?.report_id || !user.value || reportLookedUp === d.report_id) return;
  reportLookedUp = d.report_id;
  try {
    const res = await getDocs("unread_reports", [`${user.value.uid}:${d.report_id}`]);
    if ((res.documents || []).length) await markRead([d.report_id]);
  } catch (err) {
    reportLookedUp = null;
    console.warn("marking the report read:", err.message);
  }
}

/** The page before this one, fetched. Appended rather than replacing, so reading back
 *  through a long log does not lose your place. */
async function loadOlder() {
  loadingOlder.value = true;
  try {
    const res = await query("threads", {
      where: [{ field: "duty_id", op: "=", value: props.dutyId }],
      order: [{ field: "created_at", dir: "desc" }],
      limit: PAGE,
      cursor: olderCursor.value,
    });
    const rows = (res.documents || []).map(flat);
    entries.value = [...entries.value, ...rows];
    olderCursor.value = rows.length === PAGE ? res.cursor || null : null;
  } catch (err) {
    error.value = err.message;
  } finally {
    loadingOlder.value = false;
  }
}

async function loadAttachments(read) {
  if (!duty.value || !duty.value.attachment_count) {
    attachments.value = [];
    return;
  }
  try {
    const res = await api("/duty/attachments", { duty_id: props.dutyId });
    applyDutyRead(read, () => { attachments.value = res.attachments || []; });
  } catch (err) {
    applyDutyRead(read, () => { error.value = err.message; });
  }
}

function resetEdit() {
  // Match the textarea's newline normalization without rewriting an unchanged stored brief.
  originalBrief = (duty.value.brief || "").replace(/\r\n?/g, "\n");
  originalReport = duty.value.report === true;
  edit.value = {
    title: duty.value.title,
    brief: originalBrief,
    priority: duty.value.eligible_at != null && duty.value.priority !== "delayed" ? KEEP_DELAY : duty.value.priority,
    agent_options: duty.value.agent_options?.map((o) => ({ ...o })) ?? null,
    status: duty.value.status,
    expire_after_days: duty.value.expire_after_days || 0,
    report: originalReport,
  };
}

/** "on 23 Oct", or "today" — a date is what someone deciding whether to download it needs. */
function removedOn(at) {
  const d = new Date(at);
  if (d.toDateString() === new Date().toDateString()) return "today";
  return "on " + d.toLocaleDateString(undefined, { day: "numeric", month: "short" });
}

function startEdit() {
  resetEdit();
  editing.value = true;
}

function cancelEdit() {
  editing.value = false;
}

function scheduleRefresh({ relations = true } = {}) {
  relationsTouched = relationsTouched || relations;
  if (refreshTimer) return;
  refreshTimer = setTimeout(() => {
    refreshTimer = null;
    const touched = relationsTouched;
    relationsTouched = false;
    load({ relations: touched });
  }, 400);
}

/** What a machine says it is doing on this duty, re-read when a runner event says it changed. The
 *  duty itself is not re-read for those — nothing about it moved. */
const activity = ref(null);
/** Null until the board's runners have been read once: a group's machine is not called unlinked before then. */
const runners = ref(null);
let activityTimer = null;
function refreshActivity() {
  if (activityTimer) return;
  activityTimer = setTimeout(async () => {
    activityTimer = null;
    try {
      const res = await api("/board/runners", { project_id: props.projectId });
      machines.value = res.runners || [];
      runners.value = machines.value;
      activity.value = activityByDuty(res.runners)[props.dutyId] || null;
    } catch {
      /* keeps what it had */
    }
  }, 500);
}

function connect() {
  if (socket) socket.close();
  refreshActivity();
  // The board's channel carries every duty's id and status, which is all the relationship panel needs:
  // the list is re-read only when an event names this duty, its parent or one of the children shown.
  socket = subscribeLive({ projectId: props.projectId, dutyIds: [props.dutyId] }, (frame) =>
    frame && frame.data && frame.data.t === "runner" ? refreshActivity() : scheduleRefresh({ relations: touchesRelations(frame && frame.data) }),
  );
}

/** Re-read the duty after a write here, and tell the page behind the panel what it is now — even
 *  if the panel was closed meanwhile (see announceDutyWrite). */
async function reloadChanged() {
  await load({ complete: true });
  if (duty.value) announceDutyWrite("changed", duty.value);
}

// Live subscriptions skip this tab's writes. A reopened view can hear the previous visit here.
useDutyWrites({
  changed(updated) {
    // The sender has already read this exact row.
    if (updated.key === props.dutyId && updated !== duty.value) scheduleRefresh();
  },
});

/** Run a write, then reload — unless the write already told us everything that changed,
 *  in which case `reload: false` and the handler has updated what it needs to.
 *
 *  In that order, and only then `after` (clear the form, close the editor) and the toast: the
 *  page goes from what it was straight to what it is, never through the old row with the form
 *  already gone or "Saved." over the old values. */
async function act(fn, message, { reload = true, after, outlives = false } = {}) {
  posting.value = true;
  clearToast();
  try {
    await fn();
    if (reload) await reloadChanged();
    after?.();
    // An answer that lands after this view was closed or left says nothing over whatever is open now;
    // the page behind has the change. Only a write that closes the view itself (a delete) speaks after.
    if (message && (viewOpen || outlives)) toastOk(message);
  } catch (err) {
    if (viewOpen) toastError(err);
  } finally {
    posting.value = false;
  }
}

const resolve = (text) =>
  act(
    () => api("/duty/resolve", { duty_id: props.dutyId, resolution_text: text ?? answer.value, ...(duty.value.approval_required ? { approve: true } : {}) }),
    duty.value.approval_required ? "Approved. The duty is queued with your answer attached." : "Answered. The duty is back at the front of the queue with your answer attached.",
    { after: () => { answer.value = ""; } },
  );

/** Done was wrong. The note is required, and it is the whole point: it goes on the record
 *  and rides the row, so the next agent to claim this reads why it came back before it
 *  reads the brief. */
const reopen = () =>
  act(
    () => api("/duty/reopen", { duty_id: props.dutyId, note: sendBack.value }),
    "Back in the queue, at the front, with your note attached.",
    { after: () => { sendBack.value = ""; } },
  );

/** The owner leaves a failed child out of its parent's delivery. Only through the function's own route,
 *  which checks again that it never contributed; its link, reason and history stay. Like every write here
 *  it announces the re-read row, so a reply that lands after the panel was closed still updates the page
 *  behind it — and the same duty opened again — without touching anything typed there. */
const excludeReason = ref("");
async function excludeChild() {
  await act(
    () => api("/duty/child-exclude", { duty_id: props.dutyId, reason: excludeReason.value.trim() }),
    "Excluded from the delivery. Its parent can deliver without it; the link, the reason and its history are kept.",
    { after: () => { excludeReason.value = ""; } },
  );
  await nextTick();
  // The form is gone once it worked; its confirmation is where focus belongs, not the page's top.
  if (document.activeElement === document.body) await focusToast();
}

/** A person's own entry on the record. Not an answer to anything — a note goes on a duty
 *  in any state, and does not move it.
 *
 *  Nothing is re-read afterwards. A note changes exactly one thing — the log gains an
 *  entry — and the server hands that entry back, so the page has the truth already. The
 *  duty row is untouched, which is why re-fetching it was the plainest waste here. */
const addNote = () =>
  act(
    async () => {
      const res = await api("/duty/checkpoint", { duty_id: props.dutyId, kind: "note", message: note.value });
      if (res.entry) {
        const entry = { ...res.entry, key: res.entry.id };
        pendingEntries = [entry, ...pendingEntries];
        entries.value = [entry, ...entries.value];
      }
    },
    "Added to the log. An agent working on it now reads it before it can finish; the next one to pick it up starts with it.",
    { reload: false, after: () => { note.value = ""; } },
  );

async function saveEdits() {
  await act(async () => {
    if (edit.value.agent_options?.length === 0) throw new Error("Add a model combination, or use board defaults.");
    const { brief, priority, report, status, ...fields } = edit.value;
    // A delivery member's status follows its lifecycle; the function refuses any other move.
    if (!guards.value?.status) fields.status = status;
    if (brief !== originalBrief) {
      if (brief.trim().length > MAX_BRIEF) throw new Error(`Shorten the brief to ${MAX_BRIEF.toLocaleString("en-US")} characters or fewer before saving.`);
      fields.brief = brief;
    }
    if (report !== originalReport) fields.report = report;
    await api("/duty/update", { duty_id: props.dutyId, ...fields, ...(priority === KEEP_DELAY ? {} : { priority }) });
  }, "Saved.", {
    // Closed once the page has the saved row, so the read-only view never shows the old one.
    after: () => {
      editing.value = false;
      resetEdit();
    },
  });
  await nextTick();
  // Disabling or replacing the submit button can drop keyboard focus during the save.
  if (document.activeElement === document.body) {
    (editing.value ? saveButton.value : editButton.value)?.focus({ preventScroll: true });
  }
}

/** Calling it off ends it as failed, keeping the record. Anything working on it stops. */
async function cancelDuty() {
  const working = duty.value.status === "active" ? " The session working on it is stopped straight away." : "";
  const group = role.value === "parent" ? " Its unfinished delivery children stop and fail with it. Nothing already published is undone." : "";
  if (!confirm(`Cancel "${duty.value.title}"? It moves to Failed.${working}${group} Work not yet handed in is removed from the machine.`)) return;
  await act(
    () => api("/duty/cancel", { duty_id: props.dutyId }),
    "Cancelled. If a machine had work on it, it stops that and clears its folder, and says so in the log below.",
  );
}

async function remove() {
  if (!confirm(`Delete "${duty.value.title}" and its thread? This cannot be undone.`)) return;
  const destination = duty.value.kind === "note" ? "notes" : "board";
  const title = duty.value.title;
  // No reload: there is nothing left to read. The toast outlives the panel or page it closes.
  await act(
    async () => {
      await api("/duty/delete", { duty_id: props.dutyId });
      if (!props.embedded) return router.push({ name: destination, params: { projectId: props.projectId } });
      announceDutyWrite("deleted", props.dutyId);
      emit("close");
    },
    `Deleted “${title}”.`,
    { reload: false, outlives: true },
  );
}

watch(
  () => props.dutyId,
  () => {
    loading.value = true;
    editing.value = false;
    answer.value = note.value = sendBack.value = excludeReason.value = "";
    pendingEntries = [];
    deliveryParent.value = deliveryChildren.value = null;
    relationsFor = null;
    olderCursor.value = null;
    load();
    connect();
  },
  { immediate: true },
);

onUnmounted(() => {
  if (socket) socket.close();
  if (refreshTimer) clearTimeout(refreshTimer);
  if (activityTimer) clearTimeout(activityTimer);
});
</script>

<template>
  <div class="stack" :class="embedded ? 'duty-embedded' : 'wrap duty-page'">
    <BoardNav v-if="!embedded" :project-id="projectId" :active="duty?.kind === 'note' ? 'notes' : 'board'" />
    <p v-if="!embedded" style="margin: 0">
      <router-link :to="{ name: duty?.kind === 'note' ? 'notes' : 'board', params: { projectId } }">← {{ duty?.kind === 'note' ? 'Back to Notes' : 'Back to the board' }}</router-link>
    </p>

    <p v-if="error" class="notice notice--error" role="alert">{{ error }}</p>

    <p v-if="loading" class="muted" role="status">Loading…</p>
    <p v-else-if="!duty" class="empty">That duty does not exist, or is not on a board you own.</p>

    <template v-else>
      <div>
        <h1>{{ duty.title }}</h1>
        <p class="row small muted" style="margin: 0">
          <span class="badge" :class="isDeploying(duty) ? 'badge--active' : `badge--${duty.status}`">{{ dutyStatusLabel(duty) }}</span>
          <span v-if="duty.kind !== 'note'" class="badge" :class="`badge--${duty.priority}`">{{ priorityLabel(duty.priority) }}</span>
          <span v-if="duty.kind === 'setup'" class="badge badge--active" title="Gets one machine ready for the project">setup</span>
          <span v-if="duty.kind === 'rules'" class="badge badge--active" title="Drafts the board's rules for the owner to accept">rules</span>
          <span v-if="duty.kind === 'roster'" class="badge badge--active" title="Drafts the board's team for the owner to accept">team</span>
          <span v-if="duty.report === true" class="badge">report</span>
          <span v-if="roleLabel" class="badge badge--role" :title="duty.status === 'active' ? `${roleLabel} is working it` : `It is with ${roleLabel}, the role on this board's team that takes it next`">
            {{ duty.status === "active" ? "" : "with " }}{{ roleLabel }}
          </span>
          <span v-if="duty.risk === 'high'" class="badge badge--needs_decision" title="Reviewed line by line, on a more capable model: it touches something that must not break">high risk</span>
          <span v-else-if="duty.risk === 'low'" class="badge" title="A lighter review: a change nothing a user depends on can break through">low risk</span>
          <span v-if="duty.bounces" class="badge" :title="`A reviewer has sent this work back ${duty.bounces} time${duty.bounces === 1 ? '' : 's'}`">sent back ×{{ duty.bounces }}</span>
          <span v-if="duty.reserved_for" class="badge" :title="`Only ${duty.reserved_for} can work this`">for {{ duty.reserved_for }}</span>
          <span v-if="duty.affinity && duty.status !== 'active'" class="badge" :title="`Its half-finished work is on ${duty.affinity.machine_name || duty.affinity.machine_id}, which resumes it`">
            waits for {{ duty.affinity.machine_name || "its machine" }}
          </span>
          <span>{{ originLabel(duty, user, "raised by") }}</span>
          <router-link v-if="duty.chat_id && user && duty.created_by === user.uid" :to="{ name: 'chat', params: { chatId: duty.chat_id } }">from your chat</router-link>
          <span v-else-if="duty.chat_id" class="muted">from a chat</span>
          <span v-if="duty.external_ref" class="mono" title="The id the system that filed it knows it by">{{ duty.external_ref }}</span>
          <span v-if="duty.assigned_agent_id">
            {{ duty.status === "active" ? "held by" : "last worked by" }} {{ duty.assigned_agent_id }}
          </span>
          <span :title="exactTime(duty.updated_at)">updated {{ ago(duty.updated_at) }}</span>
          <span v-if="duty.expires_at && duty.status === 'done'" class="badge" :title="`Removed from the board, with its thread and files, ${exactTime(duty.expires_at)}`">
            removed {{ removedOn(duty.expires_at) }}
          </span>
        </p>
        <p v-if="activity && duty.status === 'active'" class="duty__now duty__now--page" role="status">
          <span class="livedot" :class="activity.online === false ? 'livedot--off' : 'livedot--live'">{{ activity.machine }}</span>
          {{ activityLine(activity) }}
        </p>
        <p v-if="activity?.fallback && duty.status === 'active'" class="duty__now duty__now--page muted">{{ activity.fallback }}</p>
        <QuotaRetry v-if="duty.status === 'active'" :activity="activity" :project-id="projectId" :owner-uid="duty.owner_uid" />
      </div>

      <DutyDelivery
        v-if="role"
        :project-id="projectId"
        :duty="duty"
        :parent="deliveryParent"
        :children="deliveryChildren"
        :runners="runners"
        @more="loadChildren({ more: true })"
        @retry="loadRelations(duty)"
      />

      <div v-if="sourceNotes.length" class="notice">
        <p style="margin-top: 0">{{ duty.kind === "note_review" ? "Reviewing" : "Created from" }} {{ sourceNotes.length }} {{ sourceNotes.length === 1 ? 'note' : 'notes' }}:</p>
        <ul><li v-for="source in sourceNotes" :key="source.id"><DutyLink v-if="source.exists" :project-id="projectId" :duty-id="source.id">{{ source.title }}</DutyLink><span v-else>{{ source.title }}</span></li></ul>
        <p v-if="duty.approval_required && needsAnswer">This suggestion will not be worked until you approve it.</p>
      </div>
      <section v-if="duty.kind === 'note'" class="panel">
        <NoteActions :note="duty" :project-id="projectId" full @changed="reloadChanged" />
      </section>

      <!-- The brief, and the same panel in edit mode. Editing a duty happens where the
           duty is written, not in a disclosure below the thread. -->
      <div class="panel">
        <div class="panel__head">
          <h2>{{ duty.kind === "note" ? "Note" : "Brief" }}</h2>
          <span v-if="!editing" class="row">
            <button v-if="canCancel && guardsKnown && !guards?.cancel" type="button" class="btn danger" :disabled="posting" @click="cancelDuty">Cancel duty</button>
            <button ref="editButton" type="button" class="btn" :disabled="!guardsKnown || !!guards?.edit" :aria-describedby="guards?.edit ? 'edit-guard' : undefined" @click="startEdit">Edit</button>
          </span>
        </div>
        <!-- What the delivery group stands in the way of, and what to do instead. The function refuses
             the same things; saying why here saves a person the refused request. -->
        <p v-if="!editing && guards?.edit" id="edit-guard" class="hint">Editing: {{ guards.edit }}</p>
        <p v-if="!editing && canCancel && guards?.cancel" class="hint">Cancelling: {{ guards.cancel }}</p>

        <form v-if="editing" class="stack" @submit.prevent="saveEdits">
          <div class="field">
            <label for="e-title">Title</label>
            <input id="e-title" v-model="edit.title" required maxlength="200" />
          </div>
          <div class="field">
            <label for="e-brief">Brief</label>
            <textarea id="e-brief" v-model="edit.brief" required rows="7"></textarea>
          </div>
          <DutyAgentPriority v-if="duty.kind !== 'note'" v-model="edit.agent_options" :runner="boardRunner" :machines="machines" id-prefix="edit-duty-models" :disabled="posting" />
          <p v-if="duty.status === 'active'" class="hint">Model changes apply when the next agent session starts.</p>
          <div v-if="duty.kind !== 'note'" class="field">
            <label for="e-priority">Priority</label>
            <select id="e-priority" v-model="edit.priority">
              <option v-if="duty.eligible_at != null && duty.priority !== 'delayed'" :value="KEEP_DELAY">Keep delay ({{ priorityLabel(duty.priority) }})</option>
              <option v-for="p in PRIORITIES.filter(p => p.key !== 'delayed' || duty.priority === 'delayed')" :key="p.key" :value="p.key">{{ p.label }}</option>
            </select>
          </div>
          <p v-if="duty.kind !== 'note' && guards?.status" class="hint">Status: {{ guards.status }}</p>
          <div v-else-if="duty.kind !== 'note' && !duty.approval_required" class="field">
            <label for="e-status">Status</label>
            <select id="e-status" v-model="edit.status">
              <option v-for="s in ALL_STATUSES" :key="s" :value="s">{{ statusLabel(s) }}</option>
            </select>
            <p class="hint">
              Moving a duty off "In progress" releases whichever agent was holding it and stops its
              session. To call the work off and clear it from the machine, use
              <strong>Cancel duty</strong>. To send finished work back, use <strong>Did not work?</strong> instead — it records why,
              and that note is the first thing the next agent reads.
            </p>
          </div>
          <div v-if="duty.kind !== 'note'" class="field">
            <label for="e-expire">Once it is done</label>
            <select id="e-expire" v-model.number="edit.expire_after_days">
              <option v-for="c in expiryChoices(edit.expire_after_days)" :key="c.days" :value="c.days">{{ c.label }}</option>
            </select>
            <p v-if="duty.status === 'done'" class="hint">It is done already, so a new choice counts from now.</p>
          </div>
          <DutyReportField v-if="(duty.kind || 'work') === 'work'" v-model="edit.report" :disabled="posting" />
          <div class="row">
            <button ref="saveButton" class="primary" type="submit" :disabled="posting">Save</button>
            <button type="button" :disabled="posting" @click="cancelEdit">Cancel</button>
            <span class="spacer"></span>
            <button v-if="canDelete && !guards?.remove" class="danger" type="button" :disabled="posting" @click="remove">Delete</button>
          </div>
          <p v-if="canDelete && guards?.remove" class="hint">Deleting: {{ guards.remove }}</p>
        </form>
        <div ref="toastAnchor"></div>
        <div v-if="!editing" class="md" v-html="markdown(duty.brief)"></div>
      </div>

      <p v-if="duty.eligible_at != null || duty.priority === 'delayed'" class="hint">
        {{ delayLabel(duty, clock) }} · {{ duty.delay_seconds }} seconds · {{ exactTime(duty.eligible_at) }}.
        <span v-if="editing">Keep the delay selected to retain this deadline, or choose a normal priority to remove it. File a new duty for a new delay.</span>
      </p>
      <p v-if="!editing && duty.kind !== 'note'" class="hint">Model priority: {{ duty.agent_options?.length ? duty.agent_options.map(optionLabel).join(' → ') : roleLabel ? `chosen for ${roleLabel}'s level by the machine that works it` : 'Board defaults' }}</p>
      <Attachments :duty-id="dutyId" :items="attachments" :busy="posting" :accept-paste="editing" @changed="reloadChanged" />

      <div v-if="isDeploying(duty)" class="panel" style="border-left: 3px solid var(--accent)">
        <div class="panel__head"><h2>Deploying</h2></div>
        <p style="margin: 0">{{ deployingNote(duty) }}</p>
        <div v-if="duty.pending_outcome" class="md" v-html="markdown(duty.pending_outcome)"></div>
      </div>

      <div v-if="duty.outcome_summary" class="panel" :style="`border-left: 3px solid var(--${duty.status === 'failed' ? 'danger' : 'ok'})`">
        <div class="panel__head"><h2>Outcome</h2></div>
        <div class="md" v-html="markdown(duty.outcome_summary)"></div>
      </div>

      <!-- Why it came back. Shown while it is unfinished again — once it is completed a
           second time the Outcome panel above is the current answer, and this would be two
           panels arguing about the same duty. -->
      <div v-if="duty.reopen_note && !finished" class="panel" style="border-left: 3px solid var(--danger)">
        <div class="panel__head">
          <h2>Sent back</h2>
          <span v-if="duty.reopen_count > 1" class="badge">{{ duty.reopen_count }} times</span>
        </div>
        <div class="md" v-html="markdown(duty.reopen_note)"></div>
        <p v-if="duty.previous_outcome" class="muted small" style="margin: 0">
          Previously reported as {{ duty.reopened_from === "failed" ? "failed" : "done" }}:
          “{{ plain(duty.previous_outcome) }}”
        </p>
      </div>

      <!-- Done is an agent's claim, not a fact. This is how you disagree with it. -->
      <div v-if="finished && !duty.approval_required && guards?.reopen" class="panel stack">
        <h2 class="section-h">Did not work?</h2>
        <p class="muted small" style="margin: 0">{{ guards.reopen }}</p>
      </div>
      <form v-else-if="finished && !duty.approval_required && guardsKnown" class="panel stack" @submit.prevent="reopen">
        <h2 class="section-h">Did not work?</h2>
        <p class="muted small" style="margin: 0">
          Send it back to the front of the queue with a note saying what is wrong. The note
          goes on the record and is the first thing the next agent reads — along with what
          this attempt claimed it had done.
        </p>
        <div class="field">
          <label for="send-back">What is wrong</label>
          <textarea
            id="send-back"
            v-model="sendBack"
            maxlength="4000"
            required
            rows="3"
            placeholder="The export button still 500s on a board with no duties."
          ></textarea>
        </div>
        <div>
          <button class="primary" type="submit" :disabled="posting || !sendBack.trim()">
            {{ posting ? "Sending…" : "Send back to the queue" }}
          </button>
        </div>
      </form>

      <!-- A failed child that never contributed can be left out, so the parent can deliver without it. -->
      <form v-if="guards?.canExclude" class="panel stack" @submit.prevent="excludeChild">
        <h2 class="section-h">Leave it out of the delivery?</h2>
        <p class="muted small" style="margin: 0">
          It ended without contributing, so its parent cannot deliver until it is redone or excluded. Excluding
          it keeps its link, this reason and its history; nothing it did is removed, because nothing it did was integrated.
        </p>
        <div class="field">
          <label for="exclude-reason">Why it is not needed</label>
          <textarea id="exclude-reason" v-model="excludeReason" maxlength="1000" required rows="2" placeholder="Covered by the other children; the parent can ship without it."></textarea>
        </div>
        <div>
          <button class="primary" type="submit" :disabled="posting || !excludeReason.trim()">{{ posting ? "Excluding…" : "Exclude from delivery" }}</button>
        </div>
      </form>
      <p v-else-if="guards?.exclude" class="hint">Excluding it from the delivery: {{ guards.exclude }}</p>

      <p v-if="duty.from_duty_id" class="small muted rel">
        A note {{ duty.created_by_name || "an agent" }} left while working
        <DutyLink :project-id="projectId" :duty-id="duty.from_duty_id">another duty</DutyLink>. It runs nothing until duties are suggested from the notes and you approve one.
      </p>
      <p v-if="duty.split_from" class="small muted rel">
        A piece of
        <DutyLink :project-id="projectId" :duty-id="duty.split_from">a larger duty</DutyLink>; when every piece is finished, they are checked together.
      </p>
      <p v-if="duty.acceptance_of" class="small muted rel">
        Checks that the pieces of
        <DutyLink :project-id="projectId" :duty-id="duty.acceptance_of">a split duty</DutyLink> work together.
      </p>
      <p v-if="duty.acceptance_duty_id" class="small muted rel">
        Its pieces are
        <DutyLink :project-id="projectId" :duty-id="duty.acceptance_duty_id">checked together</DutyLink>.
      </p>
      <p v-if="usage && usage.ms >= 60000" class="small muted rel" :title="`${usage.sessions} session${usage.sessions === 1 ? '' : 's'}, as the machines that ran them reported`">
        Agents have spent {{ duration(usage.ms) }} on it, over {{ usage.sessions }} session{{ usage.sessions === 1 ? "" : "s" }}.
      </p>
      <p v-if="duty.schedule_id" class="small muted rel">
        Filed by a recurring duty on this board — it comes round again on its own.
        <router-link :to="{ name: 'settings', params: { projectId } }">See what repeats here</router-link>.
      </p>
      <!-- A legacy parent link is a dependency, never membership in a delivery group. -->
      <p v-if="duty.parent_id" class="small muted rel">
        Blocking dependency for
        <DutyLink :project-id="projectId" :duty-id="duty.parent_id">the duty that filed it</DutyLink>.
        {{ duty.delivery_parent_id ? "If that duty is blocked behind this one, finishing this puts it back in the queue." : BLOCKER_COPY }}
      </p>
      <p v-if="duty.blocked_by" class="small muted rel">
        Blocked behind
        <DutyLink :project-id="projectId" :duty-id="duty.blocked_by">a blocking dependency</DutyLink>.
        Finishing that one puts this back in the queue automatically.
      </p>

      <!-- The human half of the loop. -->
      <form v-if="needsAnswer" class="panel stack" @submit.prevent="resolve(duty.approval_required ? answer.trim() || 'Approved. Proceed with the suggested duty.' : undefined)">
        <h2 class="section-h">{{ duty.approval_required ? "Approve this suggestion" : "Answer this" }}</h2>
        <p class="muted small" style="margin: 0">
          {{ duty.approval_required ? "Review the brief and question below. Approve to queue the work, optionally with your answer or changes. Reject to keep it out of the queue." : "An agent parked this and moved on to other work. Your answer goes on the record and rides along the next time any agent picks the duty up." }}
        </p>
        <div v-if="duty.approval_required && duty.last_question" class="md" v-html="markdown(duty.last_question)"></div>
        <div v-if="duty.approval_required" class="row">
          <button class="primary" type="button" :disabled="posting" @click="resolve(answer.trim() || 'Approved. Proceed with the suggested duty.')">{{ answer.trim() ? 'Approve with answer' : 'Approve duty' }}</button>
          <button type="button" :disabled="posting" @click="act(() => api('/duty/cancel', { duty_id: dutyId, reason: answer.trim() || 'Suggestion rejected.' }), 'Suggestion rejected. It will not be worked.')">Reject suggestion</button>
        </div>
        <div v-if="options.length && !duty.approval_required" class="options">
          <button v-for="opt in options" :key="opt" type="button" :disabled="posting" @click="resolve(opt)">
            {{ opt }}
          </button>
        </div>
        <div class="field">
          <label for="answer">{{ duty.approval_required ? "Answer or instructions (optional)" : "Your answer" }}</label>
          <textarea id="answer" v-model="answer" maxlength="4000" :required="!duty.approval_required"></textarea>
        </div>
        <div>
          <button v-if="!duty.approval_required" class="primary" type="submit" :disabled="posting || !answer">
            {{ posting ? "Sending…" : "Send answer" }}
          </button>
        </div>
      </form>

      <section aria-labelledby="thread-h" class="stack">
        <h2 id="thread-h" class="section-h">Decision log</h2>

        <!-- Newest first, so the composer and the last thing that happened are next to
             each other rather than a scroll apart. -->
        <form class="panel composer" @submit.prevent="addNote">
          <label for="note">Add a note</label>
          <textarea
            id="note"
            v-model="note"
            maxlength="4000"
            placeholder="Anything an agent picking this up should know."
          ></textarea>
          <div class="composer__row">
            <button type="submit" :disabled="posting || !note.trim()">
              {{ posting ? "Posting…" : "Add note" }}
            </button>
            <span class="muted small">Goes on the record. It does not change the duty's status.</span>
          </div>
        </form>

        <p v-if="!entries.length" class="empty">Nothing on the record yet.</p>
        <ul v-else class="thread">
          <li v-for="e in entries" :key="e.key" class="entry" :class="`entry--${e.kind}`">
            <div class="entry__head">
              <span class="entry__who">{{ e.author_type === "human" ? e.author_name || "You" : e.author_id }}</span>
              <span v-if="e.metadata && e.metadata.handoff" class="badge" :class="e.metadata.handoff.sent_back ? 'badge--needs_decision' : 'badge--active'">
                {{ e.metadata.handoff.from_name }} {{ e.metadata.handoff.sent_back ? "sent it back to" : "handed it to" }} {{ e.metadata.handoff.to_name }}
              </span>
              <span v-if="e.metadata && e.metadata.handoff && e.metadata.handoff.checks" class="badge badge--done" :title="`The machine ran ${e.metadata.handoff.checks.command} on ${e.metadata.handoff.checks.commit.slice(0, 12)} before handing it on`">tests passed</span>
              <span v-if="e.metadata && e.metadata.handoff && e.metadata.handoff.worked_with" class="muted small">{{ e.metadata.handoff.worked_with.model || e.metadata.handoff.worked_with.agent }}</span>
              <span v-else class="badge">{{ THREAD_KIND_LABELS[e.kind] || e.kind }}</span>
              <span class="muted small" :title="exactTime(e.created_at)">{{ ago(e.created_at) }}</span>
            </div>
            <div class="entry__body md" v-html="markdown(e.message)"></div>
            <div v-if="e.metadata && e.metadata.suggested_options" class="options">
              <span v-for="o in e.metadata.suggested_options" :key="o" class="badge">{{ o }}</span>
            </div>
          </li>
        </ul>

        <button v-if="olderCursor" type="button" style="width: 100%" :disabled="loadingOlder" @click="loadOlder">
          {{ loadingOlder ? "Loading…" : "Load earlier entries" }}
        </button>
      </section>
    </template>
  </div>
</template>
