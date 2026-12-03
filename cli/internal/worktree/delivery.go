package worktree

import (
	"context"
	"errors"
	"fmt"
	"os"
	"regexp"
	"slices"

	"github.com/altlimit/dutyboard/cli/internal/state"
)

const (
	maxDeliveryRepos      = 9
	maxDeliveryOperations = 256
	maxDeliveryGeneration = 1<<53 - 1
)

var (
	deliveryBoardID = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,39}$`)
	deliveryDutyID  = regexp.MustCompile(`^duty_[0-9A-HJKMNP-TV-Z]{1,26}$`)
	deliveryName    = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,31}$`)
	deliveryOpID    = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)
)

// DeliveryGroup identifies the root and its full set of configured repositories. Specs, including
// paths and preparation commands, come from the machine's trusted profile. Their duty IDs are the root's.
type DeliveryGroup struct {
	Board  string
	Parent string
	Repos  []Spec
}

// DeliveryHead is a protocol 1 prepare or seal input. Prepare includes nulls for unopened repos.
type DeliveryHead struct {
	Name string  `json:"name"`
	Head *string `json:"head"`
}

func deliveryRepoName(name string) string {
	if name == "" {
		return "_main"
	}
	return name
}

type localDelivery struct {
	group   DeliveryGroup
	names   []string
	specs   map[string]Spec
	journal *state.DeliveryJournal
	save    func() error
}

func (d *localDelivery) ref(name string) string {
	return "refs/dutyboard/groups/" + d.group.Parent + "/" + name
}

func (d *localDelivery) childSpec(name, child string) Spec {
	s := d.specs[name]
	s.DutyID = child
	return s
}

func (d *localDelivery) requireSettled() error {
	if d.journal.Pending != "" {
		return fmt.Errorf("delivery operation %s needs reconciliation before proceeding", d.journal.Pending)
	}
	return nil
}

func (m *Manager) withDelivery(ctx context.Context, group DeliveryGroup, prepare bool, use func(*localDelivery) error) error {
	if !deliveryBoardID.MatchString(group.Board) || !deliveryDutyID.MatchString(group.Parent) {
		return errors.New("invalid delivery board or parent ID")
	}
	if len(group.Repos) == 0 || len(group.Repos) > maxDeliveryRepos {
		return errors.New("delivery requires one to nine configured repositories")
	}
	d := localDelivery{group: group, specs: make(map[string]Spec, len(group.Repos))}
	for _, s := range group.Repos {
		name := deliveryRepoName(s.Name)
		if s.Board != group.Board || s.DutyID != group.Parent || (s.Name != "" && !deliveryName.MatchString(s.Name)) {
			return errors.New("invalid delivery repository spec")
		}
		if _, duplicate := d.specs[name]; duplicate {
			return fmt.Errorf("duplicate delivery repository %s", name)
		}
		d.names = append(d.names, name)
		d.specs[name] = s
	}
	slices.Sort(d.names)
	return state.WithDeliveryJournal(ctx, group.Board, group.Parent, func(j *state.DeliveryJournal, save func() error) error {
		d.journal, d.save = j, save
		if err := d.pinRepos(ctx, prepare); err != nil {
			return err
		}
		for _, name := range d.names {
			if err := d.finishSeed(ctx, name); err != nil {
				return err
			}
		}
		return use(&d)
	})
}

func (d *localDelivery) pinRepos(ctx context.Context, prepare bool) error {
	j := d.journal
	fresh := len(j.Repos) == 0
	if fresh && !prepare {
		return errors.New("delivery group is missing its local journal; recover it on the bound machine")
	}
	if !fresh && len(j.Repos) != len(d.names) {
		return errors.New("configured delivery repositories changed; restore the pinned configuration")
	}
	if len(j.Operations) > maxDeliveryOperations || (j.Pending != "" && j.Operations[j.Pending] == nil) {
		return errors.New("invalid delivery operation journal")
	}
	var pinned []*state.DeliveryRepo
	for _, name := range d.names {
		id, err := deliveryRepoIdentity(ctx, d.specs[name])
		if err != nil {
			return fmt.Errorf("delivery repository %s: %w", name, err)
		}
		for _, repo := range pinned {
			if deliverySameFile(repo.GitDir, id.GitDir) {
				return errors.New("each delivery repository must use a separate linked clone")
			}
		}
		pinned = append(pinned, id)
		if fresh {
			j.Repos[name] = id
			continue
		}
		repo := j.Repos[name]
		if repo == nil || !deliverySameFile(repo.GitDir, id.GitDir) || repo.BaseRef != id.BaseRef || repo.RemoteHash != id.RemoteHash {
			return fmt.Errorf("delivery repository %s changed clone, remote, or base; restore the pinned configuration", name)
		}
	}
	return nil
}

func (d *localDelivery) actualHead(ctx context.Context, name string) (string, error) {
	return deliveryRefHead(ctx, d.specs[name].Repo, d.ref(name))
}

func (d *localDelivery) stableHead(ctx context.Context, name string) (string, error) {
	head, err := d.actualHead(ctx, name)
	if err == nil && head != d.journal.Repos[name].Head {
		return "", fmt.Errorf("delivery ref %s has head %q, expected %q; reconcile the local journal before retrying", d.ref(name), head, d.journal.Repos[name].Head)
	}
	return head, err
}

func (d *localDelivery) finishSeed(ctx context.Context, name string) error {
	repo := d.journal.Repos[name]
	if repo.SeedIntent == "" {
		return nil
	}
	path := d.specs[name].Repo
	if err := deliveryObject(ctx, path, repo.SeedIntent); err != nil {
		return err
	}
	if repo.Head != "" {
		if err := deliveryObject(ctx, path, repo.Head); err != nil {
			return err
		}
	}
	actual, err := d.actualHead(ctx, name)
	if err != nil {
		return err
	}
	switch actual {
	case repo.SeedIntent: // update-ref completed before the previous process could record it
	case repo.Head:
		if err := deliveryCAS(ctx, path, d.ref(name), repo.SeedIntent, actual); err != nil {
			return err
		}
	default:
		return fmt.Errorf("delivery seed %s has head %q, expected %q or %q; reconcile before retrying", d.ref(name), actual, repo.Head, repo.SeedIntent)
	}
	repo.Head, repo.SeedIntent = repo.SeedIntent, ""
	if repo.Seed == "" {
		repo.Seed = repo.Head
	}
	return d.save()
}

func (d *localDelivery) heads(includeNull bool) []DeliveryHead {
	heads := make([]DeliveryHead, 0, len(d.names))
	for _, name := range d.names {
		repo := d.journal.Repos[name]
		if repo.Announced {
			head := repo.Head
			heads = append(heads, DeliveryHead{Name: name, Head: &head})
		} else if includeNull {
			heads = append(heads, DeliveryHead{Name: name})
		}
	}
	return heads
}

// PrepareDelivery records clean root HEADs before filing a batch. When adding a batch, the caller
// must first import the old accumulator and verify on the board that there are no active children.
// A locally prepared seed is replayable until the caller has sent the authoritative prepare request.
func (m *Manager) PrepareDelivery(ctx context.Context, group DeliveryGroup) ([]DeliveryHead, error) {
	var heads []DeliveryHead
	err := m.withDelivery(ctx, group, true, func(d *localDelivery) error {
		if err := d.requireSettled(); err != nil {
			return err
		}
		seedCount := 0
		for _, name := range d.names {
			old, err := d.stableHead(ctx, name)
			if err != nil {
				return err
			}
			repo, s := d.journal.Repos[name], d.specs[name]
			if m.Exists(s) {
				path, err := m.deliveryWorktree(ctx, s, repo)
				if err != nil {
					return err
				}
				head, err := deliveryHeadClean(ctx, path)
				if err != nil {
					return fmt.Errorf("parent repository %s: %w", name, err)
				}
				if old != "" {
					contains, err := deliveryAncestor(ctx, path, old, head)
					if err != nil || !contains {
						return errors.Join(fmt.Errorf("import the accumulator in %s before preparing another batch", name), err)
					}
				}
				if head != old {
					if old == "" {
						repo.HistoryBase, err = deliveryHistoryBase(ctx, s.Repo, repo.BaseRef, head)
						if err != nil {
							return fmt.Errorf("pinning the delivery history baseline for %s: %w", name, err)
						}
					}
					repo.SeedIntent = head
				}
				repo.Announced = true
			} else if err := m.requireUnopenedDeliveryRepo(ctx, s); err != nil {
				return err
			}
			if repo.Announced {
				seedCount++
			}
		}
		if seedCount == 0 {
			return errors.New("prepare delivery with at least one clean parent worktree")
		}
		if err := d.save(); err != nil {
			return err
		}
		for _, name := range d.names {
			if err := d.finishSeed(ctx, name); err != nil {
				return err
			}
		}
		heads = d.heads(true)
		return nil
	})
	return heads, err
}

// EnsureDeliveryChild opens an isolated worktree from the current private head. An extra
// repository is seeded from its pinned base in the local clone when it is first opened.
// The daemon may refresh its remote-tracking base before calling this primitive.
func (m *Manager) EnsureDeliveryChild(ctx context.Context, group DeliveryGroup, child, name string) (string, error) {
	if !deliveryDutyID.MatchString(child) || child == group.Parent {
		return "", errors.New("invalid delivery child ID")
	}
	var path string
	err := m.withDelivery(ctx, group, false, func(d *localDelivery) error {
		if _, ok := d.specs[name]; !ok {
			return fmt.Errorf("unknown delivery repository %q", name)
		}
		s, repo := d.childSpec(name, child), d.journal.Repos[name]
		if id := d.journal.Pending; id != "" && d.journal.Operations[id].Child == child {
			// Resume the worktree even if the reservation is partial or it holds a merge conflict.
			// Contribute reconciles and prepares the next candidate before retesting it.
			if m.Exists(s) {
				var err error
				path, err = m.deliveryWorktree(ctx, s, repo)
				return err
			}
			if d.journal.Operations[id].Repos[name] != nil {
				var err error
				path, err = m.ensureDeliveryWorktree(ctx, s, repo, "")
				return err
			}
		}
		if err := d.requireSettled(); err != nil {
			return err
		}
		head, err := d.stableHead(ctx, name)
		if err != nil {
			return err
		}
		if head == "" {
			repo.SeedIntent, err = deliveryCommit(ctx, d.specs[name].Repo, repo.BaseRef)
			if err != nil {
				return fmt.Errorf("cannot read the pinned base of %s: %w", name, err)
			}
			repo.HistoryBase = repo.SeedIntent
			if err := d.save(); err != nil {
				return err
			}
			if err := d.finishSeed(ctx, name); err != nil {
				return err
			}
		}
		path, err = m.ensureDeliveryWorktree(ctx, s, repo, repo.Head)
		return err
	})
	return path, err
}

// DeliveryHeads returns stable, announced seal inputs. Unacknowledged lazy seeds are excluded.
func (m *Manager) DeliveryHeads(ctx context.Context, group DeliveryGroup) ([]DeliveryHead, error) {
	var heads []DeliveryHead
	err := m.withDelivery(ctx, group, false, func(d *localDelivery) error {
		var err error
		heads, err = d.sealableHeads(ctx)
		return err
	})
	return heads, err
}

func (d *localDelivery) sealableHeads(ctx context.Context) ([]DeliveryHead, error) {
	if err := d.requireSettled(); err != nil {
		return nil, err
	}
	for _, name := range d.names {
		head, err := d.stableHead(ctx, name)
		if err != nil {
			return nil, err
		}
		if head != "" {
			if err := deliverySnapshotConnected(ctx, d.specs[name].Repo, d.journal.Repos[name].HistoryBase, head); err != nil {
				return nil, fmt.Errorf("delivery repository %s at %s: %w", name, d.ref(name), err)
			}
		}
	}
	return d.heads(false), nil
}

// ImportDelivery merges exactly the acknowledged accumulator snapshot into the root. The caller
// passes authoritative seal inputs, or the snapshot it just read when resuming the root for review.
// The returned names include repositories the root never opened before, for normal parent integration.
func (m *Manager) ImportDelivery(ctx context.Context, group DeliveryGroup, expected []DeliveryHead) ([]string, error) {
	var imported []string
	err := m.withDelivery(ctx, group, false, func(d *localDelivery) error {
		heads, err := d.sealableHeads(ctx)
		if err != nil {
			return err
		}
		if !slices.EqualFunc(heads, expected, func(a, b DeliveryHead) bool {
			return a.Name == b.Name && b.Head != nil && *a.Head == *b.Head
		}) {
			return errors.New("delivery heads changed or do not match the authoritative snapshot; reconcile before importing")
		}
		// Preserve existing dirty worktrees before creating or merging any repository.
		for _, entry := range heads {
			s := d.specs[entry.Name]
			if m.Exists(s) {
				path, err := m.deliveryWorktree(ctx, s, d.journal.Repos[entry.Name])
				if err != nil {
					return err
				}
				if _, err := deliveryHeadClean(ctx, path); err != nil {
					return fmt.Errorf("parent repository %s: %w", entry.Name, err)
				}
			}
		}
		for _, entry := range heads {
			s := d.specs[entry.Name]
			path, err := m.ensureDeliveryWorktree(ctx, s, d.journal.Repos[entry.Name], *entry.Head)
			if err != nil {
				return err
			}
			if _, err := deliveryHeadClean(ctx, path); err != nil {
				return err
			}
			if err := deliveryMerge(ctx, path, s, *entry.Head); err != nil {
				return err
			}
			imported = append(imported, entry.Name)
		}
		return nil
	})
	return imported, err
}

// CleanupDeliveryWorktree removes a settled worktree locally. Failed or cancelled unpublished work
// uses keepBranch. Accumulator refs and journals outlive all worktrees, including the root's.
func (m *Manager) CleanupDeliveryWorktree(ctx context.Context, group DeliveryGroup, duty, name string, keepBranch bool) error {
	if !deliveryDutyID.MatchString(duty) {
		return errors.New("invalid delivery cleanup duty ID")
	}
	return m.withDelivery(ctx, group, false, func(d *localDelivery) error {
		if _, ok := d.specs[name]; !ok {
			return fmt.Errorf("unknown delivery repository %q", name)
		}
		if err := d.requireSettled(); err != nil {
			return err
		}
		s, repo := d.childSpec(name, duty), d.journal.Repos[name]
		head, err := d.stableHead(ctx, name)
		if err != nil {
			return err
		}
		branch := "refs/heads/" + s.Branch()
		tip, err := deliveryRefHead(ctx, s.Repo, branch)
		if err != nil {
			return err
		}
		if !keepBranch && tip != "" {
			if head == "" {
				return errors.New("keep the duty branch; its repository has no accumulator")
			}
			included, err := deliveryAncestor(ctx, s.Repo, tip, head)
			if err != nil || !included {
				return errors.Join(errors.New("keep the duty branch; its work is outside the accumulator"), err)
			}
		}
		if m.Exists(s) {
			path, err := m.deliveryWorktree(ctx, s, repo)
			if err != nil {
				return err
			}
			if _, err := deliveryHeadClean(ctx, path); err != nil {
				return err
			}
			meta := m.metaPath(s)
			m.returnCaches(s, path)
			if _, err := deliveryGit(ctx, s.Repo, "worktree", "remove", "--force", "--", path); err != nil {
				return err
			}
			if err := os.Remove(meta); err != nil && !errors.Is(err, os.ErrNotExist) {
				return err
			}
		}
		if !keepBranch && tip != "" {
			checkedOut, err := deliveryBranchWorktree(ctx, s)
			if err != nil {
				return err
			}
			if checkedOut != "" {
				return fmt.Errorf("keep the duty branch %s; it is still checked out at %q. Record that worktree's current location before cleanup", s.Branch(), checkedOut)
			}
			_, err = deliveryGit(ctx, s.Repo, "update-ref", "--no-deref", "-d", branch, tip)
			return err
		}
		return nil
	})
}
