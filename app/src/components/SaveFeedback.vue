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
  if (usableControl(event.target, focusScope())) returnFocus = event.target;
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
    const scope = focusScope();
    // A successful save can remove its form. Keep the fallback inside the current modal/page.
    const target = usableControl(returnFocus, scope) ? returnFocus : Array.from(
      scope?.querySelectorAll("button, a[href], input, select, textarea, [tabindex]") || [],
    ).find(control => usableControl(control, scope));
    target?.focus({ preventScroll: true });
  }
  text.value = "";
}

// Keep live regions mounted before inserting text, including identical repeat saves.
// There is no timeout: people can read at their own pace and dismiss when ready.
watch(() => [props.message, props.error, props.active, props.seq], async (_, __, onCleanup) => {
  let cancelled = false;
  onCleanup(() => { cancelled = true; });
  text.value = "";
  await nextTick();
  if (cancelled || !props.active) return;
  failed.value = !!props.error;
  text.value = props.error || props.message;
}, { immediate: true });
</script>

<template>
  <div ref="container" class="save-feedback" :class="{ 'save-feedback--visible': text }">
    <div class="notice" :class="{ 'notice--error': failed }">
      <!-- The live regions stay mounted so text put in them is announced; the role comes with the text,
           so an empty toast — the app's is on every page — is never counted as a status or an alert. -->
      <div aria-live="polite" aria-atomic="true" tabindex="-1" :role="text && !failed ? 'status' : undefined">{{ !failed ? text : '' }}</div>
      <div aria-live="assertive" aria-atomic="true" tabindex="-1" :role="text && failed ? 'alert' : undefined">{{ failed ? text : '' }}</div>
      <slot v-if="text && !failed" />
    </div>
    <button v-if="text" type="button" aria-label="Dismiss notification" @click="dismiss">✕</button>
  </div>
</template>

<style scoped>
.save-feedback {
  position: fixed;
  margin: 0;
  top: max(4.5rem, env(safe-area-inset-top));
  right: max(1rem, env(safe-area-inset-right));
  width: min(28rem, calc(100vw - 2rem));
  z-index: 30;
  pointer-events: none;
}
.save-feedback:not(.save-feedback--visible) .notice { padding: 0; border: 0; }
.save-feedback--visible {
  pointer-events: auto;
  background: var(--surface);
  border-radius: 8px;
  box-shadow: var(--shadow);
}
.save-feedback--visible .notice {
  padding-right: 3.5rem;
  max-height: 40dvh;
  overflow-y: auto;
  overflow-wrap: anywhere;
}
.save-feedback button { position: absolute; top: 0.25rem; right: 0.25rem; }
@media (max-width: 40rem) {
  .save-feedback { top: max(9.5rem, env(safe-area-inset-top)); }
}
dialog .save-feedback { top: max(4.5rem, env(safe-area-inset-top)); }
</style>
