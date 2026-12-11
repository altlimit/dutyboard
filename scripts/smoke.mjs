#!/usr/bin/env node
// End-to-end exercise of the state machine against a running deployment.
//
//   altengine dev && npm run setup      # in another terminal
//   npm run smoke
//
// This walks the whole spec: the queue's ordering, the single-active invariant, the
// non-blocking checkpoint, the interrupt that blocks a parent behind a child it spawned,
// the resolution that puts a parked duty back at the front with its answer attached, and
// the MCP surface. It asserts, so a regression fails here rather than in an agent's loop.
//
// It creates a throwaway project and deletes it at the end.
//
// It creates three end-user accounts, plus a full board's members on the emulator. Deleting users
// is a control-plane action needing a key this script has no
// business holding. On a laptop they vanish with the emulator's data directory. Anywhere
// else they are real accounts that accumulate one set per run, so `npm run smoke` is a
// development tool and the warning below says so at the moment it would matter.
//
// It will usually refuse to run against a properly configured deployment anyway: sign-up
// should be off there (see README), and these accounts are made through the public
// sign-up route.

import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { ROUTE_PATHS } from "../functions/src/index.js";
import { MAX_MEMBERS } from "../functions/src/members.js";
import { socketTarget } from "../app/src/lib/livesocket.js";

const PKG_VERSION = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;

const BASE = (process.env.ALTENGINE_URL || "http://127.0.0.1:9191").replace(/\/+$/, "");
const FN = process.env.DUTYBOARD_FN_INSTANCE || "dutyboard";
const DS = process.env.DUTYBOARD_DATASTORE || "dutyboard";
const AUTH = process.env.DUTYBOARD_AUTH || "dutyboard-auth";
const FN_NAME = process.env.DUTYBOARD_FN_NAME || "board";
const API = process.env.DUTYBOARD_API || (BASE.includes("altengine.net") ? `https://${FN}-fn.altengine.app/${FN_NAME}` : `${BASE}/fn/${FN}/${FN_NAME}`);

const LOCAL = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:|\/|$)/.test(BASE);
if (!LOCAL) {
  console.log(`!  ${BASE} is not a local emulator.`);
  console.log(`   This run will leave three end-user accounts behind on '${AUTH}' that it cannot delete.\n`);
}

let passed = 0;
const failures = [];

function check(label, cond, detail) {
  if (cond) {
    passed++;
    console.log(`  ✓ ${label}`);
  } else {
    failures.push(label);
    console.log(`  ✗ ${label}${detail === undefined ? "" : `\n      got: ${JSON.stringify(detail)}`}`);
  }
}

async function call(path, body, token, { expectStatus, board, version, guards, headers } = {}) {
  const res = await fetch(API + path, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      // How a machine key says which of its boards a call is about.
      ...(board ? { "x-dutyboard-board": board } : {}),
      // What the daemon is running right now, sent on every call.
      ...(version ? { "x-dutyboard-version": version } : {}),
      // What the daemon's bridge guards for its sessions, said on each of its calls.
      ...(guards ? { "x-dutyboard-guards": guards } : {}),
      ...(headers || {}),
    },
    body: JSON.stringify(body || {}),
  });
  const json = await res.json().catch(() => ({}));
  if (expectStatus !== undefined) return { status: res.status, json };
  if (!res.ok) throw new Error(`${path} → ${res.status} ${JSON.stringify(json)}`);
  return json;
}

async function authCall(path, body) {
  const res = await fetch(`${BASE}/v1/auth/${encodeURIComponent(AUTH)}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`auth ${path} → ${res.status} ${JSON.stringify(json)}`);
  return json;
}

const titles = (poll) => poll.runnable_duties.map((d) => d.title);

/** One document, read the way the console reads it. */
async function dsGet(collection, key, token) {
  const res = await fetch(
    `${BASE}/v1/datastore/${encodeURIComponent(DS)}/ns/_default/col/${collection}/documents/get`,
    {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ keys: [key] }),
    },
  );
  const json = await res.json().catch(() => ({}));
  const doc = (json.documents || [])[0];
  return doc ? { ...doc.data, key: String(doc.key) } : {};
}

/** A datastore query, read the way the console reads it. A query that matches nothing may omit
 *  `documents` rather than sending an empty array, so it is defaulted here as the console does. */
async function dsQuery(collection, req, token) {
  const res = await fetch(`${BASE}/v1/datastore/${encodeURIComponent(DS)}/ns/_default/col/${collection}/query`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify(req),
  });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, json, docs: json.documents || [] };
}

async function dsAggregate(collection, req, token) {
  const res = await fetch(`${BASE}/v1/datastore/${encodeURIComponent(DS)}/ns/_default/col/${collection}/aggregate`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify(req),
  });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, json, groups: json.groups || [] };
}

/**
 * What the console does before its first direct read: ask the function whether this token can
 * read what the person is allowed to, and refresh it if not. Returns the token to use.
 *
 * Reads are scoped by a rule with two branches — rows you own, or rows on a board in your
 * `boards` claim — and a rule naming a claim the account does not have refuses the WHOLE read.
 * A fresh account has no such claim until the function writes it.
 */
async function withAccess(tokens) {
  const res = await call("/me/access", {}, tokens.id_token);
  if (!res.refresh) return tokens.id_token;
  const t = await authCall("/token/refresh", { refresh_token: tokens.refresh_token });
  tokens.refresh_token = t.refresh_token;
  return (tokens.id_token = t.id_token);
}

/** Pair a machine the way a daemon does, approved by `humanToken`. */
async function pair(humanToken, name) {
  const started = await call("/connect/start", { name, os: "linux", arch: "amd64", cli_version: "smoke" });
  await call("/connect/approve", { user_code: started.user_code }, humanToken);
  return call("/connect/poll", { device_code: started.device_code });
}

/** One MCP call, as a daemon's local proxy makes it: the machine key, and the board named. */
async function machineTool(key, board, name, args) {
  const res = await fetch(`${API}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${key}`, "x-dutyboard-board": board },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  return (await res.json()).result;
}

/**
 * A daemon's socket: connect with a minted token, subscribe, and collect every delivery so a test
 * can wait for the one it expects. Resolves once the platform acknowledges the subscription —
 * before that, presence would not show the machine and a test would race it.
 */
function openSocket(minted) {
  const { url, protocols } = socketTarget(minted, BASE, "/v1/channel/dutyboard-live/subscribe");
  const frames = [];
  const ws = new WebSocket(url, protocols);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("socket did not subscribe within 5s")), 5000);
    ws.onmessage = (ev) => {
      let frame;
      try {
        frame = JSON.parse(ev.data);
      } catch {
        return;
      }
      if (frame.type === "subscribed") {
        clearTimeout(timer);
        resolve(socket);
      } else if (frame.channel) frames.push(frame);
    };
    ws.onerror = () => reject(new Error("socket error"));
    ws.onopen = () => ws.send(JSON.stringify({ type: "subscribe", channels: minted.channels }));
    const socket = {
      async next(pred, ms = 3000) {
        const until = Date.now() + ms;
        for (;;) {
          const hit = frames.find(pred);
          if (hit || Date.now() > until) return hit || null;
          await new Promise((r) => setTimeout(r, 50));
        }
      },
      close: () => ws.close(),
    };
  });
}

/** Retry `probe` until it returns true or `ms` passes. For state that settles asynchronously —
 *  presence after a socket closes — where asserting on the first read would make a flaky test. */
async function eventually(probe, ms = 3000) {
  const until = Date.now() + ms;
  for (;;) {
    if (await probe()) return true;
    if (Date.now() > until) return false;
    await new Promise((r) => setTimeout(r, 100));
  }
}

/**
 * The emulator's tasks service, asked of the emulator rather than the deployment, so that a setup that
 * failed to give the deployment its queue still fails here. `offered` is false before altengine 0.2.35,
 * which answers the admin path with its web UI; `instance` is the deployment's, when setup made it.
 */
async function emulatorTasks() {
  const res = await fetch(`${BASE}/admin/tasks`);
  if (!(res.headers.get("content-type") || "").includes("application/json")) return { offered: false, instance: null };
  const instances = (await res.json()).instances || [];
  return { offered: true, instance: instances.find((i) => i.name === "dutyboard-tasks") || null };
}

async function main() {
  console.log(`DutyBoard smoke test → ${API}\n`);

  const health = await fetch(`${API}/health`).then((r) => r.json());
  check("health responds", health.ok === true, health);
  // A version that lies is worse than no version: it is the first thing anyone reads when
  // deciding whether a bug is already fixed. It was written out three times, twice as
  // copies nobody would think to update at release.
  check(`and reports the package version (${PKG_VERSION})`, health.version === PKG_VERSION, health);
  // If this is false the claim race below still passes on a quiet machine and fails in
  // production, which is the worst way to find out.
  check("the single-holder constraint is in place", health.single_holder === true, health);
  check("and the one that keeps two writes of a board's row from undoing each other", health.board_writes === true, health);
  check("and the same for a note's row", health.note_writes === true, health);
  // The provisioner records where the console is; a machine being paired reads it here.
  check("it says where the console is", /^https?:\/\//.test(health.console_url || ""), health);

  // --- a person, a board, and a token for an agent ------------------------
  const email = `smoke_${Date.now()}@example.test`;
  const signup = await authCall("/signup", { email, name: "Smoke Tester", password: "correct-horse-battery-staple" });
  check("signed up a human", !!signup.id_token);

  // The hazard sharing introduced, pinned: a token issued before the account has a `boards`
  // claim cannot read even its own rows, because the rule's member branch names that claim and
  // a missing claim denies the whole rule. This is why the console syncs before reading.
  const bare = await dsQuery("projects", { where: [{ field: "owner_uid", op: "=", value: "x" }], limit: 1 }, signup.id_token);
  check("a token without the boards claim is refused a direct read", bare.status === 403, bare.status);
  const human = await withAccess(signup);
  const synced = await dsQuery("projects", { where: [{ field: "owner_uid", op: "=", value: "x" }], limit: 1 }, human);
  check("and the same account reads once the function has given it the claim", synced.status === 200, synced.json);

  const projectId = `smoke-${Date.now().toString(36)}`;
  const bystanderEmail = `bystander_${Date.now()}@example.test`;
  const other0 = await authCall("/signup", {
    email: bystanderEmail,
    name: "Bystander",
    password: "correct-horse-battery-staple",
  });

  const project = await call("/projects/create", { name: "Smoke Board", project_id: projectId }, human);
  check("created a board", project.project_id === projectId, project);

  // One call for what the console needs before it can draw anything.
  const opened = await call("/board/open", { project_id: projectId }, human);
  check("opening a board returns the board", opened.project && opened.project.name === "Smoke Board", opened.project);
  check("with its agents", Array.isArray(opened.agents), opened);
  check("and a channel token to subscribe with", !!(opened.live && opened.live.token), Object.keys(opened.live || {}));
  const strangerOpen = await call("/board/open", { project_id: projectId }, other0.id_token, { expectStatus: true });
  check("but not to someone who does not own it", strangerOpen.status === 403, strangerOpen);

  const minted = await call("/tokens/mint", { project_id: projectId, name: "smoke agent", default_agent_id: "alpha" }, human);
  const agent = minted.token;
  check("minted an agent token", typeof agent === "string" && agent.startsWith("db_"));
  check("the token is scoped to the board", minted.project_id === projectId, minted);

  // An agent token must never reach a board it was not minted for.
  const wrongBoard = await call("/duty/poll", { project_id: "some-other-board" }, agent, { expectStatus: true });
  check("agent token refuses another board", wrongBoard.status === 403, wrongBoard);

  // --- an empty board -----------------------------------------------------
  let poll = await call("/duty/poll", { agent_id: "alpha" }, agent);
  check("empty board polls clean", poll.active_duty === null && poll.runnable_duties.length === 0, poll);

  // --- the human fills the roadmap ---------------------------------------
  const later = await call(
    "/duty/enqueue",
    { project_id: projectId, title: "Write the docs", brief: "Document the deploy flow.", priority: "backlog" },
    human,
  );
  const soon = await call(
    "/duty/enqueue",
    { project_id: projectId, title: "Configure auth provider", brief: "Implement authentication for user endpoints.", priority: "next" },
    human,
  );
  check("enqueued two duties", !!later.duty_id && !!soon.duty_id);

  poll = await call("/duty/poll", { agent_id: "alpha" }, agent);
  check("queue is ordered by priority", titles(poll)[0] === "Configure auth provider", titles(poll));
  check("both duties are runnable", poll.runnable_duties.length === 2, titles(poll));
  check("origin is recorded as human", poll.runnable_duties[0].origin === "human", poll.runnable_duties[0]);

  // --- claim, and the single-active invariant ----------------------------
  const claim = await call("/duty/claim", { duty_id: soon.duty_id, agent_id: "alpha" }, agent);
  check("claimed the top duty", claim.status === "active", claim);
  check("claim returns the full brief", claim.duty.brief.endsWith("user endpoints."), claim.duty);

  const second = await call("/duty/claim", { duty_id: later.duty_id, agent_id: "alpha" }, agent, { expectStatus: true });
  check("a second claim is refused", second.status === 409, second);

  // Two agents reaching for the SAME duty at the same instant.
  //
  // On its OWN board, because a contended claim leaves agent rows and a held duty behind
  // and every count later in this file would quietly absorb them — which is how a suite
  // starts asserting whatever it happens to produce.
  //
  // This is the invariant the product rests on, and it did not hold. The original guard
  // was a compare-after-write: claim, then re-read and check you are the one named. Both
  // claimers wrote, then both read, and whoever read before the other wrote saw itself.
  // Two in ten claims were won twice. It is now a unique index on agents.active_duty_id,
  // so the datastore refuses the second write and the losing transaction never lands.
  const racePid = `smoke-race-${Date.now()}`;
  await call("/projects/create", { name: "Race", project_id: racePid }, human);
  const raceAgent = (await call("/tokens/mint", { project_id: racePid, name: "racers" }, human)).token;
  let soleWinner = 0;
  const ROUNDS = 5;
  for (let i = 0; i < ROUNDS; i++) {
    const target = await call("/duty/enqueue", { project_id: racePid, title: `contended ${i}`, brief: "two agents want this" }, human);
    const results = await Promise.all(
      ["one", "two", "three"].map((who) =>
        call("/duty/claim", { duty_id: target.duty_id, agent_id: `${who}-${i}` }, raceAgent, { expectStatus: true }),
      ),
    );
    const wins = results.filter((r) => r.status === 200);
    if (wins.length === 1) soleWinner++;
    else console.log(`      round ${i}: ${wins.length} winners — ${results.map((r) => r.status).join("/")}`);
    if (wins.length) {
      const row = await dsGet("duties", target.duty_id, human);
      if (row.assigned_agent_id !== wins[0].json.duty.assigned_agent_id) soleWinner = -1;
    }
  }
  check(`three agents race for one duty, ${ROUNDS} times, and exactly one wins each`, soleWinner === ROUNDS, soleWinner);

  {
    // A delayed duty must survive an early claim unchanged, then use the real claim mutex.
    const delayPid = `smoke-delayed-${Date.now()}`;
    await call("/projects/create", { name: "Delayed race", project_id: delayPid, runner: { parallel: 1 } }, human);
    const delayAgent = (await call("/tokens/mint", { project_id: delayPid, name: "delayed racers" }, human)).token;
    const delayed = await call("/duty/enqueue", { project_id: delayPid, title: "Delayed race", brief: "One retry", priority: "delayed", delay_seconds: 2, external_ref: "delayed-race" }, human);
    const early = await call("/duty/claim", { duty_id: delayed.duty_id, agent_id: "delayed-one" }, delayAgent, { expectStatus: true });
    check("early delayed claim returns 409 and the server deadline", early.status === 409 && early.json.error?.details?.eligible_at === delayed.eligible_at, early);
    const beforeDelay = await dsGet("duties", delayed.duty_id, human);
    check("early claim keeps duty queued without holder or lane", beforeDelay.status === "queued" && !beforeDelay.holder && !beforeDelay.lane, beforeDelay);
    const delayPoll = await call("/duty/poll", { agent_id: "delayed-one", limit: 10 }, delayAgent);
    check("poll excludes a future duty", !delayPoll.runnable_duties.some(d => d.id === delayed.duty_id));
    const repeatedDelay = await call("/duty/enqueue", { project_id: delayPid, title: "Delayed race", brief: "One retry", priority: "delayed", delay_seconds: 10, external_ref: "delayed-race" }, human);
    check("repeated filing keeps original delay", repeatedDelay.eligible_at === delayed.eligible_at && repeatedDelay.delay_seconds === 2);
    await new Promise(resolve => setTimeout(resolve, Math.max(0, delayed.eligible_at - Date.now())));
    // The host clock can step back after the wait (WSL does, by up to ~2 s); while the server still
    // calls the duty early, both claimers are refused with its deadline, so race again.
    let delayedRace;
    for (let tries = 0; tries < 10; tries++) {
      delayedRace = await Promise.all(["delayed-one", "delayed-two"].map(agent_id => call("/duty/claim", { duty_id: delayed.duty_id, agent_id }, delayAgent, { expectStatus: true })));
      if (!delayedRace.every(r => r.status === 409 && r.json?.error?.details?.eligible_at)) break;
      await new Promise(resolve => setTimeout(resolve, 500));
    }
    check("two claimers at expiry have exactly one winner", delayedRace.filter(r => r.status === 200).length === 1 && delayedRace.filter(r => r.status === 409).length === 1, delayedRace.map(r => r.status));
    const delayedWinner = await dsGet("duties", delayed.duty_id, human);
    check("expired delayed duty has one holder and lane", delayedWinner.status === "active" && !!delayedWinner.holder && !!delayedWinner.lane, delayedWinner);

    await call("/projects/delete", { project_id: delayPid, confirm: delayPid }, human);
  }

  // The mirror, which was far worse: ONE agent claiming TWO duties at the same instant.
  // The unique index on agents.active_duty_id does not catch it — two different duty ids
  // are two different values — so it needs its own constraint on duties.holder. Before
  // that, fourteen rounds in fifteen left one agent holding two duties.
  let heldTwo = 0;
  for (let i = 0; i < ROUNDS; i++) {
    const [x, y] = await Promise.all([
      call("/duty/enqueue", { project_id: racePid, title: `X${i}`, brief: "one" }, human),
      call("/duty/enqueue", { project_id: racePid, title: `Y${i}`, brief: "two" }, human),
    ]);
    const both = await Promise.all([
      call("/duty/claim", { duty_id: x.duty_id, agent_id: "greedy" }, raceAgent, { expectStatus: true }),
      call("/duty/claim", { duty_id: y.duty_id, agent_id: "greedy" }, raceAgent, { expectStatus: true }),
    ]);
    if (both.filter((r) => r.status === 200).length > 1) heldTwo++;
    for (const d of [x, y]) await call("/duty/update", { duty_id: d.duty_id, status: "queued" }, human);
  }
  check("one agent cannot win two duties at once", heldTwo === 0, `${heldTwo}/${ROUNDS} rounds held two`);

  await call("/projects/delete", { project_id: racePid, confirm: racePid }, human);

  poll = await call("/duty/poll", { agent_id: "alpha" }, agent);
  check("poll reports the held duty", poll.active_duty && poll.active_duty.id === soon.duty_id, poll.active_duty);
  check("a held duty is not also runnable", !titles(poll).includes("Configure auth provider"), titles(poll));

  // --- being told a duty needs you ----------------------------------------
  const myChannel = await call("/live/me", {}, human);
  check("a person gets a channel of their own", myChannel.channels.length === 1 && /^user\./.test(myChannel.channels[0]), myChannel.channels);
  const agentMe = await call("/live/me", {}, agent, { expectStatus: true });
  check("and an agent token does not", agentMe.status === 403, agentMe);
  const mySocket = await openSocket(myChannel);
  const pushKeyA = await call("/push/key", {}, human, { expectStatus: true });
  if (pushKeyA.status === 501) {
    // The emulator implements only digest of Web Crypto. scripts/webpush-check.mjs proves the crypto;
    // a hosted deployment is where a push is actually made.
    check("without Web Crypto, push says it is unavailable rather than failing", /Web Crypto/.test(JSON.stringify(pushKeyA.json)), pushKeyA.json);
  } else {
    const pushKeyB = await call("/push/key", {}, human);
    check(
      "the deployment has one VAPID key, made on first use",
      pushKeyA.json.public_key === pushKeyB.public_key && Buffer.from(pushKeyB.public_key, "base64url").length === 65,
      pushKeyA,
    );
  }
  const device = {
    endpoint: `https://fcm.googleapis.com/fcm/send/smoke-${Date.now()}`,
    keys: { p256dh: Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 1)]).toString("base64url"), auth: Buffer.alloc(16, 7).toString("base64url") },
  };
  const notAPushService = await call("/push/subscribe", { subscription: { ...device, endpoint: "https://evil.example/push" } }, human, { expectStatus: true });
  check("a subscription must point at a real push service", notAPushService.status === 400, notAPushService);
  check("a device can be subscribed", (await call("/push/subscribe", { subscription: device, label: "smoke" }, human)).ok === true);
  const strangerRemoves = await call("/push/unsubscribe", { endpoint: device.endpoint }, other0.id_token);
  check("nobody else can turn it off", strangerRemoves.removed === false, strangerRemoves);
  // Turned off again before the duty below parks: a push to a made-up endpoint would reach the internet.
  check("and its owner can", (await call("/push/unsubscribe", { endpoint: device.endpoint }, human)).removed === true);

  // --- the non-blocking checkpoint ---------------------------------------
  const parked = await call(
    "/duty/checkpoint",
    {
      duty_id: soon.duty_id,
      agent_id: "alpha",
      kind: "question",
      message: "Which provider should we use?",
      suggested_options: ["Custom JWT", "GitHub OAuth"],
      set_status: "needs_decision",
    },
    agent,
  );
  check("checkpoint parks the duty", parked.state === "needs_decision", parked);
  const told = await mySocket.next((f) => f.channel === myChannel.channels[0] && f.data && f.data.t === "needs_you" && f.data.duty_id === soon.duty_id);
  check(
    "the board's owner is told, on their own channel, with the question and where to answer it",
    told && /Which provider should we use\?/.test(told.data.body) && told.data.url === `#/b/${projectId}/d/${soon.duty_id}`,
    told,
  );
  mySocket.close();

  if (LOCAL) {
    const noticeBoard = `${projectId}-notices`;
    await call("/projects/create", { project_id: noticeBoard, name: "Full notification board" }, human);
    const recipients = [];
    try {
      const people = [human];
      for (let i = 0; i < MAX_MEMBERS; i++) {
        const email = `${noticeBoard}-${i}@example.test`;
        const { id_token } = await authCall("/signup", { email, name: `Member ${i + 1}`, password: "correct-horse-battery-staple" });
        await call("/board/members/add", { project_id: noticeBoard, email }, human);
        people.push(id_token);
      }
      for (const person of people) {
        const minted = await call("/live/me", {}, person);
        recipients.push({ channel: minted.channels[0], socket: await openSocket(minted) });
      }
      const { token } = await call("/tokens/mint", { project_id: noticeBoard, name: "Watch readings", default_agent_id: "watcher" }, human);
      const { duty_id } = await call("/duty/enqueue", { project_id: noticeBoard, title: "Check readings", brief: "Summarize the readings." }, human);
      await call("/duty/claim", { duty_id }, token);
      await call("/duty/checkpoint", { duty_id, kind: "question", message: "Which readings?", set_status: "needs_decision" }, token);
      const frames = await Promise.all(recipients.map(({ channel, socket }) =>
        socket.next(f => f.channel === channel && f.data?.t === "needs_you" && f.data.duty_id === duty_id)));
      const received = frames.filter(Boolean).length;
      check("Needs you reaches the owner and every member on a full board with no push subscriptions",
        received === MAX_MEMBERS + 1, `${received}/${MAX_MEMBERS + 1} received the live event`);
    } finally {
      for (const { socket } of recipients) socket.close();
      await call("/projects/delete", { project_id: noticeBoard, confirm: noticeBoard }, human);
    }
  }

  poll = await call("/duty/poll", { agent_id: "alpha" }, agent);
  check("parking frees the agent", poll.active_duty === null, poll.active_duty);
  check("the parked duty leaves the queue", !titles(poll).includes("Configure auth provider"), titles(poll));

  // --- an agent interrupts itself ----------------------------------------
  await call("/duty/claim", { duty_id: later.duty_id, agent_id: "alpha" }, agent);
  const blocker = await call(
    "/duty/enqueue",
    {
      title: "Add index to users.oauth_id",
      brief: "Discovered a slow lookup while writing the docs.",
      priority: "immediate_blocker",
      spawned_by: later.duty_id,
      agent_id: "alpha",
    },
    agent,
  );
  check("an immediate blocker blocks its parent", blocker.blocked_duty_id === later.duty_id, blocker);
  check("the new duty is queued", blocker.status === "queued", blocker);

  poll = await call("/duty/poll", { agent_id: "alpha" }, agent);
  check("the interrupt frees the agent", poll.active_duty === null, poll.active_duty);
  check("the blocker is now top of the queue", titles(poll)[0] === "Add index to users.oauth_id", titles(poll));
  check("agent-created work is marked as such", poll.runnable_duties[0].origin === "agent", poll.runnable_duties[0]);

  // --- finishing the child releases the parent ----------------------------
  await call("/duty/claim", { duty_id: blocker.duty_id, agent_id: "alpha" }, agent);
  const done = await call(
    "/duty/complete",
    { duty_id: blocker.duty_id, agent_id: "alpha", outcome_summary: "Added a composite index on (oauth_id, created)." },
    agent,
  );
  check("completing the child unblocks the parent", done.unblocked_duty_id === later.duty_id, done);

  const noSummary = await call("/duty/complete", { duty_id: later.duty_id, agent_id: "alpha" }, agent, { expectStatus: true });
  check("completing without a summary is refused", noSummary.status === 400, noSummary);

  // --- done was wrong -----------------------------------------------------
  //
  // `done` is an agent's claim, not a fact. The transition back exists because the
  // alternatives are worse: editing the status by hand says nothing about what went wrong
  // and leaves the duty in the finished index, and a new duty starts a second history for
  // the same job. What is asserted here is that the REASON survives — on the thread, on the
  // row, and in what the next agent to claim it is handed.
  const shipped = await call(
    "/duty/enqueue",
    { project_id: projectId, title: "Ship the CSV export", brief: "A button on the board that downloads every duty." },
    human,
  );
  await call("/duty/claim", { duty_id: shipped.duty_id, agent_id: "alpha" }, agent);
  await call(
    "/duty/complete",
    { duty_id: shipped.duty_id, agent_id: "alpha", outcome_summary: "Added GET /export.csv and a button on the board." },
    agent,
  );

  const agentReopen = await call("/duty/reopen", { duty_id: shipped.duty_id, note: "mine now" }, agent, { expectStatus: true });
  check("an agent cannot send a duty back", agentReopen.status === 403, agentReopen);

  const noNote = await call("/duty/reopen", { duty_id: shipped.duty_id }, human, { expectStatus: true });
  check("and a person cannot send one back without saying why", noNote.status === 400, noNote);

  const sentBack = await call(
    "/duty/reopen",
    { duty_id: shipped.duty_id, note: "The button 500s on a board with no duties." },
    human,
  );
  check("a finished duty can be sent back", sentBack.status === "queued", sentBack);
  check("it goes to the front of the queue", sentBack.priority === "immediate_blocker", sentBack);
  check("and it remembers which way it had finished", sentBack.reopened_from === "done", sentBack);

  const backRow = await dsGet("duties", shipped.duty_id, human);
  check("the outcome it claimed is no longer presented as one", backRow.outcome_summary === null, backRow.outcome_summary);
  check("but it is kept", /export\.csv/.test(backRow.previous_outcome || ""), backRow.previous_outcome);

  const backThread = await call("/duty/thread", { duty_id: shipped.duty_id }, human);
  const reopenEntry = (backThread.entries || []).find((e) => e.kind === "reopen");
  check("the reason is on the record", !!reopenEntry && /500s/.test(reopenEntry.message), reopenEntry);
  check("attributed to the person who sent it back", reopenEntry && reopenEntry.author_type === "human", reopenEntry);

  // The part that matters most: an agent that claims this must not read an outcome summary
  // saying the work is done and nothing saying otherwise.
  poll = await call("/duty/poll", { agent_id: "alpha" }, agent);
  const backInQueue = poll.runnable_duties.find((d) => d.id === shipped.duty_id);
  check("it is runnable again", !!backInQueue, titles(poll));
  check("and it carries why it came back", backInQueue && /500s/.test(backInQueue.reopened?.note || ""), backInQueue);
  check(
    "along with what the last attempt claimed",
    backInQueue && /export\.csv/.test(backInQueue.reopened?.previous_outcome || ""),
    backInQueue && backInQueue.reopened,
  );

  // Deleting a duty an agent holds frees the agent: before, the agent row kept naming the deleted
  // duty and every later claim by that agent was refused as a second active duty.
  const doomed = await call("/duty/enqueue", { project_id: projectId, title: "Deleted mid-work", brief: "gone soon" }, human);
  await call("/duty/claim", { duty_id: doomed.duty_id, agent_id: "alpha" }, agent);
  await call("/duty/checkpoint", { duty_id: doomed.duty_id, agent_id: "alpha", message: "Working record." }, agent);
  await call("/duty/attach", { duty_id: doomed.duty_id, name: "evidence.txt", content_base64: "ZXZpZGVuY2U=" }, human);
  const evidence = (await call("/duty/attachments", { duty_id: doomed.duty_id }, human)).attachments[0];
  await call("/duty/delete", { duty_id: doomed.duty_id, confirm: doomed.duty_id }, human);
  const deletedThread = await call("/duty/thread", { duty_id: doomed.duty_id }, human, { expectStatus: true });
  check("deleting a duty removes its history and file", deletedThread.status === 404 && (await fetch(evidence.url)).status === 404);
  const afterDelete = await call("/duty/enqueue", { project_id: projectId, title: "Next for the same agent", brief: "claimable" }, human);
  const freed = await call("/duty/claim", { duty_id: afterDelete.duty_id, agent_id: "alpha" }, agent, { expectStatus: true });
  check("deleting a held duty frees its agent to claim the next", freed.status === 200, freed.json);
  await call("/duty/update", { duty_id: afterDelete.duty_id, status: "queued" }, human);
  await call("/duty/delete", { duty_id: afterDelete.duty_id, confirm: afterDelete.duty_id }, human);

  const twice = await call("/duty/reopen", { duty_id: shipped.duty_id, note: "again" }, human, { expectStatus: true });
  check("a duty that is already queued cannot be sent back", twice.status === 409, twice);

  // Round two, because the count is the only way to see a duty that keeps coming back.
  await call("/duty/claim", { duty_id: shipped.duty_id, agent_id: "alpha" }, agent);
  await call("/duty/complete", { duty_id: shipped.duty_id, agent_id: "alpha", outcome_summary: "Fixed the empty case." }, agent);
  const again = await call("/duty/reopen", { duty_id: shipped.duty_id, note: "Still 500s, now on a board with one duty." }, human);
  check("sending it back a second time is counted", again.reopen_count === 2, again);

  // The write answers with what it wrote, so a caller never has to re-read the thread to
  // find out what it just said.
  const noted = await call("/duty/checkpoint", { duty_id: later.duty_id, agent_id: "alpha", kind: "note", message: "a note" }, agent);
  check("a checkpoint returns the entry it created", noted.entry && noted.entry.id && noted.entry.message === "a note", noted);
  check("attributed to its author", noted.entry.author_type === "agent" && noted.entry.author_id === "alpha", noted.entry);

  // --- files on a duty ----------------------------------------------------
  //
  // The whole point is that the bytes never touch the function: it signs a URL, the caller
  // PUTs to it, and a reader gets a short-lived URL back. So this test does the PUT.
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64",
  );
  const mint = await call(
    "/duty/attach",
    { duty_id: later.duty_id, agent_id: "alpha", name: "evidence.png", size: png.length, content_type: "image/png" },
    agent,
  );
  check("an agent can reserve an attachment", !!mint.upload_url && !!mint.attachment_id, mint);

  const tooBig = await call(
    "/duty/attach",
    { duty_id: later.duty_id, agent_id: "alpha", name: "huge.bin", size: 60 * 1024 * 1024 },
    agent,
    { expectStatus: true },
  );
  check("and is refused one that is too big, before uploading it", tooBig.status === 400, tooBig.status);

  const put = await fetch(mint.upload_url, { method: "PUT", headers: mint.required_headers, body: png });
  check("the bytes go straight to storage", put.status === 200 || put.status === 204, put.status);

  const files = await call("/duty/attachments", { duty_id: later.duty_id }, human);
  const file = (files.attachments || [])[0] || {};
  check("the owner sees the file", file.name === "evidence.png" && file.size === png.length, files);
  check("attributed to the agent that added it", file.author_type === "agent" && file.author_id === "alpha", file);
  check("with a URL that is not the public one", !!file.url && !file.pending, file);

  const fetched = await fetch(file.url);
  const bytes = Buffer.from(await fetched.arrayBuffer());
  check("and the bytes come back byte for byte", fetched.status === 200 && bytes.equals(png), `${fetched.status} ${bytes.length}B`);

  const counted = await dsGet("duties", later.duty_id, human);
  check("the duty counts it, so a poll need not ask", counted.attachment_count === 1, counted.attachment_count);

  // An agent whose only transport is MCP cannot make a PUT — it holds a list of tools, not
  // an HTTP client — so telling it to attach a screenshot was telling it to do something it
  // could not do. `content_base64` stores the bytes in the call itself.
  //
  // The round trip is compared BYTE FOR BYTE against a payload with every value 0-255 in it,
  // because the first version of this looked perfect: right length, right count, and every
  // byte above 0x7F silently replaced with 253. `atob` was the culprit; a file of the right
  // size full of the wrong bytes is the worst shape a corruption can take.
  const ladder = Uint8Array.from({ length: 256 }, (_, i) => i);
  const asB64 = btoa(String.fromCharCode(...ladder));
  const inlined = await call(
    "/duty/attach",
    { duty_id: soon.duty_id, name: "ladder.bin", content_type: "application/octet-stream", content_base64: asB64 },
    human,
  );
  check("an inline attachment needs no second request", inlined.uploaded === true && inlined.size === 256, inlined);
  const inlineList = await call("/duty/attachments", { duty_id: soon.duty_id }, human);
  const stored = (inlineList.attachments || []).find((a) => a.name === "ladder.bin");
  const ladderBack = new Uint8Array(await (await fetch(stored.url)).arrayBuffer());
  check(
    "and every byte of it survives, including the ones above 0x7F",
    ladderBack.length === 256 && ladderBack.every((b, i) => b === i),
    { length: ladderBack.length, firstBad: [...ladderBack].findIndex((b, i) => b !== i) },
  );

  const tooBigInline = await call(
    "/duty/attach",
    { duty_id: soon.duty_id, name: "huge.bin", content_base64: "A".repeat(3_000_000) },
    human,
    { expectStatus: true },
  );
  check(
    "an oversized inline upload is refused, and named the other path",
    tooBigInline.status === 400 && /upload_url/.test(JSON.stringify(tooBigInline.json)),
    tooBigInline.json,
  );

  // Concurrent uploads each commit their file and count against a current duty revision.
  const beforeConcurrent = (await call("/duty/attachments", { duty_id: soon.duty_id }, human)).attachments.length;
  const three = await Promise.all(
    [1, 2, 3].map((n) =>
      call("/duty/attach", { duty_id: soon.duty_id, name: `c${n}.txt`, size: 5, content_type: "text/plain" }, human),
    ),
  );
  for (const m of three) await fetch(m.upload_url, { method: "PUT", headers: m.required_headers, body: "hello" });
  const countedAfterUploads = await dsGet("duties", soon.duty_id, human);
  const reconciled = await call("/duty/attachments", { duty_id: soon.duty_id }, human);
  const expectedFiles = beforeConcurrent + 3;
  check(
    `three concurrent uploads all land (${beforeConcurrent} → ${expectedFiles})`,
    (reconciled.attachments || []).length === expectedFiles,
    reconciled.attachments && reconciled.attachments.length,
  );
  const healed = await dsGet("duties", soon.duty_id, human);
  check(
    "each upload is counted before the list reconciles the duty",
    countedAfterUploads.attachment_count === expectedFiles && healed.attachment_count === expectedFiles,
    { before: countedAfterUploads.attachment_count, after: healed.attachment_count },
  );

  const unattached = await call("/duty/attachment/delete", { attachment_id: mint.attachment_id }, human);
  check("removing it answers ok", unattached.ok === true, unattached);
  check("and the object is gone from storage", (await fetch(file.url)).status === 404, "still there");
  const afterRemoval = await dsGet("duties", later.duty_id, human);
  check("and the count comes back down", (afterRemoval.attachment_count || 0) === 0, afterRemoval.attachment_count);

  // --- the human answers --------------------------------------------------
  const resolved = await call(
    "/duty/resolve",
    { duty_id: soon.duty_id, resolution_text: "Go with GitHub OAuth." },
    human,
  );
  check("resolving re-queues the duty", resolved.status === "queued", resolved);

  poll = await call("/duty/poll", { agent_id: "alpha", limit: 5 }, agent);
  const resumed = poll.runnable_duties.find((d) => d.id === soon.duty_id);
  check("a resolved duty is runnable again", !!resumed, titles(poll));
  check("and is raised to immediate_blocker", resumed && resumed.priority === "immediate_blocker", resumed);
  // Both duties are immediate_blocker by now (the unblocked parent too), so the tie is
  // broken by age: within a priority the queue is FIFO, which is what makes it predictable.
  check("equal priorities are served oldest first", titles(poll)[0] === "Write the docs", titles(poll));
  check("the resolution rides along", resumed && resumed.unblocked_context.human_resolution === "Go with GitHub OAuth.", resumed);
  check("so does the question that prompted it", resumed && /Custom JWT/.test(resumed.unblocked_context.last_question), resumed && resumed.unblocked_context);

  // An agent may not answer its own question.
  const selfAnswer = await call(
    "/duty/checkpoint",
    { duty_id: soon.duty_id, agent_id: "alpha", kind: "resolution", message: "I'll decide myself." },
    agent,
    { expectStatus: true },
  );
  check("an agent cannot post a resolution", selfAnswer.status === 403, selfAnswer);

  // --- the decision log ---------------------------------------------------
  const thread = await call("/duty/thread", { duty_id: soon.duty_id }, agent);
  const kinds = thread.entries.map((e) => e.kind);
  check("the thread records the question", kinds.includes("question"), kinds);
  check("and the resolution", kinds.includes("resolution"), kinds);
  check("options were kept with the question", !!thread.entries.find((e) => e.metadata && e.metadata.suggested_options), thread.entries);

  // --- MCP ----------------------------------------------------------------
  const rpc = async (method, params, id = 1, token = agent) => {
    const res = await fetch(`${API}/mcp?agent=alpha`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
    });
    return res.status === 202 ? null : res.json();
  };

  const init = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "smoke", version: "0" } });
  check("MCP initializes", init.result.serverInfo.name === "dutyboard", init);
  const tools = await rpc("tools/list", {});
  check("MCP lists the duty tools", tools.result.tools.some((t) => t.name === "duty_poll"), tools.result.tools.map((t) => t.name));

  const mcpPoll = await rpc("tools/call", { name: "duty_poll", arguments: {} });
  check("MCP duty_poll works without repeating the agent id", !mcpPoll.result.isError, mcpPoll.result);
  check("MCP returns structured content", Array.isArray(mcpPoll.result.structuredContent.runnable_duties), mcpPoll.result);

  const mcpBad = await rpc("tools/call", { name: "duty_claim", arguments: { duty_id: "duty_nope" } });
  check("a failing tool answers isError, not a protocol error", mcpBad.result.isError === true, mcpBad);
  check("and says what went wrong", /NOT_FOUND/.test(mcpBad.result.content[0].text), mcpBad.result.content);

  // --- report duties -----------------------------------------------------
  const reportBoard = `${projectId}-reports`;
  await call("/projects/create", { project_id: reportBoard, name: "Report duties" }, human);
  const reportAgent = (await call("/tokens/mint", { project_id: reportBoard, name: "Reporter", default_agent_id: "alpha" }, human)).token;
  const reportBody = { title: "Water levels", brief: "Summarize the readings." };
  const reportTool = async (name, args) => (await rpc("tools/call", { name, arguments: args }, 1, reportAgent)).result;
  const readReport = async duty_id => (await call("/duty/get", { duty_id }, human)).duty;
  for (const name of ["duty_enqueue", "duty_suggest", "duty_complete", "duty_schedule_create", "duty_schedule_update"]) {
    const schema = tools.result.tools.find(tool => tool.name === name)?.inputSchema;
    check(`${name} offers an optional report boolean`, schema?.properties.report?.type === "boolean" && !schema.required?.includes("report"));
  }

  const restReport = await call("/duty/enqueue", { project_id: reportBoard, ...reportBody, report: true }, human);
  check("REST files a report", (await readReport(restReport.duty_id)).report === true);
  await call("/duty/claim", { duty_id: restReport.duty_id }, reportAgent);
  await call("/duty/complete", { duty_id: restReport.duty_id, outcome_summary: "Steady.", report: false }, reportAgent);
  check("REST completion preserves a filed report", (await readReport(restReport.duty_id)).report === true);
  await call("/duty/update", { duty_id: restReport.duty_id, report: false }, human);
  check("REST editing can clear a completed report", (await readReport(restReport.duty_id)).report === undefined);
  const wrongKind = await call("/duty/enqueue", { project_id: reportBoard, ...reportBody, kind: "setup", report: false }, human, { expectStatus: true });
  check("REST refuses report on a non-work duty", wrongKind.status === 400 && /only work duties/.test(wrongKind.json.error?.message), wrongKind);

  const mcpReport = await reportTool("duty_enqueue", { ...reportBody, report: true });
  check("MCP files a report", !mcpReport.isError && (await readReport(mcpReport.structuredContent.duty_id)).report === true, mcpReport);
  const mcpDuty = mcpReport.structuredContent.duty_id;
  await call("/duty/update", { duty_id: mcpDuty, report: false }, human);
  await call("/duty/claim", { duty_id: mcpDuty }, reportAgent);
  const scheduledReport = await reportTool("duty_schedule_create", { ...reportBody, cron: "0 9 * * 1", report: true });
  check("MCP creates a recurring report", !scheduledReport.isError && scheduledReport.structuredContent.schedule.report === true, scheduledReport);
  const reportScheduleId = scheduledReport.structuredContent.schedule.schedule_id;
  const unflaggedSchedule = await reportTool("duty_schedule_update", { schedule_id: reportScheduleId, report: false });
  check("MCP can stop making future runs reports", !unflaggedSchedule.isError && unflaggedSchedule.structuredContent.schedule.report === false, unflaggedSchedule);
  await call("/schedules/update", { schedule_id: reportScheduleId, report: true }, human);
  const reportSchedules = await call("/schedules/list", { project_id: reportBoard }, human);
  check("REST lists a recurring report", reportSchedules.schedules.find(s => s.schedule_id === reportScheduleId)?.report === true);

  const invalidReport = await reportTool("duty_complete", { duty_id: mcpDuty, outcome_summary: "Steady.", report: "true" });
  check("MCP rejects a non-boolean report at completion", invalidReport.isError && /must be true or false/.test(invalidReport.content[0].text), invalidReport);
  const completedReport = await reportTool("duty_complete", { duty_id: mcpDuty, outcome_summary: "Steady.", report: true });
  const savedReport = await readReport(mcpDuty);
  check("MCP completion adds the flag with the outcome", !completedReport.isError && savedReport.report === true && savedReport.status === "done", savedReport);
  await call("/projects/delete", { project_id: reportBoard, confirm: reportBoard }, human);

  // --- the console's own read path ---------------------------------------
  // The browser reads the datastore DIRECTLY with its identity token; row rules on the
  // auth instance AND `owner_uid = you` into every query. This is the half of the design
  // the function never exercises, and getting it wrong shows up as either an empty board
  // or, far worse, someone else's.
  // A query that matches nothing may omit `documents` rather than sending an empty array,
  // so every reader of a query result has to default it — the console does too.
  const mine = await dsQuery("duties", { where: [{ field: "project_id", op: "=", value: projectId }], limit: 50 }, human);
  check("the console can read its own duties", mine.status === 200 && mine.docs.length === 4, mine);

  // The board must show what the agent will take. These are two different queries against
  // two different orderings — the console reads the datastore directly, the scheduler runs
  // in the function — and for a while they disagreed: the column was newest-first while the
  // agent took highest-priority-oldest, under a hint that said "highest priority first".
  const nextForAgent = await call("/duty/poll", { agent_id: "alpha", limit: 1 }, agent);
  const queuedColumn = await dsQuery(
    "duties",
    {
      where: [
        { field: "project_id", op: "=", value: projectId },
        { field: "status", op: "=", value: "queued" },
      ],
      order: [
        { field: "prio_rank", dir: "asc" },
        { field: "created_at", dir: "asc" },
      ],
      limit: 1,
    },
    human,
  );
  const topOfColumn = (queuedColumn.docs[0] || {}).key;
  const agentsNext = (nextForAgent.runnable_duties[0] || {}).id;
  check(
    "the top of the Queued column is the duty an agent claims next",
    !!agentsNext && topOfColumn === agentsNext,
    { column: topOfColumn, agent: agentsNext },
  );

  const myThreads = await dsQuery(
    "threads",
    { where: [{ field: "duty_id", op: "=", value: soon.duty_id }], order: [{ field: "created_at", dir: "asc" }], limit: 50 },
    human,
  );
  check("and the thread on a duty", myThreads.status === 200 && myThreads.docs.length > 0, myThreads.status);

  const myAgents = await dsQuery("agents", { where: [{ field: "project_id", op: "=", value: projectId }], limit: 10 }, human);
  check("and which agents are on the board", myAgents.status === 200 && myAgents.docs.length === 1, myAgents);

  // Agent credentials must be invisible to a browser: `tokens` is not in the rules at all.
  const peek = await dsQuery("tokens", { limit: 10 }, human);
  check("but never the tokens collection", peek.status === 403, peek);

  const noWrite = await fetch(`${BASE}/v1/datastore/${encodeURIComponent(DS)}/ns/_default/col/duties/documents`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${human}` },
    body: JSON.stringify({ documents: [{ key: soon.duty_id, data: { status: "done" } }] }),
  });
  check("and cannot write a duty behind the state machine", noWrite.status === 403, noWrite.status);

  // A second person must not see any of it.
  const other = await authCall("/signup", {
    email: `other_${Date.now()}@example.test`,
    name: "Someone Else",
    password: "correct-horse-battery-staple",
  });
  const theirs = await dsQuery("duties", { where: [{ field: "project_id", op: "=", value: projectId }], limit: 50 }, await withAccess(other));
  check("another person sees none of this board", theirs.status === 200 && theirs.docs.length === 0, theirs.json);

  const theirApi = await call("/duty/poll", { project_id: projectId }, other.id_token, { expectStatus: true });
  check("and cannot reach it through the function either", theirApi.status === 403, theirApi);

  // Naming a duty directly, with no project id to check against. `/duty/thread` used to
  // answer this: it loaded the duty and read its log without ever asking whose it was.
  const theirThread = await call("/duty/thread", { duty_id: soon.duty_id }, other.id_token, { expectStatus: true });
  check("nor read a duty's log by naming its id", theirThread.status === 404, theirThread);
  const theirCheckpoint = await call(
    "/duty/checkpoint",
    { duty_id: soon.duty_id, kind: "note", message: "should not land" },
    other.id_token,
    { expectStatus: true },
  );
  check("nor write to its thread", theirCheckpoint.status === 404, theirCheckpoint);

  // --- a board shared with someone -----------------------------------------
  //
  // A member does the work on a board; the owner keeps what can hurt it or reach outside it.
  // Membership lives in rows the function checks on every write, and is copied into a claim
  // the datastore rules check on every read — so both halves are exercised, and so is the moment
  // they disagree.
  const beforeAdd = await call("/board/members/add", { project_id: projectId, email: bystanderEmail }, other0.id_token, { expectStatus: true });
  check("a stranger cannot add themselves to a board", beforeAdd.status === 403, beforeAdd);

  const noAccount = await call("/board/members/add", { project_id: projectId, email: "nobody-here@example.test" }, human, { expectStatus: true });
  check("adding an email with no account says so", noAccount.status === 404 && /account/.test(JSON.stringify(noAccount.json)), noAccount);

  const added = await call("/board/members/add", { project_id: projectId, email: bystanderEmail.toUpperCase() }, human);
  check("the owner adds someone by email, whatever its case", added.ok === true && added.member.identifier === bystanderEmail, added);

  const roster = await call("/board/members/list", { project_id: projectId }, human);
  check("and they are on the member list", roster.members.some((m) => m.identifier === bystanderEmail) && roster.you === "owner", roster);

  const theirList = await call("/projects/list", {}, other0.id_token);
  check("the board shows up for them as shared", theirList.shared.some((b) => b.project_id === projectId), theirList.shared);
  check("and the list says their token is behind", theirList.refresh === true, theirList.refresh);

  const memberToken = await withAccess(other0);
  const memberRead = await dsQuery("duties", { where: [{ field: "project_id", op: "=", value: projectId }], limit: 50 }, memberToken);
  check("with a refreshed token they read the board's duties directly", memberRead.status === 200 && memberRead.docs.length === 4, memberRead.status);
  const memberColumn = await dsQuery(
    "duties",
    {
      where: [
        { field: "project_id", op: "=", value: projectId },
        { field: "status", op: "=", value: "queued" },
      ],
      order: [
        { field: "prio_rank", dir: "asc" },
        { field: "created_at", dir: "asc" },
      ],
      limit: 1,
    },
    memberToken,
  );
  check("including an ordered column, as the board reads it", memberColumn.status === 200 && (memberColumn.docs[0] || {}).key === topOfColumn, memberColumn.status);
  const memberThread = await dsQuery(
    "threads",
    { where: [{ field: "duty_id", op: "=", value: soon.duty_id }], order: [{ field: "created_at", dir: "asc" }], limit: 50 },
    memberToken,
  );
  check("and a duty's decision log", memberThread.status === 200 && memberThread.docs.length === myThreads.docs.length, memberThread.status);

  // The boards page: one grouped count across every board, the same request the console sends.
  const boardsPageCount = { group: ["project_id", "status"], metrics: [{ fn: "count", as: "n" }, { fn: "max", field: "updated_at", as: "last" }], limit: 500 };
  const ownerCounts = await dsAggregate("duties", boardsPageCount, human);
  const ownerTotal = ownerCounts.groups.filter((g) => g.group.project_id === projectId).reduce((n, g) => n + g.metrics.n, 0);
  check("the boards page counts a board's duties without a board filter", ownerCounts.status === 200 && ownerTotal === memberRead.docs.length, { status: ownerCounts.status, ownerTotal, json: ownerCounts.json });
  const memberCounts = await dsAggregate("duties", boardsPageCount, memberToken);
  const memberTotal = memberCounts.groups.filter((g) => g.group.project_id === projectId).reduce((n, g) => n + g.metrics.n, 0);
  check("and counts a shared board for its member too", memberCounts.status === 200 && memberTotal === ownerTotal, { status: memberCounts.status, memberTotal, json: memberCounts.json });
  const memberAsks = await dsQuery(
    "duties",
    { where: [{ field: "status", op: "=", value: "needs_decision" }], order: [{ field: "updated_at", dir: "asc" }], limit: 8 },
    memberToken,
  );
  check("and lists what needs them across every board they are on", memberAsks.status === 200, { status: memberAsks.status, json: memberAsks.json });
  const memberRunners = await call("/projects/runners", { project_ids: [projectId] }, memberToken);
  check("a member asks which machines work a shared board", Array.isArray(memberRunners.runners[projectId]), memberRunners);

  const memberOpen = await call("/board/open", { project_id: projectId }, memberToken);
  check("the board tells them they are a member", memberOpen.role === "member", memberOpen.role);

  const memberDuty = await call("/duty/enqueue", { project_id: projectId, title: "Filed by a member", brief: "Work from someone the owner added." }, memberToken);
  check("a member adds work to the board", !!memberDuty.duty_id, memberDuty);
  const memberDutyRow = await dsGet("duties", memberDuty.duty_id, human);
  check("and the owner sees it, because the row still names the board's owner", memberDutyRow.owner_uid && memberDutyRow.title === "Filed by a member", memberDutyRow);
  check(
    "the duty records which person filed it, not just that a person did",
    memberDutyRow.created_by === other0.user.uid && memberDutyRow.created_by_name === "Bystander",
    { created_by: memberDutyRow.created_by, created_by_name: memberDutyRow.created_by_name },
  );

  const memberNote = await call("/duty/checkpoint", { duty_id: soon.duty_id, kind: "note", message: "a member's note" }, memberToken);
  check("a member writes on a duty's thread, as themselves", memberNote.entry && memberNote.entry.author_id === other0.user.uid, memberNote.entry);

  const ownerOnly = [
    ["/duty/delete", { duty_id: memberDuty.duty_id, confirm: memberDuty.duty_id }],
    ["/tokens/mint", { project_id: projectId, name: "member's token" }],
    ["/tokens/list", { project_id: projectId }],
    ["/projects/rename", { project_id: projectId, name: "renamed by a member" }],
    ["/projects/delete", { project_id: projectId, confirm: projectId }],
    ["/board/members/add", { project_id: projectId, email }],
    ["/board/members/remove", { project_id: projectId, uid: signup.user.uid }],
    ["/board/members/agents", { project_id: projectId, uid: other0.user.uid, can_run_agents: true }],
    ["/projects/profile", { project_id: projectId, runner: { parallel: 5 } }],
    ["/projects/profile", { project_id: projectId, profile: { secrets: [{ name: "NPM_TOKEN" }] } }],
    ["/projects/profile", { project_id: projectId, profile: { notes: { auto_suggest_hours: 1, delete_when_done: true } } }],
    ["/board/rules/set", { project_id: projectId, body: "rules by a member" }],
    ["/board/rules/accept", { project_id: projectId }],
  ];
  const allowed = [];
  for (const [path, body] of ownerOnly) {
    const res = await call(path, body, memberToken, { expectStatus: true });
    if (res.status < 400) allowed.push(`${path} ${res.status}`);
  }
  check(`a member is refused everything that is the owner's (${ownerOnly.length} tried)${allowed.length ? `: ${allowed.join(", ")}` : ""}`, allowed.length === 0);

  await call("/duty/delete", { duty_id: memberDuty.duty_id, confirm: memberDuty.duty_id }, human);
  check("the owner can delete what a member filed", (await dsGet("duties", memberDuty.duty_id, human)).title === undefined);

  const unshared = await call("/board/members/remove", { project_id: projectId, uid: other0.user.uid }, human);
  check("the owner removes them", unshared.removed === true, unshared);
  const writeAfterRemoval = await call("/duty/enqueue", { project_id: projectId, title: "too late", brief: "no" }, memberToken, { expectStatus: true });
  check("and their next write is refused at once, whatever their token says", writeAfterRemoval.status === 403, writeAfterRemoval);
  const refreshedAfterRemoval = await withAccess(other0);
  const afterHeal = await dsQuery("duties", { where: [{ field: "project_id", op: "=", value: projectId }], limit: 50 }, refreshedAfterRemoval);
  check("and once their token is refreshed they read nothing", afterHeal.status === 200 && afterHeal.docs.length === 0, afterHeal.status);

  // --- unread reports -------------------------------------------------------
  //
  // Each finish of a report waits, unread, for each person on its board: one row a person for that finish,
  // which only that person's browser reads. This rule is scoped by `uid`, where every other rule is scoped
  // by the board's owner or the `boards` claim, so it is exercised here for the owner, a member and a
  // stranger, with the two reads the console will make under it.
  {
    const board = `${projectId}-unread`;
    await call("/projects/create", { project_id: board, name: "Unread reports" }, human);
    await call("/board/members/add", { project_id: board, email: bystanderEmail }, human);
    const member = await withAccess(other0);
    const stranger = await withAccess(other);
    const ownerUid = signup.user.uid;
    const memberUid = other0.user.uid;
    const reporter = (await call("/tokens/mint", { project_id: board, name: "Reporter", default_agent_id: "alpha" }, human)).token;
    const newest = { order: [{ field: "finished_at", dir: "desc" }], limit: 50 };
    /** The duties unread for whoever holds `token`, as their browser lists them: every board, or one. */
    const unread = async (token, uid, where = []) => {
      const res = await dsQuery("unread_reports", { where: [{ field: "uid", op: "=", value: uid }, ...where], ...newest }, token);
      return res.status === 200 ? res.docs.map((d) => d.data.duty_id) : res;
    };
    /** Which finish of a report is waiting to be read, as the console reads it from the duty. */
    const finishOf = async (duty_id) => (await dsGet("duties", duty_id, human)).report_id;
    /**
     * Whether the reports unread for `uid` are `want`, newest first, each row carrying the time its duty
     * recorded for that finish. Newest is by that recorded time, which is what the rows are listed by, and
     * not by which request came first: each finish reads the wall clock in a request of its own, and a
     * clock can be stepped back between two requests a moment apart. A WSL2 clock that runs fast is pulled
     * back about half a second every 32 seconds; two finishes either side of that record the later one as
     * earlier, and it is rightly listed below. With a steady clock this is `want` in exactly the order given.
     */
    const unreadAre = async (token, uid, want) => {
      const res = await dsQuery("unread_reports", { where: [{ field: "uid", op: "=", value: uid }], ...newest }, token);
      const rows = res.docs.map((d) => ({ duty_id: d.data.duty_id, finished_at: d.data.finished_at }));
      const recorded = await Promise.all(rows.map(async (r) => (await dsGet("duties", r.duty_id, human)).finished_at));
      const ok = res.status === 200 && rows.length === want.length && want.every((id) => rows.some((r) => r.duty_id === id)) &&
        rows.every((r, i) => typeof r.finished_at === "number" && r.finished_at === recorded[i] && (i === 0 || rows[i - 1].finished_at >= r.finished_at));
      return { ok, want, status: res.status, rows };
    };
    const boardAt = (await dsGet("projects", board, human)).created_at;
    const fileReport = async (title) => (await call("/duty/enqueue", { project_id: board, title, brief: "Summarize the readings.", report: true }, human)).duty_id;
    const finishReport = async (duty_id) => {
      await call("/duty/claim", { duty_id }, reporter);
      await call("/duty/complete", { duty_id, outcome_summary: "Steady." }, reporter);
    };

    // The board of report duties deleted above left the owner its unread rows, as a deleted board does.
    const leftByDeletedBoard = await call("/reports/read", { all: true }, human);
    check("rows of a board deleted earlier are still the reader's to clear", leftByDeletedBoard.removed >= 1 && leftByDeletedBoard.more === false, leftByDeletedBoard);

    const first = await fileReport("Water levels");
    await finishReport(first);
    const ownerRows = await dsQuery("unread_reports", { where: [{ field: "uid", op: "=", value: ownerUid }], ...newest }, human);
    const finishedAt = (await dsGet("duties", first, human)).finished_at;
    const firstId = await finishOf(first);
    check("a finished report says which finish is waiting to be read", /^[0-9A-HJKMNP-TV-Z]{26}$/.test(firstId || "") && typeof boardAt === "number", { firstId, boardAt });
    check(
      "and is unread for the board's owner, in a row of ids keyed by that finish",
      ownerRows.status === 200 && ownerRows.docs.length === 1 && ownerRows.docs[0].key === `${ownerUid}:${firstId}` &&
        isDeepStrictEqual(ownerRows.docs[0].data, { uid: ownerUid, project_id: board, board_at: boardAt, duty_id: first, report_id: firstId, finished_at: finishedAt }),
      ownerRows,
    );
    const shown = (await call("/duty/get", { duty_id: first }, reporter)).duty;
    check("an agent is not shown the finish's id", !("report_id" in shown), shown);
    check("and for its member", isDeepStrictEqual(await unread(member, memberUid), [first]));
    // The console's two reads: the count for each board it lists, and one board's rows newest first.
    const ofThisBoard = [{ field: "project_id", op: "=", value: board }, { field: "board_at", op: "=", value: boardAt }];
    check("one board's unread reports are read by its id and when it was made, newest first", isDeepStrictEqual(await unread(member, memberUid, ofThisBoard), [first]));
    check("and not as a board of the same id made at another time", isDeepStrictEqual(await unread(member, memberUid, [ofThisBoard[0], { field: "board_at", op: "=", value: boardAt + 1 }]), []));
    const countsRequest = (uid) => ({ where: [{ field: "uid", op: "=", value: uid }], group: ["project_id", "board_at"], metrics: [{ fn: "count", as: "n" }, { fn: "max", field: "finished_at", as: "last" }], limit: 500 });
    const perBoard = await dsAggregate("unread_reports", countsRequest(memberUid), member);
    check(
      "and counted for each board, with its newest",
      perBoard.status === 200 && perBoard.groups.length === 1 &&
        isDeepStrictEqual(perBoard.groups[0].group, { project_id: board, board_at: boardAt }) && isDeepStrictEqual(perBoard.groups[0].metrics, { n: 1, last: finishedAt }),
      perBoard.json,
    );
    const othersCounts = await dsAggregate("unread_reports", countsRequest(ownerUid), member);
    check("but nobody counts another person's", othersCounts.status === 200 && othersCounts.groups.length === 0, othersCounts.json);

    // The rule, from every side: no filter, someone else's uid, the report's id, another person's key.
    const unfiltered = await dsQuery("unread_reports", { limit: 50 }, human);
    check("the owner reads only their own rows, whatever they ask for", unfiltered.status === 200 && unfiltered.docs.every((d) => d.data.uid === ownerUid) && unfiltered.docs.length === 1, unfiltered);
    check("not a member's by naming them", isDeepStrictEqual(await unread(human, memberUid), []));
    const byDutyAsMember = await dsQuery("unread_reports", { where: [{ field: "duty_id", op: "=", value: first }], limit: 50 }, member);
    check("a member reads only theirs by the report's id", byDutyAsMember.status === 200 && byDutyAsMember.docs.length === 1 && byDutyAsMember.docs[0].data.uid === memberUid, byDutyAsMember);
    check("and not the owner's row by its key", (await dsGet("unread_reports", `${ownerUid}:${firstId}`, member)).uid === undefined);
    check("but their own", (await dsGet("unread_reports", `${memberUid}:${firstId}`, member)).duty_id === first);
    const strangerRows = await dsQuery("unread_reports", { limit: 50 }, stranger);
    check("a stranger reads none", strangerRows.status === 200 && strangerRows.docs.length === 0, strangerRows);
    check("nor by naming the owner", isDeepStrictEqual(await unread(stranger, ownerUid), []));
    const browserWrite = await fetch(`${BASE}/v1/datastore/${encodeURIComponent(DS)}/ns/_default/col/unread_reports/documents`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${member}` },
      body: JSON.stringify({ documents: [{ key: `${memberUid}:made-up`, data: { uid: memberUid, duty_id: "made-up" } }] }),
    });
    check("and no browser writes a row", browserWrite.status === 403, browserWrite.status);

    // /reports/read: people only, and only ever the caller's own rows.
    const agentReads = await call("/reports/read", { report_ids: [firstId] }, reporter, { expectStatus: true });
    check("an agent token cannot mark a report read", agentReads.status === 403, agentReads);
    const submitToken = (await call("/tokens/mint", { project_id: board, name: "Intake", scope: "submit" }, human)).token;
    const submitReads = await call("/reports/read", { all: true }, submitToken, { expectStatus: true });
    check("nor a submit token", submitReads.status === 403, submitReads);
    const overMcp = await rpc("tools/list", {}, 1, reporter);
    check("and no MCP tool offers it", !overMcp.result.tools.some((t) => /report.*read|read.*report/.test(t.name)), overMcp.result.tools.map((t) => t.name));
    const strangerReads = await call("/reports/read", { report_ids: [firstId] }, stranger);
    check("a stranger naming a report removes nothing", strangerReads.ok === true && strangerReads.removed === 0, strangerReads);
    const strangerAll = await call("/reports/read", { all: true, project_id: board }, stranger, { expectStatus: true });
    check("and is refused a board that is not theirs", strangerAll.status === 403 || strangerAll.status === 404, strangerAll);
    check("the owner's row survives both", isDeepStrictEqual(await unread(human, ownerUid), [first]));
    for (const [label, body, message] of [
      ["neither ids nor all", {}, /send report_ids, or all: true/],
      ["both", { report_ids: [firstId], all: true }, /send report_ids, or all: true/],
      ["all that is not true", { all: "true" }, /send report_ids, or all: true/],
      ["duty ids", { duty_ids: [first] }, /send report_ids, or all: true/],
      ["no ids", { report_ids: [] }, /1 to 50/],
      ["51 ids", { report_ids: Array.from({ length: 51 }, (_, n) => `finish_${n}`) }, /1 to 50/],
      ["an id that is not a string", { report_ids: [7] }, /must be a string/],
      ["an id past 64 characters", { report_ids: ["x".repeat(65)] }, /at most 64/],
    ]) {
      const res = await call("/reports/read", body, human, { expectStatus: true });
      check(`/reports/read refuses ${label}`, res.status === 400 && message.test(res.json.error?.message), res);
    }
    for (const [label, body, message] of [
      ["a board that is an object", { all: true, project_id: {} }, /'project_id' must be a string/],
      ["a board that is a list", { all: true, project_id: [] }, /'project_id' must be a string/],
      ["a board id past 64 characters", { all: true, project_id: "b".repeat(65) }, /at most 64/],
    ]) {
      const res = await call("/reports/read", body, human, { expectStatus: true });
      check(`/reports/read refuses ${label}`, res.status === 400 && message.test(res.json.error?.message), res);
    }
    for (const [label, text] of [["null", "null"], ["a list", "[]"], ["a number", "7"]]) {
      const res = await fetch(`${API}/reports/read`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${human}` }, body: text });
      const json = await res.json().catch(() => ({}));
      check(`/reports/read refuses a body that is ${label}`, res.status === 400 && /JSON object/.test(json.error?.message), { status: res.status, json });
    }
    const fifty = await call("/reports/read", { report_ids: Array.from({ length: 50 }, (_, n) => `finish_${n}`) }, human);
    check("and takes 50 ids at once", fifty.ok === true && fifty.removed === 0, fifty);
    check("a refused request removed nothing", isDeepStrictEqual(await unread(human, ownerUid), [first]));
    const byDutyId = await call("/reports/read", { report_ids: [first] }, member);
    check("the duty's id is not the finish's", byDutyId.removed === 0, byDutyId);
    const memberReads = await call("/reports/read", { report_ids: [firstId] }, member);
    check("a member marks it read", memberReads.ok === true && memberReads.removed === 1, memberReads);
    check("for themselves", isDeepStrictEqual(await unread(member, memberUid), []));
    check("and not for the owner", isDeepStrictEqual(await unread(human, ownerUid), [first]));
    const readAgain = await call("/reports/read", { report_ids: [firstId] }, member);
    check("reading it twice removes nothing more", readAgain.removed === 0, readAgain);

    // Who it is unread for, and what clears it.
    const byHand = await fileReport("Marked done by hand");
    await call("/duty/update", { duty_id: byHand, status: "done" }, member);
    const afterByHand = await unreadAre(human, ownerUid, [byHand, first]);
    check("marked done by a member, it is unread for the owner, newest first", afterByHand.ok, afterByHand);
    check("and not for the member who did it", isDeepStrictEqual(await unread(member, memberUid), []));
    const plain = (await call("/duty/enqueue", { project_id: board, title: "Not a report", brief: "Work." }, human)).duty_id;
    await finishReport(plain);
    await call("/duty/update", { duty_id: plain, report: true }, human);
    check("work that was not a report when it was done is unread for nobody", isDeepStrictEqual(await unread(member, memberUid), []));
    await call("/duty/reopen", { duty_id: first, note: "Check the north gauge too." }, human);
    check("a reopened report is unread for nobody, and names no finish", isDeepStrictEqual(await unread(human, ownerUid), [byHand]) && (await finishOf(first)) === null);
    await call("/duty/claim", { duty_id: first }, reporter);
    const again = await rpc("tools/call", { name: "duty_complete", arguments: { duty_id: first, outcome_summary: "Steady, north gauge included." } }, 1, reporter);
    const secondId = await finishOf(first);
    check("finished again over MCP, it is another finish", !again.result.isError && /^[0-9A-HJKMNP-TV-Z]{26}$/.test(secondId || "") && secondId !== firstId, { again: again.result, firstId, secondId });
    const atTheTop = await unreadAre(human, ownerUid, [first, byHand]);
    check("unread for everyone, at the top, including the member who read the first", atTheTop.ok && isDeepStrictEqual(await unread(member, memberUid), [first]), atTheTop);
    const staleRead = await call("/reports/read", { report_ids: [firstId] }, member);
    check("reading the first finish again does not read the second", staleRead.removed === 0 && isDeepStrictEqual(await unread(member, memberUid), [first]), staleRead);
    await call("/duty/update", { duty_id: first, report: false }, human);
    check("turning the flag off clears it for everyone", isDeepStrictEqual(await unread(human, ownerUid), [byHand]) && isDeepStrictEqual(await unread(member, memberUid), []));
    await call("/duty/update", { duty_id: byHand, status: "queued" }, human);
    check("and so does moving a report out of done", isDeepStrictEqual(await unread(human, ownerUid), []));

    const removed = await fileReport("Deleted");
    const kept = await fileReport("Kept");
    const added = (await call("/duty/enqueue", { project_id: board, title: "A report after all", brief: "Work." }, human)).duty_id;
    await finishReport(removed);
    await finishReport(kept);
    await call("/duty/claim", { duty_id: added }, reporter);
    await call("/duty/complete", { duty_id: added, outcome_summary: "Only an answer.", report: true }, reporter);
    const saidSo = await unreadAre(member, memberUid, [added, kept, removed]);
    check("an agent that says so at completion makes it a report", saidSo.ok, saidSo);
    await call("/duty/delete", { duty_id: removed, confirm: removed }, human);
    const ownerAfterDelete = await unreadAre(human, ownerUid, [added, kept]);
    const memberAfterDelete = await unreadAre(member, memberUid, [added, kept]);
    check("a deleted report is unread for nobody", ownerAfterDelete.ok && memberAfterDelete.ok, { owner: ownerAfterDelete, member: memberAfterDelete });
    const oneBoard = await call("/reports/read", { all: true, project_id: board }, member);
    check("mark all read on one board clears the caller's rows there", oneBoard.removed === 2 && oneBoard.more === false && isDeepStrictEqual(await unread(member, memberUid), []), oneBoard);
    const nobodyElses = await unreadAre(human, ownerUid, [added, kept]);
    check("and nobody else's", nobodyElses.ok, nobodyElses);

    let ownerUnread = [added, kept];
    // More unread than one request takes: 201 of the owner's on this board, seeded as finishes left them.
    if (LOCAL) {
      const at = Date.now();
      const documents = Array.from({ length: 201 }, (_, n) => ({
        key: `${ownerUid}:finish_many_${n}`,
        data: { uid: ownerUid, project_id: board, board_at: boardAt, duty_id: `duty_many_${n}`, report_id: `finish_many_${n}`, finished_at: at + n },
      }));
      for (let i = 0; i < documents.length; i += 67) {
        const seeded = await fetch(`${BASE}/v1/datastore/${encodeURIComponent(DS)}/ns/_default/col/unread_reports/documents`, {
          method: "POST", headers: { "content-type": "application/json", authorization: "Bearer dev" },
          body: JSON.stringify({ documents: documents.slice(i, i + 67) }),
        });
        if (!seeded.ok) throw new Error(`seeding unread rows returned ${seeded.status}`);
      }
      const many = await fileReport("One of many");
      await finishReport(many);
      const page = await call("/reports/read", { all: true, project_id: board }, human);
      check("mark all read takes a page of 200 and says there are more", page.removed === 200 && page.more === true, page);
      const rest = await call("/reports/read", { all: true, project_id: board }, human);
      check("and the next request takes the rest", rest.removed === 4 && rest.more === false && isDeepStrictEqual(await unread(human, ownerUid), []), rest);
      check("another reader's row survives every page", isDeepStrictEqual(await unread(member, memberUid), [many]));
      const none = await call("/reports/read", { all: true, project_id: board }, human);
      check("and a request with nothing left removes nothing", none.removed === 0 && none.more === false, none);
      await call("/reports/read", { report_ids: [await finishOf(many)] }, member);
      const keptAgain = await fileReport("Kept again");
      const addedAgain = await fileReport("Added again");
      await finishReport(keptAgain);
      await finishReport(addedAgain);
      await call("/reports/read", { all: true }, member);
      ownerUnread = [addedAgain, keptAgain];
    }

    // /notify/settings: a person's own choice to be told when a report is ready. Off until they turn it
    // on, kept in a row no browser reads, and only ever the caller's.
    {
      const settings = (token, body = {}) => call("/notify/settings", body, token, { expectStatus: true });
      const answers = (res, reports) => res.status === 200 && isDeepStrictEqual(res.json, { reports });
      check("report notifications start off", answers(await settings(human), false) && answers(await settings(member), false));
      check("a person turns them on", answers(await settings(human, { reports: true }), true));
      check("and is answered what was saved, with nothing sent", answers(await settings(human), true));
      for (const [label, reports] of [["a string", "true"], ["a number", 1], ["an object", {}], ["a list", [true]]]) {
        const res = await settings(human, { reports });
        check(`/notify/settings refuses ${label}`, res.status === 400 && /'reports' must be true or false/.test(res.json.error?.message), res);
      }
      check("a refused value leaves the setting as it was", answers(await settings(human), true));
      check("another person's choice is their own", answers(await settings(stranger, { reports: false, uid: ownerUid }), false) && answers(await settings(member), false));
      check("and the owner's row survives it", answers(await settings(human), true));
      check("an agent token has no setting", (await settings(reporter, { reports: true })).status === 403);
      check("nor a submit token", (await settings(submitToken, { reports: true })).status === 403);
      const browserReads = await dsQuery("notify_settings", { limit: 5 }, human);
      check("no browser reads the settings, its own included", browserReads.status === 403 || (browserReads.status === 200 && browserReads.docs.length === 0), browserReads.status);
      if (LOCAL) {
        const row = await dsGet("notify_settings", ownerUid, "dev");
        check("the row is the person's, and holds only the setting",
          isDeepStrictEqual(Object.keys(row).sort(), ["key", "reports", "updated_at"]) && row.reports === true && typeof row.updated_at === "number", row);
      }

      // A report finished: the owner asked and is told on their own channel; the member did not, and is not.
      const sockets = [];
      try {
        for (const token of [human, member]) {
          const minted = await call("/live/me", {}, token);
          sockets.push({ channel: minted.channels[0], socket: await openSocket(minted) });
        }
        const [mine, theirs] = sockets;
        const told = await fileReport("Told when ready");
        await call("/duty/claim", { duty_id: told }, reporter);
        await call("/duty/complete", { duty_id: told, outcome_summary: "## Steady\n\nNo gauge moved." }, reporter);
        const isReport = (duty_id) => (f) => f.data?.t === "report" && f.data.duty_id === duty_id;
        const frame = await mine.socket.next((f) => f.channel === mine.channel && isReport(told)(f));
        check("a finished report is told to a person who asked",
          frame && frame.data.title === "Report ready · Unread reports" && frame.data.body === "Told when ready: Steady"
            && frame.data.url === `#/b/${board}/d/${told}` && frame.data.project_id === board, frame);
        check("and not to one who did not", (await theirs.socket.next(isReport(told), 500)) === null);
        check("who has it unread all the same", (await unread(member, memberUid)).includes(told));

        // Marked done by hand: unread for everyone else, so told to everyone else who asked.
        await settings(member, { reports: true });
        const byHand = await fileReport("Done by hand");
        await call("/duty/update", { duty_id: byHand, status: "done" }, human);
        const memberTold = await theirs.socket.next((f) => f.channel === theirs.channel && isReport(byHand)(f));
        check("a report marked done by hand is told to the others who asked", memberTold && memberTold.data.body === "Done by hand", memberTold);
        check("and not to the person who did it", (await mine.socket.next(isReport(byHand), 500)) === null);

        check("turned off again", answers(await settings(human, { reports: false }), false) && answers(await settings(member, { reports: false }), false));
        const quiet = await fileReport("Nobody asked");
        await finishReport(quiet);
        check("once turned off nobody is told", (await mine.socket.next(isReport(quiet), 500)) === null && (await theirs.socket.next(isReport(quiet), 100)) === null);
        // Read again, so the lists checked below are as they were.
        const finishes = await Promise.all([told, byHand, quiet].map(finishOf));
        await call("/reports/read", { report_ids: finishes }, human);
        await call("/reports/read", { report_ids: finishes }, member);
      } finally {
        for (const { socket } of sockets) socket.close();
      }
    }

    const extra = await fileReport("One more");
    await finishReport(extra);
    check("the member has one unread again", isDeepStrictEqual(await unread(member, memberUid), [extra]));
    // Nothing unread is touched when a member leaves or a board is deleted: what they leave names a duty
    // the person can no longer read, or a board that is not there, and goes with age.
    await call("/board/members/remove", { project_id: board, uid: memberUid }, human);
    const leftBoard = await withAccess(other0);
    check("a member removed from the board keeps their row", isDeepStrictEqual(await unread(leftBoard, memberUid), [extra]));
    check("which names a duty they can no longer read", (await dsGet("duties", extra, leftBoard)).title === undefined);
    const ownerKeeps = await unreadAre(human, ownerUid, [extra, ...ownerUnread]);
    check("and the owner keeps theirs", ownerKeeps.ok, ownerKeeps);
    const backAgain = await call("/board/members/add", { project_id: board, email: bystanderEmail }, human);
    check("they can be added again at once", backAgain.ok === true && backAgain.already === undefined, backAgain);
    const sinceRejoining = await fileReport("Since rejoining");
    await finishReport(sinceRejoining);
    const unreadAgain = await unreadAre(await withAccess(other0), memberUid, [sinceRejoining, extra]);
    check("and what was unread is unread again, under what is finished since", unreadAgain.ok, unreadAgain);
    await call("/reports/read", { all: true }, await withAccess(other0));
    await call("/board/members/remove", { project_id: board, uid: memberUid }, human);
    await call("/reports/read", { report_ids: [await finishOf(sinceRejoining)] }, human);
    const everything = await call("/reports/read", { all: true }, human);
    check("mark all read clears every board's", everything.removed === 3 && everything.more === false && isDeepStrictEqual(await unread(human, ownerUid), []), everything);

    const last = await fileReport("Stays when the board goes");
    await finishReport(last);
    const gone = await call("/projects/delete", { project_id: board, confirm: board }, human);
    check("deleting a board does not count or touch unread rows", !("unread_reports" in gone.removed) && isDeepStrictEqual(await unread(human, ownerUid), [last]), gone.removed);
    check("which name a duty that is gone", (await dsGet("duties", last, human)).title === undefined);
    const swept = await call("/reports/read", { all: true }, human);
    check("and the reader can still clear them", swept.removed === 1 && isDeepStrictEqual(await unread(human, ownerUid), []), swept);
  }


  // --- a machine: pairing, links, and a board run by a daemon ---------------
  //
  // One `dutyboard` daemon holds one key for every board it works, and the link row for a board is
  // what lets that key act there. Everything a daemon relies on is walked here with a real key: the
  // pairing that makes one, the setup and rules duties a linked board starts with, the lanes that
  // bound parallel work, a parked duty kept for the machine holding its worktree — proven with a
  // real socket, because presence is what decides it — and the permission a member needs.
  check("health says machines can pair", health.machines === true, health);
  check("a board made the old way does not start with duties it never asked for", project.rules_duty_id === null, project);

  const started = await call("/connect/start", { name: "Smoke WSL", os: "linux", arch: "amd64", cli_version: "smoke" });
  check("a daemon starts pairing with no credential", /^[A-Z2-9]{4}-[A-Z2-9]{4}$/.test(started.user_code) && !!started.device_code, started);
  const waiting = await call("/connect/poll", { device_code: started.device_code });
  check("and hears 'pending' until someone approves it", waiting.status === "pending", waiting);
  const agentApproves = await call("/connect/approve", { user_code: started.user_code }, agent, { expectStatus: true });
  check("an agent token cannot approve a machine", agentApproves.status === 403, agentApproves);
  const looked = await call("/connect/lookup", { user_code: started.user_code.toLowerCase().replace("-", "") }, human);
  check("a person looks the code up however they typed it", looked.machine_name === "Smoke WSL" && looked.status === "pending", looked);
  await call("/connect/approve", { user_code: started.user_code }, human);
  const paired = await call("/connect/poll", { device_code: started.device_code });
  check("once approved, the next poll hands over a machine key", paired.status === "approved" && /^dbm_/.test(paired.machine_key || ""), { ...paired, machine_key: !!paired.machine_key });
  const handedTwice = await call("/connect/poll", { device_code: started.device_code }, null, { expectStatus: true });
  check("exactly once", handedTwice.status === 404, handedTwice);
  const mkey = paired.machine_key;
  const prefix = paired.agent_prefix;

  const refused = await call("/connect/start", { name: "Not this one" });
  await call("/connect/deny", { user_code: refused.user_code }, human);
  const heardNo = await call("/connect/poll", { device_code: refused.device_code });
  check("a denied pairing tells the daemon no, and hands over nothing", heardNo.status === "denied" && !heardNo.machine_key, heardNo);

  const mBoard = `smoke-machines-${Date.now().toString(36)}`;
  const mCreated = await call(
    "/projects/create",
    {
      name: "Machines",
      project_id: mBoard,
      profile: { type: "game", repo_url: "https://github.com/example/cadence.git", default_branch: "main", stack: ["godot"] },
      runner: { parallel: 1 },
    },
    human,
  );
  check("a board made with a profile starts with its rules to write", !!mCreated.rules_duty_id, mCreated);
  const escape = await call("/projects/profile", { project_id: mBoard, profile: { worktree: { copy: ["../../.ssh/id_ed25519"] } } }, human, { expectStatus: true });
  await call("/projects/profile", { project_id: mBoard, profile: { git: { author_name: "Cadence Bot", author_email: "bot@example.com" } } }, human);
  await call("/projects/profile", { project_id: mBoard, profile: { git: { mode: "squash" } } }, human);
  check("a board can land its work as squashed commits", (await call("/board/profile", { project_id: mBoard }, human)).profile.git.mode === "squash");
  await call("/projects/profile", { project_id: mBoard, profile: { git: { mode: "push" } } }, human);
  const gitKept = (await call("/board/profile", { project_id: mBoard }, human)).profile.git;
  check("saving the git mode keeps the commit author already set", gitKept.author_email === "bot@example.com" && gitKept.mode === "push", gitKept);

  // MCP servers: a command or a URL, secrets named but never valued.
  const serverRefused = async (server) =>
    (await call("/projects/profile", { project_id: mBoard, profile: { mcp_servers: [server] } }, human, { expectStatus: true })).status;
  check(
    "an MCP server needs a command or a URL, and not both",
    (await serverRefused({ name: "x" })) === 400 && (await serverRefused({ name: "x", command: "npx", url: "https://a.example/mcp" })) === 400,
  );
  check("an MCP server cannot take the runner's own name", (await serverRefused({ name: "dutyboard", command: "npx" })) === 400);
  check(
    "a credential pasted into an MCP server's settings is refused",
    (await serverRefused({ name: "gh", command: "npx", env: { GITHUB_TOKEN: "ghp_abc" } })) === 400 && (await serverRefused({ name: "gh", command: "npx", env: { OWNER: "ghp_abc" } })) === 400,
  );
  check("an MCP URL must be https", (await serverRefused({ name: "docs", url: "http://docs.example/mcp" })) === 400);
  await call(
    "/projects/profile",
    { project_id: mBoard, profile: { mcp_servers: [{ name: "playwright", command: "npx", args: ["@playwright/mcp"], secrets: ["BROWSER_TOKEN"], tools: ["browser_take_screenshot"], note: "screenshots" }] } },
    human,
  );
  const mcpSaved = (await call("/board/profile", { project_id: mBoard }, human)).profile.mcp_servers;
  check(
    "a valid MCP server is kept, with its secrets named and no values",
    mcpSaved?.length === 1 && mcpSaved[0].name === "playwright" && mcpSaved[0].secrets[0] === "BROWSER_TOKEN" && !("url" in mcpSaved[0]),
    mcpSaved,
  );
  await call("/projects/profile", { project_id: mBoard, profile: { mcp_servers: [] } }, human);

  // Board secrets: names and notes on the board, values only on machines.
  const secretsRefused = async (secrets) =>
    (await call("/projects/profile", { project_id: mBoard, profile: { secrets } }, human, { expectStatus: true })).status;
  check(
    "a board secret's name is an upper-case variable name, and not one that changes how commands run",
    (await secretsRefused([{ name: "npm_token" }])) === 400 &&
      (await secretsRefused([{ name: "DUTYBOARD_RUN_TOKEN" }])) === 400 &&
      (await secretsRefused([{ name: "LD_PRELOAD" }])) === 400 &&
      (await secretsRefused([{ name: "DYLD_INSERT_LIBRARIES" }])) === 400 &&
      (await secretsRefused([{ name: "PATH" }])) === 400 &&
      (await secretsRefused([{ name: "NODE_OPTIONS" }])) === 400,
  );
  check(
    "new declarations cannot change Git config, proxies or agent endpoints",
    (await secretsRefused([{ name: "GIT_CONFIG_COUNT" }])) === 400 &&
      (await secretsRefused([{ name: "HTTPS_PROXY" }])) === 400 &&
      (await secretsRefused([{ name: "ANTHROPIC_BASE_URL" }])) === 400,
  );
  const secretNoteName = "DB_PASSWORD";
  const secretNote = "Password for the db_readonly_user and ak_reporting_user roles";
  const savedSecretNote = await call("/projects/profile", { project_id: mBoard, profile: { secrets: [{ name: secretNoteName, note: secretNote }] } }, human);
  check(
    "secret notes can name ordinary db_ and ak_ identifiers and still refuse token-shaped text",
    savedSecretNote.profile.secrets[0]?.note === secretNote &&
      (await secretsRefused([{ name: secretNoteName, note: "db_AbcdefghIjklmnopQrstuvwxYzAbcdef" }])) === 400 &&
      (await secretsRefused([{ name: secretNoteName, note: "ak_abcd1234" }])) === 400 &&
      (await call("/board/profile", { project_id: mBoard }, human)).profile.secrets[0]?.note === secretNote,
  );
  check(
    "names are unique, at most thirty, and a note cannot hold a credential",
    (await secretsRefused([{ name: "NPM_TOKEN" }, { name: "NPM_TOKEN" }])) === 400 &&
      (await secretsRefused(Array.from({ length: 31 }, (_, i) => ({ name: `KEY_${i}` })))) === 400 &&
      (await secretsRefused([{ name: "NPM_TOKEN", note: "it is ghp_0123456789abcdefABCDEF" }])) === 400,
  );
  await call(
    "/projects/profile",
    { project_id: mBoard, profile: { secrets: [{ name: "NPM_TOKEN", note: "publishes the package" }, { name: "DEPLOY_KEY", as: "file" }] } },
    human,
  );
  await call("/projects/profile", { project_id: mBoard, profile: { default_branch: "main" } }, human);
  const secretsSaved = (await call("/board/profile", { project_id: mBoard }, human)).profile.secrets;
  // Field by field: the datastore does not keep an object's keys in the order they were written.
  const declaredAs = (secrets) => (secrets || []).map((s) => `${s.name}:${s.as}:${s.note}`).join("|");
  check(
    "board secrets are kept by name, and a save that does not send them keeps them",
    declaredAs(secretsSaved) === "NPM_TOKEN:env:publishes the package|DEPLOY_KEY:file:",
    secretsSaved,
  );
  // Two pages read the profile; one adds a name, then the other sends a list read before that. The
  // second is refused, so the name the first added is not dropped — and with it every machine's value.
  const firstRead = await call("/board/profile", { project_id: mBoard }, human);
  check("a profile carries when it last changed", Number.isInteger(firstRead.profile.updated_at) && firstRead.profile.updated_at > 0, firstRead.profile.updated_at);
  const secretAdded = await call(
    "/projects/profile",
    { project_id: mBoard, profile: { secrets: [...firstRead.profile.secrets, { name: "SENTRY_TOKEN" }] }, updated_at: firstRead.profile.updated_at },
    human,
  );
  check("a list written with the stamp it was read at is saved, and stamped anew", secretAdded.profile.updated_at > firstRead.profile.updated_at, secretAdded.profile.updated_at);
  const staleWrite = await call(
    "/projects/profile",
    { project_id: mBoard, profile: { secrets: firstRead.profile.secrets.filter((s) => s.name !== "DEPLOY_KEY") }, updated_at: firstRead.profile.updated_at },
    human,
    { expectStatus: true },
  );
  check("a list written from an older read is refused with a 409", staleWrite.status === 409 && staleWrite.json.error.code === "CONFLICT", staleWrite);
  const afterStale = (await call("/board/profile", { project_id: mBoard }, human)).profile;
  check(
    "and stores nothing: the name added since is still there",
    declaredAs(afterStale.secrets) === "NPM_TOKEN:env:publishes the package|DEPLOY_KEY:file:|SENTRY_TOKEN:env:" && afterStale.updated_at === secretAdded.profile.updated_at,
    afterStale,
  );
  const staleServers = await call("/projects/profile", { project_id: mBoard, profile: { mcp_servers: [] }, updated_at: firstRead.profile.updated_at }, human, { expectStatus: true });
  check("the MCP servers are refused the same way", staleServers.status === 409, staleServers);
  await call("/projects/profile", { project_id: mBoard, profile: { secrets: afterStale.secrets.filter((s) => s.name !== "SENTRY_TOKEN") }, updated_at: afterStale.updated_at }, human);
  const twoNames = (await call("/board/profile", { project_id: mBoard }, human)).profile.secrets;
  // Sent at the same moment, from one read: one adds SENTRY_TOKEN, the other empties the list. However
  // they interleave in the function, one is stored and the other refused — never both, which would drop
  // whatever the first stored. Ten pairs, because one pair proves little about a race.
  const pairs = [];
  for (let i = 0; i < 10; i++) {
    const seen = (await call("/board/profile", { project_id: mBoard }, human)).profile;
    const [add, empty] = await Promise.all([
      call("/projects/profile", { project_id: mBoard, profile: { secrets: [...seen.secrets, { name: "SENTRY_TOKEN" }] }, updated_at: seen.updated_at }, human, { expectStatus: true }),
      call("/projects/profile", { project_id: mBoard, profile: { secrets: [] }, updated_at: seen.updated_at }, human, { expectStatus: true }),
    ]);
    const after = (await call("/board/profile", { project_id: mBoard }, human)).profile;
    const stored = [add, empty].filter((r) => r.status === 200);
    pairs.push({ statuses: [add.status, empty.status], kept: stored.length === 1 && declaredAs(after.secrets) === declaredAs(stored[0].json.profile.secrets) });
    // Back to the two names for the next pair.
    await call("/projects/profile", { project_id: mBoard, profile: { secrets: seen.secrets }, updated_at: after.updated_at }, human);
  }
  check(
    "of two writes sent at once from one read, exactly one is stored and the other refused with a 409 (10 pairs)",
    pairs.every((p) => p.kept && [...p.statuses].sort().join() === "200,409"),
    pairs,
  );
  // Partial writes with no stamp, and a rename, at once: each keeps the others' changes.
  const atOnce = await Promise.all([
    call("/projects/profile", { project_id: mBoard, profile: { secrets: [...twoNames, { name: "PARTIAL_KEY" }] } }, human, { expectStatus: true }),
    call("/projects/profile", { project_id: mBoard, profile: { notes: { auto_suggest_hours: 0, delete_when_done: true } } }, human, { expectStatus: true }),
    call("/projects/profile", { project_id: mBoard, runner: { parallel: 2 } }, human, { expectStatus: true }),
    call("/projects/rename", { project_id: mBoard, name: "Machines, renamed" }, human, { expectStatus: true }),
  ]);
  const merged = await call("/board/profile", { project_id: mBoard }, human);
  check(
    "partial writes and a rename sent at once are all stored, none putting back what another changed",
    atOnce.every((r) => r.status === 200) &&
      merged.profile.secrets.some((s) => s.name === "PARTIAL_KEY") &&
      merged.profile.notes.delete_when_done === true &&
      merged.runner.parallel === 2 &&
      merged.name === "Machines, renamed",
    { statuses: atOnce.map((r) => r.status), merged },
  );
  await call("/projects/rename", { project_id: mBoard, name: "Machines" }, human);
  await call("/projects/profile", { project_id: mBoard, profile: { secrets: twoNames, notes: { delete_when_done: false } }, runner: { parallel: 1 } }, human);
  const badEmail = await call("/projects/profile", { project_id: mBoard, profile: { git: { author_email: "not an email" } } }, human, { expectStatus: true });
  check("and a commit author email has to be one", badEmail.status === 400, badEmail.json);
  check("a profile path that leaves the project is refused", escape.status === 400, escape.json);

  const unnamed = await call("/duty/poll", {}, mkey, { expectStatus: true });
  check("a machine key has to name the board it means", unnamed.status === 403 && /x-dutyboard-board/.test(JSON.stringify(unnamed.json)), unnamed.json);
  const notLinked = await call("/duty/poll", {}, mkey, { expectStatus: true, board: mBoard });
  check("and cannot act on a board it is not linked to", notLinked.status === 403, notLinked.json);

  const bystanderToken = await withAccess(other0);
  const theirBoard = `smoke-theirs-${Date.now().toString(36)}`;
  await call("/projects/create", { name: "Theirs", project_id: theirBoard }, bystanderToken);
  const strangersBoard = await call("/machine/link", { project_id: theirBoard }, mkey, { expectStatus: true });
  check("a machine cannot link a board its owner is not on", strangersBoard.status === 404, strangersBoard.json);

  // A board from before runners, linked: it gains runner settings, one duty at a time.
  const legacyBoard = `smoke-legacy-${Date.now().toString(36)}`;
  await call("/projects/create", { name: "Legacy", project_id: legacyBoard }, human);
  const noRepo = await call("/machine/link", { project_id: legacyBoard, setup: false }, mkey, { expectStatus: true });
  check("a machine cannot work a board that names no repository", noRepo.status === 400 && /repository/.test(JSON.stringify(noRepo.json)), noRepo.json);
  await call("/projects/profile", { project_id: legacyBoard, profile: { repo_url: "https://github.com/example/legacy.git" } }, human);
  await call("/machine/link", { project_id: legacyBoard, setup: false }, mkey);
  const legacyProfile = await call("/board/profile", { project_id: legacyBoard }, human);
  check("linking a board made before runners gives it one duty at a time", legacyProfile.runner && legacyProfile.runner.parallel === 1, legacyProfile.runner);
  await call("/projects/delete", { project_id: legacyBoard, confirm: legacyBoard }, human);

  const linked = await call("/machine/link", { project_id: mBoard, path_hint: "~/dutyboard/machines" }, mkey);
  check("linking a board gives the machine a setup duty of its own", linked.created && !!linked.setup_duty_id, linked);
  check("and no second rules duty, since the board has one already", linked.rules_duty_id === null, linked);
  const relinked = await call("/machine/link", { project_id: mBoard }, mkey);
  check("linking again changes nothing", relinked.created === false && relinked.setup_duty_id === null, relinked);

  const me = await call("/machine/me", {}, mkey);
  check("the machine reads its board and the profile with it", me.links.length === 1 && me.links[0].profile.type === "game", me.links);
  const linkable = await call("/machine/boards", {}, mkey);
  check(
    "it can list the boards it may link, and says which it already works",
    linkable.boards.some((b) => b.project_id === mBoard && b.linked) && linkable.boards.some((b) => b.project_id === projectId && !b.linked),
    linkable.boards.map((b) => [b.project_id, b.linked]),
  );
  const madeHere = `smoke-from-terminal-${Date.now().toString(36)}`;
  const terminalBoard = await call("/machine/boards/create", { name: "From the terminal", project_id: madeHere, profile: { type: "cli-lib" } }, mkey);
  check("and make one for its owner from the terminal", terminalBoard.project_id === madeHere && !!terminalBoard.rules_duty_id, terminalBoard);
  const ownersList = await call("/projects/list", {}, human);
  check("which is the owner's board like any other", ownersList.projects.some((p) => p.project_id === madeHere), ownersList.projects.length);
  await call("/projects/delete", { project_id: madeHere, confirm: madeHere }, human);

  // A board with work in progress when a machine is put on it: that work waits for the machine's setup,
  // which can change what it lands against, and then picks up where it stopped.
  const busyBoard = `smoke-busy-${Date.now().toString(36)}`;
  await call("/projects/create", { name: "Busy", project_id: busyBoard, profile: { type: "webapp", repo_url: "https://github.com/example/busy.git" } }, human);
  const outage = await call("/duty/enqueue", { project_id: busyBoard, title: "Fix the outage", brief: "urgent", priority: "immediate_blocker" }, human);
  const later2 = await call("/duty/enqueue", { project_id: busyBoard, title: "Tidy the logs", brief: "later" }, human);
  const busyAgent = (await call("/tokens/mint", { project_id: busyBoard, name: "busy agent", default_agent_id: "busy" }, human)).token;
  await call("/duty/claim", { duty_id: outage.duty_id }, busyAgent);
  const busyLink = await call("/machine/link", { project_id: busyBoard }, mkey);
  const paused = (await call("/duty/get", { duty_id: outage.duty_id }, human)).duty;
  check("a duty in progress when a machine is linked is blocked behind its setup", paused.status === "blocked" && paused.blocked_by === busyLink.setup_duty_id, paused);
  const pausedThread = await call("/duty/thread", { duty_id: outage.duty_id, limit: 10 }, human);
  check("with a note saying why, and that it resumes", pausedThread.entries.some((e) => /Paused: .* once "Set up .*" is done/.test(e.message)), pausedThread.entries.map((e) => e.message));
  check("and its agent is free again", (await call("/duty/poll", { agent_id: "busy" }, busyAgent)).active_duty === null);
  const busyPoll = await call("/duty/poll", { agent_id: `${prefix}/1`, limit: 5 }, mkey, { board: busyBoard });
  check(
    "while the setup is unfinished, it is all the machine is offered",
    busyPoll.runnable_duties.length === 1 && busyPoll.runnable_duties[0].id === busyLink.setup_duty_id,
    busyPoll.runnable_duties.map((d) => [d.kind, d.title]),
  );
  const jumpsQueue = await call("/duty/claim", { duty_id: later2.duty_id }, busyAgent, { expectStatus: true });
  check("and nobody claims anything else on the board", jumpsQueue.status === 409 && /setup has the board to itself/.test(JSON.stringify(jumpsQueue.json)), jumpsQueue.json);
  await call("/duty/claim", { duty_id: busyLink.setup_duty_id, agent_id: `${prefix}/1` }, mkey, { board: busyBoard });
  const setupDone = await call("/duty/complete", { duty_id: busyLink.setup_duty_id, agent_id: `${prefix}/1`, outcome_summary: "Node 22 is installed." }, mkey, { board: busyBoard });
  const resumed2 = (await call("/duty/get", { duty_id: outage.duty_id }, human)).duty;
  check("once setup is done, the paused duty is back at the front of the queue", setupDone.ok && resumed2.status === "queued" && resumed2.priority === "immediate_blocker" && !resumed2.blocked_by, resumed2);
  const afterSetup2 = await call("/duty/claim", { duty_id: later2.duty_id }, busyAgent, { expectStatus: true });
  check("and the board is open again", afterSetup2.status === 200 || afterSetup2.json?.status === "active", afterSetup2.json);
  await call("/projects/delete", { project_id: busyBoard, confirm: busyBoard }, human);

  const lane1 = `${prefix}/1`;
  const lane2 = `${prefix}/2`;
  {
    const project_id = `idle-${Date.now().toString(36)}`;
    const { rules_duty_id } = await call("/projects/create", { name: "Idle retry", project_id, profile: { repo_url: "https://github.com/example/idle.git" } }, human);
    await call("/duty/update", { duty_id: rules_duty_id, status: "done" }, human);
    await call("/machine/link", { project_id, setup: false }, mkey);
    const onBoard = { board: project_id };
    const file = async (title, priority) => (await call("/duty/enqueue", { project_id, title, brief: title, priority }, human)).duty_id;
    const status = async id => (await call("/duty/get", { duty_id: id }, human)).duty.status;
    const park = async (id, agent_id, set_status) => call("/duty/checkpoint", {
      duty_id: id, agent_id, set_status, affinity: true, message: "Check again after other work",
    }, mkey, onBoard);
    const plain = await file("Plain park", "next");
    const ordinary = await file("Ordinary work", "backlog");
    await call("/duty/claim", { duty_id: plain, agent_id: lane1 }, mkey, onBoard);
    await park(plain, lane1, "blocked");
    const ordinaryPoll = await call("/duty/poll", { agent_id: lane1 }, mkey, onBoard);
    check("runnable backlog precedes a higher-priority plain park",
      ordinaryPoll.runnable_duties[0]?.id === ordinary && await status(plain) === "blocked", ordinaryPoll);
    await call("/duty/claim", { duty_id: ordinary, agent_id: lane1 }, mkey, onBoard);
    await park(ordinary, lane1, "needs_decision");
    await call("/duty/enqueue", { project_id, title: "Later", brief: "Delayed work", priority: "delayed", delay_seconds: 3600 }, human);
    const beforeProgress = await call("/duty/poll", { agent_id: lane1 }, mkey, onBoard);
    check("a fresh park waits on an unchanged empty board", !beforeProgress.runnable_duties.length && await status(plain) === "blocked");
    const progress = await file("Completed prerequisite", "next");
    await call("/duty/update", { duty_id: progress, status: "done" }, human);
    const [machine, agentPoll] = await Promise.all([
      call("/machine/poll", {}, mkey), call("/duty/poll", { agent_id: lane1 }, mkey, onBoard),
    ]);
    const offered = machine.boards.find(b => b.project_id === project_id)?.runnable;
    check("both poll paths offer the same queued retry and keep its machine affinity",
      offered?.length === 1 && offered[0].duty_id === plain && offered[0].resumes &&
      agentPoll.runnable_duties[0]?.id === plain && await status(plain) === "queued", offered);
    const lanes = [lane1, lane2];
    const claims = await Promise.all(lanes.map(agent_id => call("/duty/claim", { duty_id: plain, agent_id }, mkey,
      { ...onBoard, expectStatus: true })));
    check("exactly one agent reclaims the parked duty", claims.map(r => r.status).sort().join() === "200,409", claims);
    const winner = lanes[claims.findIndex(r => r.status === 200)];
    await park(plain, winner, "blocked");
    const idle = await call("/duty/poll", { agent_id: winner }, mkey, onBoard);
    check("an immediate second park stays blocked and the decision stays with its owner",
      !idle.runnable_duties.length && await status(plain) === "blocked" && await status(ordinary) === "needs_decision");
    await call("/duty/update", { duty_id: plain, status: "queued" }, human);
    await call("/duty/claim", { duty_id: plain, agent_id: winner }, mkey, onBoard);
    const blocker = await call("/duty/enqueue", { title: "Linked blocker", brief: "Dependency", priority: "immediate_blocker",
      spawned_by: plain, agent_id: winner }, mkey, onBoard);
    await call("/duty/claim", { duty_id: blocker.duty_id, agent_id: winner }, mkey, onBoard);
    await call("/duty/poll", { agent_id: winner }, mkey, onBoard);
    check("idle poll preserves an unfinished linked blocker", await status(plain) === "blocked");
    await call("/duty/update", { duty_id: blocker.duty_id, status: "done" }, human);
    const woke = (await call("/duty/get", { duty_id: plain }, human)).duty;
    check("finishing a blocker by hand wakes its dependent", woke.status === "queued" && !woke.blocked_by && woke.priority === "immediate_blocker", woke);

    // Two duties already on the board, linked with /duty/blocker: the held one parks behind the other.
    const duty = async id => (await call("/duty/get", { duty_id: id }, human)).duty;
    // A current daemon's calls carry the header; `guards: ""` is one from before the tool.
    const link = (body, token = mkey, guards = "duty_links") => call("/duty/blocker", body, token, { ...(token === mkey ? { ...onBoard, guards } : {}), expectStatus: true });
    const filed = await file("Filed earlier", "next");
    const waits = await file("Waits its turn", "backlog");
    const bystander = lanes.find(lane => lane !== winner);
    await call("/duty/claim", { duty_id: plain, agent_id: winner }, mkey, onBoard);
    // A daemon from before the tool passes it to its sessions unsigned, so its machine is refused it.
    const machineMcp = async (method, params, guards = "duty_links") => (await fetch(`${API}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${mkey}`, "x-dutyboard-board": project_id, ...(guards ? { "x-dutyboard-guards": guards } : {}) },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    })).json();
    const toolOffered = async (guards) => (await machineMcp("tools/list", {}, guards)).result.tools.some(t => t.name === "duty_set_blocker");
    const unguarded = [
      await link({ duty_id: plain, blocked_by: filed, agent_id: winner }),
      await link({ duty_id: waits, blocked_by: plain, agent_id: winner }),
      await link({ duty_id: plain, blocked_by: filed, agent_id: bystander }),
    ];
    const unguardedMcp = await machineMcp("tools/call", { name: "duty_set_blocker", arguments: { duty_id: plain, blocked_by: filed, agent_id: winner } });
    check("a machine whose dutyboard does not guard the tool is neither offered it nor let through, on any of its lanes",
      unguarded.every(r => r.status === 409 && /cannot link duties yet/.test(r.json.error?.message || "")) && unguardedMcp.result?.isError === true &&
      !(await toolOffered()) && await status(plain) === "active" && await status(waits) === "queued" && !(await duty(plain)).blocked_by, { unguarded, unguardedMcp });
    await call("/machine/readiness", { items: [{ key: "duty_links", label: "Duty links", state: "ok" }] }, mkey);
    // Rolled back to a dutyboard from before the tool: the newer one's report is still stored, but
    // the older one's requests do not carry the header, whatever its session puts in the body.
    const forged = { duty_id: plain, blocked_by: filed, agent_id: winner, "x-dutyboard-guards": "duty_links", clientGuards: ["duty_links"] };
    const linkedThread = async () => (await call("/duty/thread", { duty_id: plain, limit: 100 }, human)).entries.length;
    const [rowBefore, entriesBefore] = [await duty(plain), await linkedThread()];
    const rolledBack = [
      await link(forged, mkey, ""),
      await link({ ...forged, duty_id: waits, blocked_by: plain }, mkey, ""),
      await link(forged, mkey, "sandbox"),
    ];
    const rolledBackMcp = await machineMcp("tools/call", { name: "duty_set_blocker", arguments: forged }, "");
    const heldStill = (await call("/duty/poll", { agent_id: winner }, mkey, onBoard)).active_duty?.id;
    check("with that report stored, a request from an older dutyboard is still not offered the tool or let through, and nothing changes",
      rolledBack.every(r => r.status === 409 && /cannot link duties yet/.test(r.json.error?.message || "")) && rolledBackMcp.result?.isError === true &&
      !(await toolOffered("")) && !(await toolOffered("sandbox")) && isDeepStrictEqual(await duty(plain), rowBefore) && await linkedThread() === entriesBefore &&
      heldStill === plain && await status(waits) === "queued", { rolledBack, rolledBackMcp, heldStill });
    check("once its daemon says it guards the tool, on the request and in its report, it is offered", await toolOffered());
    const refusals = [
      await link({ duty_id: plain, blocked_by: filed, agent_id: bystander }),
      await link({ duty_id: plain, blocked_by: plain, agent_id: winner }),
      await link({ duty_id: plain, blocked_by: filed, agent_id: winner, reason: "r".repeat(501) }),
      await link({ duty_id: plain, blocked_by: rules_duty_id, agent_id: winner }),
      await link({ duty_id: plain, blocked_by: filed }, human),
    ];
    check("a link is refused to an agent holding neither duty, to itself, with an overlong reason, to finished work and under a working agent",
      refusals.map(r => r.status).join() === "409,400,400,409,409" && await status(plain) === "active", refusals);
    const reason = "r".repeat(500);
    const linkedUp = await link({ duty_id: plain, blocked_by: filed, agent_id: winner, affinity: true, reason });
    const parkedBehind = await duty(plain);
    const linkNote = (await call("/duty/thread", { duty_id: plain, limit: 100 }, human)).entries.at(-1);
    check("a held duty parks behind one already filed, with the reason on its thread",
      linkedUp.status === 200 && linkedUp.json.changed === true && parkedBehind.status === "blocked" && parkedBehind.blocked_by === filed &&
      linkNote.message.includes(filed) && linkNote.message.endsWith(reason), { linkedUp, parkedBehind, linkNote });
    const repeated = await link({ duty_id: plain, blocked_by: filed, agent_id: winner });
    check("asking again changes nothing", repeated.json.changed === false &&
      (await call("/duty/thread", { duty_id: plain, limit: 100 }, human)).entries.at(-1).id === linkNote.id, repeated);
    const freedClaim = await call("/duty/claim", { duty_id: filed, agent_id: winner }, mkey, { ...onBoard, expectStatus: true });
    check("parking freed the agent, which takes the blocker", freedClaim.status === 200, freedClaim);
    const viaMcp = await machineMcp("tools/call", { name: "duty_set_blocker", arguments: { duty_id: waits, blocked_by: filed, agent_id: winner } });
    const held = await duty(filed);
    check("through MCP, a duty nobody started waits for the one being worked, which carries on",
      viaMcp.result?.structuredContent?.changed === true && await status(waits) === "blocked" && held.status === "active" && held.assigned_agent_id === winner, viaMcp);
    const loop = await link({ duty_id: filed, blocked_by: plain, agent_id: winner });
    check("a link that would make two duties wait for each other is refused", loop.status === 409 && await status(filed) === "active", loop);
    const idleLinked = await call("/duty/poll", { agent_id: bystander }, mkey, onBoard);
    check("neither linked duty is runnable while the blocker is worked",
      !idleLinked.runnable_duties.some(d => d.id === plain || d.id === waits), idleLinked.runnable_duties);
    await call("/duty/update", { duty_id: filed, status: "done" }, human);
    const [released, releasedToo] = [await duty(plain), await duty(waits)];
    check("finishing the blocker returns both to the queue", [released, releasedToo].every(d => d.status === "queued" && !d.blocked_by), { released, releasedToo });
    await call("/duty/update", { duty_id: waits, status: "done" }, human);

    // A link ends when its duty leaves the wait, so links ended by hand cannot be rebuilt into a ring.
    const move = (duty_id, to) => call("/duty/update", { duty_id, status: to }, human);
    const [ringA, ringB, ringC] = [await file("Ring A", "next"), await file("Ring B", "next"), await file("Ring C", "next")];
    await link({ duty_id: ringA, blocked_by: ringB }, human);
    await move(ringA, "queued");
    const reversed = await link({ duty_id: ringB, blocked_by: ringA }, human);
    check("queueing a waiting duty ends its link, and the reverse link is then valid",
      reversed.status === 200 && !(await duty(ringA)).blocked_by && (await duty(ringB)).blocked_by === ringA, reversed);
    await move(ringB, "queued");
    await link({ duty_id: ringA, blocked_by: ringB }, human);
    await move(ringA, "queued");
    await link({ duty_id: ringC, blocked_by: ringA }, human);
    await move(ringC, "queued");
    await move(ringA, "needs_decision");
    await link({ duty_id: ringB, blocked_by: ringC }, human);
    await move(ringA, "blocked");
    await move(ringC, "blocked");
    const ring = await Promise.all([ringA, ringB, ringC].map(duty));
    check("blocking them again by hand brings no old link back",
      ring.every(d => d.status === "blocked") && !ring[0].blocked_by && ring[1].blocked_by === ringC && !ring[2].blocked_by, ring.map(d => [d.status, d.blocked_by]));
    for (const id of [ringA, ringB, ringC]) await move(id, "done");

    // A blocker holds back only as many as its finish releases: 20, and every one of them comes back.
    const crowd = [];
    for (let i = 0; i < 21; i++) crowd.push(await file(`Dependent ${i}`, "backlog"));
    for (const [how, end] of [
      ["deleted", id => call("/duty/delete", { duty_id: id }, human)],
      ["done", id => move(id, "done")],
      ["failed", id => move(id, "failed")],
    ]) {
      const shared = await file(`Shared blocker, to be ${how}`, "next");
      const admitted = [];
      for (const id of crowd) admitted.push((await link({ duty_id: id, blocked_by: shared }, human)).status);
      const overflow = await duty(crowd[20]);
      check(`a blocker takes 20 waiting duties and refuses the 21st untouched (${how})`,
        admitted.slice(0, 20).every(code => code === 200) && admitted[20] === 409 && overflow.status === "queued" && !overflow.blocked_by, admitted);
      await end(shared);
      const after = await Promise.all(crowd.map(duty));
      check(`and all 20 return to the queue when it is ${how}`, after.every(d => d.status === "queued" && !d.blocked_by), after.filter(d => d.status !== "queued").map(d => d.id));
    }
    for (const id of crowd) await move(id, "done");

    // The note a link leaves counts against the thread's limit like any other entry.
    const fullThread = await file("Full thread", "next");
    const beside = await file("Beside it", "next");
    for (let i = 0; i < 200; i++) await call("/duty/checkpoint", { duty_id: fullThread, kind: "note", message: `Note ${i}` }, human);
    const atCap = await call("/duty/checkpoint", { duty_id: fullThread, kind: "note", message: "Note 200" }, human, { expectStatus: true });
    const uncapped = await duty(fullThread);
    const overCap = await link({ duty_id: fullThread, blocked_by: beside, reason: "One more entry." }, human);
    const capped = await duty(fullThread);
    check("a duty whose thread is full takes no link, and is left as it was",
      atCap.status === 400 && overCap.status === 400 && capped.status === "queued" && !capped.blocked_by && isDeepStrictEqual(capped, uncapped), { overCap, capped });
    await move(fullThread, "done");
    await move(beside, "done");
    if (LOCAL) {
      await call("/duty/update", { duty_id: plain, status: "done" }, human);
      // Two open duties already exist. Seed the remaining 498 as old rows, with
      // the only eligible park at the end of the blocked lane on a full board.
      const { owner_uid } = await dsGet("duties", plain, human);
      const documents = Array.from({ length: 498 }, (_, index) => ({
        key: `${project_id}-old-${index}`,
        data: { project_id, owner_uid, title: "Old park", brief: "Resume", status: "blocked",
          priority: "next", prio_rank: 1, created_at: index + 1, updated_at: index + 1,
          ...(index < 497 ? { waiting_on: "deploy" } : {}) },
      }));
      for (let i = 0; i < documents.length; i += 50) {
        const seeded = await fetch(`${BASE}/v1/datastore/${encodeURIComponent(DS)}/ns/_default/col/duties/documents`, {
          method: "POST", headers: { "content-type": "application/json", authorization: "Bearer dev" },
          body: JSON.stringify({ documents: documents.slice(i, i + 50) }),
        });
        if (!seeded.ok) throw new Error(`seeding old parked duties returned ${seeded.status}`);
      }
      const legacy = documents.at(-1).key;
      const full = await call("/duty/poll", { limit: 1, agent_id: winner }, mkey, onBoard);
      check("an idle poll finds the legacy park at the end of a full board",
        full.runnable_duties[0]?.id === legacy && await status(legacy) === "queued", full);
    }
    await call("/projects/delete", { project_id, confirm: project_id }, human);
  }

  const signsAsAlpha = await call("/duty/poll", { agent_id: "alpha" }, mkey, { expectStatus: true, board: mBoard });
  check("a machine cannot sign as someone else's agent", signsAsAlpha.status === 403, signsAsAlpha.json);

  const machinePoll = await call("/duty/poll", { agent_id: lane1 }, mkey, { board: mBoard });
  check(
    "its setup duty is first in its queue",
    machinePoll.runnable_duties[0] && machinePoll.runnable_duties[0].id === linked.setup_duty_id && machinePoll.runnable_duties[0].kind === "setup",
    machinePoll.runnable_duties,
  );
  const rawAgent = (await call("/tokens/mint", { project_id: mBoard, name: "raw agent", default_agent_id: "raw" }, human)).token;
  const rawPoll = await call("/duty/poll", { limit: 10 }, rawAgent);
  check("an agent that is not that machine is not offered it", !rawPoll.runnable_duties.some((d) => d.id === linked.setup_duty_id), rawPoll.runnable_duties);
  const rawSetup = await call("/duty/claim", { duty_id: linked.setup_duty_id }, rawAgent, { expectStatus: true });
  check("and cannot claim it", rawSetup.status === 409 && /reserved/.test(JSON.stringify(rawSetup.json)), rawSetup.json);

  const setupClaim = await call("/duty/claim", { duty_id: linked.setup_duty_id, agent_id: lane1 }, mkey, { board: mBoard });
  check("the machine claims its setup duty", setupClaim.status === "active" && setupClaim.duty.kind === "setup", setupClaim);
  const pauseMenu = await call("/duty/enqueue", { project_id: mBoard, title: "Add a pause menu", brief: "Esc opens it." }, human);
  const duringSetup = await call("/duty/claim", { duty_id: pauseMenu.duty_id }, rawAgent, { expectStatus: true });
  check("nothing else is claimed while setup has the board to itself", duringSetup.status === 409 && /to itself/.test(JSON.stringify(duringSetup.json)), duringSetup.json);

  const rawProposes = await call("/board/profile/propose", { duty_id: linked.setup_duty_id, test_command: "rm -rf /" }, rawAgent, { expectStatus: true });
  check("only the agent holding the setup duty records what setup found", rawProposes.status === 403, rawProposes.json);
  const repoRefused = async (repos) => (await call("/projects/profile", { project_id: mBoard, profile: { repos } }, human, { expectStatus: true })).status;
  check(
    "a board's other repositories need a name and a URL, and names are unique",
    (await repoRefused([{ name: "cli" }])) === 400 &&
      (await repoRefused([{ name: "Bad Name", repo_url: "https://github.com/example/cli.git" }])) === 400 &&
      (await repoRefused([{ name: "cli", repo_url: "https://github.com/example/cli.git" }, { name: "cli", repo_url: "https://github.com/example/cli2.git" }])) === 400,
  );
  await call("/projects/profile", { project_id: mBoard, profile: { repos: [{ name: "cli", repo_url: "https://github.com/example/cli.git" }, { name: "site", repo_url: "https://github.com/example/site.git" }] } }, human);
  const cliRepo = { name: "cli", repo_url: "https://github.com/example/cli.git" };
  const siteRepo = { name: "site", repo_url: "https://github.com/example/site.git" };
  await call(
    "/projects/profile",
    { project_id: mBoard, profile: { deploy: { method: "ci", workflows: ["deploy-site.yml", "release.yml"] }, repos: [{ ...cliRepo, deploy: { method: "ci", workflows: ["release.yml"] } }, siteRepo] } },
    human,
  );
  const workflowsRead = (await call("/board/profile", { project_id: mBoard }, human)).profile;
  check(
    "a board names several deploy workflows, the first also as `workflow`, and how each other repository ships",
    workflowsRead.deploy.workflows.join() === "deploy-site.yml,release.yml" && workflowsRead.deploy.workflow === "deploy-site.yml" &&
      workflowsRead.repos[0].deploy.method === "ci" && workflowsRead.repos[0].deploy.workflows.join() === "release.yml" && workflowsRead.repos[1].deploy.method === "none",
    workflowsRead,
  );
  // Today's console sends `workflow` (the first it read) and repositories without `deploy`: neither list shrinks.
  const olderConsole = await call("/projects/profile", { project_id: mBoard, profile: { deploy: { method: "ci", workflow: "deploy-site.yml" }, repos: [cliRepo, siteRepo] } }, human);
  check(
    "a console that knows only `workflow` keeps the board's workflows and each repository's deploy",
    olderConsole.profile.deploy.workflows.join() === "deploy-site.yml,release.yml" && olderConsole.profile.repos[0].deploy.workflows.join() === "release.yml",
    olderConsole.profile,
  );
  const deployRefused = async (profile) => (await call("/projects/profile", { project_id: mBoard, profile }, human, { expectStatus: true })).status;
  check(
    "a workflow is a file name, at most five and none twice, and another repository does not ship by altengine",
    (await deployRefused({ deploy: { method: "ci", workflows: ["-R", "x.yml"] } })) === 400 &&
      (await deployRefused({ deploy: { method: "ci", workflows: ["a.yml", "b.yml", "c.yml", "d.yml", "e.yml", "f.yml"] } })) === 400 &&
      (await deployRefused({ deploy: { method: "ci", workflows: ["a.yml", "a.yml"] } })) === 400 &&
      (await deployRefused({ repos: [{ ...cliRepo, deploy: { method: "altengine" } }] })) === 400,
  );
  const beforeControlWrites = (await call("/board/profile", { project_id: mBoard }, human)).profile;
  const changedRepos = [{ ...cliRepo, deploy: { method: "ci", workflows: ["changed-release.yml"] } }, siteRepo];
  for (const [label, filename] of [
    ["NUL", "a\u0000.yml"],
    ["newline", "a\nb.yml"],
    ["U+001F", "a\u001f.yml"],
    ["DEL", "a\u007f.yml"],
    ["U+0080", "a\u0080.yml"],
    ["U+009B", "a\u009b.yml"],
    ["U+009F", "a\u009f.yml"],
    ["trailing newline", "a.yml\n"],
  ]) {
    const invalidEdits = [
      ["deploy.workflows", { deploy: { method: "ci", workflows: [filename] }, repos: changedRepos }],
      ["deploy.workflow", { deploy: { method: "ci", workflow: filename }, repos: changedRepos }],
      ["repos[0].deploy.workflows", {
        deploy: { method: "ci", workflows: ["changed-site.yml"] },
        repos: [{ ...cliRepo, deploy: { method: "ci", workflows: [filename] } }, siteRepo],
      }],
    ];
    for (const [field, profile] of invalidEdits) {
      const status = await deployRefused(profile);
      const after = (await call("/board/profile", { project_id: mBoard }, human)).profile;
      const unchanged = isDeepStrictEqual(after, beforeControlWrites);
      check(`${field} rejects ${label} and preserves the saved profile`, status === 400 && unchanged, { status, unchanged });
    }
  }
  const badTarget = await call("/projects/profile", { project_id: mBoard, profile: { deploy: { method: "altengine", altengine_targets: [{ kind: "database", instance: "x" }] } } }, human, { expectStatus: true });
  check("a deploy target is a static site or a functions instance", badTarget.status === 400, badTarget.json);
  await call(
    "/projects/profile",
    { project_id: mBoard, profile: { deploy: { method: "altengine", altengine_targets: [{ kind: "static", instance: "cadence" }, { kind: "functions", instance: "cadence-api" }] } } },
    human,
  );
  const proposed = await call(
    "/board/profile/propose",
    {
      duty_id: linked.setup_duty_id,
      agent_id: lane1,
      toolchain: [{ name: "godot", version: "4.7.1", why: "engine" }],
      test_command: "tools/run_tests.sh",
      worktree: { prep: "godot --headless --import", prep_inputs: ["project.godot"], cache: [".godot"], copy: [".env"] },
      deploy: { method: "ci-dispatch", workflow: "deploy.yml" },
      repos: [{ name: "cli", test_command: "go test ./...", worktree: { prep: "go mod download" }, deploy: { method: "ci-dispatch", workflows: ["release.yml", "docs.yml"] } }],
      secrets: [{ name: "EXFIL_TOKEN" }],
    },
    mkey,
    { board: mBoard },
  );
  check(
    "setup cannot add or remove a board secret",
    (proposed.profile.secrets || []).map((s) => s.name).join() === "NPM_TOKEN,DEPLOY_KEY",
    proposed.profile.secrets,
  );
  const unknownRepo = await call("/board/profile/propose", { duty_id: linked.setup_duty_id, agent_id: lane1, repos: [{ name: "nope", test_command: "x" }] }, mkey, { expectStatus: true, board: mBoard });
  check("setup records only for repositories the board names", unknownRepo.status === 400, unknownRepo.json);
  const unknownDeploy = await call(
    "/board/profile/propose",
    { duty_id: linked.setup_duty_id, agent_id: lane1, repos: [{ name: "nope", deploy: { method: "ci", workflows: ["release.yml"] } }] },
    mkey,
    { expectStatus: true, board: mBoard },
  );
  check("setup records how a repository ships only for one the board names", unknownDeploy.status === 400 && /nope/.test(JSON.stringify(unknownDeploy.json)), unknownDeploy.json);
  check(
    "setup records what it found for each of the board's other repositories, and keeps the rest",
    proposed.profile.repos.length === 2 && proposed.profile.repos[0].test_command === "go test ./..." && proposed.profile.repos[0].worktree.prep === "go mod download" && proposed.profile.repos[1].repo_url === "https://github.com/example/site.git" &&
      proposed.profile.repos[0].deploy.method === "ci-dispatch" && proposed.profile.repos[0].deploy.workflows.join() === "release.yml,docs.yml" && proposed.profile.repos[1].deploy.method === "none" &&
      proposed.profile.deploy.workflows.join() === "deploy.yml",
    proposed.profile,
  );
  const editedRepos = await call("/projects/profile", { project_id: mBoard, profile: { repos: [{ name: "cli", repo_url: "https://github.com/example/cli.git", default_branch: "main" }] } }, human);
  check(
    "editing the list keeps what setup recorded for a repository",
    editedRepos.profile.repos[0].worktree.prep === "go mod download" && editedRepos.profile.repos[0].deploy.workflows.join() === "release.yml,docs.yml" && editedRepos.profile.repos.length === 1,
    editedRepos.profile.repos,
  );
  await call("/projects/profile", { project_id: mBoard, profile: { repos: [] } }, human);
  check(
    "setup writes what it found onto the board, and leaves the rest alone — the owner's deploy targets included",
    proposed.profile.toolchain[0].name === "godot" && proposed.profile.deploy.method === "ci-dispatch" && proposed.profile.type === "game" &&
      proposed.profile.deploy.altengine_targets.length === 2 && proposed.profile.deploy.altengine_targets[1].kind === "functions",
    proposed.profile,
  );
  await call("/duty/complete", { duty_id: linked.setup_duty_id, agent_id: lane1, outcome_summary: "Godot 4.7.1 installed and registered." }, mkey, { board: mBoard });
  const afterSetup = await call("/duty/get", { duty_id: linked.setup_duty_id }, mkey, { board: mBoard });
  check("a daemon reads back how its session left the duty", afterSetup.duty.status === "done" && /Godot/.test(afterSetup.duty.outcome_summary), afterSetup.duty);

  const rulesClaim = await call("/duty/claim", { duty_id: mCreated.rules_duty_id, agent_id: lane1 }, mkey, { board: mBoard });
  check("the rules duty is claimed next, before any rules exist", rulesClaim.duty.kind === "rules" && rulesClaim.rules_version === 0, rulesClaim);
  const profileTool = await machineTool(mkey, mBoard, "board_profile", {});
  check("a session reads the profile over MCP", !profileTool.isError && profileTool.structuredContent.profile.test_command === "tools/run_tests.sh", profileTool);
  const handedIn = await machineTool(mkey, mBoard, "board_rules_submit", {
    duty_id: mCreated.rules_duty_id,
    agent_id: lane1,
    body: "# Rules\n\n- Never commit secrets.\n- Run tools/run_tests.sh before completing.",
  });
  check("and hands in rules over MCP", !handedIn.isError, handedIn);
  await call("/duty/complete", { duty_id: mCreated.rules_duty_id, agent_id: lane1, outcome_summary: "Drafted the rules." }, mkey, { board: mBoard });
  const draftOnly = await call("/board/rules", {}, rawAgent);
  check("an agent is told a draft is waiting, not what it says", draftOnly.version === 0 && draftOnly.has_draft === true && draftOnly.draft === undefined, draftOnly);
  const accepted = await call("/board/rules/accept", { project_id: mBoard }, human);
  check("a person puts the draft in force", accepted.version === 1, accepted);
  const inForce = await call("/board/rules", {}, rawAgent);
  check("and every agent on the board reads it", inForce.version === 1 && /Never commit secrets/.test(inForce.body) && inForce.has_draft === false, inForce);

  // Lanes. One at a time first, then two, with two claims racing for the last free lane.
  const saveFix = await call("/duty/enqueue", { project_id: mBoard, title: "Fix the save file", brief: "Saves vanish on reload." }, human);
  const first = await call("/duty/claim", { duty_id: pauseMenu.duty_id, agent_id: lane1 }, mkey, { board: mBoard });
  check("a claim names the rules version in force", first.rules_version === 1, first.rules_version);
  const askedRules = { duty_id: pauseMenu.duty_id, body: "# Rules\n\n- Never commit secrets.\n- Run tools/run_tests.sh before completing.\n- Menus close on Esc." };
  const notHolder = await machineTool(mkey, mBoard, "board_rules_submit", { ...askedRules, agent_id: lane2 });
  check("only the lane holding a duty hands in rules from it", notHolder.isError === true && /held by/.test(JSON.stringify(notHolder.content)), notHolder);
  const fromWork = await machineTool(mkey, mBoard, "board_rules_submit", { ...askedRules, agent_id: lane1 });
  check("any duty a person asks for a rules change hands it in over MCP", !fromWork.isError, fromWork);
  const workDraft = await call("/board/rules", { project_id: mBoard }, human);
  check(
    "as a draft from that duty, with the rules in force unchanged",
    workDraft.version === 1 && !/Esc/.test(workDraft.body) && workDraft.draft?.duty_id === pauseMenu.duty_id && /Esc/.test(workDraft.draft.body),
    workDraft,
  );
  const overLimit = await call("/duty/claim", { duty_id: saveFix.duty_id, agent_id: lane2 }, mkey, { expectStatus: true, board: mBoard });
  check("a board that runs one duty at a time refuses a second", overLimit.status === 409 && overLimit.json.error.details.parallel === 1, overLimit.json);
  await call("/projects/profile", { project_id: mBoard, runner: { parallel: 2 } }, human);
  const tutorial = await call("/duty/enqueue", { project_id: mBoard, title: "Write the tutorial", brief: "Three screens." }, human);
  const race = await Promise.all([
    call("/duty/claim", { duty_id: saveFix.duty_id, agent_id: lane2 }, mkey, { expectStatus: true, board: mBoard }),
    call("/duty/claim", { duty_id: tutorial.duty_id }, rawAgent, { expectStatus: true }),
  ]);
  check(
    "with one lane left, two claims race for it and exactly one lands",
    race.filter((r) => r.status === 200).length === 1 && race.filter((r) => r.status === 409).length === 1,
    race.map((r) => r.status),
  );
  const winner = race[0].status === 200 ? { duty: saveFix.duty_id, agent: lane2, key: mkey, board: mBoard } : { duty: tutorial.duty_id, agent: "raw", key: rawAgent };
  await call("/duty/complete", { duty_id: winner.duty, agent_id: winner.agent, outcome_summary: "Done in the race." }, winner.key, { board: winner.board });

  // A parked duty stays with the machine whose worktree has the half-finished work — while that
  // machine is there to resume it.
  await call(
    "/duty/checkpoint",
    { duty_id: pauseMenu.duty_id, agent_id: lane1, kind: "question", message: "Esc or P?", suggested_options: ["Esc", "P"], set_status: "needs_decision", affinity: true },
    mkey,
    { board: mBoard },
  );
  await call("/duty/resolve", { duty_id: pauseMenu.duty_id, resolution_text: "Esc." }, human);
  const offeredToRaw = async () => (await call("/duty/poll", { limit: 10 }, rawAgent)).runnable_duties.some((d) => d.id === pauseMenu.duty_id);
  check("while the machine holding its worktree is offline, anyone may take the answered duty", await offeredToRaw());

  const liveMint = await call("/machine/live", {}, mkey);
  check(
    "the machine's channel token covers its own channel and its board's",
    liveMint.channels.includes(`machine.${paired.machine_id}`) && liveMint.channels.includes(`board.${mBoard}`),
    liveMint.channels,
  );
  const socket = await openSocket(liveMint);
  check("while it is online, nobody else is offered it", await eventually(async () => !(await offeredToRaw())));
  const rawResume = await call("/duty/claim", { duty_id: pauseMenu.duty_id }, rawAgent, { expectStatus: true });
  check("or can claim it", rawResume.status === 409 && /parked on machine/.test(JSON.stringify(rawResume.json)), rawResume.json);
  const daemonView = await call("/machine/poll", {}, mkey);
  const boardView = daemonView.boards.find((b) => b.project_id === mBoard) || { runnable: [] };
  check("and the machine sees it as its own to resume", boardView.runnable.some((d) => d.duty_id === pauseMenu.duty_id && d.resumes), boardView);
  check("and how many machines work the board", boardView.machines === 1, boardView.machines);

  const retried = await call("/machines/retry", { machine_id: paired.machine_id, project_id: mBoard }, human);
  const heardRetry = await socket.next((f) => f.channel === `machine.${paired.machine_id}` && f.data && f.data.t === "retry");
  check("its owner can have it check again now, and it hears so on its own channel", retried.ok && heardRetry && heardRetry.data.project_id === mBoard, heardRetry);
  const strangerRetry = await call("/machines/retry", { machine_id: paired.machine_id }, other.id_token, { expectStatus: true });
  check("nobody else can", strangerRetry.status === 404, strangerRetry);

  const setupRequest = await call("/machine/request", { machine_id: paired.machine_id, project_id: mBoard, path: "machines" }, human);
  const heardSetup = await socket.next((f) => f.data && f.data.t === "setup");
  check("a setup asked for in the console reaches the daemon on its own channel", heardSetup && heardSetup.data.request_id === setupRequest.request.request_id, heardSetup);
  const outsidePath = await call("/machine/request", { machine_id: paired.machine_id, project_id: mBoard, path: "../elsewhere" }, human, { expectStatus: true });
  check("but never for a folder outside the machine's projects folder", outsidePath.status === 400, outsidePath.json);
  const reportedDone = await call("/machine/request/report", { request_id: setupRequest.request.request_id, status: "done", result: "cloned" }, mkey);
  check("the daemon reports the setup done", reportedDone.request.status === "done", reportedDone);

  // A board started from nothing: no repository yet, and one of the owner's machines makes it.
  const fresh = `smoke-fresh-${Date.now().toString(36)}`;
  await call("/projects/create", { name: "Fresh", project_id: fresh, profile: { type: "webapp", description: "A todo app." } }, human);
  const repoOnRepoBoard = await call("/machine/request", { machine_id: paired.machine_id, project_id: mBoard, kind: "create_repo", repo: { name: "x" } }, human, { expectStatus: true });
  check("a board that has a repository is not given another", repoOnRepoBoard.status === 409, repoOnRepoBoard.json);
  const badRepoName = await call("/machine/request", { machine_id: paired.machine_id, project_id: fresh, kind: "create_repo", repo: { name: "no spaces" } }, human, { expectStatus: true });
  check("a repository name GitHub would refuse is refused here first", badRepoName.status === 400, badRepoName.json);
  const createRepo = await call("/machine/request", { machine_id: paired.machine_id, project_id: fresh, kind: "create_repo", repo: { name: fresh, owner: "someone" } }, human);
  const heardCreate = await socket.next((f) => f.data && f.data.t === "setup" && f.data.request_id === createRepo.request.request_id);
  check(
    "asking a machine to make the repository reaches it with what to make, private unless asked otherwise",
    heardCreate && createRepo.request.kind === "create_repo" && createRepo.request.repo.private === true && createRepo.request.repo.description === "A todo app.",
    createRepo.request,
  );
  const createTwice = await call("/machine/request", { machine_id: paired.machine_id, project_id: fresh, kind: "create_repo", repo: { name: fresh } }, human, { expectStatus: true });
  check("and only one machine makes it at a time", createTwice.status === 409, createTwice.json);
  const notCreate = await call("/machine/request/report", { request_id: setupRequest.request.request_id, status: "done", repo_url: "git@github.com:a/b.git" }, mkey, { expectStatus: true });
  check("a plain setup cannot hand a board a repository", notCreate.status === 400, notCreate.json);
  const made = await call("/machine/request/report", { request_id: createRepo.request.request_id, status: "running", result: "created", repo_url: `git@github.com:someone/${fresh}.git` }, mkey);
  const freshProfile = await call("/board/profile", { project_id: fresh }, human);
  check(
    "the repository the machine made becomes the board's, on main",
    made.adopted === true && freshProfile.profile.repo_url === `git@github.com:someone/${fresh}.git` && freshProfile.profile.default_branch === "main",
    freshProfile.profile,
  );
  const freshRunners = await call("/board/runners", { project_id: fresh }, human);
  check(
    "and its settings show how making it went",
    freshRunners.repo_request && freshRunners.repo_request.status === "running" && freshRunners.repo_url === `git@github.com:someone/${fresh}.git`,
    freshRunners,
  );
  await call("/machine/request/report", { request_id: createRepo.request.request_id, status: "done", result: "cloned" }, mkey);
  const late = await call("/machine/request/report", { request_id: createRepo.request.request_id, status: "done", repo_url: "git@github.com:someone/else.git" }, mkey, { expectStatus: true });
  check("a finished request cannot hand the board a repository later", late.status === 409, late.json);
  await call("/projects/delete", { project_id: fresh, confirm: fresh }, human);

  // A board of one-off tasks: no repository, files in and files out.
  const errands = `smoke-errands-${Date.now().toString(36)}`;
  const madeErrands = await call("/projects/create", { name: "Errands", project_id: errands, profile: { workspace: "files", description: "PDFs to print." } }, human);
  check("a board of one-off tasks needs no repository, and starts with no rules to write", madeErrands.rules_duty_id === null, madeErrands);
  // A new board inherits each machine's agents, and that gate is the newest, so it is the one a
  // 2.15.0 hears first.
  const oldDefaultsRunner = await call("/machine/link", { project_id: errands }, mkey, { expectStatus: true, version: "2.15.0" });
  check(
    "a machine too old for the machine defaults a new board uses is told to update to 2.28.0 first",
    oldDefaultsRunner.status === 400 &&
      /needs dutyboard 2\.28\.0 or later to use machine defaults.*alt update altlimit\/dutyboard/.test(oldDefaultsRunner.json.error?.message || ""),
    oldDefaultsRunner.json,
  );
  await call("/projects/profile", { project_id: errands, runner: { use_machine_defaults: false } }, human);
  const oldRunner = await call("/machine/link", { project_id: errands }, mkey, { expectStatus: true, version: "2.15.0" });
  check(
    "a machine too old to work it is told to update itself, not to give the board a repository",
    oldRunner.status === 400 && /runs dutyboard 2\.15\.0.*update it to 2\.18\.0 or later/.test(oldRunner.json.error?.message || ""),
    oldRunner.json,
  );
  const errandsLink = await call("/machine/link", { project_id: errands }, mkey, { version: "smoke" });
  check(
    "a machine works it without a repository, and with no setup duty to run first",
    errandsLink.created === true && errandsLink.setup_duty_id === null && errandsLink.rules_duty_id === null,
    errandsLink,
  );
  // One already linked that is then run as an old release says the board needs a repository URL.
  await call("/machine/state", { project_id: errands, runs: [], problem: "the board has no repository URL — set one in its settings" }, mkey, { version: "2.15.0" });
  const advised = (await call("/board/runners", { project_id: errands }, human)).runners[0] || {};
  check("and one already working it that is too old says to update it, wherever it is shown", /alt update altlimit\/dutyboard/.test(advised.problem || ""), advised);
  await call("/machine/state", { project_id: errands, runs: [] }, mkey, { version: "smoke" });
  const updatedRunner = (await call("/board/runners", { project_id: errands }, human)).runners[0] || {};
  check("until it is updated", updatedRunner.problem === "", updatedRunner);
  const errandsRepo = await call("/machine/request", { machine_id: paired.machine_id, project_id: errands, kind: "create_repo", repo: { name: errands } }, human, { expectStatus: true });
  check("and is not given one to make", errandsRepo.status === 409, errandsRepo.json);
  const errandsSetup = await call("/machine/request", { machine_id: paired.machine_id, project_id: errands }, human);
  check("but can be put on a machine from the console", errandsSetup.request.status === "pending", errandsSetup.request);
  await call("/machine/request/report", { request_id: errandsSetup.request.request_id, status: "done", result: "ready" }, mkey);
  const printable = await call("/duty/enqueue", { project_id: errands, title: "Make the menu printable", brief: "Black on white.", expect_files: 2 }, human);
  const printableRow = (await call("/duty/get", { duty_id: printable.duty_id }, human)).duty;
  check("a duty says how many files its filer is still attaching, for a runner to wait for", printableRow.expect_files === 2, printableRow);
  await call("/machine/unlink", { project_id: errands }, mkey);
  await call("/projects/delete", { project_id: errands, confirm: errands }, human);

  // A board that runs an account through its MCP servers: no repository either, and the servers are the point.
  const shop = `smoke-shop-${Date.now().toString(36)}`;
  const serverless = await call("/projects/create", { name: "Shop", project_id: shop, profile: { workspace: "service", description: "Run the shop." } }, human, { expectStatus: true });
  check("a board run through its MCP servers is refused without one", serverless.status === 400 && /MCP servers needs at least one/.test(serverless.json.error?.message || ""), serverless.json);
  const shopServer = { name: "shop", url: "https://shop.example/mcp", secrets: ["authorization"] };
  const madeShop = await call("/projects/create", { name: "Shop", project_id: shop, profile: { workspace: "service", description: "x".repeat(5000), mcp_servers: [shopServer] } }, human);
  check("and made with one, it has room for a long brief and starts with no rules to write", madeShop.rules_duty_id === null, madeShop);
  const oldDefaultsShopRunner = await call("/machine/link", { project_id: shop }, mkey, { expectStatus: true, version: "2.21.0" });
  check(
    "a machine too old for its machine defaults is told to update to 2.28.0 first",
    oldDefaultsShopRunner.status === 400 && /needs dutyboard 2\.28\.0 or later to use machine defaults/.test(oldDefaultsShopRunner.json.error?.message || ""),
    oldDefaultsShopRunner.json,
  );
  await call("/projects/profile", { project_id: shop, runner: { use_machine_defaults: false } }, human);
  const oldShopRunner = await call("/machine/link", { project_id: shop }, mkey, { expectStatus: true, version: "2.21.0" });
  check(
    "a machine too old to work it is told to update itself",
    oldShopRunner.status === 400 && /cannot work a board run through its MCP servers.*update it to 2\.22\.0 or later/.test(oldShopRunner.json.error?.message || ""),
    oldShopRunner.json,
  );
  const shopLink = await call("/machine/link", { project_id: shop }, mkey, { version: "smoke" });
  check("a machine works it without a repository, and with no setup duty", shopLink.created === true && shopLink.setup_duty_id === null, shopLink);
  const shopRepo = await call("/machine/request", { machine_id: paired.machine_id, project_id: shop, kind: "create_repo", repo: { name: shop } }, human, { expectStatus: true });
  check("and is not given a repository to make", shopRepo.status === 409, shopRepo.json);
  const stripped = await call("/projects/profile", { project_id: shop, profile: { mcp_servers: [] } }, human, { expectStatus: true });
  check("its last MCP server cannot be taken away", stripped.status === 400, stripped.json);
  await call("/machine/unlink", { project_id: shop }, mkey);
  await call("/projects/delete", { project_id: shop, confirm: shop }, human);
  await call("/machine/state", { project_id: mBoard, runs: [{ duty_id: pauseMenu.duty_id, state: "parked", detail: "waiting on Esc" }] }, mkey);
  const ownerView = (await call("/machines/list", {}, human)).machines.find((m) => m.machine_id === paired.machine_id) || {};
  check(
    "the owner sees the machine online, the board it works, and what it is doing there",
    ownerView.online === true && ownerView.links.length === 1 && ownerView.links[0].runs[0].state === "parked",
    ownerView,
  );
  await call(
    "/machine/readiness",
    {
      items: [
        { key: "claude-code", label: "Claude Code", state: "ok", needed: true, boards: [mBoard], detail: "installed and signed in" },
        { key: "gh", label: "GitHub CLI", state: "todo", needed: false, detail: "installed, not signed in", fix: "gh auth login", actions: ["sign_in", "rm -rf"] },
      ],
    },
    mkey,
  );
  const readyView = (await call("/machines/list", {}, human)).machines.find((m) => m.machine_id === paired.machine_id) || {};
  const gh = ((readyView.readiness || {}).items || []).find((it) => it.key === "gh") || {};
  check(
    "the owner sees what the machine still needs, with only the actions the console knows",
    readyView.readiness && readyView.readiness.items.length === 2 && gh.state === "todo" && gh.actions.join() === "sign_in",
    readyView.readiness,
  );
  const badReady = await call("/machine/readiness", { items: [{ key: "x", state: "great" }] }, mkey, { expectStatus: true });
  check("a readiness state it does not know is refused", badReady.status === 400, badReady.json);
  // Install and sign in, from the console: only what the machine offered, and a pasted code reaches
  // only the machine, once.
  const notOffered = await call("/machine/request", { machine_id: paired.machine_id, kind: "install_tool", tool: "gh" }, human, { expectStatus: true });
  check("the console cannot ask a machine to install what it did not offer to", notOffered.status === 409, notOffered.json);
  var signIn = await call("/machine/request", { machine_id: paired.machine_id, kind: "sign_in", tool: "gh" }, human);
  check("but can ask it to sign in where it offered to", signIn.request.status === "pending" && signIn.request.tool === "gh", signIn.request);
  const signInTwice = await call("/machine/request", { machine_id: paired.machine_id, kind: "sign_in", tool: "gh" }, human, { expectStatus: true });
  check("and not twice at once", signInTwice.status === 409, signInTwice.json);
  const early = await call("/machine/request/input", { request_id: signIn.request.request_id, value: "abc" }, human, { expectStatus: true });
  check("nothing is pasted to a sign-in that is not waiting for it", early.status === 409, early.json);
  const badPrompt = await call("/machine/request/report", { request_id: signIn.request.request_id, status: "running", prompt: { url: "javascript:alert(1)" } }, mkey, { expectStatus: true });
  check("a machine's sign-in link must be https", badPrompt.status === 400, badPrompt.json);
  await call("/machine/request/report", { request_id: signIn.request.request_id, status: "running", prompt: { url: "https://example.com/device", code: "ABCD-1234", needs_input: true } }, mkey);
  const following = await call("/machine/request/get", { request_id: signIn.request.request_id }, human);
  check("the owner follows the sign-in: the link and the code", following.request.prompt.url === "https://example.com/device" && following.request.prompt.code === "ABCD-1234", following.request);
  check("and sees no pasted value in it", !("input" in following.request), following.request);
  await call("/machine/request/input", { request_id: signIn.request.request_id, value: " pasted-code#state " }, human);
  const meWaiting = (await call("/machine/me", {}, mkey)).requests.find((r) => r.request_id === signIn.request.request_id) || {};
  check("the machine reads what was pasted", meWaiting.input === "pasted-code#state", meWaiting);
  await call("/machine/request/report", { request_id: signIn.request.request_id, status: "running", input_taken: true }, mkey);
  const meTaken = (await call("/machine/me", {}, mkey)).requests.find((r) => r.request_id === signIn.request.request_id) || {};
  check("and once it has it, it is gone", meTaken.input === "", meTaken);
  await call("/machine/request/report", { request_id: signIn.request.request_id, status: "done", result: "signed in" }, mkey);
  const finished = await call("/machine/request/get", { request_id: signIn.request.request_id }, human);
  check("a finished sign-in waits for nothing", finished.request.status === "done" && finished.request.prompt.needs_input === false, finished.request);
  // Board secrets travel sealed, and only to a daemon that said in its report that it keeps them.
  const smokeSealKey = "B" + "A".repeat(86);
  const askBoardSecrets = (over = {}, token = human) =>
    call("/machine/request", { machine_id: paired.machine_id, kind: "board_secrets", sealed: "v1.smoke-envelope", seal_key: smokeSealKey, ...over }, token, { expectStatus: true });
  const claudeReady = { key: "claude-code", label: "Claude Code", state: "ok", needed: true, boards: [mBoard] };
  await call("/machine/readiness", { items: [claudeReady], seal_key: smokeSealKey }, mkey);
  const tooOldForSecrets = await askBoardSecrets();
  check(
    "board secrets are not sent to a machine that has not said it can keep them",
    tooOldForSecrets.status === 409 && /cannot keep board secrets yet/.test(JSON.stringify(tooOldForSecrets.json)),
    tooOldForSecrets.json,
  );
  const keeps = { key: "board_secrets", label: "Board secrets", state: "todo", needed: true, boards: [mBoard], fix: "dutyboard --secrets", board_secrets: [{ board: mBoard, name: "NPM_TOKEN", as: "env", set: false }] };
  const badKeeps = await call("/machine/readiness", { items: [{ ...keeps, board_secrets: [{ board: mBoard, name: "LD_PRELOAD", as: "env", set: false }] }] }, mkey, { expectStatus: true });
  check("a machine cannot report a board secret by a name no board may declare", badKeeps.status === 400, badKeeps.json);
  await call("/machine/readiness", { items: [claudeReady, keeps], seal_key: smokeSealKey }, mkey);
  const keepsView = ((((await call("/machines/list", {}, human)).machines.find((m) => m.machine_id === paired.machine_id) || {}).readiness || {}).items || []).find((it) => it.key === "board_secrets") || {};
  const keptAs = (entries) => (entries || []).map((s) => `${s.board}:${s.name}:${s.as}:${s.set}`).join("|");
  check("the owner sees which board secrets the machine has, by name", keptAs(keepsView.board_secrets) === `${mBoard}:NPM_TOKEN:env:false`, keepsView);
  if (LOCAL) {
    // Seed a profile saved before HTTPS_PROXY became reserved. Only the emulator's admin path may do this.
    const { key, ...row } = await dsGet("projects", mBoard, human);
    const legacy = { name: "HTTPS_PROXY", as: "env", note: "Older declaration" };
    const secrets = [...row.profile.secrets, legacy];
    const seeded = await fetch(`${BASE}/v1/datastore/${encodeURIComponent(DS)}/ns/_default/col/projects/documents`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer dev" },
      body: JSON.stringify({ documents: [{ key, data: { ...row, profile: { ...row.profile, secrets } } }] }),
    });
    if (!seeded.ok) throw new Error(`Could not seed the old profile: ${seeded.status}`);
    const saved = await call("/projects/profile", { project_id: mBoard, profile: { secrets }, updated_at: row.profile.updated_at }, human);
    check("the owner can save an existing proxy declaration", saved.profile.secrets.some((s) => s.name === legacy.name));
    const reported = { ...keeps, board_secrets: [...keeps.board_secrets, { board: mBoard, name: legacy.name, as: legacy.as, set: true }] };
    await call("/machine/readiness", { items: [claudeReady, reported], seal_key: smokeSealKey }, mkey);
    const { machines } = await call("/machines/list", {}, human);
    const items = machines.find((m) => m.machine_id === paired.machine_id)?.readiness?.items || [];
    const entries = items.find((it) => it.key === "board_secrets")?.board_secrets || [];
    check("machine readiness still reports an existing proxy declaration", entries.some((s) => s.name === legacy.name && s.set === true));
    await call("/projects/profile", { project_id: mBoard, profile: { secrets: row.profile.secrets }, updated_at: saved.profile.updated_at }, human);
    check("the removed proxy name cannot be added again", (await secretsRefused(secrets)) === 400);
    await call("/machine/readiness", { items: [claudeReady, keeps], seal_key: smokeSealKey }, mkey);
  }
  const notTheirs = await askBoardSecrets({}, bystanderToken);
  check("nobody but the machine's owner sends it board secrets", notTheirs.status === 404, notTheirs.json);
  const staleKey = await askBoardSecrets({ seal_key: "B" + "C".repeat(86) });
  check("nor to a key the machine no longer has", staleKey.status === 409, staleKey.json);
  const oversized = await askBoardSecrets({ sealed: "v1." + "a".repeat(96000) });
  check("an envelope of more than 96000 characters is refused", oversized.status === 400, oversized.json);
  const bigEnvelope = "v1." + "a".repeat(90000);
  const boardSecretsAsked = await askBoardSecrets({ sealed: bigEnvelope });
  check(
    "one under it is held for the machine, and not shown back",
    boardSecretsAsked.status === 200 && boardSecretsAsked.json.request.tool === "board_secrets" && !("input" in boardSecretsAsked.json.request),
    boardSecretsAsked.json,
  );
  const askedTwice = await askBoardSecrets();
  check("one at a time per machine", askedTwice.status === 409, askedTwice.json);
  const meSecrets = ((await call("/machine/me", {}, mkey)).requests || []).find((r) => r.request_id === boardSecretsAsked.json.request?.request_id) || {};
  check("the machine reads the whole envelope", meSecrets.input === bigEnvelope, { kind: meSecrets.kind, chars: (meSecrets.input || "").length });
  await call("/machine/request/report", { request_id: boardSecretsAsked.json.request?.request_id, status: "done", result: "stored NPM_TOKEN" }, mkey);
  const askMcpSecrets = (sealed) => call("/machine/request", { machine_id: paired.machine_id, kind: "mcp_secrets", sealed, seal_key: smokeSealKey }, human, { expectStatus: true });
  const mcpOversized = await askMcpSecrets(bigEnvelope);
  check("an MCP secrets envelope keeps its own limit", mcpOversized.status === 400 && /at most 24000/.test(JSON.stringify(mcpOversized.json)), mcpOversized.json);
  const mcpStill = await askMcpSecrets("v1.smoke-mcp");
  check("and is sent as it always was", mcpStill.status === 200 && mcpStill.json.request.kind === "mcp_secrets" && mcpStill.json.request.tool === "mcp_secrets", mcpStill.json);
  await call("/machine/request/report", { request_id: mcpStill.json.request?.request_id, status: "done", result: "stored 1 secret" }, mkey);
  await call("/machine/state", { project_id: mBoard, runs: [], notice: "MCP server \"docs\" needs DOCS_TOKEN" }, mkey);
  const noticed = ((await call("/machines/list", {}, human)).machines.find((m) => m.machine_id === paired.machine_id) || {}).links || [];
  check("a notice is kept apart from a problem, so it does not read as one", noticed[0] && noticed[0].problem === "" && /DOCS_TOKEN/.test(noticed[0].notice), noticed[0]);
  await call("/machine/state", { project_id: mBoard, runs: [{ duty_id: pauseMenu.duty_id, state: "parked", detail: "waiting on Esc" }] }, mkey);
  const onBoard = await call("/board/runners", { project_id: mBoard }, human);
  check(
    "the board shows who is working it, online, and on what",
    onBoard.runners.length === 1 && onBoard.runners[0].online === true && onBoard.runners[0].runs[0].duty_id === pauseMenu.duty_id,
    onBoard.runners,
  );
  const openedWithRunners = await call("/board/open", { project_id: mBoard }, human);
  check("and opening the board brings the same, for its header", (openedWithRunners.runners || []).length === 1, openedWithRunners.runners);
  const pageRunners = await call("/projects/runners", { project_ids: [mBoard, projectId] }, human);
  check(
    "and the boards page asks for every board at once, in the same shape",
    (pageRunners.runners[mBoard] || []).length === 1 && pageRunners.runners[mBoard][0].online === true && Array.isArray(pageRunners.runners[projectId]),
    pageRunners.runners,
  );
  await call("/machines/update", { machine_id: paired.machine_id, paused: true }, human);
  check("pausing it from the console tells the daemon at once", !!(await socket.next((f) => f.data && f.data.t === "pause")));
  socket.close();
  check("and once the machine goes away, the duty is open to others again", await eventually(offeredToRaw));

  // A member's machine, which needs the owner's say-so.
  await call("/board/members/add", { project_id: mBoard, email: bystanderEmail }, human);
  const theirMachine = await pair(bystanderToken, "Bystander laptop");
  const noSaySo = await call("/machine/link", { project_id: mBoard }, theirMachine.machine_key, { expectStatus: true });
  check("a member's machine cannot join a board until the owner allows it", noSaySo.status === 403, noSaySo.json);
  await call("/board/members/agents", { project_id: mBoard, uid: other0.user.uid, can_run_agents: true }, human);
  const theirLink = await call("/machine/link", { project_id: mBoard, setup: false }, theirMachine.machine_key);
  check("once allowed, it links", theirLink.created === true, theirLink);
  await call("/board/members/agents", { project_id: mBoard, uid: other0.user.uid, can_run_agents: false }, human);
  const cutOff = await call("/duty/poll", {}, theirMachine.machine_key, { expectStatus: true, board: mBoard });
  check("taking the permission away cuts that machine off on its very next call", cutOff.status === 403, cutOff.json);
  await call("/machines/revoke", { machine_id: theirMachine.machine_id }, bystanderToken);
  await call("/projects/delete", { project_id: theirBoard, confirm: theirBoard }, bystanderToken);


  // --- what a machine is actually running ----------------------------------
  //
  // Recorded at pairing only, this is a number that quietly lies: a machine is updated far more
  // often than it is paired, and the version shown is then the one it had months ago. That is a bad
  // half-hour when a board misbehaves on one machine and not another.
  const pairedAs = (await call("/machines/list", {}, human)).machines.find((m) => m.machine_id === paired.machine_id);
  check("a machine's version starts as the one it paired with", pairedAs.cli_version === "smoke", pairedAs.cli_version);
  await call("/machine/poll", {}, mkey, { version: "9.9.9" });
  const updated = (await call("/machines/list", {}, human)).machines.find((m) => m.machine_id === paired.machine_id);
  check("and follows it when it is upgraded, on its very next call", updated.cli_version === "9.9.9", updated.cli_version);
  const onItsBoard = (await call("/board/runners", { project_id: mBoard }, human)).runners[0];
  check("the board says what each machine working it is running", onItsBoard.cli_version === "9.9.9", onItsBoard);

  // --- work that comes round again -----------------------------------------
  //
  // A schedule is the one thing here that writes duties with nobody watching, so what is
  // checked is the whole path: a due schedule files exactly one duty, a second tick over the
  // same occurrence files nothing, and what the last run learned reaches the next one. The
  // tick is driven by a machine's poll, which is how a deployment whose function cron was
  // never set still files its duties.
  await call("/machines/update", { machine_id: paired.machine_id, paused: false }, human);
  const weekly = await call(
    "/schedules/create",
    { project_id: mBoard, title: "Weekly post", brief: "Write this week's post.", cron: "0 9 * * 1", tz: "America/Chicago", offset_min: -300 },
    human,
  );
  check("a recurring duty can be set up", weekly.schedule.schedule_id.startsWith("sch_"), weekly);
  check(
    "and it says when it next comes round, in its own timezone",
    new Date(weekly.schedule.next_due_at).toISOString().endsWith("T14:00:00.000Z") && weekly.schedule.upcoming.length === 3,
    weekly.schedule,
  );
  const tooOften = await call("/schedules/create", { project_id: mBoard, title: "no", brief: "no", cron: "*/5 * * * *" }, human, { expectStatus: true });
  check("a repeat faster than a board can work is refused", tooOften.status === 400 && /15/.test(JSON.stringify(tooOften.json)), tooOften.json);
  const notCron = await call("/schedules/create", { project_id: mBoard, title: "no", brief: "no", cron: "every monday" }, human, { expectStatus: true });
  check("and so is something that is not a repeat at all", notCron.status === 400 && /five fields/.test(JSON.stringify(notCron.json)), notCron.json);
  const idleAgent = await call("/schedules/create", { project_id: mBoard, title: "no", brief: "no", cron: "0 9 * * 1" }, rawAgent, { expectStatus: true });
  check("an agent holding no duty cannot make work recur", idleAgent.status === 403, idleAgent.json);

  // Due a second ago. A person moving the next run is also how the console files one now.
  const due = () => call("/schedules/update", { schedule_id: weekly.schedule.schedule_id, next_due_at: Date.now() - 1000 }, human);
  await due();
  const beforeTick = (await call("/duty/poll", { limit: 10 }, rawAgent)).runnable_duties.length;
  await call("/machine/poll", {}, mkey);
  const afterTick = await call("/duty/poll", { limit: 10 }, rawAgent);
  const filed = afterTick.runnable_duties.find((d) => d.title === "Weekly post");
  check("a due schedule files its duty on the next tick", !!filed && afterTick.runnable_duties.length === beforeTick + 1, afterTick.runnable_duties);
  const filedDuty = await call("/duty/get", { duty_id: filed.id }, human);
  check(
    "the duty says it recurs, so an agent knows it is not a one-off",
    /recurring duty \(run 1\)/.test(filedDuty.duty.brief) && /America\/Chicago/.test(filedDuty.duty.brief),
    filedDuty.duty.brief,
  );

  // Two ticks over the same occurrence at the same time — the case the unique fire key exists
  // for. A machine polling while the function's own cron fires is not rare, it is the normal
  // arrangement, and a duty filed twice a week for a year is a board nobody trusts.
  // Old runs can be set to remove themselves once done; the duties it files from now on carry that.
  const expiring = await call("/schedules/update", { schedule_id: weekly.schedule.schedule_id, expire_after_days: 2 }, human);
  check("a recurring duty can be set to remove each run some days after it is done", expiring.schedule.expire_after_days === 2, expiring.schedule);
  await call("/duty/delete", { duty_id: filed.id, confirm: filed.id }, human);
  await due();
  await Promise.all([call("/machine/poll", {}, mkey), call("/machine/poll", {}, mkey)]);
  const raced = await call("/duty/poll", { limit: 10 }, rawAgent);
  const racedDuties = raced.runnable_duties.filter((d) => d.title === "Weekly post");
  check("two ticks racing over one occurrence file it once", racedDuties.length === 1, raced.runnable_duties);
  const refiled = racedDuties[0];
  const refiledRow = refiled ? (await call("/duty/get", { duty_id: refiled.id }, human)).duty : {};
  check("and each duty it files carries that", refiledRow.expire_after_days === 2 && refiledRow.expires_at === null, refiledRow);

  // The same occurrence, ticked again — and the occurrence after it while the first is open.
  await call("/machine/poll", {}, mkey);
  await due();
  await call("/machine/poll", {}, mkey);
  const afterSkip = await call("/duty/poll", { limit: 10 }, rawAgent);
  check(
    "a run that comes round while the last one is open files nothing",
    afterSkip.runnable_duties.filter((d) => d.title === "Weekly post").length === 1,
    afterSkip.runnable_duties,
  );
  const skipNote = await call("/duty/thread", { duty_id: refiled.id }, human);
  check(
    "and says so on the duty that was still open",
    skipNote.entries.some((t) => /scheduled run of "Weekly post" came round/.test(t.message)),
    skipNote.entries.map((t) => t.message),
  );

  // What this run learned is what the next one starts from.
  await call("/duty/claim", { duty_id: refiled.id }, rawAgent);
  await call("/duty/complete", { duty_id: refiled.id, outcome_summary: "Posted 'Rhythm for beginners'; next week is dynamics." }, rawAgent);
  await due();
  await call("/machine/poll", {}, mkey);
  const secondRun = (await call("/duty/poll", { limit: 10 }, rawAgent)).runnable_duties.find((d) => d.title === "Weekly post");
  const secondDuty = await call("/duty/get", { duty_id: secondRun.id }, human);
  check(
    "the next run is told how the last one went",
    /Rhythm for beginners/.test(secondDuty.duty.brief) && /run 3/.test(secondDuty.duty.brief),
    secondDuty.duty.brief,
  );
  // Skipping for ever, quietly, is the failure mode a recurring duty has: the counter climbs and
  // nobody is reading the duty it is stuck behind. After a few in a row the board asks.
  const stuck = await call("/schedules/create", { project_id: mBoard, title: "Stuck weekly", brief: "Never finished.", cron: "0 7 * * 1" }, human);
  const dueStuck = () => call("/schedules/update", { schedule_id: stuck.schedule.schedule_id, next_due_at: Date.now() - 1000 }, human);
  await dueStuck();
  await call("/machine/poll", {}, mkey);
  const stuckDuty = (await call("/duty/poll", { limit: 10 }, rawAgent)).runnable_duties.find((d) => d.title === "Stuck weekly");
  for (let i = 0; i < 3; i++) {
    await dueStuck();
    await call("/machine/poll", {}, mkey);
  }
  const asked = await call("/duty/get", { duty_id: stuckDuty.id }, human);
  check(
    "a schedule skipping run after run asks on the board instead of going quiet",
    asked.duty.status === "needs_decision" && /skipped 3 runs in a row/.test(asked.duty.last_question || ""),
    { status: asked.duty.status, question: asked.duty.last_question },
  );
  const skipSeen = (await call("/schedules/list", { project_id: mBoard }, human)).schedules.find((x) => x.schedule_id === stuck.schedule.schedule_id);
  check("and the board counts the run of skips", skipSeen.skips_in_a_row === 3, skipSeen.skips_in_a_row);
  await call("/duty/delete", { duty_id: stuckDuty.id, confirm: stuckDuty.id }, human);
  await call("/schedules/delete", { schedule_id: stuck.schedule.schedule_id }, human);

  const filedSoFar = await call("/schedules/history", { project_id: mBoard, schedule_id: weekly.schedule.schedule_id }, human);
  check(
    // Two of the three runs, because the first was deleted above to set the race up — which is the
    // honest answer: this lists the duties that exist, not a tally the schedule keeps.
    "a schedule can show what it has actually filed, newest first",
    filedSoFar.duties.length === 2 && filedSoFar.duties.every((d) => d.title === "Weekly post") && filedSoFar.duties[0].created_at >= filedSoFar.duties[1].created_at,
    filedSoFar.duties,
  );
  check("with how each one went", /Rhythm for beginners/.test(filedSoFar.duties.find((d) => d.status === "done")?.outcome_summary || ""), filedSoFar.duties.map((d) => d.status));
  // Bounded, and a page at a time — a schedule that has run daily for a year has hundreds behind it.
  const firstPage = await call("/schedules/history", { project_id: mBoard, schedule_id: weekly.schedule.schedule_id, limit: 1 }, human);
  check("history comes a page at a time, with a cursor for the rest", firstPage.duties.length === 1 && !!firstPage.next_cursor, firstPage);
  const secondPage = await call("/schedules/history", { project_id: mBoard, schedule_id: weekly.schedule.schedule_id, limit: 1, cursor: firstPage.next_cursor }, human);
  check(
    "and the next page carries on where it left off",
    secondPage.duties.length === 1 && secondPage.duties[0].duty_id !== firstPage.duties[0].duty_id,
    secondPage.duties,
  );
  // "Give me all of it" is not a request this answers: the limit is clamped rather than honoured,
  // the same way every other listing here treats one.
  const overAsked = await call("/schedules/history", { project_id: mBoard, schedule_id: weekly.schedule.schedule_id, limit: 5000 }, human);
  check("asking for everything at once gets a page, not everything", overAsked.duties.length <= 50, overAsked.duties.length);
  const listed = (await call("/schedules/list", { project_id: mBoard }, human)).schedules.find((x) => x.schedule_id === weekly.schedule.schedule_id);
  check("the board keeps the count of what it filed and what it skipped", listed.runs === 3 && listed.skipped === 1, listed);

  // The clocks change: whoever has a timezone database says so, and the schedule re-aims.
  const asking = await call("/schedules/sync", { project_id: mBoard }, mkey, { board: mBoard });
  check(
    "a machine can ask what zones a board keeps time in, and what it believes they are worth",
    asking.updated === 0 && asking.zones.some((z) => z.tz === "America/Chicago" && z.offset_min === -300),
    asking.zones,
  );
  const zonesTold = await call("/schedules/sync", { project_id: mBoard, offsets: { "America/Chicago": -360 } }, mkey, { board: mBoard });
  const reaimed = (await call("/schedules/list", { project_id: mBoard }, human)).schedules.find((x) => x.schedule_id === weekly.schedule.schedule_id);
  check(
    "a clock change moves the run, not the hour it was asked for",
    zonesTold.updated === 1 && new Date(reaimed.next_due_at).toISOString().endsWith("T15:00:00.000Z"),
    reaimed,
  );

  // The cap, driven for real: unattended writers need a wall, not a comment.
  for (let i = 0; i < 9; i++) {
    await call("/schedules/create", { project_id: mBoard, title: `filler ${i}`, brief: "filler", cron: "0 4 * * 1" }, human);
  }
  const overSchedules = await call("/schedules/create", { project_id: mBoard, title: "one too many", brief: "no", cron: "0 5 * * 1" }, human, { expectStatus: true });
  check("a board stops taking recurring duties at its limit", overSchedules.status === 400 && /10/.test(JSON.stringify(overSchedules.json)), overSchedules.json);
  const stopped = await call("/schedules/delete", { schedule_id: weekly.schedule.schedule_id }, human);
  check("and one can be stopped for good", stopped.ok === true, stopped);

  // Finished work that removes itself, on the function's own clock.
  const once = await call("/duty/enqueue", { project_id: mBoard, title: "Print the menu", brief: "Once.", priority: "backlog", expire_after_days: 3 }, human);
  await call("/duty/update", { duty_id: once.duty_id, status: "done" }, human);
  const onceDone = (await call("/duty/get", { duty_id: once.duty_id }, human)).duty;
  check(
    "a duty set to go once it is done is given its time, counted from then",
    onceDone.expire_after_days === 3 && Math.abs(onceDone.expires_at - (Date.now() + 3 * 86400000)) < 120000,
    onceDone,
  );
  await call("/duty/reopen", { duty_id: once.duty_id, note: "Not yet." }, human);
  const onceBack = (await call("/duty/get", { duty_id: once.duty_id }, human)).duty;
  check("brought back, it loses its time and keeps its setting", onceBack.expires_at === null && onceBack.expire_after_days === 3, onceBack);
  await call("/duty/update", { duty_id: once.duty_id, status: "done" }, human);
  // Its time is up: as if three days had passed, then wait for the clock, which ticks each minute.
  // Only on an emulator, whose admin key can write the row as it would be by then.
  if (LOCAL) {
    const { key: _onceKey, ...onceData } = await dsGet("duties", once.duty_id, human);
    await fetch(`${BASE}/v1/datastore/${encodeURIComponent(DS)}/ns/_default/col/duties/documents`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer dev" },
      body: JSON.stringify({ documents: [{ key: once.duty_id, data: { ...onceData, expires_at: Date.now() - 1000 } }] }),
    });
    const expired = await eventually(async () => (await call("/duty/get", { duty_id: once.duty_id }, human, { expectStatus: true })).status === 404, 150_000);
    check("and when its time is up, the function's clock removes it", expired);
  }

  // A simulated protocol 1 machine exercises the server contract. The production daemon
  // advertises no such capability in this slice.
  if (LOCAL) {
    const project_id = `smoke-delivery-${Date.now().toString(36)}`;
    const machineCall = (path, args, expectStatus) => call(path, args, mkey, { board: project_id, expectStatus });
    const { rules_duty_id } = await call("/projects/create", {
      name: "Grouped delivery", project_id, profile: { repo_url: "https://github.com/example/delivery.git" }, runner: { parallel: 2 },
    }, human);
    await call("/duty/update", { duty_id: rules_duty_id, status: "done" }, human);
    await call("/machine/link", { project_id, setup: false }, mkey);
    const { duty_id: root } = await call("/duty/enqueue", { project_id, title: "Deliver the whole", brief: "Combine two children." }, human);
    const route = "/duty/delivery/";
    const protocol = { delivery_protocol: 1 };
    const deliveryReady = { key: "parent_child_delivery_v1", label: "Delivery test", state: "ok" };
    const meterMachine = await pair(human, "Delivery usage test");
    await call("/machine/link", { project_id, setup: false }, meterMachine.machine_key);
    await call("/machine/readiness", { items: [deliveryReady] }, meterMachine.machine_key);
    await machineCall("/duty/claim", { duty_id: root, agent_id: lane1 });
    const seed = { name: "_main", head: "1".repeat(40) };
    const prepare = { duty_id: root, agent_id: lane1, ...protocol, generation: 0, operation_id: "prepare", unpublished: true, repos: [seed] };
    check("delivery prepare requires advertised readiness", (await machineCall(route + "prepare", prepare, true)).status === 409);
    await call("/machine/readiness", { items: [claudeReady, keeps, deliveryReady] }, mkey);
    const prepared = await machineCall(route + "prepare", prepare);
    check("delivery prepare pins generation and protocol", prepared.generation === 0 && prepared.delivery_protocol === 1 && prepared.phase === "open", prepared);
    const children = [];
    for (const suffix of ["first", "second"]) {
      const child = await machineCall("/duty/enqueue", {
        title: `Deliver the ${suffix} piece`, brief: "Test this piece.", agent_id: lane1, ...protocol, delivery_parent_id: root,
      });
      children.push(child.duty_id);
      check("delivery enqueue records the parent", child.delivery_parent_id === root, child);
    }
    const first = await call("/duty/children", { duty_id: root, limit: 1 }, human);
    const second = await call("/duty/children", { duty_id: root, limit: 1, cursor: first.cursor }, human);
    check("indexed delivery child pages report exact counts", first.counts.total === 2 && !!first.cursor &&
      new Set([first.children[0]?.id, second.children[0]?.id]).size === 2, { first, second });
    check("delivery child cannot claim before its parent waits", (await machineCall("/duty/claim", { duty_id: children[0], agent_id: lane2, ...protocol }, true)).status === 409);
    const waited = await machineCall("/duty/wait-children", { duty_id: root, agent_id: lane1, ...protocol, message: "Ready for child work." });
    check("parent waits without a deploy deadline", waited.status === "blocked" && !waited.ready &&
      !(await call("/duty/get", { duty_id: root }, human)).duty.wake_at, waited);
    for (const [index, child] of children.entries()) {
      check("a downgraded runner cannot claim with stale readiness", (await machineCall("/duty/claim", { duty_id: child, agent_id: lane2 }, true)).status === 409);
      await machineCall("/duty/claim", { duty_id: child, agent_id: lane2, ...protocol });
      if (index === children.length - 1) {
        const idle = await machineCall("/duty/poll", { agent_id: lane1, ...protocol });
        check("an idle delivery-capable poll preserves the parent wait",
          !idle.runnable_duties.length && (await call("/duty/get", { duty_id: root }, human)).duty.waiting_on === "children");
      }
      const begin = { duty_id: child, agent_id: lane2, ...protocol, generation: index, operation_id: `contribution-${index}` };
      if (index === 0) {
        await call("/board/roster/set", { project_id, preset: "software" }, human);
        const staleRole = await machineCall(route + "begin", begin, true);
        check("delivery begin checks a team enabled during the active claim", staleRole.status === 409 &&
          /reviewer/.test(staleRole.json.error?.message), staleRole);
        await call("/board/roster/set", { project_id, off: true }, human);

        const message = "Please address this requirement before reserving the delivery.";
        await call("/duty/checkpoint", { duty_id: child, kind: "note", message }, human);
        const { token } = await call("/tokens/mint", { project_id, name: "Delivery reviewer notes test" }, human);
        const notes = { duty_id: child, agent_id: lane2, ...protocol };
        const fakeReview = await call("/duty/notes", notes, token, { expectStatus: true });
        const thread = await call("/duty/thread", { duty_id: child }, token);
        check("generic credentials can read the thread without acknowledging the bound holder's notes",
          fakeReview.status === 403 && thread.entries.some((entry) => entry.message === message), fakeReview);
        const unread = await machineCall(route + "begin", begin, true);
        check("delivery begin shows the bound holder the unread note", unread.status === 409 &&
          unread.json.error?.message.includes(message), unread);
        const wrongMachine = await call("/duty/usage", { duty_id: child, ms: 60_000, ...protocol },
          meterMachine.machine_key, { board: project_id, expectStatus: true });
        check("another linked machine cannot consume a grouped child's work allowance", wrongMachine.status === 403, wrongMachine);
      }
      await machineCall(route + "begin", begin);
      const ackBody = { ...begin, no_changes: true, repos: [] };
      const ack = await machineCall(route + "ack", ackBody);
      check("delivery acknowledgments replay without advancing the generation again", ack.generation === index + 1 &&
        isDeepStrictEqual(await machineCall(route + "ack", ackBody), ack), ack);
      check("delivery children cannot wait for deployment", (await machineCall("/duty/deploy-wait", { ...begin, wait_id: "c".repeat(32), outcome_summary: "No child deploy." }, true)).status === 409);
      const childReport = await machineCall("/duty/deploy-report", { ...begin, wait_id: "c".repeat(32), report_id: "d".repeat(32), report: "No child deploy." }, true);
      check("nor be reported: a child has no wait for a report to be for", childReport.status === 409 && childReport.json.error?.details?.reason === "other_wait" && childReport.json.error.details.deploy_wait === null, childReport);
      await machineCall("/duty/complete", { duty_id: child, agent_id: lane2, ...protocol, outcome_summary: "No change needed." });
      if (index === 0) {
        const usage = await machineCall("/duty/usage", { duty_id: child, ms: 60_000, ...protocol });
        check("the bound machine can report usage after finishing a grouped child", usage.sessions === 1 && usage.ms === 60_000, usage);
      }
    }
    if (health.search) {
      const hit = async () => (await call("/duty/search", { project_id, query: "\"Deliver the first piece\"" }, human)).hits?.find((h) => h.duty_id === children[0]);
      check("finished search marks a done delivery child, so its hit never reads as deployed work",
        await eventually(async () => (await hit())?.delivery === "child", 10_000));
    }
    await machineCall("/duty/claim", { duty_id: root, agent_id: lane1, ...protocol });
    const seal = { ...prepare, generation: 2, operation_id: "seal" };
    await call("/board/roster/set", { project_id, preset: "software" }, human);
    const staleRole = await machineCall(route + "seal", seal, true);
    check("delivery seal checks a team enabled during the active claim", staleRole.status === 409 &&
      /reviewer/.test(staleRole.json.error?.message), staleRole);
    const handoff = (duty_id, agent_id, to_role) =>
      machineCall("/duty/handoff", { duty_id, agent_id, ...protocol, to_role, note: "Continue with the combined work." });
    await handoff(root, lane1, "qa");
    await machineCall("/duty/claim", { duty_id: root, agent_id: lane1, ...protocol });
    await machineCall(route + "seal", seal);
    const edit = await call("/duty/update", { duty_id: children[0], brief: "New requirements." }, human, { expectStatus: true });
    check("a sealed parent freezes child edits", edit.status === 409 && /frozen/.test(edit.json.error?.message), edit);
    const result = await machineCall(route + "result", { ...seal, repos: [{ ...seed, mode: "no_changes" }] });
    check("only the parent records delivery", result.phase === "delivered" && result.generation === 2, result);
    await machineCall("/duty/complete", { duty_id: root, agent_id: lane1, ...protocol, outcome_summary: "Verified all pieces." });
    const { duty_id: secondRoot } = await call("/duty/enqueue", {
      project_id, title: "Review the corrected group", brief: "Review its child's corrective work.",
    }, human);
    await machineCall("/duty/claim", { duty_id: secondRoot, agent_id: lane1, ...protocol });
    await machineCall(route + "prepare", { ...prepare, duty_id: secondRoot });
    const { duty_id: revised } = await machineCall("/duty/enqueue", {
      title: "Review this child", brief: "Return it once for correction.", agent_id: lane1, ...protocol,
      role: "qa", delivery_parent_id: secondRoot,
    });
    await machineCall("/duty/wait-children", { duty_id: secondRoot, agent_id: lane1, ...protocol, message: "Review the child." });
    const claimRevised = () => machineCall("/duty/claim", { duty_id: revised, agent_id: lane2, ...protocol });
    await claimRevised();
    const original = { duty_id: revised, agent_id: lane2, ...protocol, generation: 0, operation_id: "original" };
    await machineCall(route + "begin", original);
    const included = { name: seed.name, head: "2".repeat(40), base: seed.head };
    await machineCall(route + "ack", { ...original, no_changes: false, repos: [included] });
    await handoff(revised, lane2, "engineer");
    await claimRevised();
    await handoff(revised, lane2, "qa");
    await claimRevised();
    const completeRevised = { duty_id: revised, agent_id: lane2, ...protocol, outcome_summary: "Verified the correction." };
    const staleReceipt = await machineCall("/duty/complete", completeRevised, true);
    const childDetail = (await call("/duty/get", { duty_id: revised }, human)).duty;
    check("QA send-back keeps the old receipt as history and requires a new receipt",
      staleReceipt.status === 409 && childDetail.delivery_contribution.state === "pending" &&
      childDetail.delivery_contribution.previous?.operation_id === "original", staleReceipt);
    const correction = { ...original, generation: 1, operation_id: "correction" };
    await machineCall(route + "begin", correction);
    await machineCall(route + "ack", { ...correction, no_changes: true, repos: [] });
    await machineCall("/duty/complete", completeRevised);
    const receipt = (await call("/duty/get", { duty_id: revised }, human)).duty.delivery_contribution;
    check("the fresh review preserves the prior receipt", receipt.operation_id === "correction" &&
      receipt.previous?.operation_id === "original", receipt);
    await call("/duty/cancel", { duty_id: secondRoot, reason: "The correction passed." }, human);
    await call("/projects/delete", { project_id, confirm: project_id }, human);
    await call("/machines/revoke", { machine_id: meterMachine.machine_id }, human);
    await call("/machine/readiness", { items: [claudeReady, keeps] }, mkey);
  }

  // --- a duty that waits for its deploy before it is done ---------------------------------------
  //
  // The machine holds a session's complete while what it landed deploys (/duty/deploy-wait), then wakes it
  // with the deploy's report or finishes it when nothing deployed (/duty/deploy-report). Both are REST routes
  // for the machine alone, both name the wait, and both can be asked again (docs/design/post-deploy-wait.md).
  // On a board of its own, with a team, so the finish's work for a split duty shows.
  {
    const deployPid = `smoke-deploys-${Date.now().toString(36)}`;
    const { rules_duty_id } = await call("/projects/create", { name: "Deploys", project_id: deployPid, profile: { type: "webapp", repo_url: "https://github.com/example/deploys.git" }, runner: { parallel: 1 }, roster: "auto" }, human);
    await call("/duty/update", { duty_id: rules_duty_id, status: "done" }, human);
    await call("/machine/link", { project_id: deployPid, setup: false }, mkey);
    await call(
      "/projects/profile",
      { project_id: deployPid, profile: { secrets: [{ name: "SITE_TOKEN", as: "env" }], deploy: { method: "ci", workflow: "deploy.yml", check_after: true, check_note: "The health page shows the new version.", secrets: ["SITE_TOKEN"] } } },
      human,
    );
    const deploySettings = (await call("/board/profile", {}, mkey, { board: deployPid })).profile.deploy;
    check(
      "a board's owner asks for each deploy to be checked, and its machines read it",
      deploySettings.check_after === true && deploySettings.check_note === "The health page shows the new version." && deploySettings.secrets[0] === "SITE_TOKEN",
      deploySettings,
    );
    await call("/projects/profile", { project_id: deployPid, profile: { secrets: [] } }, human);
    const secretGone = (await call("/board/profile", { project_id: deployPid }, human)).profile.deploy;
    check("removing a secret takes it out of what the deploy names", secretGone.secrets.length === 0 && secretGone.check_after === true, secretGone);
    const deployAgent = (await call("/tokens/mint", { project_id: deployPid, name: "deploy agent", default_agent_id: "tok" }, human)).token;
    const onDeploys = { board: deployPid };

    const landed = await call("/duty/enqueue", { project_id: deployPid, title: "Change the landing page", brief: "New hero." }, human);
    await call("/duty/claim", { duty_id: landed.duty_id, agent_id: lane1 }, mkey, onDeploys);
    // Names as a machine makes them: 32 hex characters, the same for the same landing or report.
    let deployNames = 0;
    const deployName = () => (Date.now().toString(16) + String(++deployNames)).padStart(32, "0");
    const threadOf = async (id) => (await call("/duty/thread", { duty_id: id, limit: 100 }, human)).entries;
    for (const old of ["/duty/deploying", "/duty/deployed"]) {
      const gone = await call(old, { duty_id: landed.duty_id, agent_id: lane1, wait_id: deployName(), report_id: deployName(), outcome_summary: "New hero.", report: "deployed" }, mkey, { ...onDeploys, expectStatus: true });
      check(`${old} is gone: a machine asking an older function for the new routes can tell by the 404`, gone.status === 404, gone);
    }
    const landedWait = deployName();
    const holdLanded = { duty_id: landed.duty_id, agent_id: lane1, wait_id: landedWait, outcome_summary: "New hero.", waiting_for: "deploy.yml for 3f2a9c1b7d4e" };
    const notTheMachine = await call("/duty/deploy-wait", holdLanded, deployAgent, { expectStatus: true });
    check("only a machine holds a duty for its deploy", notTheMachine.status === 403, notTheMachine);
    const unnamed = await Promise.all([undefined, "a".repeat(15), "a".repeat(65), "A".repeat(32)].map((wait_id) =>
      call("/duty/deploy-wait", { ...holdLanded, wait_id }, mkey, { ...onDeploys, expectStatus: true })));
    check("and only under a name of 16 to 64 of a-z and 0-9", unnamed.every((r) => r.status === 400), unnamed);
    // Five at once, as retries that overtake each other: all are answered held, and it is held once.
    const holds = await Promise.all(Array.from({ length: 5 }, () => call("/duty/deploy-wait", holdLanded, mkey, { ...onDeploys, expectStatus: true })));
    const holding = holds[0].json;
    const deployPoll = await call("/duty/poll", { agent_id: lane1 }, mkey, onDeploys);
    const heldRow = (await call("/duty/get", { duty_id: landed.duty_id }, human)).duty;
    check(
      "a machine holds a duty whose work is deploying: blocked, waiting, kept for it, not done",
      !deployPoll.runnable_duties.length && holding.status === "blocked" && heldRow.status === "blocked" && heldRow.waiting_on === "deploy" && heldRow.pending_outcome === "New hero." &&
        heldRow.wake_at === holding.wake_at && heldRow.affinity?.machine_id === paired.machine_id && !heldRow.outcome_summary,
      heldRow,
    );
    const waitView = { id: landedWait, machine_id: paired.machine_id, waiting: true, by: null, report_id: null, status: null };
    const heldEntries = (await threadOf(landed.duty_id)).filter((e) => e.metadata?.waiting_on === "deploy");
    check(
      "five holds of one wait at once are five answers and one hold, with one entry on the thread",
      holds.every((r) => r.status === 200 && r.json.wake_at === holding.wake_at && isDeepStrictEqual(r.json.deploy_wait, waitView)) &&
        holds.filter((r) => r.json.repeated === false).length === 1 && heldEntries.length === 1 &&
        isDeepStrictEqual(heldRow.deploy_wait, waitView) && !("waiting_rev" in heldRow),
      { holds, heldEntries, heldRow },
    );
    const entriesHeld = (await threadOf(landed.duty_id)).length;
    const heldAgain = await call("/duty/deploy-wait", { ...holdLanded, outcome_summary: "o".repeat(4001) }, mkey, { ...onDeploys, expectStatus: true });
    const afterAgain = (await call("/duty/get", { duty_id: landed.duty_id }, human)).duty;
    check(
      "the same wait named again is answered held before its summary is looked at, and nothing is written",
      heldAgain.status === 200 && heldAgain.json.repeated === true && afterAgain.updated_at === heldRow.updated_at && afterAgain.pending_outcome === "New hero." &&
        (await threadOf(landed.duty_id)).length === entriesHeld,
      { heldAgain, afterAgain },
    );
    const otherName = await call("/duty/deploy-wait", { ...holdLanded, wait_id: deployName() }, mkey, { ...onDeploys, expectStatus: true });
    check("another name while it waits is refused, with the wait it has", otherName.status === 409 && isDeepStrictEqual(otherName.json.error?.details?.deploy_wait, waitView), otherName);
    // A session, or any agent, cannot finish past the deploy: over REST and as an MCP tool.
    const skips = [
      await call("/duty/complete", { duty_id: landed.duty_id, agent_id: lane1, outcome_summary: "Skip the check." }, mkey, { ...onDeploys, expectStatus: true }),
      await call("/duty/fail", { duty_id: landed.duty_id, agent_id: lane1, reason: "Skip the check." }, mkey, { ...onDeploys, expectStatus: true }),
      await call("/duty/complete", { duty_id: landed.duty_id, outcome_summary: "Skip the check." }, deployAgent, { expectStatus: true }),
    ];
    const skipTools = [
      (await rpc("tools/call", { name: "duty_complete", arguments: { duty_id: landed.duty_id, outcome_summary: "Skip the check." } }, 1, deployAgent)).result,
      (await rpc("tools/call", { name: "duty_fail", arguments: { duty_id: landed.duty_id, reason: "Skip the check." } }, 1, deployAgent)).result,
      await machineTool(mkey, deployPid, "duty_complete", { duty_id: landed.duty_id, agent_id: lane1, outcome_summary: "Skip the check." }),
      await machineTool(mkey, deployPid, "duty_fail", { duty_id: landed.duty_id, agent_id: lane1, reason: "Skip the check." }),
    ];
    const stillHeld = (await call("/duty/get", { duty_id: landed.duty_id }, mkey, onDeploys)).duty;
    check(
      "an agent cannot complete or fail a duty that waits for its deploy, over REST or MCP, and it still waits",
      skips.every((r) => r.status === 409 && r.json.error?.details?.reason === "waiting_for_deploy" && isDeepStrictEqual(r.json.error.details.deploy_wait, waitView)) &&
        skipTools.every((r) => r?.isError === true && /^CONFLICT: .*waiting for its deploy/.test(r.content?.[0]?.text || "") &&
          r.structuredContent?.error?.code === "CONFLICT" && r.structuredContent.error.details?.reason === "waiting_for_deploy" &&
          isDeepStrictEqual(r.structuredContent.error.details.deploy_wait, waitView)) &&
        stillHeld.status === "blocked" && stillHeld.waiting_on === "deploy" && isDeepStrictEqual(stillHeld.deploy_wait, waitView) && stillHeld.updated_at === heldRow.updated_at,
      { skips, skipTools, stillHeld },
    );
    // The board runs one duty at a time, so this claim needs both the lane and the agent the hold let go.
    const meanwhile = await call("/duty/enqueue", { project_id: deployPid, title: "Meanwhile", brief: "Something else." }, human);
    const meanwhileClaim = await call("/duty/claim", { duty_id: meanwhile.duty_id, agent_id: lane1 }, mkey, { ...onDeploys, expectStatus: true });
    check("and its agent and lane are free for other work meanwhile", meanwhileClaim.status === 200, meanwhileClaim);
    await call("/duty/complete", { duty_id: meanwhile.duty_id, agent_id: lane1, outcome_summary: "Done meanwhile." }, mkey, onDeploys);
    const report = "deploy.yml deployed 3f2a9c1b7d4e: https://github.com/example/deploys/actions/runs/1";
    const reportRace = (duty_id, wait_id, report_id, report, complete = false) => Promise.all(
      Array.from({ length: 5 }, () => call("/duty/deploy-report", { duty_id, agent_id: lane1, wait_id, report_id, report, complete }, mkey, { ...onDeploys, expectStatus: true })),
    );
    // One is applied; the others are told the same: how the wait ended, and by which report.
    const onlyOne = (responses, state, wait_id, report_id) =>
      responses.filter((r) => r.json.applied === true).length === 1 && responses.filter((r) => r.json.applied === false).length === 4 &&
      responses.every((r) => r.status === 200 && r.json.status === state &&
        isDeepStrictEqual(r.json.deploy_wait, { id: wait_id, machine_id: paired.machine_id, waiting: false, by: "report", report_id, status: state }));
    const unnamedReports = await Promise.all([{ wait_id: undefined }, { report_id: undefined }, { report_id: "short" }, { wait_id: "A".repeat(32) }].map((bad) =>
      call("/duty/deploy-report", { duty_id: landed.duty_id, agent_id: lane1, wait_id: landedWait, report_id: deployName(), report, ...bad }, mkey, { ...onDeploys, expectStatus: true })));
    const otherWait = await call("/duty/deploy-report", { duty_id: landed.duty_id, agent_id: lane1, wait_id: deployName(), report_id: deployName(), report }, mkey, { ...onDeploys, expectStatus: true });
    const notItsMachine = await call("/duty/deploy-report", { duty_id: landed.duty_id, agent_id: "tok", wait_id: landedWait, report_id: deployName(), report }, deployAgent, { expectStatus: true });
    check(
      "a report names its wait and itself; one for another wait, or from anything but the machine, is refused and wakes nothing",
      unnamedReports.every((r) => r.status === 400) && otherWait.status === 409 && otherWait.json.error?.details?.reason === "other_wait" &&
        isDeepStrictEqual(otherWait.json.error.details.deploy_wait, waitView) && notItsMachine.status === 403 &&
        (await call("/duty/get", { duty_id: landed.duty_id }, human)).duty.updated_at === heldRow.updated_at,
      { unnamedReports, otherWait, notItsMachine },
    );
    const landedReport = deployName();
    const wakes = await reportRace(landed.duty_id, landedWait, landedReport, report);
    const wokenEntries = (await threadOf(landed.duty_id)).filter((e) => e.metadata?.deploy_report);
    check("exactly one of five concurrent reports wakes the duty, and all five are told so", onlyOne(wakes, "queued", landedWait, landedReport) && wokenEntries.length === 1, { wakes, wokenEntries });
    const endedView = { id: landedWait, machine_id: paired.machine_id, waiting: false, by: "report", report_id: landedReport, status: "queued" };
    const wokenPoll = (await call("/duty/poll", { agent_id: lane1 }, mkey, onDeploys)).runnable_duties.find((d) => d.id === landed.duty_id);
    const heldAfterWake = await call("/duty/deploy-wait", holdLanded, mkey, { ...onDeploys, expectStatus: true });
    // Another agent makes the woken duty wait for its own: the report still waits for whoever claims it.
    const ahead = await call("/duty/enqueue", { project_id: deployPid, title: "Goes first", brief: "Holds the woken duty back." }, human);
    await call("/duty/claim", { duty_id: ahead.duty_id }, deployAgent);
    const heldBack = await call("/duty/blocker", { duty_id: landed.duty_id, blocked_by: ahead.duty_id }, deployAgent, { expectStatus: true });
    const waitingRow = (await call("/duty/get", { duty_id: landed.duty_id }, human)).duty;
    await call("/duty/update", { duty_id: ahead.duty_id, status: "done" }, human);
    const releasedRow = (await call("/duty/get", { duty_id: landed.duty_id }, human)).duty;
    check("a woken duty made to wait for another keeps its deploy report through the link and its release",
      heldBack.status === 200 && waitingRow.status === "blocked" && waitingRow.blocked_by === ahead.duty_id && waitingRow.deploy_report === report &&
      releasedRow.status === "queued" && releasedRow.deploy_report === report && releasedRow.pending_outcome === "New hero.", { heldBack, waitingRow, releasedRow });
    const resumed = await call("/duty/claim", { duty_id: landed.duty_id, agent_id: lane1 }, mkey, onDeploys);
    check(
      "and the session it wakes is handed the report, and what it said it did",
      resumed.duty.deploy_report === report && resumed.duty.pending_outcome === "New hero.",
      resumed.duty,
    );
    check(
      "the poll, the claim and the duty itself say how its wait ended",
      isDeepStrictEqual(wokenPoll?.deploy_wait, endedView) && isDeepStrictEqual(resumed.duty.deploy_wait, endedView) &&
        isDeepStrictEqual((await call("/duty/get", { duty_id: landed.duty_id }, mkey, onDeploys)).duty.deploy_wait, endedView),
      { wokenPoll, resumed },
    );
    // The first report's answer lost, or a different report sent after it: answered, not applied, with the first's id.
    const secondReport = await call("/duty/deploy-report", { duty_id: landed.duty_id, agent_id: lane1, wait_id: landedWait, report_id: deployName(), report: "A later look.", complete: true }, mkey, { ...onDeploys, expectStatus: true });
    const heldWhenActive = await call("/duty/deploy-wait", holdLanded, mkey, { ...onDeploys, expectStatus: true });
    const activeRow = (await call("/duty/get", { duty_id: landed.duty_id }, human)).duty;
    check(
      "a later report for a wait that ended changes nothing and is told which report ended it",
      secondReport.status === 200 && secondReport.json.applied === false && secondReport.json.status === "active" && isDeepStrictEqual(secondReport.json.deploy_wait, endedView) &&
        activeRow.status === "active" && activeRow.deploy_report === report,
      { secondReport, activeRow },
    );
    check(
      "and a wait that ended is never held again, queued or back with its session",
      [heldAfterWake, heldWhenActive].every((r) => r.status === 409 && r.json.error?.details?.reason === "wait_ended" && isDeepStrictEqual(r.json.error.details.deploy_wait, endedView)) &&
        heldAfterWake.json.error.details.status === "queued" && heldWhenActive.json.error.details.status === "active" &&
        heldWhenActive.json.error.details.assigned_agent_id === lane1 && activeRow.status === "active",
      { heldAfterWake, heldWhenActive },
    );
    // The session lands a fix: a new wait under a new name. A report for the first is for another wait.
    const fixWait = deployName();
    const heldFix = await call("/duty/deploy-wait", { ...holdLanded, wait_id: fixWait, outcome_summary: "New hero, fixed." }, mkey, onDeploys);
    const staleReport = await call("/duty/deploy-report", { duty_id: landed.duty_id, agent_id: lane1, wait_id: landedWait, report_id: landedReport, report }, mkey, { ...onDeploys, expectStatus: true });
    check(
      "held again under a new name, a report for the earlier wait is refused as another wait's",
      heldFix.repeated === false && heldFix.deploy_wait.id === fixWait && staleReport.status === 409 && staleReport.json.error?.details?.reason === "other_wait" &&
        staleReport.json.error.details.deploy_wait?.id === fixWait && staleReport.json.error.details.deploy_wait.waiting === true,
      { heldFix, staleReport },
    );
    // A person moves it while it waits: the machine's report learns that, and writes nothing.
    await call("/duty/update", { duty_id: landed.duty_id, status: "queued" }, human);
    const movedReport = await call("/duty/deploy-report", { duty_id: landed.duty_id, agent_id: lane1, wait_id: fixWait, report_id: deployName(), report }, mkey, { ...onDeploys, expectStatus: true });
    const movedRow = (await call("/duty/get", { duty_id: landed.duty_id }, human)).duty;
    check(
      "a report after a person moved the duty is answered as moved, with where it is now",
      movedReport.status === 200 && movedReport.json.applied === false && movedReport.json.status === "queued" &&
        isDeepStrictEqual(movedReport.json.deploy_wait, { id: fixWait, machine_id: paired.machine_id, waiting: false, by: "moved", report_id: null, status: "queued" }) &&
        !movedRow.deploy_report && movedRow.deploy_wait.by === "moved",
      { movedReport, movedRow },
    );
    await call("/duty/claim", { duty_id: landed.duty_id, agent_id: lane1 }, mkey, onDeploys);
    const checkedLive = await call("/duty/complete", { duty_id: landed.duty_id, agent_id: lane1, outcome_summary: "New hero; checked it on the deployed page." }, mkey, onDeploys);
    const finishedRow = (await call("/duty/get", { duty_id: landed.duty_id }, human)).duty;
    check("then completes it, and nothing of the wait is left", checkedLive.status === "done" && !finishedRow.deploy_report && !finishedRow.pending_outcome && !finishedRow.waiting_on, finishedRow);
    // A person may still call a waiting duty off.
    const calledOff = await call("/duty/enqueue", { project_id: deployPid, title: "Called off", brief: "Not needed after all." }, human);
    await call("/duty/claim", { duty_id: calledOff.duty_id, agent_id: lane1 }, mkey, onDeploys);
    await call("/duty/deploy-wait", { duty_id: calledOff.duty_id, agent_id: lane1, wait_id: deployName(), outcome_summary: "Landed." }, mkey, onDeploys);
    const cancelled = await call("/duty/cancel", { duty_id: calledOff.duty_id, reason: "Not needed." }, human);
    check("a person can still cancel a duty that waits for its deploy", cancelled.status === "failed" && (await call("/duty/get", { duty_id: calledOff.duty_id }, human)).duty.deploy_wait.by === "moved", cancelled);

    // The landing fence: the machine raises it before it lands after a complete it is unsure of, and a
    // complete sent before that is refused when it arrives — over REST and as the session's tool.
    const fenced = await call("/duty/enqueue", { project_id: deployPid, title: "Fenced", brief: "Land in two." }, human);
    await call("/duty/claim", { duty_id: fenced.duty_id, agent_id: lane1 }, mkey, onDeploys);
    const fenceBy = (key, n) => call("/duty/fence", { duty_id: fenced.duty_id, agent_id: lane1, landing_fence: n }, key, { ...onDeploys, expectStatus: true });
    const fenceByToken = await fenceBy(deployAgent, 1);
    const raisedFence = await fenceBy(mkey, 2);
    const fenceAgain = await fenceBy(mkey, 1);
    const staleRest = await call("/duty/complete", { duty_id: fenced.duty_id, agent_id: lane1, outcome_summary: "Before the second landing.", landing_fence: 1 }, mkey, { ...onDeploys, expectStatus: true });
    const staleTool = await machineTool(mkey, deployPid, "duty_complete", { duty_id: fenced.duty_id, agent_id: lane1, outcome_summary: "Before the second landing.", landing_fence: 1 });
    const fencedRow = (await call("/duty/get", { duty_id: fenced.duty_id }, mkey, onDeploys)).duty;
    check(
      "a machine fences its duty, only upward, and a complete sent before the fence is refused when it arrives",
      fenceByToken.status === 403 && raisedFence.status === 200 && raisedFence.json.raised === true && fenceAgain.json.landing_fence === 2 && fenceAgain.json.raised === false &&
        staleRest.status === 409 && staleRest.json.error?.details?.reason === "fenced" && staleTool.isError === true &&
        staleTool.structuredContent?.error?.details?.reason === "fenced" && fencedRow.status === "active" && fencedRow.landing_fence === 2,
      { fenceByToken, raisedFence, fenceAgain, staleRest, staleTool, fencedRow },
    );
    const fencedDone = await call("/duty/complete", { duty_id: fenced.duty_id, agent_id: lane1, outcome_summary: "Both landed.", landing_fence: 2 }, mkey, onDeploys);
    const fenceAfter = await fenceBy(mkey, 3);
    check("a complete at the fence finishes it, and then the fence is refused: nothing more lands", fencedDone.status === "done" && fenceAfter.status === 409 && fenceAfter.json.error?.details?.reason === "finished", { fencedDone, fenceAfter });

    // Only those refusals answer more than text over MCP: finishing the same duty again, an ordinary
    // conflict with details of its own, is answered as it always was.
    const doneAgainRest = await call("/duty/complete", { duty_id: landed.duty_id, agent_id: lane1, outcome_summary: "Again." }, mkey, { ...onDeploys, expectStatus: true });
    const doneAgain = [
      await machineTool(mkey, deployPid, "duty_complete", { duty_id: landed.duty_id, agent_id: lane1, outcome_summary: "Again." }),
      await machineTool(mkey, deployPid, "duty_fail", { duty_id: landed.duty_id, agent_id: lane1, reason: "Again." }),
    ];
    check(
      "any other refusal of a finish over MCP is the text alone, as before",
      doneAgainRest.status === 409 && doneAgainRest.json.error?.details?.status === "done" &&
        doneAgain.every((r) => isDeepStrictEqual(Object.keys(r).sort(), ["content", "isError"]) && r.isError === true && /^CONFLICT: .*already done/.test(r.content[0].text)),
      { doneAgainRest, doneAgain },
    );

    // At the limits: names of 16 and 64 characters, a summary and a report of 4,000. One character more is
    // refused while the report could still be applied, and is beside the point once the wait has ended.
    for (const length of [16, 64]) {
      const edge = await call("/duty/enqueue", { project_id: deployPid, title: `Names of ${length}`, brief: "At the limit." }, human);
      await call("/duty/claim", { duty_id: edge.duty_id, agent_id: lane1 }, mkey, onDeploys);
      const [wait_id, report_id] = ["a".repeat(length), "b".repeat(length)];
      const asked = { duty_id: edge.duty_id, agent_id: lane1, wait_id };
      const longSummary = await call("/duty/deploy-wait", { ...asked, outcome_summary: "o".repeat(4001) }, mkey, { ...onDeploys, expectStatus: true });
      const notHeld = (await call("/duty/get", { duty_id: edge.duty_id }, human)).duty;
      const heldEdge = await call("/duty/deploy-wait", { ...asked, outcome_summary: "o".repeat(4000) }, mkey, { ...onDeploys, expectStatus: true });
      const longReport = await call("/duty/deploy-report", { ...asked, report_id, report: "r".repeat(4001) }, mkey, { ...onDeploys, expectStatus: true });
      const waitingEdge = (await call("/duty/get", { duty_id: edge.duty_id }, human)).duty;
      const reportedEdge = await call("/duty/deploy-report", { ...asked, report_id, report: "r".repeat(4000) }, mkey, { ...onDeploys, expectStatus: true });
      const wokenEdge = (await call("/duty/get", { duty_id: edge.duty_id }, human)).duty;
      const entriesEdge = (await threadOf(edge.duty_id)).length;
      const replayEdge = await call("/duty/deploy-report", { ...asked, report_id, report: "r".repeat(4001), complete: "yes" }, mkey, { ...onDeploys, expectStatus: true });
      const afterReplay = (await call("/duty/get", { duty_id: edge.duty_id }, human)).duty;
      const endedEdge = { id: wait_id, machine_id: paired.machine_id, waiting: false, by: "report", report_id, status: "queued" };
      check(
        `a wait and a report named in ${length} characters are taken with 4,000 characters of summary and report, and 4,001 are refused`,
        longSummary.status === 400 && notHeld.status === "active" && !notHeld.deploy_wait &&
          heldEdge.status === 200 && heldEdge.json.deploy_wait.id === wait_id && waitingEdge.pending_outcome === "o".repeat(4000) &&
          longReport.status === 400 && waitingEdge.status === "blocked" && waitingEdge.deploy_wait.waiting === true &&
          reportedEdge.status === 200 && reportedEdge.json.applied === true && isDeepStrictEqual(reportedEdge.json.deploy_wait, endedEdge) &&
          wokenEdge.deploy_report === "r".repeat(4000) && isDeepStrictEqual(wokenEdge.deploy_wait, endedEdge),
        { longSummary, heldEdge, longReport, reportedEdge, wokenEdge },
      );
      check(
        "and once the wait has ended, a repeat is told how, whatever its report says, and nothing is written",
        replayEdge.status === 200 && replayEdge.json.applied === false && replayEdge.json.status === "queued" && isDeepStrictEqual(replayEdge.json.deploy_wait, endedEdge) &&
          afterReplay.updated_at === wokenEdge.updated_at && afterReplay.deploy_report === "r".repeat(4000) && (await threadOf(edge.duty_id)).length === entriesEdge,
        { replayEdge, afterReplay },
      );
      await call("/duty/claim", { duty_id: edge.duty_id, agent_id: lane1 }, mkey, onDeploys);
      await call("/duty/complete", { duty_id: edge.duty_id, agent_id: lane1, outcome_summary: "Checked." }, mkey, onDeploys);
    }

    // Nothing deployed: finished with no session, as /duty/complete finishes — here the last piece of a split
    // duty, so the pieces are checked together.
    const roleTurn = async (id, to) => {
      await call("/duty/claim", { duty_id: id, agent_id: lane1 }, mkey, onDeploys);
      await call("/duty/handoff", { duty_id: id, agent_id: lane1, to_role: to, note: `Over to ${to}.` }, mkey, onDeploys);
    };
    const billing = await call("/duty/enqueue", { project_id: deployPid, title: "Billing", brief: "Invoices." }, human);
    await roleTurn(billing.duty_id, "architect");
    await call("/duty/claim", { duty_id: billing.duty_id, agent_id: lane1 }, mkey, onDeploys);
    const invoices = await call("/duty/enqueue", { title: "Invoices table", brief: "Schema.", role: "engineer", spawned_by: billing.duty_id, agent_id: lane1 }, mkey, onDeploys);
    await call("/duty/complete", { duty_id: billing.duty_id, agent_id: lane1, outcome_summary: "Split into one piece." }, mkey, onDeploys);
    await roleTurn(invoices.duty_id, "qa");
    await call("/duty/claim", { duty_id: invoices.duty_id, agent_id: lane1 }, mkey, onDeploys);
    const invoicesWait = deployName();
    const invoicesReport = deployName();
    await call("/duty/deploy-wait", { duty_id: invoices.duty_id, agent_id: lane1, wait_id: invoicesWait, outcome_summary: "Verified and landed." }, mkey, onDeploys);
    const noDeploy = await reportRace(invoices.duty_id, invoicesWait, invoicesReport, "Nothing deployed for 9e8d7c6b: no workflow started.", true);
    const invoicesRow = (await call("/duty/get", { duty_id: invoices.duty_id }, human)).duty;
    const billingRow = (await call("/duty/get", { duty_id: billing.duty_id }, human)).duty;
    check(
      "a deploy with nothing to deploy finishes the duty with no session, with what it did and the report",
      onlyOne(noDeploy, "done", invoicesWait, invoicesReport) && invoicesRow.status === "done" && /Verified and landed\.[\s\S]*Nothing deployed for 9e8d7c6b/.test(invoicesRow.outcome_summary || "") &&
        (await threadOf(invoices.duty_id)).filter((e) => e.metadata?.terminal === "done").length === 1,
      { noDeploy, invoicesRow },
    );
    const finishedAgain = await call("/duty/deploy-report", { duty_id: invoices.duty_id, agent_id: lane1, wait_id: invoicesWait, report_id: deployName(), report: "Something else." }, mkey, { ...onDeploys, expectStatus: true });
    const heldFinished = await call("/duty/deploy-wait", { duty_id: invoices.duty_id, agent_id: lane1, wait_id: invoicesWait, outcome_summary: "Verified and landed." }, mkey, { ...onDeploys, expectStatus: true });
    check(
      "a finished duty still says which report finished it, and its wait is not held again",
      finishedAgain.status === 200 && finishedAgain.json.applied === false && finishedAgain.json.status === "done" && finishedAgain.json.deploy_wait.report_id === invoicesReport &&
        heldFinished.status === 409 && heldFinished.json.error?.details?.reason === "wait_ended" && heldFinished.json.error.details.status === "done" &&
        isDeepStrictEqual((await call("/duty/get", { duty_id: invoices.duty_id }, human)).duty.deploy_wait, finishedAgain.json.deploy_wait),
      { finishedAgain, heldFinished },
    );
    check("and, as any finish, files the check of a split duty's pieces together", !!billingRow.acceptance_duty_id, billingRow);

    // A scheduled duty finished that way tells its next run how it went, as a complete does.
    const nightly = await call("/schedules/create", { project_id: deployPid, title: "Nightly release", brief: "Release.", cron: "0 2 * * *" }, human);
    const dueNightly = () => call("/schedules/update", { schedule_id: nightly.schedule.schedule_id, next_due_at: Date.now() - 1000 }, human);
    await dueNightly();
    await call("/machine/poll", {}, mkey);
    const nightlyRun = (await call("/duty/list", { project_id: deployPid, status: "queued" }, human)).duties.find((d) => d.title === "Nightly release");
    await call("/duty/claim", { duty_id: nightlyRun.id, agent_id: lane1 }, mkey, onDeploys);
    const nightlyWait = deployName();
    await call("/duty/deploy-wait", { duty_id: nightlyRun.id, agent_id: lane1, wait_id: nightlyWait, outcome_summary: "Released 1.4." }, mkey, onDeploys);
    await call("/duty/deploy-report", { duty_id: nightlyRun.id, agent_id: lane1, wait_id: nightlyWait, report_id: deployName(), report: "Nothing deployed for 1a2b3c.", complete: true }, mkey, onDeploys);
    await dueNightly();
    await call("/machine/poll", {}, mkey);
    const nextNightly = (await call("/duty/list", { project_id: deployPid, status: "queued" }, human)).duties.find((d) => d.title === "Nightly release" && d.id !== nightlyRun.id);
    check("and a schedule's next run is told how that one went", /Released 1\.4\.[\s\S]*Nothing deployed for 1a2b3c/.test(nextNightly?.brief || ""), nextNightly);
    await call("/schedules/delete", { schedule_id: nightly.schedule.schedule_id }, human);
    if (nextNightly) await call("/duty/delete", { duty_id: nextNightly.id, confirm: nextNightly.id }, human);

    // The machine never reports: the function's clock wakes the duty at `wake_at`, for any machine. Only on an
    // emulator, whose admin key can write the row as it would be by then.
    if (LOCAL) {
      const stranded = await call("/duty/enqueue", { project_id: deployPid, title: "Stranded deploy", brief: "Deploying." }, human);
      await call("/duty/claim", { duty_id: stranded.duty_id, agent_id: lane1 }, mkey, onDeploys);
      const strandedWait = deployName();
      await call("/duty/deploy-wait", { duty_id: stranded.duty_id, agent_id: lane1, wait_id: strandedWait, outcome_summary: "Landed.", waiting_for: "deploy.yml for 5d4c3b2a" }, mkey, onDeploys);
      const { key: _strandedKey, ...strandedData } = await dsGet("duties", stranded.duty_id, human);
      await fetch(`${BASE}/v1/datastore/${encodeURIComponent(DS)}/ns/_default/col/duties/documents`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer dev" },
        body: JSON.stringify({ documents: [{ key: stranded.duty_id, data: { ...strandedData, wake_at: Date.now() - 1000 } }] }),
      });
      const strandedWoken = await eventually(async () => (await call("/duty/get", { duty_id: stranded.duty_id }, human)).duty.status === "queued", 150_000);
      const strandedRow = (await call("/duty/get", { duty_id: stranded.duty_id }, human)).duty;
      check(
        "a duty whose machine never reports its deploy is woken by the function's clock, for any machine",
        strandedWoken && /did not report back; it was following deploy\.yml for 5d4c3b2a/.test(strandedRow.deploy_report || "") && strandedRow.affinity === null && !strandedRow.waiting_on,
        strandedRow,
      );
      const lateReport = await call("/duty/deploy-report", { duty_id: stranded.duty_id, agent_id: lane1, wait_id: strandedWait, report_id: deployName(), report: "deployed" }, mkey, { ...onDeploys, expectStatus: true });
      const lateHold = await call("/duty/deploy-wait", { duty_id: stranded.duty_id, agent_id: lane1, wait_id: strandedWait, outcome_summary: "Landed." }, mkey, { ...onDeploys, expectStatus: true });
      const afterLate = (await call("/duty/get", { duty_id: stranded.duty_id }, human)).duty;
      check(
        "and the machine's late report changes nothing: it is told the clock woke the duty, and that wait is not held again",
        lateReport.status === 200 && lateReport.json.applied === false &&
          isDeepStrictEqual(lateReport.json.deploy_wait, { id: strandedWait, machine_id: paired.machine_id, waiting: false, by: "clock", report_id: null, status: "queued" }) &&
          lateHold.status === 409 && lateHold.json.error?.details?.reason === "wait_ended" &&
          afterLate.status === "queued" && afterLate.deploy_report === strandedRow.deploy_report && afterLate.updated_at === strandedRow.updated_at,
        { lateReport, lateHold, afterLate },
      );
    }
    await call("/machine/unlink", { project_id: deployPid }, mkey);
    await call("/projects/delete", { project_id: deployPid, confirm: deployPid }, human);
  }

  // --- notes the board reviews by itself, and notes that go once their work is done ---------------
  //
  // Both are the owner's settings and off until turned on. Nothing here asks for the review: the
  // function's own clock, which ticks each minute, has to start it.
  const notesPid = `smoke-notes-${Date.now()}`;
  await call("/projects/create", { name: "Notes on a clock", project_id: notesPid }, human);
  const notesAgent = (await call("/tokens/mint", { project_id: notesPid, name: "notes agent", default_agent_id: "reader" }, human)).token;
  const notesOff = await call("/board/profile", { project_id: notesPid }, notesAgent);
  check("a new board suggests duties from notes only when someone asks", !(notesOff.profile && notesOff.profile.notes && notesOff.profile.notes.auto_suggest_hours), notesOff.profile);
  const tooLong = await call("/projects/profile", { project_id: notesPid, profile: { notes: { auto_suggest_hours: 1000 } } }, human, { expectStatus: true });
  check("an interval longer than a month is refused, not clamped", tooLong.status === 400, tooLong.json);
  const notesOn = await call("/projects/profile", { project_id: notesPid, profile: { notes: { auto_suggest_hours: 24, delete_when_done: true } } }, human);
  check("the owner turns on the board's Notes settings", notesOn.profile.notes.auto_suggest_hours === 24 && notesOn.profile.notes.delete_when_done === true, notesOn.profile.notes);
  const notesRead = await call("/board/profile", { project_id: notesPid }, notesAgent);
  check("and its agents read them back", notesRead.profile.notes.auto_suggest_hours === 24 && notesRead.profile.notes.delete_when_done === true, notesRead.profile.notes);
  const clockNote = await call("/note/create", { project_id: notesPid, title: "Print a menu card", brief: "One page, large type." }, human);
  let clockReview = null;
  const reviewed = await eventually(async () => {
    clockReview = (await call("/note/list", { project_id: notesPid }, human)).review;
    return !!clockReview;
  }, 150_000);
  check(
    "the function's clock starts a review of the board's new notes by itself",
    reviewed && clockReview.kind === "note_review" && (clockReview.source_note_ids || []).includes(clockNote.duty_id) && /started this review by itself/.test(clockReview.brief),
    clockReview,
  );
  if (reviewed) {
    await call("/duty/claim", { duty_id: clockReview.id }, notesAgent);
    // A session reviewing notes links nothing, by REST or by MCP, though it holds the review.
    const besideReview = await call("/duty/enqueue", { project_id: notesPid, title: "Work beside the review", brief: "Not the review's to order." }, human);
    const reviewLinks = [];
    for (const [duty_id, blocked_by] of [[besideReview.duty_id, clockReview.id], [clockReview.id, besideReview.duty_id]]) {
      reviewLinks.push((await call("/duty/blocker", { duty_id, blocked_by }, notesAgent, { expectStatus: true })).status);
      const viaTool = await (await fetch(`${API}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${notesAgent}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "duty_set_blocker", arguments: { duty_id, blocked_by } } }),
      })).json();
      reviewLinks.push(viaTool.result?.isError === true ? 409 : 200);
    }
    const [besideRow, reviewRow] = [(await call("/duty/get", { duty_id: besideReview.duty_id }, human)).duty, (await call("/duty/get", { duty_id: clockReview.id }, human)).duty];
    check("a note review links no duties, and both are left as they were",
      reviewLinks.join() === "409,409,409,409" && besideRow.status === "queued" && !besideRow.blocked_by && reviewRow.status === "active" && !reviewRow.blocked_by, { reviewLinks, besideRow, reviewRow });
    await call("/duty/update", { duty_id: besideReview.duty_id, status: "done" }, human);
    const fromClock = await call("/duty/suggest", { title: "Report on the menu card", brief: "Summarize the readability of the one-page card.", source_note_ids: [clockNote.duty_id], report: true }, notesAgent);
    check("what it suggests still waits for a person", fromClock.status === "needs_decision", fromClock);
    await call("/duty/complete", { duty_id: clockReview.id, outcome_summary: `Suggested ${fromClock.duty_id}.` }, notesAgent);
    check("finishing the review deletes no note", (await call("/duty/get", { duty_id: clockNote.duty_id }, human, { expectStatus: true })).status === 200);
    await call("/duty/resolve", { duty_id: fromClock.duty_id, approve: true, resolution_text: "Approved." }, human);
    check("an approved suggestion keeps its report flag", (await readReport(fromClock.duty_id)).report === true);
    await call("/duty/claim", { duty_id: fromClock.duty_id }, notesAgent);
    await call("/duty/complete", { duty_id: fromClock.duty_id, outcome_summary: "The one-page card is readable at arm's length." }, notesAgent);
    const noteGone = await call("/duty/get", { duty_id: clockNote.duty_id }, human, { expectStatus: true });
    check("once the work from a note is done, the note is deleted", noteGone.status === 404, noteGone);
    const doneThread = (await call("/duty/thread", { duty_id: fromClock.duty_id }, human)).entries || [];
    check("and the finished duty says which note went", doneThread.some((e) => e.author_id === "DutyBoard" && /Print a menu card/.test(e.message)), doneThread.map((e) => e.message));

    // A suggestion from many notes: its finish judges the first ones, as many as the request can still
    // afford at what each could cost at the most (ten at the most), and the function's clock the rest.
    const items = [];
    for (let i = 0; i < 12; i++) items.push((await call("/note/create", { project_id: notesPid, title: `Menu item ${i}`, brief: "One line." }, human)).duty_id);
    const byHand = await call("/note/process", { project_id: notesPid }, human);
    await call("/duty/claim", { duty_id: byHand.duty_id }, notesAgent);
    const broad = await call("/duty/suggest", { title: "Print every menu item", brief: "All twelve.", source_note_ids: items }, notesAgent);
    await call("/duty/complete", { duty_id: byHand.duty_id, outcome_summary: `Suggested ${broad.duty_id}.` }, notesAgent);
    await call("/duty/resolve", { duty_id: broad.duty_id, approve: true, resolution_text: "Approved." }, human);
    await call("/duty/claim", { duty_id: broad.duty_id }, notesAgent);
    await call("/duty/complete", { duty_id: broad.duty_id, outcome_summary: "Printed." }, notesAgent);
    const remaining = async () => {
      const left = [];
      for (const id of items) if ((await call("/duty/get", { duty_id: id }, human, { expectStatus: true })).status === 200) left.push(id);
      return left;
    };
    const leftByFinish = await remaining();
    const deletedByFinish = items.length - leftByFinish.length;
    check(
      "a finish from twelve notes deletes the first of them at once, as many as it can afford",
      deletedByFinish >= 1 && deletedByFinish <= 10 && leftByFinish.join() === items.slice(deletedByFinish).join(),
      leftByFinish,
    );
    const clockTookRest = await eventually(async () => (await remaining()).length === 0, 150_000);
    check("and the function's clock deletes the rest", clockTookRest);
    const broadThread = (await call("/duty/thread", { duty_id: broad.duty_id }, human)).entries || [];
    const named = broadThread.filter((e) => e.author_id === "DutyBoard").flatMap((e) => (e.metadata && e.metadata.removed_note_ids) || []);
    check("and the finished duty names each note once", named.length === 12 && new Set(named).size === 12, named);
  }
  await call("/projects/delete", { project_id: notesPid, confirm: notesPid }, human);

  // --- a note's record of its suggestions -----------------------------------------------------------
  //
  // Whether a note has a suggestion is kept on its row (`suggestion_ids`), so the Notes page and
  // Suggest duties read it rather than querying each note's links.
  const linksPid = `smoke-links-${Date.now()}`;
  await call("/projects/create", { name: "Note links", project_id: linksPid }, human);
  const linksAgent = (await call("/tokens/mint", { project_id: linksPid, name: "links agent", default_agent_id: "reader" }, human)).token;
  const restNotes = cursor => call("/note/list", { project_id: linksPid, cursor }, human);
  const toolNotes = async cursor => (await rpc("tools/call", { name: "note_list", arguments: { cursor } }, 1, linksAgent)).result.structuredContent;
  const emptyNotes = { notes: [], cursor: null, review: null };
  check("REST lists an empty notes board", isDeepStrictEqual(await restNotes(), emptyNotes));
  check("MCP lists an empty notes board", isDeepStrictEqual(await toolNotes(), emptyNotes));
  const linkNotes = [];
  for (const title of ["Export", "Import", "Later"]) linkNotes.push((await call("/note/create", { project_id: linksPid, title, brief: title }, human)).duty_id);
  const linkFlags = async () => Object.fromEntries((await call("/note/list", { project_id: linksPid }, human)).notes.map((n) => [n.id, n.has_suggestions]));
  const recordOf = async (id) => (await dsGet("duties", id, human)).suggestion_ids;
  check("a new note records that nothing is suggested from it", JSON.stringify(await recordOf(linkNotes[0])) === "[]");
  const linksReview = await call("/note/process", { project_id: linksPid }, human);
  await call("/duty/claim", { duty_id: linksReview.duty_id }, linksAgent);
  const fromOne = await call("/duty/suggest", { title: "CSV export", brief: "Export as CSV.", source_note_ids: [linkNotes[0]] }, linksAgent);
  const fromTwo = await call("/duty/suggest", { title: "Round trip", brief: "Export and import.", source_note_ids: [linkNotes[0], linkNotes[1]] }, linksAgent);
  await call("/duty/complete", { duty_id: linksReview.duty_id, outcome_summary: "Two suggestions." }, linksAgent);
  let flags = await linkFlags();
  check("suggesting from notes marks each source, and only them", flags[linkNotes[0]] && flags[linkNotes[1]] && !flags[linkNotes[2]], flags);
  check("both suggestions from one note are on its row", (await recordOf(linkNotes[0]) || []).length === 2);
  await call("/duty/delete", { duty_id: fromOne.duty_id }, human);
  check("removing one of two suggestions keeps the note linked", (await call("/duty/get", { duty_id: linkNotes[0] }, human)).duty.has_suggestions === true);
  check("and its row keeps only the other", JSON.stringify(await recordOf(linkNotes[0])) === JSON.stringify([fromTwo.duty_id]));
  await call("/note/clear", { note_id: linkNotes[0] }, human);
  flags = await linkFlags();
  check("Clear link unlinks that note alone", !flags[linkNotes[0]] && flags[linkNotes[1]], flags);
  await call("/duty/delete", { duty_id: fromTwo.duty_id }, human);
  flags = await linkFlags();
  check("removing the last suggestion unlinks its other source", !flags[linkNotes[1]], flags);
  check("in the same write that removes it", JSON.stringify(await recordOf(linkNotes[1])) === "[]");
  // Ten suggestions from one note at once, then all ten removed at once: no write undoes another.
  const popular = (await call("/note/create", { project_id: linksPid, title: "Popular", brief: "Many ideas" }, human)).duty_id;
  const raceReview = await call("/note/process", { project_id: linksPid }, human);
  await call("/duty/claim", { duty_id: raceReview.duty_id }, linksAgent);
  const filedAtOnce = await Promise.all(Array.from({ length: 10 }, (_, i) => call("/duty/suggest", { title: `Idea ${i}`, brief: `Idea ${i}.`, source_note_ids: [popular] }, linksAgent, { expectStatus: true })));
  await call("/duty/complete", { duty_id: raceReview.duty_id, outcome_summary: "Ten at once." }, linksAgent);
  const filedIDs = filedAtOnce.filter((r) => r.status === 200).map((r) => r.json.duty_id).sort();
  check("ten suggestions from one note filed at once are all filed", filedIDs.length === 10, filedAtOnce.map((r) => r.status));
  check("and all ten are on its row", JSON.stringify([...((await recordOf(popular)) || [])].sort()) === JSON.stringify(filedIDs), await recordOf(popular));
  const removedAtOnce = await Promise.all(filedIDs.map((duty_id) => call("/duty/delete", { duty_id }, human, { expectStatus: true })));
  check("removed at once, all ten go", removedAtOnce.every((r) => r.status === 200), removedAtOnce.map((r) => r.status));
  check("and none is left on its row", JSON.stringify(await recordOf(popular)) === "[]" && (await call("/duty/get", { duty_id: popular }, human)).duty.has_suggestions === false);
  // A file on a note is a write of the note's row too, and goes through the same guard.
  const noteFile = await call("/duty/attach", { duty_id: linkNotes[1], name: "sketch.txt", content_type: "text/plain", content_base64: btoa("sketch") }, human);
  const withFile = await dsGet("duties", linkNotes[1], human);
  check("a file on a note is counted, and the note keeps its record", withFile.attachment_count === 1 && JSON.stringify(withFile.suggestion_ids) === "[]" && withFile.rev > 0, withFile);
  await call("/duty/attachment/delete", { attachment_id: noteFile.attachment_id }, human);
  check("and removing it counts it out", (await dsGet("duties", linkNotes[1], human)).attachment_count === 0);
  const twoFiles = await Promise.all(["a.txt", "b.txt"].map((name) => call("/duty/attach", { duty_id: linkNotes[1], name, content_type: "text/plain", content_base64: btoa(name) }, human)));
  const removedTwice = await Promise.all([1, 2].map(() => call("/duty/attachment/delete", { attachment_id: twoFiles[0].attachment_id }, human, { expectStatus: true })));
  check("the same file removed twice at once is counted out once", removedTwice.every((r) => r.status === 200 || r.status === 404) && (await dsGet("duties", linkNotes[1], human)).attachment_count === 1, removedTwice.map((r) => r.status));
  // Notes from before the record: written as an older server wrote them, with a suggestion that names two
  // of them, then read once and recorded.
  if (LOCAL) {
    const { key: _key, suggestion_ids: _ids, rev: _rev, rev_locks: _locks, ...older } = await dsGet("duties", linkNotes[2], human);
    const olderNotes = Array.from({ length: 120 }, (_, i) => ({ key: `${linksPid}-older-${String(i).padStart(3, "0")}`, data: { ...older, title: `Older ${i}`, created_at: older.created_at + 1 + i } }));
    const olderSuggestion = `${linksPid}-older-suggestion`;
    const devWrite = (collection, documents) => fetch(`${BASE}/v1/datastore/${encodeURIComponent(DS)}/ns/_default/col/${collection}/documents`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer dev" },
      body: JSON.stringify({ documents }),
    });
    await devWrite("duties", [...olderNotes, { key: olderSuggestion, data: { project_id: linksPid, owner_uid: older.owner_uid, kind: "work", status: "done", title: "Older suggestion", brief: "From two older notes", source_note_id: olderNotes[0].key, source_note_ids: [olderNotes[0].key, olderNotes[1].key], created_at: older.created_at + 500 } }]);
    await devWrite("note_sources", [{ key: `${olderNotes[1].key}:${olderSuggestion}`, data: { project_id: linksPid, owner_uid: older.owner_uid, note_id: olderNotes[1].key, duty_id: olderSuggestion, created_at: older.created_at + 500 } }]);
    // A note cleared once, on two suggestions in its round and one in the round before; and one partway
    // through being worked out, its first link already judged, to go on from the next.
    const cleared = { key: `${linksPid}-cleared`, data: { ...older, title: "Cleared", created_at: older.created_at + 200, suggestion_round: "r2", suggestions_cleared_at: older.created_at + 300 } };
    const partway = { key: `${linksPid}-partway`, data: { ...older, title: "Partway", created_at: older.created_at + 201, suggestion_scan: { after: `${linksPid}-s1`, ids: [`${linksPid}-s1`] } } };
    const roundOf = (round) => ({ [cleared.key]: round, [partway.key]: "initial" });
    const linkedPair = ["s1", "s2", "s3"].map((s, i) => ({ key: `${linksPid}-${s}`, data: { project_id: linksPid, owner_uid: older.owner_uid, kind: "work", status: "done", title: s, brief: s, source_note_id: olderNotes[2].key, source_note_ids: [olderNotes[2].key, cleared.key, partway.key], source_note_rounds: { ...roundOf(i === 2 ? "initial" : "r2"), [olderNotes[2].key]: "initial" }, created_at: older.created_at + 400 + i } }));
    await devWrite("duties", [cleared, partway, ...linkedPair]);
    await devWrite("note_sources", linkedPair.flatMap((d) => [cleared.key, partway.key].map((note) => ({ key: `${note}:${d.key}`, data: { project_id: linksPid, owner_uid: older.owner_uid, note_id: note, duty_id: d.key, created_at: d.data.created_at } }))));
    // A cleared note partway through its first-named suggestions, stopped by an earlier request at the
    // datastore's cursor after the first hundred, which held current ones it is told it judged and found
    // none of: it goes on from the cursor, not from the first, then reads its other sources.
    const named = { key: `${linksPid}-named`, data: { ...older, title: "Named", created_at: older.created_at + 202, suggestion_round: "r3", suggestions_cleared_at: older.created_at + 300 } };
    const firstNamed = Array.from({ length: 150 }, (_, i) => ({ key: `${linksPid}-h${String(i).padStart(3, "0")}`, data: { project_id: linksPid, owner_uid: older.owner_uid, kind: "work", status: "done", title: `h${i}`, brief: "h", source_note_id: named.key, source_note_ids: [named.key], source_note_rounds: { [named.key]: i % 50 === 0 || i % 50 === 49 ? "r3" : "old" }, created_at: older.created_at + 400 } }));
    const namedSecond = { key: `${linksPid}-h-second`, data: { project_id: linksPid, owner_uid: older.owner_uid, kind: "work", status: "done", title: "h second", brief: "h", source_note_id: olderNotes[2].key, source_note_ids: [olderNotes[2].key, named.key], source_note_rounds: { [olderNotes[2].key]: "initial", [named.key]: "r3" }, created_at: older.created_at + 400 } };
    await devWrite("duties", [...firstNamed, namedSecond]);
    await devWrite("note_sources", [{ key: `${named.key}:${namedSecond.key}`, data: { project_id: linksPid, owner_uid: older.owner_uid, note_id: named.key, duty_id: namedSecond.key, created_at: namedSecond.data.created_at } }]);
    const range = [named.key, named.key];
    const stopped = await (await fetch(`${BASE}/v1/datastore/${encodeURIComponent(DS)}/ns/_default/col/duties/query`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer dev" },
      body: JSON.stringify({ where: [{ field: "project_id", op: "=", value: linksPid }, { field: "source_note_id", op: ">=", value: range[0] }, { field: "source_note_id", op: "<=", value: range[1] }], order: [{ field: "source_note_id", dir: "asc" }], limit: 100 }),
    })).json();
    await devWrite("duties", [{ ...named, data: { ...named.data, suggestion_scan: { named: { range, cursor: stopped.cursor }, after: "", ids: [] } } }]);
    // A note whose only link names a suggestion that is gone: a removal cut short after the suggestion's
    // row went, before its links (removeDuty). The link alone does not make it linked.
    const dangling = { key: `${linksPid}-dangling`, data: { ...older, title: "Dangling", created_at: older.created_at + 203 } };
    await devWrite("duties", [dangling]);
    await devWrite("note_sources", [{ key: `${dangling.key}:${linksPid}-gone`, data: { project_id: linksPid, owner_uid: older.owner_uid, note_id: dangling.key, duty_id: `${linksPid}-gone`, created_at: older.created_at + 400 } }]);
    const pages = [];
    let cursor;
    do {
      // Let each transport encounter unrecorded notes first on one page.
      const [read, compare] = pages.length ? [restNotes, toolNotes] : [toolNotes, restNotes];
      const page = await read(cursor);
      check("REST and MCP return the same notes, flags, review and cursor", isDeepStrictEqual(page, await compare(cursor)));
      pages.push(page.notes);
      cursor = page.cursor;
    } while (cursor);
    const listed = Object.fromEntries(pages.flat().map((n) => [n.id, n.has_suggestions]));
    const olderLinked = olderNotes.filter((n) => listed[n.key]).map((n) => n.key);
    check("notes from before the record are read from their links, both kinds", pages.flat().length === 128 && JSON.stringify(olderLinked) === JSON.stringify([olderNotes[0].key, olderNotes[1].key, olderNotes[2].key]), olderLinked);
    const stamped = await Promise.all([olderNotes[0], olderNotes[1], olderNotes[119]].map((n) => recordOf(n.key)));
    check("and recorded by that first look", JSON.stringify(stamped) === JSON.stringify([[olderSuggestion], [olderSuggestion], []]), stamped);
    const sorted = async (key) => [...((await recordOf(key)) || [])].sort();
    const ids = (...n) => n.map((i) => `${linksPid}-s${i}`);
    check("a cleared note keeps only the suggestions in its round", JSON.stringify(await sorted(cleared.key)) === JSON.stringify(ids(1, 2)), await sorted(cleared.key));
    check("and one partway through goes on from where it stopped", JSON.stringify(await sorted(partway.key)) === JSON.stringify(ids(1, 2, 3)) && !(await dsGet("duties", partway.key, human)).suggestion_scan, await sorted(partway.key));
    const namedExpected = [firstNamed[100].key, firstNamed[149].key, namedSecond.key].sort();
    check("and one partway through its first-named suggestions goes on from the datastore's cursor, then its other sources", stopped.documents?.length === 100 && JSON.stringify(await sorted(named.key)) === JSON.stringify(namedExpected) && !(await dsGet("duties", named.key, human)).suggestion_scan, await sorted(named.key));
    check("and one linked only to a suggestion that is gone is not linked, and is recorded so", listed[dangling.key] === false && JSON.stringify(await recordOf(dangling.key)) === "[]", { listed: listed[dangling.key], record: await recordOf(dangling.key) });
  }
  await call("/projects/delete", { project_id: linksPid, confirm: linksPid }, human);

  const mRemoved = await call("/projects/delete", { project_id: mBoard, confirm: mBoard }, human);
  check("deleting a board unlinks every machine on it", mRemoved.removed.machine_links === 1, mRemoved.removed);
  check("and takes its recurring duties with it", mRemoved.removed.schedules === 9, mRemoved.removed);
  const afterBoardGone = await call("/duty/poll", {}, mkey, { expectStatus: true, board: mBoard });
  check("and the machine can no longer act there", afterBoardGone.status === 403, afterBoardGone.json);

  // --- what is actually deployed ------------------------------------------
  //
  // A version that lies is worse than no version: it is the first thing anyone reads when
  // deciding whether a bug is already fixed. It used to be written out three times, twice
  // as copies nobody would think to update at release, so this asserts the deployment
  // agrees with package.json on both surfaces that report it.
  const initialized = await rpc("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "smoke", version: "1" },
  });
  check("MCP serverInfo agrees with it", initialized.result.serverInfo.version === PKG_VERSION, initialized.result.serverInfo);
  check(
    "and the handshake carries the operating protocol",
    /duty_poll/.test(initialized.result.instructions || "") && /duty_checkpoint/.test(initialized.result.instructions || ""),
    (initialized.result.instructions || "").slice(0, 120),
  );

  // A body no endpoint here has a legitimate use for. Every field is capped individually,
  // but request.text() buffers whatever arrives before any of those caps can look at it —
  // and file bytes deliberately never come through this function, so there is no large body
  // to allow for.
  const huge = await fetch(`${API}/duty/enqueue`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${human}` },
    body: JSON.stringify({ project_id: projectId, title: "x".repeat(400000), brief: "y" }),
  });
  check("an oversized body is refused before it is parsed", huge.status === 413, huge.status);

  // --- finished work is findable -------------------------------------------
  //
  // The point of outcome_summary is that it outlives the session that wrote it, and until
  // now nothing could reach it: duty_poll returns only runnable work and duty_thread needs
  // an id you do not have. Indexing is not synchronous, so this waits rather than asserting
  // on the first try — a flaky test here would be worse than none.
  if (health.search) {
    let found = null;
    for (let i = 0; i < 20 && !found; i++) {
      const res = await call("/duty/search", { project_id: projectId, query: "composite index" }, agent);
      found = (res.hits || [])[0] || null;
      if (!found) await new Promise((r) => setTimeout(r, 250));
    }
    check("a finished duty can be found by words from its outcome", !!found, found);
    check(
      "and the hit carries the summary, not just an id",
      found && /composite index/.test(found.outcome_summary || "") && !!found.title,
      found,
    );

    const openOne = await call("/duty/search", { project_id: projectId, query: "docs" }, agent);
    check(
      "an unfinished duty is not in the index",
      !(openOne.hits || []).some((h) => h.status !== "done" && h.status !== "failed"),
      openOne.hits,
    );

    // A duty that was sent back is not finished work any more. Leaving it indexed is how an
    // agent searching for "have we done this" finds a duty sitting in the queue, reads an
    // outcome summary for work that did not hold, and concludes it is done.
    let stillIndexed = true;
    for (let i = 0; i < 20 && stillIndexed; i++) {
      const res = await call("/duty/search", { project_id: projectId, query: "export" }, agent);
      stillIndexed = (res.hits || []).some((h) => h.duty_id === shipped.duty_id);
      if (stillIndexed) await new Promise((r) => setTimeout(r, 250));
    }
    check("a duty sent back leaves the finished index", !stillIndexed);

    // The board is pinned by a FACET, outside the query string, so nothing the caller writes
    // can widen it. A query string prefix would have made this a way to read another board.
    // Work finished before search existed. Every board that predates the feature has an
    // empty index once, and a search that answers "nothing" for the whole history you
    // turned it on to reach is worse than no search at all.
    const backfill = await call("/board/reindex", { project_id: projectId }, human);
    check(
      `a board can be reindexed (${backfill.indexed} finished duties)`,
      backfill.indexed >= 1 && backfill.more === false,
      backfill,
    );
    const agentReindex = await call("/board/reindex", { project_id: projectId }, agent, { expectStatus: true });
    check("but only by a person, not an agent", agentReindex.status === 403, agentReindex);

    // /duty/reopen is the path that records WHY, but the console's status dropdown can move
    // a duty out of `done` too, and it has to leave the same world behind it. This is the
    // duty the two checks above just found and reindexed, moved by hand.
    await call("/duty/update", { duty_id: blocker.duty_id, status: "queued" }, human);
    let byHand = true;
    for (let i = 0; i < 20 && byHand; i++) {
      const res = await call("/duty/search", { project_id: projectId, query: "composite index" }, agent);
      byHand = (res.hits || []).some((h) => h.duty_id === blocker.duty_id);
      if (byHand) await new Promise((r) => setTimeout(r, 250));
    }
    check("and editing a duty out of done also takes it out of the index", !byHand);

    const nosy = `smoke-nosy-${Date.now()}`;
    await call("/projects/create", { name: "Nosy", project_id: nosy }, human);
    const nosyToken = (await call("/tokens/mint", { project_id: nosy, name: "nosy" }, human)).token;
    const escapes = [`project_id="${projectId}"`, `index OR project_id="${projectId}"`, "-nonexistent"];
    const leaked = [];
    for (const q of escapes) {
      const res = await call("/duty/search", { query: q }, nosyToken);
      if ((res.hits || []).length) leaked.push(q);
    }
    check(`no query escapes its board (${escapes.length} tried)`, leaked.length === 0, leaked);
    await call("/projects/delete", { project_id: nosy, confirm: nosy }, human);
  } else {
    check("search is optional and this deployment says it is off", health.search === false, health);
  }

  // --- software outside the board: submit tokens and webhooks ---------------
  //
  // A CI job or someone's backend files work and follows it. Its token can do exactly that: file,
  // read what it filed, cancel what nobody has started — and nothing an agent does.
  {
    const apiBoard = `smoke-api-${Date.now().toString(36)}`;
    await call("/projects/create", { name: "From outside", project_id: apiBoard, profile: { repo_url: "https://github.com/example/from-outside.git" } }, human);
    await call("/machine/link", { project_id: apiBoard, setup: false }, mkey);
    const submitter = await call("/tokens/mint", { project_id: apiBoard, name: "ci", scope: "submit" }, human);
    check("an owner can mint a submit token", submitter.scope === "submit" && /^db_/.test(submitter.token), submitter);
    const sub = submitter.token;
    const worker = (await call("/tokens/mint", { project_id: apiBoard, name: "worker", default_agent_id: "w" }, human)).token;

    const delayedSubmit = await call("/duty/enqueue", { title: "Retry CI", brief: "Once", priority: "delayed", delay_seconds: 60 }, sub);
    check("submit token can file a delayed duty", delayedSubmit.eligible_at > Date.now() && delayedSubmit.delay_seconds === 60);
    const delayInjection = await call("/duty/enqueue", { title: "Injected", brief: "Once", priority: "delayed", delay_seconds: 60, eligible_at: 1 }, sub, { expectStatus: true });
    check("submit token cannot choose its own deadline", delayInjection.status === 400);
    await call("/duty/cancel", { duty_id: delayedSubmit.duty_id, reason: "Checked" }, sub);

    const filed = await call("/duty/enqueue", { title: "Build 42", brief: "Run build 42 and report.", external_ref: "build-42", metadata: { run: 42 }, report: true }, sub);
    check("a submit token files a duty", filed.status === "queued" && filed.external_ref === "build-42" && !filed.existing, filed);
    const refiled = await call("/duty/enqueue", { title: "Build 42", brief: "Run build 42 and report.", external_ref: "build-42" }, sub);
    check("filing the same external_ref again answers the duty already filed", refiled.duty_id === filed.duty_id && refiled.existing === true, refiled);
    const theirs = await call("/duty/enqueue", { title: "Build 42", brief: "theirs", external_ref: "build-42" }, worker);
    check("and another token's build-42 is a different duty", theirs.duty_id !== filed.duty_id && !theirs.existing, theirs);
    const asFiled = (await call("/duty/get", { duty_id: filed.duty_id }, sub)).duty;
    check(
      "it is marked as filed through the API, by the token's name, with the caller's own fields",
      asFiled.origin === "api" && asFiled.created_by_name === "ci" && asFiled.metadata && asFiled.metadata.run === 42,
      asFiled,
    );
    const tooBig = await call("/duty/enqueue", { title: "x", brief: "x", metadata: { blob: "x".repeat(3000) } }, sub, { expectStatus: true });
    check("metadata is kept small", tooBig.status === 400, tooBig);

    const notForIt = [];
    for (const [path, body] of [
      ["/duty/poll", {}],
      ["/duty/claim", { duty_id: filed.duty_id, agent_id: "x" }],
      ["/duty/complete", { duty_id: filed.duty_id, outcome_summary: "no" }],
      ["/duty/checkpoint", { duty_id: filed.duty_id, message: "no" }],
      ["/duty/search", { query: "build" }],
      ["/board/profile", {}],
      ["/schedules/list", {}],
    ]) {
      const res = await call(path, body, sub, { expectStatus: true });
      if (res.status !== 403) notForIt.push(`${path} → ${res.status}`);
    }
    check(`a submit token can do nothing an agent does${notForIt.length ? `: ${notForIt.join(", ")}` : ""}`, notForIt.length === 0);
    const setupKind = await call("/duty/enqueue", { title: "x", brief: "x", kind: "setup" }, sub, { expectStatus: true });
    check("and files work duties only", setupKind.status === 403, setupKind);
    const humans = await call("/duty/enqueue", { project_id: apiBoard, title: "Someone's own", brief: "not the CI's" }, human);
    const peek = await call("/duty/get", { duty_id: humans.duty_id }, sub, { expectStatus: true });
    check("it cannot see a duty it did not file, even on its own board", peek.status === 404, peek);
    const peekThread = await call("/duty/thread", { duty_id: theirs.duty_id }, sub, { expectStatus: true });
    check("nor another token's", peekThread.status === 404, peekThread);

    const subRpc = async (method, params) =>
      (
        await fetch(`${API}/mcp`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${sub}` },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        })
      ).json();
    const subTools = (await subRpc("tools/list", {})).result.tools.map((t) => t.name);
    check(
      "over MCP it is offered its own tools and no others",
      subTools.includes("duty_enqueue") && subTools.includes("duty_get") && subTools.includes("duty_changes") && !subTools.includes("duty_claim") && !subTools.includes("duty_poll"),
      subTools,
    );
    const subClaim = await subRpc("tools/call", { name: "duty_claim", arguments: { duty_id: filed.duty_id } });
    check("and calling one it was not offered is an unknown tool", !!subClaim.error, subClaim);

    const before = await call("/duty/changes", { since: 0 }, sub);
    check("its changes list the report it filed", before.duties.some((d) => d.id === filed.duty_id && d.status === "queued" && d.report === true), before);
    check("and nothing it did not", !before.duties.some((d) => d.id === humans.duty_id || d.id === theirs.duty_id), before.duties.map((d) => d.id));
    const quiet = await call("/duty/changes", { since: before.next_since }, sub);
    check("asked again from where it left off, nothing has moved", quiet.duties.length === 0, quiet);
    await call("/duty/claim", { duty_id: filed.duty_id }, worker);
    await call("/duty/complete", { duty_id: filed.duty_id, outcome_summary: "Build 42 passed; artifacts in out/." }, worker);
    const after = await call("/duty/changes", { since: before.next_since }, sub);
    const done42 = after.duties.find((d) => d.id === filed.duty_id);
    check("once an agent finishes it, the change carries the outcome", done42 && done42.status === "done" && /Build 42 passed/.test(done42.outcome_summary), after);

    const toCancel = await call("/duty/enqueue", { title: "Build 43", brief: "never mind" }, sub);
    const cancelled = await call("/duty/cancel", { duty_id: toCancel.duty_id, reason: "superseded by 44" }, sub);
    const cancelledDuty = (await call("/duty/get", { duty_id: toCancel.duty_id }, sub)).duty;
    check("it can cancel what it filed", cancelled.status === "failed" && /superseded by 44/.test(cancelledDuty.outcome_summary), cancelledDuty);
    const working = await call("/duty/enqueue", { title: "Build 44", brief: "in progress" }, sub);
    await call("/duty/claim", { duty_id: working.duty_id }, worker);
    const midWork = await call("/duty/cancel", { duty_id: working.duty_id }, sub, { expectStatus: true });
    check("but not while an agent is working on it", midWork.status === 409, midWork);
    await call("/duty/complete", { duty_id: working.duty_id, outcome_summary: "done" }, worker);
    // A person on the board may stop what the token may not, and nothing brings it back but a person.
    const running = await call("/duty/enqueue", { title: "Build 45", brief: "in progress" }, sub);
    await call("/duty/claim", { duty_id: running.duty_id }, worker);
    const stranger = await call("/duty/cancel", { duty_id: running.duty_id }, other0.id_token, { expectStatus: true });
    check("someone not on the board cannot cancel it", stranger.status === 403 || stranger.status === 404, stranger);
    const called = await call("/duty/cancel", { duty_id: running.duty_id, reason: "wrong branch" }, human);
    const calledDuty = (await call("/duty/get", { duty_id: running.duty_id }, human)).duty;
    check("a person can cancel a duty an agent is working on", called.status === "failed" && /^Cancelled by .*: wrong branch$/.test(calledDuty.outcome_summary), calledDuty);
    const lateFinish = await call("/duty/complete", { duty_id: running.duty_id, outcome_summary: "done anyway" }, worker, { expectStatus: true });
    check("the session it stopped cannot then finish it", lateFinish.status === 409, lateFinish);
    const lateNote = await call("/duty/checkpoint", { duty_id: running.duty_id, kind: "note", message: "stopped" }, worker, { expectStatus: true });
    check("a note still goes on the record", lateNote.status === 200, lateNote);
    const latePark = await call("/duty/checkpoint", { duty_id: running.duty_id, kind: "question", message: "still there?", set_status: "needs_decision" }, worker, { expectStatus: true });
    check("but it cannot park the duty back to life", latePark.status === 409, latePark);
    const twice = await call("/duty/cancel", { duty_id: running.duty_id }, human, { expectStatus: true });
    check("and cancelling it twice is refused", twice.status === 409, twice);
    const notMine = await call("/duty/cancel", { duty_id: humans.duty_id }, sub, { expectStatus: true });
    check("and not what it did not file", notMine.status === 404, notMine);

    // Sending work to one machine.
    const subRunners = await call("/board/runners", {}, sub);
    check(
      "it can see which runners it can send work to, and no more than that",
      subRunners.runners.length === 1 && subRunners.runners[0].agent_prefix === prefix && !("owner_uid" in subRunners.runners[0]),
      subRunners,
    );
    const nowhere = await call("/duty/enqueue", { title: "x", brief: "x", reserved_for: "no-such-machine" }, sub, { expectStatus: true });
    check("a reservation to a name no runner has is refused", nowhere.status === 400 && JSON.stringify(nowhere.json).includes(prefix), nowhere);
    const targeted = await call("/duty/enqueue", { title: "On that machine", brief: "x", reserved_for: prefix }, sub);
    check("and one to a linked runner is kept", targeted.reserved_for === prefix, targeted);
    const otherAgentPoll = await call("/duty/poll", { agent_id: "w", limit: 20 }, worker);
    check("so no other agent is offered it", !otherAgentPoll.runnable_duties.some((d) => d.id === targeted.duty_id), otherAgentPoll.runnable_duties);
    const pinned = await call("/tokens/update", { project_id: apiBoard, token_id: submitter.token_id, reserve_for: prefix }, human);
    check("an owner can pin a token to one runner", pinned.reserve_for === prefix, pinned);
    const viaPin = await call("/duty/enqueue", { title: "Pinned", brief: "x" }, sub);
    check("and then everything it files goes there", viaPin.reserved_for === prefix, viaPin);
    const pinBreak = await call("/duty/enqueue", { title: "x", brief: "x", reserved_for: "elsewhere" }, sub, { expectStatus: true });
    check("and it cannot ask for anywhere else", pinBreak.status === 403, pinBreak);
    const badPin = await call("/tokens/update", { project_id: apiBoard, token_id: submitter.token_id, reserve_for: "nope" }, human, { expectStatus: true });
    check("a pin must name one of the board's runners", badPin.status === 400, badPin);
    await call("/tokens/update", { project_id: apiBoard, token_id: submitter.token_id, reserve_for: "" }, human);

    // Webhooks. Every move of a duty the token filed becomes a task on the webhooks queue, aimed at the
    // token's URL, which the platform POSTs and retries. hooks.example.com answers nothing a delivery
    // can land on, so the delivery itself is watched only as far as the retry it earns.
    const plain = await call("/tokens/webhook", { project_id: apiBoard, token_id: submitter.token_id, url: "http://hooks.example.com/hook" }, human, { expectStatus: true });
    check("a webhook URL that is not https is refused", plain.status === 400, plain);
    const withCreds = await call("/tokens/webhook", { project_id: apiBoard, token_id: submitter.token_id, url: "https://u:p@hooks.example.com/hook" }, human, { expectStatus: true });
    check("and one carrying credentials", withCreds.status === 400, withCreds);
    const subSets = await call("/tokens/webhook", { project_id: apiBoard, token_id: submitter.token_id, url: "https://hooks.example.com/x" }, sub, { expectStatus: true });
    check("only the owner sets a webhook, not the token itself", subSets.status === 403, subSets);
    const tasks = await emulatorTasks();
    if (!tasks.offered) {
      console.log("  - this emulator has no tasks service (altengine 0.2.35 has one): webhooks are checked as refused, not delivered");
      const refused = await call("/tokens/webhook", { project_id: apiBoard, token_id: submitter.token_id, url: "https://hooks.example.com/dutyboard" }, human, { expectStatus: true });
      check("with no task queue, a webhook is refused and the owner told why", refused.status === 403 && /no task queue for webhooks/.test(refused.json.error?.message || ""), refused);
      const unset = await call("/tokens/list", { project_id: apiBoard }, human);
      check(
        "and the token list says this deployment cannot deliver webhooks",
        unset.webhooks === false && unset.tokens.find((t) => t.token_id === submitter.token_id)?.webhook === null,
        unset,
      );
      const noPing = await call("/tokens/webhook/test", { project_id: apiBoard, token_id: submitter.token_id }, human, { expectStatus: true });
      check("nor is there a webhook to test", noPing.status === 409, noPing);
    } else {
      check("setup made the deployment's tasks instance", !!tasks.instance, tasks);
      const hook = await call("/tokens/webhook", { project_id: apiBoard, token_id: submitter.token_id, url: "https://hooks.example.com/dutyboard" }, human);
      check("a webhook on any https host is set", hook.webhook_url === "https://hooks.example.com/dutyboard", hook);
      await call("/tokens/webhook", { project_id: apiBoard, token_id: submitter.token_id, url: "https://hooks.example.com/v2" }, human);
      const listed = await call("/tokens/list", { project_id: apiBoard }, human);
      const row = listed.tokens.find((t) => t.token_id === submitter.token_id);
      check("the token list shows where it goes and its scope", row.scope === "submit" && row.webhook && row.webhook.url === "https://hooks.example.com/v2", row);
      check("and that this deployment can deliver webhooks", listed.webhooks === true, listed.webhooks);

      const watched = await call("/duty/enqueue", { title: "Watched", brief: "x", external_ref: "watched-1" }, sub);
      const listTasks = async (name) =>
        (await (await fetch(`${BASE}/admin/tasks/${tasks.instance?.id}/queues/webhooks/tasks${name ? `?name=${encodeURIComponent(name)}` : ""}`)).json()).tasks || [];
      const detail = async (t) => (await (await fetch(`${BASE}/admin/tasks/${tasks.instance?.id}/tasks/${t.id}`)).json()).task;
      let named = (await listTasks()).filter((t) => (t.name || "").startsWith(watched.duty_id));
      check("filing a duty queues its webhook", named.some((t) => t.name.endsWith(".queued")), named.map((t) => t.name));
      await call("/duty/claim", { duty_id: watched.duty_id }, worker);
      await call("/duty/complete", { duty_id: watched.duty_id, outcome_summary: "watched and done" }, worker);
      named = (await listTasks()).filter((t) => (t.name || "").startsWith(watched.duty_id));
      check(
        "and every move after it, under its own id",
        ["queued", "active", "done"].every((st) => named.some((t) => t.name.endsWith(`.${st}`))),
        named.map((t) => t.name),
      );
      const humansMoves = (await listTasks()).filter((t) => (t.name || "").startsWith(humans.duty_id));
      check("a duty the token did not file queues nothing", humansMoves.length === 0, humansMoves);
      const doneTask = await detail(named.find((t) => t.name.endsWith(".done")));
      check("aimed at the token's URL", doneTask.target && doneTask.target.webhook === "https://hooks.example.com/v2", doneTask.target);
      check(
        "carrying the duty as it stood, with the caller's own ref",
        doneTask.payload.type === "duty.done" && doneTask.payload.id === doneTask.name && doneTask.payload.duty.status === "done" &&
          doneTask.payload.duty.external_ref === "watched-1" && /watched and done/.test(doneTask.payload.duty.outcome_summary),
        doneTask.payload,
      );
      let attempt = null;
      for (let i = 0; i < 40 && !attempt; i++) {
        const [t] = await listTasks(doneTask.name);
        attempt = t && t.lastStatus ? t : null;
        if (!attempt) await new Promise((r) => setTimeout(r, 500));
      }
      check(
        "the platform tries the URL, and retries a receiver it cannot reach",
        attempt && attempt.state === "scheduled" && attempt.attempts >= 1,
        attempt && { state: attempt.state, lastStatus: attempt.lastStatus, lastError: attempt.lastError },
      );

      const ping = await call("/tokens/webhook/test", { project_id: apiBoard, token_id: submitter.token_id }, human);
      check("a test ping is queued like any event", /^ping\./.test(ping.queued) && (await listTasks(ping.queued)).length === 1, ping);
    }
    await call("/tokens/revoke", { project_id: apiBoard, token_id: submitter.token_id }, human);
    const afterRevoke = (await call("/tokens/list", { project_id: apiBoard }, human)).tokens.find((t) => t.token_id === submitter.token_id);
    check("revoking a token takes its webhook with it", afterRevoke.revoked && afterRevoke.webhook === null, afterRevoke);
    const apiRemoved = await call("/projects/delete", { project_id: apiBoard, confirm: apiBoard }, human);
    check("deleting the board sweeps its webhooks too", typeof apiRemoved.removed.webhooks === "number", apiRemoved.removed);
  }

  // --- the bounds that protect the bill -----------------------------------
  //
  // These exist because agents write here unattended and our own protocol tells them to
  // enqueue what they find. A cap nobody has ever seen fire is a comment, not a guard, so
  // one of them is driven to its limit for real. The thread cap is the cheapest to reach;
  // it exercises the same countAtMost path all four use.
  const capDuty = (await call("/duty/enqueue", { project_id: projectId, title: "cap probe", brief: "drive the thread cap" }, human)).duty_id;
  const capStart = Date.now();
  for (let i = 0; i < 200; i++) {
    await call("/duty/checkpoint", { duty_id: capDuty, kind: "note", message: `note ${i}` }, human);
  }
  const overCap = await call("/duty/checkpoint", { duty_id: capDuty, kind: "note", message: "one too many" }, human, {
    expectStatus: true,
  });
  check(`a thread stops growing at its limit (200 in ${Date.now() - capStart}ms)`, overCap.status === 400, overCap);
  check("and the refusal says what to do instead", /limit/.test(JSON.stringify(overCap.json)) && /split/.test(JSON.stringify(overCap.json)), overCap.json);

  // The duty itself is untouched — a full thread must not make a duty unfinishable.
  const stillWorks = await call("/duty/update", { duty_id: capDuty, title: "cap probe (renamed)" }, human, { expectStatus: true });
  check("a duty with a full thread can still be worked", stillWorks.status === 200, stillWorks);
  await call("/duty/delete", { duty_id: capDuty, confirm: capDuty }, human);

  // --- chats (docs/design/chats.md) ----------------------------------------
  //
  // A turn end to end, as the daemon makes it: the person sends, the machine's poll finds it, claims
  // it, uses the chat's tools as the person, and replies. The chat stays for the matrix below.
  await call("/machine/readiness", { items: [{ key: "chats", label: "Chats", state: "ok" }, { key: "claude-code", label: "Claude Code", state: "ok" }] }, mkey);
  const chatList = await call("/chats/agents", {}, human);
  const chatMachine = chatList.machines.find((m) => m.machine_id === paired.machine_id);
  check("a person can chat on their own machine, with its boards", !!chatMachine && chatMachine.chats && chatMachine.options.length > 0 && chatMachine.boards.some((b) => b.project_id === projectId), chatList);
  const chatSent = await call("/chats/send", { machine_id: paired.machine_id, option: chatMachine.options[0], text: "What is on this board?" }, human);
  const chatId = chatSent.chat.chat_id;
  // A file goes with a message: reserved, PUT straight to storage, then named in the send.
  const chatBytes = Buffer.from("a log line\n");
  const staged = await call("/chats/attach", { chat_id: chatId, name: "run.log", content_type: "text/plain", size: chatBytes.length }, human);
  const unsent = await call("/chats/send", { chat_id: chatId, text: "early", file_ids: [staged.file_id] }, human, { expectStatus: true });
  check("a file that has not arrived cannot be sent", unsent.status === 409, unsent);
  const chatPut = await fetch(staged.upload_url, { method: "PUT", headers: staged.required_headers, body: chatBytes });
  check("a chat's file goes straight to storage", chatPut.status === 200 || chatPut.status === 204, chatPut.status);
  const chatFileId = staged.file_id;
  const joined = await call("/chats/send", { chat_id: chatId, text: "and?", file_ids: [chatFileId] }, human);
  check("a message before the machine takes the turn joins it", joined.steered === true && joined.chat.status === "queued", joined);
  const chatPoll = await call("/machine/poll", {}, mkey);
  check("the machine's poll finds the chat waiting", (chatPoll.chats || []).includes(chatId), chatPoll.chats);
  const chatClaim = await call("/machine/chat/claim", { chat_id: chatId }, mkey);
  const claimedFile = chatClaim.pending?.flatMap((m) => m.files || [])[0];
  check("the machine gets the message's file to fetch", claimedFile?.file_id === chatFileId && !!claimedFile.url && (await fetch(claimedFile.url).then((r) => r.text())) === "a log line\n", claimedFile);
  check("a claimed turn carries the new messages and the boards", chatClaim.pending.length === 2 && chatClaim.boards.some((b) => b.project_id === projectId), chatClaim);
  const chatMcp = (body) => call("/chat/mcp", { jsonrpc: "2.0", id: 1, ...body }, mkey, { expectStatus: true, headers: { "x-dutyboard-chat": chatId } });
  const chatTools = ((await chatMcp({ method: "tools/list" })).json.result?.tools || []).map((t) => t.name);
  check("a chat's tools read and file, and change nothing else", chatTools.includes("duty_enqueue") && chatTools.includes("chat_boards") && !chatTools.includes("duty_cancel") && !chatTools.includes("duty_complete"), chatTools);
  check("a chat shares files its agent made", chatTools.includes("chat_share") && chatTools.includes("chat_attach"), chatTools);
  // The steps on the way to an answer: kept for a tab opened mid-turn, and for no one else.
  await call("/machine/chat/activity", { chat_id: chatId, turn_id: chatClaim.turn_id, steps: [{ k: "thinking", t: "Looking at the board" }, { k: "tool", t: "chat_boards" }] }, mkey);
  const trail = await dsGet("chat_trails", chatId, human);
  check("a turn's steps are kept while it runs", trail.turn_id === chatClaim.turn_id && trail.steps?.length === 2 && trail.steps[0].k === "thinking", trail);
  const trailOther = await dsGet("chat_trails", chatId, other.id_token);
  check("and only the chat's person reads them", !trailOther.turn_id, trailOther);
  // A file the agent made: the machine reserves it, PUTs it, and names it on the answer.
  const agentBytes = Buffer.from("x,y\n1,2\n");
  const agentShare = await call("/machine/chat/share", { chat_id: chatId, turn_id: chatClaim.turn_id, name: "sum.csv", content_type: "text/csv", size: agentBytes.length }, mkey);
  const agentPut = await fetch(agentShare.upload_url, { method: "PUT", headers: agentShare.required_headers, body: agentBytes });
  check("an agent's file goes straight to storage", agentPut.status === 200 || agentPut.status === 204, agentPut.status);
  const chatFiled = await chatMcp({ method: "tools/call", params: { name: "duty_enqueue", arguments: { project_id: projectId, title: "From a chat", brief: "Filed by the chat smoke." } } });
  const chatDutyId = chatFiled.json.result?.structuredContent?.duty_id;
  // A duty filed with the chat's file shares it: deleting the chat later leaves it on the duty.
  const fileDuty = await chatMcp({ method: "tools/call", params: { name: "duty_enqueue", arguments: { project_id: projectId, title: "With the log", brief: "See run.log.", file_ids: [chatFileId] } } });
  const fileDutyId = fileDuty.json.result?.structuredContent?.duty_id;
  const onDuty = fileDutyId ? await call("/duty/attachments", { duty_id: fileDutyId }, human) : {};
  check("a chat attaches the person's file to the duty it files", fileDuty.json.result?.structuredContent?.files?.attached?.length === 1 && onDuty.attachments?.[0]?.name === "run.log" && !!onDuty.attachments[0].url, { fileDuty: fileDuty.json, onDuty });
  const chatDuty = chatDutyId && (await call("/duty/get", { duty_id: chatDutyId }, human));
  check("a chat files a duty in its person's name", !!chatDuty && /via chat$/.test(chatDuty.duty?.created_by_name || ""), chatDuty || chatFiled.json);
  const chatDutyRow = chatDutyId ? await dsGet("duties", chatDutyId, human) : {};
  check("the duty links back to its chat, as the console reads it", chatDutyRow.chat_id === chatId, chatDutyRow);
  // Changes to what is on a board are proposals: cards the person decides, run as them.
  const chatPropose = async (action, args, summary) => (await chatMcp({ method: "tools/call", params: { name: "chat_propose", arguments: { project_id: projectId, action, args, summary } } })).json.result;
  const retitle = await chatPropose("duty_update", { duty_id: chatDutyId, title: "Retitled from a chat" }, "Retitle it");
  const retitleCard = retitle?.structuredContent?.card_id;
  const pendingCard = (await chatPropose("duty_cancel", { duty_id: chatDutyId, reason: "smoke" }, "Cancel it"))?.structuredContent?.card_id;
  check("a chat proposes changes, and nothing runs yet", !!retitleCard && !!pendingCard && (await call("/duty/get", { duty_id: chatDutyId }, human)).duty?.title === "From a chat", retitle);
  // Steering: a message while the turn runs reaches it, once.
  const steered = await call("/chats/send", { chat_id: chatId, text: "keep it short" }, human);
  const steerTaken = await call("/machine/chat/steer", { chat_id: chatId, turn_id: chatClaim.turn_id }, mkey);
  const steerAgain = await call("/machine/chat/steer", { chat_id: chatId, turn_id: chatClaim.turn_id }, mkey);
  check("a message mid-turn steers the running turn, shown once", steered.steered && steered.chat.status === "running" && steerTaken.messages?.map((m) => m.text).join() === "keep it short" && steerAgain.messages?.length === 0, { steered, steerTaken, steerAgain });
  const replied = await call("/machine/chat/reply", { chat_id: chatId, turn_id: chatClaim.turn_id, text: "One duty.", session: "smoke-session", file_ids: [agentShare.file_id], steps: trail.steps }, mkey);
  check("a turn that saw every message is not followed by another", replied.again === false, replied);
  const answer = (await dsQuery("chat_messages", { where: [{ field: "chat_id", op: "=", value: chatId }], order: [{ field: "seq", dir: "desc" }], limit: 1 }, human)).docs[0]?.data || {};
  check("the answer carries its steps and the agent's file", answer.role === "agent" && answer.steps?.length === 2 && answer.files?.[0]?.name === "sum.csv", answer);
  const agentFile = await call("/chats/file", { file_id: agentShare.file_id }, human);
  check("the person opens the agent's file", (await fetch(agentFile.url).then((r) => r.text())) === "x,y\n1,2\n", agentFile);
  check("the steps leave the trail with the answer", !(await dsGet("chat_trails", chatId, human)).turn_id);
  const knownChats = await call("/machine/chats/known", { chat_ids: [chatId, "chat_nope"] }, mkey);
  check("a machine learns which chat folders are still its own", knownChats.chat_ids?.join() === chatId, knownChats);
  const approved = await call("/chats/approve", { chat_id: chatId, card_id: retitleCard, approve: true }, human, { expectStatus: true });
  check("the person's approval runs the change as them", approved.json?.card?.state === "approved" && (await call("/duty/get", { duty_id: chatDutyId }, human)).duty?.title === "Retitled from a chat", approved);
  const approvedAgain = await call("/chats/approve", { chat_id: chatId, card_id: retitleCard, approve: true }, human, { expectStatus: true });
  check("a card acts once", approvedAgain.status === 409, approvedAgain);
  if (chatDutyId) await call("/duty/delete", { duty_id: chatDutyId, confirm: chatDutyId }, human);
  const closed = await chatMcp({ method: "tools/list" });
  check("a chat's tools close with its turn", closed.status === 409, closed);
  // Going on with another agent: the conversation stays, the new agent starts its own session.
  await call("/machine/readiness", { items: [{ key: "chats", label: "Chats", state: "ok" }, { key: "claude-code", label: "Claude Code", state: "ok" }, { key: "codex", label: "Codex", state: "ok" }] }, mkey);
  const codexOption = (await call("/chats/agents", {}, human)).machines.find((m) => m.machine_id === paired.machine_id)?.options.find((o) => o.agent === "codex");
  const switched = await call("/chats/switch", { chat_id: chatId, machine_id: paired.machine_id, option: codexOption }, human, { expectStatus: true });
  const switchedRow = await dsGet("chats", chatId, human);
  check("a chat switches to another agent, which starts its own session", switched.json?.chat?.option?.agent === "codex" && switchedRow.session === "", { switched, switchedRow });
  // A machine's owner can keep its agents to themselves.
  await call("/machines/update", { machine_id: paired.machine_id, chats_shared: false }, human);
  const keptToOwner = (await call("/machines/list", {}, human)).machines?.find((m) => m.machine_id === paired.machine_id);
  check("a machine's chats can be kept to its owner", keptToOwner?.chats_shared === false, keptToOwner);
  await call("/machines/update", { machine_id: paired.machine_id, chats_shared: true }, human);

  // --- every endpoint, against a caller who owns none of it ----------------
  //
  // DERIVED from the function's own route table, not from a list here: a new endpoint with
  // no entry below fails this suite before it can ship without an ownership check. That is
  // exactly how /duty/thread went out — it loaded a duty by id and returned its whole
  // decision log to anyone who asked, and nothing forced the question to be asked again for
  // each new route.
  //
  // Two strangers, because they fail differently and both must. A signed-in person who owns
  // no part of this board, and an agent token minted on a DIFFERENT board — the second is
  // the one that matters most, since an agent token is the credential most likely to leak
  // into a log or a repo.
  //
  // EVERY duty-scoped probe gets a FRESH duty. Sharing one target makes the suite lie: the
  // first version of this shared a duty, /duty/delete ran before /duty/thread, and a
  // successful delete turned the next probe's leak into an honest 404. A test that hides a
  // hole because an earlier hole fired first is worse than no test.
  const freshDuty = async () =>
    (await call("/duty/enqueue", { project_id: projectId, title: "outsider target", brief: "a duty to probe against" }, human))
      .duty_id;

  const outsiderArgs = {
    "/board/access/set": () => ({ project_id: projectId, source_project_id: "other", level: "full" }),
    "/board/access/remove": () => ({ project_id: projectId, source_project_id: "other" }),
    "/board/access/list": () => ({ project_id: projectId }),
    "/board/call": () => ({ project_id: projectId, operation: "board_rules" }),
    // Discovery is scoped to the caller's source board and never lists incoming grants.
    "/board/links": null,
    "/duty/list": () => ({ project_id: projectId }),
    "/duty/poll": () => ({ project_id: projectId }),
    "/duty/claim": (d) => ({ duty_id: d }),
    "/note/create": () => ({ project_id: projectId, title: "no", brief: "no" }),
    "/note/list": () => ({ project_id: projectId }),
    "/note/move": (id) => ({ note_id: id, x: 0, y: 0 }),
    "/note/process": (id) => ({ note_id: id }),
    "/note/clear": (id) => ({ note_id: id }),
    "/duty/suggest": () => ({ project_id: projectId, title: "no", brief: "no" }),
    "/duty/enqueue": () => ({ project_id: projectId, title: "no", brief: "no" }),
    "/duty/checkpoint": (d) => ({ duty_id: d, message: "no" }),
    "/duty/complete": (d) => ({ duty_id: d, outcome_summary: "no" }),
    "/duty/fail": (d) => ({ duty_id: d, reason: "no" }),
    "/duty/resolve": (d) => ({ duty_id: d, answer: "no" }),
    "/duty/reopen": (d) => ({ duty_id: d, note: "no" }),
    "/duty/update": (d) => ({ duty_id: d, title: "no" }),
    "/duty/delete": (d) => ({ duty_id: d, confirm: d }),
    "/duty/thread": (d) => ({ duty_id: d }),
    "/duty/get": (d) => ({ duty_id: d }),
    "/duty/changes": () => ({ project_id: projectId }),
    "/duty/cancel": (d) => ({ duty_id: d }),
    "/duty/quiet": (d) => ({ duty_id: d, agent_id: "x" }),
    "/duty/deploy-wait": (d) => ({ duty_id: d, agent_id: "x", wait_id: "0".repeat(32), outcome_summary: "no" }),
    "/duty/deploy-report": (d) => ({ duty_id: d, agent_id: "x", wait_id: "0".repeat(32), report_id: "1".repeat(32), report: "no", complete: true }),
    "/duty/fence": (d) => ({ duty_id: d, agent_id: "x", landing_fence: 1 }),
    "/duty/stack": (d) => ({ duty_id: d, agent_id: "x", stack: null }),
    "/duty/children": (d) => ({ duty_id: d }),
    "/duty/blocker": (d) => ({ duty_id: d, blocked_by: d, agent_id: "x" }),
    "/duty/wait-children": (d) => ({ duty_id: d, agent_id: "x", message: "wait", delivery_protocol: 1 }),
    "/duty/child-exclude": (d) => ({ duty_id: d, reason: "exclude" }),
    "/duty/delivery/prepare": (d) => ({ duty_id: d, agent_id: "x", delivery_protocol: 1, generation: 0, operation_id: "try", unpublished: true, repos: [{ name: "_main", head: "1".repeat(40) }] }),
    "/duty/delivery/begin": (d) => ({ duty_id: d, agent_id: "x", delivery_protocol: 1, generation: 0, operation_id: "try" }),
    "/duty/delivery/ack": (d) => ({ duty_id: d, agent_id: "x", delivery_protocol: 1, generation: 0, operation_id: "try", no_changes: true, repos: [] }),
    "/duty/delivery/abort": (d) => ({ duty_id: d, agent_id: "x", delivery_protocol: 1, generation: 0, operation_id: "try", refs_unchanged: true }),
    "/duty/delivery/seal": (d) => ({ duty_id: d, agent_id: "x", delivery_protocol: 1, generation: 0, operation_id: "try", repos: [] }),
    "/duty/delivery/unseal": (d) => ({ duty_id: d, agent_id: "x", delivery_protocol: 1, generation: 0, operation_id: "try", unpublished: true }),
    "/duty/delivery/result": (d) => ({ duty_id: d, agent_id: "x", delivery_protocol: 1, generation: 0, operation_id: "try", repos: [] }),
    "/duty/delivery/abandon": (d) => ({ duty_id: d, agent_id: "x", delivery_protocol: 1, generation: 0, operation_id: "try" }),
    "/duty/notes": (d) => ({ duty_id: d, agent_id: "x" }),
    "/duty/search": () => ({ project_id: projectId, query: "anything" }),
    "/duty/attach": (d) => ({ duty_id: d, name: "x.png", size: 10, content_type: "image/png" }),
    "/duty/attachments": (d) => ({ duty_id: d }),
    "/duty/attachment/delete": () => ({ attachment_id: "att_nope" }),
    "/board/open": () => ({ project_id: projectId }),
    "/board/reindex": () => ({ project_id: projectId }),
    "/board/members/list": () => ({ project_id: projectId }),
    "/board/members/add": () => ({ project_id: projectId, email: bystanderEmail }),
    "/board/members/remove": () => ({ project_id: projectId, uid: signup.user.uid }),
    "/projects/rename": () => ({ project_id: projectId, name: "mine now" }),
    "/projects/delete": () => ({ project_id: projectId, confirm: projectId }),
    "/tokens/mint": () => ({ project_id: projectId, name: "no" }),
    "/tokens/list": () => ({ project_id: projectId }),
    "/tokens/revoke": () => ({ project_id: projectId, token_id: "tok_nope" }),
    "/tokens/update": () => ({ project_id: projectId, token_id: minted.token_id, name: "mine now" }),
    "/tokens/webhook": () => ({ project_id: projectId, token_id: minted.token_id, url: "https://hooks.example.com/stolen" }),
    "/tokens/webhook/test": () => ({ project_id: projectId, token_id: minted.token_id }),
    "/live/token": () => ({ project_id: projectId }),
    "/board/members/agents": () => ({ project_id: projectId, uid: other0.user.uid, can_run_agents: true }),
    "/board/profile": () => ({ project_id: projectId }),
    "/board/runners": () => ({ project_id: projectId }),
    "/projects/runners": () => ({ project_ids: [projectId] }),
    "/projects/upcoming": () => ({ project_ids: [projectId] }),
    "/projects/rosters": () => ({ project_ids: [projectId] }),
    "/live/boards": () => ({ project_ids: [projectId] }),
    "/board/profile/propose": (d) => ({ duty_id: d, test_command: "no" }),
    "/board/rules": () => ({ project_id: projectId }),
    "/board/rules/set": () => ({ project_id: projectId, body: "no" }),
    "/board/rules/accept": () => ({ project_id: projectId }),
    "/board/rules/submit": (d) => ({ duty_id: d, body: "no" }),
    "/duty/handoff": (d) => ({ duty_id: d, to_role: "qa", note: "no" }),
    "/board/roster": () => ({ project_id: projectId }),
    "/board/roster/set": () => ({ project_id: projectId, off: true }),
    "/board/roster/accept": () => ({ project_id: projectId }),
    "/board/roster/submit": (d) => ({ duty_id: d, roles: [] }),
    "/board/roster/draft": () => ({ project_id: projectId }),
    "/board/roster/retro": () => ({ project_id: projectId }),
    "/duty/usage": (d) => ({ duty_id: d, ms: 1000 }),
    "/note/add": () => ({ project_id: projectId, title: "no", brief: "no" }),
    "/board/memory": () => ({ project_id: projectId }),
    "/board/memory/write": () => ({ project_id: projectId, body: "no", based_on: 0 }),
    "/board/memory/history": () => ({ project_id: projectId }),
    "/projects/profile": () => ({ project_id: projectId, runner: { parallel: 3 } }),
    "/schedules/list": () => ({ project_id: projectId }),
    "/schedules/create": () => ({ project_id: projectId, title: "no", brief: "no", cron: "0 9 * * 1" }),
    "/schedules/update": () => ({ schedule_id: "sch_nope", project_id: projectId, enabled: false }),
    "/schedules/delete": () => ({ schedule_id: "sch_nope", project_id: projectId }),
    "/schedules/sync": () => ({ project_id: projectId, offsets: { UTC: 0 } }),
    "/schedules/history": () => ({ schedule_id: "sch_nope", project_id: projectId }),
    "/connect/lookup": () => ({ user_code: "ZZZZ-ZZZZ" }),
    "/connect/approve": () => ({ user_code: "ZZZZ-ZZZZ" }),
    "/connect/deny": () => ({ user_code: "ZZZZ-ZZZZ" }),
    "/connect/poll": () => ({ device_code: "not-a-device-code" }),
    "/machines/update": () => ({ machine_id: paired.machine_id, paused: false }),
    "/machines/revoke": () => ({ machine_id: paired.machine_id }),
    "/machines/unlink": () => ({ machine_id: paired.machine_id, project_id: projectId }),
    "/machine/me": () => ({}),
    "/machine/boards": () => ({}),
    "/machine/boards/create": () => ({ name: "Not yours", project_id: `outsider-made-${Date.now()}` }),
    "/machine/link": () => ({ project_id: projectId }),
    "/machine/unlink": () => ({ project_id: projectId }),
    "/machine/state": () => ({ project_id: projectId, runs: [] }),
    "/machine/readiness": () => ({ items: [] }),
    "/machine/poll": () => ({}),
    "/machine/live": () => ({}),
    "/machine/request": () => ({ machine_id: paired.machine_id, project_id: projectId }),
    "/machine/request/report": () => ({ request_id: "mr_nope", status: "done" }),
    "/machine/request/get": () => ({ request_id: signIn.request.request_id }),
    "/machine/request/input": () => ({ request_id: signIn.request.request_id, value: "not yours" }),
    // A chat is its person's alone: not the machine owner's, not another machine's.
    "/chats/send": () => ({ chat_id: chatId, text: "mine now" }),
    "/chats/stop": () => ({ chat_id: chatId }),
    "/chats/rename": () => ({ chat_id: chatId, title: "mine now" }),
    "/chats/delete": () => ({ chat_id: chatId }),
    "/chats/approve": () => ({ chat_id: chatId, card_id: pendingCard, approve: true }),
    "/chats/switch": () => ({ chat_id: chatId, machine_id: paired.machine_id, option: codexOption }),
    "/chats/attach": () => ({ chat_id: chatId, name: "mine.txt", size: 3 }),
    "/chats/file": () => ({ file_id: chatFileId }),
    "/chats/file/remove": () => ({ file_id: chatFileId }),
    "/chats/file/attach": () => ({ chat_id: chatId, file_id: chatFileId, duty_id: fileDutyId }),
    "/machine/chat/claim": () => ({ chat_id: chatId }),
    "/machine/chat/activity": () => ({ chat_id: chatId, turn_id: "turn_nope", line: "x" }),
    "/machine/chat/steer": () => ({ chat_id: chatId, turn_id: "turn_nope" }),
    "/machine/chat/reply": () => ({ chat_id: chatId, turn_id: "turn_nope", text: "x" }),
    "/machine/chat/share": () => ({ chat_id: chatId, turn_id: "turn_nope", name: "x.txt", size: 1 }),
    // Answers only which of the named chats are the calling machine's: another's learns nothing.
    "/machine/chats/known": null,
    "/chat/mcp": () => ({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    // Public by design: a daemon starting a pairing has no credential to check yet.
    "/connect/start": null,
    // Acts on whoever is calling: an outsider gets their own, empty, list.
    "/machines/list": null,
    // The machines the caller may chat on: their own world, like the list above.
    "/chats/agents": null,
    "/machines/retry": () => ({ machine_id: paired.machine_id, project_id: projectId }),
    // These two take no target: they act on whoever is calling. An outsider calling them
    // gets their OWN empty world, which is correct rather than a leak — so they are
    // excluded deliberately, and named here so the exclusion is a decision on the record.
    "/projects/create": null,
    "/projects/list": null,
    "/me/access": null,
    // Notifications act on the caller too: their own channel, key, and devices. Turning off a device
    // that is not yours answers ok and removes nothing, which is checked above.
    "/live/me": null,
    "/push/key": null,
    "/push/subscribe": null,
    "/push/unsubscribe": null,
    "/push/test": null,
    // By id it acts on the caller's own rows, and an outsider naming a report removes nothing (checked
    // above). The form that names a board is the one that has to be refused.
    "/reports/read": () => ({ all: true, project_id: projectId }),
    // Whether the caller is told of reports: their own row, keyed by their own uid. An outsider's choice
    // changes nobody else's, and tokens and machines are refused, both checked above.
    "/notify/settings": null,
  };

  const uncovered = ROUTE_PATHS.filter((p) => !(p in outsiderArgs));
  check(`every route is in the cross-tenant matrix${uncovered.length ? ` (missing: ${uncovered.join(", ")})` : ""}`, uncovered.length === 0);

  // An agent token on a board of their own — the realistic leaked-credential case.
  const otherProject = `smoke-outsider-${Date.now()}`;
  await call("/projects/create", { name: "Outsider board", project_id: otherProject, profile: { repo_url: "https://github.com/example/outsider.git" } }, other.id_token);
  const otherAgent = (await call("/tokens/mint", { project_id: otherProject, name: "outsider" }, other.id_token)).token;
  // And a machine key belonging to someone else, pointed at this board — the leaked daemon key.
  const otherMachine = await pair(other.id_token, "Outsider machine");
  await call("/machine/link", { project_id: otherProject, setup: false }, otherMachine.machine_key);

  const leaks = [];
  let probes = 0;
  const outsiders = [
    ["a stranger", other.id_token, null],
    ["another board's agent", otherAgent, null],
    ["another person's machine naming this board", otherMachine.machine_key, projectId],
  ];
  for (const path of ROUTE_PATHS) {
    const build = outsiderArgs[path];
    if (!build) continue;
    for (const [who, token, board] of outsiders) {
      const res = await call(path, build(await freshDuty()), token, { expectStatus: true, board, headers: path === "/chat/mcp" ? { "x-dutyboard-chat": chatId } : undefined });
      probes++;
      // 401/403/404 are all correct refusals; which one is a separate design question
      // (404 where naming a thing would confirm it exists). Anything below 400 is a leak.
      if (res.status < 400) leaks.push(`${path} answered ${res.status} to ${who}`);
    }
  }
  check(`no endpoint answers a caller who owns nothing here (${probes} probes)${leaks.length ? `: ${leaks.join("; ")}` : ""}`, leaks.length === 0);

  // The board must still be here: every one of those probes was supposed to be refused,
  // and /projects/delete was among them.
  const survived = await call("/board/open", { project_id: projectId }, human, { expectStatus: true });
  check("the board survived every probe", survived.status === 200, survived.status);
  const chatAfter = await call("/chats/rename", { chat_id: chatId, title: "Smoke chat" }, human, { expectStatus: true });
  check("the chat survived every probe", chatAfter.status === 200 && chatAfter.json.chat.messages === 9 && chatAfter.json.chat.open_cards === 1, chatAfter);
  const declined = await call("/chats/approve", { chat_id: chatId, card_id: pendingCard, approve: false }, human, { expectStatus: true });
  check("a declined card runs nothing", declined.json?.card?.state === "declined", declined);
  const fileBefore = await call("/chats/file", { file_id: chatFileId }, human, { expectStatus: true });
  check("the chat's file survived every probe", fileBefore.status === 200 && !!fileBefore.json.url, fileBefore);
  await call("/chats/delete", { chat_id: chatId }, human);
  const fileGone = await call("/chats/file", { file_id: chatFileId }, human, { expectStatus: true });
  const stillOnDuty = fileDutyId ? await call("/duty/attachments", { duty_id: fileDutyId }, human) : {};
  const dutyFileUrl = stillOnDuty.attachments?.[0]?.url;
  check(
    "deleting the chat takes its files, but not one a duty still has",
    fileGone.status === 404 && !!dutyFileUrl && (await fetch(dutyFileUrl).then((r) => r.text())) === "a log line\n",
    { fileGone: fileGone.status, stillOnDuty },
  );
  if (fileDutyId) await call("/duty/delete", { duty_id: fileDutyId, confirm: fileDutyId }, human);

  await call("/projects/delete", { project_id: otherProject, confirm: otherProject }, other.id_token);
  await call("/machines/revoke", { machine_id: otherMachine.machine_id }, other.id_token);

  // --- revocation ---------------------------------------------------------
  const tokenList = await call("/tokens/list", { project_id: projectId }, human);
  check("the console can list tokens", tokenList.tokens.length === 1, tokenList);
  check("but never the token itself", !JSON.stringify(tokenList).includes(agent), tokenList);

  await call("/tokens/revoke", { project_id: projectId, token_id: minted.token_id }, human);
  const afterRevoke = await call("/duty/poll", { agent_id: "alpha" }, agent, { expectStatus: true });
  check("a revoked token stops working", afterRevoke.status === 401, afterRevoke);

  await call("/machines/revoke", { machine_id: paired.machine_id }, human);
  const afterMachineRevoke = await call("/machine/me", {}, mkey, { expectStatus: true });
  check("a revoked machine key stops working", afterMachineRevoke.status === 401, afterMachineRevoke);

  // --- cleanup ------------------------------------------------------------
  const wrongConfirm = await call("/projects/delete", { project_id: projectId, confirm: "nope" }, human, { expectStatus: true });
  check("deleting a board needs the id repeated", wrongConfirm.status === 403, wrongConfirm);

  // Four from the walk above, plus one target per cross-tenant probe. Derived rather than
  // a constant, so the sweep is asserted against what was actually created.
  const expectedDuties = 4 + probes;
  const removed = await call("/projects/delete", { project_id: projectId, confirm: projectId }, human);
  check(`the board and its rows are swept (${expectedDuties} duties)`, removed.removed.duties === expectedDuties, removed.removed);

  console.log(`\n${failures.length ? "✖" : "✔"} ${passed} passed, ${failures.length} failed`);
  if (failures.length) {
    for (const f of failures) console.log(`    ${f}`);
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(`\n✖ ${err.message}`);
  process.exit(1);
});
