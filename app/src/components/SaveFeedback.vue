<script setup>
import { nextTick, onMounted, onUnmounted, ref, watch } from "vue";

const props = defineProps({
  message: { type: String, default: "" },
  error: { type: String, default: "" },
  active: { type: Boolean, default: true },
  // Bumped for each new event, so the same words said twice are shown and announced twice.
  seq: { type: Number, default: 0 },
});
const text = ref("");
const failed = ref(false);
const container = ref(null);
let returnFocus = null;
let returnArea = null;

function focusScope() {
  // The app's toast sits directly in the page or a panel; the page's main region is its scope.
  return container.value?.closest('dialog, [role="tabpanel"], main') || document.getElementById("main");
}

function usableControl(target, scope) {
  return target instanceof HTMLElement && scope?.contains(target) && target.tabIndex >= 0
    && !target.matches(":disabled") && !target.closest("[inert], .save-feedback")
    && target.getClientRects().length > 0 && getComputedStyle(target).visibility !== "hidden";
}

function rememberFocus(event) {
  if (!usableControl(event.target, focusScope())) return;
  returnFocus = event.target;
  // The tab or dialog it is in: where focus goes back to if the action took the control away.
  returnArea = returnFocus.closest('dialog, [role="tabpanel"]');
}

// Remember the control before an asynchronous save disables it and focus falls to BODY.
onMounted(() => {
  if (typeof document === "undefined") return;
  rememberFocus({ target: document.activeElement });
  document.addEventListener("focusin", rememberFocus);
});
onUnmounted(() => {
  if (typeof document !== "undefined") document.removeEventListener("focusin", rememberFocus);
});

function dismiss() {
  if (typeof document !== "undefined" && container.value?.contains(document.activeElement)) {
    const page = focusScope();
    // A successful save can remove its form. Keep the fallback inside the current modal/page,
    // and in the tab or dialog the person was working in when it is still shown there.
    const first = (scope) => Array.from(
      scope?.querySelectorAll("button, a[href], input, select, textarea, [tabindex]") || [],
    ).find(control => usableControl(control, page));
    const area = returnArea?.isConnected && page?.contains(returnArea) ? returnArea : null;
    const target = usableControl(returnFocus, page) ? returnFocus : first(area) || first(page);
    target?.focus({ preventScroll: true });
  }
  stopTimer();
  hovered = false;
  text.value = "";
}

// It closes by itself, after long enough to read it (an error gets longer), or when clicked or on
// Escape. A pointer resting on it holds it open.
const SHOW_MS = 5000;
const SHOW_ERROR_MS = 10000;
let timer = null;
let hovered = false;
const stopTimer = () => { clearTimeout(timer); timer = null; };
function startTimer() {
  stopTimer();
  if (!text.value || hovered) return;
  const ms = Math.min(20000, Math.max(failed.value ? SHOW_ERROR_MS : SHOW_MS, text.value.length * 60));
  timer = setTimeout(dismiss, ms);
}
function hold() { hovered = true; stopTimer(); }
function release() { hovered = false; startTimer(); }
onUnmounted(stopTimer);

// Keep live regions mounted before inserting text, including identical repeat saves.
watch(() => [props.message, props.error, props.active, props.seq], async (_, __, onCleanup) => {
  let cancelled = false;
  onCleanup(() => { cancelled = true; });
  stopTimer();
  text.value = "";
  await nextTick();
  if (cancelled || !props.active) return;
  failed.value = !!props.error;
  text.value = props.error || props.message;
  hovered = false;
  startTimer();
}, { immediate: true });
</script>

<template>
  <div ref="container" class="save-feedback" :class="{ 'save-feedback--visible': text }" :title="text ? 'Click to dismiss' : undefined"
       @click="text && dismiss()" @keydown.esc.stop.prevent="dismiss" @pointerenter="hold" @pointerleave="release">
    <div class="notice" :class="{ 'notice--error': failed }">
      <!-- The live regions stay mounted so text put in them is announced; the role comes with the text,
           so an empty toast — the app's is on every page — is never counted as a status or an alert. -->
      <div aria-live="polite" aria-atomic="true" tabindex="-1" :role="text && !failed ? 'status' : undefined">{{ !failed ? text : '' }}</div>
      <div aria-live="assertive" aria-atomic="true" tabindex="-1" :role="text && failed ? 'alert' : undefined">{{ failed ? text : '' }}</div>
      <slot v-if="text && !failed" />
    </div>
  </div>
</template>

<style scoped>
.save-feedback {
  position: fixed;
  margin: 0;
  bottom: max(1.25rem, env(safe-area-inset-bottom));
  left: 50%;
  transform: translateX(-50%);
  width: max-content;
  max-width: min(32rem, calc(100vw - 2rem));
  z-index: 30;
  pointer-events: none;
}
.save-feedback:not(.save-feedback--visible) .notice { padding: 0; border: 0; }
.save-feedback--visible {
  pointer-events: auto;
  cursor: pointer;
  background: var(--surface);
  border-radius: 8px;
  box-shadow: var(--shadow);
  animation: save-feedback-in 0.15s ease-out;
}
.save-feedback--visible .notice {
  max-height: 40dvh;
  overflow-y: auto;
  overflow-wrap: anywhere;
}
@keyframes save-feedback-in {
  from { opacity: 0; translate: 0 0.5rem; }
}
@media (prefers-reduced-motion: reduce) {
  .save-feedback--visible { animation: none; }
}
</style>
