// A desk, duty, or recurring duty read in a panel that slides in over the page, kept in the address:
// `duty` (and the board it is `on`, on a page that shows several) — so Back closes it, and a reload
// or a shared link opens it again.
//
// A page uses it by calling `useDutyPanel()` and drawing `DutyDrawer` / `ScheduleDrawer` from what it
// answers. Anything below the page that links to a duty — a card, a search hit — gets `openDuty`
// through `provide`, so it can open in the panel on a plain click and still open its own page on a
// middle click or with a key held.
import { computed, inject, onUnmounted, provide, unref } from "vue";
import { useRoute, useRouter } from "vue-router";
import { plainClick } from "./clicks.js";

const KEY = "openDuty";

/**
 * `projectId` is the page's own board, when it has one; a page of many boards leaves it out and the
 * board travels in the address as `on`. `enabled` turns the panel off (the Boards page's list view).
 */
export function useDutyPanel({ projectId = null, enabled = () => true } = {}) {
  const route = useRoute();
  const router = useRouter();
  const boardOf = () => String(route.query.on || unref(projectId) || "");

  const readingDesk = computed(() => typeof route.query.desk === "string" && route.query.desk ? route.query.desk : null);
  const reading = computed(() => (enabled() && route.query.duty && boardOf() ? { projectId: boardOf(), dutyId: String(route.query.duty) } : null));
  const readingSchedule = computed(() =>
    enabled() && route.query.schedule && boardOf() ? { projectId: boardOf(), scheduleId: String(route.query.schedule) } : null,
  );
  const on = (id) => (unref(projectId) && id === unref(projectId) ? undefined : id);

  function openDesk(key) {
    router.push({ query: { ...route.query, desk: key } });
  }
  function closeDesk() {
    const { desk, duty, schedule, on: _on, ...rest } = route.query;
    router.replace({ query: rest });
  }
  function openChild(query) {
    // The upper panel occupies one history entry above the desk, even when it opens another duty.
    if (readingDesk.value && (route.query.duty || route.query.schedule)) {
      router.replace({ query });
    } else {
      router.push({ query });
    }
  }
  function openDuty({ projectId: id, dutyId }) {
    const { schedule, ...rest } = route.query;
    openChild({ ...rest, duty: dutyId, on: on(id) });
  }
  function openSchedule({ projectId: id, scheduleId }) {
    const { duty, ...rest } = route.query;
    openChild({ ...rest, schedule: scheduleId, on: on(id) });
  }
  function resolvedAddress({ path, query, hash }) {
    const orderedQuery = Object.fromEntries(Object.keys(query).sort().map((key) => [key, query[key]]));
    return router.resolve({ path, query: orderedQuery, hash }).fullPath;
  }
  function close() {
    const { duty, schedule, on: _on, ...rest } = route.query;
    const target = { path: route.path, query: rest, hash: route.hash };
    const previous = router.options.history.state.back;
    // Step back only when that entry is the desk we would show anyway. A bookmark may have
    // arrived from an unrelated page, so close its upper panel in place.
    if (readingDesk.value && typeof previous === "string" && resolvedAddress(router.resolve(previous)) === resolvedAddress(target)) {
      router.back();
    } else {
      router.replace(target);
    }
  }
  provide(KEY, openDuty);
  return { readingDesk, openDesk, closeDesk, reading, readingSchedule, openDuty, openSchedule, closeDuty: close, closeSchedule: close };
}

/**
 * What was written in a panel, for the page behind it. A write's own live event is this tab's echo,
 * which subscribeLive ignores, so the page would not hear of it otherwise. Not an emit from the panel:
 * a panel closed while its write is under way is unmounted by the time the write lands, and Vue drops
 * an unmounted component's emits — the page must still hear of it.
 */
const listeners = new Set();

/** Said by the duty panel once a write lands: `changed` with the duty as re-read, `deleted` with its id. */
export function announceDutyWrite(kind, payload) {
  for (const listener of listeners) listener(kind, payload);
}

/** For a page that draws the duty panel: hear what was written in it while the page is mounted. */
export function useDutyWrites({ changed, deleted, answered }) {
  const listener = (kind, payload) => {
    if (kind === "changed" && changed) changed(payload);
    if (kind === "deleted" && deleted) deleted(payload);
    if (kind === "answered" && answered) answered(payload);
  };
  listeners.add(listener);
  onUnmounted(() => listeners.delete(listener));
}

/**
 * For a link to a duty somewhere under a page that opens duties in a panel: a click handler that
 * opens it there on a plain click. Anything else — a middle click, a key held, no such page above —
 * goes to `navigate`, the router link's own (a `custom` router-link's slot gives it), which leaves a
 * modified click to the browser.
 */
export function useOpenDuty() {
  const open = inject(KEY, null);
  return (event, projectId, dutyId, navigate) => {
    if (open && plainClick(event)) {
      event.preventDefault();
      open({ projectId, dutyId });
    } else if (navigate) {
      navigate(event);
    }
  };
}
