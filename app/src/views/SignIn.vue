<script setup>
import { computed, onMounted, ref } from "vue";
import { useRoute, useRouter } from "vue-router";
import {
  authConfig,
  emailVerifyConfirm,
  emailVerifyStart,
  ensureAccess,
  passwordlessStart,
  passwordlessVerify,
  signUp,
  takeRefusal,
  verifyMfa,
} from "../lib/altengine.js";
import { config } from "../config.js";

// DutyBoard signs people in with a code emailed to them, and nothing else: no password is asked
// for or shown anywhere. Owning the inbox is the credential, which is also what lets a deployment
// be limited to one company's addresses (Who can sign in, from the name in the top bar).

const route = useRoute();
const router = useRouter();

const mode = ref("signin"); // signin | signup | code (emailed sign-in code) | verify (confirm a new account) | mfa (2FA code)
const cfg = ref(null);
const email = ref("");
const name = ref("");
const code = ref("");
// The 2FA challenge a code came back with, for an account that turned 2FA on while DutyBoard offered
// it. DutyBoard no longer lets anyone turn it on, but such an account still needs the step to get in.
const mfaToken = ref("");
const busy = ref(false);
const error = ref("");
const status = ref("");

/**
 * What the auth instance actually offers. Read from its own config rather than assumed,
 * because both of these are per-instance and getting them wrong is silent: an offer to
 * create an account that the instance will refuse, or a sign-in method that exists and is
 * never shown.
 *
 * The shape is the API's: `allow_signup` at the top, methods nested under `methods`.
 */
const canSignUp = computed(() => !cfg.value || cfg.value.allow_signup !== false);
const methods = computed(() => (cfg.value && cfg.value.methods) || {});
// Unknown until the config arrives: the form shows rather than flashing a warning first. A magic
// link is the same code in a link, sent by the same /passwordless/start, so either one will do.
const canEmailCode = computed(() => !cfg.value || !!(methods.value.passwordless || methods.value.magic_link));
// Whether sign-up must carry a password. A DutyBoard deployment turns passwords off; the emulator
// and an altengine connected by hand may not have.
const passwordsOn = computed(() => methods.value.password !== false);

/**
 * A sign-in code carried in the link, verified without anyone typing anything.
 *
 * This is the last step of an agent-provisioned install: it created the account (so there is
 * no password anyone knows) and minted a one-time code (so nothing had to be emailed by an
 * instance that may not be able to send mail). Handing over a link is then the whole of
 * "here is your board".
 *
 * The code rides in the HASH, which browsers do not send to any server — not in the request
 * line, not in Referer. It is still a credential: single use, minutes long, and consumed the
 * moment this page loads. If it fails, say so plainly and leave the normal form underneath
 * rather than a dead end.
 */
async function trySignInLink() {
  const q = route.query || {};
  const code = typeof q.code === "string" ? q.code.trim() : "";
  const who = typeof q.identifier === "string" ? q.identifier : typeof q.email === "string" ? q.email : "";
  if (!code || !who) return false;
  email.value = who;
  busy.value = true;
  status.value = `Signing you in as ${who}…`;
  try {
    const res = await passwordlessVerify(who, code);
    // Drop the code from the URL before navigating: it is spent, and a spent credential in
    // the address bar is something someone will paste to a colleague and be confused by.
    // `next` stays: the 2FA step below may still be between here and it.
    await router.replace({ name: "signin", query: route.query.next ? { next: route.query.next } : {} });
    status.value = "";
    finish(res);
    return true;
  } catch (err) {
    status.value = "";
    error.value =
      `That sign-in link did not work (${err.message}). A link can only be used once and expires ` +
      `after a few minutes — ask for a new one, or sign in below.`;
    return false;
  } finally {
    busy.value = false;
  }
}

onMounted(async () => {
  // Sent here because this deployment does not let that address in: say so first.
  const refused = takeRefusal();
  if (refused) error.value = refused;
  try {
    cfg.value = await authConfig();
    // A link straight to the sign-up form on an instance that is closed would otherwise
    // render a form whose only outcome is a refusal.
    if (!canSignUp.value && mode.value === "signup") mode.value = "signin";
    await trySignInLink();
  } catch (err) {
    // The one cause a person can fix from here: the page moved (a renamed site, a new host), and the
    // auth instance does not know its new address yet.
    error.value = /origin/i.test(err.message || "")
      ? `This page's address, ${location.origin}, is not on your deployment's allowed origins yet — ` +
        `add it to the auth instance's allowed origins and the functions instance's CORS list in the altengine ` +
        `console. Deploying DutyBoard again from its link adds the address its own console is served from.`
      : `Could not reach the auth service (${err.message}). Check that the altengine this console points at is up.`;
  }
});

/** Signed in: on to the page asked for — unless this deployment does not let this address in. */
async function go() {
  const access = await ensureAccess();
  if (access && access.refused) {
    restart();
    error.value = takeRefusal() || access.refused;
    return;
  }
  router.push(route.query.next || { name: "dashboard" });
}

async function run(fn) {
  busy.value = true;
  error.value = "";
  try {
    await fn();
  } catch (err) {
    error.value = err.message || String(err);
  } finally {
    busy.value = false;
  }
}

/** A code was right: either that signed you in, or the account's 2FA code is next. */
async function finish(res) {
  if (!res.mfaRequired) return go();
  mfaToken.value = res.mfaToken;
  code.value = "";
  mode.value = "mfa";
}

/** Email a sign-in code. Deliberately vague: the server never says whether the account exists. */
async function sendSignInCode(said) {
  await passwordlessStart(email.value);
  code.value = "";
  mode.value = "code";
  status.value = said || `If ${email.value} has an account, a sign-in code is on its way. New here? Create an account instead.`;
}

const doStartCode = () => run(() => sendSignInCode());

const doVerifyCode = () =>
  run(async () => {
    status.value = "";
    await finish(await passwordlessVerify(email.value, code.value));
  });

const doSignUp = () =>
  run(async () => {
    let res;
    try {
      res = await signUp({ email: email.value, name: name.value }, { passwords: passwordsOn.value });
    } catch (err) {
      // Someone signing up twice — or who forgot they had — wants in, not an error.
      if (err.code === "ALREADY_EXISTS") return sendSignInCode(`${email.value} already has an account. We emailed it a sign-in code.`);
      throw err;
    }
    if (res.signinCodeSent) {
      code.value = "";
      mode.value = "code";
      status.value = `Account created. We emailed a sign-in code to ${email.value} — enter it to sign in.`;
      return;
    }
    if (!res.verificationRequired) return go();
    code.value = "";
    mode.value = "verify";
    status.value = `Account created. We emailed a code to ${email.value} — enter it to confirm the address and sign in.`;
  });

const doVerifyEmail = () =>
  run(async () => {
    status.value = "";
    await finish(await emailVerifyConfirm(email.value, code.value));
  });

const doResendVerify = () =>
  run(async () => {
    await emailVerifyStart(email.value);
    status.value = `We emailed a new code to ${email.value}.`;
  });

const doMfa = () =>
  run(async () => {
    status.value = "";
    await verifyMfa(mfaToken.value, code.value);
    await go();
  });

/** Back to the first step, dropping a challenge or code that belonged to the one just left. */
function restart() {
  mfaToken.value = "";
  code.value = "";
  status.value = "";
  error.value = "";
  mode.value = "signin";
}
</script>

<template>
  <div class="wrap wrap--narrow stack">
    <div>
      <h1>Sign in to DutyBoard</h1>
      <p class="muted">
        Boards are private to the person who owns them. Agents connect separately, with a
        project token you mint once you are in.
      </p>
      <p class="small muted" style="margin: 0">
        This page talks to <code class="mono">{{ config.baseUrl }}</code> ·
        <router-link :to="{ name: 'connect' }">use your own altengine</router-link>
      </p>
    </div>

    <p v-if="error" class="notice notice--error" role="alert">{{ error }}</p>
    <p v-if="status" class="notice" role="status">{{ status }}</p>

    <form v-if="mode === 'signin'" class="panel stack" @submit.prevent="doStartCode">
      <h2>Sign in</h2>
      <p v-if="!canEmailCode" class="notice notice--warn" style="margin: 0">
        This altengine does not have emailed sign-in codes turned on, and they are the only way into
        DutyBoard. Deploy DutyBoard again from its link, which turns them on, or turn on passwordless
        sign-in for the auth instance in the altengine console.
      </p>
      <div class="field">
        <label for="email">Email</label>
        <input id="email" v-model="email" type="email" autocomplete="username" required />
        <p class="hint">We email you a code to sign in with. There is no password.</p>
      </div>
      <div class="row">
        <button class="primary" type="submit" :disabled="busy || !canEmailCode">{{ busy ? "Sending…" : "Email me a code" }}</button>
        <button v-if="canSignUp" type="button" class="link" @click="mode = 'signup'; status = ''">Create an account</button>
      </div>
      <p v-if="!canSignUp" class="hint" style="margin: 0">
        This DutyBoard is not taking new accounts. If yours was set up for you, enter the address it
        was created with.
      </p>
    </form>

    <form v-else-if="mode === 'signup' && canSignUp" class="panel stack" @submit.prevent="doSignUp">
      <h2>Create an account</h2>
      <div class="field">
        <label for="su-name">Your name</label>
        <input id="su-name" v-model="name" required autocomplete="name" />
        <p class="hint">Shown on the answers you post to a duty's thread.</p>
      </div>
      <div class="field">
        <label for="su-email">Email</label>
        <input id="su-email" v-model="email" type="email" autocomplete="username" required />
        <p class="hint">We email it a code to confirm it's yours. That code, and every one after, is how you sign in.</p>
      </div>
      <div class="row">
        <button class="primary" type="submit" :disabled="busy">{{ busy ? "Creating…" : "Create account" }}</button>
        <button type="button" class="link" @click="restart">I already have one</button>
      </div>
    </form>

    <form v-else-if="mode === 'verify'" class="panel stack" @submit.prevent="doVerifyEmail">
      <h2>Confirm your email</h2>
      <div class="field">
        <label for="verify-code">Code from the email</label>
        <input id="verify-code" v-model="code" inputmode="numeric" autocomplete="one-time-code" required />
        <p class="hint">Sent to {{ email }}. Codes expire after a few minutes.</p>
      </div>
      <div class="row">
        <button class="primary" type="submit" :disabled="busy">{{ busy ? "Checking…" : "Confirm and sign in" }}</button>
        <button type="button" class="link" :disabled="busy" @click="doResendVerify">Send a new code</button>
        <button type="button" class="link" @click="restart">Back</button>
      </div>
    </form>

    <form v-else-if="mode === 'mfa'" class="panel stack" @submit.prevent="doMfa">
      <h2>Two-step sign-in</h2>
      <div class="field">
        <label for="mfa-code">Code from your authenticator app</label>
        <input id="mfa-code" v-model="code" inputmode="numeric" autocomplete="one-time-code" required autofocus />
        <p class="hint">This account has two-step sign-in on: enter the six digits your app shows now.</p>
      </div>
      <div class="row">
        <button class="primary" type="submit" :disabled="busy">{{ busy ? "Checking…" : "Sign in" }}</button>
        <button type="button" class="link" @click="restart">Start over</button>
      </div>
    </form>

    <form v-else class="panel stack" @submit.prevent="doVerifyCode">
      <h2>Enter your code</h2>
      <div class="field">
        <label for="code">Code from the email</label>
        <input id="code" v-model="code" inputmode="numeric" autocomplete="one-time-code" required />
        <p class="hint">Sent to {{ email }}. Running the emulator? It prints the code to its own terminal.</p>
      </div>
      <div class="row">
        <button class="primary" type="submit" :disabled="busy">{{ busy ? "Checking…" : "Sign in" }}</button>
        <button type="button" class="link" :disabled="busy" @click="doStartCode">Send a new code</button>
        <button type="button" class="link" @click="restart">Back</button>
      </div>
    </form>
  </div>
</template>
