package daemon

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/altlimit/dutyboard/cli/internal/board"
	"github.com/altlimit/dutyboard/cli/internal/runner"
	"github.com/altlimit/dutyboard/cli/internal/state"
	"github.com/altlimit/dutyboard/cli/internal/worktree"
)

const (
	runTestSecret = "test-secret-at-the-output-42"
	runTestToken  = "test-run-bridge-token-42"
	runTestMarker = "[secret:SMOKE_TOKEN]"
)

func redactionDaemon(t *testing.T, srvURL string, out io.Writer) (*Daemon, *Run) {
	t.Helper()
	t.Setenv("DUTYBOARD_HOME", t.TempDir())
	t.Setenv("DUTYBOARD_NO_KEYRING", "1")
	d, err := New(Options{Config: &state.Config{Server: srvURL, ProjectsRoot: t.TempDir()}, Key: "key", Out: out})
	if err != nil {
		t.Fatal(err)
	}
	run := &Run{Board: "b", DutyID: "duty_1", Agent: "m/1", Kind: "work", Token: runTestToken, Title: "redaction fixture"}
	d.runs[run.DutyID], d.tokens[run.Token] = run, run
	d.extendRunMask(run, secretValue{Label: "SMOKE_TOKEN", Value: runTestSecret}, secretValue{Label: runTokenLabel, Value: run.Token})
	return d, run
}

func TestSessionLogAndItsAttachmentAreMasked(t *testing.T) {
	ctx := context.Background()
	boardServer := &secretsBoardServer{}
	srv := httptest.NewServer(boardServer)
	t.Cleanup(srv.Close)
	d, run := redactionDaemon(t, srv.URL, io.Discard)
	path := filepath.Join(t.TempDir(), "logs", "event.jsonl")
	var job runner.Job
	closeLog, err := run.logEvents(&job, path)
	if err != nil {
		t.Fatal(err)
	}
	event := fmt.Sprintf("{\"text\": %q}\n", runTestSecret+" "+runTestToken)
	if n, err := io.WriteString(job.Log, event); err != nil || n != len(event) {
		t.Fatalf("event write: %d, %v", n, err)
	}
	if err := closeLog(); err != nil {
		t.Fatal(err)
	}
	got, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	want := "{\"text\": \"[secret:SMOKE_TOKEN] [secret:DUTYBOARD_RUN_TOKEN]\"}\n"
	if string(got) != want {
		t.Fatalf("log did not store the expected masked event")
	}
	d.attachLog(ctx, run, path)
	if sent := boardServer.everythingSent(); !strings.Contains(sent, base64.StdEncoding.EncodeToString([]byte(want))) {
		t.Fatal("masked event was not attached")
	}
}

func TestStatusFallbackOutcomeAndParkMaskBeforeClipping(t *testing.T) {
	ctx := context.Background()
	boardServer := &secretsBoardServer{}
	srv := httptest.NewServer(boardServer)
	t.Cleanup(srv.Close)
	d, run := redactionDaemon(t, srv.URL, io.Discard)
	job := d.job(run, declaring(run.Board), t.TempDir(), "", "", state.RunRecord{}, false)
	d.reportDue[run.Board] = true // report explicitly below
	job.OnActivity(strings.Repeat("x", 259) + runTestSecret)
	run.setFallback(run.fellBack(board.AgentOption{Model: strings.Repeat("y", 277) + runTestSecret}, board.AgentOption{Agent: "codex"}))
	if strings.Contains(run.detail(), runTestSecret[:12]) || !strings.Contains(run.detail(), runTestMarker) ||
		strings.Contains(run.fallbackLine(), runTestSecret[:12]) || !strings.Contains(run.fallbackLine(), runTestMarker) {
		t.Fatal("status clipped a value before masking it")
	}
	run.set("waiting", runTestSecret)
	if run.detail() != runTestMarker {
		t.Fatal("a status written outside OnActivity was not masked")
	}
	d.report(ctx, run.Board)
	result := strings.Repeat("z", 280) + runTestSecret
	for _, outcome := range []runner.Outcome{{Result: result}, {Result: result, IsError: true}, {Err: errors.New(runTestSecret)}} {
		why := run.describe(outcome)
		if strings.Contains(why, runTestSecret[:12]) || !strings.Contains(why, runTestMarker) {
			t.Fatal("outcome was not masked before clipping")
		}
	}
	d.park(ctx, run, declaring(run.Board), "should this have been here? "+runTestSecret)
	got := boardServer.everythingSent()
	if strings.Contains(got, runTestSecret[:12]) || strings.Count(got, runTestMarker) != 3 {
		t.Fatal("live status or park note was not masked on the board")
	}
}

func TestRunnerMasksStderrBeforeTheLimitAndBeforeReportingFailure(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("the fake Claude executable is a POSIX shell script")
	}
	boardServer := &secretsBoardServer{}
	srv := httptest.NewServer(boardServer)
	t.Cleanup(srv.Close)
	var logs syncBuffer
	d, run := redactionDaemon(t, srv.URL, &logs)
	// At EOF the shorter value is complete, so the writer must flush it masked even though it
	// could also have been the beginning of this longer one.
	d.extendRunMask(run, secretValue{Label: "LONGER_TOKEN", Value: runTestSecret + "-more"})

	const fragment = 12
	bin := filepath.Join(t.TempDir(), "fake-claude")
	// The first write would exactly fill the old stderr buffer with the start of the value.
	script := fmt.Sprintf("#!/bin/sh\nprintf '%%s' '%s%s' >&2\nprintf '%%s' '%s' >&2\nexit 1\n",
		strings.Repeat(" ", 8000-fragment), runTestSecret[:fragment], runTestSecret[fragment:])
	writeFile(t, bin, []byte(script))
	if err := os.Chmod(bin, 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("DUTYBOARD_CLAUDE", bin)
	t.Setenv("ANTHROPIC_API_KEY", "synthetic-auth-only")
	runner.ForgetChecks()
	t.Cleanup(runner.ForgetChecks)

	v := declaring(run.Board)
	job := d.job(run, v, t.TempDir(), "", "", state.RunRecord{}, false)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	out := (runner.Claude{}).Run(ctx, job)
	var exit *exec.ExitError
	if !errors.As(out.Err, &exit) || exit.ExitCode() != 1 {
		t.Fatalf("fake Claude did not run and exit 1: %v", out.Err)
	}

	why := run.describe(out)
	d.log.Printf("session failed: %s", why)
	d.park(ctx, run, v, why)
	for _, surface := range []struct{ name, text string }{
		{"runner outcome", out.Err.Error()},
		{"daemon log", logs.String()},
		{"park request", boardServer.everythingSent()},
	} {
		if strings.Contains(surface.text, runTestSecret[:fragment]) ||
			!strings.Contains(surface.text, runTestMarker[:fragment]) {
			t.Errorf("%s did not retain the redacted diagnostic", surface.name)
		}
	}
}

func TestScheduledCheckMasksBeforeKeepingItsTail(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("the fixture uses a POSIX check command")
	}
	srv := httptest.NewServer(&secretsBoardServer{})
	t.Cleanup(srv.Close)
	d, run := redactionDaemon(t, srv.URL, io.Discard)
	const fragment = 12
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	duty := &board.Duty{Check: fmt.Sprintf("printf '%%s' '%s%s'", runTestSecret, strings.Repeat("x", checkOutput-fragment))}
	if d.check(ctx, ctx, run, declaring(run.Board), duty) {
		t.Fatal("a check that printed output should wake the session")
	}
	records, err := state.RunRecords()
	if err != nil {
		t.Fatal(err)
	}
	check := records[run.DutyID].Check
	if strings.Contains(check, runTestSecret[len(runTestSecret)-fragment:]) ||
		!strings.Contains(check, runTestMarker[len(runTestMarker)-fragment:]) {
		t.Fatal("the scheduled check retained a credential fragment in the session's run record")
	}
}

func TestDaemonLogMasksLinkedBoardsAndRunRetainsOldValuesOnReload(t *testing.T) {
	const mcpValue = "test-helper-value-42"
	const other = "different-board-value-42"
	const rotated = "test-rotated-secret-42"
	profile := declaring("b", board.BoardSecret{Name: "SMOKE_TOKEN"})
	profile.Profile.MCPServers = []board.MCPServer{{Name: "helper", Secrets: []string{"AUTH"}}}
	otherBoard := declaring("other", board.BoardSecret{Name: "OTHER"})
	boardServer := &secretsBoardServer{}
	boardServer.set([]board.BoardView{profile, otherBoard})
	srv := httptest.NewServer(boardServer)
	t.Cleanup(srv.Close)
	var logs syncBuffer
	d, run := redactionDaemon(t, srv.URL, &logs)
	put := func(key, value string) {
		t.Helper()
		if err := state.SetCredential(key, value); err != nil {
			t.Fatal(err)
		}
	}
	put(state.MCPSecret(run.Board, "helper", "AUTH"), mcpValue)
	put(state.BoardSecret(otherBoard.ProjectID, "OTHER"), other)
	put(state.BoardSecret(run.Board, "SMOKE_TOKEN"), rotated)
	d.Reload()
	if got := run.mask(strings.Join([]string{runTestSecret, mcpValue, other, rotated, run.Token}, " ")); got != runTestMarker+" [secret:helper/AUTH] "+other+" "+runTestMarker+" [secret:DUTYBOARD_RUN_TOKEN]" {
		t.Fatal("reload lost an old value, or exposed a new or another board's value to the run masker")
	}
	d.log.Printf("log %s %s %s %s %s", runTestSecret, mcpValue, other, rotated, run.Token)
	if got := logs.String(); !strings.Contains(got, "log "+runTestMarker+" [secret:helper/AUTH] [secret:OTHER] "+runTestMarker+" [secret:DUTYBOARD_RUN_TOKEN]") {
		t.Fatal("daemon log did not mask all linked boards and active run history")
	}
	d.logDenials(run, []string{strings.Repeat("x", 380) + runTestSecret + " and some ordinary text"})
	if got := logs.String(); !strings.Contains(got, strings.Repeat("x", 380)+runTestMarker) || strings.Contains(got, runTestSecret[:12]) {
		t.Fatal("the daemon log shortened the denial before masking it")
	}
}

func TestMCPMasksNestedArgumentsAndReportsReplacement(t *testing.T) {
	var sent syncBuffer
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		if r.URL.Path == "/mcp" {
			_, _ = sent.Write(body)
		}
		_, _ = io.WriteString(w, `{"id":1,"jsonrpc":"2.0","result":{"structuredContent":{"ok":true},"content":[{"type":"text","text":"ok"}]}}`)
	}))
	t.Cleanup(srv.Close)
	d, run := redactionDaemon(t, srv.URL, io.Discard)
	args := map[string]any{
		"project_id": "linked", "operation": "duty_checkpoint",
		"arguments": map[string]any{"duty_id": "target", "message": runTestSecret, "suggested_options": []any{runTestToken, "keep this"}},
	}
	reply, err := redactionCall(d, run, "board_call", args)
	if err != nil || !strings.Contains(string(reply), secretNotice) || !strings.Contains(string(reply), `"structuredContent":{"ok":true}`) {
		t.Fatalf("MCP did not return a notice alongside the ordinary reply: %s, %v", reply, err)
	}
	if got := sent.String(); strings.Contains(got, runTestSecret) || strings.Contains(got, runTestToken) ||
		!strings.Contains(got, `"message":"`+runTestMarker+`"`) || !strings.Contains(got, `"suggested_options":["[secret:DUTYBOARD_RUN_TOKEN]","keep this"]`) {
		t.Fatal("MCP sent unmasked or changed ordinary arguments")
	}
}

func TestInlineAttachmentRefusesEncodedValueBeforeForwarding(t *testing.T) {
	var sent syncBuffer
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		if r.URL.Path == "/mcp" {
			_, _ = sent.Write(body)
		}
		_, _ = io.WriteString(w, `{"id":1,"jsonrpc":"2.0","result":{"content":[]}}`)
	}))
	t.Cleanup(srv.Close)
	d, run := redactionDaemon(t, srv.URL, io.Discard)
	pack := func(bytes string) string {
		// Space within base64 makes matching encoded forms alone insufficient. The server accepts it.
		parts := strings.Split(base64.RawURLEncoding.EncodeToString([]byte(bytes)), "")
		return "data:application/octet-stream;base64," + strings.Join(parts, " ")
	}
	args := map[string]any{"duty_id": run.DutyID, "name": "sample.bin", "content_base64": pack("\x00\xff" + runTestSecret)}
	for _, tool := range []string{"duty_attach", "board_call"} {
		callArgs := args
		if tool == "board_call" {
			callArgs = map[string]any{"project_id": "linked", "operation": "duty_attach", "arguments": args}
		}
		reply, err := redactionCall(d, run, tool, callArgs)
		if err != nil || !strings.Contains(string(reply), `"isError":true`) || !strings.Contains(string(reply), runTestMarker) || sent.String() != "" {
			t.Fatalf("%s did not refuse inline bytes at the bridge: %s, %v", tool, reply, err)
		}
	}
	args["content_base64"] = pack("clean binary \x00\xff")
	reply, err := redactionCall(d, run, "duty_attach", args)
	if err != nil || len(reply) == 0 || !strings.Contains(sent.String(), `"name":"sample.bin"`) {
		t.Fatalf("ordinary inline bytes did not reach the board: %s, %v", reply, err)
	}
}

func TestOutputRefusesSameSizeReplacementAndUploadsOnlyCheckedBytes(t *testing.T) {
	var uploaded syncBuffer
	var calls syncBuffer
	swap := make(chan string, 1)
	var srv *httptest.Server
	payload := append(bytes.Repeat([]byte{'_'},
		board.InlineAttachmentLimit), []byte("clean output large enough for signed storage")...)
	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		_, _ = calls.Write([]byte(r.URL.Path + "\n"))
		switch r.URL.Path {
		case "/duty/attachments":
			_, _ = fmt.Fprintf(w, `{"attachments":[{"name":"output.bin","author_type":"agent","size":%d}]}`, len(runTestSecret))
		case "/duty/attach":
			var arg struct{ Name string }
			_ = json.Unmarshal(body, &arg)
			if arg.Name == "output.bin" {
				t.Error("a refused or already attached file reached the upload")
			}
			select {
			case file := <-swap:
				if err := os.WriteFile(file, []byte(runTestSecret), 0o600); err != nil {
					t.Error(err)
				}
			default:
				t.Error("unexpected attachment reservation")
			}
			_, _ = fmt.Fprintf(w, `{"upload_url":%q}`, srv.URL+"/upload")
		case "/upload":
			_, _ = uploaded.Write(body)
			_, _ = io.WriteString(w, "{}")
		default:
			_, _ = io.WriteString(w, `{"jsonrpc":"2.0","id":1,"result":{"content":[]}}`)
		}
	}))
	t.Cleanup(srv.Close)
	d, run := redactionDaemon(t, srv.URL, io.Discard)
	run.Files = true
	_, _, out := d.filesFolder(run)
	file := filepath.Join(out, "output.bin")
	writeFile(t, file, []byte(runTestSecret))
	reply, err := redactionCall(d, run, "duty_complete", map[string]any{"duty_id": run.DutyID, "outcome_summary": "Done"})
	if err != nil || !strings.Contains(string(reply), "output.bin") || !strings.Contains(string(reply), runTestMarker) || calls.String() != "/duty/attachments\n" {
		t.Fatalf("completion did not stop at the output refusal: %s, %v", reply, err)
	}
	writeFile(t, file, bytes.Repeat([]byte{'x'}, len(runTestSecret)))
	large := filepath.Join(out, "large.bin")
	writeFile(t, large, payload)
	swap <- large
	reply, err = redactionCall(d, run, "duty_complete", map[string]any{"duty_id": run.DutyID, "outcome_summary": "Done"})
	if err != nil || len(reply) == 0 || !strings.Contains(calls.String(), "/duty/attach\n/upload\n/mcp\n") || uploaded.String() != string(payload) {
		t.Fatalf("clean completion did not upload the expected signed body: %s, %v", reply, err)
	}
}

func TestCompletionRefusesASecretInAnOutputFilename(t *testing.T) {
	boardServer := &secretsBoardServer{}
	srv := httptest.NewServer(boardServer)
	t.Cleanup(srv.Close)
	d, run := redactionDaemon(t, srv.URL, io.Discard)
	run.Files = true
	_, _, out := d.filesFolder(run)
	writeFile(t, filepath.Join(out, "result-"+runTestSecret+".txt"), []byte("ordinary report contents"))

	reply, err := redactionCall(d, run, "duty_complete", map[string]any{
		"duty_id": run.DutyID, "outcome_summary": "The report is ready.",
	})
	if err != nil || !strings.Contains(string(reply), `"isError":true`) ||
		!strings.Contains(string(reply), "result-"+runTestMarker+".txt") || strings.Contains(string(reply), runTestSecret) {
		t.Fatal("completion did not refuse the filename with a safe diagnostic")
	}
	sent := boardServer.everythingSent()
	if strings.Contains(sent, runTestSecret) || strings.Contains(sent, "/duty/attach ") || strings.Contains(sent, "/mcp ") {
		t.Fatal("the filename reached an upload or completion request")
	}
}

func TestIntegrationPreflightsSecondaryBeforePushingMain(t *testing.T) {
	ctx := context.Background()
	d, run := redactionDaemon(t, "", io.Discard)
	run.Spec = setupGuardRepo(t, d, run, "")
	second := setupGuardRepo(t, d, run, "tools")
	run.markOpen(second.Name)
	v := declaring(run.Board)
	v.Profile.Repos = []board.Repo{{Name: second.Name, DefaultBranch: "main"}}
	commitGuardFile(t, d.wt.PathOf(run.Spec), "clean.txt", "clean")
	commitGuardFile(t, d.wt.PathOf(second), "leak.txt", runTestSecret)
	_, _, err := d.integrateAll(ctx, run, v, nil)
	if err == nil || !strings.Contains(err.Error(), `repository "tools"`) || !strings.Contains(err.Error(), runTestMarker) || strings.Contains(err.Error(), runTestSecret) {
		t.Fatalf("secondary repository did not stop integration: %v", err)
	}
	if got := guardGit(t, run.Spec.Repo, "rev-list", "--count", "origin/main"); got != "1" {
		t.Fatalf("main was integrated before checking the second repository: %s commits", got)
	}
}

func TestParkedSnapshotRefusalIsWrittenToTheDuty(t *testing.T) {
	f := &secretsBoardServer{}
	srv := httptest.NewServer(f)
	t.Cleanup(srv.Close)
	d, run := redactionDaemon(t, srv.URL, io.Discard)
	run.Spec = setupGuardRepo(t, d, run, "")
	path := d.wt.PathOf(run.Spec)
	writeFile(t, filepath.Join(path, "untracked.txt"), []byte("first line\n"+runTestSecret))
	d.polled[run.Board] = board.PollBoard{Machines: 2}
	d.afterPark(context.Background(), run, state.RunRecord{})
	note := f.everythingSent()
	if !strings.Contains(note, "Skipped the snapshot") || !strings.Contains(note, `untracked.txt`) || !strings.Contains(note, "line 2 contains "+runTestMarker) ||
		strings.Contains(note, runTestSecret) || guardGit(t, run.Spec.Repo, "ls-remote", "origin", "refs/dutyboard/wip/"+run.DutyID) != "" {
		t.Fatal("park did not refuse the secret snapshot and record its location")
	}
}

func redactionCall(d *Daemon, run *Run, tool string, args map[string]any) (json.RawMessage, error) {
	b, err := json.Marshal(map[string]any{"id": 1, "jsonrpc": "2.0", "method": "tools/call",
		"params": map[string]any{"name": tool, "arguments": args}})
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	return d.MCP(ctx, run.Token, "", b)
}

func setupGuardRepo(t *testing.T, d *Daemon, run *Run, name string) worktree.Spec {
	t.Helper()
	dir := t.TempDir()
	remote := filepath.Join(dir, "remote.git")
	clone := filepath.Join(dir, "clone")
	guardGit(t, dir, "init", "--bare", "-b", "main", remote)
	guardGit(t, dir, "clone", remote, clone)
	commitGuardFile(t, clone, "initial.txt", "initial")
	guardGit(t, clone, "push", "origin", "main")
	spec := worktree.Spec{Board: run.Board, DutyID: run.DutyID, Name: name, Repo: clone, Base: "main"}
	if _, _, err := d.wt.Ensure(context.Background(), spec); err != nil {
		t.Fatal(err)
	}
	d.workspaces[workspaceKey(run.Board, name)] = clone
	return spec
}

func commitGuardFile(t *testing.T, dir, name, data string) {
	t.Helper()
	writeFile(t, filepath.Join(dir, name), []byte(data))
	guardGit(t, dir, "add", name)
	guardGit(t, dir, "-c", "user.email=test@example.com", "-c", "user.name=test", "commit", "-m", "fixture")
}

func guardGit(t *testing.T, dir string, args ...string) string {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "git", args...)
	cmd.Dir = dir
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("git %v: %v: %s", args, err, out)
	}
	return strings.TrimSpace(string(out))
}

func writeFile(t *testing.T, path string, data []byte) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, data, 0o600); err != nil {
		t.Fatal(err)
	}
}
