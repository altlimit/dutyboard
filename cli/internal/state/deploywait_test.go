package state

import (
	"maps"
	"slices"
	"testing"
)

func readRun(t *testing.T, duty string) RunRecord {
	t.Helper()
	records, err := RunRecords()
	if err != nil {
		t.Fatal(err)
	}
	return records[duty]
}

func TestRunDeployOutlivesTheSessionsRecord(t *testing.T) {
	t.Setenv("DUTYBOARD_HOME", t.TempDir())
	const duty = "duty_wait"
	first := DeployWait{ID: "aaaa", Since: 42, Landings: []DeployLanding{{Commit: "aaa", Method: "ci", Workflows: []string{"deploy.yml"}}, {Repo: "tools", Commit: "bbb"}}}
	if err := AskRunDeploy(duty, first); err == nil {
		t.Fatal("a wait was recorded for a duty this machine has no record of")
	}
	session := RunRecord{Board: "b", Agent: "m/1", Session: "conversation"}
	if err := SaveRunRecord(duty, &session); err != nil {
		t.Fatal(err)
	}
	first.Held = true // what is asked is never held yet, whatever the caller says
	if err := AskRunDeploy(duty, first); err != nil {
		t.Fatal(err)
	}
	if rec := readRun(t, duty); rec.Deploy == nil || rec.Deploy.Held || len(rec.Followed) != 0 {
		t.Fatalf("asking for a hold recorded %+v, followed %v; want it asked, and nothing followed", rec.Deploy, rec.Followed)
	}

	// The session read its record before the hold, and writes it back after: what was asked stands.
	session.Attempts = 2
	forged := session
	forged.Deploy, forged.Followed = &DeployWait{ID: "zzzz"}, map[string]string{"": "zzz"}
	if err := SaveRunRecord(duty, &forged); err != nil {
		t.Fatal(err)
	}
	if rec := readRun(t, duty); rec.Deploy == nil || rec.Deploy.ID != "aaaa" || len(rec.Followed) != 0 || rec.Attempts != 2 {
		t.Fatalf("the session's save changed the wait or lost its own change: %+v, followed %v", rec.Deploy, rec.Followed)
	}

	// A wait that was only asked can be forgotten, by its own name only.
	if forgot, err := ForgetRunDeploy(duty, "other"); err != nil || forgot {
		t.Fatalf("forgot another wait: %t, %v", forgot, err)
	}
	if forgot, err := ForgetRunDeploy(duty, "aaaa"); err != nil || !forgot || readRun(t, duty).Deploy != nil {
		t.Fatalf("forgetting what was only asked: %t, %v", forgot, err)
	}

	// Whoever did not ask for the hold confirms only what the record still names, and puts nothing back.
	if ok, err := ConfirmAskedRunDeploy(duty, "aaaa"); err != nil || ok || readRun(t, duty).Deploy != nil {
		t.Fatalf("confirmed a wait the record had forgotten: %t, %v", ok, err)
	}
	if err := AskRunDeploy(duty, first); err != nil {
		t.Fatal(err)
	}
	if ok, err := ConfirmAskedRunDeploy(duty, "other"); err != nil || ok || readRun(t, duty).Deploy.Held {
		t.Fatalf("confirmed another wait: %t, %v", ok, err)
	}
	if ok, err := ConfirmAskedRunDeploy(duty, "aaaa"); err != nil || !ok || !readRun(t, duty).Deploy.Held || readRun(t, duty).Followed["tools"] != "bbb" {
		t.Fatalf("confirming what the record names: %t, %v, %+v", ok, err, readRun(t, duty))
	}
	if _, err := EndRunDeploy(duty, "aaaa"); err != nil {
		t.Fatal(err)
	}
	if err := SaveRunRecord(duty, nil); err != nil {
		t.Fatal(err)
	}
	if err := SaveRunRecord(duty, &session); err != nil {
		t.Fatal(err)
	}

	// Confirmed, its commits are followed; confirming another wait meanwhile is refused.
	if err := AskRunDeploy(duty, first); err != nil {
		t.Fatal(err)
	}
	if ok, err := ConfirmRunDeploy(duty, session, DeployWait{ID: "other", Landings: []DeployLanding{{Commit: "zzz"}}}); err != nil || ok {
		t.Fatalf("confirmed a wait the record does not name: %t, %v", ok, err)
	}
	if ok, err := ConfirmRunDeploy(duty, session, first); err != nil || !ok {
		t.Fatalf("confirming the wait: %t, %v", ok, err)
	}
	rec := readRun(t, duty)
	if !rec.Deploy.Held || !maps.Equal(rec.Followed, map[string]string{"": "aaa", "tools": "bbb"}) || rec.Session != "conversation" {
		t.Fatalf("the confirmed wait is %+v, followed %v", rec.Deploy, rec.Followed)
	}
	// Held, it is never forgotten: only ended.
	if forgot, err := ForgetRunDeploy(duty, "aaaa"); err != nil || forgot || readRun(t, duty).Deploy == nil {
		t.Fatalf("a held wait was forgotten: %t, %v", forgot, err)
	}

	// A dispatch is begun once, and a report kept once, for this wait only.
	for _, tc := range []struct {
		id, workflow string
		want         bool
	}{{"aaaa", "one.yml", true}, {"aaaa", "one.yml", false}, {"other", "two.yml", false}, {"aaaa", "two.yml", true}} {
		if begun, err := MarkRunDispatched(duty, tc.id, "tools", tc.workflow); err != nil || begun != tc.want {
			t.Fatalf("dispatch of %s for %s begun: %t, %v; want %t", tc.workflow, tc.id, begun, err, tc.want)
		}
	}
	for _, tc := range []struct {
		id     string
		report DeployReport
		want   bool
	}{{"aaaa", DeployReport{ID: "r1", Failed: []int64{7}}, true}, {"aaaa", DeployReport{ID: "r1"}, true}, {"other", DeployReport{ID: "r2"}, false}, {"aaaa", DeployReport{ID: "r3"}, true}} {
		if kept, err := AddRunReport(duty, tc.id, tc.report); err != nil || kept != tc.want {
			t.Fatalf("report %s for %s kept: %t, %v; want %t", tc.report.ID, tc.id, kept, err, tc.want)
		}
	}
	rec = readRun(t, duty)
	if !rec.Deploy.RunDispatched("tools", "one.yml") || !rec.Deploy.RunDispatched("tools", "two.yml") || rec.Deploy.RunDispatched("", "one.yml") || len(rec.Deploy.Dispatched) != 2 {
		t.Fatalf("dispatches on record: %q", rec.Deploy.Dispatched)
	}
	if len(rec.Deploy.Sent) != 2 || rec.Deploy.Sent[0].ID != "r1" || !slices.Equal(rec.Deploy.Sent[0].Failed, []int64{7}) || rec.Deploy.Sent[1].ID != "r3" {
		t.Fatalf("reports on record: %+v", rec.Deploy.Sent)
	}

	// Ended by its name, what it followed stays followed.
	if ended, err := EndRunDeploy(duty, "other"); err != nil || ended {
		t.Fatalf("ended another wait: %t, %v", ended, err)
	}
	if ended, err := EndRunDeploy(duty, "aaaa"); err != nil || !ended {
		t.Fatalf("ending the wait: %t, %v", ended, err)
	}
	if rec := readRun(t, duty); rec.Deploy != nil || !maps.Equal(rec.Followed, map[string]string{"": "aaa", "tools": "bbb"}) {
		t.Fatalf("ending the wait left %+v, followed %v", rec.Deploy, rec.Followed)
	}
	if ended, err := EndRunDeploy(duty, "aaaa"); err != nil || ended {
		t.Fatalf("ended a wait twice: %t, %v", ended, err)
	}

	// The record was removed meanwhile (the duty finished): a confirmation puts it back.
	if err := SaveRunRecord(duty, nil); err != nil {
		t.Fatal(err)
	}
	second := DeployWait{ID: "cccc", Since: 43, Landings: []DeployLanding{{Commit: "ccc"}}}
	stale := session
	stale.Deploy, stale.Followed = &DeployWait{ID: "zzzz"}, map[string]string{"tools": "old"}
	if ok, err := ConfirmRunDeploy(duty, stale, second); err != nil || !ok {
		t.Fatalf("confirming with the record gone: %t, %v", ok, err)
	}
	if rec := readRun(t, duty); rec.Deploy == nil || rec.Deploy.ID != "cccc" || !rec.Deploy.Held || !maps.Equal(rec.Followed, map[string]string{"": "ccc"}) || rec.Board != "b" {
		t.Fatalf("the record put back is %+v, followed %v", rec, rec.Followed)
	}
}

// An asked wait is widened under its own name, before it is confirmed; a held one, or another wait,
// is left as it is.
func TestWidenRunDeploy(t *testing.T) {
	t.Setenv("DUTYBOARD_HOME", t.TempDir())
	const duty = "duty_widen"
	if err := SaveRunRecord(duty, &RunRecord{Board: "b", Agent: "m/1"}); err != nil {
		t.Fatal(err)
	}
	asked := DeployWait{ID: "aaaa", Landings: []DeployLanding{{Commit: "aaa"}}, Seen: map[string]string{"": "aaa"}}
	if err := AskRunDeploy(duty, asked); err != nil {
		t.Fatal(err)
	}
	wider := []DeployLanding{{Commit: "aaa"}, {Repo: "tools", Commit: "bbb"}}
	seen := map[string]string{"": "aaa", "tools": "bbb"}
	if ok, err := WidenRunDeploy(duty, "zzzz", wider, seen); ok || err != nil {
		t.Fatalf("another wait was widened: %t, %v", ok, err)
	}
	if ok, err := WidenRunDeploy(duty, "aaaa", wider, seen); !ok || err != nil {
		t.Fatalf("the asked wait was not widened: %t, %v", ok, err)
	}
	if rec := readRun(t, duty); len(rec.Deploy.Landings) != 2 || !maps.Equal(rec.Deploy.Seen, seen) || rec.Deploy.Held || len(rec.Followed) != 0 {
		t.Fatalf("widened to %+v, followed %v", rec.Deploy, rec.Followed)
	}
	if confirmed, err := ConfirmAskedRunDeploy(duty, "aaaa"); !confirmed || err != nil {
		t.Fatal(confirmed, err)
	}
	if rec := readRun(t, duty); rec.Followed["tools"] != "bbb" || rec.Followed[""] != "aaa" {
		t.Fatalf("confirming the widened wait followed %v", rec.Followed)
	}
	if ok, err := WidenRunDeploy(duty, "aaaa", wider[:1], map[string]string{"": "aaa"}); ok || err != nil {
		t.Fatalf("a held wait was changed: %t, %v", ok, err)
	}
}
