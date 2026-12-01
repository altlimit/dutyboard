#!/usr/bin/env node
// The console's MCP secrets path (app/src/lib/secrets.js): what a machine's report says per secret,
// when a value can be sent, the Authorization scheme, the board form's name rows, and that what is
// sent is one `mcp_secrets` request whose envelope only the machine's key opens.
import assert from "node:assert/strict";
import {
  addSecretName,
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

console.log("secrets-check: ok");
