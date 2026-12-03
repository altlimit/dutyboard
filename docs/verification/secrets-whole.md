# Secrets and more: combined acceptance check

Duty: `duty_01M8XEC3H8MWGY582NG4F2KV8R`.
Initial baseline: landed `7dd3d178aaa3d101f280583a3783d31e42e7ea19`.
Final baseline: landed `0e8cf78a29102204d01ed8ec865dfcf1eb92c41d`.
Checked on 2026-12-03, using the registered Node, npm, Go, emulator and Playwright tools.

**Combined acceptance passes after the minimum-length disclosure was corrected.** The six pieces
deliver readable status, encrypted entry, board-scoped command use and accidental-disclosure
backstops together. The initial finding and its reproduction are retained below. Its correction
was filed as `duty_01M8XFN80A39T7S4MTJN0JME9T` and landed as `0e8cf78`.
This acceptance duty changes only this report, not product code.

## What was exercised together

- Followed the contracts from the Secrets forms through `/projects/profile`, machine readiness,
  sealed `/machine/request` envelopes, daemon storage and `with-secrets`. Reviewed the caller
  checks, declared-name validation, board/run scoping, refresh/pruning order, partial storage
  reporting, and daemon output/attachment/integration guards.
- Ran the full board-registered build, JavaScript checks, syntax checks, Go vet/tests/build,
  desktop cross-build, host tests and Windows vet command successfully. The first desktop build
  exhausted `/tmp`; the successful run used worktree scratch space for that build stage.
- Provisioned the local in-memory emulator at `127.0.0.1:9391` with this checkout. The API smoke suite passed
  **425 checks, zero failures**, including outsider access, owner-only secret declarations,
  agent proposal restrictions, invalid/reserved names, concurrent profile updates, readiness,
  machine ownership, changed sealing keys and envelope limits.
- Ran `scripts/secrets-browser.mjs`: passed at 1280 px and 390 px, in light and dark themes.
  Covered readable set/missing states, empty lists, keyboard focus, set/replace, file input,
  pending/offline/old machines, errors, members, multi-machine sends and stale/concurrent tabs.
  Its machine endpoints are simulated; the next check covered the real connection.
- Ran a throwaway variant of the complete runner smoke suite, replacing its API-only secret send
  with actual browser interaction against a real daemon: **142 checks passed, zero failures** in
  the existing runner assertions. The additional boundary probe below exposed the gap those checks
  do not cover. Set an environment secret, added a file
  secret, stored and rotated it, reloaded the page, verified the actual stored bytes, removed the
  name and observed the daemon prune its value. Requests carried ciphertext and the fields cleared.
- In real daemon sessions, normal environment and file values printed as placeholders. File-secret
  folders disappeared after use and at session end. Unknown names were refused. Board and MCP
  values were masked in checkpoints, session logs, attached logs and daemon diagnostics; inline
  attachments and Git commits containing them were refused.

## Verification after the correction

- Read the complete correction and rebased this report onto the landed result. Validation now
  excludes surrounding whitespace from the minimum and rejects NULs. The daemon checks stored
  values before granting them, including values included only for masking; unsafe legacy values
  remain available for replacement and cleanup but are reported missing.
- Re-ran the full registered suite successfully on the final checkout, including the desktop
  TypeScript build, Go tests/vet and Windows cross-build/vet. Re-ran the browser suite at both
  widths in both themes: `secrets-browser: ok`.
- Repeated the composed real-browser → function → daemon → command test using a fresh local
  emulator at `127.0.0.1:9392`. The browser refused the exact `qa12345\n` reproduction,
  whitespace-only content, Unicode padding and NUL content without sending a request. Drafts
  retained their original bytes and the machine had no stored value for the rejected name.
- A valid eight-character file plus newline reached the real machine unchanged, showed green
  status, and was masked after shell command substitution removed the newline. Direct sealed
  requests for invalid replacements failed without changing that stored file. A pre-existing
  padded short value was refused when a session requested it.
- Rechecked set, replace, reload, ciphertext-only requests, removal and actual machine pruning.
  Three real sessions confirmed masked checkpoints, session logs, attached logs and daemon
  diagnostics, plus refusal of raw inline attachments and secret-bearing commits.
  The composed runner suite finished with **145 checks passed, zero failures**, in addition to
  the real-console assertions. Its daemon, Vite and fresh emulator were stopped by the supervisor.
- Evidence is under ignored `dist/verification/resume-*`. The initial resumed runner attempt
  failed during setup while `/tmp` was exhausted; the successful repeat used `/var/tmp` scratch
  and the fresh emulator. The full suite also used `/var/tmp` build scratch.

## Resolved finding: padding satisfied validation but not masking

Reproduced on the initial baseline with a synthetic value, through the real browser, function,
daemon and session wrapper:

1. In board settings → Secrets, add `QA_SHORT_FILE`, given as a file.
2. Paste seven characters followed by a newline: `qa12345\n` (eight characters total).
3. Send it to the machine. The request succeeds, the machine stores the exact bytes, and the
   console reports it set.
4. In a daemon-started work session run:

   ```sh
   dutyboard with-secrets QA_SHORT_FILE -- sh -c 'printf "%s" "$(cat "$QA_SHORT_FILE")"'
   ```

5. The command exits zero and prints the seven characters **without masking**. Posting them in
   a duty checkpoint between ordinary words also returns a persisted, unmasked checkpoint.
   This happened in all three real sessions of the probe.

On that baseline, `app/src/lib/secrets.js:151` and `cli/internal/board/secrets.go:111` counted all characters toward
an eight-character minimum. `cli/internal/redact/redact.go:85` trims whitespace when constructing
matches but excludes a trimmed value below eight characters. Ordinary shell substitution removes
a trailing newline, so the accepted file value has a common representation the masker cannot match.
The same mismatch can arise for padded values accepted by the local CLI.

The correction aligns acceptance with masking at the console and daemon/CLI boundaries, preserves
valid file bytes and withholds unsafe existing values. Its regression coverage includes the
console/sealed-store path, a real wrapper command using command substitution, and board-write
protection. The general masking floor remains unchanged so ordinary short words are not censored.

## Separate observation and limits

- A 390 px resize of a real board with pending rules produced a 495 px document. The off-screen
  Rules tab's accessibility text appeared outside the scrolling tab strip. Filed as note
  `duty_01M8XFE5AF8T30BSPBBPGJBWE1`; the secret cards fit, and this is not the data-path blocker.
- Machines need the corrected CLI daemon for legacy-value protection. Upgrade the board and run
  `alt update altlimit/dutyboard && dutyboard --service` on each machine as documented in the README.
- Linux execution and Windows compilation were verified; native Windows keyring, signals and
  installer behavior were not exercised. Hosted upgrades/releases were not triggered or observed.
- Throwaway harnesses, logs and screenshots remain under ignored `dist/verification/` in the
  acceptance worktree, not in this commit. The test daemons and Vite were stopped afterward.
  Port 9391 belonged to a pre-existing emulator from an older, deleted worktree; it was reused
  with disposable test accounts/boards and left running. No production instance was used.
- This report changes only `docs/`, which triggers neither product release workflow.
