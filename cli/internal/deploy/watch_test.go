package deploy

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/altlimit/dutyboard/cli/internal/redact"
)

func TestCIMasksTheLogAndCommandErrorsBeforeShortening(t *testing.T) {
	const value = "test-ci-secret-do-not-print"
	const marker = "[secret:CI_KEY]"
	const logLimit = 2400
	const fragment = 12
	dir := t.TempDir()
	// Put the secret at the head of the log tail and across the stderr capture boundary.
	script := fmt.Sprintf(`#!/bin/sh
if [ "$1" = workflow ]; then
  printf '%%*s%%s' %d '' '%s' >&2
  exit 1
fi
printf '%%s' '%s%s'
`, (64<<10)-fragment, value, value, strings.Repeat("x", logLimit-fragment))
	installTestGH(t, dir, script)

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	m := redact.New([]redact.Entry{{Label: "CI_KEY", Value: value}})
	mask := func() *redact.Masker { return m }
	t.Run("failing log", func(t *testing.T) {
		got := FailedLog(ctx, dir, 1, logLimit, mask)
		if strings.Contains(got, value[len(value)-fragment:]) ||
			!strings.HasPrefix(got, "…"+marker[len(marker)-fragment:]) {
			t.Fatal("the downloadable log tail retained a credential fragment")
		}
	})
	t.Run("workflow error", func(t *testing.T) {
		err := Dispatch(ctx, dir, "test.yml", "main", mask)
		if err == nil || strings.Contains(err.Error(), value[:fragment]) ||
			!strings.Contains(err.Error(), marker[:fragment]) {
			t.Fatal("the CI command error did not retain the redacted diagnostic")
		}
	})
}

func TestClassify(t *testing.T) {
	for _, tc := range []struct {
		name, conclusion string
		jobs             []Job
		kind             OutcomeKind
		skipped          []string
	}{
		{"failed run", "failure", nil, Failed, nil},
		{"cancelled run", "cancelled", nil, Failed, nil},
		{"run skipped", "skipped", nil, Skipped, nil},
		{"run neutral", "neutral", nil, Skipped, nil},
		{"stale publish", "success", []Job{{"build", "success"}, {"publish", "skipped"}, {"deploy", "skipped"}}, Skipped, []string{"publish", "deploy"}},
		{"already published", "success", []Job{{"publish", "skipped"}, {"deploy", "success"}}, Deployed, nil},
		{"optional job", "success", []Job{{"build", "success"}, {"notify-on-failure", "skipped"}}, Deployed, nil},
		{"unknown deployment job", "success", []Job{{"ship", "skipped"}, {"build", "skipped"}}, Skipped, []string{"ship", "build"}},
		{"no jobs available", "success", nil, Deployed, nil},
		{"non-skipped deployment on a successful run", "success", []Job{{"publish", "failure"}}, Deployed, nil},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got, skipped := Classify(Run{Conclusion: tc.conclusion}, tc.jobs)
			if got != tc.kind || !slices.Equal(skipped, tc.skipped) {
				t.Fatalf("Classify = %q, %v; want %q, %v", got, skipped, tc.kind, tc.skipped)
			}
		})
	}
}

type testGitHub struct {
	runs func(context.Context) ([]Run, error)
	jobs func(int64) ([]Job, error)
}

func (g testGitHub) Runs(ctx context.Context, _, _ string) ([]Run, error) {
	return g.runs(ctx)
}

func (g testGitHub) Jobs(_ context.Context, _ string, id int64) ([]Job, error) {
	return g.jobs(id)
}

func TestFollow(t *testing.T) {
	const workflow = ".github/workflows/release.yml"
	running := Run{ID: 42, Status: "in_progress", Path: workflow}
	passed := Run{ID: 42, Status: "completed", Path: workflow, Conclusion: "success"}
	oldFailure := Run{ID: 41, Status: "completed", Path: workflow, Conclusion: "failure"}
	laterFailure := oldFailure
	laterFailure.CreatedAt = time.Date(2026, 6, 5, 12, 30, 0, 0, time.UTC)
	unrelated := Run{ID: 44, Status: "completed", Path: ".github/workflows/ci.yml", Conclusion: "failure"}
	latestPush := Run{ID: 43, Status: "completed", Path: workflow, Conclusion: "failure", Event: "push"}
	dispatched := passed
	dispatched.Event = "workflow_dispatch"
	unavailable := errors.New("API unavailable")

	type listing struct {
		runs []Run
		err  error
	}
	for _, tc := range []struct {
		name       string
		listings   []listing // the final listing repeats
		dispatched bool
		want       []OutcomeKind
		wantErr    error
		maxCalls   int
		wantJobs   []int64
	}{
		{"newest named run with unrelated CI and unavailable jobs", []listing{{runs: []Run{passed, unrelated, oldFailure}}}, false, []OutcomeKind{Deployed}, nil, 1, []int64{42}},
		{"creation date orders runs before IDs", []listing{{runs: []Run{laterFailure, passed}}}, false, []OutcomeKind{Failed}, nil, 1, nil},
		{"dispatch ignores push events", []listing{{runs: []Run{latestPush, dispatched}}}, true, []OutcomeKind{Deployed}, nil, 1, []int64{42}},
		{"dispatch without a matching event", []listing{{runs: []Run{latestPush}}}, true, []OutcomeKind{Missing}, nil, 0, nil},
		{"first error is final", []listing{{err: unavailable}, {runs: []Run{passed}}}, false, nil, unavailable, 1, nil},
		{"three consecutive errors", []listing{{runs: []Run{running}}, {err: unavailable}}, false, nil, unavailable, 4, nil},
		{"a good response resets the error count", []listing{{runs: []Run{running}}, {err: unavailable}, {err: unavailable},
			{runs: []Run{running}}, {err: unavailable}, {err: unavailable}, {runs: []Run{passed}}}, false, []OutcomeKind{Deployed}, nil, 7, []int64{42}},
		{"a run stays pending at the deadline even if a subsequent listing omits it", []listing{{runs: []Run{running}}, {}},
			false, []OutcomeKind{Running}, nil, 0, nil},
		{"an older completed run does not replace a newer observed run", []listing{{runs: []Run{running}}, {runs: []Run{oldFailure}}},
			false, []OutcomeKind{Running}, nil, 0, nil},
		{"no workflow names", []listing{{err: unavailable}}, false, nil, nil, -1, nil},
	} {
		t.Run(tc.name, func(t *testing.T) {
			calls := 0
			var jobs []int64
			g := testGitHub{
				runs: func(context.Context) ([]Run, error) {
					got := tc.listings[min(calls, len(tc.listings)-1)]
					calls++
					return got.runs, got.err
				},
				jobs: func(id int64) ([]Job, error) {
					jobs = append(jobs, id)
					return []Job{{"publish", "skipped"}}, unavailable
				},
			}
			var outcomes []OutcomeKind
			settled := 0
			names := []string{workflow}
			if tc.maxCalls == -1 {
				names = nil
			}
			err := Follow(t.Context(), g, "clone", "sha", names, Options{
				Dispatched: tc.dispatched, Poll: 2 * time.Millisecond, Grace: 20 * time.Millisecond,
				Late: 40 * time.Millisecond, Within: 160 * time.Millisecond,
			}, func(o Outcome) {
				if o.Kind == Settled {
					settled++
					return
				}
				if settled != 0 {
					t.Errorf("%s was reported after the watch had settled, with no later run", o.Kind)
				}
				outcomes = append(outcomes, o.Kind)
			})
			if !errors.Is(err, tc.wantErr) || !slices.Equal(outcomes, tc.want) || !slices.Equal(jobs, tc.wantJobs) {
				t.Fatalf("Follow = %v, outcomes %v, job requests %v; want %v, %v, %v", err, outcomes, jobs, tc.wantErr, tc.want, tc.wantJobs)
			}
			// A watch that ends says once that it settled; one that fails while a run is going never does.
			if want := map[bool]int{true: 1, false: 0}[err == nil]; settled != want {
				t.Fatalf("settled %d times with Follow = %v; want %d", settled, err, want)
			}
			if tc.maxCalls != 0 && calls != max(0, tc.maxCalls) {
				t.Fatalf("run listings = %d; want %d", calls, max(0, tc.maxCalls))
			}
		})
	}
}

func TestFollowCancelsAnOutstandingListing(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	g := testGitHub{runs: func(call context.Context) ([]Run, error) {
		cancel()
		<-call.Done()
		return nil, nil
	}}
	err := Follow(ctx, g, "clone", "sha", []string{"release.yml"}, Options{Grace: time.Nanosecond}, func(o Outcome) {
		t.Errorf("cancelled watch reported %+v", o)
	})
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("Follow = %v; want cancellation", err)
	}
}

func TestFollowCancelsAnOutstandingJobsListing(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	g := testGitHub{
		runs: func(context.Context) ([]Run, error) {
			return []Run{{ID: 42, Path: "release.yml", Status: "completed", Conclusion: "success"}}, nil
		},
		jobs: func(int64) ([]Job, error) {
			cancel()
			return nil, context.Canceled
		},
	}
	err := Follow(ctx, g, "clone", "sha", []string{"release.yml"}, Options{}, func(o Outcome) {
		t.Errorf("cancelled watch reported %+v", o)
	})
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("Follow = %v; want cancellation", err)
	}
}

func TestFollowGraceAndLateLook(t *testing.T) {
	const grace = 25 * time.Millisecond
	const late = 80 * time.Millisecond
	ctx, cancel := context.WithTimeout(t.Context(), 400*time.Millisecond)
	defer cancel()
	start := time.Now()
	g := testGitHub{runs: func(context.Context) ([]Run, error) { return nil, nil }}
	var kinds []OutcomeKind
	err := Follow(ctx, g, "clone", "sha", []string{"release.yml"}, Options{
		Poll: 2 * time.Millisecond, Grace: grace, Late: late, Within: time.Second,
	}, func(o Outcome) {
		kinds = append(kinds, o.Kind)
		if time.Since(start) < grace || time.Since(start) >= late {
			t.Errorf("got %+v after %s; want it once the grace period ended, well before the late look", o, time.Since(start))
		}
	})
	if err != nil || !slices.Equal(kinds, []OutcomeKind{None, Settled}) || time.Since(start) < late {
		t.Fatalf("Follow = %v after %s with %v; want a single note, settled with it, and a watch through %s", err, time.Since(start), kinds, late)
	}
}

// A named workflow that never starts must not keep a landing waiting until the late look: the watch
// settles after the grace period, once every run that did start has been reported.
func TestFollowSettlesOnceStartedRunsAreReported(t *testing.T) {
	const grace = 30 * time.Millisecond
	const late = 400 * time.Millisecond
	site := Run{ID: 7, Path: ".github/workflows/site.yml", Status: "in_progress"}
	for _, tc := range []struct {
		name       string
		finishes   time.Duration // when site.yml completes
		settlesBy  time.Duration
		notBefore  time.Duration
		wantBefore []OutcomeKind // what is reported before the watch settles
	}{
		{"a run finishing inside the grace period settles when it ends", 5 * time.Millisecond, late / 2, grace, []OutcomeKind{Deployed}},
		{"a run still going at the grace period settles when it finishes", 3 * grace, late / 2, 3 * grace, []OutcomeKind{Deployed}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			start := time.Now()
			g := testGitHub{
				runs: func(context.Context) ([]Run, error) {
					run := site
					if time.Since(start) >= tc.finishes {
						run.Status, run.Conclusion = "completed", "success"
					}
					return []Run{run}, nil
				},
				jobs: func(int64) ([]Job, error) { return nil, nil },
			}
			var before []OutcomeKind
			var settledAt time.Duration
			err := Follow(t.Context(), g, "clone", "sha", []string{"site.yml", "release.yml"}, Options{
				Poll: 2 * time.Millisecond, Grace: grace, Late: late, Within: time.Second,
			}, func(o Outcome) {
				switch {
				case o.Kind == Settled && settledAt != 0:
					t.Error("settled twice")
				case o.Kind == Settled:
					settledAt = time.Since(start)
				case settledAt == 0:
					before = append(before, o.Kind)
				default:
					t.Errorf("%s reported after settling", o.Kind)
				}
			})
			if err != nil || !slices.Equal(before, tc.wantBefore) || settledAt < tc.notBefore || settledAt > tc.settlesBy {
				t.Fatalf("Follow = %v, reported %v, settled after %s; want %v and settled between %s and %s", err, before, settledAt, tc.wantBefore, tc.notBefore, tc.settlesBy)
			}
			if time.Since(start) < late {
				t.Fatalf("the watch ended after %s; it still looks for release.yml until %s", time.Since(start), late)
			}
		})
	}
}

// A run that starts after the watch settled is still reported, as a late run is today.
func TestFollowReportsARunThatStartsAfterSettling(t *testing.T) {
	const grace = 20 * time.Millisecond
	start := time.Now()
	g := testGitHub{
		runs: func(context.Context) ([]Run, error) {
			if time.Since(start) < 3*grace {
				return nil, nil
			}
			return []Run{{ID: 9, Path: "release.yml", Status: "completed", Conclusion: "failure"}}, nil
		},
		jobs: func(int64) ([]Job, error) { return nil, nil },
	}
	var kinds []OutcomeKind
	err := Follow(t.Context(), g, "clone", "sha", []string{"release.yml"}, Options{
		Poll: 2 * time.Millisecond, Grace: grace, Late: 20 * grace, Within: time.Second,
	}, func(o Outcome) { kinds = append(kinds, o.Kind) })
	if err != nil || !slices.Equal(kinds, []OutcomeKind{None, Settled, Started, Failed, Settled}) {
		t.Fatalf("Follow = %v, reported %v; want none, settled, then the late run started, failed, and settled again", err, kinds)
	}
}

// A run seen going after the watch settled is known to be deploying: the watch says so at once, and
// settles again only when that run's outcome, or its time running out, has been reported.
func TestFollowSaysWhenALateRunStarts(t *testing.T) {
	const grace = 20 * time.Millisecond
	for _, tc := range []struct {
		name     string
		finishes bool
		want     []OutcomeKind
	}{
		{"and finishes", true, []OutcomeKind{None, Settled, Started, Deployed, Settled}},
		{"and is still going when the watch ends", false, []OutcomeKind{None, Settled, Started, Running, Settled}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			start := time.Now()
			g := testGitHub{
				runs: func(context.Context) ([]Run, error) {
					switch since := time.Since(start); {
					case since < 3*grace:
						return nil, nil
					case since < 6*grace || !tc.finishes:
						return []Run{{ID: 9, Path: "release.yml", Status: "in_progress"}}, nil
					}
					return []Run{{ID: 9, Path: "release.yml", Status: "completed", Conclusion: "success"}}, nil
				},
				jobs: func(int64) ([]Job, error) { return nil, nil },
			}
			var kinds []OutcomeKind
			var startedRun int64
			err := Follow(t.Context(), g, "clone", "sha", []string{"release.yml"}, Options{
				Poll: 2 * time.Millisecond, Grace: grace, Late: 20 * grace, Within: 12 * grace,
			}, func(o Outcome) {
				kinds = append(kinds, o.Kind)
				if o.Kind == Started {
					startedRun = o.Run.ID
				}
			})
			if err != nil || !slices.Equal(kinds, tc.want) || startedRun != 9 {
				t.Fatalf("Follow = %v, reported %v (started run %d); want %v", err, kinds, startedRun, tc.want)
			}
		})
	}
}

// Several workflows' late runs show in one listing, one finished and one going. Both are said to have
// started before GitHub is asked anything more: asking for a finished run's jobs can take long, and
// whoever waits on Settled must know by then that something deployed.
func TestFollowSaysEveryLateRunBeforeAskingForJobs(t *testing.T) {
	const grace = 20 * time.Millisecond
	start := time.Now()
	var kinds []string
	finish := false
	g := testGitHub{
		runs: func(context.Context) ([]Run, error) {
			if time.Since(start) < 3*grace {
				return nil, nil
			}
			site := Run{ID: 8, Path: "site.yml", Status: "in_progress"}
			if finish {
				site.Status, site.Conclusion = "completed", "failure"
			}
			return []Run{{ID: 9, Path: "release.yml", Status: "completed", Conclusion: "success"}, site}, nil
		},
		jobs: func(id int64) ([]Job, error) {
			kinds = append(kinds, fmt.Sprintf("jobs of %d", id))
			finish = true
			return nil, nil
		},
	}
	err := Follow(t.Context(), g, "clone", "sha", []string{"release.yml", "site.yml", "never.yml"}, Options{
		Poll: 2 * time.Millisecond, Grace: grace, Late: 6 * grace, Within: time.Second,
	}, func(o Outcome) { kinds = append(kinds, string(o.Kind)+" "+o.Workflow) })
	want := []string{"none ", "settled ", "started release.yml", "started site.yml", "jobs of 9", "deployed release.yml", "failed site.yml", "settled "}
	if err != nil || !slices.Equal(kinds, want) {
		t.Fatalf("Follow = %v, in order: %q; want %q", err, kinds, want)
	}
}

// A watch taken up again counts its deadlines from when the commit landed, and lists the runs at
// least once however long ago that was.
func TestFollowSince(t *testing.T) {
	running := Run{ID: 42, Path: "release.yml", Status: "in_progress"}
	passed := Run{ID: 42, Path: "release.yml", Status: "completed", Conclusion: "success"}
	for _, tc := range []struct {
		name  string
		ago   time.Duration
		runs  []Run
		want  []OutcomeKind
		under time.Duration
	}{
		{"finished while nothing watched", time.Hour, []Run{passed}, []OutcomeKind{Deployed, Settled}, 100 * time.Millisecond},
		{"past its deadline and still running", time.Hour, []Run{running}, []OutcomeKind{Running, Settled}, 150 * time.Millisecond},
		{"past the grace period with nothing started", 300 * time.Millisecond, nil, []OutcomeKind{None, Settled}, 350 * time.Millisecond},
		{"a time yet to come counts from now", -time.Hour, nil, []OutcomeKind{None, Settled}, 250 * time.Millisecond},
	} {
		t.Run(tc.name, func(t *testing.T) {
			calls := 0
			g := testGitHub{
				runs: func(context.Context) ([]Run, error) { calls++; return tc.runs, nil },
				jobs: func(int64) ([]Job, error) { return nil, nil },
			}
			var kinds []OutcomeKind
			start := time.Now()
			ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
			defer cancel()
			err := Follow(ctx, g, "clone", "sha", []string{"release.yml"}, Options{
				Poll: 20 * time.Millisecond, Grace: 200 * time.Millisecond, Late: 400 * time.Millisecond, Within: 600 * time.Millisecond,
				Since: start.Add(-tc.ago),
			}, func(o Outcome) {
				kinds = append(kinds, o.Kind)
				// Still running is said with how long it was followed: the whole Within, from the landing.
				if o.Kind == Running && o.Within != 600*time.Millisecond {
					t.Errorf("running after %s; want the Options' Within", o.Within)
				}
			})
			if err != nil || calls == 0 || !slices.Equal(kinds[:min(len(kinds), 2)], tc.want) {
				t.Fatalf("Follow = %v after %d listings, reported %v; want %v", err, calls, kinds, tc.want)
			}
			if took := time.Since(start); took > tc.under+200*time.Millisecond {
				t.Fatalf("the watch took %s; what is left of its time is under %s", took, tc.under)
			}
		})
	}
}

// A watch taken up again keeps a monotonic reading, so its own Within check and its context's
// deadline agree even when the wall clock steps back (WSL steps it by seconds).
func TestWatchStartIsMonotonic(t *testing.T) {
	now := time.Now()
	for _, since := range []time.Time{{}, now.Add(-time.Minute).Round(0), now.Add(-2 * time.Hour).Round(0), now.Add(time.Hour).Round(0)} {
		start := watchStart(Options{Poll: time.Second, Within: time.Hour, Since: since}, now)
		if !strings.Contains(start.String(), " m=") {
			t.Errorf("watchStart(Since %v) = %v: no monotonic reading", since, start)
		}
	}
	if got, want := watchStart(Options{Poll: time.Second, Within: time.Hour, Since: now.Add(-time.Minute).Round(0)}, now), now.Add(-time.Minute); !got.Equal(want) {
		t.Errorf("watchStart counts from %v; want the landing, %v", got, want)
	}
}

// A listing that Within cuts off, after one that showed the run, is not a failure to list: the run
// is reported still running.
func TestFollowListingCutOffByWithinReportsRunning(t *testing.T) {
	running := Run{ID: 7, Path: "release.yml", Status: "in_progress"}
	calls := 0
	g := testGitHub{
		runs: func(call context.Context) ([]Run, error) {
			if calls++; calls == 1 {
				return []Run{running}, nil
			}
			<-call.Done()
			return nil, call.Err()
		},
		jobs: func(int64) ([]Job, error) { return nil, nil },
	}
	var kinds []OutcomeKind
	err := Follow(t.Context(), g, "clone", "sha", []string{"release.yml"}, Options{Poll: time.Millisecond, Within: 80 * time.Millisecond}, func(o Outcome) {
		kinds = append(kinds, o.Kind)
	})
	if err != nil || !slices.Contains(kinds, Running) || kinds[len(kinds)-1] != Settled {
		t.Fatalf("Follow = %v, reported %v; want still running, then settled", err, kinds)
	}
}

func TestFollowUsesItsDeadlineForAnOutstandingListing(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), time.Second)
	defer cancel()
	var limited bool
	g := testGitHub{runs: func(call context.Context) ([]Run, error) {
		deadline, ok := call.Deadline()
		limited = ok && time.Until(deadline) <= 25*time.Millisecond
		<-call.Done()
		return nil, call.Err()
	}}
	err := Follow(ctx, g, "clone", "sha", []string{"release.yml"}, Options{Within: 25 * time.Millisecond}, func(o Outcome) {
		t.Errorf("failed listing reported %+v", o)
	})
	if !limited || !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("Follow = %v, listing received watch deadline: %t", err, limited)
	}
}

func TestDispatchRejectsOptionAsWorkflow(t *testing.T) {
	installTestGH(t, t.TempDir(), "#!/bin/sh\nexit 0\n")
	if err := Dispatch(t.Context(), t.TempDir(), "--repo=other/project", "main", nil); err == nil || !strings.Contains(err.Error(), "start with a dash") {
		t.Fatalf("Dispatch accepted a workflow that gh could parse as a flag: %v", err)
	}
}

func installTestGH(t *testing.T, dir, script string) {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("the gh transport double is a POSIX shell script")
	}
	t.Setenv("PATH", dir+string(os.PathListSeparator)+os.Getenv("PATH"))
	if err := os.WriteFile(filepath.Join(dir, "gh"), []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
}

func TestGitHubCLI(t *testing.T) {
	installTestGH(t, t.TempDir(), `#!/bin/sh
[ "$1" = api ] || exit 1
case "$2" in
  'repos/{owner}/{repo}/actions/runs?head_sha=abc%26per_page%3D1&per_page=100')
    printf '%s' '{"total_count":1,"workflow_runs":[{"id":42,"path":".github/workflows/release.yml","status":"completed","conclusion":"success","event":"push","html_url":"https://github.com/o/r/actions/runs/42","created_at":"2026-06-05T12:30:00Z"}]}' ;;
  'repos/{owner}/{repo}/actions/runs?head_sha=empty&per_page=100')
    printf '%s' '{"total_count":0,"workflow_runs":[]}' ;;
  'repos/{owner}/{repo}/actions/runs?head_sha=partial&per_page=100')
    printf '%s' '{"total_count":101,"workflow_runs":[]}' ;;
  'repos/{owner}/{repo}/actions/runs?head_sha=missing&per_page=100')
    printf '%s' '{}' ;;
  'repos/{owner}/{repo}/actions/runs?head_sha=malformed&per_page=100')
    printf '%s' '{"workflow_runs":' ;;
  'repos/{owner}/{repo}/actions/runs/42/jobs?filter=latest&per_page=100')
    printf '%s' '{"total_count":1,"jobs":[{"name":"publish","conclusion":"skipped"}]}' ;;
  'repos/{owner}/{repo}/actions/runs/101/jobs?filter=latest&per_page=100')
    printf '%s' '{"total_count":101,"jobs":[]}' ;;
  'repos/{owner}/{repo}/actions/runs/102/jobs?filter=latest&per_page=100')
    printf '%s' '{}' ;;
  *) exit 1 ;;
esac
`)
	cli, repo := CLI{}, t.TempDir()
	runs, err := cli.Runs(t.Context(), repo, "abc&per_page=1")
	want := Run{ID: 42, Path: ".github/workflows/release.yml", Status: "completed", Conclusion: "success", Event: "push",
		URL: "https://github.com/o/r/actions/runs/42", CreatedAt: time.Date(2026, 6, 5, 12, 30, 0, 0, time.UTC)}
	if err != nil || !slices.Equal(runs, []Run{want}) {
		t.Fatalf("Runs = %+v, %v", runs, err)
	}
	if runs, err := cli.Runs(t.Context(), repo, "empty"); err != nil || len(runs) != 0 {
		t.Fatalf("empty run listing = %+v, %v", runs, err)
	}
	for _, name := range []string{"partial", "missing", "malformed"} {
		if _, err := cli.Runs(t.Context(), repo, name); err == nil {
			t.Errorf("Runs accepted a %s response", name)
		}
	}
	jobs, err := cli.Jobs(t.Context(), repo, 42)
	if err != nil || !slices.Equal(jobs, []Job{{"publish", "skipped"}}) {
		t.Fatalf("Jobs = %+v, %v", jobs, err)
	}
	for _, id := range []int64{101, 102} {
		if _, err := cli.Jobs(t.Context(), repo, id); err == nil {
			t.Errorf("Jobs accepted an incomplete response for %d", id)
		}
	}
}
