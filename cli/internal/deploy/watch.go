package deploy

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"os/exec"
	"path"
	"strings"
	"time"

	"github.com/altlimit/dutyboard/cli/internal/redact"
	"github.com/altlimit/dutyboard/cli/internal/streamio"
)

// Run is one GitHub Actions run.
type Run struct {
	ID         int64     `json:"id"`
	Path       string    `json:"path"`
	Status     string    `json:"status"`
	Conclusion string    `json:"conclusion"`
	URL        string    `json:"html_url"`
	Event      string    `json:"event"`
	CreatedAt  time.Time `json:"created_at"`
}

type Job struct {
	Name       string `json:"name"`
	Conclusion string `json:"conclusion"`
}

// GitHub supplies the runs for a commit and the jobs for a completed run.
type GitHub interface {
	Runs(ctx context.Context, repo, commit string) ([]Run, error)
	Jobs(ctx context.Context, repo string, run int64) ([]Job, error)
}

// CLI uses the repository of the clone, with the machine's GitHub CLI credentials.
type CLI struct {
	Mask func() *redact.Masker
}

func (g CLI) Runs(ctx context.Context, repo, commit string) ([]Run, error) {
	endpoint := "repos/{owner}/{repo}/actions/runs?head_sha=" + url.QueryEscape(commit) + "&per_page=100"
	var page struct {
		Total int   `json:"total_count"`
		Runs  []Run `json:"workflow_runs"`
	}
	if err := g.read(ctx, repo, endpoint, &page); err != nil {
		return nil, err
	}
	if page.Runs == nil || page.Total > len(page.Runs) {
		return nil, errors.New("GitHub returned an incomplete workflow run listing")
	}
	return page.Runs, nil
}

func (g CLI) Jobs(ctx context.Context, repo string, run int64) ([]Job, error) {
	endpoint := fmt.Sprintf("repos/{owner}/{repo}/actions/runs/%d/jobs?filter=latest&per_page=100", run)
	var page struct {
		Total int   `json:"total_count"`
		Jobs  []Job `json:"jobs"`
	}
	if err := g.read(ctx, repo, endpoint, &page); err != nil {
		return nil, err
	}
	if page.Jobs == nil || page.Total > len(page.Jobs) {
		return nil, errors.New("GitHub returned an incomplete job listing")
	}
	return page.Jobs, nil
}

func (g CLI) read(ctx context.Context, repo, endpoint string, dst any) error {
	ctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	out, err := ghWithMask(ctx, repo, g.Mask, "api", endpoint)
	if err != nil {
		return err
	}
	return json.Unmarshal(out, dst)
}

// ErrNoGH is a machine without the GitHub CLI signed in: CI is not watched, and the duty says so.
var ErrNoGH = errors.New("the GitHub CLI (gh) is not installed or not signed in on this machine")

func gh(ctx context.Context, repo string, args ...string) ([]byte, error) {
	return ghWithMask(ctx, repo, nil, args...)
}

func ghWithMask(ctx context.Context, repo string, mask func() *redact.Masker, args ...string) ([]byte, error) {
	cmd := exec.CommandContext(ctx, "gh", args...)
	cmd.Dir = repo
	cmd.Env = append(os.Environ(), "GH_PROMPT_DISABLED=1", "NO_COLOR=1")
	var stderr strings.Builder
	var safeStderr *redact.Writer
	if mask != nil {
		// Override Cmd.Output's stderr truncation, which would run before masking.
		safeStderr = redact.NewWriter(streamio.Prefix(&stderr, 64<<10), mask)
		cmd.Stderr = safeStderr
	}
	out, err := cmd.Output()
	if safeStderr != nil {
		if flushErr := safeStderr.Close(); flushErr != nil {
			err = errors.Join(err, flushErr)
		}
	}
	if err != nil {
		var ee *exec.ExitError
		if errors.As(err, &ee) {
			detail := string(ee.Stderr)
			if safeStderr != nil {
				detail = stderr.String()
			}
			return out, fmt.Errorf("gh %s: %s", strings.Join(args, " "), strings.TrimSpace(detail))
		}
		return out, err
	}
	return out, nil
}

// Available reports whether gh can talk to GitHub from repo.
func Available(ctx context.Context, repo string) bool {
	if _, err := exec.LookPath("gh"); err != nil {
		return false
	}
	_, err := gh(ctx, repo, "auth", "status")
	return err == nil
}

// Dispatch starts a workflow that only runs when dispatched, on ref.
func Dispatch(ctx context.Context, repo, workflow, ref string, mask func() *redact.Masker) error {
	if strings.HasPrefix(workflow, "-") {
		return errors.New("a workflow name cannot start with a dash")
	}
	_, err := ghWithMask(ctx, repo, mask, "workflow", "run", workflow, "--ref", ref)
	return err
}

type OutcomeKind string

const (
	Deployed OutcomeKind = "deployed"
	Skipped  OutcomeKind = "skipped"
	None     OutcomeKind = "none"
	Failed   OutcomeKind = "failed"
	Running  OutcomeKind = "running"
	Missing  OutcomeKind = "missing"
	// Settled says that nothing more is expected soon, and is never an outcome of a workflow: every
	// run that started has been reported and the grace period for one to start has passed.
	Settled OutcomeKind = "settled"
	// Started says that a run was first seen after the watch had settled: its outcome comes later, and
	// Settled again after it.
	Started OutcomeKind = "started"
)

type Outcome struct {
	Kind        OutcomeKind
	Workflow    string
	Workflows   []string // for None
	Run         Run
	SkippedJobs []string
	// Within is how long the commit's runs were followed, for Running: the Options' Within.
	Within time.Duration
}

// Classify decides what a completed run shipped. An unavailable or empty job listing preserves
// the run-level result. If there are deploying jobs, unrelated jobs do not determine deployment.
func Classify(run Run, jobs []Job) (OutcomeKind, []string) {
	switch run.Conclusion {
	case "skipped", "neutral":
		return Skipped, nil
	case "success":
	default:
		return Failed, nil
	}
	var deploying []Job
	for _, job := range jobs {
		if deployWords.MatchString(job.Name) {
			deploying = append(deploying, job)
		}
	}
	if len(deploying) > 0 {
		jobs = deploying
	}
	var skipped []string
	for _, job := range jobs {
		if job.Conclusion != "skipped" {
			return Deployed, nil
		}
		skipped = append(skipped, job.Name)
	}
	if len(skipped) > 0 {
		return Skipped, skipped
	}
	return Deployed, nil
}

type Options struct {
	Dispatched                bool
	Poll, Grace, Late, Within time.Duration // defaults: 20s, 3m, 20m, 60m
	// Since is when the commit landed, for a watch taken up again after it was interrupted: the
	// deadlines count from then. Zero, or a time yet to come, counts from now.
	Since time.Time
}

// watchStart is when a watch's deadlines count from: now, or Since for a watch taken up again. A
// watch taken up after its deadline still lists the runs once: they finished meanwhile. Since has no
// monotonic reading, so it is carried as an offset from now; the deadlines then run on the same clock
// as the watch's context, and a wall clock stepping back cannot end the context before them.
func watchStart(o Options, now time.Time) time.Time {
	if o.Since.IsZero() || !o.Since.Before(now) {
		return now
	}
	return now.Add(maxTime(o.Since, now.Add(o.Poll-o.Within)).Sub(now))
}

// Follow reports the outcomes for the named workflows as they become known. A watch uses one run
// listing per poll, and stops once all workflows settle or their deadlines pass.
//
// It reports Settled before it returns nil, as soon as nothing more is expected soon: after Grace
// when every run that started has been reported, with None, or when every workflow has been
// reported. Runs that start later are still reported, until Late. Each one first seen after Settled
// — going or already finished — is reported as Started the moment its listing is read, before its
// jobs are asked for, and Settled is said again once the outcome of each has been reported.
func Follow(ctx context.Context, gh GitHub, repo, commit string, workflows []string, o Options, report func(Outcome)) error {
	if o.Poll <= 0 {
		o.Poll = 20 * time.Second
	}
	if o.Grace <= 0 {
		o.Grace = 3 * time.Minute
	}
	if o.Late <= 0 {
		o.Late = 20 * time.Minute
	}
	if o.Within <= 0 {
		o.Within = 60 * time.Minute
	}
	start := watchStart(o, time.Now())
	grace, late, end := start.Add(o.Grace), start.Add(o.Late), start.Add(o.Within)
	watchCtx, cancel := context.WithDeadline(ctx, end)
	defer cancel()

	type pendingRun struct {
		workflow string
		run      Run
	}
	pending := make([]pendingRun, 0, len(workflows))
	for _, name := range workflows {
		pending = append(pending, pendingRun{workflow: name})
	}
	started, saidNone, saidSettled, unsettled := false, false, false, false
	settle := func() {
		if !saidSettled {
			saidSettled = true
			report(Outcome{Kind: Settled})
		}
	}
	following := false
	listed, failures := false, 0
	for len(pending) > 0 {
		if err := ctx.Err(); err != nil {
			return err
		}
		if !time.Now().Before(end) {
			for _, p := range pending {
				if p.run.ID != 0 {
					report(Outcome{Kind: Running, Workflow: p.workflow, Run: p.run, Within: o.Within})
				}
			}
			settle()
			return nil
		}

		runs, err := gh.Runs(watchCtx, repo, commit)
		if ctx.Err() != nil {
			return ctx.Err()
		}
		now := time.Now()
		if err != nil && listed && watchCtx.Err() != nil {
			// A listing cut off by Within itself: the top of the loop says what is still running.
			continue
		}
		if err != nil {
			failures++
			if !listed || failures >= 3 {
				return err
			}
		} else {
			listed, failures = true, 0
			following = false
			latest := newestRuns(runs, o.Dispatched)
			// Every run this listing shows for the first time is taken in before anything else is
			// asked of GitHub or said of any of them: after Settled, each is first said to have
			// Started, finished or not, so that whoever acts on Settled knows of it at once.
			for i := range pending {
				p := &pending[i]
				r, ok := latest[path.Base(p.workflow)]
				if !ok || (r.ID != p.run.ID && !newerRun(r, p.run)) {
					continue
				}
				p.run, started = r, true
				// Once settled, no pending workflow has a run: any it has now is new.
				if saidSettled {
					unsettled = true
					report(Outcome{Kind: Started, Workflow: p.workflow, Run: r})
				}
			}
			if unsettled {
				saidSettled, unsettled = false, false // said again once these have been reported
			}
			next := pending[:0]
			for _, p := range pending {
				switch {
				case p.run.Status == "completed":
					outcome := Outcome{Workflow: p.workflow, Run: p.run}
					var jobs []Job
					if p.run.Conclusion == "success" {
						found, err := gh.Jobs(watchCtx, repo, p.run.ID)
						if err == nil {
							jobs = found
						}
					}
					if ctx.Err() != nil {
						return ctx.Err()
					}
					outcome.Kind, outcome.SkippedJobs = Classify(p.run, jobs)
					report(outcome)
				case p.run.ID != 0:
					following = true
					next = append(next, p)
				case o.Dispatched && !now.Before(grace):
					report(Outcome{Kind: Missing, Workflow: p.workflow})
				case now.Before(late):
					next = append(next, p)
				}
			}
			pending = next
			if !o.Dispatched && !started && !saidNone && !now.Before(grace) {
				report(Outcome{Kind: None, Workflows: workflows})
				saidNone = true
			}
			if !following && (len(pending) == 0 || !now.Before(grace)) {
				settle()
			}
		}
		if len(pending) == 0 {
			return nil
		}

		delay := o.Poll
		if !following && !now.Before(grace) {
			delay = min(2*time.Minute, 6*o.Poll)
		}
		wake := minTime(now.Add(delay), end)
		for _, boundary := range []time.Time{grace, late} {
			if now.Before(boundary) {
				wake = minTime(wake, boundary)
			}
		}
		timer := time.NewTimer(time.Until(wake))
		select {
		case <-ctx.Done():
			timer.Stop()
			return ctx.Err()
		case <-timer.C:
		}
	}
	settle()
	return nil
}

func newestRuns(runs []Run, dispatched bool) map[string]Run {
	latest := make(map[string]Run)
	for _, run := range runs {
		if dispatched && run.Event != "workflow_dispatch" {
			continue
		}
		name := path.Base(run.Path)
		prev, ok := latest[name]
		if !ok || newerRun(run, prev) {
			latest[name] = run
		}
	}
	return latest
}

func newerRun(run, prev Run) bool {
	return run.CreatedAt.After(prev.CreatedAt) || (run.CreatedAt.Equal(prev.CreatedAt) && run.ID > prev.ID)
}

func minTime(a, b time.Time) time.Time {
	if a.Before(b) {
		return a
	}
	return b
}

func maxTime(a, b time.Time) time.Time {
	if a.After(b) {
		return a
	}
	return b
}

// FailedLog is the tail of a run's failing steps' logs.
func FailedLog(ctx context.Context, repo string, id int64, max int, mask func() *redact.Masker) string {
	out, _ := ghWithMask(ctx, repo, mask, "run", "view", fmt.Sprint(id), "--log-failed")
	if mask != nil {
		out = mask().Bytes(out)
	}
	s := string(out)
	if len(s) > max {
		s = "…" + s[len(s)-max:]
	}
	return s
}
