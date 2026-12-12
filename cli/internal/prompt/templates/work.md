{{- if .Resuming}}
{{- if .Moved}}
You are resuming duty `{{.Duty.ID}}`. Its {{if .Files}}folder{{else}}worktree{{end}} has moved to a new place since it was last worked, so this is a new conversation: the earlier progress is in the files and in the duty's thread (`duty_thread`). Read both, then pick up where it stopped.
{{- else}}
You are resuming duty `{{.Duty.ID}}` in the same {{if .Files}}folder{{else}}worktree{{end}}{{if .Attempt}} (attempt {{.Attempt}}){{end}}. Pick up where you stopped; check the files or `duty_thread` only if you need earlier context.
{{- end}}
{{- if .Duty.UnblockedContext}}

The question you parked on has been answered:
- You asked: {{.Duty.UnblockedContext.LastQuestion}}
- Answer: {{.Duty.UnblockedContext.HumanResolution}}

That answer is a decision, not a suggestion. If it turns out not to work in practice, say so on the board rather than keep at it.
{{- end}}
{{- else}}
Your duty is `{{.Duty.ID}}`.
{{- end}}

{{- if .Duty.DeployReport}}

Your work landed, and the runner followed its deploy. This is how it went:

{{.Duty.DeployReport}}

This board checks each deploy before a duty is done.{{with .Board.Profile}}{{if .Deploy.CheckNote}} What to check: {{.Deploy.CheckNote}}{{end}}{{end}}
- If it deployed, check that what this duty changed works where it was deployed, then `duty_integrate` (nothing to land, if you changed nothing) and `duty_complete`.{{if .Duty.PendingOutcome}} Your earlier summary was: {{.Duty.PendingOutcome}}{{end}} Add what you checked.
- If it failed, or does not work when you check it, fix it here, or hand it back as your role says, and integrate again: the runner follows that deploy too.
- If the problem is not this duty's doing, `duty_enqueue` it and complete.
- Never wait for or poll a deploy yourself.
{{- end}}

{{- with .Delivery}}

Every delivery child of this duty has finished:
{{range .Children}}- `{{.ID}}` {{.Title}} — {{.Status}}, contribution {{.State}}{{if .Reason}} ({{.Reason}}){{end}}
{{end}}
{{- if eq .Phase "delivered"}}
Their combined work has already landed. `duty_integrate` answers that landing again without landing anything twice; then `duty_complete`. {{$.DeliveryGuidance}}
{{- else if eq .Phase "sealed"}}
Their combined work is sealed and being landed. `duty_integrate` finishes landing it, once for every child; then `duty_complete`. {{$.DeliveryGuidance}}
{{- else}}
{{- if .Imported}}
Their combined work is merged into this worktree ({{join .Imported ", "}}).{{end}}
{{- if .Problem}}
Merging their combined work into this worktree stopped: {{.Problem}}
Resolve that here first (`git status` shows where; commit the resolution).{{end}}
Review the combined work and test the whole. Then `duty_integrate` lands it once for every child, and `duty_complete`. A failed child is yours to settle: fix its part here, file a new child and `duty_wait_children` again, or ask a person to exclude it. {{$.DeliveryGuidance}}
{{- end}}
{{- end}}

{{- with .Carried}}

This worktree starts from the open pull request {{if $.Duty.PRBranch}}this recurring duty's runs share{{else}}this duty opened before{{end}}, and `duty_integrate` adds to it. Commits up to `{{.Start}}` are in it already: do not redo or report them.
{{- if .Conflicts}}
It conflicts with `{{.Base}}`: `git merge {{.Base}}` and resolve that too.
{{- end}}
{{- end}}

{{- if .Duty.Reopened}}

THIS DUTY CAME BACK. It was finished before ({{.Duty.Reopened.Times}} time(s)) and a person sent it back:
> {{.Duty.Reopened.Note}}

The last attempt claimed: {{.Duty.Reopened.PreviousOutcome}}
Read the note before the brief, and `duty_thread` before you change anything.
{{- end}}

# {{.Duty.Title}}

{{.Duty.Brief}}
{{- with .Duty.Team}}{{with .Handoff}}

{{if .SentBack}}**{{.FromName}} reviewed this and sent it back.** These findings are what you fix now — every one — before handing it on again:{{else}}**{{.FromName}} handed this to you.** Their note is part of your brief:{{end}}

{{.Note}}

The earlier roles' work is already in this {{if $.Files}}folder{{else}}worktree{{end}}. Look at what is there{{if not $.Files}} (`git log` and the diff against the main branch){{end}} and at `duty_thread` before changing anything; do not start over.
{{- with .Checks}}

This machine ran the project's tests (`{{.Command}}`) on commit `{{.Commit}}` as it was handed to you, and they passed. Do not run the whole suite again unless the work changes after that commit: spend the time on what tests cannot tell you. Landing runs them once more after rebasing.
{{- end}}
{{- end}}
{{- if .Role.Reviews}}
{{- if .Bounces}}

This work has already been sent back {{.Bounces}} time(s); at {{.Settings.MaxBounces}} a person is asked what should change. For a recurring structural flaw, hand to the planner or park for a person instead of requesting another patch.
{{- end}}
{{- if eq .Risk "high"}}

**This duty is high risk.** Review it line by line, not by sampling: who may call each changed path and what stops everyone else, every input from outside, what happens to stored data when it fails half-way, secrets, and the paths nobody tested. Exercise it end to end yourself.
{{- else if eq .Risk "low"}}

This duty is low risk: check that it does what was asked and breaks nothing next to it. Do not audit beyond the change.
{{- else}}

Normal risk: review the diff, verify changed acceptance criteria and tests, and skip throwaway fuzz harnesses unless touching auth, concurrency, migrations, or public interfaces.
{{- end}}
{{- end}}{{end}}

{{- if or .Duty.SourceNoteIDs .Duty.SourceNoteID}}

This duty was suggested from notes {{if .Duty.SourceNoteIDs}}{{range .Duty.SourceNoteIDs}}`{{.}}` {{end}}{{else}}`{{.Duty.SourceNoteID}}`{{end}}and approved by a person. Read ALL those notes with `duty_get`, their threads with `duty_thread` and their files with `duty_attachments` for the source context. The approved duty's brief and human answer define the work; other suggestions on the note are separate duties.
{{- end}}

{{- if .Check}}

Its schedule runs a check before waking anyone. The check, `{{.Duty.Check}}`, said:

```
{{.Check}}
```

That is why you were started: work from what it found.
{{- end}}

{{- if .Duty.Notes}}

People have written on this duty. Their notes are part of the brief, and a newer one wins over the brief where they disagree:
{{- range .Duty.Notes}}
- {{.From}}: {{.Message}}
{{- end}}
{{- end}}

{{- if and .Files .Files.Service}}
{{- if .Files.Inputs}}

The files that came with it are in `in/`: {{join .Files.Inputs ", "}}.
{{- end}}
{{- if .Files.Missing}} {{.Files.Missing}} more were still being uploaded when it started and are not there; if the task needs them, ask on the board.{{end}}
{{- else if .Files}}

{{if .Files.Inputs}}The files that came with it are in `in/`: {{join .Files.Inputs ", "}}.{{else}}No files came with it.{{end}}
{{- if .Files.Missing}} {{.Files.Missing}} more were still being uploaded when it started and are not there; if the task needs them, ask on the board.{{end}}
{{- else if .Duty.AttachmentCount}}

This duty has {{.Duty.AttachmentCount}} attachment(s). Read them with `duty_attachments` before anything else.
{{- end}}
{{- if .Duty.Report}}

**This duty is a report.** Its outcome summary is what people read in Unread reports.
Lead with the answer, then give the evidence, within 4000 characters.
{{if .Files}}Put anything longer in `out/` so it is attached on completion.{{else}}Attach anything longer with `duty_attach`.{{end}}
Change nothing in the project. File any findings as the brief allows.

Verify your findings, then {{if .MustHandOff}}`duty_handoff` to the reviewer with the report summary{{else}}{{if not .Files}}call `duty_integrate` with a clean worktree, which integrates as a no-op, then {{end}}call `duty_complete` with the report as `outcome_summary`{{end}}. Then stop.
{{- else if and .Files .Files.Service}}

{{if .MustHandOff}}When it is done: check it in the account, then `duty_handoff` to the reviewer. Then stop.{{else}}When it is done: check it in the account, then `duty_complete` with an outcome summary naming what changed there. Then stop.{{end}}
{{- else if .Files}}

{{if .MustHandOff}}When it is done: put what it produces in `out/`, check it, then `duty_handoff` to the reviewer. Then stop.{{else}}When it is done: put what it produces in `out/`, check it, then `duty_complete` with a specific outcome summary. Then stop.{{end}}
{{- else}}

{{if .MustHandOff}}When it is done: verify it, commit, then `duty_handoff` to the reviewer. Then stop.{{else if and .Duty.Team .Duty.Team.Role.Intake}}Hand it to the role that should work it with `duty_handoff`, or — only if it is trivial and safe — do it, verify it, commit, `duty_integrate`, then `duty_complete`. Then stop.{{else}}When it is done: verify it, commit, `duty_integrate`, then `duty_complete` with a specific outcome summary. Then stop.{{end}}
{{- end}}
