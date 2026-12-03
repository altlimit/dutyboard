# Deploy workflow watching: combined acceptance

Duty: `duty_01M8XZT1DFYP6Q1QZGHY6Y1086`.
Baseline: landed `dcf0482773a60a7bf15eb1eb3befc91b419d6db6`.
Checked on 2026-12-03 with the registered tools.

**Combined acceptance passes.** The four landed pieces deliver the requested behavior together.
This duty changes only this verification report; no product-code correction was needed.

## Combined behavior

A throwaway acceptance harness used the real console, function and daemon, with local bare git
remotes and a scripted `gh` executable. In Settings it saved `deploy-site.yml, release.yml` for
the main repository and `tools.yml` for a second repository, then let real duty sessions commit,
integrate and complete their work.

CLI-only success reported `release.yml` without a missing-site warning; CLI-only
failure filed a fix duty; site-only success reported only the site workflow; a commit with both
workflows reported the site success and release failure independently. Successful runs with the
actual site/CLI job names skipped as stale produced `Not deployed`, rather than `Deployed`.
Failure duties retained their originating duty and run reference, included the failing log, and
masked the synthetic board secret placed in that log.

When neither workflow started, the real daemon posted `Nothing to deploy` after its normal
three-minute grace, with no failure or missing-site report. A duty landing both repositories
reported the main site's success and the secondary workflow's failure separately; the latter's
fix brief told its builder to open `tools` with `duty_repo_open`.

The composed harness passed **37 checks, zero failures**. Its fixture used the actual job names
from the landed release workflows to check both stale-site and stale-CLI classification.

## Verification

- All stages of the full board-registered command passed: web/function/site builds, deploy
  packaging, repository JavaScript checks and syntax checks, CLI vet/tests/build, desktop
  TypeScript/build, host vet/tests and Windows vet. The desktop stage initially exhausted
  `/tmp`; its successful retry used worktree scratch space for that build stage.
- The API smoke suite passed **458 checks, zero failures** on a fresh in-memory emulator at
  `127.0.0.1:9491`, provisioned from this checkout.
- The unchanged runner smoke suite passed **146 checks, zero failures**, including its
  push-to-deploy note assertion, real local git integration, session cleanup and sandbox checks.
- Targeted Go race tests passed for classification/following, deployment notes, independent
  repository watches and preservation of landed commits across retries/restarts.
- `scripts/repos-browser.mjs` passed at **1280 px and 390 px**, in light and dark themes.
  It exercised Settings and board creation, legacy workflow round trips, ordered lists,
  secondary deploy settings, member access, keyboard focus, invalid inputs, stale drafts,
  reloads and repository removal/replacement. The combined Settings screenshot was also inspected.

Throwaway scripts, logs and the inspected screenshot are under ignored `dist/verification/` in
this duty's worktree. The supervisor stopped its emulator and Vite, and the runner harnesses
stopped their daemons. These fixture scripts and outputs are not committed.

## Review and limits

- Traced Settings drafts and payloads through the shared profile handlers, Go profile decoding,
  integration records, per-repository watches and the duty notes/fix-duty API.
- Profile mutations retain owner-only access; setup proposals require the holder of an active
  setup duty. REST and MCP use the same handlers. Workflow lists and names are bounded and
  validated before the guarded board write. Older clients preserve a stored list when they
  resend its first workflow.
- Watches use each repository's landed SHA and clone, including a landing retained through a
  no-op integration retry or session restart. The bounded shared run listing and independent
  outcome reporting avoid one workflow concealing another's failure. Failure logs use the
  existing masking and clipping path, and fix duties retain run-based deduplication.
- The GitHub boundary in local end-to-end verification is scripted. No production workflow,
  hosted upgrade, release publication or native Windows runtime is exercised by this check.
- Daemons need updating for multiple-workflow and additional-repository watches to take effect.
  Existing daemons follow only the legacy first workflow. Upgrade the board's function/console
  and each machine's CLI daemon, then save the required filenames in Settings.
- This board's current profile still names only `deploy-site.yml`. To watch CLI releases too,
  its owner must save `deploy-site.yml, release.yml` in the main repository's Workflow files.
  This acceptance check does not change the production board profile.
- Root `npm ci` reported one moderate and five high audit findings in the existing lockfile;
  the desktop frontend install reported none. Filed the out-of-scope dependency observation as
  note `duty_01M8Y0F040YBE2FB1DXZB5EDRM`; no dependency files changed.
- This report changes only `docs/`, which triggers neither release workflow.
