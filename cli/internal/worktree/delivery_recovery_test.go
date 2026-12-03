package worktree

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

func TestDeliveryRetestsChangedAppliedRepo(t *testing.T) {
	ctx := context.Background()
	m, g, remotes := deliveryFixture(t, true)
	repo, extra := g.Repos[0].Repo, g.Repos[1].Repo
	seed := getDeliveryHead(t, repo, g, mainDelivery)
	a := DeliveryAttempt{"duty_A", "amend-partial", 0}
	mainPath := openDeliveryChild(t, m, g, a.Child, mainDelivery)
	extraPath := openDeliveryChild(t, m, g, a.Child, "tools")
	extraSeed := getDeliveryHead(t, extra, g, "tools")
	commitIn(t, mainPath, "initial.txt", "initial", "initial child change")
	commitIn(t, extraPath, "tool.txt", "tool", "change tools")
	checks := map[string]ContributionCheck{mainDelivery: {TestCommand: "test -f initial.txt"}, "tools": {TestCommand: "false"}}
	if _, err := m.Contribute(ctx, g, a, checks); err == nil || !strings.Contains(err.Error(), "private contribution to tools") {
		t.Fatalf("expected a partial reservation: %v", err)
	}
	applied := getDeliveryHead(t, repo, g, mainDelivery)
	commitIn(t, mainPath, "follow-up.txt", "needs retest", "correct main while fixing tools")
	newTip := must(t, ctx, mainPath, "rev-parse", "HEAD")
	restarted := &Manager{Root: m.Root}
	checks[mainDelivery] = ContributionCheck{TestCommand: "false"}
	checks["tools"] = ContributionCheck{TestCommand: "test -f tool.txt"}
	if r, err := restarted.Contribute(ctx, g, a, checks); r != nil || err == nil || !strings.Contains(err.Error(), "private contribution to _main") {
		t.Fatalf("changed applied work skipped its tests: %+v %v", r, err)
	}
	recovered, err := restarted.RecoverDelivery(ctx, g)
	wantDrift := []DeliveryDrift{{Repo: mainDelivery, Candidate: applied, ChildHead: newTip}}
	if err != nil || recovered == nil || recovered.Receipt != nil || !recovered.Steps[mainDelivery].Applied || recovered.Steps[mainDelivery].Candidate != applied || !reflect.DeepEqual(recovered.Drift, wantDrift) {
		t.Fatalf("failed retest lost prior progress or branch drift: %+v %v", recovered, err)
	}
	if getDeliveryHead(t, repo, g, mainDelivery) != applied || getDeliveryHead(t, extra, g, "tools") != extraSeed {
		t.Fatal("failed retest changed either private ref")
	}

	// Stop after the new test intent is written, before it can replace the applied ref.
	lock := filepath.Join(repo, ".git", filepath.FromSlash(deliveryRef(g, mainDelivery)+".lock"))
	write(t, lock, "competing ref lock")
	checks[mainDelivery] = ContributionCheck{TestCommand: "test -f initial.txt && test -f follow-up.txt"}
	if _, err := restarted.Contribute(ctx, g, a, checks); err == nil || !strings.Contains(err.Error(), "ref did not advance") {
		t.Fatalf("expected retested intent to preserve the prior ref: %v", err)
	}
	if err := os.Remove(lock); err != nil {
		t.Fatal(err)
	}
	restarted = &Manager{Root: m.Root}
	recovered, err = restarted.RecoverDelivery(ctx, g)
	wantStep := ContributionHead{Name: mainDelivery, Base: seed, Head: newTip}
	if err != nil || recovered == nil || recovered.Receipt != nil {
		t.Fatalf("restart returned an unfinished replacement receipt: %+v %v", recovered, err)
	}
	step := recovered.Steps[mainDelivery]
	if step.Applied || step.Base != seed || step.Old != applied || step.Child != newTip || step.Candidate != newTip {
		t.Fatalf("replacement intent lost the original base or prior CAS head: %+v", step)
	}
	r := contributeDelivery(t, restarted, g, a, checks)
	if r.NoChanges || len(r.Repos) != 2 || r.Repos[0] != wantStep {
		t.Fatalf("receipt omitted the follow-up or changed the original base: %+v", r)
	}
	assertDeliveryAncestor(t, repo, applied, newTip)
	ackDelivery(t, restarted, g, a, false)
	heads, err := restarted.DeliveryHeads(ctx, g)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := restarted.ImportDelivery(ctx, g, heads); err != nil {
		t.Fatal(err)
	}
	if got := read(t, filepath.Join(m.PathOf(g.Repos[0]), "follow-up.txt")); got != "needs retest" {
		t.Fatalf("parent import did not include the retested follow-up: %q", got)
	}
	assertRemoteDelivery(t, remotes[mainDelivery], seed)
	assertRemoteDelivery(t, remotes["tools"], extraSeed)
}

func TestDeliveryFrozenReceiptReportsLaterCommitsForReopen(t *testing.T) {
	ctx := context.Background()
	m, g, remotes := deliveryFixture(t, false)
	repo := g.Repos[0].Repo
	seed := getDeliveryHead(t, repo, g, mainDelivery)
	a := DeliveryAttempt{"duty_A", "frozen-receipt", 0}
	path := openDeliveryChild(t, m, g, a.Child, mainDelivery)
	commitIn(t, path, "initial.txt", "initial", "initial child work")
	checks := map[string]ContributionCheck{mainDelivery: {TestCommand: "test -f initial.txt"}}
	receipt := contributeDelivery(t, m, g, a, checks)
	pinned := receipt.Repos[0].Head
	commitIn(t, path, "later.txt", "later", "follow-up after returning a receipt")
	later := must(t, ctx, path, "rev-parse", "HEAD")
	restarted := &Manager{Root: m.Root}
	var drift *DeliveryDrift
	if r, err := restarted.Contribute(ctx, g, a, checks); r != nil || !errors.As(err, &drift) || drift.Candidate != pinned || drift.ChildHead != later {
		t.Fatalf("frozen retry did not distinguish the newer child head: %+v %v", r, err)
	}
	recovered, err := restarted.RecoverDelivery(ctx, g)
	if err != nil || recovered == nil || !reflect.DeepEqual(recovered.Receipt, receipt) || !reflect.DeepEqual(recovered.Drift, []DeliveryDrift{*drift}) {
		t.Fatalf("recovery lost the replayable receipt or drift: %+v %v", recovered, err)
	}
	if getDeliveryHead(t, repo, g, mainDelivery) != pinned {
		t.Fatal("retry advanced a ref covered by a potentially acknowledged receipt")
	}
	ackDelivery(t, restarted, g, a, false)
	if err := restarted.CleanupDeliveryWorktree(ctx, g, a.Child, mainDelivery, false); err == nil {
		t.Fatal("cleanup discarded the newer child's branch")
	}
	a.OperationID, a.Generation = "reopened-child", 1
	checks[mainDelivery] = ContributionCheck{TestCommand: "test -f later.txt"}
	r := contributeDelivery(t, restarted, g, a, checks)
	if !reflect.DeepEqual(r.Repos, []ContributionHead{{Name: mainDelivery, Base: pinned, Head: later}}) {
		t.Fatalf("a new reservation did not include the retained follow-up: %+v", r)
	}
	assertRemoteDelivery(t, remotes[mainDelivery], seed)
}

func TestDeliveryDetectsDriftWhileFinishingAnotherRepo(t *testing.T) {
	ctx := context.Background()
	m, g, _ := deliveryFixture(t, true)
	a := DeliveryAttempt{"duty_A", "drift-during-test", 0}
	path := openDeliveryChild(t, m, g, a.Child, mainDelivery)
	openDeliveryChild(t, m, g, a.Child, "tools")
	commitIn(t, path, "main.txt", "initial", "initial child work")
	checks := map[string]ContributionCheck{mainDelivery: {}, "tools": {TestCommand: "false"}}
	if _, err := m.Contribute(ctx, g, a, checks); err == nil || !strings.Contains(err.Error(), "private contribution to tools") {
		t.Fatalf("expected the extra repository's test to fail: %v", err)
	}
	applied := getDeliveryHead(t, g.Repos[0].Repo, g, mainDelivery)
	m.Environ = func() []string {
		commitIn(t, path, "later.txt", "preserve", "main edit during tools test")
		return os.Environ()
	}
	checks["tools"] = ContributionCheck{TestCommand: "test -f app.txt"}
	var drift *DeliveryDrift
	if r, err := m.Contribute(ctx, g, a, checks); r != nil || !errors.As(err, &drift) || drift.Candidate != applied {
		t.Fatalf("finishing tools returned a receipt for stale main work: %+v %v", r, err)
	}
	if getDeliveryHead(t, g.Repos[0].Repo, g, mainDelivery) != applied || must(t, ctx, path, "rev-parse", "HEAD") != drift.ChildHead {
		t.Fatal("refusal did not preserve the tested accumulator and newer branch")
	}
}

func TestDeliveryMissingOpenedExtraRequiresCheckoutRestore(t *testing.T) {
	ctx := context.Background()
	m, g, remotes := deliveryFixture(t, true)
	extra := g.Repos[1].Repo
	mainSeed := getDeliveryHead(t, g.Repos[0].Repo, g, mainDelivery)
	a := DeliveryAttempt{"duty_A", "restored-extra", 1}
	b := DeliveryAttempt{"duty_B", "never-opened-extra", 0}
	openDeliveryChild(t, m, g, a.Child, mainDelivery)
	path := openDeliveryChild(t, m, g, a.Child, "tools")
	openDeliveryChild(t, m, g, b.Child, mainDelivery)
	seed := getDeliveryHead(t, extra, g, "tools")
	commitIn(t, path, "tool-only.txt", "all the changes", "change only the extra repository")
	tip := must(t, ctx, path, "rev-parse", "HEAD")
	checks := map[string]ContributionCheck{mainDelivery: {}, "tools": {TestCommand: "test -s tool-only.txt"}}
	must(t, ctx, extra, "worktree", "remove", "--", path)
	restarted := &Manager{Root: m.Root}
	if r := contributeDelivery(t, restarted, g, b, checks); !r.NoChanges || len(r.Repos) != 0 {
		t.Fatalf("receipt included a seed for a repo this child never opened: %+v", r)
	}
	ackDelivery(t, restarted, g, b, false)
	if r, err := restarted.Contribute(ctx, g, a, checks); r != nil || err == nil || !strings.Contains(err.Error(), "restore its worktree") {
		t.Fatalf("missing extra was skipped or failed without restore guidance: %+v %v", r, err)
	}
	if recovery, err := restarted.RecoverDelivery(ctx, g); err != nil || recovery != nil {
		t.Fatalf("restore refusal unexpectedly made a local reservation: %+v %v", recovery, err)
	}
	path = openDeliveryChild(t, restarted, g, a.Child, "tools")
	if must(t, ctx, path, "rev-parse", "HEAD") != tip {
		t.Fatal("restore did not recover the retained branch")
	}
	checks["tools"] = ContributionCheck{TestCommand: "false"}
	if _, err := restarted.Contribute(ctx, g, a, checks); err == nil {
		t.Fatal("expected a partial reservation before losing the checkout again")
	}
	must(t, ctx, extra, "worktree", "remove", "--", path)
	restarted = &Manager{Root: m.Root}
	branch := "duty/" + a.Child
	must(t, ctx, extra, "branch", "-D", "--", branch)
	if _, err := restarted.EnsureDeliveryChild(ctx, g, a.Child, "tools"); err == nil || !strings.Contains(err.Error(), "restore the retained branch") {
		t.Fatalf("restore replaced a missing retained branch with the seed: %v", err)
	}
	must(t, ctx, extra, "branch", branch, tip)
	openDeliveryChild(t, restarted, g, a.Child, "tools")
	checks["tools"] = ContributionCheck{TestCommand: "test -s tool-only.txt"}
	r := contributeDelivery(t, restarted, g, a, checks)
	if r.NoChanges || !reflect.DeepEqual(r.Repos, []ContributionHead{{Name: "tools", Base: seed, Head: tip}}) {
		t.Fatalf("receipt did not contain the restored child-only changes: %+v", r)
	}
	assertRemoteDelivery(t, remotes[mainDelivery], mainSeed)
	assertRemoteDelivery(t, remotes["tools"], seed)
}

func TestDeliverySettledSnapshotRefusesMissingBlob(t *testing.T) {
	for _, file := range []string{"added.txt", "app.txt", "history.txt"} {
		t.Run(file, func(t *testing.T) {
			ctx := context.Background()
			m, g, remotes := deliveryFixture(t, false)
			repo := g.Repos[0].Repo
			seed := getDeliveryHead(t, repo, g, mainDelivery)
			a := DeliveryAttempt{"duty_A", "missing-settled-blob", 0}
			path := openDeliveryChild(t, m, g, a.Child, mainDelivery)
			var historicBlob string
			const historicContent = "committed in the delivery history"
			if file == "history.txt" {
				commitIn(t, path, file, historicContent, "original contents")
				historicBlob = must(t, ctx, path, "rev-parse", "HEAD:"+file)
				commitIn(t, path, file, "replacement contents", "replace original contents")
			}
			commitIn(t, path, "added.txt", "acknowledged child contents", "acknowledge child work")
			contributeDelivery(t, m, g, a, map[string]ContributionCheck{mainDelivery: {TestCommand: "test -s added.txt"}})
			ackDelivery(t, m, g, a, false)
			heads, err := m.DeliveryHeads(ctx, g)
			if err != nil {
				t.Fatal(err)
			}
			if _, err := m.ImportDelivery(ctx, g, heads); err != nil {
				t.Fatal(err)
			}
			if err := m.CleanupDeliveryWorktree(ctx, g, a.Child, mainDelivery, false); err != nil {
				t.Fatal(err)
			}
			head := *heads[0].Head
			blob := must(t, ctx, repo, "rev-parse", head+":"+file)
			if historicBlob != "" {
				blob = historicBlob
			}
			if err := os.Remove(filepath.Join(repo, ".git", "objects", blob[:2], blob[2:])); err != nil {
				t.Fatal(err)
			}
			restarted := &Manager{Root: m.Root}
			_, recoverErr := restarted.RecoverDelivery(ctx, g)
			_, sealErr := restarted.DeliveryHeads(ctx, g)
			_, importErr := restarted.ImportDelivery(ctx, g, heads)
			for name, err := range map[string]error{"recover": recoverErr, "seal": sealErr, "reimport": importErr} {
				if err == nil || !strings.Contains(err.Error(), "restore the missing objects") || !strings.Contains(err.Error(), blob) {
					t.Errorf("%s did not report actionable missing-object evidence for %s: %v", name, blob, err)
				}
			}
			parent := m.PathOf(g.Repos[0])
			if getDeliveryHead(t, repo, g, mainDelivery) != head || must(t, ctx, parent, "rev-parse", "HEAD") != head {
				t.Fatal("object refusal changed the private ref or parent worktree")
			}
			restorePath := filepath.Join(parent, file)
			if historicBlob != "" {
				restorePath = filepath.Join(t.TempDir(), file)
				write(t, restorePath, historicContent)
			}
			if restored := must(t, ctx, parent, "hash-object", "-w", "--", restorePath); restored != blob {
				t.Fatalf("fixture did not restore the missing blob: %s", restored)
			}
			if _, err := restarted.ImportDelivery(ctx, g, heads); err != nil {
				t.Fatalf("import failed after restoring the missing object: %v", err)
			}
			assertRemoteDelivery(t, remotes[mainDelivery], seed)
		})
	}
}

func TestDeliveryObjectVerificationReportsCancellation(t *testing.T) {
	_, g, _ := deliveryFixture(t, false)
	repo := g.Repos[0].Repo
	head := getDeliveryHead(t, repo, g, mainDelivery)
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if err := deliverySnapshotConnected(ctx, repo, head, head); !errors.Is(err, context.Canceled) || !strings.Contains(err.Error(), "interrupted") {
		t.Fatalf("object verification misreported cancellation: %v", err)
	}
}

func TestDeliveryCleanupPreservesMovedCheckedOutBranch(t *testing.T) {
	ctx := context.Background()
	m, g, remotes := deliveryFixture(t, false)
	repo := g.Repos[0].Repo
	seed := getDeliveryHead(t, repo, g, mainDelivery)
	a := DeliveryAttempt{"duty_A", "moved-tree", 0}
	path := openDeliveryChild(t, m, g, a.Child, mainDelivery)
	commitIn(t, path, "moved.txt", "keep the moved worktree", "child commit")
	r := contributeDelivery(t, m, g, a, map[string]ContributionCheck{mainDelivery: {}})
	ackDelivery(t, m, g, a, false)
	moved := filepath.Join(t.TempDir(), a.Child)
	must(t, ctx, repo, "worktree", "move", "--", path, moved)
	restarted := &Manager{Root: m.Root}
	if err := restarted.CleanupDeliveryWorktree(ctx, g, a.Child, mainDelivery, false); err == nil || !strings.Contains(err.Error(), "still checked out") {
		t.Fatalf("cleanup did not protect the checked-out branch: %v", err)
	}
	branch := "refs/heads/duty/" + a.Child
	if must(t, ctx, moved, "symbolic-ref", "HEAD") != branch || must(t, ctx, repo, "rev-parse", branch) != r.Repos[0].Head {
		t.Fatal("cleanup changed the moved worktree's branch")
	}
	if got := read(t, filepath.Join(moved, "moved.txt")); got != "keep the moved worktree" {
		t.Fatalf("cleanup changed the moved checkout: %q", got)
	}
	restarted.Recorded = func(board, duty string) string {
		if board == g.Board && duty == a.Child {
			return moved
		}
		return ""
	}
	if err := restarted.CleanupDeliveryWorktree(ctx, g, a.Child, mainDelivery, false); err != nil {
		t.Fatalf("cleanup failed after recording the moved location: %v", err)
	}
	if _, err := os.Stat(moved); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("registered moved checkout still exists: %v", err)
	}
	if _, err := git(ctx, repo, "show-ref", "--verify", branch); err == nil {
		t.Fatal("cleanup left the branch after removing its checkout")
	}
	if getDeliveryHead(t, repo, g, mainDelivery) != r.Repos[0].Head {
		t.Fatal("cleanup changed the private accumulator")
	}
	assertRemoteDelivery(t, remotes[mainDelivery], seed)
}
