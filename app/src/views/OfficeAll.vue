<script setup>
// Every board at once, as one office building: a room of cubicles per board — a desk per role on its
// team — and a breakroom they share. Whoever has nothing in hand is in the breakroom; a duty crosses
// the floor as it is handed on. What waits on you is answered under the building, the reports you have
// not read are listed below it, and any duty, or the recurring duty a desk is on call for, opens in a
// panel over it.
import { computed, nextTick, onUnmounted, ref, watch } from "vue";
import { api, getDocs, query, subscribeLive } from "../lib/altengine.js";
import { isQuiet, runsByDuty } from "../lib/boards.js";
import { officeRoomRow, outcomeNote } from "../lib/officeRooms.js";
import { boardColor, waitingBehind } from "../lib/team.js";
import { provideOfficeQuestions } from "../lib/officeQuestions.js";
import { useBoards } from "../lib/useBoards.js";
import { useDutyPanel, useDutyWrites } from "../lib/useDutyPanel.js";
import { unreadReports, unreadTotal, useReportsRead, useUnreadAfterReads } from "../lib/reports.js";
import OfficeBuilding from "../components/OfficeBuilding.vue";
import OfficeDisplay from "../components/OfficeDisplay.vue";
import OfficeRoom from "../components/OfficeRoom.vue";
import WaitingOnYou from "../components/WaitingOnYou.vue";
import UnreadReports from "../components/UnreadReports.vue";
import QuickDuty from "../components/QuickDuty.vue";
import DeskDrawer from "../components/DeskDrawer.vue";
import DutyDrawer from "../components/DutyDrawer.vue";
import ScheduleDrawer from "../components/ScheduleDrawer.vue";

const { all, nameOf, loading, error, counts, unread, unreadError, runners, upcoming, loadRunners, loadStatus, loadUnread } = useBoards({
  onRefresh: () => loadOffice(),
});

/** Rooms the building draws. Past this a person has a campus, and the busiest boards get the rooms. */
const MAX_ROOMS = 24;
/** Boards one live token watches; the server holds it to the same. */
const MAX_LIVE = 40;
/** Duties read per working-set status, across every board. */
const PER_STATUS = 200;
const PROJECT_BATCH = 100;
const DUTY_READ_TIMEOUT = 10000;

const showQuiet = ref(false);
const rosters = ref({});
const officeDuties = ref([]);
/** Duties finished lately: one that leaves a desk is shown as done, not just gone. */
const officeDone = ref([]);
const extraBoardNames = ref(new Map());
const officeLoaded = ref(false);
const officeError = ref("");
const deskReady = computed(() => !loading.value && (all.value.length ? officeLoaded.value : !error.value));
const liveState = ref("");

/**
 * Yours then shared, in the order the list of boards comes in — not by activity, which would move
 * the rooms around while you watch. Quiet ones only when asked for.
 */
const officeBoards = computed(() => {
  const ordered = all.value;
  const shown = counts.value && !showQuiet.value ? ordered.filter((b) => !isQuiet(b, counts.value)) : ordered;
  return shown.slice(0, MAX_ROOMS).map((b) => ({ ...b, roster: rosters.value[b.project_id] || null }));
});
const hiddenQuiet = computed(() => (counts.value && !showQuiet.value ? all.value.filter((b) => isQuiet(b, counts.value)).length : 0));
const activity = computed(() => runsByDuty(runners.value));
/** Questions waiting on you, answered under the building; a "?" in it brings one here. */
const asking = computed(() => officeDuties.value.filter((d) => d.status === "needs_decision").sort((a, b) => (a.updated_at || 0) - (b.updated_at || 0)));
provideOfficeQuestions(asking);
const boardsById = computed(() => Object.fromEntries(officeBoards.value.map((b) => [b.project_id, b])));
const listedBoardNames = computed(() => new Map(all.value.map((board) => [board.project_id, board.name])));
const roomTag = (id) => ({ name: listedBoardNames.value.get(id) || extraBoardNames.value.get(id) || "Board unavailable", color: boardColor(id) });
const byKey = computed(() => new Map([...officeDuties.value, ...officeDone.value].map((d) => [d.key, d])));
const blocked = computed(() => officeDuties.value.filter((d) => d.status === "blocked").map((d) => officeRoomRow(d, {
  note: waitingBehind(d, byKey.value), board: roomTag(d.project_id),
})));
const failed = computed(() => officeDuties.value.filter((d) => d.status === "failed").map((d) => officeRoomRow(d, {
  note: outcomeNote(d), noteTone: "fail", board: roomTag(d.project_id),
})));
const finished = computed(() => officeDone.value.map((d) => officeRoomRow(d, {
  note: outcomeNote(d), board: roomTag(d.project_id),
})));
const quick = ref(null);

// A duty, or a recurring duty from the desk on call for it, read over the office — kept in the
// address with the board it is `on` (see useDutyPanel).
const { readingDesk, openDesk, closeDesk, reading, readingSchedule, openDuty, openSchedule, closeDuty, closeSchedule } = useDutyPanel();
/** The room plate's "?": open its duty over the office, where it can be answered. */
function openAsking(key) {
  const d = asking.value.find((x) => x.key === key);
  if (d) openDuty({ projectId: d.project_id, dutyId: d.key });
}

const rowsOf = (res) => (res.documents || []).map((d) => ({ ...d.data, key: String(d.key) }));

async function readMissingBoardNames(rows, signal) {
  const ids = [...new Set(rows.map((duty) => duty.project_id))].filter((id) => !listedBoardNames.value.has(id));
  const batches = [];
  for (let start = 0; start < ids.length; start += PROJECT_BATCH) {
    batches.push(getDocs("projects", ids.slice(start, start + PROJECT_BATCH), { signal }));
  }
  const pages = await Promise.all(batches);
  return new Map(pages.flatMap((page) => (page.documents || []).map((doc) => [doc.key, doc.data.name])));
}

/** Each status uses the same indexed read as the dashboard. */
async function loadOfficeDuties() {
  const signal = AbortSignal.timeout(DUTY_READ_TIMEOUT);
  const read = (status, dir, limit = PER_STATUS) => query("duties", {
    where: [{ field: "status", op: "=", value: status }],
    order: [{ field: "updated_at", dir }],
    limit,
  }, { signal }).then(rowsOf);
  const [active, queued, asks, blocked, failed, done] = await Promise.all([
    read("active", "desc"),
    read("queued", "desc"),
    read("needs_decision", "asc"),
    read("blocked", "desc"),
    read("failed", "desc"),
    read("done", "desc", 30),
  ]);
  const boardNames = await readMissingBoardNames([...blocked, ...failed, ...done], signal);
  return { duties: [...active, ...queued, ...asks, ...blocked, ...failed], done, boardNames };
}

async function readRosters() {
  const ids = all.value.map((b) => b.project_id);
  if (!ids.length) return {};
  try {
    return (await api("/projects/rosters", { project_ids: ids })).rosters || {};
  } catch {
    // A DutyBoard from before teams: every board is drawn with one agent's cubicle.
    return {};
  }
}

/** Reports finished on your boards that you have not opened, newest first; null until first read. */
const reports = ref(null);
const reportsError = ref("");
const REPORTS_SHOWN = 8;
let reportsRead = 0;
// Less what was read here since the count, until it is counted again.
const { counted: unreadNow, heard } = useUnreadAfterReads(unread, reports);
const unreadCount = computed(() => unreadTotal(unreadNow.value));
const unreadList = ref(null);

/** The list, read again each time the counts are, as on the Dashboard: it asks only the boards they
 *  say have any. */
async function loadReports() {
  if (loading.value || !unread.value) return;
  const read = ++reportsRead;
  try {
    const rows = await unreadReports({ limit: REPORTS_SHOWN, boards: all.value, unread: unread.value });
    if (read !== reportsRead) return;
    reports.value = rows;
    reportsError.value = "";
  } catch (err) {
    if (read === reportsRead) reportsError.value = err.message;
  }
}
watch([unread, loading], loadReports);
// A report read anywhere in this tab, in the panel or with a button, is counted again, and the list
// follows the count.
useReportsRead({
  changed(read) {
    heard(read);
    loadUnread();
  },
});

// A report opened in the panel is read, so the link that opened it can be gone by the time the panel
// closes, and focus falls to the page. It goes to the report that took the link's place instead.
watch(reading, async () => {
  await nextTick();
  if (document.activeElement === document.body) unreadList.value?.focusOpened();
});

let officeRead = 0;
async function loadOffice() {
  const read = ++officeRead;
  try {
    const [snapshot, initialRosters] = await Promise.all([loadOfficeDuties(), officeLoaded.value ? null : readRosters()]);
    if (read !== officeRead) return;
    // A duty that moved and the record of where it went must come from the same refresh.
    officeDuties.value = snapshot.duties;
    officeDone.value = snapshot.done;
    extraBoardNames.value = snapshot.boardNames;
    if (initialRosters) rosters.value = initialRosters;
    officeLoaded.value = true;
    officeError.value = "";
  } catch (err) {
    if (read === officeRead) officeError.value = err.message;
  }
}

// Live, while the office is open: one socket for the boards it draws. A duty that moves re-reads the
// floor; a machine that reports re-reads the machines; a team that changed re-reads the teams.
let socket = null;
let dutyTimer = null;
let runnerTimer = null;
function onEvent(frame) {
  const ev = frame && frame.data;
  if (!ev) return;
  if (ev.t === "runner") {
    if (!runnerTimer) runnerTimer = setTimeout(() => ((runnerTimer = null), loadRunners()), 1500);
    return;
  }
  if (ev.t === "board") {
    if (ev.what === "roster") readRosters().then((next) => (rosters.value = next));
    return;
  }
  if (ev.t === "notes") return;
  // A duty finished as a report, reopened or removed changes what is unread, so the unread reports are
  // counted again with the duties. Everything else that reads the duties again counts them already.
  if (!dutyTimer) dutyTimer = setTimeout(() => ((dutyTimer = null), loadOffice(), loadUnread()), 500);
}
/** A duty deleted or changed in the panel. Its live event is this tab's echo and never arrives, so read again here. */
function rereadDuties() {
  return Promise.all([loadStatus(), loadOffice()]);
}
useDutyWrites({ changed: rereadDuties, deleted: rereadDuties, answered: rereadDuties });
function watchLive() {
  if (socket) socket.close();
  socket = null;
  const ids = officeBoards.value.map((b) => b.project_id).slice(0, MAX_LIVE);
  if (!ids.length) return;
  socket = subscribeLive({ mintWith: () => api("/live/boards", { project_ids: ids }) }, onEvent, (s) => (liveState.value = s));
}

const liveKey = computed(() => officeBoards.value.map((b) => b.project_id).join(","));
watch(() => all.value.length, (n) => n && loadOffice(), { immediate: true });
watch(liveKey, watchLive);
onUnmounted(() => {
  officeRead++;
  if (socket) socket.close();
  clearTimeout(dutyTimer);
  clearTimeout(runnerTimer);
});
</script>

<template>
  <OfficeDisplay :show-floor="!loading && !!all.length && officeLoaded" :error="error || officeError">
    <template #header="{ enter }">
      <div>
        <h1>Office</h1>
        <p class="muted small" style="margin: 0">Each board is a room of cubicles, one per role. Whoever has nothing in hand is in the breakroom.</p>
      </div>

      <p v-if="error || officeError" class="notice notice--error" role="alert">{{ error || officeError }}</p>
      <p v-if="loading" class="muted" role="status">Loading…</p>
      <p v-else-if="!all.length" class="empty">No boards yet, so the building is empty. Create one, then put it on a machine.</p>
      <template v-else>
        <div class="row row--between">
          <p class="row small muted" style="margin: 0; gap: 0.6rem">
            <span v-if="liveState" class="livedot" :class="`livedot--${liveState}`" role="status">{{ liveState === "live" ? "Live" : liveState }}</span>
            <span>{{ officeBoards.length }} {{ officeBoards.length === 1 ? "room" : "rooms" }}</span>
            <button v-if="hiddenQuiet" type="button" class="link small" @click="showQuiet = true">Show {{ hiddenQuiet }} quiet {{ hiddenQuiet === 1 ? "board" : "boards" }}</button>
            <button v-else-if="showQuiet" type="button" class="link small" @click="showQuiet = false">Hide quiet boards</button>
          </p>
          <div class="row">
            <button v-if="officeLoaded" type="button" @click="enter">Full screen</button>
            <QuickDuty ref="quick" :boards="officeBoards" @added="rereadDuties" />
          </div>
        </div>
        <p v-if="!officeLoaded" class="muted" role="status">Opening the office…</p>
      </template>
    </template>
    <template #floor>
      <OfficeBuilding
        :boards="officeBoards"
        :duties="officeDuties"
        :recent="officeDone"
        :next="upcoming ? upcoming.next : {}"
        :activity="activity"
        @ask="openAsking"
        @add="(id) => quick && quick.open(id)"
        @desk="({ key }) => openDesk(key)"
      />
    </template>
    <template #questions>
      <WaitingOnYou :duties="asking" :boards="boardsById" @answered="rereadDuties" @open="openDuty" />
      <section v-if="reports || reportsError || unreadError" aria-labelledby="reports-h" class="office-reports">
        <h2 id="reports-h" class="office-reports__h">
          Unread reports <span v-if="unreadCount" class="badge badge--done">{{ unreadCount }}</span>
        </h2>
        <UnreadReports ref="unreadList" :reports="reports" :name-of="nameOf" :error="reportsError || unreadError" />
      </section>
    </template>
    <template #details>
      <div class="office-rooms">
        <OfficeRoom v-if="failed.length" title="Failed" :rows="failed" :shown="4" tone="fail" />
        <OfficeRoom v-if="blocked.length" title="Waiting room" :sub="`behind other work · ${blocked.length}`" :rows="blocked" :shown="4" />
        <OfficeRoom title="Out tray" sub="recently updated" :rows="finished" :shown="8" empty="Nothing finished yet." tone="done" />
      </div>
    </template>
    <template #panels>
      <DeskDrawer
        v-if="readingDesk && deskReady"
        :key="readingDesk"
        :desk-key="readingDesk"
        :boards="officeBoards"
        :duties="officeDuties"
        :activity="activity"
        :next="upcoming ? upcoming.next : {}"
        @close="closeDesk"
        @answered="rereadDuties"
        @open="openDuty"
        @schedule="openSchedule"
      />
      <template v-if="deskReady && all.length">
        <DutyDrawer v-if="reading" :key="reading.dutyId" :project-id="reading.projectId" :duty-id="reading.dutyId" @close="closeDuty" />
        <ScheduleDrawer v-else-if="readingSchedule" :key="readingSchedule.scheduleId" :project-id="readingSchedule.projectId" :schedule-id="readingSchedule.scheduleId" @close="closeSchedule" @open="openDuty" />
      </template>
    </template>
  </OfficeDisplay>
</template>

<style scoped>
.office-reports__h { margin: 0 0 0.25rem; font-size: 1.05rem; }
.office-rooms { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(100%, 18rem), 1fr)); align-items: start; gap: 0.75rem; }
</style>
