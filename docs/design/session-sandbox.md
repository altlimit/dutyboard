# A write sandbox for agent sessions

Design for duty `duty_01M8TE5B1E10HJ6D5P9Z1KE854`, step 3 of the proposal on Note
`duty_01M8SXH5MDV5SZ9KHATK4HQJAX`, after a session's `rm -rf "$DUTYBOARD_HOME"` deleted a machine's state
and every worktree in it (incident on `duty_01M8SR0WPVVYXGFYCMERZ8TJQC`). Steps 1 and 2 landed in
`bb175d9` and `e57a1a1`: sessions are no longer told the daemon's home, and worktrees live in
`<projects root>/_worktrees/<board>/<duty>`. When what is built differs from what is written here,
change this file in the same commit.

## Goal

The daemon starts every agent session so that the kernel refuses its writes outside the session's
own folders, whichever agent it is and whatever it runs. Reads stay as they are. A session that
deletes, overwrites or fills the wrong folder gets "Permission denied" instead of the machine losing its
state, another duty's work or its owner's files.

Out of scope: running sessions as a separate OS user (step 4 of the proposal); sandboxing the board's
own commands that the daemon runs (see [Gaps](#gaps)); network restrictions.

## What exists, and is reused

| What | Where |
| --- | --- |
| The folders outside the worktree a session must write: its clone's `.git`, the other repositories' `.git`, their worktree placeholders, `_tools`, the run's secrets folder, a service board's kept folder | `job` in `cli/internal/daemon/run.go` (`runner.Job.Writable`), already Codex's `writable_roots` |
| The session's private run folder (`run/sessions/<token>`) | `runner.Job.SessionDir` |
| One place every agent's process is started, in its own process group | `runProcess` in `cli/internal/runner/runner.go` |
| The session's environment, without the daemon's home | `withoutHome` in `cli/internal/daemon/run.go` |
| A machine's checklist, reported to the console | `cli/internal/readiness/readiness.go`, `reportReadiness` in `functions/src/machines.js` |
| Landlock's system calls and constants | `golang.org/x/sys/unix` v0.35.0, already a dependency (now a direct one) |

## Threat model

Protected against: **a session's mistakes.** A command that removes, truncates, overwrites or creates
files outside the session's folders — `rm -rf "$SOME_VAR"` with the wrong value, a clean-up script run
from the wrong folder, a tool writing its config into `$HOME`. The rules hold for every process the
agent starts, however it starts it (a shell, `setsid`, a hook, an MCP server, a background job), and
nothing in the session can lift them.

Not protected against, and said so in the README:

- **A session that sets out to escape.** It runs as the same user as the daemon. It can write files the
  daemon later runs outside the sandbox: the clone's `.git/hooks` and `.git/config` (the daemon's own
  git runs them when it integrates), `_tools` (tools are registered and verified by the daemon), and
  the worktree's scripts, which the daemon runs as the board's test command. A separate OS user is the
  answer to that (step 4).
- **Reads.** A session can still read `credentials.json` and anything else this user can (see
  [Reads](#reads)).
- **Changes Landlock does not cover**: `chmod`, `chown`, `utime` and extended attributes are not
  restricted, so a session could make the daemon's home unreadable (recoverable; nothing is lost).

## What a session may write

| Path | Why |
| --- | --- |
| Its worktree, or its folder on a board without a repository | its work |
| The clone's `.git` (the common git folder: `objects`, `refs`, `packed-refs`, `worktrees/<name>`, `logs`) | a commit in a worktree writes objects and refs there; git also writes lock files beside what it changes (`packed-refs.lock`, `config.lock`, `gc.pid`), so it is the whole folder, not its parts |
| The other repositories' `.git`, and the placeholders their worktrees will be made in | the same, for `duty_repo_open` |
| `<projects root>/_tools` (`$DUTYBOARD_TOOLS`) | where sessions install what is missing (made before the session if missing) |
| Its run folder `run/sessions/<token>` and its secrets folder `run/secrets/<id>` | the agent's MCP config and settings; `with-secrets` file secrets |
| A service board's kept folder | what such a board keeps between duties |
| `/tmp`, `/var/tmp`, `$TMPDIR`, `$GOTMPDIR`, `/dev` | scratch space; `/dev/null`, a terminal, `/dev/shm` (Chromium) |
| `/proc` | a process sets up its own there: Chromium writes its renderers' OOM scores and, for its own sandbox, their `uid_map`, and fails without (checked by hand). Of this user's other processes, a session is still refused the memory (Landlock refuses tracing outside the sandbox), the name and the kernel's settings, but can raise the OOM score |
| `~/.cache` (`$XDG_CACHE_HOME`), `~/.npm`, `$GOPATH` (`~/go`), `$GOCACHE`, `$GOMODCACHE`, `~/.yarn`, `~/.pnpm-store`, `~/.local/share/pnpm`, `~/.bun`, `~/.deno`, `~/.cargo`, `~/.rustup`, `~/.gradle`, `~/.m2`, `$PLAYWRIGHT_BROWSERS_PATH` | the caches and package stores of the usual toolchains: `go build`, `npm ci`, Playwright. Each is where the session's own environment puts it (`Job.Environ`: what it inherits, then its own, the last value of a variable winning as it does for the agent), so a registered tool's `GOCACHE` or `npm_config_cache` is given, not the daemon's |
| The agent's own state: Claude Code `~/.claude` and the file `~/.claude.json` (and `$CLAUDE_CONFIG_DIR`), Codex `~/.codex` (`$CODEX_HOME`), Cursor `~/.cursor`, Antigravity `~/.gemini` | the agent writes its conversations, settings and refreshed sign-in there while it works |
| Whatever the machine's owner adds in `config.json` `sandbox_write` | a toolchain kept somewhere else (`~/.pyenv`, `~/.nvm`) |

Everything else is read-only to the session. In particular: the daemon's home (`~/.dutyboard`) apart
from the run and secrets folders named above, every other duty's worktree, the clone's own checkout,
`$HOME` itself, `~/.config`, `~/.ssh`, `~/.local` and the `dutyboard` binary.

A path is granted only if it exists when the session starts: Landlock attaches a rule to a file or
folder, not to a name. A cache that is missing cannot be made by the session, because its parent, the
home folder, is not writable. So the daemon makes `~/.cache` when it is missing, `~/.npm` when `npm` is
on the session's PATH, and `$GOPATH`, `$GOCACHE` and `$GOMODCACHE` when `go` is, before the session
starts, each only when its parent is there. A cache named only in `go env -w`'s file or an `.npmrc` is
not seen: add it to `sandbox_write`.

`~/.claude.json` is granted as a file: it can be changed in place but nothing can be made beside it.
Claude Code writes it through a temporary file in `$HOME` and a rename; when that is refused it writes
the file in place, which was checked on this machine (Claude Code 2.1.311, kernel 6.12).

## Reads

Reads stay open. Landlock only allows; it cannot refuse one file beneath a folder it allows. Denying
reads of `credentials.json` would mean allowing reads everywhere else by listing every sibling of
every folder on the way from `/` to it, and a file replaced after the session started (as Claude Code
replaces `~/.claude.json`) would then be unreadable to it. So reads of `credentials.json` and keyring
exports are not denied in this design:

- The machine key and secrets are in the OS keyring wherever there is one; `credentials.json` exists
  only where there is none (`DUTYBOARD_NO_KEYRING`).
- A separate OS user (step 4) hides them properly, with ordinary file permissions.
- Once that exists, a read rule could be added for machines that keep `credentials.json`, with the
  caveat above.

## How the rules are applied

Landlock restricts the thread that calls `landlock_restrict_self` and every process it starts after.
Go's `os/exec` cannot run code in the child between `fork` and `exec`, and restricting one of the
daemon's own threads before starting the agent from it would leave a restricted thread in the daemon's
pool. So the daemon starts the agent through itself:

```
dutyboard sandbox-exec --write <path>… -- <agent> <args>…
```

`sandbox-exec` (`cli/internal/sandbox`) locks itself to its OS thread, asks the kernel which Landlock
ABI it has and refuses one older than 3 (see below), makes a ruleset that handles every kind of write,
adds a rule for each path, sets `no_new_privs`, restricts itself and calls `execve` on the agent. The agent keeps the
process's pid, process group and environment, so stopping a session (`killTree`) and finding its
processes by their mark work as before. If any step fails, `sandbox-exec` prints why and exits 126:
the agent never runs unsandboxed once the daemon asked for the sandbox.

Chosen over the alternatives because:

- **Restricting a locked daemon thread and starting the agent from it** works, but a mistake there
  sandboxes the daemon itself, and Go gives no guarantee about what else runs on that thread.
- **Each agent's own sandbox** differs per agent (Claude Code's Linux sandbox needs `bwrap`, not
  installed here; Codex has its own; Cursor and Antigravity have none) and does not cover what the
  agent starts outside its tools, such as hooks and MCP servers. The `bwrap`-based ones also cannot run
  inside this one, so an agent's own sandbox gives way to the machine's where both are asked for.
- A separate binary would have to be installed and kept in step with the daemon; the subcommand ships
  with it.

The rules handle writes only: `WRITE_FILE`, `REMOVE_FILE`, `REMOVE_DIR`, `MAKE_*`, `REFER` (moving or
linking a file between folders) and `TRUNCATE`. `READ_*`, `EXECUTE` and `IOCTL_DEV` are not handled, so
they stay allowed. Network rules (ABI 4) and scoping (ABI 6) are not
used.

## Kernels, and the fallback

| Landlock ABI | Linux | What the sandbox does |
| --- | --- | --- |
| none | before 5.13, built without it, or not in `lsm=` | sessions run unsandboxed; the Checklist warns |
| 1 | 5.13 | sessions run unsandboxed; the Checklist warns: it cannot refuse `truncate(2)` by path |
| 2 | 5.19 | the same |
| 3 and later | 6.2 | every write above refused |

ABI 1 and 2 cannot refuse truncating a file by its path, so a session could empty any file this user
can write, the daemon's `credentials.json` among them. A sandbox that says writes stay in the session's
folders and lets that through would be worse than none, since everything around it (the prompt, the
Checklist, Codex giving up its own sandbox) would trust it. So `sandbox.MinABI` is 3: `Probe` reports
an older kernel as unable to sandbox, with why, and `sandbox-exec` refuses to run on one, exiting 126.

When the sandbox is turned on and the kernel cannot do it, sessions **run unsandboxed and the machine's
Checklist warns** (decided by a person on this duty's thread). The daemon logs it once when it starts.
The readiness item is new and needs no change on the server, which takes any `key`:

```json
{ "key": "sandbox", "label": "Session write sandbox", "state": "todo", "needed": true,
  "detail": "sessions run without it: this Linux kernel's Landlock (ABI 2) cannot refuse emptying a file by its path; …" }
```

`state: "ok"` says it works and which ABI; with the sandbox off the item is not sent at all, so the
Checklist of a machine that never asked for it is unchanged. A non-Linux machine with it turned on
warns the same way.

## The option

A machine setting, not a board's: whether a kernel can sandbox is the machine's, and so is the
owner's choice to accept the risk.

- `config.json` `"sandbox": "on" | "off"`, set with `dutyboard --sandbox on|off`, which says what this
  kernel can do and reloads a running daemon. Read at each session's start, so it takes effect at the
  next session.
- Unset is the default: **off** until it has been run on real boards, then **on**. Turning the default
  on is a one-line change in `state.Config.Sandboxed`; `"off"` keeps a machine out of it.
- `config.json` `"sandbox_write": ["~/.pyenv", …]` adds paths for a machine whose toolchains live
  elsewhere.

## How everything keeps working

| What | Under the sandbox |
| --- | --- |
| `dutyboard hook` | a child of the agent; reads nothing in the home, talks to the bridge over loopback with the run token |
| `dutyboard mcp` | a child of the agent; **reads** `run/daemon.json` (reads are open) and talks to the bridge; writes nothing |
| `dutyboard with-secrets` | a child of the session's shell; writes file secrets in the run's secrets folder, which is made before the session starts and granted |
| `duty_integrate`, `duty_handoff`'s test run, schedule checks, prep | run by the daemon itself, outside the sandbox, as before |
| git in the worktree, its hooks | commit, fetch, rebase write the worktree and the common `.git`; a pre-commit hook the session's git runs is sandboxed with it |
| `npm ci`, `go build` | caches granted as above; checked by `TestASandboxedSessionBuildsWithItsCaches` |
| Playwright, Chromium | browsers in `~/.cache/ms-playwright`, shared memory in `/dev/shm`, its own set-up in `/proc`; headless Chromium checked by hand, with its own sandbox and with `--no-sandbox` as Playwright starts it |
| Codex's own `workspace-write` sandbox | cannot run inside this one: Codex 0.167 runs commands with `bwrap`, whose mounts Landlock refuses (`bwrap: Failed to make / slave`). With the machine's sandbox on, Codex runs with `sandbox_mode = "danger-full-access"` and is kept to its folders by the machine's (checked by hand with `codex sandbox`; `codexArgs`) |
| Claude Code's `~/.claude.json` | see above |
| a board whose daemon home is inside a granted folder (`/tmp` in the smoke tests) | the home is writable; the daemon logs that the sandbox cannot keep sessions out of it |

The session is told, in *Where you are working*, which folders it can write and that "Permission
denied" elsewhere is the sandbox, not a fault to work around.

## Gaps

- **The board's commands run unsandboxed.** Prep, the test command at `duty_integrate` and
  `duty_handoff`, and schedule checks are run by the daemon, and are scripts a session can write.
  Sandboxing them with the same rules (without the agent's state) is the next step; prep and setup
  may need wider writes, so it needs its own trial.
- **Git hooks and config in the clone's `.git`** are run by the daemon's own git when it integrates.
- `chmod`, `chown` and `utime` are not restricted by Landlock.
- Through `/proc`, a session can raise the OOM score of the daemon, or of another of this user's
  processes; nothing on disk.
- A cache or toolchain outside the list, and not in `sandbox_write`, is read-only to sessions.

## macOS and Windows (later work)

Both build with a no-op: `sandbox.Probe` says why, and with the option on the Checklist warns.

- **macOS: Seatbelt.** `sandbox-exec -p <profile>` is deprecated but still shipped and used by Codex
  and Claude Code; the same shim could write an SBPL profile `(deny file-write*)` with
  `(allow file-write* (subpath …))` for the same list and exec the agent under it. Needs a Mac to test.
- **Windows.** Nothing like Landlock is open to an unprivileged process. The options are: run the
  agent at low integrity and label only its folders low, so everything else refuses its writes (many
  tools fail at low integrity); an AppContainer, whose folders must each grant the container's SID
  (tools often fail there too); or a separate local account (step 4). Needs its own design and a
  Windows machine to try it on.

## Verification

- `cli/internal/sandbox`: a sandboxed command cannot create, change, truncate, move or delete in a
  folder it was not given, nor through a grandchild; it can in one it was given; a file rule allows
  changing that file only; a missing path is skipped; bad arguments exit 126/127. Skipped where the
  kernel cannot sandbox. ABI 1, 2 and 3 are told apart (`ForABI`), and with the kernel's answer stood
  in as 1 or 2, `sandbox-exec` runs nothing and a file it was not given cannot be emptied with
  `truncate(2)`. The cache list follows the session's environment, not the daemon's.
- `cli/internal/daemon`: the paths a session is given; a sandboxed session cannot create, modify or
  delete in the daemon's home, another worktree or `$HOME`; it can in its worktree, the clone's `.git`
  and the temporary folder; it can `git commit`, `go build` and `npm ci` with caches, and `go build`
  with a registered tool's own `GOCACHE` outside every other grant. With Landlock ABI 1 or 2, sessions
  are not sandboxed and the log says why.
- `cli/internal/runner`: a sandboxed job's agent is started through `sandbox-exec` with the job's paths
  and its own state, found from the job's environment.
- `cli/internal/readiness`: the item, on, off and unsupported, and Landlock ABI 1, 2 and 3.
- `npm run smoke:runner` turns the sandbox on for its daemon. Where the kernel can sandbox, it checks
  that the fake agent could not write in a folder outside its own, that it was told where it can
  write, that the log and the Checklist say so, and that everything else works as before. Where the
  kernel cannot, it checks that the session ran unsandboxed and the Checklist warns.
- By hand on Linux 6.12 (Landlock ABI 6): Claude Code (`claude -p`, with its Bash tool) under
  `sandbox-exec` wrote in its worktree, was refused `mkdir ~/x`, and kept `~/.claude.json` up to date.
