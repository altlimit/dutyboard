package app

import (
	"context"
	"fmt"
	"strings"
	"time"

	"github.com/altlimit/dutyboard/cli/internal/board"
	"github.com/altlimit/dutyboard/cli/internal/localmcp"
	"github.com/altlimit/dutyboard/cli/internal/provision"
	"github.com/altlimit/dutyboard/cli/internal/readiness"
	"github.com/altlimit/dutyboard/cli/internal/service"
	"github.com/altlimit/dutyboard/cli/internal/setup"
	"github.com/altlimit/dutyboard/cli/internal/state"
	"github.com/altlimit/dutyboard/cli/internal/ui"
)

// The checklist is `dutyboard` run by a person: each step finds out whether it is already done, and
// asks only when it is not — so running it again on a machine that is set up asks nothing.
//
//  1. the DutyBoard this machine is paired with is there, with its hosted update status;
//  2. the machine is paired (pairMachine);
//  3. dutyboard starts by itself, and what is running is this binary;
//  4. what duties need from this machine — agents signed in, gh, a commit author — is printed;
//  5. the rest is in the console, which it opens on this machine's checklist.

// Deployment describes the board and its own release stream. Machine versions are independent.
type Deployment struct {
	Version string // what is deployed
	Ours    string // latest hosted version; "" when unknown
	Behind  bool   // the board reports a hosted update
	Ahead   bool   // retained for callers; independent products never set this
	Console string // where the deployment says its console is
	App     string // its name in altengine, when it was deployed from the link: what an upgrade names
}

// CheckDeployment reads the board version and its hosted update decision. The source argument is
// retained for callers; local provisioning verifies health against bundle.Version in provision.Run.
func CheckDeployment(ctx context.Context, cfg *state.Config, _ string) (*Deployment, error) {
	health, err := provision.Health(ctx, cfg.Server)
	if err != nil {
		return nil, err
	}
	d := &Deployment{Version: health.Version, Console: health.ConsoleURL, App: health.App}
	status, err := board.New(cfg.Server, "").Release(ctx)
	// A deployment changing between requests cannot give a consistent answer. Keep health's
	// known version, and offer no advice until a later check succeeds.
	if err == nil && status.Current == health.Version && status.Latest != nil {
		d.Ours = *status.Latest
		d.Behind = *status.UpdateAvailable
	}
	return d, nil
}

// checkDeployment shows hosted updates. Reaching the board is not required to keep working.
func checkDeployment(ctx context.Context, u *ui.UI, cfg *state.Config, f Flags) error {
	d, err := CheckDeployment(ctx, cfg, f.Source)
	if err != nil {
		u.Warn("could not reach your DutyBoard at %s: %v", cfg.Server, err)
		return nil
	}
	if d.Console != "" && d.Console != cfg.Console {
		cfg.Console = d.Console
		if err := cfg.Save(); err != nil {
			return err
		}
	}
	switch {
	case d.Ours == "" || d.Version == "":
		u.OK("DutyBoard v%s at %s", d.Version, cfg.Server)
	case d.Behind:
		// Upgrading is the owner's, in their browser, as themselves: this machine only says so. It works
		// on with the DutyBoard as it is meanwhile.
		u.Say("Your DutyBoard is v%s; v%s is out. Upgrading changes the board and the console for everyone on it.", d.Version, d.Ours)
		u.Say("Whoever deployed it upgrades it at %s", DeployLink(d.App))
	default:
		u.OK("DutyBoard v%s at %s", d.Version, cfg.Server)
	}
	return nil
}

// acceptRequests asks about setups the console asked for that this machine, set to ask first, is
// holding. Answers the ones a person agreed to; the ones refused are reported failed.
func acceptRequests(ctx context.Context, u *ui.UI, api *board.Client) ([]string, error) {
	me, err := api.Me(ctx)
	if err != nil || me.Machine.RemoteSetup != "ask" {
		return nil, nil
	}
	var accepted []string
	for _, r := range me.Requests {
		if r.Status != "pending" {
			continue
		}
		what := fmt.Sprintf("Work the board %s on this machine?", r.ProjectID)
		switch {
		case r.Kind == "create_repo" && r.Repo != nil:
			what = fmt.Sprintf("Make the repository %s on GitHub for the board %s, and work it on this machine?", r.Repo.Name, r.ProjectID)
		case r.Kind == "install_tool":
			what = fmt.Sprintf("Install %s on this machine?", setup.Label(r.Tool))
		case r.Kind == "sign_in":
			what = fmt.Sprintf("Sign in to %s on this machine? The link and code to use show in the console.", setup.Label(r.Tool))
		}
		u.Step("Asked for from the console")
		yes, err := u.Confirm(what, true)
		if err != nil {
			return accepted, err
		}
		if yes {
			accepted = append(accepted, r.RequestID)
			continue
		}
		if err := api.ReportRequest(ctx, r.RequestID, "failed", "refused on the machine"); err != nil {
			u.Warn("could not say so to the board: %v", err)
		} else {
			u.OK("refused")
		}
	}
	return accepted, nil
}

// ensureService makes sure dutyboard starts by itself and that what is running is this binary, and
// hands it the requests a person accepted. Answers false when this terminal should run it instead.
func ensureService(u *ui.UI, cfg *state.Config, accepted []string) (bool, error) {
	u.Step("Running on this machine")
	installed, running := service.Installed(), localmcp.Running()

	if running {
		c, err := localmcp.Dial()
		if err != nil {
			return false, err
		}
		theirs := c.Version()
		same := theirs == Version
		restart := !installed
		switch {
		case !installed:
			u.Say("dutyboard is running here, but is not set to start by itself.")
			yes, err := u.Confirm("Start dutyboard by itself — when you log in, or at boot on a server?", true)
			if err != nil {
				c.Close()
				return false, err
			}
			restart = yes
		case !same:
			if theirs == "" {
				theirs = "an older version"
			} else {
				theirs = "v" + strings.TrimPrefix(theirs, "v")
			}
			u.Say("The dutyboard running here is %s; this one is %s.", theirs, Version)
			yes, err := u.Confirm("Restart it on this one?", true)
			if err != nil {
				c.Close()
				return false, err
			}
			restart = yes
		}
		if !restart {
			defer c.Close()
			if err := c.Reload(); err == nil {
				u.OK("dutyboard %s is running, and has picked up any change", c.Version())
			}
			for _, id := range accepted {
				_ = c.Accept(id)
			}
			return true, nil
		}
		c.Close()
	} else if installed {
		u.Say("dutyboard is set to start by itself, and is not running; starting it.")
	} else {
		yes, err := u.Confirm("Start dutyboard by itself — when you log in, or at boot on a server?", true)
		if err != nil || !yes {
			return false, err
		}
	}

	if err := installService(u, cfg); err != nil {
		u.Warn("%v; running here instead", err)
		return false, nil
	}
	handOver(u, accepted)
	return true, nil
}

// handOver gives the requests a person accepted to the dutyboard just started, once it answers.
func handOver(u *ui.UI, accepted []string) {
	if len(accepted) == 0 {
		return
	}
	for deadline := time.Now().Add(20 * time.Second); time.Now().Before(deadline); time.Sleep(500 * time.Millisecond) {
		c, err := localmcp.Dial()
		if err != nil {
			continue
		}
		for _, id := range accepted {
			_ = c.Accept(id)
		}
		c.Close()
		return
	}
	u.Warn("the dutyboard just started did not answer; the setups you accepted wait until you run `dutyboard` again")
}

// showReadiness prints what duties need from this machine, and what to run for what is missing.
func showReadiness(ctx context.Context, u *ui.UI, api *board.Client) {
	me, err := api.Me(ctx)
	if err != nil {
		return
	}
	u.Step("What duties need from this machine")
	rep := readiness.Check(ctx, me.Links, me.Machine.AgentOptions)
	for _, it := range rep.Items {
		if !it.Needed && len(me.Links) > 0 && it.State != readiness.OK {
			continue // nothing here needs it: not worth a warning
		}
		line := it.Label
		if it.Detail != "" {
			line += " — " + it.Detail
		}
		switch it.State {
		case readiness.OK:
			u.OK("%s", line)
		case readiness.Unknown:
			u.Say("? %s", line)
		default:
			if it.Needed {
				u.Warn("%s", line)
			} else {
				u.Say("%s (optional)", line)
			}
			if it.Fix != "" {
				u.Note("    %s", it.Fix)
			}
		}
	}
	if len(me.Links) == 0 {
		u.Note("No board is on this machine yet. Enable at least one installed, signed-in agent on Machines. New boards inherit those choices unless overridden.")
	}
}

// handOff points the person at this machine in the console, where the rest of setting up is.
func handOff(u *ui.UI, cfg *state.Config) {
	if cfg.Console == "" {
		return
	}
	link := strings.TrimRight(cfg.Console, "/") + "/#/machines?setup=" + cfg.MachineID
	u.Step("Finish in your console")
	u.Say("%s", link)
	u.Note("Put boards on this machine there; it shows what this machine still needs, and can fix most of it.")
	openBrowser(link)
}
