import { onMounted, onUnmounted, readonly, ref } from "vue";

// All visible cards share one clock and make no server reads to refresh labels.
const now = ref(Date.now());
let users = 0;
let timer;

export function useClock() {
  onMounted(() => {
    if (users++ === 0) {
      now.value = Date.now();
      timer = setInterval(() => { now.value = Date.now(); }, 1000);
    }
  });
  onUnmounted(() => {
    if (--users === 0) {
      clearInterval(timer);
      timer = undefined;
    }
  });
  return readonly(now);
}
