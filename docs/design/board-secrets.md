# Board secrets, and a readable secrets UI

Design for duty `duty_01M8SQF9GKDSDMK1SMNJ4SMQ5S`. It is built by six duties, listed under
[The pieces](#the-pieces). When what is built differs from what is written here, change this file in
the same commit.

## Goal

1. **A secrets UI a person can read at a glance.** Every secret shows whether a machine has its
   value (green) or not (red). Naming a secret and giving it a value happen in one place.
2. **Board secrets.** An owner names a credential on a board and gives its value in the console. A
   session working that board can use it for any command, without the value entering what the model
   reads, the session log, the board, or a commit. Today only MCP servers get secrets, so other
   credentials sit in files the agents read.

Out of scope: secrets for interactive sessions a person starts in a linked folder; a proxy that adds
credentials to HTTP requests so a session never holds them; sharing one value between boards;
keeping values on the server.

## What exists, and is reused

| What | Where |
| --- | --- |
| A machine's P-256 sealing key; the console encrypts to it and only the machine can open it | `cli/internal/seal/seal.go`, `app/src/lib/seal.js` |
| Carrying a sealed envelope to one machine: `POST /machine/request` `kind: "mcp_secrets"`, owner of the machine only | `requestSecrets` in `functions/src/machines.js`, `workSecrets` in `cli/internal/daemon/secrets.go` |
| Values in the OS keyring, or `credentials.json` (0600) where there is none | `cli/internal/state/secrets.go` |
| Names declared in the board profile, values never there | `mcpServer` in `functions/src/profile.js` |
| A machine saying which names it has and lacks, never a value | `mcpSecretsItem` in `cli/internal/readiness/readiness.go`, `reportReadiness` |
| The session's bridge to the daemon, keyed by `DUTYBOARD_RUN_TOKEN` | `cli/internal/localmcp/localmcp.go`, `cli/internal/daemon/mcp.go` |
| `dutyboard hook` and `dutyboard mcp` as subcommands a session runs | `cli/internal/app/app.go` |

Board secrets follow the MCP-secret model exactly: **names on the board, values on machines, sealed in
between.** Nothing new is invented for storage or transport.

## Threat model

Protected against:

- **Accidental disclosure by a session**: a value in command output the model reads (and so in the
  agent's own transcript and at its provider), in the session event log under `logs/` and the copy
  attached to a duty, in the run's live status line, in anything the session writes to the board
  (thread, outcome, briefs, notes, memory, attachments), in a commit or a pushed snapshot, in the
  daemon's log, or on a command line (`ps`).
- **Other boards**: a session gets only the secrets of the board its run token belongs to.
- **The server**: the function, its datastore and its backups hold ciphertext briefly and never a
  value. Other members of a board see names and notes only.

Not protected against, and said plainly in the console and README:

- **A session that sets out to leak.** Anything a session may use it can misuse; a prompt-injected
  agent can send a token anywhere the command it runs can. Masking is for accidents. The answer is
  narrow, revocable tokens, one board each.
- **This OS user's own processes.** Sessions run as the user the daemon runs as, so they can read
  `credentials.json` or ask the keyring, exactly as `localmcp.go` already says of the machine key.
- **Bytes the daemon never sees**: a file a session uploads straight to a signed URL
  (`duty_attach` with `size`), or anything it sends over the network itself.

## How a session uses a secret

### The choice

| Approach | Where the value ends up | Verdict |
| --- | --- | --- |
| A. In the whole session's environment | Every process the agent starts, MCP servers and third-party tools included. `env`, a debug dump or a crash trace puts it in front of the model. Nothing sits between a command's output and the model, so it cannot be masked. | Rejected |
| B. An MCP tool that answers the value | In the model's context by construction, and in every transcript. | Rejected |
| C. **A wrapper that injects at exec time and masks the output** | In the environment of the one command that needs it. Its output passes through the wrapper before the agent reads it. | **Chosen** |
| D. An MCP tool where the daemon runs the command | As C, but the command runs outside the agent's sandbox and permission mode, which a read-only session must not be able to do. | Rejected |

C is backed by masks at every point where the daemon handles session text
([Backstops](#backstops-in-the-daemon)), because a wrapper only covers commands run through it.

### `dutyboard with-secrets`

```
dutyboard with-secrets NAME [NAME…] -- command [args…]
```

- Works only in a session the daemon started: it needs `DUTYBOARD_RUN_TOKEN`. Anywhere else it
  exits 2 saying so.
- Asks the daemon over the loopback bridge, at the address the session is given in
  `DUTYBOARD_BRIDGE` (`localmcp.DialSession`), with a new op, `secrets`:
  request `{ op: "secrets", run_token, names }`, reply `{ secrets: [{ name, as, value }], mask: [{ label, value }], dir }`
  (`dir` only when a `file` secret is given). A daemon that has not answered within 30 seconds is
  given up on: exit 2, "the dutyboard daemon did not answer within 30s".
- The run token is the request's only credential: no session is told the daemon's home, where the
  bridge's own secret is kept, and `notes` (`dutyboard hook`) and `secrets` are the only ops the
  bridge answers without that secret. An address that is not on the loopback is refused before
  anything is sent. A session an older daemon started has no `DUTYBOARD_BRIDGE` and is connected
  through `DUTYBOARD_HOME` (`localmcp.Dial`), as before.
- The daemon (`Handler.Secrets`) resolves the run from the token and answers only when: the run is
  live; its kind is `work` or `setup` (a note review, rules, roster or retro session is refused);
  every name is declared in **that board's** `profile.secrets`; every name has a value on this
  machine. A refusal names the names, never a value. Each grant writes one line to the daemon log:
  board, duty title, names.
- `mask` is every secret value of the board (board secrets and MCP-server secrets), so output is
  masked for all of them, not only the ones injected. They come from `boardSecretValues` in
  `cli/internal/daemon/secrets.go`, built in piece 3: a board secret labelled by its name, an MCP
  secret by `server/NAME`, and only names the board declares now.
- The command is started directly, not through a shell, with the session's environment plus one
  variable per name. `as: "env"`: the value. `as: "file"`: the path of a 0600 file holding the
  value, in a folder of its own the wrapper makes with `os.MkdirTemp` inside `dir`. A name the
  daemon answers that no board secret could have (a path, `LD_PRELOAD`) is refused, exit 2.
- `dir` is the session's folder for file secrets, `run/secrets/<random>` under the daemon's home,
  0700: made when a session that may be given secrets starts on a board that declares any, and
  given to a sandboxed agent as writable (Codex's writable roots). The daemon removes it when the
  run ends and sweeps `run/secrets` when it starts, so a wrapper killed outright (SIGKILL, Windows
  `taskkill`) leaves nothing past its session.
- The wrapper removes its own folder when the command ends, and first thing on SIGINT, SIGTERM,
  SIGHUP, SIGQUIT or SIGPIPE (Unix), before passing the signal on; a removal that fails (a file the
  command still holds open on Windows) is tried again when the command ends. SIGPIPE is what the
  wrapper gets when what reads its output goes away (`… | head -1`): the command is sent SIGPIPE, as
  the closed pipe would have ended it, and neither is left running.
- A signal that comes before the command has started — while the daemon is asked, or the files
  written — ends the wrapper there, 128 + the signal's number, with nothing started or left.
- stdout and stderr pass through the masker; stdin is passed through; the exit code is the
  command's (128 + the signal's number for one a signal ended, as a shell says it). The child
  inherits the session's mark and stays in the session's process group, so stopping the session
  still stops it (it may be told twice). On Windows nothing is forwarded: a console event reaches
  the child itself, and a stopped session is ended with `taskkill /T`; the daemon then removes the
  files.
- The wrapper's own refusals exit 2 (no token, bad arguments, a refused name, no daemon, no
  answer); a command it cannot find, or a path that does not exist, exits 127, one it cannot start
  126. Output something the command left running in the background still holds is waited for 5
  seconds after it exits.
- It never accepts or prints a value, and never puts one on a command line.
- The mask's label for the run token is `DUTYBOARD_RUN_TOKEN`. A rules, roster or retro session is
  refused like a note review; a duty with no kind (an older board's) counts as work.

What the agent types: `dutyboard with-secrets NPM_TOKEN -- npm publish`, or, to use the variable
inside a command line, single quotes so the session's own shell does not expand it:
`dutyboard with-secrets API_KEY -- sh -c 'curl -H "Authorization: Bearer $API_KEY" https://…'`.
The session prompt gives the binary's absolute path (`d.exe`), as `Job.Hook` already does.

### Masking (`cli/internal/redact`, new, standard library only)

- `redact.New([]Entry{Label, Value})`. Values shorter than 8 characters are ignored (they cannot be
  told from ordinary text; board secrets may not be that short).
- For each value these forms are matched: the value itself; its JSON-string-escaped form (as
  JavaScript, Python with `\u` escapes, Go with `<>&` escaped, and PHP with `\/` write it); its
  base64 (standard and URL-safe, padded and not), and the characters that encode only the value at
  each of the three offsets it can start at, so a token inside a larger encoded text (an HTTP Basic
  credential) is found; its percent-encoded form as Go's `QueryEscape` and `PathEscape`, Python's
  `quote_plus`, `quote` (which keeps `/`) and `quote(safe='')`, JavaScript's `encodeURIComponent`,
  `URLSearchParams` and .NET's `HttpUtility.UrlEncode` write it, each in upper- and lowercase hex (an
  encoder that leaves another set of characters unescaped is not matched); and, for a value of
  several lines, each line of 16 characters or more, without the spaces around it.
- The whitespace around a value (a file's last line break) is not part of its plain form: printed,
  it is the output's own line structure, and `$(cat file)` drops it. The encoded forms are matched
  with and without it. The 8-character floor applies to what is inside it.
- A match becomes `[secret:LABEL]`. Longer forms win over shorter ones; matches of two values that
  overlap become one, labelled for the longer, so no byte of either shows.
- `String`, `Bytes`, and a streaming `Writer` that holds back only the longest tail that could be
  the start of a value, so a value split across two writes is masked and a quiet stream is not
  stalled; `Close` passes on what is held. There is no timer: a tail that could start a value waits
  for the next write or `Close`, because passing half of a value on is half a leak. `Contains`
  reports the first label found, for refusals.

### What the session is told

A new section in `cli/internal/prompt/templates/system.md`, shown when the board declares secrets:
each name with its note and whether this machine has it; the command above; and the rules — use a
secret only through `with-secrets`; never print, copy, write to a file, commit or post one; never
read one another way; when a duty needs one this machine lacks, ask on the board for the owner to
set it under board settings → Secrets, and never ask for the value itself on the board.

## Backstops in the daemon

Built per run from the board's values when a session starts, kept on `Run`, and only ever added to
(a rotated value's old form stays masked for the life of the session). Rebuilt on `Reload`. The run
token is in it too.

| Where session text leaves the session | What happens |
| --- | --- |
| Session event log (`job.Log`, `logs/<board>/<duty>/*.jsonl`), and so `attachLog` | Each line masked before it is written |
| Live status (`OnActivity` → `run.set`), `describe(outcome)`, fallback lines, park messages | Masked before shortening. Runner stderr goes through the streaming masker before the diagnostic byte limit |
| The daemon's own log | Its writer masks every linked board's values |
| Tool calls forwarded to the board (`callTool`) | Every string argument masked; the reply tells the agent a value was replaced. `duty_attach` with `content_base64` that contains a value is refused, naming the secret |
| Files a no-repository board attaches from `out/` (`attachOutputs`) | A value in a file or its filename refuses the attachment and completion with a masked filename and the secret's name |
| `duty_integrate`, for every repository the duty opened | What the duty's commits add, and their headers and messages, are scanned first. A value refuses the integration with commit, path and line, and the secret's name |
| A parked duty's snapshot pushed for another machine (`afterPark` → `Snapshot`) | Scanned the same way; with a value in it the snapshot is skipped and the duty says so |

The Git check streams the raw diff and the newly referenced blobs and commit objects. It checks
complete changed blobs to cover binary files and values spanning changed and unchanged lines. An
existing value in a modified file can therefore block integration. Integration checks every opened
repository before landing the first one. It checks the immutable object sent to the remote again
after the rebase, tests and squash. A parked snapshot is checked after Git has built the candidate,
including untracked files, and before Git sends it.

The daemon masks Git status and prep, test, scheduled-check and CI diagnostics before it takes a
prefix or tail for display. This keeps a diagnostic limit from exposing part of a value.

## Where values live, and their life

- **On the board**: `profile.secrets`, a list of at most 30 `{ name, as, note }`.
  - `name`: `^[A-Z][A-Z0-9_]{0,63}$`, unique, not starting `DUTYBOARD_`, and not one of `PATH`,
    `HOME`, `USER`, `SHELL`, `PWD`, `TMPDIR`, `TEMP`, `TMP`, `IFS`, `ENV`, `BASH_ENV`,
    `NODE_OPTIONS`, `PYTHONPATH`, or anything starting `LD_` or `DYLD_`.
  - New declarations also reserve names that change how commands load or where they connect.

    - `PERL5OPT`, `RUBYOPT`, `JAVA_TOOL_OPTIONS`, `NODE_PATH`, `PYTHONSTARTUP`, `PYTHONHOME`,
      `GCONV_PATH`, `PROMPT_COMMAND`.
    - `GIT_SSH_COMMAND`, `GIT_ASKPASS`, and anything starting `GIT_CONFIG_`.
    - `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, `NO_PROXY`.
    - `ANTHROPIC_BASE_URL`, `ANTHROPIC_BEDROCK_BASE_URL`, `ANTHROPIC_BEDROCK_MANTLE_BASE_URL`,
      `ANTHROPIC_VERTEX_BASE_URL`, `ANTHROPIC_FOUNDRY_BASE_URL`, `OPENAI_BASE_URL`,
      `AZURE_OPENAI_ENDPOINT`, `GOOGLE_GEMINI_BASE_URL`, `GOOGLE_VERTEX_BASE_URL`.
      [Claude Code environment variables](https://code.claude.com/docs/en/env-vars),
      [OpenAI CLI configuration](https://developers.openai.com/api/docs/libraries/openai-cli),
      [Azure OpenAI client configuration](https://github.com/openai/openai-python#use-the-microsoft-azure-openai-service),
      [Gemini CLI configuration](https://github.com/google-gemini/gemini-cli/blob/main/docs/reference/configuration.md).

    A board that already declares one of these names can keep it in a profile save. Machines still
    report its status, manage its value and export it. Adding the name after removing it counts as
    a new declaration.
  - `as`: `"env"` (default) or `"file"`.
  - `note`: up to 300 characters, what it is and when to use it. Refused when a word in it looks
    like a credential: it starts with one of the prefixes `mcpServer` already refuses in `env`
    (`sk-`, `ghp_`, `github_pat_`, `xoxb-`, `xoxp-`, `ak_`, `db_`, `dbm_`) and runs on for 8
    characters or more. For `db_` and `ak_`, the suffix must also contain a digit or be at least 32
    characters in the token alphabet (letters, digits, underscores and hyphens). This allows names
    such as `db_readonly_user`. The same heuristic applies to deploy check notes.
  - Replaced whole, like `mcp_servers`. Owner only (`/projects/profile`). Not among the fields
    `proposeProfile` accepts, so no agent can add or remove one.
  - The console applies one add or remove to a list it has just read, and sends the profile's
    `updated_at` with it; a write based on an older read is refused with a 409, so a stale tab
    cannot drop a name another tab added.
- **On a machine**: `state.SetCredential(state.BoardSecret(board, name), value)` — the keyring, or
  `credentials.json`. Names stored are also listed in `secrets.json` (0600, names only), because a
  keyring cannot be listed and pruning needs to know what is there.
  - `env` values hold up to 8192 characters on one line. `file` values hold up to 16384 characters
    across any number of lines. Both must be UTF-8 text without NUL characters. The minimum is eight
    characters after trimming surrounding whitespace for the length check. File contents are kept as
    given. The daemon treats an older value that fails validation as missing when reporting readiness
    or granting secrets. The owner can replace it on the machine.
  - The daemon reads a profile's secrets through `BoardView.DeclaredSecrets`: each name once, `as`
    empty read as `env`, skipping names forbidden for existing declarations and unknown kinds.
    A board that let `PATH` through still cannot set it here.
  - Fix while there: `SetCredential` falling back to the file (keyring refused, e.g. too large)
    must delete the keyring's copy first, or `Credential` goes on answering the old value. If the
    keyring will not let go of it either, the store fails rather than leave two answers.
  - `dutyboard --secrets` and the daemon are two processes writing `secrets.json`; two writes at the
    same instant can lose a name. Each refresh lists again any declared name that has a value and is
    not listed, so it is still forgotten when its board drops it.
- **Set and rotated** from the console (sealed, below) or on the machine with `dutyboard --secrets`
  (asks for what is missing; `@path` reads a value from a file, which is also how files kept on disk
  today are moved in, and an `env` secret drops the line break the file ends with; `-` removes).
  Setting again replaces. A session already running sees the new
  value on its next `with-secrets`.
- **Deleted** when the owner removes the name from the board, or the board is unlinked from the
  machine: on the next successful refresh of its boards, the daemon deletes every stored value whose
  board is no longer linked or whose board's profile no longer names it, and logs the names. It
  prunes nothing when the refresh failed, and nothing of a linked board whose profile is absent.
  Refreshes do not overlap each other or a `board_secrets` request being stored, so a refresh that
  read the boards before a name was added cannot forget a value stored for it after.
- **Per machine.** A value is given to each machine that works the board; the console seals to
  several of the person's machines in one go. A machine added later shows red until it is given the
  values. Rejected: the server keeping values (even encrypted with a key of its own) so new machines
  get them by themselves — the function, its datastore and anyone who gets a board token could then
  read every credential, and "DutyBoard carries it and cannot read it" stops being true.

## Contracts

### Readiness (`POST /machine/readiness`)

A new item, present when a linked board declares secrets:

```json
{ "key": "board_secrets", "label": "Board secrets", "state": "ok|todo", "needed": true,
  "boards": ["shop"], "detail": "…", "fix": "dutyboard --secrets",
  "board_secrets": [{ "board": "shop", "name": "NPM_TOKEN", "as": "env", "set": true }] }
```

`board_secrets` is a new field on an item: at most 200 entries, each validated (`board` required,
≤ 60; `name` as above; `as` required, one of two; `set` a boolean). Any other field on an entry is
dropped. One bad entry refuses the whole report, so the daemon sends only names its boards declare.
The field is stored only on an item that sends it, so every other item is stored as before. A
function from before this drops the field and keeps the rest, so a newer daemon never fails its
report against an older board. The item's
presence is also the capability: it is how the function knows this daemon can take the request
below. Release numbers cannot be used for that — a CLI release's number is not known until it
lands. A missing value is a `todo` on the checklist and a `notice` on the link, not a `problem`:
the machine goes on working the board, and sessions are told which names it lacks.

The daemon reports again promptly after a board's profile changes and after it stores or prunes.
It sends at most 200 entries. The link's notice names the missing values and `dutyboard --secrets`,
shortened with the link's other notices to the 300 characters the board keeps.

### Sending values (`POST /machine/request`)

`{ machine_id, kind: "board_secrets", sealed, seal_key }`. `requestSecrets` takes the kind.

- Caller: the machine's owner (`ownMachine`), as now.
- Refused with a conflict unless its last readiness report has an item `board_secrets` ("… runs a
  dutyboard that cannot keep board secrets yet — update it: on it, run `alt update
  altlimit/dutyboard && dutyboard --service`") **and** the machine has a `seal_key` ("… has not
  published a key to encrypt to — it must be online, and its log says why it could not make one").
  The machine's `cli_version` is not consulted for this kind.
- `sealed`: the same envelope as today, at most 96000 characters for this kind (24000 stays for
  `mcp_secrets`), holding `{ "v": 1, "secrets": [{ "board", "name", "value" }] }`.
- One `board_secrets` request under way per machine; an `mcp_secrets` one may be under way beside
  it. The row's `tool` is the kind. A daemon from before this would read the request as a setup and
  fail it; because of the item, that happens only to one rolled back between reporting and taking it.
- The daemon (`workSecrets`, by kind) opens it, refuses any name its linked boards' profiles do not
  declare and any value outside the limits above, stores, reports names and boards only, reloads.

No new route, so the outsider matrix in `scripts/smoke.mjs` needs no new case; the checks for the
new kind go beside the `mcp_secrets` ones in `scripts/roster-check.mjs`.

## Console

### Now, for the secrets that exist (MCP)

- A status dot beside every secret: green with "set", red with "missing" — a class in
  `app/src/styles.css` on the `--ok` and `--danger` tokens, always with text, never colour alone.
- `MachineSecrets.vue` becomes a list that is always shown: grouped by board and server; a row per
  secret with its dot, name, what it is (header, environment variable) and a Set or Replace button
  that opens that row's field alone. One "Send to <machine>" for everything filled. A summary line:
  "3 of 5 set".
- On the Machines page it moves out of the Checklist into a tab of its own, **Secrets**, with the
  count missing and the alert dot. The checklist line stays, one line, pointing at the tab.
- In board settings → MCP servers, the "Secrets (names only, one per line)" box becomes rows: an
  input and Add; each name with the dots of the person's own machines that work the board, and Set
  or Replace right there. The sealing and sending move from the component into a shared
  `app/src/lib/secrets.js`, so both places use one path.
- A name just saved shows "waiting for <machine> to see it" until that machine's report lists it:
  a machine refuses a name its boards do not declare yet.

### Then, for board secrets

Board settings gets a **Secrets** tab (`key: "secrets"`), with the alert dot while one of the
person's machines on this board lacks a value:

- **Board secrets**: rows of name, env variable or file, note, and a dot per machine. Add (name,
  kind, note) and Remove (confirming that machines forget the value) for the owner. Set or Replace
  opens a password field (`env`) or a text area with "choose a file" read in the browser (`file`);
  the person picks which of their own machines get it, all that are online by default; it is sealed
  once per machine and sent as one request each, followed to done or failed as the Machines page
  follows a request.
- **MCP server secrets**: the same rows, from the piece above, so one tab answers what this board's
  secrets are and where they are set.
- A short account of what is and is not protected, and the `with-secrets` line.
- A machine that cannot keep board secrets yet says "update dutyboard on <machine>" with the command.
  The console reads that from a report with no `board_secrets` item, unless the machine has not
  reported since the page saved a name (its `reported_at` then, so no browser clock is compared): a
  machine asked to look at a board's first secret reports no item until it has.
- A member sees the names, and sets values on machines of their own.

## Compatibility and rollback

| Mix | What happens |
| --- | --- |
| New board, old daemon | The profile's `secrets` is ignored by the daemon. No `board_secrets` item, so the console says to update that machine and the function refuses the request. Sessions are told nothing about secrets. |
| New daemon, old board | No board declares secrets: no item, nothing stored, `with-secrets` refuses every name. The readiness report is unchanged. |
| Console and function | Ship together in one deploy of an instance; no skew. |
| Function rolled back | `profile.secrets` stays on the row, ignored, and comes back with the next upgrade. |
| Daemon rolled back | Stored values and `secrets.json` stay, unused, until a newer daemon runs. |

Existing MCP secrets, their keyring names, `mcp_secrets` requests and `dutyboard --mcp-secrets` are
unchanged throughout.

## The pieces

In this order. Each lands on its own and breaks nothing if the next is late.

| # | Role | Piece | Touches |
| --- | --- | --- | --- |
| 1 | engineer | Console: a readable UI for the MCP secrets that exist | `app/` |
| 2 | senior-engineer | Function: `profile.secrets`, the readiness field, the `board_secrets` request | `functions/`, `scripts/` |
| 3 | senior-engineer | Daemon: keep, report, rotate and prune board secrets; `dutyboard --secrets` | `cli/` |
| 4 | senior-engineer | `dutyboard with-secrets`, the masker, the session prompt | `cli/` |
| 5 | senior-engineer | The daemon's backstops; end-to-end smoke; docs | `cli/`, `scripts/`, `README.md`, `site/src/llms.txt` |
| 6 | engineer | Console: the board's Secrets tab | `app/` |

## Tests

- **Function** (`scripts/roster-check.mjs`, `scripts/smoke.mjs`): each refused name (pattern,
  `DUTYBOARD_`, the list, `LD_`, a duplicate, a thirty-first); a note that looks like a credential;
  a member cannot save `secrets`; `board_profile_propose` with `secrets` changes nothing; a
  readiness report with `board_secrets` round-trips and a bad entry is refused; the request is
  refused without the item, without a `seal_key`, with a changed key, over the size, from a
  non-owner, while one is under way; an `mcp_secrets` request still works.
- **Daemon storage** (Go, beside the packages): a sealed envelope from `seal.Seal` stored and read;
  an undeclared name, a short, long or multi-line `env` value refused; replace; prune on removal
  and on unlink, and no prune after a failed refresh; the keyring-to-file fallback answers the new
  value (`keyring.MockInit`); readiness lists set and missing.
- **Wrapper and masker**: every matched form; a value split across writes; a short value ignored;
  one value containing another; a quiet stream is flushed; refused without a token, for an unknown
  or unset name, for a note-review run, for another board's name; the exit code and stdin pass
  through; a `file` secret exists at 0600 during the command and is gone after; no value in argv.
  The wrapper as a process of its own, with real signals: its reader going away (`| head -1`), a
  hang-up, SIGTERM and SIGINT while a daemon that never answers is asked; a daemon that never answers
  is given up on; the run's folder is removed when the run ends and when a daemon starts.
- **Backstops**: one test per row of the table above that fails when the mask or the refusal is
  removed.
- **End to end** (`scripts/smoke-runner.mjs` or `smoke-team.mjs`, on the emulator): a value sealed
  as the console seals it reaches the daemon; the fake agent runs `with-secrets` and echoes the
  variable; the value is in none of the session log, the duty's thread, its attachments or the
  daemon's log, and a commit holding it is refused by `duty_integrate`.
- **Console** (browser, desktop and 390 px, both themes, keyboard): the dots with their text; set,
  replace, the waiting state, an offline machine, a machine too old; nothing typed is still in the
  page after sending.

## Risks

| Risk | How it is checked |
| --- | --- |
| A mask is skipped on some path nobody listed | The end-to-end test greps every output for the value; a reviewer searches for each `d.api.` call that carries session text |
| Masking damages ordinary output | The 8-character floor; multi-line values match only lines of 16 or more; tests with look-alike text |
| A profile save drops `secrets` and machines forget values | Replaced only when the field is sent; prune only after a good refresh; owner only |
| A daemon newer than its board has its readiness report refused | The new field is one an older function ignores; a test posts the new shape through the old validator's rules |
| Values larger than a keyring takes | Falls back to `credentials.json`, with the stale keyring copy removed; tested |

## Rollout

Pieces 1, 2, 5 and 6 publish site releases. Pieces 3, 4 and 5 publish CLI releases (landing on
`main` is publication). Nothing works for a person until **their board is upgraded** from the deploy
link **and** `dutyboard` is updated on each machine (`alt update altlimit/dutyboard && dutyboard --service`).
Every piece's outcome says which of the two it needs.
