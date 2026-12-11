<script setup>
import { computed, onMounted, ref } from "vue";
import { api } from "../lib/altengine.js";

// Who may sign in to this DutyBoard: email domains, set by its owner (its first account). The
// function enforces it on every request; this page only reads and changes the list.

const policy = ref(null); // { allowed_domains, owner, owner_email }
const loading = ref(true);
const loadError = ref("");
const draft = ref("");
const busy = ref(false);
const error = ref("");
const result = ref(null); // what the last save reported

onMounted(async () => {
  try {
    policy.value = await api("/deployment/signin");
    draft.value = policy.value.allowed_domains.join(", ");
  } catch (err) {
    loadError.value = `Could not read who can sign in (${err.message}).`;
  } finally {
    loading.value = false;
  }
});

const restricted = computed(() => !!(policy.value && policy.value.allowed_domains.length));
const typed = computed(() =>
  draft.value
    .split(/[\s,;]+/)
    .map((d) => d.trim().toLowerCase().replace(/^@/, ""))
    .filter(Boolean)
);
const changed = computed(() => !!policy.value && typed.value.join(",") !== policy.value.allowed_domains.join(","));

async function save() {
  busy.value = true;
  error.value = "";
  result.value = null;
  try {
    const res = await api("/deployment/signin/set", { allowed_domains: typed.value });
    policy.value = { ...policy.value, allowed_domains: res.allowed_domains };
    draft.value = res.allowed_domains.join(", ");
    result.value = res;
  } catch (err) {
    error.value = err.message || String(err);
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <div class="wrap wrap--narrow stack">
    <div>
      <h1>Who can sign in</h1>
      <p class="muted" style="margin: 0">
        Everyone signs in to this DutyBoard with a code emailed to them — there are no passwords — so
        whoever can read the inbox can get in. Limit it to your company's domain and nobody else can,
        whatever address they sign up with.
      </p>
    </div>

    <p v-if="loading" class="muted">Loading…</p>
    <p v-else-if="loadError" class="notice notice--error" role="alert">{{ loadError }}</p>

    <section v-else class="panel stack" aria-labelledby="domains-h">
      <h2 id="domains-h" style="margin: 0">Email domains</h2>

      <p style="margin: 0">
        <template v-if="restricted">
          Only addresses at <strong>{{ policy.allowed_domains.join(", ") }}</strong> can use this DutyBoard.
        </template>
        <template v-else>Anyone who can sign in can use this DutyBoard: no domain is required.</template>
      </p>

      <template v-if="policy.owner">
        <p v-if="error" class="notice notice--error" role="alert">{{ error }}</p>
        <div v-if="result" class="notice" role="status">
          <template v-if="!result.allowed_domains.length">Saved. Anyone who can sign in can use this DutyBoard again.</template>
          <template v-else-if="!result.outside">Saved. Everyone with an account here is at an allowed domain.</template>
          <template v-else>
            Saved. {{ result.outside }} {{ result.outside === 1 ? "account is" : "accounts are" }} outside these domains
            and can no longer use this DutyBoard<template v-if="result.outside_named.length">
              ({{ result.outside_named.join(", ") }}<template v-if="result.outside > result.outside_named.length">, …</template>)</template>.
            Boards they own stay theirs to read; boards they were added to are closed to them.
          </template>
          <template v-if="!result.complete"> Not everyone could be reached in one go — save again to finish.</template>
        </div>

        <form class="stack" @submit.prevent="save">
          <div class="field">
            <label for="domains">Allowed domains</label>
            <input id="domains" v-model="draft" placeholder="acme.com" autocomplete="off" spellcheck="false" />
            <p class="hint">
              Separate several with commas. Exact domains only: acme.com does not let in eu.acme.com. Leave
              it empty to let anyone in. Your own domain has to be on the list.
            </p>
          </div>
          <div class="row">
            <button class="primary" type="submit" :disabled="busy || !changed">{{ busy ? "Saving…" : "Save" }}</button>
          </div>
        </form>
      </template>

      <p v-else class="muted small" style="margin: 0">
        Only {{ policy.owner_email || "this DutyBoard's first account" }}, who set it up, can change this.
      </p>
    </section>
  </div>
</template>
