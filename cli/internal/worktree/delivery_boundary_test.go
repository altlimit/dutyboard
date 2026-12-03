package worktree

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/altlimit/dutyboard/cli/internal/state"
)

func TestDeliveryPartialRetryChecksAppliedCheckout(t *testing.T) {
	for _, when := range []string{"before retry", "during remaining test", "moved checkout"} {
		t.Run(when, func(t *testing.T) {
			ctx := context.Background()
			m, g, remotes := deliveryFixture(t, true)
			repo, tools := g.Repos[0].Repo, g.Repos[1].Repo
			seed := getDeliveryHead(t, repo, g, mainDelivery)
			a := DeliveryAttempt{"duty_A", "dirty-applied-retry", 0}
			mainPath := openDeliveryChild(t, m, g, a.Child, mainDelivery)
			toolPath := openDeliveryChild(t, m, g, a.Child, "tools")
			toolSeed := getDeliveryHead(t, tools, g, "tools")
			commitIn(t, mainPath, "main.txt", "verified", "main child change")
			checks := map[string]ContributionCheck{mainDelivery: {TestCommand: "test -s main.txt"}, "tools": {TestCommand: "test -s tool.txt"}}
			if _, err := m.Contribute(ctx, g, a, checks); err == nil || !strings.Contains(err.Error(), "private contribution to tools") {
				t.Fatalf("expected an applied main and failing tools test: %v", err)
			}
			applied := getDeliveryHead(t, repo, g, mainDelivery)
			commitIn(t, toolPath, "tool.txt", "fixed", "fix tools")
			toolHead := must(t, ctx, toolPath, "rev-parse", "HEAD")
			if when == "moved checkout" {
				moved := filepath.Join(t.TempDir(), a.Child)
				must(t, ctx, repo, "worktree", "move", "--", mainPath, moved)
				mainPath = moved
			}
			draftPath := filepath.Join(mainPath, "main.txt")
			const draft = "new uncommitted draft"
			restarted := &Manager{Root: m.Root}
			checksRun := 0
			late := when == "during remaining test"
			restarted.Environ = func() []string {
				checksRun++
				if late {
					write(t, draftPath, draft)
				}
				return os.Environ()
			}
			if !late {
				write(t, draftPath, draft)
			}
			var issue *DeliveryWorktreeIssue
			if receipt, err := restarted.Contribute(ctx, g, a, checks); receipt != nil || !errors.As(err, &issue) || issue.Repo != mainDelivery || !strings.Contains(err.Error(), "clean worktree") {
				t.Fatalf("retry treated the dirty checkout as current integrated work: %+v %v", receipt, err)
			}
			if read(t, draftPath) != draft || getDeliveryHead(t, repo, g, mainDelivery) != applied {
				t.Fatal("refusal changed the draft or the previously applied ref")
			}
			if !late && (checksRun != 0 || getDeliveryHead(t, tools, g, "tools") != toolSeed) {
				t.Fatal("early refusal ran the remaining repository or advanced its ref")
			}
			recovery, err := restarted.RecoverDelivery(ctx, g)
			if err != nil || recovery == nil || recovery.Attempt != a || len(recovery.WorktreeIssues) != 1 {
				t.Fatalf("recovery omitted checkout evidence: %+v %v", recovery, err)
			}
			problem := recovery.WorktreeIssues[0]
			if problem.Repo != mainDelivery || !deliverySameFile(problem.Path, mainPath) || !strings.Contains(problem.Error(), "clean worktree") {
				t.Fatalf("recovery did not report the dirty checkout: %+v", problem)
			}
			if late {
				want := &ContributionReceipt{Repos: []ContributionHead{{mainDelivery, seed, applied}, {"tools", toolSeed, toolHead}}}
				if checksRun != 1 || !reflect.DeepEqual(recovery.Receipt, want) || getDeliveryHead(t, tools, g, "tools") != toolHead {
					t.Fatalf("late refusal lost the frozen snapshot: %+v", recovery)
				}
				if receipt, err := restarted.Contribute(ctx, g, a, nil); receipt != nil || !errors.As(err, &issue) {
					t.Fatalf("a dirty checkout was mistaken for a ready frozen retry: %+v %v", receipt, err)
				}
				// The machine can record a server ack already in flight for the old snapshot.
				ackDelivery(t, restarted, g, a, false)
				if read(t, draftPath) != draft || getDeliveryHead(t, repo, g, mainDelivery) != applied {
					t.Fatal("recording the old receipt changed the live draft or applied ref")
				}
			} else {
				if recovery.Receipt != nil {
					t.Fatalf("unfinished reservation had a receipt: %+v", recovery.Receipt)
				}
				must(t, ctx, mainPath, "restore", "--", "main.txt")
				receipt := contributeDelivery(t, restarted, g, a, checks)
				if len(receipt.Repos) != 2 || receipt.Repos[0].Head != applied || receipt.Repos[1].Head != toolHead {
					t.Fatalf("clean retry changed the recorded candidates: %+v", receipt)
				}
				ackDelivery(t, restarted, g, a, false)
			}
			assertRemoteDelivery(t, remotes[mainDelivery], seed)
			assertRemoteDelivery(t, remotes["tools"], toolSeed)
		})
	}
}

func TestDeliverySnapshotChecksUnpublishedParentHistory(t *testing.T) {
	for _, legacy := range []bool{false, true} {
		name := "pinned baseline"
		if legacy {
			name = "older journal without baseline"
		}
		t.Run(name, func(t *testing.T) {
			ctx := context.Background()
			t.Setenv("DUTYBOARD_HOME", t.TempDir())
			m := &Manager{Root: t.TempDir()}
			repo, remote := repoWithRemote(t)
			root := Spec{Repo: repo, Board: "game", DutyID: "duty_PARENT", Base: "main"}
			g := DeliveryGroup{Board: root.Board, Parent: root.DutyID, Repos: []Spec{root}}
			const tracking = "refs/remotes/origin/main"
			originalBase := must(t, ctx, repo, "rev-parse", tracking)
			parent, _, err := m.Ensure(ctx, root)
			if err != nil {
				t.Fatal(err)
			}
			const original = "unpublished parent-only contents"
			commitIn(t, parent, "handoff.txt", original, "parent work before opening children")
			seed := must(t, ctx, parent, "rev-parse", "HEAD")
			blob := must(t, ctx, parent, "rev-parse", "HEAD:handoff.txt")
			// Simulate a refreshed base that advanced on a different branch after the parent forked.
			commitIn(t, repo, "main.txt", "advanced main", "advance the local main fixture")
			advanced := must(t, ctx, repo, "rev-parse", "HEAD")
			must(t, ctx, repo, "update-ref", tracking, advanced, originalBase)
			lock := filepath.Join(repo, ".git", filepath.FromSlash(deliveryRef(g, mainDelivery)+".lock"))
			write(t, lock, "competing ref lock")
			if _, err := m.PrepareDelivery(ctx, g); err == nil || !strings.Contains(err.Error(), "update-ref") {
				t.Fatalf("expected first prepare to stop after journaling its seed intent: %v", err)
			}
			if err := state.WithDeliveryJournal(ctx, g.Board, g.Parent, func(j *state.DeliveryJournal, save func() error) error {
				recorded := j.Repos[mainDelivery]
				if recorded == nil || recorded.HistoryBase != originalBase || recorded.SeedIntent != seed || recorded.Head != "" {
					t.Fatalf("seed intent did not pin the common published ancestor: %+v", recorded)
				}
				if legacy {
					recorded.HistoryBase = ""
					return save()
				}
				return nil
			}); err != nil {
				t.Fatal(err)
			}
			if err := os.Remove(lock); err != nil {
				t.Fatal(err)
			}
			// An observed base that now contains the initial seed must not hide its history on recovery.
			must(t, ctx, repo, "update-ref", tracking, seed, advanced)
			restarted := &Manager{Root: m.Root}
			if _, err := restarted.PrepareDelivery(ctx, g); err != nil {
				t.Fatal(err)
			}
			a := DeliveryAttempt{"duty_A", "parent-history", 0}
			child := openDeliveryChild(t, restarted, g, a.Child, mainDelivery)
			commitIn(t, child, "handoff.txt", "child replacement", "replace parent contents")
			contributeDelivery(t, restarted, g, a, map[string]ContributionCheck{mainDelivery: {TestCommand: "test -s handoff.txt"}})
			ackDelivery(t, restarted, g, a, false)
			heads, err := restarted.DeliveryHeads(ctx, g)
			if err != nil {
				t.Fatal(err)
			}
			if _, err := restarted.ImportDelivery(ctx, g, heads); err != nil {
				t.Fatal(err)
			}
			if err := restarted.CleanupDeliveryWorktree(ctx, g, a.Child, mainDelivery, false); err != nil {
				t.Fatal(err)
			}
			commitIn(t, parent, "next-batch.txt", "new parent work", "prepare another batch")
			if _, err := restarted.PrepareDelivery(ctx, g); err != nil {
				t.Fatal(err)
			}
			heads, err = restarted.DeliveryHeads(ctx, g)
			if err != nil {
				t.Fatal(err)
			}
			if err := os.Remove(filepath.Join(repo, ".git", "objects", blob[:2], blob[2:])); err != nil {
				t.Fatal(err)
			}
			restarted = &Manager{Root: m.Root}
			_, recoverErr := restarted.RecoverDelivery(ctx, g)
			_, sealErr := restarted.DeliveryHeads(ctx, g)
			_, importErr := restarted.ImportDelivery(ctx, g, heads)
			for name, err := range map[string]error{"recover": recoverErr, "seal": sealErr, "reimport": importErr} {
				if err == nil || !strings.Contains(err.Error(), blob) || !strings.Contains(err.Error(), "restore the missing objects") {
					t.Errorf("%s missed unavailable parent history %s: %v", name, blob, err)
				}
			}
			if getDeliveryHead(t, repo, g, mainDelivery) != *heads[0].Head || read(t, filepath.Join(parent, "handoff.txt")) != "child replacement" {
				t.Fatal("refusal changed the accumulator or imported worktree")
			}
			restored := filepath.Join(t.TempDir(), "handoff.txt")
			write(t, restored, original)
			if got := must(t, ctx, repo, "hash-object", "-w", "--", restored); got != blob {
				t.Fatalf("restored wrong object %s", got)
			}
			if _, err := restarted.ImportDelivery(ctx, g, heads); err != nil {
				t.Fatalf("import after restoring parent history: %v", err)
			}
			assertRemoteDelivery(t, remote, originalBase)
		})
	}
}

func TestDeliveryHistoryBaselineWithoutPublishedAncestor(t *testing.T) {
	ctx := context.Background()
	repo, _ := repoWithRemote(t)
	head := must(t, ctx, repo, "rev-parse", "HEAD")
	if base, err := deliveryHistoryBase(ctx, repo, "refs/heads/missing", head); err != nil || base != "" {
		t.Fatalf("missing base should require a full history check: %q %v", base, err)
	}
	tree := must(t, ctx, repo, "rev-parse", "HEAD^{tree}")
	unrelated := must(t, ctx, repo, "commit-tree", tree, "-m", "unrelated history")
	if base, err := deliveryHistoryBase(ctx, repo, "refs/heads/main", unrelated); err != nil || base != "" {
		t.Fatalf("unrelated base should require a full history check: %q %v", base, err)
	}
	if err := deliverySnapshotConnected(ctx, repo, "refs/heads/main", head); err == nil || !strings.Contains(err.Error(), "invalid delivery history baseline") {
		t.Fatalf("snapshot accepted a mutable ref as a recovered baseline: %v", err)
	}
}
