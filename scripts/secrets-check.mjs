#!/usr/bin/env node
// The console's secrets path (app/src/lib/secrets.js): what a machine's report says per secret,
// when a value can be sent, the Authorization scheme, the board form's name rows, and that what is
// sent is one `mcp_secrets` request whose envelope only the machine's key opens. Then board secrets:
// the names the function refuses, the values a machine refuses, where each stands on a machine, and
// the sealed `board_secrets` request.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mergeProfile } from "../functions/src/profile.js";
import {
  MAX_BOARD_SECRETS,
  MCP_SECRETS_REPORTED,
  UPDATE_COMMAND,
  addBoardSecret,
  addSecretName,
  boardSecretEntries,
  boardSecretKind,
  boardSecretState,
  boardSecretValue,
  boardSecretValueError,
  boardSendBlocker,
  removeBoardSecret,
  isAuthHeader,
  machineSecrets,
  removeSecretName,
  secretKind,
  secretNames,
  secretState,
  secretValue,
  sendBlocker,
  sendSecrets,
  splitScheme,
  storingRequest,
} from "../app/src/lib/secrets.js";

const auth = { board: "shop", server: "api", name: "Authorization", header: true };
const env = { board: "shop", server: "gh", name: "GITHUB_TOKEN", header: false };
const other = { board: "shop", server: "api", name: "X-Key", header: true };

// What a row says a secret is, and what the machine is sent for it.
assert.equal(isAuthHeader(auth), true);
assert.equal(isAuthHeader({ ...auth, name: "authorization" }), true);
assert.equal(isAuthHeader({ ...auth, header: false }), false, "an environment variable named Authorization has no scheme");
assert.equal(secretKind(auth), "header");
assert.equal(secretKind(other), "header: the whole value");
assert.equal(secretKind(env), "environment variable");
assert.equal(secretValue(auth, "  abc  "), "Bearer abc");
assert.equal(secretValue(auth, "abc", "Basic"), "Basic abc");
assert.equal(secretValue(auth, "Bearer abc", ""), "Bearer abc", "no prefix sends exactly what was typed");
assert.equal(secretValue(other, " abc "), "abc", "only Authorization gets a scheme");
assert.equal(secretValue(env, "abc", "Token"), "abc");
assert.deepEqual(splitScheme("bearer  tok en"), { scheme: "Bearer", value: "tok en" });
assert.deepEqual(splitScheme("TOKEN x"), { scheme: "Token", value: "x" });
assert.equal(splitScheme("tok"), null);
assert.equal(splitScheme("Bearer"), null, "a scheme alone is not split off");

// Where a secret stands on a machine, from its readiness report.
const report = (secrets, stored) => ({ readiness: { items: [{ key: "agents" }, { key: "mcp_secrets", secrets, stored }] } });
const laptop = { machine_id: "m1", name: "laptop", online: true, seal_key: "", ...report([auth], [env]) };
assert.deepEqual(machineSecrets(laptop), { missing: [auth], stored: [env] });
assert.equal(machineSecrets({ readiness: { items: [{ key: "agents" }] } }), null, "no board names a secret: no item");
assert.equal(machineSecrets({ readiness: null }), null);
assert.deepEqual(machineSecrets({ readiness: { items: [{ key: "mcp_secrets" }] } }), { missing: [], stored: [] });
assert.equal(secretState(laptop, "shop", "api", "Authorization"), "missing");
assert.equal(secretState(laptop, "shop", "gh", "GITHUB_TOKEN"), "set");
assert.equal(secretState(laptop, "shop", "api", "X-Key"), "unseen", "a name just saved, not in its report yet");
assert.equal(secretState(laptop, "other", "api", "Authorization"), "unseen", "matched on the board too");
assert.equal(secretState(laptop, "shop", "gh", "Authorization"), "unseen", "and on the server");
assert.equal(secretState({ readiness: { items: [] } }, "shop", "api", "Authorization"), "unseen");
assert.equal(secretState({ readiness: null }, "shop", "api", "Authorization"), "unknown");
// A dutyboard too old to report what it has stored never says more, so it is not waited for.
assert.equal(MCP_SECRETS_REPORTED, "2.37.0");
const before = (cli_version, items) => ({ cli_version, readiness: { items } });
assert.equal(secretState(before("2.20.1", [{ key: "agents" }]), "shop", "api", "Authorization"), "old", "no item at all: from before it existed");
assert.equal(secretState(before("v2.36.0", [{ key: "mcp_secrets", secrets: [auth] }]), "shop", "gh", "GITHUB_TOKEN"), "old", "an item with only the missing ones");
assert.equal(secretState(before("2.36.0", [{ key: "mcp_secrets", secrets: [auth] }]), "shop", "api", "Authorization"), "missing", "what it does report still counts");
assert.equal(secretState(before("2.37.0", [{ key: "agents" }]), "shop", "api", "Authorization"), "unseen", "a current one has just not read it yet");
assert.equal(secretState(before("2.70.0-rc.1", [{ key: "agents" }]), "shop", "api", "Authorization"), "unseen");
for (const version of ["", "dev", "(devel)", "smoke", undefined]) {
  assert.equal(secretState(before(version, [{ key: "agents" }]), "shop", "api", "Authorization"), "unseen", `a build with no release number (${version}) is not called old`);
}

// Whether values can be sent, and why not.
assert.match(sendBlocker(laptop).reason, /laptop has no key/);
assert.equal(sendBlocker(laptop).fix, "dutyboard --mcp-secrets");
assert.match(sendBlocker({ ...laptop, seal_key: "k", online: false }).reason, /laptop is offline/);
assert.equal(sendBlocker({ ...laptop, seal_key: "k" }), null);
const subtle = Object.getOwnPropertyDescriptor(globalThis, "crypto");
Object.defineProperty(globalThis, "crypto", { value: {}, configurable: true });
assert.match(sendBlocker({ ...laptop, seal_key: "k" }).reason, /browser cannot encrypt/);
Object.defineProperty(globalThis, "crypto", subtle);

assert.equal(storingRequest({ requests: [{ kind: "sign_in", status: "running" }] }), null);
assert.equal(storingRequest({ requests: [{ kind: "mcp_secrets", status: "done" }] }), null);
assert.equal(storingRequest({ requests: [{ kind: "mcp_secrets", status: "pending", request_id: "r1" }] }).request_id, "r1");
assert.equal(storingRequest({}), null);

// The board form's rows edit the same one-name-per-line draft the payload reads.
assert.deepEqual(secretNames(" A \n\nB\n"), ["A", "B"]);
assert.deepEqual(addSecretName("A", " B "), { text: "A\nB" });
assert.deepEqual(addSecretName("", "GITHUB_TOKEN"), { text: "GITHUB_TOKEN" });
assert.match(addSecretName("A", "A").error, /already listed/);
assert.match(addSecretName("", "X-Key").error, /environment variable/, "a command's secret is an environment variable");
assert.deepEqual(addSecretName("", "X-Key", { header: true }), { text: "X-Key" });
assert.match(addSecretName("", "X_Key", { header: true }).error, /header name/);
assert.match(addSecretName("", "1TOKEN").error, /environment variable/);
assert.match(addSecretName("", "").error, /environment variable/);
assert.match(addSecretName("", "x".repeat(65)).error, /environment variable/);
assert.match(addSecretName(Array.from({ length: 10 }, (_, i) => `K${i}`).join("\n"), "K10").error, /at most 10/);
assert.equal(removeSecretName("A\nB\nC", "B"), "A\nC");
assert.equal(removeSecretName("A", "A"), "");

// Sending: sealed to the machine's key, one request, and the envelope opens with the machine's key.
const { subtle: webcrypto } = globalThis.crypto;
const curve = { name: "ECDH", namedCurve: "P-256" };
const machineKey = await webcrypto.generateKey(curve, true, ["deriveBits"]);
const raw = new Uint8Array(await webcrypto.exportKey("raw", machineKey.publicKey));
const b64u = (bytes) => Buffer.from(bytes).toString("base64url");
const sealKey = b64u(raw);
const calls = [];
const fakeApi = async (path, body) => {
  calls.push({ path, body });
  return { request: { request_id: "req1", kind: body.kind, status: "pending" } };
};
const machine = { machine_id: "m1", name: "laptop", seal_key: sealKey, online: true };
const values = [{ board: "shop", server: "api", name: "Authorization", value: "Bearer abc" }];
const request = await sendSecrets(fakeApi, machine, values);
assert.equal(request.request_id, "req1");
assert.equal(calls.length, 1);
assert.equal(calls[0].path, "/machine/request");
assert.deepEqual(Object.keys(calls[0].body).sort(), ["kind", "machine_id", "seal_key", "sealed"]);
assert.equal(calls[0].body.kind, "mcp_secrets");
assert.equal(calls[0].body.machine_id, "m1");
assert.equal(calls[0].body.seal_key, sealKey);
assert.ok(!JSON.stringify(calls[0].body).includes("abc"), "no plaintext leaves the browser");

const [version, oneTime, nonce, sealed] = calls[0].body.sealed.split(".");
assert.equal(version, "v1");
const oneTimeRaw = Buffer.from(oneTime, "base64url");
const oneTimeKey = await webcrypto.importKey("raw", oneTimeRaw, curve, false, []);
const shared = await webcrypto.deriveBits({ name: "ECDH", public: oneTimeKey }, machineKey.privateKey, 256);
const material = await webcrypto.importKey("raw", shared, "HKDF", false, ["deriveKey"]);
const context = new TextEncoder().encode("dutyboard-seal-v1");
const key = await webcrypto.deriveKey(
  { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: Buffer.concat([context, raw, oneTimeRaw]) },
  material,
  { name: "AES-GCM", length: 256 },
  false,
  ["decrypt"],
);
const opened = await webcrypto.decrypt({ name: "AES-GCM", iv: Buffer.from(nonce, "base64url"), additionalData: context }, key, Buffer.from(sealed, "base64url"));
assert.deepEqual(JSON.parse(new TextDecoder().decode(opened)), { v: 1, secrets: values });

// A refusal from the board reaches the caller, which shows it.
await assert.rejects(() => sendSecrets(async () => { throw new Error("laptop is already storing secrets"); }, machine, values), /already storing/);

/** What an envelope sealed to `sealKey` opens to, with the machine's private key. */
async function openEnvelope(envelope) {
  const [, oneTimeText, nonceText, body] = envelope.split(".");
  const oneTimeBytes = Buffer.from(oneTimeText, "base64url");
  const bits = await webcrypto.deriveBits({ name: "ECDH", public: await webcrypto.importKey("raw", oneTimeBytes, curve, false, []) }, machineKey.privateKey, 256);
  const aes = await webcrypto.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: Buffer.concat([context, raw, oneTimeBytes]) },
    await webcrypto.importKey("raw", bits, "HKDF", false, ["deriveKey"]),
    { name: "AES-GCM", length: 256 },
    false,
    ["decrypt"],
  );
  const plain = await webcrypto.decrypt({ name: "AES-GCM", iv: Buffer.from(nonceText, "base64url"), additionalData: context }, aes, Buffer.from(body, "base64url"));
  return JSON.parse(new TextDecoder().decode(plain));
}

// --- board secrets ---------------------------------------------------------------------------

const policy = JSON.parse(readFileSync(new URL("../cli/internal/board/testdata/secret-policy.json", import.meta.url), "utf8"));
for (const [use, names] of Object.entries(policy.names)) {
  for (const name of names) {
    const secret = { name, as: "env", note: "" };
    const payload = { secrets: [secret] };
    const added = addBoardSecret([], secret);
    if (use === "unrestricted") {
      assert.deepEqual(added.secrets, payload.secrets, name);
      assert.deepEqual(mergeProfile(null, payload).secrets, payload.secrets, name);
    } else {
      assert.match(added.error, /changes how commands run|Capital letters/, name);
      assert.throws(() => mergeProfile(null, payload), /changes how commands run|capital letters/, name);
    }
    if (use === "forbidden") {
      assert.throws(() => mergeProfile(payload, payload), /changes how commands run|capital letters/, name);
    } else {
      const changed = { secrets: [{ ...secret, as: "file", note: "For release commands" }], deploy: { secrets: [name] } };
      assert.deepEqual(mergeProfile(payload, changed).secrets, changed.secrets, name);
      assert.deepEqual(mergeProfile(payload, changed).deploy.secrets, [name], name);
    }
  }
}
for (const { text, accept } of policy.notes) {
  const secret = { name: "DB_PASSWORD", as: "env", note: text };
  const added = addBoardSecret([], secret);
  if (accept) {
    assert.deepEqual(added.secrets, [secret], text);
    assert.deepEqual(mergeProfile(null, { secrets: [secret] }).secrets, [secret], text);
    assert.equal(mergeProfile(null, { deploy: { check_note: text } }).deploy.check_note, text);
  } else {
    assert.match(added.error, /note looks like it holds a credential/, text);
    assert.throws(() => mergeProfile(null, { secrets: [secret] }), /note.*looks like it holds a credential/, text);
    assert.throws(() => mergeProfile(null, { deploy: { check_note: text } }), /check_note.*looks like it holds a credential/, text);
  }
}
for (const value of ["db_readonly_user", "ak_reporting_user"]) {
  assert.throws(
    () => mergeProfile(null, { mcp_servers: [{ name: "db", command: "db-mcp", env: { ROLE: value } }] }),
    /env\.ROLE.*looks like a credential/,
    "the MCP env guard still refuses by prefix",
  );
}

// Names: what the function refuses is refused before saving, in words a person can act on.
const npm = { name: "NPM_TOKEN", as: "env", note: "Publishing to npm" };
assert.deepEqual(addBoardSecret([], { name: " NPM_TOKEN ", as: "env", note: " Publishing to npm " }), { secrets: [npm] });
assert.deepEqual(addBoardSecret([npm], { name: "GCP_KEY", as: "file", note: "" }).secrets[1], { name: "GCP_KEY", as: "file", note: "" });
assert.equal(addBoardSecret([], { name: "X1", as: "raw" }).secrets[0].as, "env", "an unknown kind is an environment variable");
for (const bad of ["npm_token", "1TOKEN", "_TOKEN", "NPM-TOKEN", "", "A".repeat(65)]) {
  assert.match(addBoardSecret([], { name: bad }).error, /Capital letters, digits and _/, bad);
}
assert.equal(addBoardSecret([], { name: "A".repeat(64) }).error, undefined, "64 characters is allowed");
for (const reserved of ["PATH", "HOME", "USER", "SHELL", "PWD", "TMPDIR", "TEMP", "TMP", "IFS", "ENV", "BASH_ENV", "NODE_OPTIONS", "PYTHONPATH", "DUTYBOARD_TOKEN", "LD_PRELOAD", "DYLD_INSERT_LIBRARIES"]) {
  assert.match(addBoardSecret([], { name: reserved }).error, /changes how commands run/, reserved);
}
assert.equal(addBoardSecret([], { name: "PATHS" }).error, undefined, "only the names themselves are reserved");
assert.match(addBoardSecret([npm], { name: "NPM_TOKEN" }).error, /already listed/);
const thirty = Array.from({ length: MAX_BOARD_SECRETS }, (_, i) => ({ name: `K${i}`, as: "env", note: "" }));
assert.match(addBoardSecret(thirty, { name: "K30" }).error, /at most 30/);
assert.equal(addBoardSecret(thirty.slice(1), { name: "K30" }).error, undefined, "the thirtieth is allowed");
assert.match(addBoardSecret([], { name: "K", note: "x".repeat(301) }).error, /at most 300/);
assert.equal(addBoardSecret([], { name: "K", note: "x".repeat(300) }).error, undefined);
assert.match(addBoardSecret([], { name: "K", note: "use sk-live4f2a9c1d here" }).error, /looks like it holds a credential/);
assert.match(addBoardSecret([], { name: "K", note: "ghp_abcdefgh" }).error, /credential/, "a prefix and 8 characters more is a key");
assert.equal(addBoardSecret([], { name: "K", note: "ghp_abcdefg, starts with sk-" }).error, undefined, "a mention of a prefix is a description");
assert.deepEqual(removeBoardSecret([npm, { name: "B" }], "NPM_TOKEN"), [{ name: "B" }]);
assert.equal(boardSecretKind("file"), "file");
assert.equal(boardSecretKind("env"), "environment variable");

// Values: what a machine refuses. Characters are counted, not bytes.
assert.equal(boardSecretValue("env", "  tok-12345  "), "tok-12345");
assert.equal(boardSecretValue("file", "  a\nb  \n"), "  a\nb  \n", "a file is kept exactly");
assert.match(boardSecretValueError("env", "1234567"), /At least 8 characters/);
assert.match(boardSecretValueError("env", "  1234567  "), /At least 8 characters/, "spaces around it do not count");
assert.match(boardSecretValueError("file", "1234567\n"), /At least 8 characters/);
assert.match(boardSecretValueError("file", "\u0085é123456\u00a0"), /At least 8 characters/, "Unicode whitespace and code points match Go");
assert.match(boardSecretValueError("file", " \t\r\n \t\r\n"), /At least 8 characters/);
assert.match(boardSecretValueError("file", "1234567\0\n"), /NUL/);
assert.equal(boardSecretValueError("file", "12345678\n"), "");
assert.equal(boardSecretValueError("env", "12345678"), "");
assert.equal(boardSecretValueError("env", "x".repeat(8192)), "");
assert.match(boardSecretValueError("env", "x".repeat(8193)), /At most 8192 characters; this is 8193/);
assert.match(boardSecretValueError("env", "line-one\nline-two"), /One line/);
assert.equal(boardSecretValueError("file", "line-one\nline-two"), "");
assert.equal(boardSecretValueError("file", "x".repeat(16384)), "");
assert.match(boardSecretValueError("file", "x".repeat(16384) + "\n"), /At most 16384 characters/, "padding counts toward the storage ceiling");
assert.match(boardSecretValueError("file", "x".repeat(16385)), /At most 16384/);
assert.equal(boardSecretValueError("env", "😀".repeat(8)), "", "eight characters of four bytes each");
assert.match(boardSecretValueError("env", "😀".repeat(8193)), /8193/, "counted as characters, not UTF-16 units");
assert.equal(boardSecretValueError("env", "abcdefg\ud800"), "Only text can be kept.");

// Where a board secret stands on a machine, from its `board_secrets` item.
const bs = (entries, { reportedAt = 1000 } = {}) => ({
  machine_id: "m2", name: "desk", online: true, seal_key: "k",
  readiness: { reported_at: reportedAt, items: [{ key: "agents" }, { key: "board_secrets", board_secrets: entries }] },
});
const desk = bs([{ board: "shop", name: "NPM_TOKEN", as: "env", set: true }, { board: "shop", name: "GCP_KEY", as: "file", set: false }, { board: "other", name: "API_KEY", as: "env", set: true }]);
assert.equal(boardSecretEntries(desk).length, 3);
assert.deepEqual(boardSecretEntries({ readiness: { items: [{ key: "board_secrets" }] } }), [], "an item without entries");
assert.equal(boardSecretEntries({ readiness: { items: [{ key: "mcp_secrets" }] } }), null, "no item");
assert.equal(boardSecretEntries({ readiness: null }), null);
assert.equal(boardSecretState(desk, "shop", "NPM_TOKEN"), "set");
assert.equal(boardSecretState(desk, "shop", "GCP_KEY"), "missing");
assert.equal(boardSecretState(desk, "shop", "API_KEY"), "unseen", "matched on the board");
assert.equal(boardSecretState(desk, "shop", "NEW_ONE"), "unseen", "a name just saved");
const old = { ...desk, readiness: { reported_at: 1000, items: [{ key: "agents" }] } };
assert.equal(boardSecretState(old, "shop", "NPM_TOKEN"), "old", "no item: too old to keep them");
// "Not seen yet" is judged by the machine's own reports, never this browser's clock: `reportedBefore` is
// its reported_at when the name was saved, and it stays unseen until it reports again.
assert.equal(boardSecretState(old, "shop", "NPM_TOKEN", { reportedBefore: 1000 }), "unseen", "no report since the name was saved");
assert.equal(boardSecretState({ ...old, readiness: { ...old.readiness, reported_at: 1001 } }, "shop", "NPM_TOKEN", { reportedBefore: 1000 }), "old", "it reported since, still without the item");
assert.equal(boardSecretState(old, "shop", "NPM_TOKEN", { reportedBefore: undefined }), "old", "nothing saved from this page");
// A browser clock hours ahead of the board's or behind it changes nothing: no wall-clock time is compared.
const realNow = Date.now;
for (const skew of [3 * 3600_000, -3 * 3600_000]) {
  Date.now = () => realNow() + skew;
  assert.equal(boardSecretState(old, "shop", "NPM_TOKEN", { reportedBefore: 1000 }), "unseen", `skew ${skew}`);
  assert.equal(boardSecretState({ ...old, readiness: { ...old.readiness, reported_at: 5000 } }, "shop", "NPM_TOKEN", { reportedBefore: 1000 }), "old", `skew ${skew}`);
}
Date.now = realNow;
assert.equal(boardSecretState({ ...old, readiness: { ...old.readiness, reported_at: 0 } }, "shop", "NPM_TOKEN", { reportedBefore: 0 }), "unseen", "a machine whose report has no time yet");
assert.equal(boardSecretState({ readiness: null }, "shop", "NPM_TOKEN"), "unknown");

// Whether a value can be sent there, and why not: offline first, then too old, then no key.
assert.equal(boardSendBlocker(desk), null);
assert.match(boardSendBlocker({ ...desk, online: false }).reason, /desk is offline/);
assert.match(boardSendBlocker({ ...old, online: false }).reason, /offline/);
assert.deepEqual(boardSendBlocker(old), { reason: "Update dutyboard on desk before it can keep board secrets: run", fix: UPDATE_COMMAND });
assert.equal(UPDATE_COMMAND, "alt update altlimit/dutyboard && dutyboard --service", "the command the function's refusal gives");
assert.equal(boardSendBlocker({ ...old, seal_key: "" }, { reportedBefore: 1000 }).fix, "dutyboard --secrets", "a name just saved is not a reason to update; a missing key still is");
assert.equal(boardSendBlocker(old, { reportedBefore: 1000 }), null);
assert.equal(boardSendBlocker({ ...old, readiness: { ...old.readiness, reported_at: 1001 } }, { reportedBefore: 1000 }).fix, UPDATE_COMMAND, "reported since: too old after all");
assert.match(boardSendBlocker({ ...desk, seal_key: "" }).reason, /no key to encrypt to/);
assert.equal(boardSendBlocker({ ...desk, readiness: null }), null, "never reported: nothing says it is too old");
Object.defineProperty(globalThis, "crypto", { value: {}, configurable: true });
assert.match(boardSendBlocker(desk).reason, /browser cannot encrypt/);
Object.defineProperty(globalThis, "crypto", subtle);

assert.equal(storingRequest({ requests: [{ kind: "board_secrets", status: "running", request_id: "r2" }] }), null, "an MCP request is asked for by default");
assert.equal(storingRequest({ requests: [{ kind: "board_secrets", status: "running", request_id: "r2" }] }, "board_secrets").request_id, "r2");
assert.equal(storingRequest({ requests: [{ kind: "mcp_secrets", status: "pending" }] }, "board_secrets"), null);

// Sending one: a `board_secrets` request holding only the envelope, which opens to `{ v: 1, secrets }`.
calls.length = 0;
const fileValue = "-----BEGIN KEY-----\nabc\n-----END KEY-----\n";
await sendSecrets(fakeApi, machine, [{ board: "shop", name: "GCP_KEY", value: fileValue }], "board_secrets");
assert.equal(calls.length, 1);
assert.deepEqual(Object.keys(calls[0].body).sort(), ["kind", "machine_id", "seal_key", "sealed"]);
assert.equal(calls[0].body.kind, "board_secrets");
assert.ok(!JSON.stringify(calls[0].body).includes("BEGIN KEY"), "no plaintext leaves the browser");
assert.deepEqual(await openEnvelope(calls[0].body.sealed), { v: 1, secrets: [{ board: "shop", name: "GCP_KEY", value: fileValue }] });

console.log("secrets-check: ok");
