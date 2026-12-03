<script setup>
import { nextTick, onBeforeUnmount, onMounted, ref, watch, watchEffect } from "vue";
import { useRoute } from "vue-router";

defineProps({
  showFloor: Boolean,
  single: Boolean,
  error: String,
});

const route = useRoute();
const display = ref(null);
const scroll = ref(null);
const exitButton = ref(null);
const viewport = ref(null);
const floor = ref(null);
const active = ref(false);
const scale = ref(null);
let opener = null;

function enter(event) {
  opener = event.currentTarget;
  scale.value = null;
  active.value = true;
  // Ask within the button's user gesture.
  display.value.requestFullscreen?.().catch(() => {
    // The fixed, scrollable layout is already active if fullscreen is declined.
  });
  nextTick(() => {
    scroll.value.scrollTop = 0;
    exitButton.value.focus({ preventScroll: true });
  });
}

function exitNative() {
  if (document.fullscreenElement === display.value) {
    document.exitFullscreen().catch(() => {
      // The browser may already be in the process of leaving fullscreen.
    });
  }
}

function leave(restoreFocus = true) {
  if (!active.value) return;
  active.value = false;
  exitNative();
  const button = opener;
  opener = null;
  if (restoreFocus) nextTick(() => button.focus());
}

function fullscreenChanged() {
  if (document.fullscreenElement !== display.value) leave();
  // A native request may finish after the user has already left the in-page mode.
  else if (!active.value) exitNative();
}

function onKeydown(event) {
  if (!active.value || event.key !== "Escape") return;
  // A drawer handles its own Escape first, even when it is inside the fullscreen element.
  if (document.activeElement?.closest("dialog[open]")) return;
  event.preventDefault();
  leave();
}

onMounted(() => document.addEventListener("keydown", onKeydown));
onBeforeUnmount(() => {
  document.removeEventListener("keydown", onKeydown);
  leave(false);
});
watch(() => route.path, () => leave(false));

watchEffect((onCleanup) => {
  if (!active.value || !viewport.value || !floor.value) return;
  const space = viewport.value;
  const canvas = floor.value;
  const observer = new ResizeObserver(() => {
    // Transforms leave these layout sizes unchanged, so fitting never feeds back into measuring.
    const { width, height } = getComputedStyle(canvas);
    scale.value = Math.min(space.clientWidth / parseFloat(width), space.clientHeight / parseFloat(height));
  });
  observer.observe(space);
  observer.observe(canvas);
  onCleanup(() => observer.disconnect());
}, { flush: "post" });
</script>

<template>
  <div ref="display" class="wrap wrap--full stack office-display" :class="{ 'office-display--active': active }" @fullscreenchange.self="fullscreenChanged">
    <!-- The room's Add duty dialog can open in the top layer from this clipped, inert header. -->
    <div class="stack office-display__header" :inert="active">
      <slot name="header" :enter="enter" />
    </div>
    <div ref="scroll" v-if="showFloor" class="office-display__scroll">
      <div v-if="active" class="office-display__controls">
        <button ref="exitButton" type="button" @click="leave()">Exit full screen</button>
      </div>
      <div class="office-display__layout" :class="{ 'office-display__layout--single': single }">
        <section class="office-display__stage" aria-label="Office floor">
          <div ref="viewport" class="office-display__viewport">
            <div ref="floor" class="office-display__floor" :style="active ? { '--fit': scale } : null">
              <slot name="floor" />
            </div>
          </div>
        </section>
        <div class="office-display__below">
          <p v-if="active && error" class="notice notice--error" role="alert">{{ error }}</p>
          <slot name="questions" />
          <div v-show="!active" class="office-display__details"><slot name="details" /></div>
        </div>
      </div>
    </div>
    <slot name="panels" />
  </div>
</template>

<style scoped>
.office-display__layout, .office-display__below { display: grid; gap: 1rem; min-width: 0; }
.office-display__layout--single { align-items: start; }
.office-display__layout--single .office-display__below { gap: 0.75rem; }
.office-display__details { display: grid; gap: 0.75rem; min-width: 0; }
@media (min-width: 1001px) {
  .office-display__layout--single { grid-template-columns: minmax(0, 1fr) minmax(16rem, 22rem); }
}
.office-display__stage { min-width: 0; }

:global(#app:has(.office-display--active) > :not(main)) { display: none; }
:global(html:has(.office-display--active)) { overflow: hidden; }
.office-display--active {
  --office-controls-height: 3.5rem;
  position: fixed;
  inset: 0;
  z-index: 10;
  display: block;
  margin: 0;
  padding: 0;
  background: var(--bg);
}
.office-display--active .office-display__scroll {
  height: 100%;
  overflow: auto;
  overscroll-behavior: contain;
  scroll-padding-top: var(--office-controls-height);
}
.office-display--active > * + * { margin-top: 0; }
.office-display--active .office-display__header { position: absolute; inset: 0 0 auto; height: 0; overflow: clip; }
.office-display__controls {
  position: sticky;
  top: 0;
  z-index: 1;
  display: flex;
  align-items: center;
  justify-content: flex-end;
  height: var(--office-controls-height);
  padding-inline: var(--gutter);
  background: var(--bg);
}
.office-display--active .office-display__layout { display: block; }
.office-display--active .office-display__stage {
  display: grid;
  height: calc(100dvh - var(--office-controls-height));
  padding: 0 var(--gutter) var(--gutter);
}
.office-display--active .office-display__viewport { position: relative; overflow: clip; }
.office-display--active .office-display__floor {
  position: absolute;
  top: 50%;
  left: 50%;
  width: clamp(48rem, 100%, 90rem);
  transform: translate(-50%, -50%) scale(var(--fit, 1));
}
.office-display--active .office-display__layout--single .office-display__floor { max-width: 60rem; }
.office-display--active .office-display__below { padding: var(--gutter) var(--gutter) 4rem; }
</style>
