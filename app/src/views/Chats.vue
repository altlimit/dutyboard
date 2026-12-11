<script setup>
// Chats with agents (docs/design/chats.md): your conversations with any agent on a machine you can use,
// outside any duty. The agent reads the boards the chat reaches and their files, and files duties when
// you ask; it changes no project itself.
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { useRouter } from "vue-router";
import { api, subscribeLive } from "../lib/altengine.js";
import { markdown } from "../lib/markdown.js";
import { useToast } from "../lib/toast.js";
import {
  chatAgents,
  chatMessages,
  chatState,
  deleteChat,
  getChat,
  listChats,
  optionLabel,
  renameChat,
  sendChat,
  startChat,
  stopChat,
} from "../lib/chats.js";

const props = defineProps({ chatId: { type: String, default: "" } });
const router = useRouter();
const { error, notice } = useToast();

const chats = ref([]);
const listError = ref("");
const chat = ref(null);
const messages = ref([]);
const olderCursor = ref(null);
const loadingChat = ref(false);
const activity = ref("");
const draft = ref("");
const sending = ref(false);
const now = ref(Date.now());
const transcript = ref(null);
const composer = ref(null);

// Starting a chat: the machines you can use, each with its agents and the boards a chat there reaches.
const machines = ref(null);
const machinesError = ref("");
const machineId = ref("");
const optionKey = ref("");
const machine = computed(() => (machines.value || []).find((m) => m.machine_id === machineId.value) || null);
const options = computed(() => (machine.value ? machine.value.options : []));
const optionOf = (o) => JSON.stringify([o.agent, o.model || "", o.effort || ""]);
const option = computed(() => options.value.find((o) => optionOf(o) === optionKey.value) || null);

const state = computed(() => (chat.value ? chatState(chat.value, now.value) : "idle"));
const busy = computed(() => state.value === "queued" || state.value === "running");
const someoneElses = computed(() => chat.value && chat.value.machine_owner_uid !== chat.value.owner_uid);

async function loadList() {
  try {
    chats.value = await listChats();
    listError.value = "";
  } catch (err) {
    listError.value = err.message || String(err);
  }
}

async function loadMachines() {
  machinesError.value = "";
  try {
    machines.value = (await chatAgents()).machines;
    const usable = machines.value.filter((m) => m.chats && m.options.length);
    if (!machine.value && usable.length) machineId.value = usable[0].machine_id;
  } catch (err) {
    machinesError.value = err.message || String(err);
  }
}

watch(options, (list) => {
  if (!list.some((o) => optionOf(o) === optionKey.value)) optionKey.value = list.length ? optionOf(list[0]) : "";
});

let read = 0;
async function loadChat({ scroll = true } = {}) {
  const id = props.chatId;
  const mine = ++read;
  if (!id) {
    chat.value = null;
    messages.value = [];
    return;
  }
  loadingChat.value = !chat.value || chat.value.key !== id;
  try {
    const [row, page] = await Promise.all([getChat(id), chatMessages(id)]);
    if (mine !== read) return;
    chat.value = row;
    messages.value = page.rows.slice().reverse();
    olderCursor.value = page.cursor;
    if (!busy.value) activity.value = "";
  } catch (err) {
    if (mine === read) error.value = err.message || String(err);
  } finally {
    if (mine === read) loadingChat.value = false;
  }
  if (scroll) {
    await nextTick();
    if (transcript.value) transcript.value.scrollTop = transcript.value.scrollHeight;
  }
}

async function loadOlder() {
  if (!olderCursor.value || !chat.value) return;
  const page = await chatMessages(chat.value.key, olderCursor.value);
  messages.value = [...page.rows.slice().reverse(), ...messages.value];
  olderCursor.value = page.cursor;
}

async function send() {
  const text = draft.value.trim();
  if (!text || sending.value) return;
  sending.value = true;
  error.value = notice.value = "";
  try {
    if (chat.value) {
      await sendChat(chat.value.key, text);
      draft.value = "";
      await loadChat();
    } else {
      if (!machine.value || !option.value) throw new Error("choose a machine and an agent first");
      const res = await startChat(machine.value.machine_id, option.value, text);
      draft.value = "";
      if (res.machine_online === false) notice.value = `${machine.value.name} is offline: it answers when it is back.`;
      await router.push({ name: "chat", params: { chatId: res.chat.chat_id } });
    }
    loadList();
  } catch (err) {
    error.value = err.message || String(err);
  } finally {
    sending.value = false;
  }
}

function onKey(e) {
  // Enter sends; Shift+Enter is a new line, as in most chat apps.
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    send();
  }
}

async function stop() {
  try {
    await stopChat(chat.value.key);
    await loadChat({ scroll: false });
  } catch (err) {
    error.value = err.message || String(err);
  }
}

async function rename() {
  const title = window.prompt("Rename this chat", chat.value.title || "");
  if (title == null || !title.trim()) return;
  try {
    await renameChat(chat.value.key, title.trim());
    await Promise.all([loadChat({ scroll: false }), loadList()]);
  } catch (err) {
    error.value = err.message || String(err);
  }
}

async function remove() {
  if (!window.confirm(`Delete "${chat.value.title || "this chat"}" and all its messages?`)) return;
  try {
    await deleteChat(chat.value.key);
    notice.value = "Chat deleted.";
    await router.push({ name: "chats" });
    loadList();
  } catch (err) {
    error.value = err.message || String(err);
  }
}

function newChat() {
  router.push({ name: "chats" });
}

// Replies and the agent's progress arrive on your own channel.
let live = null;
let ticker = null;
onMounted(() => {
  loadList();
  loadMachines();
  loadChat();
  live = subscribeLive({ mintWith: () => api("/live/me") }, (frame) => {
    const data = frame && frame.data;
    if (!data || !data.chat_id) return;
    if (data.t === "chat_activity") {
      if (chat.value && data.chat_id === chat.value.key) activity.value = data.line || "";
      return;
    }
    if (data.t !== "chat") return;
    loadList();
    if (chat.value && data.chat_id === chat.value.key) {
      if (data.status === "deleted") router.push({ name: "chats" });
      else loadChat();
    }
  });
  ticker = setInterval(() => (now.value = Date.now()), 30_000);
});
onBeforeUnmount(() => {
  if (live) live.close();
  clearInterval(ticker);
});

watch(
  () => props.chatId,
  async () => {
    activity.value = "";
    await loadChat();
    composer.value?.focus();
  },
);

const when = (at) => (at ? new Date(at).toLocaleString([], { dateStyle: "medium", timeStyle: "short" }) : "");
const preview = (c) => (c.last ? `${c.last.role === "user" ? "You: " : ""}${c.last.text}` : "");
</script>

<template>
  <div class="wrap wrap--full chats">
    <aside class="chats-list" aria-labelledby="chats-h">
      <div class="row row--between">
        <h1 id="chats-h" style="margin: 0">Chats</h1>
        <button type="button" class="primary" :disabled="!chatId" @click="newChat">New chat</button>
      </div>
      <p v-if="listError" class="notice notice--error">{{ listError }}</p>
      <ul class="chats-items">
        <li v-for="c in chats" :key="c.key">
          <router-link class="chats-item" :class="{ 'chats-item--open': c.key === chatId }" :to="{ name: 'chat', params: { chatId: c.key } }">
            <span class="chats-item-title">{{ c.title || "Untitled chat" }}</span>
            <span class="muted small chats-item-meta">
              {{ c.machine_name }} · {{ optionLabel(c.option || {}) }}
              <span v-if="chatState(c, now) === 'running' || chatState(c, now) === 'queued'" class="badge badge--active">answering</span>
            </span>
            <span class="muted small chats-item-last">{{ preview(c) }}</span>
          </router-link>
        </li>
      </ul>
      <p v-if="!chats.length && !listError" class="muted small">No chats yet.</p>
    </aside>

    <section class="chats-main" aria-live="polite">
      <!-- A new chat: where it runs, then the first message. -->
      <template v-if="!chatId">
        <div class="stack">
          <div>
            <h2 style="margin: 0">New chat</h2>
            <p class="muted" style="margin: 0.25rem 0 0">
              Ask an agent about your boards and their code. It reads, and files duties when you ask — any change to a
              project still goes through a duty.
            </p>
          </div>
          <p v-if="machinesError" class="notice notice--error">{{ machinesError }}</p>
          <p v-else-if="machines && !machines.length" class="empty">
            No machine to chat on: pair one on <router-link :to="{ name: 'runners' }">Machines</router-link>, or join a board a
            machine works.
          </p>
          <div v-else-if="machines" class="row chats-pick">
            <label class="field">
              <span>Machine</span>
              <select v-model="machineId">
                <option v-for="m in machines" :key="m.machine_id" :value="m.machine_id" :disabled="!m.chats || !m.options.length">
                  {{ m.name }}{{ m.mine ? " (yours)" : ` (${m.owner_name || "someone else"}'s)` }}{{ m.online === false ? " — offline" : "" }}{{ !m.chats ? " — update it to chat" : "" }}
                </option>
              </select>
            </label>
            <label class="field">
              <span>Agent</span>
              <select v-model="optionKey" :disabled="!options.length">
                <option v-for="o in options" :key="optionOf(o)" :value="optionOf(o)">{{ optionLabel(o) }}</option>
              </select>
            </label>
          </div>
          <p v-if="machine" class="muted small" style="margin: 0">
            Reaches {{ machine.boards.length }} board{{ machine.boards.length === 1 ? "" : "s" }}<template v-if="machine.boards.length">:
              {{ machine.boards.map((b) => b.name).join(", ") }}</template>.
            <template v-if="!machine.mine"> Runs on {{ machine.owner_name || "someone else" }}'s machine: its owner can read the conversation there.</template>
          </p>
        </div>
      </template>

      <template v-else-if="chat">
        <header class="row row--between chats-head">
          <div>
            <h2 style="margin: 0">{{ chat.title || "Untitled chat" }}</h2>
            <p class="muted small" style="margin: 0">
              {{ chat.machine_name }} · {{ optionLabel(chat.option || {}) }}
              <template v-if="someoneElses"> · {{ chat.machine_owner_name || "someone else" }}'s machine: its owner can read this conversation there</template>
            </p>
          </div>
          <div class="row">
            <button type="button" @click="rename">Rename</button>
            <button type="button" class="danger" @click="remove">Delete</button>
          </div>
        </header>

        <div ref="transcript" class="chats-transcript">
          <button v-if="olderCursor" type="button" class="link" @click="loadOlder">Earlier messages</button>
          <article v-for="m in messages" :key="m.key" class="chats-msg" :class="`chats-msg--${m.role}`">
            <div class="muted small">{{ m.role === "user" ? "You" : m.role === "agent" ? "Agent" : "Not answered" }} · {{ when(m.at) }}</div>
            <div v-if="m.role === 'agent'" class="md" v-html="markdown(m.text)"></div>
            <div v-else class="chats-plain">{{ m.text }}</div>
          </article>
          <p v-if="state === 'queued'" class="muted small">Waiting for {{ chat.machine_name }} to pick it up…</p>
          <p v-else-if="state === 'running'" class="muted small">
            Working<template v-if="chat.stopping"> — stopping</template>…<template v-if="activity"> {{ activity }}</template>
          </p>
          <p v-else-if="state === 'lapsed'" class="notice notice--warn">{{ chat.machine_name }} did not answer. Send it again when it is online.</p>
        </div>
      </template>

      <p v-else-if="loadingChat" class="muted">Loading…</p>
      <p v-else class="empty">This chat was not found.</p>

      <form v-if="!chatId || chat" class="chats-composer" @submit.prevent="send">
        <label class="sr-only" for="chat-draft">Message</label>
        <textarea
          id="chat-draft"
          ref="composer"
          v-model="draft"
          rows="3"
          :placeholder="chat ? 'Reply…' : 'What would you like to know?'"
          :disabled="sending"
          @keydown="onKey"
        ></textarea>
        <div class="row">
          <span class="muted small">Enter sends · Shift+Enter for a new line</span>
          <span class="spacer"></span>
          <button v-if="busy" type="button" @click="stop">Stop</button>
          <button type="submit" class="primary" :disabled="sending || busy || !draft.trim() || (!chat && !option)">Send</button>
        </div>
      </form>
    </section>
  </div>
</template>

<style scoped>
.chats {
  display: grid;
  grid-template-columns: minmax(14rem, 20rem) minmax(0, 1fr);
  gap: 1.25rem;
  align-items: start;
}
@media (max-width: 760px) {
  .chats { grid-template-columns: minmax(0, 1fr); }
}
.chats-list { display: grid; gap: 0.75rem; }
.chats-items { list-style: none; margin: 0; padding: 0; display: grid; gap: 0.35rem; }
.chats-item {
  display: grid;
  gap: 0.15rem;
  padding: 0.55rem 0.7rem;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--surface);
  color: var(--text);
  text-decoration: none;
}
.chats-item:hover { background: var(--surface-2); }
.chats-item--open { border-color: var(--accent); background: var(--accent-soft); }
.chats-item-title { font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.chats-item-last { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.chats-main {
  display: grid;
  gap: 0.9rem;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  padding: 1rem;
  min-width: 0;
}
.chats-pick .field { display: grid; gap: 0.25rem; margin-top: 0; }
.chats-transcript {
  display: grid;
  gap: 0.75rem;
  max-height: calc(100vh - var(--topbar-h) - 20rem);
  min-height: 12rem;
  overflow-y: auto;
  align-content: start;
}
.chats-msg { display: grid; gap: 0.25rem; padding: 0.6rem 0.8rem; border-radius: 8px; border: 1px solid var(--border); }
.chats-msg--user { background: var(--surface-2); margin-left: 15%; }
.chats-msg--agent { background: var(--surface); margin-right: 5%; }
.chats-msg--error { background: var(--warn-soft); border-left: 3px solid var(--warn); }
.chats-plain { white-space: pre-wrap; overflow-wrap: anywhere; }
.chats-composer { display: grid; gap: 0.5rem; }
.chats-composer textarea { width: 100%; resize: vertical; font: inherit; }
</style>
