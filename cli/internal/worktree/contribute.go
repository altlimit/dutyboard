package worktree

import (
	"context"
	"errors"
	"fmt"

	"github.com/altlimit/dutyboard/cli/internal/redact"
	"github.com/altlimit/dutyboard/cli/internal/state"
)

const (
	deliveryAborting     = "aborting"
	deliveryAborted      = "aborted"
	deliveryAcknowledged = "acknowledged"
)

// DeliveryAttempt identifies the server reservation. Generation is the value sent to begin,
// before acknowledgment advances it. Reuse the same attempt after losing a response.
type DeliveryAttempt struct {
	Child       string
	OperationID string
	Generation  int64
}

func (a DeliveryAttempt) validate(group DeliveryGroup) error {
	if !deliveryDutyID.MatchString(a.Child) || a.Child == group.Parent || !deliveryOpID.MatchString(a.OperationID) || a.Generation < 0 || a.Generation >= maxDeliveryGeneration {
		return errors.New("invalid delivery child, operation ID, or generation")
	}
	return nil
}

// ContributionCheck comes from trusted machine settings. An empty command means the board
// configured no test command for that repository. Mask obtains the board's current secret mask.
type ContributionCheck struct {
	TestCommand string
	Mask        func() *redact.Masker
}

type ContributionHead struct {
	Name string `json:"name"`
	Base string `json:"base"`
	Head string `json:"head"`
}

// ContributionReceipt contains the protocol 1 ack fields, in canonical repository order.
type ContributionReceipt struct {
	NoChanges bool               `json:"no_changes"`
	Repos     []ContributionHead `json:"repos"`
}

// DeliveryDrift reports a child branch that moved after its candidate was applied.
type DeliveryDrift struct {
	Repo      string
	Candidate string
	ChildHead string
}

func (e *DeliveryDrift) Error() string {
	return fmt.Sprintf("child repository %s is at %s, but the receipt is fixed at %s; keep the newer commits, settle the recorded receipt with RecoverDelivery, then reopen the child to contribute the newer commits", e.Repo, e.ChildHead, e.Candidate)
}

// DeliveryWorktreeIssue reports an applied repository whose current checkout is not ready.
type DeliveryWorktreeIssue struct {
	Repo   string
	Path   string
	Reason error
}

func (e *DeliveryWorktreeIssue) Error() string {
	return fmt.Sprintf("applied delivery repository %s at %q: %v", e.Repo, e.Path, e.Reason)
}

func (e *DeliveryWorktreeIssue) Unwrap() error { return e.Reason }

// DeliveryRecovery describes the local reservation that needs settlement. Receipt is nil until
// every repository was applied. Drift and WorktreeIssues describe current child work separately
// from a frozen receipt. Aborting requests a replay of the same server abort.
type DeliveryRecovery struct {
	Attempt        DeliveryAttempt
	Receipt        *ContributionReceipt
	Aborting       bool
	Steps          map[string]state.DeliveryGitStep
	Drift          []DeliveryDrift
	WorktreeIssues []DeliveryWorktreeIssue
}

// Contribute verifies the opened repositories of a reserved child, and only moves local group
// refs. A failure can leave earlier repositories applied. Retry the same attempt to finish them,
// or request an abort if no refs moved. An acknowledged attempt returns its historical receipt.
func (m *Manager) Contribute(ctx context.Context, group DeliveryGroup, attempt DeliveryAttempt, checks map[string]ContributionCheck) (*ContributionReceipt, error) {
	if err := attempt.validate(group); err != nil {
		return nil, err
	}
	var receipt *ContributionReceipt
	err := m.withDelivery(ctx, group, false, func(d *localDelivery) error {
		op, err := d.findAttempt(attempt)
		if err != nil {
			return err
		}
		if op == nil {
			op, err = m.startContribution(ctx, d, attempt, checks)
			if err != nil {
				return err
			}
		}
		switch op.Phase {
		case deliveryAborted, deliveryAborting:
			return errors.New("this delivery operation is being aborted or was already aborted; use a new reservation after settlement")
		case deliveryAcknowledged:
			receipt, err = d.readyReceipt(ctx, op)
			return err
		}
		if err := d.reconcile(ctx, attempt.OperationID, op, false); err != nil {
			return err
		}
		if err := m.requireCleanAppliedWorktrees(ctx, d, op); err != nil {
			return err
		}
		var unfinished []string
		for _, name := range d.names {
			if step := op.Repos[name]; step != nil && !step.Applied {
				unfinished = append(unfinished, name)
			}
		}
		drift, err := d.appliedDrift(ctx, op)
		if err != nil {
			return err
		}
		if len(unfinished) == 0 && len(drift) > 0 {
			return &drift[0]
		}
		// Retest changed applied repositories first. Once the last step applies, a restart
		// could return the receipt, so the candidates and original bases must stay fixed.
		var toCheck []string
		for _, change := range drift {
			toCheck = append(toCheck, change.Repo)
		}
		for _, name := range append(toCheck, unfinished...) {
			check, ok := checks[name]
			if !ok {
				return fmt.Errorf("missing configured checks for delivery repository %s", name)
			}
			if err := m.contributeRepo(ctx, d, attempt, name, op.Repos[name], check); err != nil {
				return fmt.Errorf("private contribution to %s: %w", name, err)
			}
		}
		if err := d.reconcile(ctx, attempt.OperationID, op, false); err != nil {
			return err
		}
		if err := m.requireCleanAppliedWorktrees(ctx, d, op); err != nil {
			return err
		}
		drift, err = d.appliedDrift(ctx, op)
		if err != nil {
			return err
		}
		if len(drift) > 0 {
			return &drift[0]
		}
		receipt, err = d.readyReceipt(ctx, op)
		return err
	})
	if err != nil {
		return nil, err
	}
	return receipt, nil
}

func (d *localDelivery) findAttempt(a DeliveryAttempt) (*state.DeliveryOperation, error) {
	op, exists := d.journal.Operations[a.OperationID]
	if !exists {
		return nil, nil
	}
	if op == nil || op.Child != a.Child || op.Generation != a.Generation {
		return nil, errors.New("delivery operation ID belongs to a different reservation")
	}
	return op, nil
}

func (m *Manager) startContribution(ctx context.Context, d *localDelivery, a DeliveryAttempt, checks map[string]ContributionCheck) (*state.DeliveryOperation, error) {
	if err := d.requireSettled(); err != nil {
		return nil, err
	}
	op := &state.DeliveryOperation{Child: a.Child, Generation: a.Generation, Repos: make(map[string]*state.DeliveryGitStep)}
	for _, name := range d.names {
		head, err := d.stableHead(ctx, name)
		if err != nil {
			return nil, err
		}
		s := d.childSpec(name, a.Child)
		if !m.Exists(s) {
			if err := m.requireUnopenedDeliveryRepo(ctx, s); err != nil {
				return nil, err
			}
			continue
		}
		if head == "" {
			return nil, fmt.Errorf("open %s as a delivery worktree before contributing", name)
		}
		if _, ok := checks[name]; !ok {
			return nil, fmt.Errorf("missing configured checks for delivery repository %s", name)
		}
		op.Repos[name] = &state.DeliveryGitStep{Base: head, LazySeed: !d.journal.Repos[name].Announced}
	}
	if len(op.Repos) == 0 {
		return nil, errors.New("open a child delivery worktree before contributing")
	}
	return op, d.saveNewAttempt(a.OperationID, op)
}

func (d *localDelivery) saveNewAttempt(id string, op *state.DeliveryOperation) error {
	if len(d.journal.Operations) >= maxDeliveryOperations {
		return errors.New("delivery reached the protocol's contribution reservation limit")
	}
	d.journal.Operations[id], d.journal.Pending = op, id
	return d.save()
}

func (m *Manager) contributeRepo(ctx context.Context, d *localDelivery, a DeliveryAttempt, name string, step *state.DeliveryGitStep, check ContributionCheck) error {
	repo, s := d.journal.Repos[name], d.childSpec(name, a.Child)
	path, err := m.deliveryWorktree(ctx, s, repo)
	if err != nil {
		return err
	}
	for i := 0; i < 3; i++ {
		child, err := deliveryHeadClean(ctx, path)
		if err != nil {
			return err
		}
		if err := deliveryObject(ctx, path, repo.Seed); err != nil {
			return err
		}
		contains, err := deliveryAncestor(ctx, path, repo.Seed, child)
		if err != nil || !contains {
			return errors.Join(errors.New("the child HEAD must retain the original delivery seed"), err)
		}
		old := repo.Head
		if err := deliveryMerge(ctx, path, s, old); err != nil {
			return err
		}
		candidate, err := m.checkContribution(ctx, s, path, step.Base, old, child, check)
		if err != nil {
			return err
		}
		// On a partial retry, old still pins the previously applied candidate until the CAS.
		// A failed test leaves the previous journal entry intact.
		step.Old, step.Child, step.Candidate, step.Applied = old, child, candidate, false
		if err := d.save(); err != nil {
			return err
		}
		casErr := deliveryCAS(ctx, s.Repo, d.ref(name), candidate, old)
		if err := ctx.Err(); err != nil {
			return errors.Join(err, casErr) // leave intent for recovery using a fresh context
		}
		if err := d.reconcileStep(ctx, name, step, false); err != nil {
			return errors.Join(err, casErr)
		}
		if step.Applied {
			return nil
		}
		if repo.Head == old {
			return errors.Join(errors.New("delivery ref did not advance; retry this reservation"), casErr)
		}
	}
	return errors.New("delivery ref advanced during verification three times; retry this reservation")
}

func (m *Manager) checkContribution(ctx context.Context, s Spec, path, base, old, child string, check ContributionCheck) (string, error) {
	candidate, err := deliveryHeadClean(ctx, path)
	if err != nil {
		return "", err
	}
	for _, parent := range []string{old, child} {
		contains, err := deliveryAncestor(ctx, path, parent, candidate)
		if err != nil || !contains {
			return "", errors.Join(errors.New("candidate does not retain the accumulator and child histories"), err)
		}
	}
	s.PrepLater = false
	if err := m.prepIfNeeded(ctx, s, path, false); err != nil {
		return "", err
	}
	if err := requireDeliveryCandidate(ctx, path, candidate); err != nil {
		return "", err
	}
	if check.TestCommand != "" {
		out, err := m.testAt(ctx, s, path, check.TestCommand)
		if err != nil {
			if check.Mask != nil {
				out = check.Mask().String(out)
			}
			return "", fmt.Errorf("tests failed for delivery candidate %s: %w\n%s", candidate, err, out)
		}
	}
	if err := requireDeliveryCandidate(ctx, path, candidate); err != nil {
		return "", err
	}
	var mask *redact.Masker
	if check.Mask != nil {
		mask = check.Mask()
	}
	if err := deliveryConnected(ctx, path, base, candidate); err != nil {
		return "", err
	}
	if err := scanSecretsEnv(ctx, path, base, candidate, mask, deliveryGitEnv); err != nil {
		return "", err
	}
	branch, err := deliveryGit(ctx, path, "symbolic-ref", "--quiet", "HEAD")
	if err != nil || branch != "refs/heads/"+s.Branch() {
		return "", errors.New("worktree left its duty branch during candidate verification")
	}
	return candidate, nil
}

func requireDeliveryCandidate(ctx context.Context, path, candidate string) error {
	head, err := deliveryHeadClean(ctx, path)
	if err == nil && head != candidate {
		err = errors.New("HEAD changed during candidate verification; commit what belongs to the duty and retry")
	}
	return err
}

func (d *localDelivery) reconcile(ctx context.Context, id string, op *state.DeliveryOperation, serverAccepted bool) error {
	if d.journal.Pending != id || (op.Phase != "" && op.Phase != deliveryAborting) || (len(op.Repos) == 0 && op.Phase != deliveryAborting) {
		return errors.New("delivery journal does not contain the active reservation")
	}
	for _, name := range d.names {
		step := op.Repos[name]
		if step != nil {
			if err := d.reconcileStep(ctx, name, step, serverAccepted); err != nil {
				return err
			}
		} else if _, err := d.stableHead(ctx, name); err != nil {
			return err
		}
	}
	return nil
}

func (d *localDelivery) reconcileStep(ctx context.Context, name string, step *state.DeliveryGitStep, serverAccepted bool) error {
	path, repo := d.specs[name].Repo, d.journal.Repos[name]
	if err := deliveryObject(ctx, path, step.Base); err != nil {
		return err
	}
	if step.Candidate == "" && !step.Applied {
		_, err := d.stableHead(ctx, name)
		return err
	}
	for _, oid := range []string{step.Old, step.Child, step.Candidate} {
		if err := deliveryObject(ctx, path, oid); err != nil {
			return err
		}
	}
	actual, err := d.actualHead(ctx, name)
	if err != nil {
		return err
	}
	if actual == step.Candidate {
		alreadyRecorded := step.Applied && repo.Head == actual
		// Recording the server's acceptance of an already applied step sends no receipt.
		if serverAccepted && alreadyRecorded {
			return nil
		}
		if err := deliveryConnected(ctx, path, step.Base, actual); err != nil {
			return err
		}
		if alreadyRecorded {
			return nil
		}
		step.Applied, repo.Head = true, actual
		return d.save()
	}
	if !step.Applied && actual == step.Old && repo.Head == step.Old {
		return nil // the tested intent was saved but the ref did not move
	}
	if !step.Applied && actual != "" {
		advanced, err := deliveryAncestor(ctx, path, step.Old, actual)
		if err != nil {
			return err
		}
		containsCandidate, err := deliveryAncestor(ctx, path, step.Candidate, actual)
		if err != nil {
			return err
		}
		if advanced && (!containsCandidate || step.Candidate == step.Old) {
			// A monotonic competing update won without including this candidate. Keep the original
			// receipt base and retest the next candidate against the new actual head.
			repo.Head, step.Old, step.Child, step.Candidate = actual, "", "", ""
			return d.save()
		}
	}
	return fmt.Errorf("ambiguous delivery ref %s: actual %q, old %q, candidate %q; reconcile on the bound machine", d.ref(name), actual, step.Old, step.Candidate)
}

func (d *localDelivery) receipt(op *state.DeliveryOperation) (*ContributionReceipt, error) {
	receipt := &ContributionReceipt{NoChanges: true, Repos: []ContributionHead{}}
	for name, step := range op.Repos {
		if d.journal.Repos[name] == nil || step == nil || !step.Applied || !objectID(step.Candidate) || !objectID(step.Base) {
			return nil, errors.New("the delivery operation has incomplete repository progress")
		}
	}
	if len(op.Repos) == 0 {
		return nil, errors.New("the delivery operation has no recorded repositories")
	}
	for _, name := range d.names {
		if step := op.Repos[name]; step != nil {
			changed := step.Base != step.Candidate
			receipt.NoChanges = receipt.NoChanges && !changed
			if changed || step.LazySeed {
				receipt.Repos = append(receipt.Repos, ContributionHead{Name: name, Base: step.Base, Head: step.Candidate})
			}
		}
	}
	return receipt, nil
}

func (d *localDelivery) readyReceipt(ctx context.Context, op *state.DeliveryOperation) (*ContributionReceipt, error) {
	receipt, err := d.receipt(op)
	if err != nil {
		return nil, err
	}
	for _, name := range d.names {
		step := op.Repos[name]
		if step == nil {
			continue
		}
		head, err := d.actualHead(ctx, name)
		if err != nil {
			return nil, err
		}
		path := d.specs[name].Repo
		contains, err := deliveryAncestor(ctx, path, step.Candidate, head)
		if err != nil || !contains {
			return nil, errors.Join(fmt.Errorf("delivery ref %s no longer retains receipt commit %s", d.ref(name), step.Candidate), err)
		}
		if err := deliverySnapshotConnected(ctx, path, d.journal.Repos[name].HistoryBase, step.Candidate); err != nil {
			return nil, err
		}
	}
	return receipt, nil
}

func (d *localDelivery) appliedDrift(ctx context.Context, op *state.DeliveryOperation) ([]DeliveryDrift, error) {
	var drift []DeliveryDrift
	for _, name := range d.names {
		step := op.Repos[name]
		if step == nil || !step.Applied {
			continue
		}
		s := d.childSpec(name, op.Child)
		tip, err := deliveryRefHead(ctx, s.Repo, "refs/heads/"+s.Branch())
		if err != nil {
			return nil, err
		}
		if tip != "" && tip != step.Candidate {
			drift = append(drift, DeliveryDrift{Repo: name, Candidate: step.Candidate, ChildHead: tip})
		}
	}
	return drift, nil
}

func (m *Manager) appliedWorktreeIssues(ctx context.Context, d *localDelivery, op *state.DeliveryOperation) ([]DeliveryWorktreeIssue, error) {
	var issues []DeliveryWorktreeIssue
	for _, name := range d.names {
		step := op.Repos[name]
		if step == nil || !step.Applied {
			continue
		}
		s := d.childSpec(name, op.Child)
		path := m.PathOf(s)
		if !m.Exists(s) {
			// Git can still have the branch checked out at a moved path. An absent checkout
			// is otherwise fine because the private ref retains the applied commit.
			var err error
			path, err = deliveryBranchWorktree(ctx, s)
			if err != nil {
				return nil, err
			}
			if path == "" {
				continue
			}
		}
		issue := validateDeliveryWorktree(ctx, path, s, d.journal.Repos[name])
		if issue == nil {
			_, issue = deliveryHeadClean(ctx, path)
		}
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		if issue != nil {
			issues = append(issues, DeliveryWorktreeIssue{Repo: name, Path: path, Reason: issue})
		}
	}
	return issues, nil
}

func (m *Manager) requireCleanAppliedWorktrees(ctx context.Context, d *localDelivery, op *state.DeliveryOperation) error {
	issues, err := m.appliedWorktreeIssues(ctx, d, op)
	if err != nil {
		return err
	}
	if len(issues) > 0 {
		return &issues[0]
	}
	return nil
}

// RecoverDelivery reconciles the outstanding intent without reopening a child or running tests.
// A nil result means no reservation was written locally. A non-nil result keeps its ID and
// generation across process restarts, regardless of whether the server reply was received.
func (m *Manager) RecoverDelivery(ctx context.Context, group DeliveryGroup) (*DeliveryRecovery, error) {
	var recovery *DeliveryRecovery
	err := m.withDelivery(ctx, group, false, func(d *localDelivery) error {
		id := d.journal.Pending
		if id == "" {
			_, err := d.sealableHeads(ctx)
			return err
		}
		op := d.journal.Operations[id]
		if err := d.reconcile(ctx, id, op, false); err != nil {
			return err
		}
		recovery = &DeliveryRecovery{
			Attempt:  DeliveryAttempt{Child: op.Child, OperationID: id, Generation: op.Generation},
			Aborting: op.Phase == deliveryAborting, Steps: make(map[string]state.DeliveryGitStep, len(op.Repos)),
		}
		complete := true
		for name, step := range op.Repos {
			if step == nil || d.journal.Repos[name] == nil {
				return errors.New("invalid repository in delivery reservation")
			}
			recovery.Steps[name] = *step
			complete = complete && step.Applied
		}
		if complete && !recovery.Aborting {
			var err error
			recovery.Receipt, err = d.readyReceipt(ctx, op)
			if err != nil {
				return err
			}
		}
		var err error
		recovery.Drift, err = d.appliedDrift(ctx, op)
		if err != nil {
			return err
		}
		recovery.WorktreeIssues, err = m.appliedWorktreeIssues(ctx, d, op)
		return err
	})
	if err != nil {
		return nil, err
	}
	return recovery, nil
}

// AbortDelivery proves that the reservation moved no refs before the caller sends abort. The
// local reservation remains pending until the caller observes the server's abort acknowledgment.
func (m *Manager) AbortDelivery(ctx context.Context, group DeliveryGroup, a DeliveryAttempt) error {
	if err := a.validate(group); err != nil {
		return err
	}
	return m.withDelivery(ctx, group, false, func(d *localDelivery) error {
		op, err := d.findAttempt(a)
		if err != nil {
			return err
		}
		if op == nil {
			if _, err := d.sealableHeads(ctx); err != nil {
				return err
			}
			return d.saveNewAttempt(a.OperationID, &state.DeliveryOperation{Child: a.Child, Generation: a.Generation, Phase: deliveryAborting})
		}
		if op.Phase == deliveryAborted {
			return nil
		}
		if err := d.reconcile(ctx, a.OperationID, op, false); err != nil {
			return err
		}
		for name, step := range op.Repos {
			if step == nil || d.journal.Repos[name] == nil || d.journal.Repos[name].Head != step.Base {
				return fmt.Errorf("delivery ref for %s moved; finish and acknowledge the same reservation", name)
			}
		}
		op.Phase = deliveryAborting
		return d.save()
	})
}

// AcknowledgeDelivery records an authoritative ack or abort response for the saved snapshot.
// The response does not attest to the current checkout. Call only after verifying the
// response's parent, child, protocol and operation ID. Generation is the server reply's value.
func (m *Manager) AcknowledgeDelivery(ctx context.Context, group DeliveryGroup, a DeliveryAttempt, generation int64, aborted bool) error {
	if err := a.validate(group); err != nil {
		return err
	}
	phase, want := deliveryAcknowledged, a.Generation+1
	if aborted {
		phase, want = deliveryAborted, a.Generation
	}
	if generation != want {
		return errors.New("delivery acknowledgment has the wrong generation")
	}
	return m.withDelivery(ctx, group, false, func(d *localDelivery) error {
		op, err := d.findAttempt(a)
		if err != nil {
			return err
		}
		if op == nil {
			return errors.New("no local delivery reservation to acknowledge")
		}
		if op.Phase == phase {
			return nil
		}
		if err := d.reconcile(ctx, a.OperationID, op, !aborted); err != nil {
			return err
		}
		if aborted != (op.Phase == deliveryAborting) {
			return errors.New("delivery acknowledgment does not match the local settlement")
		}
		if !aborted {
			if _, err := d.receipt(op); err != nil {
				return err
			}
			for name := range op.Repos {
				d.journal.Repos[name].Announced = true
			}
		}
		op.Phase, d.journal.Pending = phase, ""
		return d.save()
	})
}
