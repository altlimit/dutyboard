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
		var body map[string]string
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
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
			wantNotes: []string{"deploy-site.yml was still in_progress for 0123456789ab after 60 minutes; the runner stopped following it — https://github.com/owner/repo/actions/runs/43"}},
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
			d.followDeploy(t.Context(), run, worktree.Spec{Repo: repo}, landedSHA, profile, deploy.Options{
				Poll: 3 * time.Millisecond, Grace: 25 * time.Millisecond, Late: 80 * time.Millisecond, Within: 130 * time.Millisecond,
			})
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
					!strings.Contains(fix["brief"], name+" finished failure") {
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
	d.followDeploy(t.Context(), run, worktree.Spec{Repo: dir, Base: "main"}, landedSHA,
		board.Deploy{Method: "ci-dispatch", Workflows: []string{"--repo=other/project", "release.yml"}},
		deploy.Options{Poll: 2 * time.Millisecond, Grace: 15 * time.Millisecond, Late: 90 * time.Millisecond, Within: 150 * time.Millisecond})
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
			d.watchDeploy(t.Context(), &Run{Board: "b", DutyID: "duty_ci"}, board.BoardView{Profile: tc.profile}, worktree.Spec{}, tc.commit)
			d.wg.Wait()
			notes, fixes := fake.reports()
			if !slices.Equal(notes, tc.want) || len(fixes) != 0 {
				t.Fatalf("notes = %q, fixes = %v; want %q and no fixes", notes, fixes, tc.want)
			}
		})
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
		Repos:         []board.Repo{{Name: "tools", DefaultBranch: "main", TestCommand: "exit 1"}},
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

	for _, restored := range []*Run{run, {Board: run.Board, DutyID: run.DutyID, Agent: run.Agent}} {
		if restored != run {
			rec := restored.loadRecord()
			if rec.Session != stale.Session || restored.landedCommit("") != first.Commit || restored.landedCommit("tools") != toolsCommit {
				t.Fatalf("restored record = %+v", rec)
			}
		}
		d.github = shipGitHub{list: func(repo, commit string) ([]deploy.Run, error) {
			if repo != main || commit != first.Commit {
				t.Errorf("watched %s in %s; want %s in %s", commit, repo, first.Commit, main)
			}
			return []deploy.Run{shipRun("release.yml", 42, "completed", "success")}, nil
		}}
		d.watchDeploy(ctx, restored, view, run.Spec, restored.landedCommit(""))
		d.wg.Wait()
	}
	notes, fixes := fake.reports()
	want := fmt.Sprintf("Deployed: release.yml passed for %.12s — https://github.com/owner/repo/actions/runs/42", first.Commit)
	if !slices.Equal(notes, []string{want, want}) || len(fixes) != 0 {
		t.Fatalf("notes = %q, fixes = %v; want two %q, no fixes", notes, fixes, want)
	}
	if err := state.SaveRunRecord(run.DutyID, nil); err != nil {
		t.Fatal(err)
	}
	if err := state.SaveRunLanding(run.DutyID, "", first.Commit); err == nil {
		t.Fatal("an integration wrote a landing after the run record was removed")
	}
}
