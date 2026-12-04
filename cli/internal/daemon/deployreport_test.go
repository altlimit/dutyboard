package daemon

import (
	"fmt"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/altlimit/dutyboard/cli/internal/deploy"
)

func checkNoMarkerFragment(t *testing.T, text string) {
	t.Helper()
	for _, line := range strings.Split(secretMarker.ReplaceAllString(text, ""), "\n") {
		if strings.Contains(line, "[secret") || strings.Contains(line, "secret:") || strings.Contains(line, "SMOKE_TOKEN") {
			t.Fatalf("part of a secret marker is left in %q", line)
		}
	}
}

// The board keeps 4,000 characters of a report, and a board may name five workflows in each of nine
// repositories. Every one of them is in the report, with the end of its failing log in what is left.
func TestReportNamesEveryWorkflowAtTheLargestShape(t *testing.T) {
	var lines []reportLine
	for repo := 1; repo <= 9; repo++ {
		for workflow := 1; workflow <= 5; workflow++ {
			lines = append(lines, reportLine{
				head: fmt.Sprintf("release-%d.yml failed for 0123456789ab in `repo-%d`", workflow, repo),
				rest: fmt.Sprintf(" (https://github.com/owner/repo-%d/actions/runs/%d%d).", repo, repo, workflow),
				log:  strings.Repeat("build\tCompile\tok\n", 150) + fmt.Sprintf("deploy\tUpload\tError: r%dw%d refused", repo, workflow),
			})
		}
	}
	report := renderReport(lines, maxDeployReport)
	if len(report) > maxDeployReport || !utf8.ValidString(report) {
		t.Fatalf("the report is %d bytes; the board keeps %d", len(report), maxDeployReport)
	}
	got := strings.Split(report, "\n")
	if len(got) != len(lines) {
		t.Fatalf("the report has %d lines for %d workflows:\n%s", len(got), len(lines), report)
	}
	for i, line := range lines {
		end := line.log[len(line.log)-14:]
		if !strings.HasPrefix(got[i], line.head) || !strings.HasSuffix(got[i], end) {
			t.Fatalf("line %d is %q; want %q … and the end of its log, %q", i, got[i], line.head, end)
		}
	}

	// With names too long for all of them to be said whole, each still keeps its share.
	for i := range lines {
		lines[i].head = strings.Repeat("a-very-long-workflow-name-", 12) + lines[i].head
	}
	report = renderReport(lines, maxDeployReport)
	got = strings.Split(report, "\n")
	if len(report) > maxDeployReport || len(got) != len(lines) {
		t.Fatalf("the report is %d bytes in %d lines; want %d lines within %d", len(report), len(got), len(lines), maxDeployReport)
	}
	for i, line := range got {
		if !strings.HasPrefix(line, "a-very-long-workflow-name-") || len(line) < 60 {
			t.Fatalf("line %d lost its share: %q", i, line)
		}
	}
}

// With no room for every line as it is written, each still says how it went, of which workflow and
// where — names that share a long beginning are told apart by their ends.
func TestEveryLineSaysHowItWentWhenRoomIsShort(t *testing.T) {
	f := newWaitFixture(t)
	t.Setenv("PATH", t.TempDir()) // no log is read from GitHub for the fixture's runs
	f.complete("Shipped it")
	wait := newDeployWait(f.firstWait(), time.Now(), make([]landing, 9), f.run.mask)
	want := map[string]bool{}
	for repo := range 9 {
		l := landing{commit: landedSHA}
		l.spec.Name = fmt.Sprintf("repository-%d", repo)
		watch := &landingWatch{wait: wait, index: repo}
		for flow := range 5 {
			// Valid names, well inside the 200 characters a workflow file's name may have.
			name := fmt.Sprintf("%s-%d.yml", strings.Repeat("stage", 20), flow)
			run := shipRun(name, int64(repo*10+flow), "completed", "failure")
			kind := deploy.Failed
			if flow == 4 {
				kind = deploy.Deployed
			}
			f.d.deployOutcome(t.Context(), f.run, l, deploy.Outcome{Kind: kind, Workflow: name, Run: run}, watch)
			want[fmt.Sprintf("%d.yml repository-%d", flow, repo)] = true
		}
		watch.settle()
	}
	report := f.posted(wait)
	lines := strings.Split(report, "\n")
	distinct := map[string]bool{}
	for _, line := range lines {
		distinct[line] = true
		how := "failed: "
		if strings.Contains(line, "4.yml") {
			how = "deployed: "
		}
		if !strings.HasPrefix(line, how+"stage") {
			t.Fatalf("a line does not say how its workflow went: %q", line)
		}
		for key := range want {
			flow, repo, _ := strings.Cut(key, " ")
			if strings.Contains(line, flow) && strings.HasSuffix(line, repo) {
				delete(want, key)
			}
		}
	}
	if len(report) > 4000 || len(lines) != 45 || len(distinct) != 45 || len(want) != 0 {
		t.Fatalf("the report is %d characters in %d lines, %d of them distinct, and does not tell apart %v:\n%s", len(report), len(lines), len(distinct), want, report)
	}
}

func TestBriefLines(t *testing.T) {
	line := reportLine{head: strings.Repeat("deploy-", 30) + "site.yml failed for 0123456789ab in `tools`", verdict: "failed", what: strings.Repeat("deploy-", 30) + "site.yml", where: "tools"}
	for n := 1; n <= len(line.head)+1; n++ {
		got := line.brief(n)
		if len(got) > n {
			t.Fatalf("brief(%d) is %d bytes: %q", n, len(got), got)
		}
		if n >= 40 && n < len(line.head) && (!strings.HasPrefix(got, "failed: deploy-") || !strings.HasSuffix(got, "site.yml tools")) {
			t.Fatalf("brief(%d) = %q; want the verdict, both ends of the workflow's name, and the repository", n, got)
		}
		if n >= len(line.head) && got != line.head {
			t.Fatalf("brief(%d) changed a line that fits: %q", n, got)
		}
	}
	// A long repository name keeps both its ends as well.
	line.where = strings.Repeat("platform-", 8) + "billing"
	if got := line.brief(70); len(got) > 70 || !strings.HasPrefix(got, "failed: deploy-") || !strings.HasSuffix(got, "billing") || !strings.Contains(got, "site.yml platform-") {
		t.Fatalf("brief(70) = %q; want both ends of the workflow's and of the repository's name", got)
	}
	// A line with nothing shorter to say keeps its beginning.
	if got := (reportLine{head: strings.Repeat("x", 50)}).brief(20); got != strings.Repeat("x", 17)+"…" {
		t.Fatalf("a plain line was cut to %q", got)
	}
}

// What there is room for is used: one failure is told whole, and with a little less room than that,
// its log loses its beginning before the run's address is dropped.
func TestReportSharesWhatRoomThereIs(t *testing.T) {
	failed := reportLine{head: "deploy.yml failed for 0123456789ab", rest: " (https://example.test/run/1).", log: "step one ok\nstep two ok\nError: the bucket refused the upload"}
	passed := reportLine{head: "Deployed: site.yml passed for 0123456789ab", rest: " — https://example.test/run/2"}
	whole := "deploy.yml failed for 0123456789ab (https://example.test/run/1). Failing steps (tail):\n```\nstep one ok\nstep two ok\nError: the bucket refused the upload\n```\n" +
		"Deployed: site.yml passed for 0123456789ab — https://example.test/run/2"
	if got := renderReport([]reportLine{failed, passed}, maxDeployReport); got != whole {
		t.Fatalf("with room for everything the report is\n%q\nwant\n%q", got, whole)
	}
	for budget := len(whole) - 1; budget >= len(failed.head)+len(passed.head)+1; budget-- {
		got := renderReport([]reportLine{failed, passed}, budget)
		lines := strings.Split(got, "\n")
		if len(got) > budget || len(lines) < 2 || !strings.HasPrefix(got, failed.head) || !strings.HasPrefix(lines[len(lines)-1], passed.head) {
			t.Fatalf("in %d bytes the report is %d bytes: %q", budget, len(got), got)
		}
		if strings.Contains(got, "step") && !strings.Contains(got, "refused the upload") {
			t.Fatalf("in %d bytes the log kept its beginning and lost its end: %q", budget, got)
		}
		if strings.Contains(got, "https://example.test/run") && !strings.Contains(got, "https://example.test/run/1)") && !strings.Contains(got, "https://example.test/run/2") {
			t.Fatalf("in %d bytes an address was cut: %q", budget, got)
		}
	}
}

// The lines that need little take little, whatever their order, and a long log has the rest.
func TestReportGivesALongLogWhatShortLinesLeave(t *testing.T) {
	failed := reportLine{head: "deploy.yml failed for 0123456789ab", rest: " (https://example.test/run/1).", log: strings.Repeat("a line of the failing log\n", 200) + "Error: refused"}
	passed := reportLine{head: "Deployed: site.yml passed for 0123456789ab", rest: " — https://example.test/run/2"}
	for _, lines := range [][]reportLine{{failed, passed}, {passed, failed}} {
		got := renderReport(lines, 1000)
		if len(got) > 1000 || len(got) < 960 || !strings.Contains(got, "run/1)") || !strings.Contains(got, "run/2") || !strings.Contains(got, "Error: refused\n```") {
			t.Fatalf("in 1000 bytes the report is %d bytes: %q", len(got), got)
		}
	}
}

// A report is masked before any of it is cut. Cut first, a value that straddles the cut would leave
// a part that no longer matches; masked after, markers longer than their values would push the
// report past what the board keeps.
func TestReportIsMaskedBeforeItIsCut(t *testing.T) {
	f := newWaitFixture(t)
	f.complete("Shipped it")
	wait := newDeployWait(f.firstWait(), time.Now(), make([]landing, 1), func(s string) string { return f.run.mask(s) })
	watch := &landingWatch{wait: wait}
	// A short value with a long name: masking makes the text longer.
	f.d.extendRunMask(f.run, secretValue{Label: "A_SECRET_WITH_A_VERY_LONG_NAME_INDEED", Value: "zq9Wv4Kp"})
	const value = "Xk7Qw9Lm2Vb5Zr8Tn4"
	f.d.extendRunMask(f.run, secretValue{Label: "SMOKE_TOKEN", Value: value})
	for i := range 40 {
		watch.add(deploy.Failed, reportLine{
			head: fmt.Sprintf("deploy-%02d.yml failed for 0123456789ab", i),
			rest: " (https://example.test/run/zq9Wv4Kp/" + value + ").",
			// The value at every offset of the log's end, so that any cut lands inside one.
			log: strings.Repeat("zq9Wv4Kp ", 60) + strings.Repeat("x", i) + value + strings.Repeat("y", i%7) + value,
		}, int64(i+1), nil)
	}
	watch.settle()
	report := f.posted(wait)
	if len(report) > 4000 || strings.Count(report, "\n") != 39 {
		t.Fatalf("the report posted is %d characters in %d lines; the board keeps 4000, and 40 workflows failed", len(report), strings.Count(report, "\n")+1)
	}
	for at := 0; at+4 <= len(value); at++ {
		if strings.Contains(secretMarker.ReplaceAllString(report, ""), value[at:at+4]) {
			t.Fatalf("part of a secret value, %q, is in the report posted", value[at:at+4])
		}
	}
	if strings.Contains(report, "zq9Wv4Kp") {
		t.Fatal("a secret value is in the report posted")
	}
	checkNoMarkerFragment(t, report)
}

func TestCutsKeepWholeCharactersAndMarkers(t *testing.T) {
	const text = "één [secret:SMOKE_TOKEN] twee [secret:OTHER/NAME] drie ✓✓✓ vier"
	for n := 0; n <= len(text)+1; n++ {
		for name, got := range map[string]string{"end": cutEnd(text, n), "start": cutStart(text, n)} {
			if len(got) > n || !utf8.ValidString(got) {
				t.Fatalf("cut %s to %d bytes: %q is %d bytes, valid: %t", name, n, got, len(got), utf8.ValidString(got))
			}
			if n >= len(text) && got != text {
				t.Fatalf("cut %s to %d bytes changed a text that fits: %q", name, n, got)
			}
			rest := secretMarker.ReplaceAllString(got, "")
			if strings.Contains(rest, "secret") || strings.Contains(rest, "SMOKE") || strings.Contains(rest, "NAME]") {
				t.Fatalf("cut %s to %d bytes left part of a marker: %q", name, n, got)
			}
		}
	}
	if got := cutEnd(text, 12); got != "één [sec"[:0]+"één…" {
		t.Fatalf("cutEnd dropped more than the marker it would have split: %q", got)
	}
	if got := cutStart(text, 20); !strings.HasSuffix(got, "✓✓✓ vier") || !strings.HasPrefix(got, "…") {
		t.Fatalf("cutStart lost the end of the text: %q", got)
	}
}

// posted is the report of a settled wait as the board took it: sent by the real client, to a board
// that refuses more than it keeps.
func (f *waitFixture) posted(wait *deployWait) string {
	f.t.Helper()
	snap, settled := wait.snapshot()
	if !settled {
		f.t.Fatal("the wait is not settled")
	}
	answer, err := f.d.api.ReportDeploy(f.t.Context(), f.run.Board, f.run.DutyID, f.run.Agent, wait.id, reportID(snap.report, snap.complete), snap.report, snap.complete)
	if err != nil || !answer.Applied {
		f.t.Fatalf("the board did not take the report of %d bytes: %+v, %v", len(snap.report), answer, err)
	}
	return reportOf(f.board.seen())
}

// The report sent in place of one the board refused names the landings, and so is masked and
// bounded like any other before it is named and sent.
func TestTheReplacementReportIsMasked(t *testing.T) {
	f := newWaitFixture(t)
	f.twoRepositories()
	// A repository whose name is a value registered with the redactor.
	const name = "qaexamplerepository"
	f.d.secretValues[f.run.Board] = append(f.d.secretValues[f.run.Board], secretValue{Label: "REPO_NAME", Value: name})
	f.d.extendRunMask(f.run, secretValue{Label: "REPO_NAME", Value: name})
	f.d.views[f.run.Board].Profile.Repos[0].Name = name
	f.d.workspaces[workspaceKey(f.run.Board, name)] = t.TempDir()
	f.run.landed[name] = toolsSHA
	delete(f.run.landed, "tools")
	f.github()
	f.net.add("/duty/deploy-report", fault{status: 413})
	f.complete("Shipped it")
	f.follow()
	seen := f.board.seen()
	report := reportOf(seen)
	if seen.status != "queued" || strings.Contains(report, name) || !strings.Contains(report, "in `[secret:REPO_NAME]` and could not report how it went") ||
		seen.reports[0]["report_id"] != reportID(report, false) {
		t.Fatalf("the duty is %s, told %q; want the replacement report masked, and named by what was sent", seen.status, report)
	}
	if strings.Contains(fmt.Sprint(seen.holds, seen.notes), name) {
		t.Fatalf("the value reached the board elsewhere: %v %q", seen.holds, seen.notes)
	}
}
