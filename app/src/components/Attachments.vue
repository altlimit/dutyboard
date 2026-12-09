<script setup>
// Files on a duty: pick, upload, look at, remove.
//
// The bytes go straight from this page to storage. `/duty/attach` decides whether they may
// and how big, and answers with a URL to PUT to — nothing passes through the function,
// which is what makes a video attachment possible rather than a 413.
//
// Only images and video are rendered inline. Anything else is a link, deliberately: the
// download URL points at a storage origin, and inlining arbitrary content from one is how
// an attachment stops being an attachment.

import { computed, onUnmounted, reactive, ref, watch } from "vue";
import { api, putSigned } from "../lib/altengine.js";
import { ago } from "../lib/duties.js";
import { pastedFiles } from "../lib/paste.js";
import { user } from "../lib/session.js";
import { toastOk } from "../lib/toast.js";

const props = defineProps({
  dutyId: { type: String, required: true },
  items: { type: Array, default: () => [] },
  busy: { type: Boolean, default: false },
  // While true, a screenshot or file pasted anywhere on the page is uploaded here.
  acceptPaste: { type: Boolean, default: false },
  // `@changed`: re-read the files. Awaited, so a finished upload stays on screen as one, and a removed
  // file as removing, until the list it is read into shows the change.
  onChanged: { type: Function, default: undefined },
});

const input = ref(null);
const uploads = ref([]); // [{ id, name, pct, done }]
let uploadIds = 0;
const errors = ref([]); // one line per file that failed, so a later upload cannot hide an earlier failure
const removing = ref(null); // the attachment id being removed

const isImage = (a) => (a.content_type || "").startsWith("image/");
const isVideo = (a) => (a.content_type || "").startsWith("video/");
const busyNow = computed(() => uploads.value.length > 0 || removing.value !== null);

function human(bytes) {
  if (!bytes && bytes !== 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1048576) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1048576).toFixed(1)} MB`;
}

async function pick(event) {
  const files = [...(event.target.files || [])];
  event.target.value = ""; // so the same file can be chosen twice in a row
  await uploadAll(files);
}

async function onPaste(event) {
  if (props.busy || busyNow.value) return;
  await uploadAll(pastedFiles(event));
}

async function uploadAll(files) {
  if (!files.length) return;
  errors.value = [];
  const done = [];
  for (const file of files) {
    const entry = await upload(file);
    if (entry) done.push(entry);
  }
  try {
    if (done.length) await props.onChanged?.();
  } finally {
    uploads.value = uploads.value.filter((u) => !done.includes(u));
  }
}

watch(
  () => props.acceptPaste,
  (on) => (on ? document.addEventListener("paste", onPaste) : document.removeEventListener("paste", onPaste)),
  { immediate: true },
);
onUnmounted(() => document.removeEventListener("paste", onPaste));

/** One file up. The finished one is returned and its row kept until the list is read again. */
async function upload(file) {
  const entry = reactive({ id: ++uploadIds, name: file.name, pct: 0, done: false });
  uploads.value = [...uploads.value, entry];
  try {
    const minted = await api("/duty/attach", {
      duty_id: props.dutyId,
      name: file.name,
      size: file.size,
      content_type: file.type || "application/octet-stream",
    });
    await putSigned(minted.upload_url, minted.required_headers, file, (pct) => (entry.pct = pct));
    entry.pct = 100;
    entry.done = true;
    return entry;
  } catch (err) {
    // The row exists but the bytes did not arrive. It shows as pending and is swept an
    // hour later, so the failure here is worth reporting and not worth cleaning up by hand.
    errors.value = [...errors.value, `${file.name}: ${err.message}`];
    uploads.value = uploads.value.filter((u) => u !== entry);
    return null;
  }
}

async function remove(a) {
  if (!confirm(`Remove "${a.name}"? The file is deleted, not just unlinked.`)) return;
  errors.value = [];
  removing.value = a.id;
  try {
    await api("/duty/attachment/delete", { attachment_id: a.id });
    await props.onChanged?.();
    toastOk(`Removed “${a.name}”.`);
  } catch (err) {
    errors.value = [`${a.name}: ${err.message}`];
  } finally {
    removing.value = null;
  }
}
</script>

<template>
  <section class="panel stack" aria-labelledby="att-h">
    <div class="panel__head">
      <h2 id="att-h">Files</h2>
      <div>
        <input
          ref="input"
          id="att-input"
          class="sr-only"
          type="file"
          multiple
          :disabled="busy || busyNow"
          @change="pick"
        />
        <label class="btn" for="att-input" :aria-disabled="busy || busyNow">
          {{ uploads.length ? "Uploading…" : "Add files" }}
        </label>
      </div>
    </div>

    <div v-if="errors.length" class="notice notice--error" role="alert" style="margin: 0">
      <template v-if="errors.length === 1">{{ errors[0] }}</template>
      <ul v-else style="margin: 0">
        <li v-for="line in errors" :key="line">{{ line }}</li>
      </ul>
    </div>

    <ul v-if="uploads.length" class="uploads" aria-live="polite">
      <li v-for="u in uploads" :key="u.id">
        <span class="mono small">{{ u.name }}</span>
        <progress :value="u.pct" max="100">{{ u.pct }}%</progress>
        <span class="muted small">{{ u.done ? "Uploaded" : `${u.pct}%` }}</span>
      </li>
    </ul>

    <p v-if="!items.length && !uploads.length" class="muted small" style="margin: 0">
      Screenshots, recordings, logs — anything an agent or a person should look at rather than
      read about. Agents can add them too, and read the ones you add.
    </p>

    <ul v-else-if="items.length" class="files">
      <li v-for="a in items" :key="a.id" class="file">
        <a v-if="isImage(a) && a.url" :href="a.url" target="_blank" rel="noopener" class="file__shot">
          <img :src="a.url" :alt="a.name" loading="lazy" />
        </a>
        <video v-else-if="isVideo(a) && a.url" class="file__shot" controls preload="metadata" :src="a.url"></video>

        <div class="file__meta">
          <a v-if="a.url" :href="a.url" target="_blank" rel="noopener">{{ a.name }}</a>
          <span v-else>{{ a.name }}</span>
          <span class="muted small">
            {{ human(a.size) }} ·
            {{ a.author_type === "agent" ? a.author_id : user && a.author_id === user.uid ? "you" : a.author_name || "someone" }} ·
            {{ ago(a.created_at) }}
            <template v-if="a.pending"> · <strong>uploading…</strong></template>
          </span>
        </div>

        <button type="button" class="link small" :disabled="busy || busyNow" @click="remove(a)">
          {{ removing === a.id ? "Removing…" : "Remove" }}
        </button>
      </li>
    </ul>
  </section>
</template>
