<script setup>
import { computed, onMounted, ref } from "vue";
import { authConfig, me, passkeyAdd, passkeyList, passkeyRemove, totpConfirm, totpDisable, totpStart } from "../lib/altengine.js";
import { passkeyFailure, passkeysSupported } from "../lib/webauthn.js";
import { ago } from "../lib/duties.js";

// The signed-in person's own sign-in security. All of it is between this page and the auth
// instance — the board's function never sees a credential — and what is on offer is the
// instance's to say: each section reads /config rather than assuming.

const cfg = ref(null);
const account = ref(null);
const loading = ref(true);
const loadError = ref("");

const offersTotp = computed(() => !!(cfg.value && cfg.value.methods && cfg.value.methods.totp));
const offersPasskeys = computed(() => !!(cfg.value && cfg.value.methods && cfg.value.methods.passkeys));
const browserPasskeys = passkeysSupported();
const totpOn = computed(() => !!(account.value && account.value.totpEnabled));

onMounted(async () => {
  try {
    [cfg.value, account.value] = await Promise.all([authConfig(), me()]);
    if (offersPasskeys.value) passkeys.value = await passkeyList();
  } catch (err) {
    loadError.value = `Could not read your account (${err.message}).`;
  } finally {
    loading.value = false;
  }
});

/** One action at a time on this page, each with its own outcome line beside it. */
const busy = ref("");
const totpError = ref("");
const totpStatus = ref("");
const keyError = ref("");
const keyStatus = ref("");

async function act(what, errorRef, fn) {
  busy.value = what;
  errorRef.value = "";
  try {
    await fn();
  } catch (err) {
    errorRef.value = err.message || String(err);
  } finally {
    busy.value = "";
  }
}

// --- two-step sign-in (an authenticator app's six-digit codes) ------------------

const setup = ref(null); // { secret, otpauth_uri } while turning it on: shown once
const totpCode = ref("");
const turningOff = ref(false);

/** The secret in groups of four, the way authenticator apps show what to type. */
const groupedSecret = computed(() => (setup.value ? setup.value.secret.replace(/(.{4})/g, "$1 ").trim() : ""));

const startTotp = () =>
  act("totp", totpError, async () => {
    totpStatus.value = "";
    totpCode.value = "";
    setup.value = await totpStart();
  });

const confirmTotp = () =>
  act("totp", totpError, async () => {
    await totpConfirm(totpCode.value.trim());
    setup.value = null;
    totpCode.value = "";
    account.value = { ...account.value, totpEnabled: true };
    totpStatus.value = "Two-step sign-in is on. Signing in now asks for a code from your app after your password or emailed code.";
  });

const disableTotp = () =>
  act("totp", totpError, async () => {
    await totpDisable(totpCode.value.trim());
    turningOff.value = false;
    totpCode.value = "";
    account.value = { ...account.value, totpEnabled: false };
    totpStatus.value = "Two-step sign-in is off.";
  });

function cancelTotp() {
  setup.value = null;
  turningOff.value = false;
  totpCode.value = "";
  totpError.value = "";
}

// --- passkeys ----------------------------------------------------------------

const passkeys = ref([]);
const addCode = ref(""); // a current 2FA code: what adding a passkey takes on an account with 2FA on
const confirmRemove = ref("");

const addKey = () =>
  act("key", keyError, async () => {
    keyStatus.value = "";
    try {
      await passkeyAdd(totpOn.value ? addCode.value.trim() : "");
    } catch (err) {
      throw new Error(err instanceof DOMException ? passkeyFailure(err, "added") : err.message);
    }
    addCode.value = "";
    passkeys.value = await passkeyList();
    keyStatus.value = "Passkey added. You can sign in with it from the sign-in page, without your password.";
  });

const removeKey = (credId) =>
  act("key", keyError, async () => {
    await passkeyRemove(credId);
    confirmRemove.value = "";
    passkeys.value = passkeys.value.filter((p) => p.cred_id !== credId);
    keyStatus.value = "Passkey removed.";
  });

const when = (ms) => (ms ? `${ago(ms)} · ${new Date(ms).toLocaleDateString()}` : "never");
</script>

<template>
  <div class="wrap wrap--narrow stack">
    <div>
      <h1>Your account</h1>
      <p v-if="account" class="muted" style="margin: 0">
        Signed in as <strong>{{ account.identifier }}</strong>
        <span v-if="account.emailVerified" class="badge">email confirmed</span>
      </p>
    </div>

    <p v-if="loading" class="muted">Loading…</p>
    <p v-else-if="loadError" class="notice notice--error" role="alert">{{ loadError }}</p>

    <template v-else>
      <section class="panel stack" aria-labelledby="totp-h">
        <h2 id="totp-h" style="margin: 0">Two-step sign-in</h2>

        <p v-if="!offersTotp" class="muted" style="margin: 0">
          This altengine does not offer two-step sign-in. Its owner can turn it on in the auth
          instance's settings, or deploy DutyBoard again from its link, which turns it on.
        </p>

        <template v-else>
          <p class="muted" style="margin: 0">
            After your password or emailed code, signing in also asks for a six-digit code from an
            authenticator app on your phone — so a stolen password is not enough on its own.
          </p>
          <p v-if="totpError" class="notice notice--error" role="alert">{{ totpError }}</p>
          <p v-if="totpStatus" class="notice" role="status">{{ totpStatus }}</p>

          <!-- Off, and not started -->
          <div v-if="!totpOn && !setup" class="row">
            <button class="primary" type="button" :disabled="!!busy" @click="startTotp">
              {{ busy === "totp" ? "Starting…" : "Turn on two-step sign-in" }}
            </button>
          </div>

          <!-- Turning it on: the secret, once, then a code that proves the app has it -->
          <form v-else-if="setup" class="stack" @submit.prevent="confirmTotp">
            <ol class="steps">
              <li>
                In your authenticator app (Google Authenticator, 1Password, Authy, …) add an account
                and enter this setup key:
                <p class="secret mono" aria-label="Setup key">{{ groupedSecret }}</p>
                <p class="hint" style="margin: 0">
                  On this phone? <a :href="setup.otpauth_uri">Open it in your authenticator app</a> instead.
                  The key is shown only now — keep it out of screenshots and chats.
                </p>
              </li>
              <li>
                <div class="field">
                  <label for="totp-confirm">Enter the code the app now shows</label>
                  <input id="totp-confirm" v-model="totpCode" inputmode="numeric" autocomplete="one-time-code" required />
                </div>
              </li>
            </ol>
            <div class="row">
              <button class="primary" type="submit" :disabled="!!busy">{{ busy === "totp" ? "Checking…" : "Turn on" }}</button>
              <button type="button" class="link" @click="cancelTotp">Cancel</button>
            </div>
          </form>

          <!-- On -->
          <template v-else>
            <p style="margin: 0"><span class="badge badge--done">On</span></p>
            <div v-if="!turningOff" class="row">
              <button type="button" class="danger" :disabled="!!busy" @click="turningOff = true; totpStatus = ''">Turn off two-step sign-in</button>
            </div>
            <form v-else class="stack" @submit.prevent="disableTotp">
              <div class="field">
                <label for="totp-off">Current code from your authenticator app</label>
                <input id="totp-off" v-model="totpCode" inputmode="numeric" autocomplete="one-time-code" required />
                <p class="hint">Turning it off takes a code, so a signed-in browser alone cannot.</p>
              </div>
              <div class="row">
                <button type="submit" class="danger" :disabled="!!busy">{{ busy === "totp" ? "Turning off…" : "Turn off" }}</button>
                <button type="button" class="link" @click="cancelTotp">Cancel</button>
              </div>
            </form>
          </template>
        </template>
      </section>

      <section class="panel stack" aria-labelledby="keys-h">
        <h2 id="keys-h" style="margin: 0">Passkeys</h2>

        <p v-if="!offersPasskeys" class="muted" style="margin: 0">
          This altengine does not offer passkeys. Its owner can turn them on in the auth instance's
          settings, or deploy DutyBoard again from its link, which turns them on.
        </p>

        <template v-else>
          <p class="muted" style="margin: 0">
            Sign in with your fingerprint, face or device PIN instead of a password. A passkey is a
            whole sign-in by itself, so it skips two-step sign-in.
          </p>
          <p v-if="keyError" class="notice notice--error" role="alert">{{ keyError }}</p>
          <p v-if="keyStatus" class="notice" role="status">{{ keyStatus }}</p>

          <ul v-if="passkeys.length" class="keys">
            <li v-for="p in passkeys" :key="p.cred_id" class="row row--between">
              <span>
                <strong>Passkey for {{ p.rp_id }}</strong>
                <span class="small muted"> · added {{ when(p.created) }} · last used {{ when(p.last_used) }}</span>
              </span>
              <span v-if="confirmRemove === p.cred_id" class="row">
                <button type="button" class="danger" :disabled="!!busy" @click="removeKey(p.cred_id)">Remove</button>
                <button type="button" class="link" @click="confirmRemove = ''">Keep</button>
              </span>
              <button v-else type="button" :disabled="!!busy" @click="confirmRemove = p.cred_id">Remove…</button>
            </li>
          </ul>
          <p v-else class="muted small" style="margin: 0">No passkeys yet.</p>

          <p v-if="!browserPasskeys" class="notice notice--warn">This browser cannot make passkeys.</p>
          <form v-else class="stack" @submit.prevent="addKey">
            <div v-if="totpOn" class="field">
              <label for="key-code">Current code from your authenticator app</label>
              <input id="key-code" v-model="addCode" inputmode="numeric" autocomplete="one-time-code" required />
              <p class="hint">A passkey signs in without your second step, so adding one takes a code.</p>
            </div>
            <div class="row">
              <button class="primary" type="submit" :disabled="!!busy">{{ busy === "key" ? "Waiting for your device…" : "Add a passkey" }}</button>
            </div>
          </form>
        </template>
      </section>
    </template>
  </div>
</template>

<style scoped>
.steps { margin: 0; padding-left: 1.25rem; }
.steps > li + li { margin-top: 1rem; }
.secret {
  font-size: 1.15rem;
  letter-spacing: 0.05em;
  margin: 0.5rem 0;
  padding: 0.5rem 0.75rem;
  background: var(--surface-2);
  border-radius: 6px;
  user-select: all;
  word-break: break-all;
}
.keys { list-style: none; margin: 0; padding: 0; }
.keys > li { padding: 0.6rem 0; border-top: 1px solid var(--border); }
.keys > li:first-child { border-top: none; }
</style>
