package daemon

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/altlimit/dutyboard/cli/internal/board"
	"github.com/altlimit/dutyboard/cli/internal/deploy"
	"github.com/altlimit/dutyboard/cli/internal/state"
	"github.com/altlimit/dutyboard/cli/internal/worktree"
)

const landedSHA = "0123456789abcdef0123456789abcdef01234567"

type shipBoard struct {
	mu    sync.Mutex
	notes []string
	fixes []map[string]string
}

func (b *shipBoard) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	b.mu.Lock()
	defer b.mu.Unlock()
	switch r.URL.Path {
	case "/duty/checkpoint", "/duty/enqueue":
		var raw map[string]any
		if err := json.NewDecoder(r.Body).Decode(&raw); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		body := map[string]string{}
		for k, v := range raw {
			if k != "delivery_protocol" {
				body[k] = fmt.Sprint(v)
			}
		}
		if r.URL.Path == "/duty/checkpoint" {
			b.notes = append(b.notes, body["message"])
			_, _ = io.WriteString(w, "{}")
			return
		}
		b.fixes = append(b.fixes, body)
		_ = json.NewEncoder(w).Encode(map[string]string{"duty_id": fmt.Sprintf("duty_fix_%d", len(b.fixes))})
	case "/machine/state":
		_, _ = io.WriteString(w, "{}")
	default:
		http.NotFound(w, r)
	}
}

func (b *shipBoard) reports() ([]string, []map[string]string) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return slices.Clone(b.notes), slices.Clone(b.fixes)
}

type shipGitHub struct {
	list func(repo, commit string) ([]deploy.Run, error)
	jobs map[int64][]deploy.Job
}

func (g shipGitHub) Runs(_ context.Context, repo, commit string) ([]deploy.Run, error) {
	return g.list(repo, commit)
}

func (g shipGitHub) Jobs(_ context.Context, _ string, id int64) ([]deploy.Job, error) {
	return g.jobs[id], nil
}

func shipRun(name string, id int64, status, conclusion string) deploy.Run {
	return deploy.Run{ID: id, Path: ".github/workflows/" + name, Status: status, Conclusion: conclusion,
		URL: fmt.Sprintf("https://github.com/owner/repo/actions/runs/%d", id)}
}

func TestDeploymentReports(t *testing.T) {
	t.Setenv("PATH", t.TempDir()) // FailedLog must never query real runs for the fixture IDs.
	releaseOK := shipRun("release.yml", 42, "completed", "success")
	releaseFail := shipRun("release.yml", 42, "completed", "failure")
	siteOK := shipRun("deploy-site.yml", 43, "completed", "success")
	siteFail := shipRun("deploy-site.yml", 43, "completed", "failure")
	siteRunning := shipRun("deploy-site.yml", 43, "in_progress", "")
	siteSkipped := shipRun("deploy-site.yml", 43, "completed", "skipped")
	unrelated := shipRun("ci.yml", 44, "completed", "failure")

	const releasePassed = "Deployed: release.yml passed for 0123456789ab — https://github.com/owner/repo/actions/runs/42"
	const releaseFailed = "release.yml failed for 0123456789ab (https://github.com/owner/repo/actions/runs/42). Filed duty_fix_1 to fix it."
	const sitePassed = "Deployed: deploy-site.yml passed for 0123456789ab — https://github.com/owner/repo/actions/runs/43"
	const nothing = "Nothing to deploy for 0123456789ab: neither deploy-site.yml nor release.yml started for this commit."

	for _, tc := range []struct {
		name       string
		runs       []deploy.Run
		later      []deploy.Run // visible only after the daemon has posted the first note
		jobs       []deploy.Job
		err        error
		legacy     bool
		wantNotes  []string
		wantFailed []deploy.Run
	}{
		{name: "CLI only", runs: []deploy.Run{releaseOK}, wantNotes: []string{releasePassed}},
		{name: "CLI only fails", runs: []deploy.Run{releaseFail}, wantNotes: []string{releaseFailed}, wantFailed: []deploy.Run{releaseFail}},
		{name: "site only", runs: []deploy.Run{siteOK}, wantNotes: []string{sitePassed}},
		{name: "failed release is reported while the site is still running", runs: []deploy.Run{siteRunning, releaseFail},
			later: []deploy.Run{siteOK, releaseFail}, wantNotes: []string{releaseFailed, sitePassed}, wantFailed: []deploy.Run{releaseFail}},
		{name: "both fail", runs: []deploy.Run{siteFail, releaseFail},
			wantNotes: []string{
				"deploy-site.yml failed for 0123456789ab (https://github.com/owner/repo/actions/runs/43). Filed duty_fix_1 to fix it.",
				strings.Replace(releaseFailed, "duty_fix_1", "duty_fix_2", 1),
			}, wantFailed: []deploy.Run{siteFail, releaseFail}},
		{name: "neither", runs: []deploy.Run{unrelated}, wantNotes: []string{nothing}},
		{name: "late release", runs: []deploy.Run{unrelated}, later: []deploy.Run{releaseOK}, wantNotes: []string{nothing, releasePassed}},
		{name: "superseded", runs: []deploy.Run{siteOK}, jobs: []deploy.Job{
			{Name: "build", Conclusion: "success"}, {Name: "publish", Conclusion: "skipped"}, {Name: "deploy", Conclusion: "skipped"},
		}, wantNotes: []string{"Not deployed: deploy-site.yml passed for 0123456789ab but skipped publish, deploy — usually because a newer commit superseded this one. https://github.com/owner/repo/actions/runs/43"}},
		{name: "already published rerun", runs: []deploy.Run{siteOK}, jobs: []deploy.Job{
			{Name: "publish", Conclusion: "skipped"}, {Name: "deploy", Conclusion: "success"},
		}, wantNotes: []string{sitePassed}},
		{name: "run-level skip", runs: []deploy.Run{siteSkipped},
			wantNotes: []string{"Not deployed: deploy-site.yml was skipped for 0123456789ab. https://github.com/owner/repo/actions/runs/43"}},
		{name: "still running", runs: []deploy.Run{siteRunning},
			wantNotes: []string{"deploy-site.yml was still in_progress for 0123456789ab after 1 second; the runner stopped following it — https://github.com/owner/repo/actions/runs/43"}},
		{name: "first listing error", err: errors.New("no GitHub remote"),
			wantNotes: []string{"Did not see deploy-site.yml, release.yml finish for 0123456789ab: no GitHub remote"}},
		{name: "legacy workflow", runs: []deploy.Run{siteOK, releaseFail}, legacy: true, wantNotes: []string{sitePassed}},
		{name: "legacy workflow missing", legacy: true,
			wantNotes: []string{"Nothing to deploy for 0123456789ab: deploy-site.yml did not start for this commit."}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			fake := &shipBoard{}
			srv := httptest.NewServer(fake)
			defer srv.Close()
			const repo = "main clone"
			calls := 0
			g := shipGitHub{
				list: func(dir, commit string) ([]deploy.Run, error) {
					if dir != repo || commit != landedSHA {
						t.Errorf("listed %q at %q; want %q at %q", dir, commit, repo, landedSHA)
					}
					calls++
					notes, _ := fake.reports()
					if tc.later != nil && len(notes) > 0 {
						return tc.later, nil
					}
					return tc.runs, tc.err
				},
				jobs: map[int64][]deploy.Job{43: tc.jobs},
			}
			d := &Daemon{github: g, api: board.New(srv.URL, "key"), log: log.New(io.Discard, "", 0)}
			run := &Run{Board: "b", DutyID: "duty_landed", Agent: "m/1", Title: "Ship the change"}
			profile := board.Deploy{Method: "ci", Workflow: "deploy-site.yml"}
			if !tc.legacy {
				profile.Workflow = "ignored.yml"
				profile.Workflows = []string{"deploy-site.yml", "release.yml"}
			}
			d.followDeploy(t.Context(), run, landing{worktree.Spec{Repo: repo}, landedSHA, profile}, deploy.Options{
				Poll: 3 * time.Millisecond, Grace: 25 * time.Millisecond, Late: 80 * time.Millisecond, Within: 130 * time.Millisecond,
			}, nil)
			notes, fixes := fake.reports()
			if !slices.Equal(notes, tc.wantNotes) || len(fixes) != len(tc.wantFailed) {
				t.Fatalf("notes = %q, fixes = %v; want notes %q and %d fixes", notes, fixes, tc.wantNotes, len(tc.wantFailed))
			}
			if tc.err != nil && calls != 1 {
				t.Fatalf("retried a first listing error, %d calls", calls)
			}
			for i, result := range tc.wantFailed {
				fix, name := fixes[i], filepath.Base(result.Path)
				if fix["title"] != "Fix the failed deploy of 0123456789ab ("+name+")" ||
					fix["external_ref"] != fmt.Sprintf("deploy-failed:%d", result.ID) ||
					fix["priority"] != "immediate_blocker" || fix["spawned_by"] != run.DutyID ||
					!strings.Contains(fix["brief"], name+" finished failure") ||
					strings.Contains(fix["brief"], "duty_repo_open") {
					t.Fatalf("unexpected fix for %s: %v", name, fix)
				}
			}
		})
	}
}

func TestMissingDispatchedDeployment(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("the gh transport double is a POSIX shell script")
	}
	dir := t.TempDir()
	t.Setenv("PATH", dir)
	script := "#!/bin/sh\n[ \"$*\" = 'workflow run release.yml --ref main' ]\n"
	if err := os.WriteFile(filepath.Join(dir, "gh"), []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	fake := &shipBoard{}
	srv := httptest.NewServer(fake)
	defer srv.Close()
	g := shipGitHub{list: func(_, _ string) ([]deploy.Run, error) {
		r := shipRun("release.yml", 42, "completed", "success")
		r.Event = "push"
		return []deploy.Run{r}, nil
	}}
	d := &Daemon{github: g, api: board.New(srv.URL, "key"), log: log.New(io.Discard, "", 0)}
	run := &Run{Board: "b", DutyID: "duty_ci", Agent: "m/1"}
	d.followDeploy(t.Context(), run, landing{worktree.Spec{Repo: dir, Base: "main"}, landedSHA,
		board.Deploy{Method: "ci-dispatch", Workflows: []string{"--repo=other/project", "release.yml"}}},
		deploy.Options{Poll: 2 * time.Millisecond, Grace: 15 * time.Millisecond, Late: 90 * time.Millisecond, Within: 150 * time.Millisecond}, nil)
	notes, fixes := fake.reports()
	want := []string{
		"Could not start --repo=other/project for 0123456789ab: a workflow name cannot start with a dash",
		"Did not see release.yml start for 0123456789ab after dispatching it.",
	}
	if !slices.Equal(notes, want) || len(fixes) != 0 {
		t.Fatalf("notes = %q, fixes = %v; want notes %q and no fixes", notes, fixes, want)
	}
}

func TestWatchDeploymentPrerequisites(t *testing.T) {
	t.Setenv("PATH", t.TempDir()) // no gh
	for _, tc := range []struct {
		name, commit string
		profile      *board.Profile
		want         []string
	}{
		{name: "no profile", commit: landedSHA},
		{name: "no push", profile: &board.Profile{Deploy: board.Deploy{Method: "ci", Workflow: "release.yml"}}},
		{name: "no CI", commit: landedSHA, profile: &board.Profile{Deploy: board.Deploy{Method: "command"}}},
		{name: "no named workflow", commit: landedSHA, profile: &board.Profile{Deploy: board.Deploy{Method: "ci"}},
			want: []string{"CI deploys 0123456789ab, but the board's profile names no workflow, so the runner did not watch it."}},
		{name: "no GitHub CLI", commit: landedSHA, profile: &board.Profile{Deploy: board.Deploy{Method: "ci", Workflows: []string{"site.yml", "release.yml"}}},
			want: []string{"CI (site.yml, release.yml) deploys 0123456789ab; not watched, because the GitHub CLI (gh) is not installed or not signed in on this machine."}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			fake := &shipBoard{}
			srv := httptest.NewServer(fake)
			defer srv.Close()
			d := &Daemon{api: board.New(srv.URL, "key"), log: log.New(io.Discard, "", 0)}
			run := &Run{Board: "b", DutyID: "duty_ci", Spec: worktree.Spec{Repo: t.TempDir()}, landed: map[string]string{"": tc.commit}}
			d.watchDeploy(t.Context(), run, board.BoardView{Profile: tc.profile}, deploy.Options{})
			d.wg.Wait()
			notes, fixes := fake.reports()
			if !slices.Equal(notes, tc.want) || len(fixes) != 0 {
				t.Fatalf("notes = %q, fixes = %v; want %q and no fixes", notes, fixes, tc.want)
			}
		})
	}
}

func TestWatchOtherRepository(t *testing.T) {
	t.Setenv("PATH", t.TempDir()) // FailedLog must not query GitHub for the fixture run.
	const label = "0123456789ab in `tools`"
	unrelated := shipRun("release.yml", 55, "completed", "failure")
	for _, tc := range []struct {
		name, method, commit string
		runs                 []deploy.Run
		jobs                 []deploy.Job
		wantNote             string
		wantFix              bool
	}{
		{name: "failed", method: "ci", commit: landedSHA, wantFix: true,
			runs:     []deploy.Run{shipRun("tools.yml", 42, "completed", "failure")},
			wantNote: "tools.yml failed for " + label + " (https://github.com/owner/repo/actions/runs/42). Filed duty_fix_1 to fix it."},
		{name: "no deploy ran", method: "ci", commit: landedSHA, runs: []deploy.Run{unrelated},
			wantNote: "Nothing to deploy for " + label + ": tools.yml did not start for this commit."},
		{name: "stale skipped", method: "ci", commit: landedSHA,
			runs:     []deploy.Run{shipRun("tools.yml", 42, "completed", "success")},
			jobs:     []deploy.Job{{Name: "publish", Conclusion: "skipped"}, {Name: "deploy", Conclusion: "skipped"}},
			wantNote: "Not deployed: tools.yml passed for " + label + " but skipped publish, deploy — usually because a newer commit superseded this one. https://github.com/owner/repo/actions/runs/42"},
		{name: "none", method: "none", commit: landedSHA},
		{name: "command", method: "command", commit: landedSHA},
		{name: "no landing", method: "ci"},
		{name: "no clone", method: "ci", commit: landedSHA,
			wantNote: "Did not see tools.yml finish for " + label + ": the repository has no clone on this machine."},
	} {
		t.Run(tc.name, func(t *testing.T) {
			fake := &shipBoard{}
			srv := httptest.NewServer(fake)
			defer srv.Close()
			d, run := redactionDaemon(t, srv.URL, io.Discard)
			if tc.name != "no clone" {
				d.workspaces[workspaceKey(run.Board, "tools")] = t.TempDir()
			}
			if tc.commit != "" {
				run.landed = map[string]string{"tools": tc.commit}
			}
			d.github = shipGitHub{
				list: func(repo, commit string) ([]deploy.Run, error) {
					if tc.wantNote == "" || repo == "" || commit != landedSHA {
						t.Errorf("unexpected GitHub call for %q in %q", commit, repo)
						return nil, errors.New("unexpected GitHub call")
					}
					return tc.runs, nil
				},
				jobs: map[int64][]deploy.Job{42: tc.jobs},
			}
			view := board.BoardView{Profile: &board.Profile{
				Deploy: board.Deploy{Method: "none"},
				Repos: []board.Repo{{Name: "tools", Deploy: board.Deploy{
					Method: tc.method, Workflows: []string{"tools.yml"},
				}}},
			}}
			d.watchDeploy(t.Context(), run, view, deploy.Options{
				Poll: 2 * time.Millisecond, Grace: 15 * time.Millisecond, Late: 40 * time.Millisecond, Within: time.Second,
			})
			d.wg.Wait()

			notes, fixes := fake.reports()
			var want []string
			if tc.wantNote != "" {
				want = []string{tc.wantNote}
			}
			if !slices.Equal(notes, want) || (len(fixes) != 0) != tc.wantFix {
				t.Fatalf("notes = %q, fixes = %v; want %q, want fix = %t", notes, fixes, want, tc.wantFix)
			}
			if tc.wantFix {
				if len(fixes) != 1 {
					t.Fatalf("wanted one fix, got %v", fixes)
				}
				fix := fixes[0]
				if fix["title"] != "Fix the failed deploy of "+label+" (tools.yml)" ||
					fix["external_ref"] != "deploy-failed:42" ||
					!strings.Contains(fix["brief"], "tools.yml finished failure for "+label) ||
					!strings.Contains(fix["brief"], "Open `tools` with `duty_repo_open`") {
					t.Fatalf("unexpected fix: %v", fix)
				}
			}
		})
	}
}

func TestWatchOtherRepositoryWithoutMainGitHubAccess(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("the gh transport double is a POSIX shell script")
	}
	root := t.TempDir()
	main, tools := filepath.Join(root, "main"), filepath.Join(root, "tools")
	for _, clone := range []string{main, tools} {
		if err := os.Mkdir(clone, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	t.Setenv("PATH", root)
	const toolsCommit = "abcdef0123456789abcdef0123456789abcdef01"
	script := `#!/bin/sh
case "${PWD##*/}:$*" in
  'main:auth status') exit 1 ;;
  'tools:auth status') : > authenticated ;;
  'tools:workflow run tools.yml --ref tools-base')
    [ -f authenticated ] || exit 1
    : > dispatched
    ;;
  'tools:api repos/{owner}/{repo}/actions/runs?head_sha=` + toolsCommit + `&per_page=100')
    [ -f dispatched ] || exit 1
    printf '%s\n' '{"total_count":1,"workflow_runs":[{"id":42,"path":".github/workflows/tools.yml","status":"completed","conclusion":"success","event":"workflow_dispatch","html_url":"https://example.test/run/42"}]}'
    ;;
  'tools:api repos/{owner}/{repo}/actions/runs/42/jobs?filter=latest&per_page=100')
    printf '%s\n' '{"total_count":1,"jobs":[{"name":"publish","conclusion":"success"}]}'
    ;;
  *) exit 1 ;;
esac
`
	if err := os.WriteFile(filepath.Join(root, "gh"), []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	fake := &shipBoard{}
	srv := httptest.NewServer(fake)
	defer srv.Close()
	d, run := redactionDaemon(t, srv.URL, io.Discard)
	run.Spec = worktree.Spec{Repo: main, Base: "main"}
	run.landed = map[string]string{"": landedSHA, "tools": toolsCommit}
	d.workspaces[workspaceKey(run.Board, "tools")] = tools
	view := board.BoardView{Profile: &board.Profile{
		Deploy: board.Deploy{Method: "ci", Workflow: "release.yml"},
		Repos: []board.Repo{{Name: "tools", DefaultBranch: "tools-base",
			Deploy: board.Deploy{Method: "ci-dispatch", Workflows: []string{"tools.yml"}}}},
	}}
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	d.watchDeploy(ctx, run, view, deploy.Options{})
	d.wg.Wait()
	notes, fixes := fake.reports()
	slices.Sort(notes)
	want := []string{
		"CI (release.yml) deploys 0123456789ab; not watched, because the GitHub CLI (gh) is not installed or not signed in on this machine.",
		"Deployed: tools.yml passed for abcdef012345 in `tools` — https://example.test/run/42",
	}
	if !slices.Equal(notes, want) || len(fixes) != 0 {
		t.Fatalf("notes = %q, fixes = %v; want %q and no fixes", notes, fixes, want)
	}
}

func TestSetupDetectsDeploysInOpenedRepositories(t *testing.T) {
	d, run := redactionDaemon(t, "http://localhost", io.Discard)
	view := board.BoardView{Profile: &board.Profile{Repos: []board.Repo{
		{Name: "tools", DefaultBranch: "tools-base"},
		{Name: "closed", DefaultBranch: "tools-base"},
	}}}
	for _, dir := range d.repoPlaceholders(t.Context(), run, view) {
		workflows := filepath.Join(dir, ".github", "workflows")
		if err := os.MkdirAll(workflows, 0o755); err != nil {
			t.Fatal(err)
		}
		body := []byte("on:\n  push:\n    branches: [tools-base]\njobs:\n  publish: {}\n")
		for _, file := range []string{"binary.yml", "docs.yml"} {
			if err := os.WriteFile(filepath.Join(workflows, file), body, 0o600); err != nil {
				t.Fatal(err)
			}
		}
	}
	run.markOpen("tools")
	for _, repo := range d.promptRepos(t.Context(), run, view) {
		if repo.Detected != "" {
			t.Fatalf("work duty received setup evidence for %s: %s", repo.Name, repo.Detected)
		}
	}
	run.Kind = "setup"
	repos := d.promptRepos(t.Context(), run, view)
	if len(repos) != 2 ||
		!strings.Contains(repos[0].Detected, "Pushes to tools-base can deploy through `binary.yml`, `docs.yml`") ||
		repos[1].Detected != "" {
		t.Fatalf("setup evidence should name both workflows in the opened repository: %+v", repos)
	}
}

func TestIntegrationKeepsLandedCommitsAcrossRetriesAndRestart(t *testing.T) {
	t.Setenv("DUTYBOARD_BRIDGE", "")
	t.Setenv("DUTYBOARD_RUN_TOKEN", "")
	fake := &shipBoard{}
	srv := httptest.NewServer(fake)
	defer srv.Close()
	d, run := redactionDaemon(t, srv.URL, io.Discard)
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()

	newRepo := func(name string) string {
		t.Helper()
		root := t.TempDir()
		bare, clone := filepath.Join(root, "remote.git"), filepath.Join(root, "clone")
		gitIn(t, root, "init", "--bare", "--initial-branch=main", bare)
		gitIn(t, root, "clone", bare, clone)
		gitIn(t, clone, "commit", "--allow-empty", "-m", name+" initial")
		gitIn(t, clone, "push", "origin", "main")
		// Integration can rebase/commit even on a machine with no global git identity.
		gitIn(t, clone, "config", "user.name", "Test")
		gitIn(t, clone, "config", "user.email", "t@example.test")
		return clone
	}
	main, tools := newRepo("main"), newRepo("tools")
	profile := &board.Profile{
		DefaultBranch: "main",
		Deploy:        board.Deploy{Method: "ci", Workflow: "release.yml"},
		Repos: []board.Repo{{Name: "tools", DefaultBranch: "main", TestCommand: "exit 1",
			Deploy: board.Deploy{Method: "ci", Workflows: []string{"tools.yml"}}}},
	}
	view := board.BoardView{ProjectID: run.Board, Profile: profile}
	d.views[run.Board] = view
	d.workspaces[run.Board] = main
	d.workspaces[workspaceKey(run.Board, "tools")] = tools
	run.Spec = d.specFor(ctx, run.Board, run.DutyID, view)
	path, _, err := d.wt.Ensure(ctx, run.Spec)
	if err != nil {
		t.Fatal(err)
	}
	stale := state.RunRecord{Board: run.Board, Agent: run.Agent, Worktree: path}
	if err := state.SaveRunRecord(run.DutyID, &stale); err != nil {
		t.Fatal(err)
	}
	toolsPath, _, err := d.openRepo(ctx, run, view, "tools")
	if err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{path, toolsPath} {
		if err := os.WriteFile(filepath.Join(path, "change.txt"), []byte("new\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		gitIn(t, path, "add", "change.txt")
		gitIn(t, path, "commit", "-m", "Change something")
	}

	integrate := func() (worktree.Result, bool) {
		t.Helper()
		raw := json.RawMessage(`{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"duty_integrate","arguments":{}}}`)
		reply, err := d.MCP(ctx, run.Token, "", raw)
		if err != nil {
			t.Fatal(err)
		}
		var out struct {
			Result struct {
				IsError bool `json:"isError"`
				Content []struct{ Text string }
			}
		}
		if err := json.Unmarshal(reply, &out); err != nil || len(out.Result.Content) == 0 {
			t.Fatalf("integration reply = %s (%v)", reply, err)
		}
		var result worktree.Result
		if err := json.Unmarshal([]byte(out.Result.Content[0].Text), &result); err != nil {
			t.Fatalf("integration result = %s (%v)", reply, err)
		}
		return result, !out.Result.IsError
	}

	first, ok := integrate()
	if ok || first.Commit == "" || run.landedCommit("") != first.Commit || run.landedCommit("tools") != "" {
		t.Fatalf("partial integration = %+v, ok = %t; main = %q, tools = %q", first, ok, run.landedCommit(""), run.landedCommit("tools"))
	}
	records, err := state.RunRecords()
	if err != nil || len(records[run.DutyID].Landed) != 1 || records[run.DutyID].Landed[""] != first.Commit {
		t.Fatalf("partial integration saved %+v (%v); want only the main repository", records[run.DutyID].Landed, err)
	}
	stale.Landed = map[string]string{"": "stale"}
	stale.Session = "session after the push"
	if err := state.SaveRunRecord(run.DutyID, &stale); err != nil {
		t.Fatal(err)
	}

	profile.Repos[0].TestCommand = ""
	second, ok := integrate()
	if !ok || !second.NoOp || run.landedCommit("") != first.Commit || run.landedCommit("tools") == "" {
		t.Fatalf("retry = %+v, ok = %t; main = %q, tools = %q", second, ok, run.landedCommit(""), run.landedCommit("tools"))
	}
	toolsCommit := run.landedCommit("tools")
	third, ok := integrate()
	if !ok || !third.NoOp || run.landedCommit("") != first.Commit || run.landedCommit("tools") != toolsCommit {
		t.Fatalf("retry with no changes lost a commit: %+v, ok = %t", third, ok)
	}
	gitIn(t, main, "remote", "remove", "origin")
	gitIn(t, path, "commit", "--allow-empty", "-m", "Keep this change on the duty branch")
	branch, ok := integrate()
	if !ok || branch.Mode != worktree.ModeBranch || branch.NoOp || run.landedCommit("") != first.Commit {
		t.Fatalf("branch integration replaced a pushed commit: %+v, ok = %t", branch, ok)
	}

	// The duty still belongs to the tools clone it opened if the configured clone has changed.
	d.workspaces[workspaceKey(run.Board, "tools")] = t.TempDir()
	for _, restored := range []*Run{run, {Board: run.Board, DutyID: run.DutyID, Agent: run.Agent, Spec: run.Spec}} {
		if restored != run {
			rec := restored.loadRecord()
			if rec.Session != stale.Session || restored.landedCommit("") != first.Commit || restored.landedCommit("tools") != toolsCommit {
				t.Fatalf("restored record = %+v", rec)
			}
		}
		d.github = shipGitHub{list: func(repo, commit string) ([]deploy.Run, error) {
			switch {
			case sameDir(repo, main) && commit == first.Commit:
				return []deploy.Run{shipRun("release.yml", 42, "completed", "success")}, nil
			case sameDir(repo, tools) && commit == toolsCommit:
				return []deploy.Run{shipRun("tools.yml", 43, "completed", "success")}, nil
			default:
				t.Errorf("watched unexpected commit %s in %s", commit, repo)
				return nil, errors.New("wrong repository or commit")
			}
		}}
		d.watchDeploy(ctx, restored, view, deploy.Options{Grace: 50 * time.Millisecond, Within: time.Second})
		d.wg.Wait()
	}
	notes, fixes := fake.reports()
	mainNote := fmt.Sprintf("Deployed: release.yml passed for %.12s — https://github.com/owner/repo/actions/runs/42", first.Commit)
	toolsNote := fmt.Sprintf("Deployed: tools.yml passed for %.12s in `tools` — https://github.com/owner/repo/actions/runs/43", toolsCommit)
	slices.Sort(notes)
	if want := []string{mainNote, mainNote, toolsNote, toolsNote}; !slices.Equal(notes, want) || len(fixes) != 0 {
		t.Fatalf("notes = %q, fixes = %v; want %q and no fixes", notes, fixes, want)
	}
	if err := state.SaveRunRecord(run.DutyID, nil); err != nil {
		t.Fatal(err)
	}
	if err := state.SaveRunLanding(run.DutyID, "", first.Commit); err == nil {
		t.Fatal("an integration wrote a landing after the run record was removed")
	}
}

// How long a deploy was followed is said as the follow was set, not as 60 minutes always.
func TestFollowedForSaysTheTimeItWasFollowed(t *testing.T) {
	for d, want := range map[time.Duration]string{
		0: "60 minutes", 60 * time.Minute: "60 minutes", 90 * time.Minute: "90 minutes", time.Minute: "1 minute",
		150 * time.Second: "3 minutes", 5 * time.Second: "5 seconds", 130 * time.Millisecond: "1 second", time.Second: "1 second",
	} {
		if got := followedFor(d); got != want {
			t.Errorf("followedFor(%s) = %q; want %q", d, got, want)
		}
	}
}

// A repository's deploy command is owed only for a commit it landed, once: the repositories a duty
// left alone, and those deploying another way, are never listed.
func TestDeploysOwedOnlyForLandedCommandRepos(t *testing.T) {
	ctx := context.Background()
	root := t.TempDir()
	d := &Daemon{opt: Options{Config: &state.Config{ProjectsRoot: root}}, wt: &worktree.Manager{Root: filepath.Join(root, "worktrees")}}
	cmd := board.Deploy{Method: "command", Command: "./deploy.sh"}
	v := board.BoardView{Profile: &board.Profile{Deploy: cmd, Repos: []board.Repo{
		{Name: "site", Deploy: cmd},
		{Name: "api", Deploy: cmd},
		{Name: "docs", Deploy: board.Deploy{Method: "ci", Workflows: []string{"docs.yml"}}},
		{Name: "blank", Deploy: board.Deploy{Method: "command"}},
	}}}
	run := &Run{Board: "b", DutyID: "d1", Worktree: filepath.Join(root, "main")}
	sitePath := d.wt.PathOf(d.repoSpec(ctx, "b", "d1", v.Profile.Repos[0]))

	if got := d.deploysOwed(ctx, run, v); len(got) != 0 {
		t.Fatalf("nothing landed, yet owed %v", got)
	}
	// Only the site landed: the main repository's and api's commands are not run.
	run.landed = map[string]string{"site": "c1", "docs": "c2", "blank": "c3"}
	if got := d.deploysOwed(ctx, run, v); !slices.Equal(got, []string{sitePath}) {
		t.Fatalf("owed %v, want only the site's worktree %s", got, sitePath)
	}
	if got := d.deploysOwed(ctx, run, v); len(got) != 0 {
		t.Fatalf("the site's landing was owed twice: %v", got)
	}
	// A later integration lands the main repository and a new site commit: both are owed again.
	run.landed[""], run.landed["site"] = "c4", "c5"
	if got := d.deploysOwed(ctx, run, v); !slices.Equal(got, []string{run.Worktree, sitePath}) {
		t.Fatalf("owed %v, want the main worktree and the site's", got)
	}
	// A delivery child never deploys.
	child := &Run{Board: "b", DutyID: "d2", Child: true, landed: map[string]string{"": "c6"}}
	if got := d.deploysOwed(ctx, child, v); len(got) != 0 {
		t.Fatalf("a delivery child was owed %v", got)
	}
}

// sameDir reports whether a and b are one folder. Windows names a folder by more than one path: a temp
// folder is RUNNER~1 to the test and runneradmin to git.
func sameDir(a, b string) bool {
	fa, errA := os.Stat(a)
	fb, errB := os.Stat(b)
	return errA == nil && errB == nil && os.SameFile(fa, fb)
}
