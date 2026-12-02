<script setup>
// One question an agent has put to you, answerable where you are: the question, the options it
// offered as buttons, and a box for an answer of your own. A suggestion waiting for approval is
// approved or rejected the same way. The same calls the duty's own page makes.
import { computed, nextTick, onUnmounted, ref, useId, watch } from "vue";
import { useRouter } from "vue-router";
import { api } from "../lib/altengine.js";
import { plainClick } from "../lib/clicks.js";
import { ago } from "../lib/duties.js";
import { markdown } from "../lib/markdown.js";
import { useOfficeQuestions } from "../lib/officeQuestions.js";
import { announceDutyWrite } from "../lib/useDutyPanel.js";

const props = defineProps({
  duty: { type: Object, required: true },
  // The board's name, where cards from several boards are shown together.
  board: { type: String, default: "" },
  // The role on the board's team that is waiting, when it has one.
  role: { type: String, default: "" },
  lazyOptions: { type: Boolean, default: false },
});
// `open` asks to read the whole duty where you are; the title is still a real link for a new tab.
const emit = defineEmits(["answered", "open"]);
const router = useRouter();
const href = computed(() => router.resolve({ name: "duty", params: { projectId: props.duty.project_id, dutyId: props.duty.key } }).href);
function openHere(event) {
  if (!plainClick(event)) return;
  event.preventDefault();
  emit("open", { projectId: props.duty.project_id, dutyId: props.duty.key });
}

const questions = useOfficeQuestions();
const entry = computed(() => questions.get(props.duty));
const details = computed(() => entry.value?.details);
const question = computed(() => details.value?.message || props.duty.last_question || "");
const options = computed(() => details.value?.options || []);
const answer = ref("");
const answerStatus = computed(() => questions.answerStatus(props.duty.key));
const error = ref("");
const box = ref(null);
const loadButton = ref(null);
const choices = ref(null);
const answerId = useId();
let mounted = true;
onUnmounted(() => { mounted = false; });

watch(() => [props.duty, props.lazyOptions], () => {
  if (!props.lazyOptions) questions.load(props.duty);
}, { immediate: true });

watch([() => props.duty.claimed_at, () => props.duty.resolved_at, () => props.duty.last_question], () => {
  answer.value = "";
  error.value = "";
});

watch(details, async (loaded) => {
  if (!loaded || document.activeElement !== loadButton.value) return;
  await nextTick();
  if (document.activeElement === document.body) (choices.value?.querySelector("button") || box.value)?.focus();
});

async function send(text, call = "resolve") {
  const duty = props.duty;
  const finish = questions.beginAnswer(duty);
  if (!finish) return;
  error.value = "";
  try {
    if (call === "reject") await api("/duty/cancel", { duty_id: duty.key, reason: text || "Suggestion rejected." });
    else await api("/duty/resolve", { duty_id: duty.key, resolution_text: text, ...(duty.approval_required ? { approve: true } : {}) });
  } catch (err) {
    finish(false);
    error.value = err.message;
    return;
  }
  finish(true);
  const result = { duty, rejected: call === "reject" };
  if (mounted) emit("answered", result);
  else announceDutyWrite("answered", result);
}
const approve = () => send(answer.value.trim() || "Approved. Proceed with the suggested duty.");
function submit() {
  if (props.duty.approval_required) approve();
  else if (answer.value.trim()) send(answer.value.trim());
}

/** Brought into view and ready to type in, when its cubicle was selected in the office. */
function focus() {
  if (!box.value) return;
  box.value.scrollIntoView({ block: "nearest", behavior: "smooth" });
  box.value.focus({ preventScroll: true });
}
defineExpose({ focus });
</script>

<template>
  <article class="ask">
    <header class="ask__head">
      <a class="ask__title" :href="href" @click="openHere">{{ duty.title }}</a>
      <span class="ask__meta">
        <span v-if="board" class="badge">{{ board }}</span>
        <span v-if="role">{{ role }}</span>
        <span>waiting {{ ago(duty.updated_at).replace(" ago", "") }}</span>
      </span>
    </header>
    <div class="md ask__q" v-html="markdown(question)"></div>

    <form class="stack ask__form" @submit.prevent="submit">
      <div v-if="duty.approval_required" class="row">
        <button class="primary" type="button" :disabled="!!answerStatus" @click="approve">{{ answer.trim() ? "Approve with answer" : "Approve duty" }}</button>
        <button type="button" :disabled="!!answerStatus" @click="send(answer.trim(), 'reject')">Reject suggestion</button>
      </div>
      <div v-else-if="options.length" ref="choices" class="options">
        <button v-for="opt in options" :key="opt" type="button" :disabled="!!answerStatus" @click="send(opt)">{{ opt }}</button>
      </div>
      <div v-else-if="lazyOptions && !details">
        <button ref="loadButton" type="button" class="link small" :aria-disabled="entry?.loading || undefined" @click="questions.load(duty)">
          {{ entry?.loading ? "Loading answer options…" : "Show answer options" }}
        </button>
        <p v-if="entry?.error" class="hint" role="alert">{{ entry.error }}</p>
      </div>
      <div class="row ask__own">
        <label class="sr-only" :for="answerId">{{ duty.approval_required ? "Answer or instructions (optional)" : "Your answer" }}</label>
        <textarea
          :id="answerId"
          ref="box"
          v-model="answer"
          rows="1"
          maxlength="4000"
          :placeholder="duty.approval_required ? 'Instructions with your approval (optional)' : options.length ? 'Or answer in your own words' : 'Your answer'"
          @keydown.enter.exact.prevent="submit"
        ></textarea>
        <button v-if="!duty.approval_required" class="primary" type="submit" :disabled="!!answerStatus || !answer.trim()">{{ answerStatus === "sending" ? "Sending…" : "Send" }}</button>
      </div>
      <p v-if="answerStatus === 'accepted'" class="hint" role="status">Response saved. Updating the Office…</p>
      <p v-if="error" class="notice notice--error small" role="alert" style="margin: 0">{{ error }}</p>
    </form>
  </article>
</template>

<style scoped>
.ask { border: 2px solid var(--warn); border-radius: 8px; background: var(--surface); padding: 0.7rem 0.8rem; min-width: 0; display: flex; flex-direction: column; gap: 0.4rem; }
.ask__head { display: flex; flex-wrap: wrap; align-items: baseline; gap: 0.2rem 0.6rem; }
.ask__title { font-weight: 650; color: var(--text); overflow-wrap: anywhere; }
.ask__meta { display: inline-flex; flex-wrap: wrap; gap: 0.5rem; align-items: baseline; font-size: 0.8rem; color: var(--text-dim); }
.ask__q { font-size: 0.92rem; }
.ask__form { gap: 0.45rem; }
.ask__own { flex-wrap: nowrap; align-items: flex-end; }
.ask__own textarea { flex: 1; min-width: 0; min-height: 2.4rem; resize: vertical; }
</style>
