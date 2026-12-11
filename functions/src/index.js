// DutyBoard — the whole server.
//
// One altengine function, deployed as `board`, so every route in the spec lives under
// the URL the console shows you:
//
//   https://<subdomain>-fn.altengine.app/board/duty/poll      (hosted)
//   http://127.0.0.1:9191/fn/<instance>/board/duty/poll       (altengine dev)
//
// The name is `board` and not `api` because the platform reserves `api` on a function
// host: the console's own SPA makes relative calls to /api/auth/*, so a tenant function
// answering there could be lured into serving them. A deploy named `api` is refused —
// hosted only, which is exactly the kind of difference the emulator will not show you.
//
// Why a function and not direct datastore access from the browser: every transition
// here writes more than one collection at once — claiming a duty touches the duty and
// the agent row together, an interrupt moves a parent to `blocked` while creating its
// child — and row-level rules scope to one collection per request. That work is
// structurally unreachable from an end-user token, which is exactly what functions are
// for. The console reads the board directly (row rules, live over a channel) and posts
// every change back through here.

import { liveMe, notifySettings, pushKey, pushSubscribe, pushTest, pushUnsubscribe } from "./notify.js";
import { readReports, sweepStaleUnread } from "./reports.js";
import { HttpError, badRequest, errorResponse, json, readJson, forbidden, notFound, str } from "./http.js";
import { makeStore } from "./store.js";
import { identify } from "./identity.js";
import { makePublisher, liveToken } from "./live.js";
import { noteTokenUse, createToken, listTokens, revokeToken, updateToken } from "./tokens.js";
import { setWebhook, testWebhook, withWebhooks } from "./webhooks.js";
import { openBoard, createProject, listProjects, listRunners, listUpcoming, listRosters, liveBoards, renameProject, deleteProject } from "./projects.js";
import { attachToDuty, listAttachments, deleteAttachment, sweepReleasedBlobs } from "./attachments.js";
import {
  listDuties, listNotes, moveNote, createNote, addAgentNote, processNote, clearNoteSuggestions, suggestDuty,
  pollDuties,
  claimDuty,
  enqueueDuty,
  setDutyBlocker,
  checkpointDuty,
  completeDuty,
  failDuty,
  quietDuty,
  deployWaitDuty,
  deployReportDuty,
  fenceDuty,
  stackDuty,
  listDeliveryChildren,
  waitDeliveryChildren,
  excludeDeliveryChild,
  deliveryOperation,
  newNotes,
  resolveDuty,
  reopenDuty,
  updateDuty,
  deleteDuty,
  sweepDutyDeletions,
  sweepExpiredDuties,
  wakeStalledDeploys,
  sweepOldFinishes,
  listThread,
  getDuty,
  listChanges,
  cancelDuty,
  handoffDuty,
  reportUsage,
  sweepOldRoleEvents,
  runDueNoteReviews,
  sweepNoteCleanups,
} from "./duties.js";
import { getRoster, setRoster, acceptRoster, submitRoster, draftRoster, retroRoster } from "./roster.js";
import { getMemory, writeMemory, memoryHistory } from "./memory.js";
import { handleMcp, callLinkedBoard } from "./mcp.js";
import { chatAgents, sendChat, stopChat, switchChat, knownChats, shareChatFile, approveCard, attachChatFile, chatFileUrl, removeChatFile, attachFileToDuty, sweepStagedChatFiles, renameChat, deleteChat, claimChat, chatActivity, steerChat, replyChat, chatCaller } from "./chats.js";
import { addMember, listMembers, removeMember, setMemberAgents, syncAccess } from "./members.js";
import { reindexBoard, searchConfigured, searchDuties } from "./searching.js";
import { getProfile, updateProfile, proposeProfile, getRules, setRules, acceptRules, submitRules } from "./profile.js";
import {
  startPairing,
  pollPairing,
  lookupPairing,
  approvePairing,
  denyPairing,
  listMachines,
  updateMachine,
  revokeMachine,
  unlinkMachineByPerson, retryMachine,
  boardRunners,
  machineMe,
  machineBoards,
  createMachineBoard,
  linkMachine,
  unlinkMachine,
  reportState,
  reportReadiness,
  getRequest,
  requestInput,
  pollMachine,
  machineLive,
  requestSetup,
  reportRequest,
  noteMachineUse,
} from "./machines.js";
import { createSchedule, deleteSchedule, listSchedules, scheduleHistory, syncScheduleZones, tickAllSchedules, updateSchedule } from "./schedules.js";
import { meterRun } from "./budget.js";
import { setBoardAccess, removeBoardAccess, listBoardAccess, linkedBoards } from "./board-access.js";
import { VERSION } from "./version.js";
import { releaseStatus } from "./release.js";
import { BOARD_LOCKS } from "./board-write.js";
import { NOTE_LOCKS } from "./note-write.js";
import { DUTY_LOCKS, sweepDutyLocks } from "./duty-write.js";



/** Instance names are configuration, not constants: the same bundle serves a hosted
 *  deployment and a local emulator whose instances are named differently.
 *
 *  The provisioner writes them into the code it deploys (`__DUTYBOARD_INSTANCES__`, a line in
 *  front of the bundle), because they are the names it granted this function and nothing else
 *  can work. Not as secrets: hosted, secrets are only written from a signed-in altengine
 *  console, never with an API key, so a deployment not named `dutyboard` came up unable to find
 *  its own auth instance and answered every signed-in call with "internal error". `env`
 *  secrets still apply to a bundle deployed by hand, which carries no such line. */
const DEPLOYED = globalThis.__DUTYBOARD_INSTANCES__ || {};

function configure(env) {
  return {
    datastoreInstance: DEPLOYED.datastore || env.DUTYBOARD_DATASTORE || "dutyboard",
    datastoreNamespace: env.DUTYBOARD_NAMESPACE || "",
    authInstance: DEPLOYED.auth || env.DUTYBOARD_AUTH || "dutyboard-auth",
    channelInstance: DEPLOYED.channel || env.DUTYBOARD_CHANNEL || "dutyboard-live",
    blobInstance: DEPLOYED.blob || env.DUTYBOARD_BLOB || "dutyboard-files",
    searchInstance: DEPLOYED.search || env.DUTYBOARD_SEARCH || "dutyboard-search",
    // Where the webhooks queue lives. Usually not set here: the provisioner records it with the
    // deployment (settings/webhooks), for the same reason it records the console's address.
    tasksInstance: env.DUTYBOARD_TASKS || "",
    // Where the console is served, for a daemon that has just started pairing and needs to tell a
    // person where to approve it. The function cannot work this out: the console is a static site
    // anywhere, and this is only ever called by the thing it serves.
    consoleUrl: env.DUTYBOARD_CONSOLE_URL || "",
    // The app this deployment is in altengine, when it was deployed from DutyBoard's manifest — the
    // name an upgrade link gives, so it updates this deployment and not a new one. Empty for one the
    // provisioner made.
    app: env.DUTYBOARD_APP || "",
  };
}

// Handlers are (ctx, body) -> JSON-serialisable result. Anything they throw that is an
// HttpError becomes that status; anything else is a 500 with the request id.
const ROUTES = {
  "/board/access/set": setBoardAccess,
  "/board/access/remove": removeBoardAccess,
  "/board/access/list": listBoardAccess,
  "/board/links": linkedBoards,
  "/board/call": callLinkedBoard,
  "/duty/list": listDuties,
  "/note/list": listNotes,
  "/note/move": moveNote,
  "/note/create": createNote,
  "/note/add": addAgentNote,
  "/note/process": processNote,
  "/note/clear": clearNoteSuggestions,
  "/duty/suggest": suggestDuty,
  "/duty/poll": pollDuties,
  "/duty/claim": claimDuty,
  "/duty/enqueue": enqueueDuty,
  "/duty/checkpoint": checkpointDuty,
  "/duty/blocker": setDutyBlocker,
  "/duty/complete": completeDuty,
  "/duty/fail": failDuty,
  "/duty/quiet": quietDuty,
  // The machine a duty waits on for its deploy, holding and waking it. REST only, never MCP tools: a
  // session must not be able to park its own duty past its deploy. Named apart from the routes they
  // replaced (`/duty/deploying`, `/duty/deployed`, never released to a machine), so a machine that asks
  // an older function gets a 404 and holds nothing there (docs/design/post-deploy-wait.md).
  "/duty/deploy-wait": deployWaitDuty,
  "/duty/deploy-report": deployReportDuty,
  // The machine raising a duty's landing fence before it lands after a complete it is unsure of, so that
  // complete cannot finish the duty late (docs/design/post-deploy-wait.md). REST only, as the two above.
  "/duty/fence": fenceDuty,
  // The machine recording that a duty's work builds on another duty's open pull request
  // (docs/design/stacked-prs.md). REST only, as the three above: the machine checks the pull request first.
  "/duty/stack": stackDuty,
  "/duty/children": listDeliveryChildren,
  "/duty/wait-children": waitDeliveryChildren,
  "/duty/child-exclude": excludeDeliveryChild,
  "/duty/delivery/prepare": (ctx, body) => deliveryOperation(ctx, body, "prepare"),
  "/duty/delivery/begin": (ctx, body) => deliveryOperation(ctx, body, "begin"),
  "/duty/delivery/ack": (ctx, body) => deliveryOperation(ctx, body, "ack"),
  "/duty/delivery/abort": (ctx, body) => deliveryOperation(ctx, body, "abort"),
  "/duty/delivery/seal": (ctx, body) => deliveryOperation(ctx, body, "seal"),
  "/duty/delivery/unseal": (ctx, body) => deliveryOperation(ctx, body, "unseal"),
  "/duty/delivery/result": (ctx, body) => deliveryOperation(ctx, body, "result"),
  "/duty/delivery/abandon": (ctx, body) => deliveryOperation(ctx, body, "abandon"),
  "/duty/notes": newNotes,
  "/duty/resolve": resolveDuty,
  "/duty/reopen": reopenDuty,
  "/duty/update": updateDuty,
  "/duty/delete": deleteDuty,
  "/duty/thread": listThread,
  "/duty/get": getDuty,
  "/duty/changes": listChanges,
  "/duty/cancel": cancelDuty,
  "/duty/handoff": handoffDuty,
  "/duty/usage": reportUsage,
  "/duty/search": searchDuties,
  "/duty/attach": attachToDuty,
  "/duty/attachments": listAttachments,
  "/duty/attachment/delete": deleteAttachment,
  "/board/open": openBoard,
  "/board/reindex": reindexBoard,
  "/board/members/list": listMembers,
  "/board/members/add": addMember,
  "/board/members/remove": removeMember,
  "/board/members/agents": setMemberAgents,
  "/board/profile": getProfile,
  "/board/runners": boardRunners,
  "/board/profile/propose": proposeProfile,
  "/board/rules": getRules,
  "/board/rules/set": setRules,
  "/board/rules/accept": acceptRules,
  "/board/rules/submit": submitRules,
  "/board/roster": getRoster,
  "/board/roster/set": setRoster,
  "/board/roster/accept": acceptRoster,
  "/board/roster/submit": submitRoster,
  "/board/roster/draft": draftRoster,
  "/board/roster/retro": retroRoster,
  "/board/memory": getMemory,
  "/board/memory/write": writeMemory,
  "/board/memory/history": memoryHistory,
  "/schedules/list": listSchedules,
  "/schedules/create": createSchedule,
  "/schedules/update": updateSchedule,
  "/schedules/delete": deleteSchedule,
  "/schedules/sync": syncScheduleZones,
  "/schedules/history": scheduleHistory,
  "/me/access": syncAccess,
  "/projects/create": createProject,
  "/projects/list": listProjects,
  "/projects/runners": listRunners,
  "/projects/upcoming": listUpcoming,
  "/projects/rosters": listRosters,
  "/projects/rename": renameProject,
  "/projects/delete": deleteProject,
  "/projects/profile": updateProfile,
  "/tokens/mint": createToken,
  "/tokens/list": listTokens,
  "/tokens/revoke": revokeToken,
  "/tokens/update": updateToken,
  "/tokens/webhook": setWebhook,
  "/tokens/webhook/test": testWebhook,
  "/live/token": liveToken,
  "/live/me": liveMe,
  "/live/boards": liveBoards,
  "/push/key": pushKey,
  "/push/subscribe": pushSubscribe,
  "/push/unsubscribe": pushUnsubscribe,
  "/push/test": pushTest,
  "/reports/read": readReports,
  "/notify/settings": notifySettings,
  "/connect/lookup": lookupPairing,
  "/connect/approve": approvePairing,
  "/connect/deny": denyPairing,
  "/machines/list": listMachines,
  "/machines/update": updateMachine,
  "/machines/revoke": revokeMachine,
  "/machines/unlink": unlinkMachineByPerson,
  "/machines/retry": retryMachine,
  "/machine/me": machineMe,
  "/machine/boards": machineBoards,
  "/machine/boards/create": createMachineBoard,
  "/machine/link": linkMachine,
  "/machine/unlink": unlinkMachine,
  "/machine/state": reportState,
  "/machine/readiness": reportReadiness,
  "/machine/poll": pollMachine,
  "/machine/live": machineLive,
  "/machine/request": requestSetup,
  "/machine/request/report": reportRequest,
  "/machine/request/get": getRequest,
  "/machine/request/input": requestInput,
  // Chats (docs/design/chats.md): a person's, then the machine's side of a turn. A chat's own tools are
  // at /chat/mcp, below.
  "/chats/agents": chatAgents,
  "/chats/send": sendChat,
  "/chats/stop": stopChat,
  "/chats/rename": renameChat,
  "/chats/delete": deleteChat,
  "/chats/approve": approveCard,
  "/chats/switch": switchChat,
  "/chats/attach": attachChatFile,
  "/chats/file": chatFileUrl,
  "/chats/file/remove": removeChatFile,
  "/chats/file/attach": attachFileToDuty,
  "/machine/chat/claim": claimChat,
  "/machine/chat/activity": chatActivity,
  "/machine/chat/steer": steerChat,
  "/machine/chat/reply": replyChat,
  "/machine/chats/known": knownChats,
  "/machine/chat/share": shareChatFile,
};

/**
 * All a `submit` token may call: file a duty, follow the ones it filed, give them their files, and
 * see where it can send them. Checked here, once, rather than in each handler — a route added
 * later is closed to it until someone decides otherwise. Its MCP tools are the same set (mcp.js).
 */
const SUBMIT_ROUTES = new Set([
  "/duty/enqueue",
  "/duty/get",
  "/duty/changes",
  "/duty/cancel",
  "/duty/thread",
  "/duty/attach",
  "/duty/attachments",
  "/board/runners",
]);

/**
 * The two routes that take no credential, because the thing calling them does not have one yet: a
 * daemon starting a pairing, and the same daemon asking whether it has been approved. The device
 * code it holds is the credential for the second.
 */
const PUBLIC_ROUTES = {
  "/connect/start": startPairing,
  "/connect/poll": pollPairing,
};

/**
 * Every path this function answers, exported so a test can be DERIVED from the real table
 * rather than from a list someone has to remember to update.
 *
 * The cross-tenant matrix in scripts/smoke.mjs reads this: a route added without an entry
 * there fails the suite. That is not hypothetical caution — `/duty/thread` shipped with no
 * ownership check at all and was found by hand, months later, because nothing forced the
 * question to be asked for each new endpoint.
 */
export const ROUTE_PATHS = [...Object.keys(ROUTES), ...Object.keys(PUBLIC_ROUTES), "/chat/mcp"];

/**
 * Bodies big enough to carry an inline attachment, for the two doors that can receive one.
 *
 * Everything else is held to the default in http.js, which is small on purpose: no other
 * endpoint has a field that could legitimately be megabytes, and `request.text()` buffers
 * whatever arrives before any per-field cap can look at it.
 */
/** Comfortably above base64 of MAX_INLINE_BYTES (2MB raw ≈ 2.7MB encoded), so an oversized
 *  inline upload is refused by the attachment limit — which says to use the upload_url and
 *  how big that path takes — rather than by a body limit, which says only "too big". */
const ATTACH_BODY_BYTES = 4 * 1024 * 1024;

/**
 * The path below this function, in both deployments.
 *
 * Hosted, the function name is the first segment (`/board/duty/poll`). Locally there are
 * no per-instance subdomains, so it is `/fn/<instance>/board/duty/poll`. The name itself
 * comes from `x-ae-fn`, so this keeps working whatever the function is deployed as —
 * reading the path off the request rather than assuming a prefix is what makes one
 * bundle work in both.
 */
function routePath(url, fnName) {
  const parts = url.pathname.split("/").filter(Boolean);
  if (parts[0] === "fn" && parts.length >= 3) return "/" + parts.slice(3).join("/");
  if (fnName && parts[0] === fnName) return "/" + parts.slice(1).join("/");
  return "/" + parts.join("/");
}

/**
 * Which agent is calling, when the call itself does not say.
 *
 * An MCP client sends the same tool arguments the model produced, and making the model
 * remember its own agent id on every call is a reliable way to get three different ones.
 * So the connection can carry it: `?agent=alpha` in the server URL, an
 * `x-dutyboard-agent` header, or a default recorded on the token itself.
 */
function defaultAgentId(url, request, caller) {
  return (
    url.searchParams.get("agent") ||
    request.headers.get("x-dutyboard-agent") ||
    (caller.kind === "agent" ? caller.defaultAgentId : "") ||
    ""
  );
}

/**
 * Where the provisioner published this deployment's console, as it recorded it in the datastore
 * (`settings/deployment`). Not a function secret: hosted, secrets are only written from a signed-in
 * altengine console, and the provisioner holds an API key. Browsers cannot read the row — the
 * access rules name no `settings` collection. Memoised per isolate once found, like the index
 * checks below; a miss is asked again, since the provisioner writes it after deploying this code.
 */
let consoleUrlMemo = null;
async function recordedConsoleUrl(store) {
  if (consoleUrlMemo) return consoleUrlMemo;
  try {
    const doc = await store.get("settings", "deployment");
    const url = doc && (doc.data?.console_url || doc.console_url);
    if (typeof url === "string" && /^https?:\/\//.test(url)) consoleUrlMemo = url;
  } catch {
    // No row, or no datastore yet: the answer is "not recorded", not an unhealthy function.
  }
  return consoleUrlMemo;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const requestId = request.headers.get("x-ae-request-id") || "";
    const path = routePath(url, request.headers.get("x-ae-fn"));

    // The platform's own clock, and the only caller that arrives with no credential and is
    // believed: `x-ae-trigger` is stripped from every ordinary request before a function sees
    // it, so it cannot be forged from outside. This is what makes recurring duties appear
    // without anybody's machine being awake.
    //
    // FIRST, before any route: a scheduled run is addressed to the function itself, which reads as
    // `/` — the health check's path. Checked after it, every run was answered as a health check, and
    // only machines' polls ever filed recurring duties.
    if (request.headers.get("x-ae-trigger") === "cron") {
      try {
        const cfg = configure(env);
        // Every call this run makes to the platform's services is counted (budget.js): the sweeps after
        // the schedules take only what the run can still afford, piece by piece, and leave the rest
        // for the next run, rather than being stopped half way by the platform.
        const run = meterRun(env);
        const ctx = { env: run.env, cfg, store: makeStore(run.env, cfg.datastoreInstance, cfg.datastoreNamespace), budget: run.budget };
        ctx.publish = withWebhooks(ctx, makePublisher(run.env, cfg, "cron"));
        const at = Date.now();
        const ran = await tickAllSchedules(ctx, at);
        if (ran.filed || ran.skipped) console.log(`schedules: filed ${ran.filed}, skipped ${ran.skipped}`);
        // Boards whose owner asked for their notes to be reviewed on a clock. After the schedules, and
        // never able to stop them: both share this run's calls.
        const reviews = await runDueNoteReviews(ctx, { now: at }).catch((err) => {
          console.log("note reviews:", err && err.message);
          return { filed: 0 };
        });
        if (reviews.filed) console.log(`notes: started ${reviews.filed} automatic reviews`);
        // Duties waiting for a deploy whose machine never reported it. Before the removals below: this is
        // work in flight, held up, and those are finished work that can wait another minute.
        const woken = await wakeStalledDeploys(ctx, at).catch((err) => {
          console.log("waking stalled deploys:", err && err.message);
          return 0;
        });
        if (woken) console.log(`duties: woke ${woken} whose deploy was not reported`);
        await sweepDutyLocks(ctx, at).catch((err) => console.log("forgetting old duty revisions:", err && err.message));
        await sweepDutyDeletions(ctx, at).catch((err) => console.log("resuming duty deletions:", err && err.message));
        // And finished duties whose time on the board is up. Never able to stop the schedules above.
        const expired = await sweepExpiredDuties(ctx, at).catch((err) => {
          console.log("expiring duties:", err && err.message);
          return 0;
        });
        if (expired) console.log(`duties: removed ${expired} expired`);
        // The boards page counts a fortnight of finishes; these are the ones past what it keeps.
        await sweepOldFinishes(ctx, at).catch((err) => console.log("forgetting old finishes:", err && err.message));
        await sweepOldRoleEvents(ctx, at).catch((err) => console.log("forgetting old role events:", err && err.message));
        // And unread rows for reports nobody opened in all that time.
        await sweepStaleUnread(ctx, at).catch((err) => console.log("forgetting old unread reports:", err && err.message));
        // Last, with what the run has left: notes whose work is done that a finish left for later. Each
        // waits in note_cleanups until a run has the calls to judge it.
        const notesRemoved = await sweepNoteCleanups(ctx, at).catch((err) => {
          console.log("removing notes whose work is done:", err && err.message);
          return 0;
        });
        if (notesRemoved) console.log(`notes: removed ${notesRemoved} whose work is done`);
        // Files let go of — a chat deleted, a shared attachment removed — deleted once nothing names them.
        await sweepStagedChatFiles(ctx, at).catch((err) => console.log("forgetting unsent chat files:", err && err.message));
        const filesDeleted = await sweepReleasedBlobs(ctx, at).catch((err) => {
          console.log("deleting released files:", err && err.message);
          return 0;
        });
        if (filesDeleted) console.log(`files: deleted ${filesDeleted} nothing names any more`);
        return json({ ok: true, ...ran, woken, expired, note_reviews: reviews.filed, notes_removed: notesRemoved, calls: run.budget.used(), at });
      } catch (err) {
        console.log("scheduled run:", err && err.message);
        return json({ ok: false }, 500);
      }
    }

    // Unauthenticated, so a deploy can be checked before any credential exists.
    if (path === "/health" || path === "/") {
      // Capabilities, not configuration: whether attachments work here is decided by the
      // deploy (a blob grant and an instance name), and it is the one thing about this
      // function a console cannot find out by looking at itself — the browser never names
      // the blob instance, it only ever asks this function for an upload URL. The name is
      // deliberately not reported; whether it exists is the useful half.
      const cfg = configure(env);
      // Memoised per isolate (see store.ensureUniqueIndex), so a monitor polling this every
      // minute costs one datastore call per cold start and nothing after.
      const health = makeStore(env, cfg.datastoreInstance, cfg.datastoreNamespace);
      return json({
        ok: true,
        service: "dutyboard",
        version: VERSION,
        // The MCP path, relative to this function — the prefix in front of it depends on
        // where it is deployed, which is exactly what routePath above exists to absorb.
        mcp: "/mcp",
        attachments: !!(env.blob && cfg.blobInstance),
        // Whether finished work is findable. Optional like the others: a board without it
        // works, it just cannot answer "have we done this before".
        search: !!(env.search && cfg.searchInstance),
        // Whether a `dutyboard` daemon can pair with this deployment, and where to send the person
        // who approves it.
        machines: true,
        console_url: cfg.consoleUrl || (await recordedConsoleUrl(health)),
        app: cfg.app || null,
        // Whether the constraint that stops two agents holding one duty is actually in
        // place. It is created on demand, so it can fail — and a mutex that is silently
        // absent is worse than one nobody claimed to have.
        single_holder: await Promise.all([
          health.ensureUniqueIndex("agents", ["active_duty_id"]),
          health.ensureUniqueIndex("duties", ["holder"]),
        ])
          .then((r) => r.every(Boolean))
          .catch(() => false),
        // And the one that stops two writes of a board's row from undoing each other (board-write.js).
        board_writes: await health.ensureUniqueIndex(BOARD_LOCKS, ["replaces"]).catch(() => false),
        // And the same for a note's row (note-write.js).
        note_writes: await health.ensureUniqueIndex(NOTE_LOCKS, ["replaces"]).catch(() => false),
        duty_writes: await health.ensureUniqueIndex(DUTY_LOCKS, ["replaces"]).catch(() => false),
      });
    }

    // Unauthenticated like /health: whether a newer DutyBoard is out, for the console's update notice.
    if (path === "/release") {
      return json(await releaseStatus(env, configure(env)));
    }

    try {
      const cfg = configure(env);
      // Metered like the clock's run, from the first call: what a request does after answering for
      // itself — the notes a finish lets go — takes only what the request can still afford.
      const run = meterRun(env);
      const store = makeStore(run.env, cfg.datastoreInstance, cfg.datastoreNamespace);

      const open = PUBLIC_ROUTES[path];
      if (open) {
        if (request.method !== "POST") throw new HttpError(405, "METHOD_NOT_ALLOWED", `use POST for '${path}'`);
        return json(await open({ env: run.env, cfg, store, budget: run.budget, caller: { kind: "anonymous" }, requestId }, await readJson(request)));
      }

      const caller = await identify(request, run.env, cfg, store);
      if (caller.scope === "submit" && path !== "/mcp" && !SUBMIT_ROUTES.has(path)) {
        throw forbidden("this token files duties and follows the ones it filed — it cannot call this");
      }
      const ctx = {
        env: run.env,
        cfg,
        store,
        budget: run.budget,
        caller,
        requestId,
        defaultAgentId: defaultAgentId(url, request, caller),
        // The `dutyboard` release making this call, when a machine makes it.
        clientVersion: str(request.headers.get("x-dutyboard-version") || "", "version", { max: 40 }),
        // What the `dutyboard` making this call says it guards for its sessions, on this request: a
        // header only its own transport sets, never anything a session wrote (see `linksDuties`).
        clientGuards: (request.headers.get("x-dutyboard-guards") || "").slice(0, 200).split(",").map((name) => name.trim()).filter(Boolean),
      };
      ctx.publish = withWebhooks(ctx, makePublisher(run.env, cfg, request.headers.get("x-dutyboard-origin") || ""));
      // Fire-and-forget in spirit; awaited because a function has no waitUntil. It
      // writes at most once a minute per token, so it is not on the hot path.
      await noteTokenUse(ctx, caller);
      await noteMachineUse(ctx, caller, ctx.clientVersion);

      if (path === "/mcp") return await handleMcp(ctx, request, ATTACH_BODY_BYTES);
      // A chat's tools: the machine running its turn calls them, and they act as the chat's person
      // (chats.js `chatCaller`), with the chat's tool set only (mcp.js).
      if (path === "/chat/mcp") {
        ctx.caller = await chatCaller(ctx, request.headers.get("x-dutyboard-chat"));
        ctx.defaultAgentId = "";
        return await handleMcp(ctx, request);
      }

      const handler = ROUTES[path];
      if (!handler) throw notFound(`no route '${path}' — see /health`);
      if (request.method !== "POST") {
        throw new HttpError(405, "METHOD_NOT_ALLOWED", `use POST for '${path}'`);
      }

      const body = await readJson(request, (path === "/duty/attach" || path === "/board/call") ? { max: ATTACH_BODY_BYTES } : undefined);
      if (!body || typeof body !== "object" || Array.isArray(body)) throw badRequest("body must be a JSON object");
      // A `project_id` in the query string is a convenience for curl and for the
      // console's own links; the body wins where both are present.
      if (!body.project_id && url.searchParams.get("project_id")) {
        body.project_id = str(url.searchParams.get("project_id"), "project_id", { max: 60 });
      }
      return json(await handler(ctx, body));
    } catch (err) {
      if (!(err instanceof HttpError)) {
        console.log("unhandled:", request.method, path, err && (err.stack || err.message));
      }
      return errorResponse(err, requestId);
    }
  },
};
