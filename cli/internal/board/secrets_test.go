package board

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"strings"
	"testing"
	"time"
)

const secretPolicyFixture = "testdata/secret-policy.json"

func TestSecretNamePolicy(t *testing.T) {
	var fixture struct {
		Names map[string][]string
	}
	raw, err := os.ReadFile(secretPolicyFixture)
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(raw, &fixture); err != nil {
		t.Fatal(err)
	}
	for label, want := range map[string]secretNameUse{
		"unrestricted":  secretNameUnrestricted,
		"existing_only": secretNameExisting,
		"forbidden":     secretNameForbidden,
	} {
		if len(fixture.Names[label]) == 0 {
			t.Fatalf("missing %s cases", label)
		}
		for _, name := range fixture.Names[label] {
			t.Run(name, func(t *testing.T) {
				if got := allowedSecretNameUse(name); got != want {
					t.Errorf("name policy = %v, want %v", got, want)
				}
				v := BoardView{Profile: &Profile{Secrets: []BoardSecret{{Name: name}}}}
				if got := len(v.DeclaredSecrets()) > 0; got != (want != secretNameForbidden) {
					t.Errorf("kept a saved declaration = %v", got)
				}
			})
		}
	}
}

func TestSecretNotesFromProfile(t *testing.T) {
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("Node is needed to run the function's profile validator")
	}
	// Go receives saved profiles. Run the function's validator to get the accepted profiles
	// and exercise what the daemon reads, without duplicating the note heuristic in Go.
	const script = `
import { readFileSync } from "node:fs";
import { mergeProfile } from "../../../functions/src/profile.js";
const { notes } = JSON.parse(readFileSync(process.argv[1], "utf8"));
const results = notes.map(({ text, accept }) => {
  try {
    return { text, accept, profile: mergeProfile(null, { secrets: [{ name: "DB_PASSWORD", note: text }] }) };
  } catch (err) {
    if (err.status !== 400 || !err.message.includes("looks like it holds a credential")) throw err;
    return { text, accept };
  }
});
process.stdout.write(JSON.stringify(results));
`
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, node, "--input-type=module", "-e", script, secretPolicyFixture).CombinedOutput()
	if err != nil {
		t.Fatalf("function profile validator: %v\n%s", err, out)
	}
	var results []struct {
		BoardView
		Text   string
		Accept bool
	}
	if err := json.Unmarshal(out, &results); err != nil {
		t.Fatal(err)
	}
	if len(results) == 0 {
		t.Fatal("missing note cases")
	}
	for _, result := range results {
		secrets := result.DeclaredSecrets()
		if (len(secrets) == 1) != result.Accept {
			t.Errorf("accepted %q = %v, want %v", result.Text, len(secrets) == 1, result.Accept)
		} else if result.Accept && secrets[0].Note != result.Text {
			t.Errorf("saved note = %q, want %q", secrets[0].Note, result.Text)
		}
	}
}

func TestDeclaredSecretsKeepsOnlyWhatAMachineMayHold(t *testing.T) {
	v := BoardView{ProjectID: "shop", Profile: &Profile{Secrets: []BoardSecret{
		{Name: "NPM_TOKEN"},
		{Name: "SIGNING_KEY", As: SecretFile, Note: "the release key"},
		{Name: "NPM_TOKEN", As: SecretFile}, // a second of the same name
		{Name: "PATH"},
		{Name: "LD_PRELOAD"},
		{Name: "DUTYBOARD_RUN_TOKEN"},
		{Name: "lower_case"},
		{Name: "SOCKET", As: "socket"}, // a kind this dutyboard cannot give
	}}}
	got := v.DeclaredSecrets()
	want := []BoardSecret{{Name: "NPM_TOKEN", As: SecretEnv}, {Name: "SIGNING_KEY", As: SecretFile, Note: "the release key"}}
	if len(got) != len(want) || got[0] != want[0] || got[1] != want[1] {
		t.Fatalf("DeclaredSecrets = %+v, want %+v", got, want)
	}
	if (BoardView{ProjectID: "gone"}).DeclaredSecrets() != nil {
		t.Fatal("a board with no profile declared secrets")
	}
}

func TestAProfileFromBeforeBoardSecretsDeclaresNone(t *testing.T) {
	var v BoardView
	if err := json.Unmarshal([]byte(`{"project_id":"shop","profile":{"repo_url":"git@example.com:shop.git","mcp_servers":[]}}`), &v); err != nil {
		t.Fatal(err)
	}
	if got := v.DeclaredSecrets(); len(got) != 0 {
		t.Fatalf("an old profile declared %+v", got)
	}
}

func TestCheckValueRefusesWhatCannotBeKeptWithoutRepeatingIt(t *testing.T) {
	env := BoardSecret{Name: "API_KEY", As: SecretEnv}
	file := BoardSecret{Name: "CERT", As: SecretFile}
	for _, c := range []struct {
		name  string
		s     BoardSecret
		value string
		want  string // "" is accepted
	}{
		{"empty", env, "", "is empty"},
		{"short", env, "abc1234", "shorter than 8"},
		{"padded short env", env, " abc1234 ", "shorter than 8"},
		{"padded short file", file, "abc1234\n", "shorter than 8"},
		{"padded short Unicode file", file, "\u0085é123456\u00a0", "shorter than 8"},
		{"whitespace only", file, " \t\r\n \t\r\n", "shorter than 8"},
		{"minimum file with newline", file, "abcd1234\n", ""},
		{"the floor", env, "abcd1234", ""},
		{"the env ceiling", env, strings.Repeat("k", MaxEnvSecretChars), ""},
		{"over the env ceiling", env, strings.Repeat("k", MaxEnvSecretChars+1), "one line of at most 8192"},
		{"several lines in env", env, "line-one-x\nline-two-y", "one line"},
		{"a carriage return in env", env, "token-abc\r", "one line"},
		{"a NUL in env", env, "token\x00abc", "NUL"},
		{"a NUL in a file", file, "abc1234\x00\n", "NUL"},
		{"several lines in a file", file, "-----BEGIN-----\nabc\n-----END-----\n", ""},
		{"the file ceiling", file, strings.Repeat("f", MaxFileSecretChars), ""},
		{"over the file ceiling", file, strings.Repeat("f", MaxFileSecretChars+1), "longer than 16384"},
		{"whitespace counts toward the file ceiling", file, strings.Repeat("f", MaxFileSecretChars) + "\n", "longer than 16384"},
		{"characters, not bytes", env, strings.Repeat("é", MaxEnvSecretChars), ""},
		{"not text", file, "binary\xff\xfe\x00data", "not text"},
	} {
		err := c.s.CheckValue(c.value)
		switch {
		case c.want == "" && err != nil:
			t.Errorf("%s: refused: %v", c.name, err)
		case c.want != "" && (err == nil || !strings.Contains(err.Error(), c.want)):
			t.Errorf("%s: err = %v, want it to say %q", c.name, err, c.want)
		case err != nil && len(c.value) > 0 && strings.Contains(err.Error(), c.value):
			t.Errorf("%s: the refusal repeats the value: %v", c.name, err)
		}
	}
}

func TestDeploySecretsFromProfile(t *testing.T) {
	var v BoardView
	if err := json.Unmarshal([]byte(`{"profile":{"deploy":{"method":"command","command":"npm run deploy","check_after":true,"check_note":"Check the version","secrets":["REMOVED","CERT","API_KEY","CERT","PATH","SOCKET"]},"secrets":[{"name":"API_KEY"},{"name":"CERT","as":"file"},{"name":"PATH"},{"name":"SOCKET","as":"socket"}]}}`), &v); err != nil {
		t.Fatal(err)
	}
	if got := strings.Join(v.DeploySecrets(), ","); got != "CERT,API_KEY" {
		t.Fatalf("deploy secrets = %q", got)
	}
	if !v.Profile.Deploy.CheckAfter || v.Profile.Deploy.CheckNote != "Check the version" {
		t.Fatal("lost deploy check fields")
	}
	if (BoardView{}).DeploySecrets() != nil {
		t.Fatal("missing profile has deploy secrets")
	}
	v.Profile.Secrets = nil
	if len(v.DeploySecrets()) != 0 {
		t.Fatal("removed declarations still given")
	}
}
