# Secrets and more: combined acceptance check

Duty: `duty_01M8XEC3H8MWGY582NG4F2KV8R`.
Baseline: landed `7dd3d178aaa3d101f280583a3783d31e42e7ea19`.
Checked on 2026-12-03, using the registered Node, npm, Go, emulator and Playwright tools.

**Acceptance is blocked by the minimum-length disclosure below.** The normal user journey works,
but the validation and masking boundaries do not agree for a short file value with padding.
No product code was changed during this check.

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

## Blocking finding: padding satisfies validation but not masking

Reproduced with a synthetic value, through the real browser, function, daemon and session wrapper:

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

`app/src/lib/secrets.js:151` and `cli/internal/board/secrets.go:111` count all characters toward
an eight-character minimum. `cli/internal/redact/redact.go:85` trims whitespace when constructing
matches but excludes a trimmed value below eight characters. Ordinary shell substitution removes
a trailing newline, so the accepted file value has a common representation the masker cannot match.
The same mismatch can arise for padded values accepted by the local CLI.

The fix must align accepted values with what can be masked. Reject padding-only/too-short meaningful
values consistently at the console and daemon/CLI boundaries, or provide another explicit safe
policy. Preserve valid file bytes; do not silently trim files. Existing stored values must also be
considered before granting them. Add regression coverage that fails on this baseline, including the
console/sealed-store path, a real wrapper command using command substitution, and board-write
protection. Do not lower the general masking floor and accidentally redact ordinary short words.

## Separate observation and limits

- A 390 px resize of a real board with pending rules produced a 495 px document. The off-screen
  Rules tab's accessibility text appeared outside the scrolling tab strip. Filed as note
  `duty_01M8XFE5AF8T30BSPBBPGJBWE1`; the secret cards fit, and this is not the data-path blocker.
- Linux execution and Windows compilation were verified; native Windows keyring, signals and
  installer behavior were not exercised. Hosted upgrades/releases were not triggered or observed.
- Throwaway harnesses, logs and screenshots remain under ignored `dist/verification/` in the
  acceptance worktree, not in this commit. The test daemons and Vite were stopped afterward.
  Port 9391 belonged to a pre-existing emulator from an older, deleted worktree; it was reused
  with disposable test accounts/boards and left running. No production instance was used.
- This report changes only `docs/`, which triggers neither product release workflow.
