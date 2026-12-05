<script setup>
// One board as an office: its room of cubicles, one per role, and the breakroom its idle roles wait
// in — the same building the Boards page draws for every board, here with what is beside it: who is
// waiting on you, the latest handoffs, the reports you have not read, and what has just been finished.
//
// It shows nothing the Duties page does not. It is the same rows, drawn so that someone can watch
// work move — who has it, who it went to, where it is stuck — without reading a column of cards.
// Every duty named here is a link to the duty itself.
import { computed, nextTick, onUnmounted, ref, watch } from "vue";
import BoardNav from "../components/BoardNav.vue";
import OfficeBuilding from "../components/OfficeBuilding.vue";
import OfficeDisplay from "../components/OfficeDisplay.vue";
import BoardReports from "../components/BoardReports.vue";
import OfficeRoom from "../components/OfficeRoom.vue";
import WaitingOnYou from "../components/WaitingOnYou.vue";
import QuickDuty from "../components/QuickDuty.vue";
import DeskDrawer from "../components/DeskDrawer.vue";
import DutyDrawer from "../components/DutyDrawer.vue";
import ScheduleDrawer from "../components/ScheduleDrawer.vue";
import NotesPanel from "../components/NotesPanel.vue";
import SidePanel from "../components/SidePanel.vue";
import FinishedSearchBox from "../components/FinishedSearchBox.vue";
import FinishedHits from "../components/FinishedHits.vue";
import { useDutyPanel, useDutyWrites } from "../lib/useDutyPanel.js";
import { useNoteComposer } from "../lib/useBoardNotes.js";
import { useFinishedSearch } from "../lib/useFinishedSearch.js";
import { api, query, subscribeLive } from "../lib/altengine.js";
import { provideOfficeQuestions } from "../lib/officeQuestions.js";
import { ago } from "../lib/duties.js";
import { officeRoomRow, outcomeNote } from "../lib/officeRooms.js";
import { activityByDuty } from "../lib/runners.js";
import { officeFeed, roleNames, waitingBehind } from "../lib/team.js";
import { useBoardReports } from "../lib/useBoardReports.js";

const props = defineProps({ projectId: { type: String, required: true } });
const projectId = computed(() => props.projectId);

/** Read the same working set as the Duties page, up to the office's drawing limit. */
const WORKING_SET = 200;
const DONE_PAGE = 6;
const DONE_MAX = 60;
/** Unread reports the In tray lists. */
const IN_TRAY = 8;
const DUTY_READ_TIMEOUT = 10000;
const LIVE_STATUSES = ["queued", "active", "needs_decision", "blocked", "failed"];

const board = ref(null);
const roles = ref([]);
const duties = ref([]);
const done = ref([]);
const doneCursor = ref(null);
const doneLoaded = ref(false);
const refreshingDuties = ref(false);
const loadingMore = ref(false);
const runners = ref([]);
const loading = ref(true);
const officeLoaded = computed(() => !loading.value && !!board.value && doneLoaded.value);
const error = ref("");
const dutyError = ref("");
const liveState = ref("connecting");
const truncated = ref(false);
const searchable = ref(false);
const finishedOpen = ref(false);
const searchBox = ref(null);
const notesOpen = ref(false);
const notesPanel = ref(null);
const notesButton = ref(null);
const isOwner = ref(false);
// The note being written outlives the panel it is written in.
const noteComposer = useNoteComposer(projectId);
const { query: searchQuery, searching, hits, reindexing, reindexed, error: searchError, run, clear, reindex, drop, patch } =
  useFinishedSearch(projectId);

function openFinished() {
  finishedOpen.value = true;
  run();
}

async function closeNotes() {
  notesOpen.value = false;
  await nextTick();
  notesButton.value?.focus();
}

async function closeFinished() {
  clear();
  finishedOpen.value = false;
  await nextTick();
  searchBox.value?.focus();
}

const pointer = computed(() => (board.value && board.value.roster) || null);
const names = computed(() => roleNames(roles.value));
const activity = computed(() => activityByDuty(runners.value));
/** The building holds one room: this board's, with its team. */
const rooms = computed(() => (board.value ? [{ project_id: props.projectId, name: board.value.name, roster: pointer.value && pointer.value.intake ? { intake: pointer.value.intake, roles: roles.value } : null }] : []));
const teamed = computed(() => !!(pointer.value && pointer.value.intake && roles.value.length));
const needsYou = computed(() => duties.value.filter((d) => d.status === "needs_decision").sort((a, b) => (a.updated_at || 0) - (b.updated_at || 0)));
provideOfficeQuestions(needsYou);
const recent = computed(() => done.value.slice(0, DONE_PAGE));
const byKey = computed(() => new Map([...duties.value, ...done.value].map((d) => [d.key, d])));
const blocked = computed(() => duties.value.filter((d) => d.status === "blocked").map((d) => officeRoomRow(d, { note: waitingBehind(d, byKey.value) })));
const failed = computed(() => duties.value.filter((d) => d.status === "failed").map((d) => officeRoomRow(d, { note: outcomeNote(d), noteTone: "fail" })));
// Keep display and cursor order aligned when a finished duty is edited.
const finished = computed(() => done.value.map((d) => officeRoomRow(d, { note: outcomeNote(d) })));
const feed = computed(() => officeFeed([...duties.value, ...recent.value], names.value).map((e) => ({
  key: e.key, projectId: props.projectId, dutyId: e.duty_id, title: e.title,
  note: `${e.text} · ${ago(e.at)}`, noteTone: e.sent_back ? "back" : "", board: null,
})));
/** This board's reports you have not read: the In tray, at the top of the details. */
const inTray = useBoardReports(board, { limit: IN_TRAY });
const inTrayRoom = ref(null);
async function readAllInTray() {
  if (await inTray.readAll()) await inTrayRoom.value?.focusEmpty();
}
const machinesOnline = computed(() => runners.value.filter((r) => r.online !== false).length);
const moreDone = computed(() => !!doneCursor.value && done.value.length < DONE_MAX);

const flat = (doc) => ({ ...doc.data, key: String(doc.key) });
const readDone = (projectId, limit, signal, cursor) => query("duties", {
  where: [
    { field: "project_id", op: "=", value: projectId },
    { field: "status", op: "=", value: "done" },
  ],
  order: [{ field: "updated_at", dir: "desc" }],
  limit,
  cursor,
}, { signal });

let dutyRead = 0;
let pendingAppend = null;

async function loadDuties() {
  const projectId = props.projectId;
  const read = ++dutyRead;
  refreshingDuties.value = true;
  try {
    // An append in flight belongs to the displayed depth, even if a live event arrives first.
    if (pendingAppend) await pendingAppend;
    if (read !== dutyRead) return;
    const limit = Math.min(DONE_MAX, Math.max(DONE_PAGE, done.value.length));
    const signal = AbortSignal.timeout(DUTY_READ_TIMEOUT);
    // A report finished, reopened or removed moves the duties, so the tray is read with them.
    const tray = inTray.load();
    const [live, finished] = await Promise.all([
      query("duties", {
        where: [
          { field: "project_id", op: "=", value: projectId },
          { field: "status", op: "in", value: LIVE_STATUSES },
        ],
        order: [{ field: "updated_at", dir: "desc" }],
        limit: WORKING_SET,
      }, { signal }),
      readDone(projectId, limit, signal),
    ]);
    if (read !== dutyRead) return;
    duties.value = (live.documents || []).map(flat);
    truncated.value = duties.value.length >= WORKING_SET;
    done.value = (finished.documents || []).map(flat);
    doneCursor.value = done.value.length === limit ? finished.cursor : null;
    doneLoaded.value = true;
    dutyError.value = "";
    await tray;
  } catch (err) {
    if (read === dutyRead) dutyError.value = err.message;
  } finally {
    if (read === dutyRead) refreshingDuties.value = false;
  }
}

function loadMoreDone() {
  if (!moreDone.value || refreshingDuties.value || pendingAppend) return;
  const limit = Math.min(DONE_PAGE, DONE_MAX - done.value.length);
  loadingMore.value = true;
  const request = readDone(props.projectId, limit, AbortSignal.timeout(DUTY_READ_TIMEOUT), doneCursor.value)
    .then((page) => {
      if (pendingAppend !== request) return;
      const rows = (page.documents || []).map(flat);
      const shown = new Set(done.value.map((d) => d.key));
      done.value = [...done.value, ...rows.filter((d) => !shown.has(d.key))];
      doneCursor.value = rows.length === limit ? page.cursor : null;
      dutyError.value = "";
    })
    .catch((err) => {
      if (pendingAppend === request) {
        dutyError.value = err.name === "TimeoutError" ? "The Out tray took too long to load. Try Show more again." : err.message;
      }
    })
    .finally(() => {
      if (pendingAppend === request) {
        pendingAppend = null;
        loadingMore.value = false;
      }
    });
  pendingAppend = request;
}

async function loadTeam() {
  if (!(pointer.value && pointer.value.intake)) return (roles.value = []);
  try {
    roles.value = (await api("/board/roster", { project_id: props.projectId })).roles || [];
  } catch {
    roles.value = [];
  }
}

let socket = null;
let dutyTimer = null;
let runnerTimer = null;

/** The board's next scheduled duty, for whoever is on call for it. Asked again every few minutes:
 *  a run that fires moves it on, and a schedule added in settings should show without a reload. */
const next = ref({});
async function loadNext() {
  try {
    next.value = (await api("/projects/upcoming", { project_ids: [props.projectId] })).next || {};
  } catch {
    // A DutyBoard too old to say: nobody is shown on call.
  }
}
const nextTimer = setInterval(loadNext, 3 * 60 * 1000);

async function open() {
  const projectId = props.projectId;
  loading.value = true;
  error.value = "";
  try {
    const res = await api("/board/open", { project_id: projectId });
    if (props.projectId !== projectId) return;
    board.value = res.project || null;
    isOwner.value = res.role === "owner";
    runners.value = res.runners || [];
    searchable.value = res.search === true;
    await Promise.all([loadTeam(), loadDuties(), loadNext()]);
    if (props.projectId === projectId) connect(res.live || null);
  } catch (err) {
    if (props.projectId === projectId) error.value = err.message;
  } finally {
    if (props.projectId === projectId) loading.value = false;
  }
}

function connect(mint) {
  if (socket) socket.close();
  socket = subscribeLive({ projectId: props.projectId, mint }, onEvent, (s) => (liveState.value = s));
}

function onEvent(frame) {
  const ev = frame && frame.data;
  if (!ev) return;
  if (ev.t === "runner") {
    if (runnerTimer) return;
    runnerTimer = setTimeout(async () => {
      runnerTimer = null;
      runners.value = (await api("/board/runners", { project_id: props.projectId }).catch(() => ({ runners: runners.value }))).runners || [];
    }, 1000);
    return;
  }
  if (ev.t === "board") {
    if (ev.what === "roster") api("/board/open", { project_id: props.projectId }).then((res) => ((board.value = res.project || board.value), loadTeam())).catch(() => {});
    return;
  }
  notesPanel.value?.refreshSoon();
  // A note moved or reviewed changes no duty the office draws.
  if (ev.t === "notes" || ev.status === "note") return;
  if (dutyTimer) return;
  dutyTimer = setTimeout(() => {
    dutyTimer = null;
    loadDuties();
  }, 400);
}

/** The live event for a local write is ignored, so update the results and read the rooms again. */
useDutyWrites({
  changed(duty) {
    patch(duty);
    loadDuties();
  },
  deleted(dutyId) {
    drop(dutyId);
    loadDuties();
  },
  answered: loadDuties,
});

watch(
  () => props.projectId,
  async () => {
    if (socket) socket.close();
    dutyRead++;
    pendingAppend = null;
    board.value = null;
    duties.value = [];
    done.value = [];
    doneCursor.value = null;
    doneLoaded.value = false;
    inTray.reset();
    loadingMore.value = false;
    dutyError.value = "";
    searchable.value = false;
    finishedOpen.value = false;
    notesOpen.value = false;
    isOwner.value = false;
    noteComposer.reset();
    await open();
  },
  { immediate: true },
);
onUnmounted(() => {
  dutyRead++;
  inTray.reset();
  pendingAppend = null;
  clearInterval(nextTimer);
  if (socket) socket.close();
  if (dutyTimer) clearTimeout(dutyTimer);
  if (runnerTimer) clearTimeout(runnerTimer);
});

const quick = ref(null);

// The duty read over the office — or the recurring duty the on-call desk is waiting for — kept in the
// address so Back closes it and a reload opens it again (see useDutyPanel).
const { readingDesk, openDesk, closeDesk, reading, readingSchedule, openDuty, openSchedule, closeDuty, closeSchedule } =
  useDutyPanel({ projectId });
const openHere = (dutyId) => openDuty({ projectId: props.projectId, dutyId });

// A report opened from the In tray is read, so the link that opened it can be gone by the time the
// panel closes, and focus falls to the page. It goes to the report that took the link's place instead.
watch(reading, async () => {
  await nextTick();
  if (document.activeElement === document.body) inTrayRoom.value?.focusOpened();
});
</script>

<template>
  <OfficeDisplay :show-floor="!loading && !!board" :error="error || dutyError" single>
    <template #header="{ enter }">
      <BoardNav :project-id="projectId" :name="board?.name" active="office" />
      <div class="row row--between">
        <div>
          <h1>{{ board ? board.name : projectId }} <span class="muted" style="font-weight: 500">— the office</span></h1>
          <p class="row small muted" style="margin: 0; gap: 0.6rem">
            <span class="livedot" :class="`livedot--${liveState}`" role="status">{{ liveState === "live" ? "Live" : liveState }}</span>
            <router-link v-if="runners.length" :to="{ name: 'settings', params: { projectId } }">{{ machinesOnline }} of {{ runners.length }} {{ runners.length === 1 ? "machine" : "machines" }} online</router-link>
            <span v-else>No machine works this board yet</span>
            <span v-if="teamed">{{ roles.length }} roles</span>
          </p>
        </div>
        <div class="row" :class="{ 'board-actions': searchable }">
          <FinishedSearchBox v-if="searchable" ref="searchBox" v-model="searchQuery" :searching="searching" @search="openFinished" />
          <button v-if="board" ref="notesButton" type="button" class="notes-button" aria-label="Notes" title="Notes" @click="notesOpen = true">
            <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" aria-hidden="true"><path d="M4 4h16v10l-6 6H4z" /><path d="M14 20v-6h6" /></svg>
          </button>
          <button v-if="officeLoaded" type="button" @click="enter">Full screen</button>
          <QuickDuty v-if="board" ref="quick" :boards="[{ project_id: projectId, name: board.name }]" @added="loadDuties" />
          <router-link class="btn" :to="{ name: 'board', params: { projectId } }">All duties</router-link>
        </div>
      </div>

      <p v-if="error || dutyError" class="notice notice--error" role="alert">{{ error || dutyError }}</p>
      <p v-if="loading" class="muted" role="status">Loading…</p>
      <template v-else-if="board">
        <p v-if="!teamed" class="notice">
          This board has no team, so there is one cubicle: each duty is worked start to finish by whichever agent claims it.
          <router-link :to="{ name: 'settings', params: { projectId }, query: { tab: 'team' } }">Give it a team</router-link>
          to see duties pass from role to role.
        </p>
        <p v-if="truncated" class="notice notice--warn">This board has more duties in its working set than the office draws. The most recently touched {{ WORKING_SET }} are shown.</p>
      </template>
    </template>
    <template #floor>
      <OfficeBuilding :boards="rooms" :duties="duties" :recent="recent" :next="next" :activity="activity" single @ask="openHere" @desk="({ key }) => openDesk(key)" @add="() => quick && quick.open(projectId)" />
    </template>
    <template #questions>
      <WaitingOnYou class="waiting-room" @open="openDuty" :duties="needsYou" :boards="{ [projectId]: rooms[0] || {} }" single @answered="loadDuties" />
    </template>
    <template #details>
      <BoardReports
        ref="inTrayRoom"
        class="in-tray"
        :reports="inTray.reports.value"
        :total="inTray.total.value"
        :error="inTray.error.value"
        :marking-all="inTray.markingAll.value"
        :mark-all-error="inTray.markAllError.value"
        @read-all="readAllInTray"
      />
      <OfficeRoom v-if="failed.length" title="Failed" :rows="failed" :shown="4" tone="fail" />
      <OfficeRoom v-if="blocked.length" title="Waiting room" :sub="`behind other work · ${blocked.length}`" :rows="blocked" :shown="4" />
      <OfficeRoom title="Across the floor" sub="latest handoffs" :rows="feed" :empty="teamed ? 'No duty has been handed on yet.' : 'Handoffs appear here once the board has a team.'" />
      <OfficeRoom v-if="doneLoaded" title="Out tray" sub="recently updated" :rows="finished" empty="Nothing finished yet." tone="done" :more="moreDone" :loading="loadingMore || (moreDone && refreshingDuties)" @more="loadMoreDone" />
    </template>
    <template #panels>
      <DeskDrawer
        v-if="readingDesk && officeLoaded"
        :key="readingDesk"
        :desk-key="readingDesk"
        :boards="rooms"
        :duties="duties"
        :activity="activity"
        :next="next"
        single
        @close="closeDesk"
        @answered="loadDuties"
        @open="openDuty"
        @schedule="openSchedule"
      />
      <SidePanel v-if="finishedOpen" label="Finished work" @close="closeFinished">
        <p v-if="searchError" class="notice notice--error" role="alert">{{ searchError }}</p>
        <p v-if="searching" class="muted" role="status">Searching…</p>
        <FinishedHits
          v-if="hits"
          :project-id="projectId"
          :query="searchQuery"
          :hits="hits"
          :reindexing="reindexing"
          :reindexed="reindexed"
          in-panel
          @clear="closeFinished"
          @reindex="reindex({ confirmWithSearch: true })"
        />
      </SidePanel>
      <NotesPanel v-if="notesOpen" ref="notesPanel" :project-id="projectId" :composer="noteComposer" :can-delete="isOwner" @close="closeNotes" />
      <template v-if="!readingDesk || officeLoaded">
        <DutyDrawer v-if="reading" :key="reading.dutyId" :project-id="projectId" :duty-id="reading.dutyId" @close="closeDuty" />
        <ScheduleDrawer v-else-if="readingSchedule" :key="readingSchedule.scheduleId" :project-id="projectId" :schedule-id="readingSchedule.scheduleId" @close="closeSchedule" @open="openDuty" />
      </template>
    </template>
  </OfficeDisplay>
</template>

<style scoped>
.notes-button { display: inline-flex; align-items: center; justify-content: center; }
.in-tray { border: 2px solid var(--border); border-radius: 4px; background: var(--surface); padding: 0.7rem 0.8rem; }
.waiting-room { border: 2px solid var(--warn); border-radius: 4px; background: var(--surface); padding: 0.7rem 0.8rem; min-width: 0; }
</style>
