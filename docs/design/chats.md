# Chats with agents

A person talks to an agent directly, outside any duty: asks how something works, what is on a
board, why a duty went the way it did, and has it file duties on any board they can reach. The
agent can explore the board's repository and the board itself, but every change to a project still
goes through a duty. Chats persist and are continued later. When what is built differs from what is
written here, change this file in the same commit.

## Decisions

| Question | Answer |
| --- | --- |
| Which agents | Any enabled agent option (agent · model · effort) of a machine the person can use: their own machines, and every machine linked to a board they own or are a member of. Nothing outside the machine's own enabled options. |
| Whose authority | The person's, limited to what a chat may do (below). Anything destructive is an approve card the person clicks in the console. |
| Repositories | Readable, for exploring. Not writable: a chat's own folder is the only place it writes. Changes to a project are duties. |

## What exists, and is reused

| What | Where |
| --- | --- |
| Continuing a conversation, for every agent | `runner.Job.SessionID` + `Resume` (Claude `--resume`, Codex `exec resume`, Cursor `--resume`) |
| Starting one session with its own prompt, MCP bridge, sandbox and secret mask | `Daemon.job`, `sessionSandbox`, `runner.For(...).Run` |
| A daemon's MCP bridge that knows who each session is, by its run token | `sessionFor` in `cli/internal/daemon/mcp.go` |
| Waking one machine | `publishMachine` (`functions/src/live.js`), `/machine/poll` for what a live event missed |
| A person's own live channel | `userChannel` / `/live/me` (`functions/src/notify.js`) |
| The board tools and their schemas, and the handlers behind them | `TOOLS` in `functions/src/mcp.js` |
| Board access for a person, checked against rows | `resolveProject` / `projectOfDuty` (`functions/src/identity.js`) |
| The write sandbox | `docs/design/session-sandbox.md` |

## Who may chat with what

`chatReach(uid, machine)` is the set of boards a chat on `machine` reaches for person `uid`:

- **The person's own machine:** every board they own or are a member of.
- **Someone else's machine:** the boards the person can access *and* the machine is linked to. Empty
  means the person may not use that machine at all.

Why the intersection: the chat's tools act as the person, and they run inside a process the
machine's owner controls. Limited to boards the machine already works, with only the tools below,
that process can do nothing the machine's own key cannot already do on those boards. A chat on your
own machine has nobody else in that position, so it reaches all of your boards.

Reads on a machine are open (session-sandbox.md, "Reads"): a chat on someone's machine can read what
its sessions can. That is no wider than a duty a member files today. The console says whose machine a
chat runs on and that its owner can see the conversation, because the agent keeps its transcript
there.

## Data

Both collections are written only by the function. The console reads them with
`owner_uid = $auth.uid` (backend/access.json).

`chats/<chat_id>`

| Field | |
| --- | --- |
| `owner_uid` | the person chatting |
| `machine_id`, `machine_name`, `machine_owner_uid` | where it runs |
| `option` | `{ agent, model, effort }`, one of the machine's enabled options |
| `title` | first message, clipped; renamable |
| `session` | the agent's conversation id, as the runner gave it |
| `status` | `idle` · `queued` · `running` |
| `turn_id`, `turn_at` | the turn in flight, and when it was queued or claimed |
| `last` | `{ role, text }` preview, clipped |
| `rev`, `rev_locks` | the revision guard (row-write.js); every status change goes through it |
| `created_at`, `updated_at` | |

`chat_messages/<ulid>`: `owner_uid`, `chat_id`, `role` (`user` · `agent` · `error` · `card`), `text`,
`seq` (its place in the chat, from the chat's `count`), `at`; `steer: true` on a message sent while a
turn ran; `card` on a card (below).

The chat row also keeps:

| Field | |
| --- | --- |
| `count` | messages so far |
| `stopping` | a stop was asked while the machine runs the turn |
| `turn_reach` | the boards the running turn reaches, worked out when the machine claims it |
| `last_user_seq`, `seen_seq` | the person's latest message, and the latest the agent has been shown: a claim shows the turn everything between them, as does `/machine/chat/steer` mid-turn |
| `open_cards` | proposal cards waiting for the person, at most 20 |
| `decisions` | what the person did with proposals since the last turn, handed to the next claim once |
| `focus_board` | the board a chat was started about (**Ask about this board**) |

### Files

A person attaches files to a message: chosen, pasted (a screenshot is named `pasted-<time>.png`) or
dropped on the composer. Each is uploaded as soon as it is added — `/chats/attach` reserves it and
answers a URL the browser PUTs the bytes to, as a duty's files are (attachments.js) — and the send
names them (`file_ids`, at most 10). Until then a file belongs to no chat (`chat_id: ""`), can be taken
back (`/chats/file/remove`), and is swept after a day if never sent.

`chat_files/<file_id>`: `owner_uid`, `chat_id`, `blob_id`, `name`, `content_type`, `size`, `created_at`.
The message keeps `files: [{ file_id, name, content_type, size }]`. Read through `/chats/file`, which
mints a short-lived URL for the owner; 200 files per chat, 50 MB each.

The machine fetches a turn's files (the claim and `/machine/chat/steer` carry a URL for each) into
`_chats/<chat_id>/files/`, and the prompt lists each one's path and `file_id`.

**Shared with a duty.** The chat's tools attach its files to a duty — `file_ids` on `duty_enqueue`, or
`chat_attach` — and so does the person, from a file in the transcript onto a duty the chat filed
(`/chats/file/attach`). The duty's attachment row points at the same object (`shared: true`), it is not
a copy. So an object is deleted only once nothing names it:

- Deleting a chat removes its `chat_files` rows and lets go of their objects; removing a shared
  attachment (or its duty, or its board) lets go of its object. Letting go is a `blob_gc/<blob_id>` row,
  due an hour later.
- The clock judges due rows: an object no `attachments` or `chat_files` row names is deleted; one still
  named is kept, and whatever names it lets go of it in its turn. The hour means a row being written as
  the other lets go — a file attached as its chat is deleted — is there by the time it is judged.
- A duty's own files, never shared, are deleted at once, as before.

### Cards

A card is a message the agent leaves through a tool rather than in its answer:

- `{ kind: "duty", duty_id, project_id }`, after `duty_enqueue`. The console shows the duty's live
  status (reading it as the person can, kept current from the board's channel). The duty keeps
  `chat_id`, and its page links back to the chat for the person who filed it.
- `{ kind: "propose", action, project_id, project_name, args, state }`, from `chat_propose`. Nothing
  runs until the person decides. `state` is `pending`, then `declined`, or `running` and then
  `approved` / `failed` (with `error`).

Indexes: `chats (owner_uid, updated_at desc)`; `chats (machine_id, status)`;
`chat_messages (owner_uid, chat_id, seq desc)`; `chat_writes (replaces)`, unique, for the revision guard.

Caps: 500 chats per person; 4,000 messages per chat; 16 KB per message from a person, 64 KB from an
agent.

## One turn

```
console  ──/chats/send──▶ function: message saved, chat queued (rev guard), publishMachine {t:"chat"}
daemon   ──/machine/chat/claim──▶ chat running; answers the new messages, session, option, boards
daemon   runs the agent in <projects root>/_chats/<chat_id>, resuming `session`
agent    ──MCP──▶ daemon bridge ──/chat/mcp──▶ function, as the person, chat tools only
daemon   ──/machine/chat/activity──▶ function publishes the line on the person's channel (nothing stored)
daemon   ──/machine/chat/reply──▶ agent message saved, chat idle, `session` kept
```

- One turn at a time per chat. A message sent while a turn is `queued` joins it. One sent while it is
  `running` steers it: the machine is told (`{t:"chat_steer"}`, and `steer` in the activity answer for a
  missed event), and the session reads it at its next step — Claude Code through `dutyboard hook` after
  any tool and before it stops (as live notes on a duty, `Job.Hook`), every agent in the reply to its
  next DutyBoard tool. A turn that ends before showing it is followed by one that answers it, unless
  the person stopped the turn.
- `/chats/delete` removes the chat and its messages and publishes `{t:"chat_deleted"}`: the machine
  stops a turn in flight and removes `_chats/<chat_id>` once the turn has ended.
- `/chats/stop` publishes `{t:"chat_stop"}`; the daemon cancels the session and replies with an error
  message saying it was stopped. A turn whose machine never answers (offline, killed) stops counting
  after 40 minutes: the chat reads as idle again and the next send starts a new turn.
- A daemon that missed the live event finds queued chats in `/machine/poll` (`chats: [chat_id]`).
- A machine offers chats only once it reports the readiness item `chats`; `/chats/agents` marks the
  others so the console can say to update them. A paused machine answers each turn that it is paused.
- At most two chat turns run on a machine at once, apart from its duty slots: a chat never takes a
  duty's place.
- The first message of a session is preceded by who the person is and which boards the chat reaches,
  the board it is about first. Every turn starts with the person's decisions on proposals since the
  last one, then their new messages. A resumed session gets only those.
- If resuming fails because the machine no longer has the conversation, the daemon starts a new session
  with the last 20 messages as the opening context.

## The chat's tools

Served by the function at `/chat/mcp` from the same `TOOLS` table and handlers as the board's MCP
server, with `ctx.caller` set to the person (a human caller, so every handler's own `resolveProject` /
`projectOfDuty` check applies) and `reach`, the turn's boards, which both checks also enforce: a board
outside it is refused, a duty on one reads as missing. Tools about a board take `project_id`; those about
a duty take its id. Arguments are cut to the fields the chat's schema names, so a hidden one (`agent_id`,
`spawned_by`) never reaches a handler. Duties and notes are filed as "<person> via chat". The daemon
calls it with the machine key and `x-dutyboard-chat: <chat_id>`; the function checks that the chat is
`running` on that machine.

| Kind | Tools |
| --- | --- |
| Find | `chat_boards` (the reachable boards: id, name, role, whether this machine has their repository and where) |
| Read | `duty_list`, `duty_get`, `duty_thread`, `duty_search`, `duty_attachments`, `note_list`, `board_memory`, `board_profile`, `board_rules`, `board_roster`, `duty_schedule_list` |
| Add | `duty_enqueue`, `note_add` (a note from the person, through the console's `createNote`) |
| Propose | `chat_propose`: `duty_cancel`, `duty_reopen`, `duty_update` (title, brief, priority), `duty_delete`, `schedule_create` / `_update` / `_delete`, `memory_write`. Checked when proposed (a board the chat reaches; the duty on it), kept to the action's own fields, and run on approval by the console's own handler as the person — their rights, not the chat's — on the card's board alone (`reach`). Approving takes the card off `open_cards` under the row's revision guard, so a card acts once. |

Instructions are short and live in one place (`CHAT_INSTRUCTIONS` in mcp.js): you are talking with a
person, read before answering, changes to a project are duties, file one only when asked, and give its
link.

## Where it runs

`<projects root>/_chats/<chat_id>`, made by the daemon: the only folder the chat writes, apart from the
agent's own state. The board's folders on this machine for the reachable boards are passed as
`AddDirs`, so the agent can read them.

| Machine | How writes are kept to the chat's folder |
| --- | --- |
| Sandbox on (Linux, session-sandbox.md) | The kernel: `Writable` is the chat folder only. Every agent, every tool, Bash included. |
| No sandbox, Claude Code | Permission mode `default` with read-only tools: `Read`, `Glob`, `Grep`, `WebFetch`, `WebSearch`, `TodoWrite`, the DutyBoard server, and `Bash` limited to reading commands (`git log/show/diff/status/grep/blame`, `ls`, `cat`, `head`, `tail`, `wc`, `find`, `rg`). |
| No sandbox, Codex | Its own sandbox, `read-only`, with approvals `never` so nothing asks its way out. |
| No sandbox, Cursor or Antigravity | Nothing enforces it, so these are offered only to the machine's owner. |

## Console

- **Chats** in the top navigation (`#/chats`, `#/chats/:chatId`): your conversations, newest first; the
  open one's transcript; a composer with the agent picker (machine · agent · model · effort) for a new
  chat. A chat keeps its agent; a different agent is a new chat.
- Replies arrive on your channel; while a turn runs, its latest activity line shows under the
  transcript.
- On someone else's machine, the chat says so: "Runs on Sam's machine *studio*. Its owner can read this
  conversation there."
- Cards in the transcript: a filed duty with its live status and link; a proposal with its fields,
  **Approve** (confirmed, then run as you) and **Decline**, and afterwards who decided and how it went.
- While the agent answers, the composer stays open: what you send steers it.
- **Attach**, paste or drop files on the composer; they upload at once and go with the message. Images
  show a preview; any file opens in a new tab, and can be attached to a duty the chat filed.
- **Ask about this board** on a board opens a new chat (`#/chats?board=<id>`) on the machines that
  reach it, about that board.
- Delete from the chat's header or from the list.

## Phases

1. Done. Collections, routes, the daemon's chat turns, the chat MCP server with read and add tools, the
   Chats page. Outsider and cross-tenant cases in `scripts/smoke.mjs` for every route.
2. Done. Approve cards (`chat_propose`, `/chats/approve`), cards for filed duties with their live
   status and links, a duty's link back to its chat, **Ask about this board**, steering a running turn,
   removing a deleted chat's folder. Files on messages, shared with duties, deleted when nothing names
   them.
3. Streaming partial replies; moving a chat to another machine; a machine owner's switch to refuse
   other people's chats.

## Gaps

- The agent's transcript lives on the machine. Deleting a chat deletes its rows, not the transcript
  on the machine (the agent's own state, which the daemon does not manage).
- A machine offline when a chat is deleted keeps its folder: nothing tells it later.
- The agent cannot attach a file it made itself; it attaches only the person's.
- An approval whose function run dies between taking the card and recording the outcome leaves the
  card `running`; the duty or schedule shows whether it happened.
- Codex, Cursor and Antigravity read steering only in their next DutyBoard tool's reply; one that calls
  none hears it in the follow-up turn.
- Activity lines are not stored: a tab opened mid-turn shows "working" without the last line until
  the next one arrives.
