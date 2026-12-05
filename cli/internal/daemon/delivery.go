package daemon

// Grouped delivery, protocol 1 (docs/design/parent-child-delivery.md). A delivery parent files
// children; each child's verified work goes into the parent's private accumulator on this machine,
// never to a remote; the parent, resumed once they have all finished, reviews the combined work and
// lands it once. Children never deploy: every path that publishes or deploys refuses them here, on
// top of the board's own refusals.

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/altlimit/dutyboard/cli/internal/board"
	"github.com/altlimit/dutyboard/cli/internal/prompt"
	"github.com/altlimit/dutyboard/cli/internal/state"
	"github.com/altlimit/dutyboard/cli/internal/worktree"
)

const mainRepoKey = "_main"

// childNoDeploy is the refusal every publishing or deploying path gives a delivery child.
const childNoDeploy = "this duty is a delivery child: it never lands, pushes, opens a pull request or deploys. " + prompt.DeliveryGuidance

// deliveryPause is how long a child waits between asks while a sibling's contribution is settled.
var deliveryPause = 2 * time.Second

// deliveryContention is how long a child waits for a sibling's contribution before giving up.
var deliveryContention = 3 * time.Minute

// deliveryName is a repository's name on the wire: "_main" for the main one.
func deliveryName(spec string) string {
	if spec == "" {
		return mainRepoKey
	}
	return spec
}

// specName is a repository's name in a worktree spec: "" for the main one.
func specName(wire string) string {
	if wire == mainRepoKey {
		return ""
	}
	return wire
}

// groupMember is a duty whose work is part of a delivery group.
func (r *Run) groupMember() bool { return r.Child || r.grouped.Load() }

// deliveryGroup is the local group of the delivery parent rootID: every repository the board
// configures, as the parent's specs. A board must name its main repository's URL to group work.
func (d *Daemon) deliveryGroup(ctx context.Context, run *Run, boardID, rootID string, v board.BoardView) (worktree.DeliveryGroup, error) {
	if v.Profile == nil || v.Profile.RepoURL == "" {
		return worktree.DeliveryGroup{}, errors.New("grouped delivery needs a board whose profile names its repository")
	}
	main := d.specFor(ctx, boardID, rootID, v)
	main.PrepLater = false
	specs := []worktree.Spec{main}
	for _, r := range boardRepos(v) {
		specs = append(specs, d.repoSpec(ctx, boardID, rootID, r))
	}
	for i := range specs {
		specs[i].MaskOutput = run.mask
	}
	return worktree.DeliveryGroup{Board: boardID, Parent: rootID, Repos: specs}, nil
}

// boundHere refuses a group this machine is not bound to, or one that does not speak protocol 1.
func (d *Daemon) boundHere(protocol int, machine string) error {
	if protocol != board.DeliveryProtocol {
		return fmt.Errorf("this delivery group speaks protocol %d, and this dutyboard speaks %d", protocol, board.DeliveryProtocol)
	}
	if machine == "" || machine != d.opt.Config.MachineID {
		return fmt.Errorf("this delivery group is bound to machine %q, and only that machine works it", machine)
	}
	return nil
}

func deliveryHeadsOf(heads []worktree.DeliveryHead) []board.DeliveryRepo {
	out := make([]board.DeliveryRepo, len(heads))
	for i, h := range heads {
		out[i] = board.DeliveryRepo{Name: h.Name, Head: h.Head}
	}
	return out
}

func sameHeads(a []worktree.DeliveryHead, b []board.DeliveryRepo) bool {
	return slices.EqualFunc(a, b, func(x worktree.DeliveryHead, y board.DeliveryRepo) bool {
		return x.Name == y.Name && (x.Head == nil) == (y.Head == nil) && (x.Head == nil || *x.Head == *y.Head)
	})
}

// sealable are the announced heads of the board's record, as seal and import take them.
func sealable(heads []board.DeliveryRepo) []worktree.DeliveryHead {
	var out []worktree.DeliveryHead
	for _, h := range heads {
		if h.Head != nil {
			head := *h.Head
			out = append(out, worktree.DeliveryHead{Name: h.Name, Head: &head})
		}
	}
	return out
}

// deliveryFailure says a delivery operation's failure as the session reads it; a board that does not
// know the operation (an older one answers 404) never lets the work go on without it.
func deliveryFailure(what string, err error) string {
	if board.IsStatus(err, http.StatusNotFound) {
		return what + ": this board does not support grouped delivery yet, so nothing was done. Deliver the work as one duty instead."
	}
	return what + ": " + err.Error()
}

// beforeGroupedFiling runs before a session's duty_enqueue is passed on. A child's filing joins its
// own group (the board defaults it); a parent naming the duty it holds first has its group prepared:
// clean committed HEADs recorded as the accumulator's seeds, on this machine and on the board.
func (d *Daemon) beforeGroupedFiling(ctx context.Context, run *Run, args map[string]any) string {
	id, named := args["delivery_parent_id"].(string)
	if run.Child {
		if named && id != run.Parent {
			return "work filed while holding a delivery child joins its parent, " + run.Parent + ": it cannot join another group"
		}
		return ""
	}
	if !named || id == "" {
		return ""
	}
	if id != run.DutyID {
		return "only the duty this session holds, " + run.DutyID + ", can be a delivery parent here"
	}
	if run.Files || run.Kind != "work" {
		return "only a work duty on a board with a repository can be delivered in pieces"
	}
	if landed, _ := run.commits(); len(landed) > 0 || run.integration() != nil {
		return "this duty has already integrated its work, so it cannot become a delivery parent: file the pieces as ordinary duties"
	}
	return d.prepareGroup(ctx, run)
}

// prepareGroup records the parent's clean committed HEADs as its group's seeds, locally and then on
// the board, and confirms the board's group is this machine's, before any child is filed.
func (d *Daemon) prepareGroup(ctx context.Context, run *Run) string {
	run.repoMu.Lock()
	defer run.repoMu.Unlock()
	v := d.view(run.Board)
	fresh, err := d.api.Get(ctx, run.Board, run.DutyID)
	if err != nil {
		return "could not read this duty before preparing its delivery group, so nothing was filed: " + err.Error()
	}
	var generation int64
	if g := fresh.DeliveryGroup; g != nil {
		if err := d.boundHere(g.Protocol, g.MachineID); err != nil {
			return err.Error()
		}
		if g.Phase != "open" || g.Pending {
			return "this delivery group is " + g.Phase + " or settling a contribution, so no child can be added now"
		}
		generation = g.Generation
	}
	group, err := d.deliveryGroup(ctx, run, run.Board, run.DutyID, v)
	if err != nil {
		return err.Error() + ", so nothing was filed"
	}
	heads, err := d.wt.PrepareDelivery(ctx, group)
	if err != nil {
		return "the parent's work is not ready to be delivered in pieces, so nothing was filed: " + run.mask(err.Error()) + ". Commit everything that belongs to this duty first."
	}
	// From here the board may hold a group for it, answer lost or not: its integration asks the board.
	run.grouped.Store(true)
	if fresh.DeliveryGroup == nil || !sameHeads(heads, fresh.DeliveryHeads) {
		sum := sha256.New()
		b, _ := json.Marshal(heads)
		fmt.Fprintf(sum, "%d\x00%s", generation, b)
		op := "prep-" + hex.EncodeToString(sum.Sum(nil))[:40]
		if _, err := d.api.Delivery(ctx, run.Board, "prepare", run.DutyID, run.Agent, generation, op,
			map[string]any{"unpublished": true, "repos": deliveryHeadsOf(heads)}); err != nil {
			return deliveryFailure("preparing the delivery group failed, so nothing was filed", err)
		}
		if fresh, err = d.api.Get(ctx, run.Board, run.DutyID); err != nil {
			return "could not confirm the prepared delivery group, so nothing was filed: " + err.Error()
		}
	}
	g := fresh.DeliveryGroup
	if g == nil || !sameHeads(heads, fresh.DeliveryHeads) {
		return "the board's delivery group does not match this machine's, so nothing was filed"
	}
	if err := d.boundHere(g.Protocol, g.MachineID); err != nil {
		return err.Error() + ", so nothing was filed"
	}
	run.grouped.Store(true)
	return ""
}

// beforeWaitChildren runs before a parent's duty_wait_children is passed on: its committed HEADs
// must still be its group's seeds. Committed changes since filing are recorded as the new seeds
// (the board's prepare again); anything else is refused, never reset.
func (d *Daemon) beforeWaitChildren(ctx context.Context, run *Run) string {
	if run.Child {
		return "a delivery child does not wait for children: integrate your work and complete"
	}
	if refusal := d.prepareGroup(ctx, run); refusal != "" {
		return strings.Replace(refusal, "nothing was filed", "the duty does not wait yet", 1)
	}
	return ""
}

// afterWaitChildren answers a wait the board found ready at once: every child had already finished,
// so the duty stays active and their combined work is merged into its worktree now.
func (d *Daemon) afterWaitChildren(ctx context.Context, run *Run, reply json.RawMessage) json.RawMessage {
	var env struct {
		ID     json.RawMessage `json:"id"`
		Result struct {
			Structured struct {
				Ready bool `json:"ready"`
			} `json:"structuredContent"`
			IsError bool `json:"isError"`
		} `json:"result"`
	}
	if json.Unmarshal(reply, &env) != nil || env.Result.IsError || !env.Result.Structured.Ready {
		return reply
	}
	fresh, err := d.api.Get(ctx, run.Board, run.DutyID)
	if err != nil {
		return toolText(env.ID, "every child has finished, but the duty could not be read to merge their work: "+err.Error()+". Call duty_wait_children again.", true)
	}
	in := d.importChildren(ctx, run, fresh)
	if in == nil {
		return reply
	}
	return toolJSON(env.ID, map[string]any{"ok": true, "ready": true, "children": in.Children, "imported": in.Imported, "problem": in.Problem,
		"next": "Review the combined work and test the whole, then duty_integrate lands it once, and duty_complete."}, false)
}

// importChildren merges the finished children's combined work into the parent's worktrees, for its
// review, and says what came in. Nil when the duty has no finished group. A claim's brief carries only
// the group's summary, so the announced heads are read fresh; a group already sealed or delivered (a
// restart under a landing) is described, not imported again.
func (d *Daemon) importChildren(ctx context.Context, run *Run, duty *board.Duty) *prompt.Delivery {
	g := duty.DeliveryGroup
	if g == nil || g.Phase == "cancelled" || g.Counts.Total == 0 || g.Counts.Terminal < g.Counts.Total {
		return nil
	}
	if duty.DeliveryHeads == nil {
		fresh, err := d.api.Get(ctx, run.Board, run.DutyID)
		if err != nil {
			return &prompt.Delivery{Phase: g.Phase, Problem: "this duty could not be read to merge its children's work: " + run.mask(err.Error())}
		}
		if fresh.DeliveryGroup == nil {
			return nil
		}
		duty, g = fresh, fresh.DeliveryGroup
	}
	out := &prompt.Delivery{Phase: g.Phase}
	children, err := d.api.DeliveryChildren(ctx, run.Board, run.DutyID)
	if err != nil {
		out.Problem = "the children could not be listed: " + run.mask(err.Error())
	}
	for _, c := range children {
		state := "pending"
		if c.DeliveryContribution != nil {
			state = c.DeliveryContribution.State
		}
		out.Children = append(out.Children, prompt.DeliveryChild{ID: c.ID, Title: run.mask(c.Title), Status: c.Status, State: state, Reason: run.mask(c.ExclusionReason)})
	}
	run.grouped.Store(true)
	if g.Phase != "open" {
		return out
	}
	if g.Pending {
		out.Problem = "a child's contribution is still being settled; call duty_wait_children again"
		return out
	}
	if err := d.boundHere(g.Protocol, g.MachineID); err != nil {
		out.Problem = err.Error()
		return out
	}
	v := d.view(run.Board)
	group, err := d.deliveryGroup(ctx, run, run.Board, run.DutyID, v)
	if err != nil {
		out.Problem = run.mask(err.Error())
		return out
	}
	run.repoMu.Lock()
	imported, err := d.wt.ImportDelivery(ctx, group, sealable(duty.DeliveryHeads))
	run.repoMu.Unlock()
	for _, name := range imported {
		if name != mainRepoKey {
			run.markOpen(name)
		}
		out.Imported = append(out.Imported, strings.Replace(name, mainRepoKey, "main", 1))
	}
	if err != nil {
		out.Problem = run.mask(err.Error())
	}
	return out
}

// openChild makes a delivery child's worktree of one repository from its parent's accumulator.
func (d *Daemon) openChild(ctx context.Context, run *Run, v board.BoardView, name string) (string, error) {
	group, err := d.deliveryGroup(ctx, run, run.Board, run.Parent, v)
	if err != nil {
		return "", err
	}
	return d.wt.EnsureDeliveryChild(ctx, group, run.DutyID, deliveryName(name))
}

// childReady refuses to start a delivery child this machine may not work.
func (d *Daemon) childReady(duty *board.Duty) error {
	return d.boundHere(duty.DeliveryProtocol, duty.DeliveryMachineID)
}

// contributeChild is a delivery child's duty_integrate: its verified work goes into the parent's
// private accumulator, under a reservation the board acknowledges. Nothing reaches a remote; nothing
// enters the run's landings.
func (d *Daemon) contributeChild(ctx context.Context, run *Run, v board.BoardView) (map[string]any, string) {
	fresh, err := d.api.Get(ctx, run.Board, run.DutyID)
	if err != nil {
		return nil, "could not read this duty before integrating, so nothing was integrated: " + err.Error()
	}
	if !fresh.IsDeliveryChild() || fresh.DeliveryParentID != run.Parent {
		return nil, "this duty is no longer the delivery child it started as, so nothing was integrated"
	}
	if err := d.childReady(fresh); err != nil {
		return nil, err.Error()
	}
	group, err := d.deliveryGroup(ctx, run, run.Board, run.Parent, v)
	if err != nil {
		return nil, err.Error()
	}
	checks := map[string]worktree.ContributionCheck{}
	if v.Profile != nil {
		checks[mainRepoKey] = worktree.ContributionCheck{TestCommand: v.Profile.TestCommand, Mask: run.masker}
	}
	for _, r := range boardRepos(v) {
		checks[r.Name] = worktree.ContributionCheck{TestCommand: r.TestCommand, Mask: run.masker}
	}

	run.repoMu.Lock()
	defer run.repoMu.Unlock()
	if c := fresh.DeliveryContribution; c != nil && (c.State == "integrated" || c.State == "no_changes") {
		return d.contributed(ctx, run, group, c)
	}
	deadline := time.Now().Add(deliveryContention)
	for {
		attempt, wait, refusal := d.reserve(ctx, run, group)
		if refusal != "" {
			return nil, refusal
		}
		if wait {
			if time.Now().After(deadline) {
				return nil, "a sibling's contribution to the parent is still being settled, so nothing was integrated yet: call duty_integrate again in a minute"
			}
			select {
			case <-ctx.Done():
				return nil, "stopped before integrating: " + ctx.Err().Error()
			case <-time.After(deliveryPause):
			}
			continue
		}
		return d.finishContribution(ctx, run, group, *attempt, checks)
	}
}

// reserve finds this child's reservation: one left pending here or on the board, or a new one. wait
// is a sibling's contribution in the way.
func (d *Daemon) reserve(ctx context.Context, run *Run, group worktree.DeliveryGroup) (*worktree.DeliveryAttempt, bool, string) {
	recovery, err := d.wt.RecoverDelivery(ctx, group)
	if err != nil {
		return nil, false, "the parent's private work needs recovery on this machine before anything more is integrated: " + run.mask(err.Error())
	}
	if recovery != nil {
		if recovery.Attempt.Child != run.DutyID {
			return nil, true, ""
		}
		if recovery.Aborting {
			if refusal := d.settleAbort(ctx, run, group, recovery.Attempt); refusal != "" {
				return nil, false, refusal
			}
			return d.reserve(ctx, run, group)
		}
		return &recovery.Attempt, false, ""
	}
	parent, err := d.api.Get(ctx, run.Board, run.Parent)
	if err != nil {
		return nil, false, "could not read the delivery parent, so nothing was integrated: " + err.Error()
	}
	g := parent.DeliveryGroup
	if g == nil || g.Phase != "open" {
		return nil, false, "the delivery parent is not open for contributions, so nothing was integrated"
	}
	if p := parent.DeliveryPending; p != nil {
		if p.DutyID != run.DutyID {
			return nil, true, ""
		}
		// Reserved on the board, never recorded here: that reservation is this attempt.
		return &worktree.DeliveryAttempt{Child: run.DutyID, OperationID: p.OperationID, Generation: p.Generation - 1}, false, ""
	}
	op := "c-" + randomHex(12)
	_, err = d.api.Delivery(ctx, run.Board, "begin", run.DutyID, run.Agent, g.Generation, op, nil)
	if err != nil {
		var e *board.Error
		if errors.As(err, &e) && e.Status == http.StatusConflict && (strings.Contains(e.Message, "pending") || strings.Contains(e.Message, "generation")) {
			return nil, true, "" // a sibling went first; ask again
		}
		if errors.As(err, &e) {
			return nil, false, deliveryFailure("the board did not reserve this contribution, so nothing was integrated", err)
		}
		// Not known whether the board took it: the parent's pending reservation says.
		return nil, true, ""
	}
	return &worktree.DeliveryAttempt{Child: run.DutyID, OperationID: op, Generation: g.Generation}, false, ""
}

// finishContribution verifies and applies the reserved contribution, then settles it on the board:
// acknowledged once every ref moved, aborted when none did and it cannot go on.
func (d *Daemon) finishContribution(ctx context.Context, run *Run, group worktree.DeliveryGroup, a worktree.DeliveryAttempt, checks map[string]worktree.ContributionCheck) (map[string]any, string) {
	receipt, err := d.wt.Contribute(ctx, group, a, checks)
	var drift *worktree.DeliveryDrift
	if errors.As(err, &drift) {
		recovery, rerr := d.wt.RecoverDelivery(ctx, group)
		if rerr == nil && recovery != nil && recovery.Receipt != nil {
			receipt, err = recovery.Receipt, nil
		}
	}
	if err != nil {
		words := run.mask(err.Error())
		var conflict *worktree.DeliveryConflict
		if errors.As(err, &conflict) {
			words = fmt.Sprintf("merging the parent's combined work into this branch stopped on conflicts in %s: resolve them here, `git add` them, `git commit --no-edit`, then call duty_integrate again", strings.Join(conflict.Files, ", "))
		}
		if ctx.Err() != nil {
			return nil, "stopped while integrating: " + words
		}
		// Nothing moved: let the siblings go on, and reserve again next time.
		if d.wt.AbortDelivery(ctx, group, a) == nil {
			if refusal := d.settleAbort(ctx, run, group, a); refusal != "" {
				return nil, words + "\n\n" + refusal
			}
		}
		return nil, "nothing was integrated into the parent: " + words
	}
	var reply *board.DeliveryReply
	for attempt := 1; ; attempt++ {
		reply, err = d.api.Delivery(ctx, run.Board, "ack", run.DutyID, run.Agent, a.Generation, a.OperationID,
			map[string]any{"no_changes": receipt.NoChanges, "repos": receipt.Repos})
		var e *board.Error
		if err == nil || errors.As(err, &e) || attempt >= 3 || ctx.Err() != nil {
			break
		}
	}
	if err != nil {
		return nil, deliveryFailure("the contribution is ready in the parent's private work, but the board did not acknowledge it; call duty_integrate again to settle it", err)
	}
	if err := d.wt.AcknowledgeDelivery(ctx, group, a, reply.Generation, false); err != nil {
		return nil, "the board acknowledged the contribution, but this machine could not record it: " + run.mask(err.Error()) + ". Call duty_integrate again."
	}
	answer := d.childAnswer(run, a.OperationID, reply.Generation, receipt.NoChanges, receipt.Repos)
	if drift != nil {
		answer["drift"] = run.mask(drift.Error())
	}
	return answer, ""
}

func (d *Daemon) settleAbort(ctx context.Context, run *Run, group worktree.DeliveryGroup, a worktree.DeliveryAttempt) string {
	reply, err := d.api.Delivery(ctx, run.Board, "abort", run.DutyID, run.Agent, a.Generation, a.OperationID, map[string]any{"refs_unchanged": true})
	if err != nil {
		return deliveryFailure("the board did not release this contribution's reservation; call duty_integrate again", err)
	}
	if err := d.wt.AcknowledgeDelivery(ctx, group, a, reply.Generation, true); err != nil {
		return "the board released the reservation, but this machine could not record it: " + run.mask(err.Error())
	}
	return ""
}

// contributed answers a child whose contribution the board already acknowledged, as long as nothing
// was committed since that is not in it.
func (d *Daemon) contributed(ctx context.Context, run *Run, group worktree.DeliveryGroup, c *board.DeliveryContribution) (map[string]any, string) {
	repos := make([]worktree.ContributionHead, 0, len(c.Repos))
	for _, r := range c.Repos {
		repos = append(repos, worktree.ContributionHead{Name: r.Name, Base: r.Base, Head: r.Head})
	}
	for _, s := range group.Repos {
		s.DutyID = run.DutyID
		if !d.wt.Exists(s) {
			continue
		}
		head, err := worktree.Head(ctx, d.wt.PathOf(s))
		if err != nil {
			return nil, "could not read this worktree: " + err.Error()
		}
		known := false
		for _, r := range c.Repos {
			known = known || r.Name == deliveryName(s.Name) && r.Head == head || r.Name == deliveryName(s.Name) && r.Base == head
		}
		if !known && len(c.Repos) > 0 {
			return nil, fmt.Sprintf("this duty's contribution was acknowledged, but %s has commits since that are not in it. They cannot join the parent now: ask a person to reopen this duty, or file them as new work", strings.Replace(deliveryName(s.Name), mainRepoKey, "the main repository", 1))
		}
	}
	return d.childAnswer(run, c.OperationID, c.Generation, c.State == "no_changes", repos), ""
}

func (d *Daemon) childAnswer(run *Run, op string, generation int64, noOp bool, repos []worktree.ContributionHead) map[string]any {
	run.setIntegrated(&worktree.Result{OK: true, Mode: "parent", NoOp: noOp, Message: "integrated into the parent's private work"})
	return map[string]any{
		"ok": true, "destination": "parent", "parent_id": run.Parent, "generation": generation,
		"contribution_id": op, "repos": repos, "no_op": noOp,
		"message": "Integrated into parent " + run.Parent + "'s private work; not pushed and not deployed. " + prompt.DeliveryGuidance + " Call duty_complete.",
	}
}

var prNumber = regexp.MustCompile(`/pull/(\d+)`)

// integrateGroup is a delivery parent's duty_integrate: it seals the combined work its children
// built, publishes it the board's way — once, however often it is retried — and records the result.
// Nil answer and "" refusal: the duty has no group, and integrates as any other.
func (d *Daemon) integrateGroup(ctx context.Context, run *Run, v board.BoardView) (answer map[string]any, isErr bool, refusal string) {
	fresh, err := d.api.Get(ctx, run.Board, run.DutyID)
	if err != nil {
		return nil, false, "could not read this duty before integrating, so nothing was integrated: " + err.Error()
	}
	if fresh.IsDeliveryChild() {
		return nil, false, "this duty became a delivery child, so it lands nothing of its own"
	}
	g := fresh.DeliveryGroup
	if g == nil {
		return nil, false, "" // the board has no group for it (a prepare it never took): an ordinary duty
	}
	run.grouped.Store(true)
	if err := d.boundHere(g.Protocol, g.MachineID); err != nil {
		return nil, false, err.Error()
	}
	group, err := d.deliveryGroup(ctx, run, run.Board, run.DutyID, v)
	if err != nil {
		return nil, false, err.Error()
	}
	seal := fresh.DeliverySeal
	switch g.Phase {
	case "cancelled":
		return nil, false, "this duty's delivery group was cancelled: nothing of it is delivered"
	case "delivered":
		return d.delivered(ctx, run, fresh), false, ""
	case "open":
		if g.Counts.Total == 0 {
			// Prepared, but no child ever joined: the group is given up, and the duty integrates as any other.
			return nil, false, d.abandonGroup(ctx, run, g.Generation)
		}
		if g.Counts.Terminal < g.Counts.Total || g.Pending {
			return nil, false, "this duty's delivery children have not all finished: call duty_wait_children and stop"
		}
		var refusal string
		if seal, refusal = d.sealGroup(ctx, run, group, fresh); refusal != "" {
			return nil, false, refusal
		}
	case "sealed":
		if seal == nil {
			return nil, false, "the board has this group sealed without its seal, so nothing was integrated"
		}
	default:
		return nil, false, "this duty's delivery group is " + g.Phase + ", so nothing was integrated"
	}
	return d.publishGroup(ctx, run, v, group, seal)
}

// abandonGroup gives up a group no child joined, so its parent integrates as an ordinary duty. A
// lost answer is no harm: the next integration reads the board again.
func (d *Daemon) abandonGroup(ctx context.Context, run *Run, generation int64) string {
	if _, err := d.api.Delivery(ctx, run.Board, "abandon", run.DutyID, run.Agent, generation, "x-"+randomHex(12), nil); err != nil {
		if board.IsStatus(err, http.StatusNotFound) {
			return "this duty's delivery group has no children, and this board cannot give an empty group up yet: file them with duty_enqueue and delivery_parent_id, then duty_wait_children"
		}
		return "this duty's delivery group has no children, and giving it up failed, so nothing was integrated: " + err.Error() + ". Call duty_integrate again."
	}
	d.log.Printf("%s: gave up its delivery group, which no child joined", run.DutyID)
	run.grouped.Store(false)
	_ = state.ChangeRunDelivery(run.DutyID, func(*state.DeliveryPublication) *state.DeliveryPublication { return nil })
	return ""
}

// sealGroup imports the finished children's work, then seals the accumulator's heads on the board.
// The seal's ID is on record before it is sent, so a lost answer is asked again under the same name.
func (d *Daemon) sealGroup(ctx context.Context, run *Run, group worktree.DeliveryGroup, duty *board.Duty) (*board.DeliverySeal, string) {
	run.repoMu.Lock()
	defer run.repoMu.Unlock()
	heads, err := d.wt.DeliveryHeads(ctx, group)
	if err != nil {
		return nil, "the parent's private work needs recovery on this machine before it is sealed: " + run.mask(err.Error())
	}
	if !sameHeads(heads, deliveryHeadsOf(sealable(duty.DeliveryHeads))) {
		return nil, "the parent's private work on this machine does not match the board's record, so nothing was sealed; it needs recovery on this machine"
	}
	if _, err := d.wt.ImportDelivery(ctx, group, heads); err != nil {
		return nil, "the children's combined work could not be merged into this worktree, so nothing was sealed: " + run.mask(err.Error()) + ". Resolve that here, commit, and integrate again."
	}
	for _, h := range heads {
		if h.Name != mainRepoKey {
			run.markOpen(h.Name)
		}
	}
	for _, name := range run.openRepos() {
		if !slices.ContainsFunc(heads, func(h worktree.DeliveryHead) bool { return h.Name == name }) {
			return nil, fmt.Sprintf("repository %s was opened after the children were filed, so it is not part of this delivery: leave it unchanged, or deliver it as its own duty", name)
		}
	}
	generation := duty.DeliveryGroup.Generation
	op := ""
	prev := runDelivery(run.DutyID)
	if prev != nil && prev.Generation == generation && prev.Seal != "" && !prev.Published() && !prev.Spent {
		// Asked before and not known to have been taken: the board, which reads open, never took it.
		// A spent one may have been taken and settled since, and is never asked again.
		op = prev.Seal
	}
	if op == "" {
		op = "s-" + randomHex(12)
		if err := state.ChangeRunDelivery(run.DutyID, func(*state.DeliveryPublication) *state.DeliveryPublication {
			// What an earlier seal of this duty pushed is carried forward: found on the remote again,
			// it is that push, never "no changes".
			return &state.DeliveryPublication{Seal: op, Generation: generation, Intents: prev.Pushes()}
		}); err != nil {
			return nil, "could not record the seal before asking for it: " + err.Error()
		}
	}
	if _, err := d.api.Delivery(ctx, run.Board, "seal", run.DutyID, run.Agent, generation, op, map[string]any{"repos": deliveryHeadsOf(heads)}); err != nil {
		if e := (*board.Error)(nil); errors.As(err, &e) && e.Status < 500 {
			spendSeal(run.DutyID, op) // refused: the next seal is asked for afresh
		}
		return nil, deliveryFailure("the board did not seal the combined work, so nothing was published", err)
	}
	return &board.DeliverySeal{OperationID: op, Generation: generation, Repos: deliveryHeadsOf(heads)}, ""
}

// holdsSeal reads the duty and refuses publication unless the board holds exactly seal: sealed, under
// its operation and generation, with its heads.
func (d *Daemon) holdsSeal(ctx context.Context, run *Run, seal *board.DeliverySeal) string {
	fresh, err := d.api.Get(ctx, run.Board, run.DutyID)
	if err != nil {
		return "could not confirm the board holds this delivery's seal, so nothing was published: " + run.mask(err.Error()) + ". Call duty_integrate again."
	}
	held := fresh.DeliverySeal
	if g := fresh.DeliveryGroup; g == nil || g.Phase != "sealed" || held == nil || held.OperationID != seal.OperationID || held.Generation != seal.Generation ||
		!slices.EqualFunc(sealable(held.Repos), sealable(seal.Repos), func(a, b worktree.DeliveryHead) bool { return a.Name == b.Name && *a.Head == *b.Head }) {
		phase := "gone"
		if g != nil {
			phase = g.Phase
		}
		spendSeal(run.DutyID, seal.OperationID)
		return "the board does not hold this delivery's seal (its group is " + phase + "), so nothing was published. Call duty_integrate again: it is sealed afresh."
	}
	return ""
}

// spendSeal records that op is never asked for again, unless something was published under it.
func spendSeal(duty, op string) {
	_ = state.ChangeRunDelivery(duty, func(r *state.DeliveryPublication) *state.DeliveryPublication {
		if r != nil && r.Seal == op && !r.Published() {
			r.Spent = true
		}
		return r
	})
}

func runDelivery(duty string) *state.DeliveryPublication {
	records, _ := state.RunRecords()
	return records[duty].Delivery
}

// publishGroup lands the sealed combined work in every sealed repository not yet settled, then
// records the result. Before anything is published a failure unseals the group; after, it stays
// sealed and a retry carries on with the repositories left.
func (d *Daemon) publishGroup(ctx context.Context, run *Run, v board.BoardView, group worktree.DeliveryGroup, seal *board.DeliverySeal) (map[string]any, bool, string) {
	// Nothing is published unless the board holds exactly this seal now: a reply can be a replay, and
	// an unseal whose answer was lost can have opened the group again.
	if refusal := d.holdsSeal(ctx, run, seal); refusal != "" {
		return nil, false, refusal
	}
	rec := runDelivery(run.DutyID)
	if rec == nil || rec.Seal != seal.OperationID {
		// Sealed by a session whose record is gone: what it published is learned again from the remote,
		// and what an earlier record says was pushed is carried forward.
		rec = &state.DeliveryPublication{Seal: seal.OperationID, Generation: seal.Generation, Intents: rec.Pushes()}
		if err := state.ChangeRunDelivery(run.DutyID, func(*state.DeliveryPublication) *state.DeliveryPublication { return rec }); err != nil {
			return nil, false, "could not record the seal: " + err.Error()
		}
	}
	run.repoMu.Lock()
	sealed := sealable(seal.Repos)
	for _, h := range sealed {
		s := specOf(group, h.Name)
		contains := d.wt.Exists(s) && worktree.Contains(ctx, d.wt.PathOf(s), *h.Head)
		if !contains {
			if _, err := d.wt.ImportDelivery(ctx, group, sealed); err != nil {
				run.repoMu.Unlock()
				return nil, false, "the sealed combined work could not be merged into this worktree: " + run.mask(err.Error()) + ". Resolve that here, commit, and integrate again."
			}
			break
		}
	}
	for _, h := range sealed {
		if h.Name != mainRepoKey {
			run.markOpen(h.Name)
		}
	}
	run.repoMu.Unlock()
	if failed := d.prepared(ctx, run); failed != "" {
		return nil, false, "this worktree was not prepared yet, and preparing it failed, so nothing was landed:\n\n" + failed
	}

	publish := &groupPublish{seal: seal, rec: rec}
	main, all, err := d.integrateAll(ctx, run, v, publish)
	if rec = runDelivery(run.DutyID); rec == nil {
		rec = &state.DeliveryPublication{}
	}
	settled := len(rec.Outcomes) == len(sealed)
	if !settled {
		words := "integration failed"
		if err != nil {
			words += ": " + err.Error()
		}
		if !rec.Published() && ctx.Err() == nil {
			// Nothing reached a remote: the group opens again for the fix. The unseal is on record before
			// it is sent, so a lost answer never lets this seal be asked for again (sealGroup).
			spendSeal(run.DutyID, seal.OperationID)
			if _, uerr := d.api.Delivery(ctx, run.Board, "unseal", run.DutyID, run.Agent, seal.Generation, seal.OperationID, map[string]any{"unpublished": true}); uerr == nil {
				_ = state.ChangeRunDelivery(run.DutyID, func(*state.DeliveryPublication) *state.DeliveryPublication { return nil })
			} else {
				d.log.Printf("unsealing %s: %v", run.DutyID, uerr)
			}
		}
		if err != nil {
			return nil, false, words
		}
		answer := integrationAnswer(main, all, v)
		answer["ok"], answer["destination"] = false, "base"
		return answer, true, ""
	}
	var outcomes []board.DeliveryOutcome
	for _, h := range sealed {
		o := rec.Outcomes[h.Name]
		outcomes = append(outcomes, board.DeliveryOutcome{Name: h.Name, Head: o.Head, Mode: o.Mode, Number: o.Number})
	}
	if _, err := d.api.Delivery(ctx, run.Board, "result", run.DutyID, run.Agent, seal.Generation, seal.OperationID, map[string]any{"repos": outcomes}); err != nil {
		return nil, false, deliveryFailure("the combined work is published, but the board did not record it; call duty_integrate again to record it (nothing is published twice)", err)
	}
	run.setIntegrated(main)
	answer := integrationAnswer(main, all, v)
	answer["ok"], answer["destination"], answer["generation"] = true, "base", seal.Generation
	answer["children"] = d.includedChildren(ctx, run)
	if deploy := d.deploysOwed(ctx, run, v); len(deploy) > 0 {
		answer["deploy"] = deploy
	}
	return answer, false, ""
}

// delivered answers a parent whose result the board already holds: nothing more is published, and
// its pushed landings are what its deploy wait follows.
func (d *Daemon) delivered(ctx context.Context, run *Run, duty *board.Duty) map[string]any {
	res := &worktree.Result{OK: true, NoOp: true, Mode: worktree.ModePush, Message: "the combined work was already delivered"}
	if r := duty.DeliveryResult; r != nil {
		run.repoMu.Lock()
		for _, o := range r.Repos {
			if (o.Mode == "push" || o.Mode == "squash") && run.landed[specName(o.Name)] == "" {
				if run.landed == nil {
					run.landed = map[string]string{}
				}
				run.landed[specName(o.Name)] = o.Head
				_ = state.SaveRunLanding(run.DutyID, specName(o.Name), o.Head)
			}
			if o.Name == mainRepoKey {
				// Nothing more lands: the commit is what was delivered, not a new landing to deploy.
				res = &worktree.Result{OK: true, Mode: worktree.Mode(o.Mode), Commit: o.Head, NoOp: true, Message: "the combined work was already delivered"}
			}
		}
		run.repoMu.Unlock()
	}
	run.setIntegrated(res)
	answer := map[string]any{}
	if b, err := json.Marshal(res); err == nil {
		_ = json.Unmarshal(b, &answer)
	}
	answer["destination"], answer["children"] = "base", d.includedChildren(ctx, run)
	if r := duty.DeliveryResult; r != nil {
		answer["generation"], answer["repos"] = r.Generation, r.Repos
	}
	return answer
}

func (d *Daemon) includedChildren(ctx context.Context, run *Run) []string {
	children, err := d.api.DeliveryChildren(ctx, run.Board, run.DutyID)
	if err != nil {
		return nil
	}
	var ids []string
	for _, c := range children {
		if cc := c.DeliveryContribution; cc != nil && (cc.State == "integrated" || cc.State == "no_changes") {
			ids = append(ids, c.ID)
		}
	}
	return ids
}

func specOf(group worktree.DeliveryGroup, name string) worktree.Spec {
	for _, s := range group.Repos {
		if deliveryName(s.Name) == name {
			return s
		}
	}
	return worktree.Spec{}
}

// groupPublish is integrateAll's publication of a sealed group: which repositories, how each is
// integrated, and where each outcome is recorded.
type groupPublish struct {
	seal *board.DeliverySeal
	rec  *state.DeliveryPublication
}

func (p *groupPublish) sealedHead(name string) (string, bool) {
	for _, h := range p.seal.Repos {
		if h.Name == deliveryName(name) && h.Head != nil {
			return *h.Head, true
		}
	}
	return "", false
}

// options are a sealed repository's grouped integration: the commit its last attempt meant to push,
// and the record of what this one is about to push.
func (p *groupPublish) options(duty, name string) *worktree.Grouped {
	key := deliveryName(name)
	return &worktree.Grouped{
		Pushed: p.rec.Intents[key],
		Intent: func(commit string) error {
			return state.ChangeRunDelivery(duty, func(rec *state.DeliveryPublication) *state.DeliveryPublication {
				if rec == nil || rec.Seal != p.seal.OperationID {
					return rec
				}
				if rec.Intents == nil {
					rec.Intents = map[string]string{}
				}
				rec.Intents[key] = commit
				return rec
			})
		},
	}
}

// settle records how a sealed repository was delivered.
func (p *groupPublish) settle(duty, name string, res *worktree.Result) error {
	key := deliveryName(name)
	sealed, _ := p.sealedHead(name)
	o := state.DeliveryOutcome{Head: res.Commit, Mode: string(res.Mode)}
	switch {
	case res.NoOp:
		o = state.DeliveryOutcome{Head: sealed, Mode: "no_changes"}
	case res.Mode == worktree.ModePR:
		if m := prNumber.FindStringSubmatch(res.PR); m != nil {
			o.Number, _ = strconv.Atoi(m[1])
		}
		if o.Number == 0 {
			o.Mode = string(worktree.ModeBranch) // pushed for review, with no pull request yet
		}
	}
	return state.ChangeRunDelivery(duty, func(rec *state.DeliveryPublication) *state.DeliveryPublication {
		if rec == nil || rec.Seal != p.seal.OperationID {
			return rec
		}
		if rec.Outcomes == nil {
			rec.Outcomes = map[string]state.DeliveryOutcome{}
		}
		rec.Outcomes[key] = o
		return rec
	})
}

// doneOf is a sealed repository already settled; never for an ordinary integration (nil).
func (p *groupPublish) doneOf(name string) (state.DeliveryOutcome, bool) {
	if p == nil {
		return state.DeliveryOutcome{}, false
	}
	o, ok := p.rec.Outcomes[deliveryName(name)]
	return o, ok
}

// sealedHeadOf is sealedHead, false for an ordinary integration (nil).
func (p *groupPublish) sealedHeadOf(name string) (string, bool) {
	if p == nil {
		return "", false
	}
	return p.sealedHead(name)
}

// integrationAnswer is duty_integrate's answer: the main repository's result, as on a board with one
// repository, with every repository's beside it on a board with several.
func integrationAnswer(main *worktree.Result, all []RepoResult, v board.BoardView) map[string]any {
	answer := map[string]any{}
	if b, err := json.Marshal(main); err == nil && main != nil {
		_ = json.Unmarshal(b, &answer)
	}
	ok := len(all) > 0
	for _, r := range all {
		ok = ok && r.OK
	}
	answer["ok"] = ok
	if len(boardRepos(v)) > 0 {
		answer["repos"] = all
	}
	return answer
}

// deployRefusal is the board's word, read now, on whether this session may deploy directly: never
// a delivery child, and a delivery parent only once its combined work is delivered by a push.
// Anything that cannot be read refuses.
func (d *Daemon) deployRefusal(ctx context.Context, run *Run) error {
	if run.Child {
		return errors.New(childNoDeploy)
	}
	duty, err := d.api.Get(ctx, run.Board, run.DutyID)
	if err != nil {
		return fmt.Errorf("could not confirm this duty may deploy, so nothing was deployed: %w", err)
	}
	if duty.IsDeliveryChild() {
		return errors.New(childNoDeploy)
	}
	if g := duty.DeliveryGroup; g != nil {
		if g.Phase != "delivered" || duty.DeliveryResult == nil || !slices.ContainsFunc(duty.DeliveryResult.Repos, func(o board.DeliveryOutcome) bool {
			return o.Mode == "push" || o.Mode == "squash"
		}) {
			return errors.New("this duty delivers its children's combined work, and nothing is deployed until duty_integrate has delivered it by a push")
		}
	}
	return nil
}

// cleanupChild removes a finished delivery child's worktrees. Its branch goes only when every commit
// on it is in the parent's private work; failed work keeps its branch.
func (d *Daemon) cleanupChild(ctx context.Context, run *Run, v board.BoardView, keepBranch bool) {
	group, err := d.deliveryGroup(ctx, run, run.Board, run.Parent, v)
	if err != nil {
		d.log.Printf("removing %s's worktrees: %v", run.DutyID, err)
		return
	}
	run.repoMu.Lock()
	defer run.repoMu.Unlock()
	for _, s := range group.Repos {
		name := deliveryName(s.Name)
		s.DutyID = run.DutyID
		if !d.wt.Exists(s) && !keepBranch {
			continue
		}
		if err := d.wt.CleanupDeliveryWorktree(ctx, group, run.DutyID, name, keepBranch); err != nil && !keepBranch {
			if err := d.wt.CleanupDeliveryWorktree(ctx, group, run.DutyID, name, true); err != nil {
				d.log.Printf("removing %s's worktree of %s: %v", run.DutyID, name, err)
			}
		}
	}
}
