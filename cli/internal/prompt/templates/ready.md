{{- /* Steps 2–6 of a setup duty, which a setup on a new repository shares. */ -}}
{{define "ready" -}}
2. This is an ordinary developer machine. Use what it already has: the tools listed in your system prompt first, then PATH and the usual install locations.
3. Download what is missing into `$DUTYBOARD_TOOLS/<name>/<version>/` from the official source, and register it with `tools_register` — that is how every later session on this machine finds it, so nothing is downloaded twice. The project's own package managers (`npm ci`, `pip install` into a venv, and so on) are fine as usual. Only something that needs admin rights or a person to accept a licence goes on the board, as `needs_decision` with the exact command to run.
4. Prove each tool works by running it (for example its `--version`); register any tool you found already installed too, with its path.
5. Record what you established with `board_profile_propose`:
   - `toolchain`: every tool the project needs, with versions;
   - `test_command`: the command that runs the whole test suite from the project root, if you found one;
   - `test_command` and `prep` are run with bash from the worktree root (Git Bash on Windows), so write them as bash: `cd tests/e2e && npm ci`, not `pushd`/`cmd` or PowerShell syntax;
   - `worktree`: `prep` (what makes a fresh checkout ready, e.g. `npm ci`), `prep_inputs` (the lockfiles that mean prep must run again), `cache` (expensive ignored folders worth reusing, e.g. `node_modules`), and `copy` (files git does not carry that the project needs to run, e.g. `.env`). Those files are copied into every worktree from `{{.LocalDir}}` on this machine; if one is not there, ask on the board for a person to put it there — never invent a secret;
   - `deploy`: how the main repository ships. Use `ci` for deploys on push to the default branch, `ci-dispatch` if the deploy needs `workflow_dispatch`, `command` for a deploy script, or `none` if nothing deploys. For CI, put the workflow filenames in `workflows` (up to five). For a deploy script, record its `command`.
   - do the same for each of the board's other repositories. Record its `test_command`, `worktree` and `deploy` under `repos` in `board_profile_propose`, by name.
6. Only the project's needs go on the board. What this session was or was not allowed to run is the runner's configuration, not the project's: work around a refused command and leave it out of what you record and raise.
{{- end}}

{{define "detected-deploy" -}}
{{if .Detected -}}
# What the daemon read from .github/workflows

Confirm what each workflow runs before recording `deploy`.

- Main repository — {{.Detected}}.
{{- range $repo := .Repos}}{{with $repo.Detected}}
- `{{$repo.Name}}` — {{.}}.
{{- end}}{{end}}
{{- end}}
{{- end}}
