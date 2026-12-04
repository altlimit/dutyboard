package prompt

import (
	"strings"
	"testing"

	"github.com/altlimit/dutyboard/cli/internal/board"
)

// A delivery child is told it never deploys, and is given no way to: no deploy command, no deploy
// targets, no deploy check and no with-secrets deploy. Its parent is told how to deliver in pieces,
// and, back from its children, what they did.
func TestDeliveryPrompts(t *testing.T) {
	for _, method := range []string{"altengine", "command", "ci"} {
		p := &board.Profile{TestCommand: "make test"}
		p.Deploy = board.Deploy{Method: method, Command: "./deploy.sh", Workflow: "deploy.yml", CheckAfter: true, CheckNote: "open the page",
			AltengineTargets: []board.AltengineTarget{{Kind: "static", Instance: "cadence"}}}
		in := Input{
			Duty:  board.Duty{ID: "duty_01CHILD", Title: "A piece", Kind: "work", DeliveryParentID: "duty_01ROOT"},
			Board: board.BoardView{Profile: p}, Branch: "duty/duty_01CHILD", Worktree: "/w", Mode: "push",
			Secrets: []Secret{{Name: "API_KEY", Set: true}}, WithSecrets: "dutyboard with-secrets",
		}
		sys, err := System(in)
		if err != nil {
			t.Fatal(err)
		}
		for _, banned := range []string{"Deploy only if", "./deploy.sh\n", "altengine_deploy_static", "After that deploy succeeds", "the daemon watches CI after your work lands", "waits for its deploy", "Delivering in pieces"} {
			if strings.Contains(sys, banned) {
				t.Errorf("%s: a delivery child's prompt says %q", method, banned)
			}
		}
		for _, want := range []string{DeliveryGuidance, "duty_01ROOT", `destination: "parent"`, "never use a secret to deploy", "only its parent delivers"} {
			if !strings.Contains(sys, want) {
				t.Errorf("%s: a delivery child's prompt is missing %q", method, want)
			}
		}
		in.Duty = board.Duty{ID: "duty_01ROOT", Title: "The whole", Kind: "work"}
		in.Branch = "duty/duty_01ROOT"
		sys, _ = System(in)
		wants := []string{"Delivering in pieces", `delivery_parent_id: "duty_01ROOT"`, "duty_wait_children", DeliveryGuidance}
		if method != "ci" {
			wants = append(wants, "Deploy only if")
		} else {
			wants = append(wants, "the daemon watches CI after your work lands")
		}
		for _, want := range wants {
			if !strings.Contains(sys, want) {
				t.Errorf("%s: a parent's prompt is missing %q", method, want)
			}
		}
	}

	in := Input{Duty: board.Duty{ID: "duty_01ROOT", Title: "The whole", Kind: "work"}, Board: board.BoardView{Profile: &board.Profile{}}, Resuming: true,
		Delivery: &Delivery{Children: []DeliveryChild{
			{ID: "duty_01A", Title: "Piece A", Status: "done", State: "integrated"},
			{ID: "duty_01B", Title: "Piece B", Status: "failed", State: "excluded", Reason: "not needed"},
		}, Imported: []string{"main", "tools"}}}
	task, err := Duty(in)
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"Every delivery child of this duty has finished", "`duty_01A` Piece A — done, contribution integrated", "excluded (not needed)", "merged into this worktree (main, tools)", "lands it once", DeliveryGuidance} {
		if !strings.Contains(task, want) {
			t.Errorf("a resumed parent's task is missing %q:\n%s", want, task)
		}
	}
	in.Delivery.Problem = "conflicts in app.txt"
	if task, _ := Duty(in); !strings.Contains(task, "Merging their combined work into this worktree stopped: conflicts in app.txt") {
		t.Errorf("a resumed parent is not told its merge stopped:\n%s", task)
	}
	// Back after its landing (a restart under it): told it landed, not to review a merge.
	in.Delivery = &Delivery{Phase: "delivered", Children: in.Delivery.Children}
	task, _ = Duty(in)
	if !strings.Contains(task, "Every delivery child of this duty has finished") || !strings.Contains(task, "has already landed") || strings.Contains(task, "merged into this worktree") || strings.Contains(task, "Review the combined work") {
		t.Errorf("a parent whose group was delivered is not told so:\n%s", task)
	}
	in.Delivery.Phase = "sealed"
	if task, _ := Duty(in); !strings.Contains(task, "sealed and being landed") || strings.Contains(task, "Review the combined work") {
		t.Errorf("a parent whose group is sealed is not told so:\n%s", task)
	}
}
