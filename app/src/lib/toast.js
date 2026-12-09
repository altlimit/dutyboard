// The console's one toast: what an action did, or why it failed.
//
// It lives here, not in the component that ran the action, so it outlasts that component: a
// delete that closes its panel or a save that navigates still says how it went. App.vue draws
// it (SaveFeedback), inside the topmost open side panel when there is one — a modal dialog makes
// everything outside it inert and draws over it — and on the page otherwise.
import { computed, nextTick, onBeforeUnmount, reactive, ref, shallowReactive, watch } from "vue";

export const toast = reactive({ message: "", error: "", seq: 0, at: 0 });

function show(message, error) {
  toast.message = message;
  toast.error = error;
  toast.at = Date.now();
  // A repeat of the same words is a new event and is announced again.
  toast.seq++;
}

/** Say an action worked. Replaces any earlier message, error included. */
export const toastOk = (message) => show(String(message || ""), "");

/**
 * Move focus to what the toast says, for an action whose form went away with its success: there is
 * no control left where focus was. SaveFeedback puts the text in a tick after it changes.
 */
export async function focusToast() {
  for (let i = 0; i < 3; i++) await nextTick();
  const shown = [...document.querySelectorAll(".save-feedback--visible [aria-live]")].find((el) => el.textContent.trim());
  shown?.focus({ preventScroll: true });
}

/** Say an action failed. Takes an Error or its message. */
export const toastError = (err) => show("", String((err && err.message) || err || ""));

export const clearToast = () => {
  if (toast.message || toast.error) show("", "");
};

/**
 * `notice` and `error` refs for a view that already reports through two of its own: writing
 * one shows the toast (an empty string clears that half), reading one gives what is shown.
 */
export function useToast() {
  return {
    notice: computed({
      get: () => toast.message,
      set: (v) => (v ? toastOk(v) : toast.message && show("", toast.error)),
    }),
    error: computed({
      get: () => toast.error,
      set: (v) => (v ? toastError(v) : toast.error && show(toast.message, "")),
    }),
  };
}

// Open side panels, innermost last (SidePanel registers itself).
const panels = shallowReactive([]);
export const panelOpened = (el) => panels.push(el);
export function panelClosed(el) {
  const at = panels.indexOf(el);
  if (at >= 0) panels.splice(at, 1);
}
// Places a view asks for the toast to be drawn — beside its form, so Tab reaches it next — newest last.
const anchors = shallowReactive([]);
/** For a view that wants the toast beside its controls while it is mounted: bind the ref to an empty element. */
export function useToastAnchor() {
  const el = ref(null);
  const drop = (a) => {
    const at = anchors.indexOf(a);
    if (at >= 0) anchors.splice(at, 1);
  };
  // The element can come and go with the view's own state (a duty still loading has no form yet).
  watch(el, (now, was) => {
    if (was) drop(was);
    if (now) anchors.push(now);
  }, { flush: "post" });
  onBeforeUnmount(() => el.value && drop(el.value));
  return el;
}
/** Where the toast is drawn: a view's anchor in the innermost open panel (or on the page, with none
 *  open), else that panel, else the page. Outside the innermost panel it would be inert. */
export const toastTarget = computed(() => {
  const panel = panels[panels.length - 1] || null;
  const anchor = [...anchors].reverse().find((a) => (panel ? panel.contains(a) : !a.closest("dialog")));
  return anchor || panel || "body";
});

/** A toast older than this is from an earlier page; a newer one is the action that navigated. */
export const STALE_ON_NAVIGATION_MS = 4000;
export function clearStaleToast(now = Date.now()) {
  if (now - toast.at > STALE_ON_NAVIGATION_MS) clearToast();
}
