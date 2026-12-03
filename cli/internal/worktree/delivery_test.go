package worktree

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/altlimit/dutyboard/cli/internal/redact"
	"github.com/altlimit/dutyboard/cli/internal/state"
)

const mainDelivery = "_main"

func deliveryFixture(t *testing.T, extra bool) (*Manager, DeliveryGroup, map[string]string) {
	t.Helper()
	t.Setenv("DUTYBOARD_HOME", t.TempDir())
	ctx := context.Background()
	m := &Manager{Root: t.TempDir()}
	g := DeliveryGroup{Board: "game", Parent: "duty_PARENT"}
	remotes := map[string]string{}
	names := []string{""}
	if extra {
		names = append(names, "tools")
	}
	for _, name := range names {
		repo, remote := repoWithRemote(t)
		s := Spec{Repo: repo, Board: g.Board, DutyID: g.Parent, Name: name, Base: "main"}
		g.Repos = append(g.Repos, s)
		remotes[deliveryRepoName(name)] = remote
	}
	if _, _, err := m.Ensure(ctx, g.Repos[0]); err != nil {
		t.Fatal(err)
	}
	if _, err := m.PrepareDelivery(ctx, g); err != nil {
		t.Fatal(err)
	}
	return m, g, remotes
}

func openDeliveryChild(t *testing.T, m *Manager, g DeliveryGroup, child, name string) string {
	t.Helper()
	path, err := m.EnsureDeliveryChild(context.Background(), g, child, name)
	if err != nil {
		t.Fatal(err)
	}
	return path
}

func deliveryRef(g DeliveryGroup, name string) string {
	return "refs/dutyboard/groups/" + g.Parent + "/" + name
}

func getDeliveryHead(t *testing.T, repo string, g DeliveryGroup, name string) string {
	t.Helper()
	return must(t, context.Background(), repo, "rev-parse", "--verify", deliveryRef(g, name))
}

func contributeDelivery(t *testing.T, m *Manager, g DeliveryGroup, a DeliveryAttempt, checks map[string]ContributionCheck) *ContributionReceipt {
	t.Helper()
	r, err := m.Contribute(context.Background(), g, a, checks)
	if err != nil || r == nil {
		t.Fatalf("contribute %s: %+v, %v", a.OperationID, r, err)
	}
	return r
}

func ackDelivery(t *testing.T, m *Manager, g DeliveryGroup, a DeliveryAttempt, abort bool) {
	t.Helper()
	generation := a.Generation + 1
	if abort {
		generation = a.Generation
	}
	if err := m.AcknowledgeDelivery(context.Background(), g, a, generation, abort); err != nil {
		t.Fatal(err)
	}
}

func assertRemoteDelivery(t *testing.T, remote, expected string) {
	t.Helper()
	if refs := must(t, context.Background(), remote, "for-each-ref", "--format=%(refname) %(objectname)"); refs != "refs/heads/main "+expected {
		t.Fatalf("remote refs = %q, want only main at %s", refs, expected)
	}
}

func assertDeliveryAncestor(t *testing.T, repo, older, newer string) {
	t.Helper()
	must(t, context.Background(), repo, "merge-base", "--is-ancestor", older, newer)
}

func TestDeliveryParallelChildrenImportAndRetain(t *testing.T) {
	ctx := context.Background()
	m, g, remotes := deliveryFixture(t, false)
	repo, parent := g.Repos[0].Repo, m.PathOf(g.Repos[0])
	seed := getDeliveryHead(t, repo, g, mainDelivery)
	a, b := DeliveryAttempt{"duty_A", "parallel-a", 0}, DeliveryAttempt{"duty_B", "parallel-b", 1}
	pa := openDeliveryChild(t, m, g, a.Child, mainDelivery)
	pb := openDeliveryChild(t, m, g, b.Child, mainDelivery)
	if must(t, ctx, pa, "rev-parse", "HEAD") != seed || must(t, ctx, pb, "rev-parse", "HEAD") != seed {
		t.Fatal("children did not start from the same seed")
	}
	commitIn(t, pa, "a.txt", "A", "child A")
	commitIn(t, pb, "b.txt", "B", "child B")
	aHead, bHead := must(t, ctx, pa, "rev-parse", "HEAD"), must(t, ctx, pb, "rev-parse", "HEAD")

	entered, proceed := make(chan struct{}), make(chan struct{})
	m.Environ = func() []string {
		close(entered)
		<-proceed
		return os.Environ()
	}
	defer func() {
		select {
		case <-proceed:
		default:
			close(proceed)
		}
	}()
	result := make(chan error, 1)
	go func() {
		_, err := m.Contribute(ctx, g, a, map[string]ContributionCheck{mainDelivery: {TestCommand: "test -f a.txt"}})
		result <- err
	}()
	select {
	case <-entered:
	case err := <-result:
		t.Fatalf("A failed before verification: %v", err)
	case <-time.After(10 * time.Second):
		t.Fatal("A did not reach verification")
	}
	other := &Manager{Root: m.Root}
	short, cancel := context.WithTimeout(ctx, 75*time.Millisecond)
	defer cancel()
	bChecks := map[string]ContributionCheck{mainDelivery: {TestCommand: "test -f a.txt && test -f b.txt && git rev-parse HEAD > .prepped"}}
	if _, err := other.Contribute(short, g, b, bChecks); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("parallel verification did not wait for the persisted group lock: %v", err)
	}
	if got := getDeliveryHead(t, repo, g, mainDelivery); got != seed {
		t.Fatalf("ref moved before test completed: %s", got)
	}
	close(proceed)
	select {
	case err := <-result:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("A never finished")
	}
	assertRemoteDelivery(t, remotes[mainDelivery], seed)
	if _, err := other.Contribute(ctx, g, b, bChecks); err == nil || !strings.Contains(err.Error(), a.OperationID) {
		t.Fatalf("another child entered with an unacknowledged operation: %v", err)
	}
	ackDelivery(t, other, g, a, false)
	r := contributeDelivery(t, other, g, b, bChecks)
	final := r.Repos[0].Head
	if r.NoChanges || r.Repos[0].Base != aHead || strings.TrimSpace(read(t, filepath.Join(pb, ".prepped"))) != final {
		t.Fatalf("B did not test its exact combined result: %+v", r)
	}
	assertDeliveryAncestor(t, repo, aHead, final)
	assertDeliveryAncestor(t, repo, bHead, final)
	assertRemoteDelivery(t, remotes[mainDelivery], seed)
	if err := other.CleanupDeliveryWorktree(ctx, g, b.Child, mainDelivery, false); err == nil {
		t.Fatal("cleanup did not protect a pending reservation")
	}
	ackDelivery(t, other, g, b, false)
	for _, child := range []string{a.Child, b.Child} {
		if err := other.CleanupDeliveryWorktree(ctx, g, child, mainDelivery, false); err != nil {
			t.Fatal(err)
		}
		if _, err := git(ctx, repo, "show-ref", "--verify", "refs/heads/duty/"+child); err == nil {
			t.Fatalf("retained settled child branch %s unnecessarily", child)
		}
	}
	must(t, ctx, repo, "gc", "--prune=now")
	heads, err := other.DeliveryHeads(ctx, g)
	if err != nil || len(heads) != 1 || *heads[0].Head != final {
		t.Fatalf("lost seal inputs after cleanup: %+v, %v", heads, err)
	}
	if got := contributeDelivery(t, other, g, b, nil); !reflect.DeepEqual(got, r) {
		t.Fatalf("replayed receipt changed after branch cleanup: %+v", got)
	}
	write(t, filepath.Join(parent, "dirty.txt"), "parent draft")
	if _, err := other.ImportDelivery(ctx, g, heads); err == nil || !strings.Contains(err.Error(), "clean worktree") {
		t.Fatalf("dirty parent was not refused: %v", err)
	}
	if got := read(t, filepath.Join(parent, "dirty.txt")); got != "parent draft" {
		t.Fatalf("parent draft was altered: %s", got)
	}
	commitIn(t, parent, "dirty.txt", "parent commit", "parent-only commit")
	parentHead := must(t, ctx, parent, "rev-parse", "HEAD")
	if _, err := other.ImportDelivery(ctx, g, heads); err != nil {
		t.Fatal(err)
	}
	combined := must(t, ctx, parent, "rev-parse", "HEAD")
	assertDeliveryAncestor(t, repo, parentHead, combined)
	assertDeliveryAncestor(t, repo, final, combined)
	assertRemoteDelivery(t, remotes[mainDelivery], seed)
}

func TestDeliveryConflictAbortAndRetestLatest(t *testing.T) {
	ctx := context.Background()
	m, g, remotes := deliveryFixture(t, false)
	repo := g.Repos[0].Repo
	seed := getDeliveryHead(t, repo, g, mainDelivery)
	a, b, c := DeliveryAttempt{"duty_A", "conflict-a", 0}, DeliveryAttempt{"duty_B", "conflict-b", 1}, DeliveryAttempt{"duty_C", "conflict-c", 1}
	pa := openDeliveryChild(t, m, g, a.Child, mainDelivery)
	pb := openDeliveryChild(t, m, g, b.Child, mainDelivery)
	pc := openDeliveryChild(t, m, g, c.Child, mainDelivery)
	checks := map[string]ContributionCheck{mainDelivery: {TestCommand: "test -f app.txt"}}
	commitIn(t, pa, "app.txt", "one\nA\nthree\n", "change A")
	commitIn(t, pb, "app.txt", "one\nB\nthree\n", "change B")
	commitIn(t, pc, "extra.txt", "C", "change C")
	ar := contributeDelivery(t, m, g, a, checks)
	ackDelivery(t, m, g, a, false)
	_, err := m.Contribute(ctx, g, b, checks)
	var conflict *DeliveryConflict
	if !errors.As(err, &conflict) || !reflect.DeepEqual(conflict.Files, []string{"app.txt"}) || !strings.Contains(read(t, filepath.Join(pb, "app.txt")), "<<<<<<<") {
		t.Fatalf("conflict was not preserved in B: %+v %v", conflict, err)
	}
	if got := getDeliveryHead(t, repo, g, mainDelivery); got != ar.Repos[0].Head {
		t.Fatalf("B changed the accumulator on conflict: %s", got)
	}
	assertRemoteDelivery(t, remotes[mainDelivery], seed)
	if err := m.AbortDelivery(ctx, g, b); err != nil {
		t.Fatal(err)
	}
	restarted := &Manager{Root: m.Root}
	if r, err := restarted.RecoverDelivery(ctx, g); err != nil || !r.Aborting || r.Attempt != b {
		t.Fatalf("restarted abort = %+v, %v", r, err)
	}
	ackDelivery(t, restarted, g, b, true)
	cr := contributeDelivery(t, restarted, g, c, checks)
	ackDelivery(t, restarted, g, c, false)
	commitIn(t, pb, "app.txt", "one\nAB resolved\nthree\n", "resolve A and B")
	b.OperationID, b.Generation = "conflict-b-retry", 2
	checks[mainDelivery] = ContributionCheck{TestCommand: "test -f extra.txt && git rev-parse HEAD > .prepped"}
	br := contributeDelivery(t, restarted, g, b, checks)
	if br.Repos[0].Base != cr.Repos[0].Head || strings.TrimSpace(read(t, filepath.Join(pb, ".prepped"))) != br.Repos[0].Head {
		t.Fatalf("resolved child did not retest the latest accumulator: %+v", br)
	}
	ackDelivery(t, restarted, g, b, false)
	heads, err := restarted.DeliveryHeads(ctx, g)
	if err != nil {
		t.Fatal(err)
	}
	parent := restarted.PathOf(g.Repos[0])
	commitIn(t, parent, "app.txt", "one\nparent edit\nthree\n", "parent change")
	if _, err := restarted.ImportDelivery(ctx, g, heads); !errors.As(err, &conflict) || !strings.Contains(read(t, filepath.Join(parent, "app.txt")), "<<<<<<<") {
		t.Fatalf("root import conflict did not stay in its worktree: %v", err)
	}
	commitIn(t, parent, "app.txt", "one\nparent and AB resolved\nthree\n", "resolve parent import")
	if _, err := restarted.ImportDelivery(ctx, g, heads); err != nil {
		t.Fatal(err)
	}
	if got := read(t, filepath.Join(parent, "app.txt")); !strings.Contains(got, "parent and AB resolved") {
		t.Fatalf("import lost the manually resolved tree: %s", got)
	}
	assertRemoteDelivery(t, remotes[mainDelivery], seed)
}

func TestDeliveryPartialAndLazyRepos(t *testing.T) {
	ctx := context.Background()
	m, g, remotes := deliveryFixture(t, true)
	main, tools := g.Repos[0].Repo, g.Repos[1].Repo
	mainSeed := getDeliveryHead(t, main, g, mainDelivery)
	toolsSeed := must(t, ctx, tools, "rev-parse", "refs/remotes/origin/main")
	a := DeliveryAttempt{"duty_A", "multi", 0}
	pa := openDeliveryChild(t, m, g, a.Child, mainDelivery)
	pt := openDeliveryChild(t, m, g, a.Child, "tools")
	if err := state.WithDeliveryJournal(ctx, g.Board, g.Parent, func(j *state.DeliveryJournal, _ func() error) error {
		if baseline := j.Repos["tools"].HistoryBase; baseline != toolsSeed {
			t.Fatalf("lazy seed history baseline = %q, want %s", baseline, toolsSeed)
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	heads, err := m.DeliveryHeads(ctx, g)
	if err != nil || len(heads) != 1 {
		t.Fatalf("unannounced lazy seed leaked into seal: %+v %v", heads, err)
	}
	commitIn(t, pa, "child.txt", "main child change", "main child's work")
	commitIn(t, pt, "tool.txt", "extra child change", "extra child's work")
	checks := map[string]ContributionCheck{mainDelivery: {TestCommand: "test -f child.txt"}, "tools": {TestCommand: "false"}}
	if _, err := m.Contribute(ctx, g, a, checks); err == nil || !strings.Contains(err.Error(), "tests failed") {
		t.Fatalf("extra repo should fail: %v", err)
	}
	mainHead := getDeliveryHead(t, main, g, mainDelivery)
	if mainHead == mainSeed || getDeliveryHead(t, tools, g, "tools") != toolsSeed {
		t.Fatal("partial success did not preserve only the successful ref")
	}
	assertRemoteDelivery(t, remotes[mainDelivery], mainSeed)
	assertRemoteDelivery(t, remotes["tools"], toolsSeed)
	restarted := &Manager{Root: m.Root}
	if _, err := restarted.DeliveryHeads(ctx, g); err == nil {
		t.Fatal("a partial child reservation allowed sealing")
	}
	if err := restarted.AbortDelivery(ctx, g, a); err == nil || !strings.Contains(err.Error(), "moved") {
		t.Fatalf("a partial child reservation allowed abort: %v", err)
	}
	state, err := restarted.RecoverDelivery(ctx, g)
	if err != nil || !state.Steps[mainDelivery].Applied || state.Steps["tools"].Applied || state.Receipt != nil {
		t.Fatalf("recovered progress %+v: %v", state, err)
	}
	// An applied checkout can disappear after testing. The accumulator still retains its commit.
	must(t, ctx, main, "worktree", "remove", "--", pa)
	checks[mainDelivery] = ContributionCheck{TestCommand: "false"} // a completed repo must not run again
	checks["tools"] = ContributionCheck{TestCommand: "test -f tool.txt"}
	r := contributeDelivery(t, restarted, g, a, checks)
	if r.NoChanges || len(r.Repos) != 2 || r.Repos[0] != (ContributionHead{mainDelivery, mainSeed, mainHead}) || r.Repos[1].Base != toolsSeed {
		t.Fatalf("unexpected multi-repo receipt: %+v", r)
	}
	ackDelivery(t, restarted, g, a, false)
	heads, err = restarted.DeliveryHeads(ctx, g)
	if err != nil || len(heads) != 2 {
		t.Fatalf("expected both inputs to seal: %+v %v", heads, err)
	}
	if got, err := restarted.ImportDelivery(ctx, g, heads); err != nil || !reflect.DeepEqual(got, []string{mainDelivery, "tools"}) {
		t.Fatalf("import child-only repositories: %v %v", got, err)
	}
	if read(t, filepath.Join(m.PathOf(g.Repos[0]), "child.txt")) != "main child change" || read(t, filepath.Join(m.PathOf(g.Repos[1]), "tool.txt")) != "extra child change" {
		t.Fatal("parent did not see both child-only changes")
	}
	assertRemoteDelivery(t, remotes[mainDelivery], mainSeed)
	assertRemoteDelivery(t, remotes["tools"], toolsSeed)
}

func TestDeliveryNoChangesAndMovingBase(t *testing.T) {
	ctx := context.Background()
	m, g, remotes := deliveryFixture(t, true)
	repo := g.Repos[0].Repo
	seed := getDeliveryHead(t, repo, g, mainDelivery)
	working := t.TempDir()
	must(t, ctx, working, "clone", "--quiet", remotes[mainDelivery], working)
	commitIn(t, working, "remote.txt", "main moved", "move main")
	must(t, ctx, working, "push", "--quiet", "origin", "HEAD:main")
	must(t, ctx, repo, "fetch", "--quiet", "origin")
	remoteHead := must(t, ctx, working, "rev-parse", "HEAD")
	a := DeliveryAttempt{"duty_A", "no_changes", 0}
	pa := openDeliveryChild(t, m, g, a.Child, mainDelivery)
	openDeliveryChild(t, m, g, a.Child, "tools")
	if must(t, ctx, pa, "rev-parse", "HEAD") != seed {
		t.Fatal("child started from moving origin/main")
	}
	checks := map[string]ContributionCheck{mainDelivery: {TestCommand: "test ! -f remote.txt && git rev-parse HEAD > .prepped"}, "tools": {TestCommand: "test -f app.txt"}}
	r := contributeDelivery(t, m, g, a, checks)
	wire, err := json.Marshal(r)
	seedExtra := getDeliveryHead(t, g.Repos[1].Repo, g, "tools")
	want := `{"no_changes":true,"repos":[{"name":"tools","base":"` + seedExtra + `","head":"` + seedExtra + `"}]}`
	if err != nil || string(wire) != want || strings.TrimSpace(read(t, filepath.Join(pa, ".prepped"))) != seed {
		t.Fatalf("untested or incorrect lazy seed receipt: %s, %v", wire, err)
	}
	ackDelivery(t, m, g, a, false)
	b := DeliveryAttempt{"duty_B", "empty_receipt", 1}
	openDeliveryChild(t, m, g, b.Child, mainDelivery)
	r = contributeDelivery(t, m, g, b, checks)
	wire, err = json.Marshal(r)
	if err != nil || string(wire) != `{"no_changes":true,"repos":[]}` {
		t.Fatalf("expected explicit no-change receipt: %s %v", wire, err)
	}
	assertRemoteDelivery(t, remotes[mainDelivery], remoteHead)
	if got := getDeliveryHead(t, repo, g, mainDelivery); got != seed {
		t.Fatalf("no-change child moved the group ref: %s", got)
	}
}

func TestDeliveryCASLossRetestsAndBoundsContention(t *testing.T) {
	for _, n := range []int{1, 3} {
		t.Run(map[int]string{1: "retry succeeds", 3: "retry limit"}[n], func(t *testing.T) {
			ctx := context.Background()
			m, g, remotes := deliveryFixture(t, false)
			repo := g.Repos[0].Repo
			seed := getDeliveryHead(t, repo, g, mainDelivery)
			a := DeliveryAttempt{"duty_A", "cas-a", 0}
			pa := openDeliveryChild(t, m, g, a.Child, mainDelivery)
			commitIn(t, pa, "child.txt", "A", "child's commit")
			var competing []string
			for i := 0; i < n; i++ {
				commitIn(t, repo, "competitor.txt", strings.Repeat("c", i+1), "competing commit")
				competing = append(competing, must(t, ctx, repo, "rev-parse", "HEAD"))
			}
			calls := 0
			m.Environ = func() []string {
				if calls < len(competing) {
					old := getDeliveryHead(t, repo, g, mainDelivery)
					must(t, ctx, repo, "update-ref", deliveryRef(g, mainDelivery), competing[calls], old)
				}
				calls++
				return os.Environ()
			}
			checks := map[string]ContributionCheck{mainDelivery: {TestCommand: "git rev-parse HEAD >> .prepped"}}
			r, err := m.Contribute(ctx, g, a, checks)
			checked := strings.Fields(read(t, filepath.Join(pa, ".prepped")))
			if n == 1 {
				if err != nil || len(checked) != 2 || checked[0] == checked[1] || !reflect.DeepEqual(r.Repos, []ContributionHead{{mainDelivery, seed, checked[1]}}) {
					t.Fatalf("CAS retry receipt or tests invalid: %+v, %v, %v", r, err, checked)
				}
				assertDeliveryAncestor(t, repo, competing[0], checked[1])
			} else {
				if err == nil || !strings.Contains(err.Error(), "three times") || len(checked) != 3 {
					t.Fatalf("contention did not stop after three tests: %+v, %v, %v", r, err, checked)
				}
				if got := getDeliveryHead(t, repo, g, mainDelivery); got != competing[2] {
					t.Fatalf("bounded retry lost the winning ref: %s", got)
				}
				if err := m.AbortDelivery(ctx, g, a); err == nil {
					t.Fatal("abort concealed a changed ref")
				}
				next := contributeDelivery(t, &Manager{Root: m.Root}, g, a, checks)
				assertDeliveryAncestor(t, repo, competing[2], next.Repos[0].Head)
			}
			assertRemoteDelivery(t, remotes[mainDelivery], seed)
		})
	}
}

func TestDeliveryCandidateChangeAndSecretRefusals(t *testing.T) {
	ctx := context.Background()
	m, g, remotes := deliveryFixture(t, false)
	seed := getDeliveryHead(t, g.Repos[0].Repo, g, mainDelivery)
	a := DeliveryAttempt{"duty_A", "verify", 0}
	pa := openDeliveryChild(t, m, g, a.Child, mainDelivery)
	commitIn(t, pa, "child.txt", "candidate", "candidate")
	fixtureValue := "dutyboard-delivery-synthetic-value"
	mask := redact.New([]redact.Entry{{Label: "fixture", Value: fixtureValue}})
	var hit *SecretInCommit
	for _, tc := range []struct {
		command, message string
	}{
		{"git commit --quiet --allow-empty -m changed-by-test", "HEAD changed"},
		{"git checkout --quiet --detach HEAD", "left its duty branch"},
		{"git update-index --assume-unchanged child.txt && echo replaced > child.txt", "requires a full worktree"},
		{"git update-index --skip-worktree child.txt && echo replaced > child.txt", "requires a full worktree"},
		{"echo " + fixtureValue + " && false", "[secret:fixture]"},
	} {
		check := ContributionCheck{TestCommand: tc.command, Mask: func() *redact.Masker { return mask }}
		if _, err := m.Contribute(ctx, g, a, map[string]ContributionCheck{mainDelivery: check}); err == nil || !strings.Contains(err.Error(), tc.message) || strings.Contains(err.Error(), fixtureValue) {
			t.Fatalf("candidate verification error for %q: %v", tc.message, err)
		}
		must(t, ctx, pa, "checkout", "--quiet", "duty/"+a.Child)
		must(t, ctx, pa, "update-index", "--no-assume-unchanged", "child.txt")
		must(t, ctx, pa, "update-index", "--no-skip-worktree", "child.txt")
		must(t, ctx, pa, "restore", "--", "child.txt")
	}
	commitIn(t, pa, "data.txt", fixtureValue, "fixture added")
	commitIn(t, pa, "data.txt", "clean", "fixture removed")
	checks := map[string]ContributionCheck{mainDelivery: {TestCommand: "test -f data.txt", Mask: func() *redact.Masker { return mask }}}
	if _, err := m.Contribute(ctx, g, a, checks); !errors.As(err, &hit) || strings.Contains(err.Error(), fixtureValue) {
		t.Fatalf("secret in intermediate history was not safely refused: %v", err)
	}
	if got := getDeliveryHead(t, g.Repos[0].Repo, g, mainDelivery); got != seed {
		t.Fatalf("unverified candidate moved private ref: %s", got)
	}
	assertRemoteDelivery(t, remotes[mainDelivery], seed)
}

func TestDeliveryRecoveryBoundaries(t *testing.T) {
	ctx := context.Background()
	for _, stage := range []string{"before intent", "before CAS", "after CAS", "before ack", "missing object", "missing blob", "ambiguous descendant"} {
		t.Run(stage, func(t *testing.T) {
			m, g, remotes := deliveryFixture(t, false)
			repo := g.Repos[0].Repo
			seed := getDeliveryHead(t, repo, g, mainDelivery)
			a := DeliveryAttempt{"duty_A", "recover-crash", 21}
			pa := openDeliveryChild(t, m, g, a.Child, mainDelivery)
			commitIn(t, pa, "recover.txt", "recover", "tested commit")
			candidate := must(t, ctx, pa, "rev-parse", "HEAD")
			if _, err := m.Contribute(ctx, g, a, map[string]ContributionCheck{mainDelivery: {TestCommand: "false"}}); err == nil {
				t.Fatal("the reservation reached a ref update before a passing test")
			}
			if stage != "before intent" {
				// Reproduce the durable boundary inside withDelivery, bypassing the next caller step.
				// The Git objects and refs are real, and the restarted Manager has no in-memory journal.
				if err := state.WithDeliveryJournal(ctx, g.Board, g.Parent, func(j *state.DeliveryJournal, save func() error) error {
					step := j.Operations[a.OperationID].Repos[mainDelivery]
					step.Old, step.Child, step.Candidate = seed, candidate, candidate
					return save()
				}); err != nil {
					t.Fatal(err)
				}
			}
			if stage != "before intent" && stage != "before CAS" {
				must(t, ctx, repo, "update-ref", deliveryRef(g, mainDelivery), candidate, seed)
			}
			if stage == "before ack" {
				if r, err := m.RecoverDelivery(ctx, g); err != nil || r.Receipt == nil {
					t.Fatalf("did not recover applied intent before acknowledgment: %+v %v", r, err)
				}
			}
			switch stage {
			case "missing object", "missing blob":
				missing := candidate
				if stage == "missing blob" {
					missing = must(t, ctx, pa, "rev-parse", "HEAD:recover.txt")
				}
				if err := os.Remove(filepath.Join(repo, ".git", "objects", missing[:2], missing[2:])); err != nil {
					t.Fatal(err)
				}
			case "ambiguous descendant":
				commitIn(t, pa, "unverified.txt", "unknown", "unexpected ref advance")
				winner := must(t, ctx, pa, "rev-parse", "HEAD")
				must(t, ctx, repo, "update-ref", deliveryRef(g, mainDelivery), winner, candidate)
			}
			restarted := &Manager{Root: m.Root}
			r, err := restarted.RecoverDelivery(ctx, g)
			switch stage {
			case "missing object", "missing blob", "ambiguous descendant":
				want := "missing"
				if stage == "ambiguous descendant" {
					want = "ambiguous"
				}
				if err == nil || !strings.Contains(err.Error(), want) {
					t.Fatalf("unsafe recovery succeeded: %+v %v", r, err)
				}
				assertRemoteDelivery(t, remotes[mainDelivery], seed)
				return
			case "before intent", "before CAS":
				if err != nil || r.Attempt != a || r.Receipt != nil || r.Steps[mainDelivery].Applied {
					t.Fatalf("unexpected pre-CAS recovery: %+v %v", r, err)
				}
				checks := map[string]ContributionCheck{mainDelivery: {TestCommand: "git rev-parse HEAD > .prepped"}}
				contributeDelivery(t, restarted, g, a, checks)
				if strings.TrimSpace(read(t, filepath.Join(pa, ".prepped"))) != candidate {
					t.Fatal("the old ref required rerunning tests before CAS")
				}
			default:
				if err != nil || r.Receipt == nil || r.Attempt != a || r.Receipt.Repos[0].Head != candidate {
					t.Fatalf("failed to recover exact moved intent: %+v %v", r, err)
				}
				if result := contributeDelivery(t, restarted, g, a, nil); !reflect.DeepEqual(result, r.Receipt) {
					t.Fatalf("lost ACK replay changed the receipt: %+v", result)
				}
			}
			ackDelivery(t, restarted, g, a, false)
			final := &Manager{Root: m.Root}
			ackDelivery(t, final, g, a, false)
			if pending, err := final.RecoverDelivery(ctx, g); err != nil || pending != nil {
				t.Fatalf("acknowledged delivery reappeared after restart: %+v %v", pending, err)
			}
			assertRemoteDelivery(t, remotes[mainDelivery], seed)
		})
	}
}

func TestDeliveryRejectsUnsafeOrChangedInputs(t *testing.T) {
	ctx := context.Background()
	m, g, remotes := deliveryFixture(t, false)
	repo := g.Repos[0].Repo
	seed := getDeliveryHead(t, repo, g, mainDelivery)
	checks := map[string]ContributionCheck{mainDelivery: {}}
	a := DeliveryAttempt{"duty_A", "valid_op", 0}
	pa := openDeliveryChild(t, m, g, a.Child, mainDelivery)
	commitIn(t, pa, "a.txt", "work", "child work")
	for _, tc := range []struct {
		message string
		group   func(*DeliveryGroup)
		attempt func(*DeliveryAttempt)
	}{
		{message: "board or parent ID", group: func(g *DeliveryGroup) { g.Board = "../other" }},
		{message: "board or parent ID", group: func(g *DeliveryGroup) { g.Parent = "duty_PARENT/../main" }},
		{message: "repository spec", group: func(g *DeliveryGroup) { g.Repos[0].Name = "../other" }},
		{message: "repository spec", group: func(g *DeliveryGroup) { g.Repos[0].DutyID = "duty_B" }},
		{message: "duplicate", group: func(g *DeliveryGroup) { g.Repos = append(g.Repos, g.Repos[0]) }},
		{message: "absolute path", group: func(g *DeliveryGroup) { g.Repos[0].Repo = "." }},
		{message: "base branch", group: func(g *DeliveryGroup) { g.Repos[0].Base = "main^{tree}" }},
		{message: "changed clone, remote, or base", group: func(g *DeliveryGroup) { g.Repos[0].Base = "other" }},
		{message: "child, operation ID, or generation", attempt: func(a *DeliveryAttempt) { a.Child = "../duty_A" }},
		{message: "child, operation ID, or generation", attempt: func(a *DeliveryAttempt) { a.Child = g.Parent }},
		{message: "child, operation ID, or generation", attempt: func(a *DeliveryAttempt) { a.OperationID = "bad/id" }},
		{message: "child, operation ID, or generation", attempt: func(a *DeliveryAttempt) { a.Generation = maxDeliveryGeneration }},
	} {
		badGroup, badAttempt := g, a
		badGroup.Repos = append([]Spec(nil), g.Repos...)
		if tc.group != nil {
			tc.group(&badGroup)
		}
		if tc.attempt != nil {
			tc.attempt(&badAttempt)
		}
		if _, err := m.Contribute(ctx, badGroup, badAttempt, checks); err == nil || !strings.Contains(err.Error(), tc.message) {
			t.Fatalf("expected %q refusal, got %v", tc.message, err)
		}
	}
	if _, err := deliveryAncestor(ctx, repo, "HEAD", seed); err == nil || !strings.Contains(err.Error(), "full commit IDs") {
		t.Fatalf("ancestry accepted a revision expression from local state: %v", err)
	}
	foreign, _ := repoWithRemote(t)
	wrong := &Manager{Root: t.TempDir()}
	if _, _, err := wrong.Ensure(ctx, Spec{Repo: foreign, Board: g.Board, DutyID: a.Child}); err != nil {
		t.Fatal(err)
	}
	if _, err := wrong.Contribute(ctx, g, a, checks); err == nil || !strings.Contains(err.Error(), "pinned clone") {
		t.Fatalf("foreign worktree was not refused: %v", err)
	}
	if err := wrong.AbortDelivery(ctx, g, a); err != nil {
		t.Fatal(err)
	}
	ackDelivery(t, wrong, g, a, true)
	a.OperationID = "valid_second"
	must(t, ctx, repo, "symbolic-ref", deliveryRef(g, mainDelivery), "refs/heads/main")
	if _, err := m.Contribute(ctx, g, a, checks); err == nil || !strings.Contains(err.Error(), "must be direct") {
		t.Fatalf("symbolic ref was not refused: %v", err)
	}
	if got := must(t, ctx, repo, "rev-parse", "main"); got != seed {
		t.Fatalf("symbolic group ref redirected a write to main: %s", got)
	}
	assertRemoteDelivery(t, remotes[mainDelivery], seed)
}

func TestDeliverySeedRecoveryAdditionalBatchAndRetainedBranch(t *testing.T) {
	ctx := context.Background()
	m, g, remotes := deliveryFixture(t, false)
	repo, parent := g.Repos[0].Repo, m.PathOf(g.Repos[0])
	seed := getDeliveryHead(t, repo, g, mainDelivery)
	commitIn(t, parent, "parent.txt", "parent plans a new batch", "plan new batch")
	batch := must(t, ctx, parent, "rev-parse", "HEAD")
	if err := state.WithDeliveryJournal(ctx, g.Board, g.Parent, func(j *state.DeliveryJournal, save func() error) error {
		j.Repos[mainDelivery].SeedIntent = batch
		return save()
	}); err != nil {
		t.Fatal(err)
	}
	must(t, ctx, repo, "update-ref", deliveryRef(g, mainDelivery), batch, seed)
	restarted := &Manager{Root: m.Root}
	heads, err := restarted.PrepareDelivery(ctx, g)
	if err != nil || len(heads) != 1 || *heads[0].Head != batch {
		t.Fatalf("root seed replay failed: %+v %v", heads, err)
	}
	a, b := "duty_A", "duty_B"
	pa := openDeliveryChild(t, restarted, g, a, mainDelivery)
	if got := must(t, ctx, pa, "rev-parse", "HEAD"); got != batch {
		t.Fatalf("child did not start from recovered new batch: %s", got)
	}
	commitIn(t, pa, "abandoned.txt", "recoverable unsent work", "failed child work")
	abandoned := must(t, ctx, pa, "rev-parse", "HEAD")
	if err := restarted.CleanupDeliveryWorktree(ctx, g, a, mainDelivery, false); err == nil || !strings.Contains(err.Error(), "outside the accumulator") {
		t.Fatalf("unpublished branch was eligible for deletion: %v", err)
	}
	if err := restarted.CleanupDeliveryWorktree(ctx, g, a, mainDelivery, true); err != nil {
		t.Fatal(err)
	}
	if must(t, ctx, repo, "rev-parse", "refs/heads/duty/"+a) != abandoned || getDeliveryHead(t, repo, g, mainDelivery) != batch {
		t.Fatal("cleanup lost the retained branch or the root batch")
	}
	if reopened := openDeliveryChild(t, restarted, g, a, mainDelivery); must(t, ctx, reopened, "rev-parse", "HEAD") != abandoned {
		t.Fatal("retained unpublished child branch was not reopened")
	}
	openDeliveryChild(t, restarted, g, b, mainDelivery)
	beforeLocalBegin := DeliveryAttempt{b, "abort-before-local-begin", 1}
	if err := restarted.AbortDelivery(ctx, g, beforeLocalBegin); err != nil {
		t.Fatal(err)
	}
	if r, err := m.RecoverDelivery(ctx, g); err != nil || !r.Aborting || r.Attempt != beforeLocalBegin {
		t.Fatalf("lost abort before local begin: %+v %v", r, err)
	}
	if err := m.AcknowledgeDelivery(ctx, g, beforeLocalBegin, 2, true); err == nil {
		t.Fatal("accepted abort response with the next generation")
	}
	if err := m.AcknowledgeDelivery(ctx, g, beforeLocalBegin, 2, false); err == nil {
		t.Fatal("accepted ack response for an abort")
	}
	ackDelivery(t, m, g, beforeLocalBegin, true)
	bAttempt := DeliveryAttempt{b, "clean-b", 1}
	contributeDelivery(t, m, g, bAttempt, map[string]ContributionCheck{mainDelivery: {TestCommand: "test -f parent.txt"}})
	if err := m.AcknowledgeDelivery(ctx, g, bAttempt, 1, true); err == nil || !strings.Contains(err.Error(), "settlement") {
		t.Fatalf("accepted abort reply for an operation prepared for acknowledgment: %v", err)
	}
	ackDelivery(t, m, g, bAttempt, false)
	assertRemoteDelivery(t, remotes[mainDelivery], seed)
}

func TestDeliveryProcessExitsAfterRefUpdate(t *testing.T) {
	const crashEnv = "DUTYBOARD_TEST_DELIVERY_CRASH_REF"
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	if encoded := os.Getenv(crashEnv); encoded != "" {
		var args [3]string
		if err := json.Unmarshal([]byte(encoded), &args); err != nil {
			t.Fatal(err)
		}
		g := DeliveryGroup{Board: args[0], Parent: args[1]}
		if err := state.WithDeliveryJournal(ctx, g.Board, g.Parent, func(j *state.DeliveryJournal, save func() error) error {
			repo := args[2]
			step := j.Operations["crash"].Repos[mainDelivery]
			candidate, err := deliveryCommit(ctx, repo, "refs/heads/duty/duty_A")
			if err != nil {
				return err
			}
			step.Old, step.Child, step.Candidate = step.Base, candidate, candidate
			if err := save(); err != nil {
				return err
			}
			if err := deliveryCAS(ctx, repo, deliveryRef(g, mainDelivery), candidate, step.Base); err != nil {
				return err
			}
			os.Exit(35) // skip the local progress write and all deferred lock cleanup
			return nil
		}); err != nil {
			t.Fatal(err)
		}
		t.Fatal("crash boundary not reached")
	}
	m, g, remotes := deliveryFixture(t, false)
	a := DeliveryAttempt{"duty_A", "crash", 0}
	pa := openDeliveryChild(t, m, g, a.Child, mainDelivery)
	commitIn(t, pa, "crash.txt", "committed before exit", "child before crash")
	seed := getDeliveryHead(t, g.Repos[0].Repo, g, mainDelivery)
	checks := map[string]ContributionCheck{mainDelivery: {TestCommand: "false"}}
	if _, err := m.Contribute(ctx, g, a, checks); err == nil {
		t.Fatal("did not stop at the reservation boundary")
	}
	encoded, err := json.Marshal([3]string{g.Board, g.Parent, g.Repos[0].Repo})
	if err != nil {
		t.Fatal(err)
	}
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	child := exec.CommandContext(ctx, exe, "-test.run=^TestDeliveryProcessExitsAfterRefUpdate$")
	child.Env = append(os.Environ(), crashEnv+"="+string(encoded))
	if out, err := child.CombinedOutput(); !deliveryExit(err, 35) {
		t.Fatalf("child did not exit at the ref boundary: %v\n%s", err, out)
	}
	restarted := &Manager{Root: m.Root}
	r, err := restarted.RecoverDelivery(ctx, g)
	if err != nil || r.Attempt != a || r.Receipt == nil || r.Receipt.Repos[0].Head != must(t, ctx, pa, "rev-parse", "HEAD") {
		t.Fatalf("recovery after process exit: %+v %v", r, err)
	}
	ackDelivery(t, restarted, g, a, false)
	assertRemoteDelivery(t, remotes[mainDelivery], seed)
}

func TestDeliveryReservationAndRepositoryGuards(t *testing.T) {
	ctx := context.Background()
	m, g, _ := deliveryFixture(t, true)
	repo := g.Repos[0].Repo
	seed := getDeliveryHead(t, repo, g, mainDelivery)
	a := DeliveryAttempt{"duty_A", "guarded", 0}
	checks := map[string]ContributionCheck{mainDelivery: {}, "tools": {}}
	if _, err := m.Contribute(ctx, g, a, checks); err == nil || !strings.Contains(err.Error(), "open a child") {
		t.Fatalf("contribution without worktrees: %v", err)
	}
	if err := m.AcknowledgeDelivery(ctx, g, a, 1, false); err == nil || !strings.Contains(err.Error(), "no local") {
		t.Fatalf("acknowledgment without intent: %v", err)
	}
	pa := openDeliveryChild(t, m, g, a.Child, mainDelivery)
	commitIn(t, pa, "a.txt", "work", "new child commit")
	if _, err := m.Contribute(ctx, g, a, nil); err == nil || !strings.Contains(err.Error(), "missing configured checks") {
		t.Fatalf("child omitted validation: %v", err)
	}
	if _, err := m.EnsureDeliveryChild(ctx, g, a.Child, "unknown"); err == nil || !strings.Contains(err.Error(), "unknown") {
		t.Fatalf("unconfigured repository was opened: %v", err)
	}
	if _, err := m.EnsureDeliveryChild(ctx, g, g.Parent, mainDelivery); err == nil || !strings.Contains(err.Error(), "child ID") {
		t.Fatalf("root worktree was opened as a child: %v", err)
	}
	short := g
	short.Repos = g.Repos[:1]
	if _, err := m.DeliveryHeads(ctx, short); err == nil || !strings.Contains(err.Error(), "repositories changed") {
		t.Fatalf("missing configured repository was accepted: %v", err)
	}
	if _, err := m.DeliveryHeads(ctx, DeliveryGroup{Board: g.Board, Parent: g.Parent}); err == nil || !strings.Contains(err.Error(), "one to nine") {
		t.Fatalf("empty repository group was accepted: %v", err)
	}
	fresh := DeliveryGroup{Board: g.Board, Parent: "duty_FRESH", Repos: append([]Spec(nil), g.Repos...)}
	for i := range fresh.Repos {
		fresh.Repos[i].DutyID = fresh.Parent
	}
	if _, err := m.DeliveryHeads(ctx, fresh); err == nil || !strings.Contains(err.Error(), "missing its local journal") {
		t.Fatalf("missing local journal was treated as prepared: %v", err)
	}
	if _, err := m.PrepareDelivery(ctx, fresh); err == nil || !strings.Contains(err.Error(), "at least one clean") {
		t.Fatalf("prepare without seed was accepted: %v", err)
	}
	fresh.Repos[1].Repo = repo
	if _, err := m.PrepareDelivery(ctx, fresh); err == nil || !strings.Contains(err.Error(), "separate linked clone") {
		t.Fatalf("same clone was pinned in two repositories: %v", err)
	}
	oldExtra := g.Repos[1]
	oldExtra.DutyID = a.Child
	if _, _, err := m.Ensure(ctx, oldExtra); err != nil {
		t.Fatal(err)
	}
	if _, err := m.Contribute(ctx, g, a, checks); err == nil || !strings.Contains(err.Error(), "open tools as a delivery worktree") {
		t.Fatalf("ordinary worktree of unseeded extra was accepted: %v", err)
	}
	openDeliveryChild(t, m, g, a.Child, "tools")
	checks[mainDelivery] = ContributionCheck{TestCommand: "false"}
	if _, err := m.Contribute(ctx, g, a, checks); err == nil || !strings.Contains(err.Error(), "tests failed") {
		t.Fatalf("test did not hold the reservation: %v", err)
	}
	if err := m.AcknowledgeDelivery(ctx, g, a, 1, false); err == nil || !strings.Contains(err.Error(), "incomplete") {
		t.Fatalf("accepted incomplete acknowledgment: %v", err)
	}
	if _, err := m.Contribute(ctx, g, DeliveryAttempt{a.Child, a.OperationID, 1}, checks); err == nil || !strings.Contains(err.Error(), "different reservation") {
		t.Fatalf("operation ID accepted a different generation: %v", err)
	}
	if _, err := m.Contribute(ctx, g, a, nil); err == nil || !strings.Contains(err.Error(), "missing configured checks") {
		t.Fatalf("recovery omitted validation: %v", err)
	}
	if err := m.AbortDelivery(ctx, g, a); err != nil {
		t.Fatal(err)
	}
	ackDelivery(t, m, g, a, true)
	if _, err := m.Contribute(ctx, g, a, checks); err == nil || !strings.Contains(err.Error(), "aborted") {
		t.Fatalf("aborted operation was reused: %v", err)
	}
	x := DeliveryAttempt{a.Child, "next", 0}
	checks[mainDelivery] = ContributionCheck{}
	r := contributeDelivery(t, m, g, x, checks)
	ackDelivery(t, m, g, x, false)
	heads, err := m.DeliveryHeads(ctx, g)
	if err != nil {
		t.Fatal(err)
	}
	stale := append([]DeliveryHead(nil), heads...)
	stale[0].Head = &seed
	if _, err := m.ImportDelivery(ctx, g, stale); err == nil || !strings.Contains(err.Error(), "authoritative snapshot") {
		t.Fatalf("stale root seal input was accepted: %v", err)
	}
	if _, err := m.PrepareDelivery(ctx, g); err == nil || !strings.Contains(err.Error(), "import the accumulator") {
		t.Fatalf("root dropped work by preparing from behind the accumulator: %v", err)
	}
	must(t, ctx, repo, "update-ref", deliveryRef(g, mainDelivery), seed, r.Repos[0].Head)
	if _, err := m.DeliveryHeads(ctx, g); err == nil || !strings.Contains(err.Error(), "expected") {
		t.Fatalf("unexplained ref update entered a seal: %v", err)
	}
	if _, err := m.Contribute(ctx, g, x, nil); err == nil || !strings.Contains(err.Error(), "no longer retains") {
		t.Fatalf("unretained history was replayed as an acknowledged receipt: %v", err)
	}
}

func TestDeliveryRefLockFailureLeavesTestedIntent(t *testing.T) {
	ctx := context.Background()
	m, g, remotes := deliveryFixture(t, false)
	a := DeliveryAttempt{"duty_A", "ref-lock", 0}
	pa := openDeliveryChild(t, m, g, a.Child, mainDelivery)
	commitIn(t, pa, "a.txt", "work", "child work")
	repo := g.Repos[0].Repo
	seed := getDeliveryHead(t, repo, g, mainDelivery)
	lockPath := filepath.Join(repo, ".git", filepath.FromSlash(deliveryRef(g, mainDelivery)+".lock"))
	write(t, lockPath, "a competing Git writer owns the ref lock")
	checks := map[string]ContributionCheck{mainDelivery: {TestCommand: "test -f a.txt"}}
	if _, err := m.Contribute(ctx, g, a, checks); err == nil || !strings.Contains(err.Error(), "ref did not advance") {
		t.Fatalf("unexpected CAS result with ref lock held: %v", err)
	}
	if err := os.Remove(lockPath); err != nil {
		t.Fatal(err)
	}
	r, err := m.RecoverDelivery(ctx, g)
	if err != nil || r.Receipt != nil || r.Steps[mainDelivery].Candidate == "" {
		t.Fatalf("lost tested intent without completing CAS: %+v %v", r, err)
	}
	contributeDelivery(t, m, g, a, checks)
	ackDelivery(t, m, g, a, false)
	assertRemoteDelivery(t, remotes[mainDelivery], seed)
}
