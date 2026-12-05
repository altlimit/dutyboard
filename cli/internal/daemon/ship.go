package daemon

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/altlimit/dutyboard/cli/internal/altengine"
	"github.com/altlimit/dutyboard/cli/internal/board"
	"github.com/altlimit/dutyboard/cli/internal/deploy"
	"github.com/altlimit/dutyboard/cli/internal/state"
	"github.com/altlimit/dutyboard/cli/internal/worktree"
)

// landing is one repository's landed commit, and how that repository deploys.
type landing struct {
	spec     worktree.Spec
	commit   string
	settings board.Deploy
}

// label names the landing in notes: its commit, and its repository when that is not the main one.
func (l landing) label() string {
	label := fmt.Sprintf("%.12s", l.commit)
	if l.spec.Name != "" {
		label += " in `" + l.spec.Name + "`"
	}
	return label
}

// place names the landing in a few words: its repository, or its commit in the main one.
func (l landing) place() string {
	if l.spec.Name != "" {
		return l.spec.Name
	}
	return fmt.Sprintf("%.12s", l.commit)
}

// landings are, of the commits a duty landed that no deploy wait has followed (Run.commits), those
// in the repositories CI deploys. Resolve the clones while the worktrees still exist, since the board's configured clones
// may have changed during the duty.
func (d *Daemon) landings(ctx context.Context, run *Run, v board.BoardView, unfollowed map[string]string) []landing {
	if v.Profile == nil {
		return nil
	}
	var out []landing
	if commit := unfollowed[""]; commit != "" && v.Profile.Deploy.WatchesCI() {
		out = append(out, landing{run.Spec, commit, v.Profile.Deploy})
	}
	for _, repo := range v.Profile.Repos {
		if commit := unfollowed[repo.Name]; commit != "" && repo.Deploy.WatchesCI() {
			out = append(out, landing{d.repoSpec(ctx, run.Board, run.DutyID, repo), commit, repo.Deploy})
		}
	}
	return out
}

// deploysOwed answers, for a duty_integrate that succeeded, the worktrees whose own deploy command
// the session runs now: each repository that deploys by `command` and landed a commit it has not yet
// been told to deploy. A repository this duty left alone, or one already landed and told, is not
// listed, so a deploy command runs only for what changed. Told is kept in memory only: a restarted
// daemon may list a landing once more, never miss one.
func (d *Daemon) deploysOwed(ctx context.Context, run *Run, v board.BoardView) []string {
	if run.Child || v.Profile == nil {
		return nil
	}
	byCommand := func(dep board.Deploy) bool {
		return dep.Method == "command" && strings.TrimSpace(dep.Command) != ""
	}
	type owed struct {
		name string
		path func() string
	}
	var candidates []owed
	if byCommand(v.Profile.Deploy) {
		candidates = append(candidates, owed{"", func() string { return run.Worktree }})
	}
	for _, r := range v.Profile.Repos {
		if byCommand(r.Deploy) {
			candidates = append(candidates, owed{r.Name, func() string { return d.wt.PathOf(d.repoSpec(ctx, run.Board, run.DutyID, r)) }})
		}
	}
	run.repoMu.Lock()
	defer run.repoMu.Unlock()
	var out []string
	for _, c := range candidates {
		commit := run.landed[c.name]
		if commit == "" || commit == run.deployTold[c.name] {
			continue
		}
		if run.deployTold == nil {
			run.deployTold = map[string]string{}
		}
		run.deployTold[c.name] = commit
		out = append(out, c.path())
	}
	return out
}

// followLanding is how watchDeploy starts each landing's watcher; a test counts the starts. It is
// set in init, as followDeploy reaches watchDeploy again.
var followLanding func(d *Daemon, ctx context.Context, run *Run, l landing, opts deploy.Options, watch *landingWatch)

func init() { followLanding = (*Daemon).followDeploy }

// watchDeploy follows each landing off the session's lane.
func (d *Daemon) watchDeploy(ctx context.Context, run *Run, v board.BoardView, opts deploy.Options) {
	if run.Child {
		return // a delivery child lands nothing: only its parent's landing is watched
	}
	_, unfollowed := run.commits()
	for _, l := range d.landings(ctx, run, v, unfollowed) {
		d.wg.Add(1)
		go func() {
			defer d.wg.Done()
			followLanding(d, ctx, run, l, opts, nil)
		}()
	}
}

func deployBase(ctx context.Context, spec worktree.Spec) string {
	if spec.Base != "" {
		return spec.Base
	}
	return worktree.DefaultBranch(ctx, spec.Repo, worktree.Remote(ctx, spec.Repo))
}

// followDeploy follows one landing's workflows and notes each outcome on the duty. For a duty held
// for its deploy, watch gathers them for its wait (see deployWait), and a dispatched workflow is
// started under the wait's rules (dispatchHeld).
func (d *Daemon) followDeploy(ctx context.Context, run *Run, l landing, opts deploy.Options, watch *landingWatch) {
	spec, label := l.spec, l.label()
	// However the watch ends, its landing has settled.
	settle := func() {
		if ctx.Err() == nil {
			watch.settle()
		}
	}
	defer settle()
	if run.Child {
		return // never a watcher or a dispatch for a delivery child, whatever its record says
	}
	workflows := l.settings.Watched()
	unseen := func(msg string) {
		watch.add(deploy.Missing, reportLine{head: msg, rest: " Look at it yourself: `gh run list --commit " + l.commit + "`.",
			verdict: "not seen", what: strings.Join(workflows, ", "), where: l.place()}, 0, nil)
		d.deployNote(ctx, run, msg)
	}
	if len(workflows) == 0 {
		unseen(fmt.Sprintf("CI deploys %s, but the board's profile names no workflow, so the runner did not watch it.", label))
		return
	}
	if spec.Repo == "" {
		unseen(fmt.Sprintf("Did not see %s finish for %s: the repository has no clone on this machine.", strings.Join(workflows, ", "), label))
		return
	}
	github := d.github
	if github == nil {
		check, cancel := context.WithTimeout(ctx, 20*time.Second)
		available := deploy.Available(check, spec.Repo)
		cancel()
		if !available {
			unseen(fmt.Sprintf("CI (%s) deploys %s; not watched, because %v.", strings.Join(workflows, ", "), label, deploy.ErrNoGH))
			return
		}
		github = deploy.CLI{Mask: run.masker}
	}
	opts.Dispatched = l.settings.Method == "ci-dispatch"
	switch {
	case opts.Dispatched && watch != nil:
		still := false
		if workflows, still = d.dispatchHeld(ctx, run, l, watch, unseen); !still {
			return
		}
	case opts.Dispatched:
		base := deployBase(ctx, spec)
		var dispatched []string
		for _, workflow := range workflows {
			call, cancel := context.WithTimeout(ctx, 20*time.Second)
			err := deploy.Dispatch(call, spec.Repo, workflow, base, run.masker)
			cancel()
			if err != nil {
				unseen(fmt.Sprintf("Could not start %s for %s: %v", workflow, label, err))
				continue
			}
			dispatched = append(dispatched, workflow)
		}
		workflows = dispatched
	}
	err := deploy.Follow(ctx, github, spec.Repo, l.commit, workflows, opts, func(outcome deploy.Outcome) {
		switch outcome.Kind {
		case deploy.Settled:
			settle()
		case deploy.Started:
			// Known to be deploying: a duty still held waits for how it goes.
			watch.unsettle()
		default:
			d.deployOutcome(ctx, run, l, outcome, watch)
		}
	})
	if err != nil && ctx.Err() == nil {
		unseen(fmt.Sprintf("Did not see %s finish for %s: %v", strings.Join(workflows, ", "), label, err))
	}
}

func (d *Daemon) deployNote(ctx context.Context, run *Run, msg string) {
	if err := d.api.Checkpoint(ctx, run.Board, run.DutyID, run.Agent, "note", clip(run.mask(msg), 3900), "", false); err != nil {
		d.log.Printf("noting the deploy on %s: %v", run.DutyID, err)
	}
}

// deployOutcome notes one workflow's outcome on the duty. A failed deploy is filed as a duty to fix
// it, unless watch's wait still holds the duty that landed it: that duty is woken with the failure
// instead. What the woken session is told is the note, and what only it needs after it.
func (d *Daemon) deployOutcome(ctx context.Context, run *Run, l landing, outcome deploy.Outcome, watch *landingWatch) {
	spec, landing := l.spec, l.label()
	workflow, result := outcome.Workflow, outcome.Run
	line := reportLine{what: workflow, where: l.place()}
	note := func() string { return line.head + line.rest }
	switch outcome.Kind {
	case deploy.Deployed:
		line.verdict, line.head, line.rest = "deployed", fmt.Sprintf("Deployed: %s passed for %s", workflow, landing), " — "+result.URL
	case deploy.Skipped:
		line.verdict = "not deployed"
		if len(outcome.SkippedJobs) == 0 {
			line.head, line.rest = fmt.Sprintf("Not deployed: %s was skipped for %s.", workflow, landing), " "+result.URL
		} else {
			line.head = fmt.Sprintf("Not deployed: %s passed for %s but skipped %s", workflow, landing, strings.Join(outcome.SkippedJobs, ", "))
			line.rest = " — usually because a newer commit superseded this one. " + result.URL
		}
	case deploy.None:
		var detail string
		switch names := outcome.Workflows; len(names) {
		case 1:
			detail = names[0] + " did not start"
		case 2:
			detail = "neither " + names[0] + " nor " + names[1] + " started"
		default:
			detail = "none of " + strings.Join(names, ", ") + " started"
		}
		line.verdict, line.what = "nothing to deploy", strings.Join(outcome.Workflows, ", ")
		line.head = fmt.Sprintf("Nothing to deploy for %s: %s for this commit.", landing, detail)
	case deploy.Running:
		line.verdict = "still " + orDefault(result.Status, "running")
		line.head = fmt.Sprintf("%s was still %s for %s after %s", workflow, result.Status, landing, followedFor(outcome.Within))
		line.rest = "; the runner stopped following it — " + result.URL
		told := line
		told.rest += " Look at it yourself: `gh run view " + result.URL + "`."
		watch.add(outcome.Kind, told, 0, nil)
		d.deployNote(ctx, run, note())
		return
	case deploy.Missing:
		line.verdict = "not started"
		line.head = fmt.Sprintf("Did not see %s start for %s after dispatching it.", workflow, landing)
		told := line
		told.rest = " Look at it yourself: `gh run list --workflow " + workflow + "`."
		watch.add(outcome.Kind, told, 0, nil)
		d.deployNote(ctx, run, note())
		return
	case deploy.Failed:
		call, cancel := context.WithTimeout(ctx, 20*time.Second)
		logTail := deploy.FailedLog(call, spec.Repo, result.ID, 2400, run.masker)
		cancel()
		// What is done about a failed deploy no held duty is woken with: a duty of its own to fix it.
		file := func() {
			brief := fmt.Sprintf("%s finished %s for %s, which %q landed. Run: %s\n\n",
				workflow, orDefault(result.Conclusion, result.Status), landing, run.Title, result.URL)
			if spec.Name != "" {
				brief += "Open `" + spec.Name + "` with `duty_repo_open`. "
			}
			brief += fmt.Sprintf("Fix what broke so the deploy passes, then integrate as usual.\n\nFailing steps (tail):\n```\n%s\n```", logTail)
			// Filed by the machine, in no lane's name: an immediate_blocker from an agent parks the duty
			// that agent holds, and by now the lane that landed this may hold another duty, or this one
			// claimed again. spawned_by keeps the fix in the failing duty's lineage; the priority only
			// puts it at the front of the queue.
			id, err := d.api.Enqueue(ctx, run.Board, map[string]any{
				"title":        clip(run.mask("Fix the failed deploy of "+landing+" ("+workflow+")"), 197),
				"brief":        clip(run.mask(brief), 3900),
				"priority":     "immediate_blocker",
				"spawned_by":   run.DutyID,
				"external_ref": fmt.Sprintf("deploy-failed:%d", result.ID),
			})
			if err != nil {
				d.log.Printf("filing the failed deploy of %s: %v", landing, err)
				return
			}
			d.deployNote(ctx, run, fmt.Sprintf("%s failed for %s (%s). Filed %s to fix it.", workflow, landing, result.URL, id))
		}
		line.verdict, line.head, line.rest, line.log = "failed", fmt.Sprintf("%s failed for %s", workflow, landing), " ("+result.URL+").", logTail
		if watch.add(outcome.Kind, line, result.ID, file) {
			d.deployNote(ctx, run, note())
			return
		}
		file()
		return
	}
	watch.add(outcome.Kind, line, 0, nil)
	d.deployNote(ctx, run, note())
}

// followedFor says how long a deploy was followed (deploy.Options.Within, 60 minutes unless
// shortened): in minutes, or in seconds when that is under a minute.
func followedFor(d time.Duration) string {
	if d <= 0 {
		d = 60 * time.Minute
	}
	unit, n := "minute", int64((d+30*time.Second)/time.Minute)
	if d < time.Minute {
		unit, n = "second", max(int64((d+500*time.Millisecond)/time.Second), 1)
	}
	if n != 1 {
		unit += "s"
	}
	return fmt.Sprintf("%d %s", n, unit)
}

func orDefault(s, def string) string {
	if s == "" {
		return def
	}
	return s
}

// altengineTools are offered to a session on a board whose profile deploys to altengine.
var altengineTools = []map[string]any{
	{
		"name":  "altengine_deploy_static",
		"title": "Publish a site to altengine",
		"description": "Publish a built folder from this worktree to an altengine static instance, and make it live. Only files the platform does not already have are uploaded. " +
			"Integrate first: deploy what landed, not an unmerged branch. Only the instances the board allows can be deployed to.",
		"inputSchema": map[string]any{
			"type": "object",
			"properties": map[string]any{
				"dir":      map[string]any{"type": "string", "description": "The build output folder, relative to the worktree, e.g. 'build/web'."},
				"instance": map[string]any{"type": "string", "description": "The static instance."},
				"message":  map[string]any{"type": "string", "description": "A label, such as the commit."},
				"exclude": map[string]any{
					"type": "array", "items": map[string]any{"type": "string"},
					"description": "Glob patterns for files in the folder that must not ship, matched against the path inside the folder and the file name, e.g. [\"*.gz\", \"*.import\"].",
				},
			},
			"required": []string{"dir", "instance"},
		},
	},
	{
		"name":        "altengine_deploy_function",
		"title":       "Deploy a function to altengine",
		"description": "Deploy one self-contained ES module from this worktree as an altengine function, and activate it. Integrate first. Only the instances the board allows can be deployed to.",
		"inputSchema": map[string]any{
			"type": "object",
			"properties": map[string]any{
				"file":     map[string]any{"type": "string", "description": "The bundled module, relative to the worktree."},
				"instance": map[string]any{"type": "string", "description": "The functions instance."},
				"name":     map[string]any{"type": "string", "description": "The function's name."},
				"grants":   map[string]any{"type": "object", "description": "What it may reach, e.g. {\"datastore:orders\": \"write\"}. Omit to keep the current grants.", "additionalProperties": map[string]any{"type": "string"}},
			},
			"required": []string{"file", "instance", "name"},
		},
	},
}

// deployKey is the key projects are deployed with: the deploy key, else — on a machine set up before
// there was one — the provisioning key, if it was kept. Not one from "Sign in with altengine": that
// reaches only the `dutyboard…` instances, never a project's own.
// readDeployKey is how a direct deploy reads deployKey; tests count its reads.
var readDeployKey = deployKey

func deployKey() string {
	if k, err := state.Credential(state.DeployKey); err == nil && k != "" {
		return k
	}
	if cfg, err := state.LoadConfig(); err == nil && cfg.AltengineSignedIn {
		return ""
	}
	k, _ := state.Credential(state.AltengineKey)
	return k
}

type accessCheck struct {
	at     time.Time
	notice string
}

// accessTTL is how long an answer about the deploy key stands. A reload — which setting a key
// sends — forgets them all.
const accessTTL = 30 * time.Minute

// deployNotice checks, before any duty gets as far as deploying, that this machine's deploy key can
// deploy to every instance the board allows, and says what to fix when it cannot.
func (d *Daemon) deployNotice(ctx context.Context, v board.BoardView) string {
	if !deploysToAltengine(v) {
		return ""
	}
	targets := v.Profile.Deploy.Targets()
	key := deployKey()
	if key == "" {
		names := make([]string, len(targets))
		for i, t := range targets {
			names[i] = t.Describe()
		}
		return fmt.Sprintf("this board deploys to altengine (%s), and this machine has no deploy key — connect altengine from its line on the Machines page, or run `dutyboard --deploy-key` here", strings.Join(names, ", "))
	}
	client := altengine.New(d.opt.Config.Altengine, key)
	if client.Local() {
		return ""
	}
	sum := sha256.Sum256([]byte(key))
	var notices []string
	for _, t := range targets {
		id := hex.EncodeToString(sum[:8]) + "/" + t.Kind + "/" + t.Instance
		d.mu.Lock()
		c, ok := d.access[id]
		d.mu.Unlock()
		if !ok || time.Since(c.at) > accessTTL {
			cctx, cancel := context.WithTimeout(ctx, 20*time.Second)
			err := client.CanDeploy(cctx, t.Kind, t.Instance)
			cancel()
			c = accessCheck{at: time.Now()}
			if err != nil {
				c.notice = err.Error()
			}
			d.mu.Lock()
			d.access[id] = c
			d.mu.Unlock()
		}
		if c.notice != "" {
			notices = append(notices, c.notice)
		}
	}
	if len(notices) == 0 {
		return ""
	}
	return strings.Join(notices, "; ") + " — then run `dutyboard --deploy-key` if the key itself changes"
}

// deployRefused is a deploy the platform would not take from this machine's key. It is the machine
// owner's to fix, so the owner is told where they look, and the session is told how to park the duty
// so that answering it is the whole of what a person does afterwards.
func (d *Daemon) deployRefused(run *Run, instance, why string) error {
	d.mu.Lock()
	d.access = map[string]accessCheck{}
	d.mu.Unlock()
	d.reportSoon(run.Board)
	name := d.opt.Config.MachineName
	if name == "" {
		name = "this machine"
	}
	return fmt.Errorf("the runner could not deploy to %q with this machine's deploy key: %s. "+
		"Its owner has been told on the Machines page. Do not look for another way to deploy. Park this duty: duty_checkpoint with set_status \"needs_decision\" "+
		"and the question \"The work has landed but is not deployed: the deploy key on %s cannot deploy to %s. Fix the key's access (or run `dutyboard --deploy-key` there), then answer this to deploy.\" — and stop",
		instance, why, name, instance)
}

func deploysToAltengine(v board.BoardView) bool {
	return v.Profile != nil && v.Profile.Deploy.Method == "altengine" && len(v.Profile.Deploy.Targets()) > 0
}

// deploysAs says whether a board allows deploying as kind ("static" or "functions") at all.
func deploysAs(v board.BoardView, kind string) bool {
	if !deploysToAltengine(v) {
		return false
	}
	for _, t := range v.Profile.Deploy.Targets() {
		if t.Kind == "" || t.Kind == kind {
			return true
		}
	}
	return false
}

// altengineDeploy runs one of the altengine tools for a session. The daemon holds the key; the
// session names only a folder or file in its own worktree and an instance the board allows.
func (d *Daemon) altengineDeploy(ctx context.Context, s *session, name string, args map[string]any) (any, error) {
	run := s.run
	// Hidden from a delivery child, and refused here as well, before any key, file, lock or upload:
	// hiding a tool is not authorization. A delivery parent deploys only what it delivered.
	if err := d.deployRefusal(ctx, run); err != nil {
		return nil, err
	}
	v := d.view(run.Board)
	if !deploysToAltengine(v) {
		return nil, errors.New("this board's profile does not deploy to altengine")
	}
	instance, _ := args["instance"].(string)
	kind := "static"
	if name == "altengine_deploy_function" {
		kind = "functions"
	}
	allowed := false
	var mayDeploy []string
	for _, t := range v.Profile.Deploy.Targets() {
		if t.Kind == "" || t.Kind == kind {
			mayDeploy = append(mayDeploy, t.Instance)
			if t.Instance == instance {
				allowed = true
			}
		}
	}
	if !allowed {
		return nil, fmt.Errorf("%q is not a %s instance this board may deploy to (it may deploy %s to: %s)", instance, kind, kind, strings.Join(mayDeploy, ", "))
	}
	key := readDeployKey()
	if key == "" {
		return nil, d.deployRefused(run, instance, "this machine has no altengine deploy key")
	}
	client := altengine.New(d.opt.Config.Altengine, key)

	// A path in the main worktree, or — absolute — in one of the duty's worktrees of the board's other
	// repositories.
	inWorktree := func(rel string) (string, error) {
		roots := []string{run.Worktree}
		for _, name := range run.openRepos() {
			if r, ok := findRepo(v, name); ok {
				roots = append(roots, d.wt.PathOf(d.repoSpec(ctx, run.Board, run.DutyID, r)))
			}
		}
		p := filepath.FromSlash(rel)
		if !filepath.IsAbs(p) {
			p = filepath.Join(run.Worktree, p)
		}
		for _, root := range roots {
			if within(p, root) {
				return p, nil
			}
		}
		return "", fmt.Errorf("%q is outside this duty's worktrees", rel)
	}
	lock := d.lock("deploy:" + run.Board)
	if err := lock.Acquire(ctx, run.DutyID); err != nil {
		return nil, err
	}
	defer lock.Release(run.DutyID)

	switch name {
	case "altengine_deploy_static":
		dir, _ := args["dir"].(string)
		root, err := inWorktree(dir)
		if err != nil {
			return nil, err
		}
		if info, err := os.Stat(root); err != nil || !info.IsDir() {
			return nil, fmt.Errorf("%s is not a folder — build it first", dir)
		}
		var exclude []string
		if list, ok := args["exclude"].([]any); ok {
			for _, v := range list {
				if s, ok := v.(string); ok && s != "" {
					exclude = append(exclude, s)
				}
			}
		}
		files, err := altengine.FilesUnderExcept(os.DirFS(root), ".", "", exclude)
		if err != nil {
			return nil, err
		}
		if len(files) == 0 {
			return nil, fs.ErrNotExist
		}
		message, _ := args["message"].(string)
		url, id, err := client.DeployStatic(ctx, instance, message, files)
		if altengine.IsStatus(err, 401) || altengine.IsStatus(err, 403) {
			return nil, d.deployRefused(run, instance, err.Error())
		}
		if err != nil {
			return nil, err
		}
		verified := verifyLive(ctx, url, id)
		return map[string]any{"url": url, "deployment_id": id, "files": len(files), "verified": verified}, nil
	case "altengine_deploy_function":
		file, _ := args["file"].(string)
		p, err := inWorktree(file)
		if err != nil {
			return nil, err
		}
		code, err := os.ReadFile(p)
		if err != nil {
			return nil, err
		}
		fn, _ := args["name"].(string)
		var grants map[string]string
		if g, ok := args["grants"]; ok {
			b, _ := json.Marshal(g)
			_ = json.Unmarshal(b, &grants)
		}
		// nil: a board deploying its own project's function must not touch whatever schedules
		// that function has — they are the project's, not ours.
		res, err := client.DeployFunction(ctx, instance, fn, string(code), grants, nil, 0)
		if altengine.IsStatus(err, 401) || altengine.IsStatus(err, 403) {
			return nil, d.deployRefused(run, instance, err.Error())
		}
		if err != nil {
			return nil, err
		}
		return map[string]any{"instance": instance, "name": fn, "version": res.Version, "size_bytes": res.SizeBytes}, nil
	}
	return nil, fmt.Errorf("unknown tool %s", name)
}

// verifyLive asks the site whether the new deployment is what it serves, when it says.
func verifyLive(ctx context.Context, url, id string) string {
	ctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	req, _ := http.NewRequestWithContext(ctx, http.MethodHead, url+"/", nil)
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		return "could not reach the site: " + err.Error()
	}
	res.Body.Close()
	if got := res.Header.Get("x-ae-deployment"); got != "" && got != id {
		return fmt.Sprintf("the site still serves %s", got)
	}
	return fmt.Sprintf("%d", res.StatusCode)
}
