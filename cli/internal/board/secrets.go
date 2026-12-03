package board

import (
	"fmt"
	"regexp"
	"strings"
	"unicode/utf8"

	"github.com/altlimit/dutyboard/cli/internal/redact"
)

// How a session is given a board secret: the value in an environment variable, or the path of a
// private file holding it.
const (
	SecretEnv  = "env"
	SecretFile = "file"
)

// The ceilings keep values within what a keyring can hold.
const (
	MaxEnvSecretChars  = 8192
	MaxFileSecretChars = 16384
)

// BoardSecret is a credential a board names: what it is called and what it is for, never its value.
// Each machine that works the board keeps the value itself (docs/design/board-secrets.md).
type BoardSecret struct {
	Name string `json:"name"`
	// As is SecretEnv or SecretFile; empty is SecretEnv.
	As   string `json:"as"`
	Note string `json:"note"`
}

var secretName = regexp.MustCompile(`^[A-Z][A-Z0-9_]{0,63}$`)

type secretNameUse int

const (
	secretNameForbidden secretNameUse = iota
	secretNameExisting
	secretNameUnrestricted
)

// Secret names can affect how a command loads or where it connects. Keep both reservation tiers
// in step with functions/src/secret-rules.js. The function enforces the new-declaration tier against
// its saved profile. This machine consumes declarations that the board has already accepted.
var (
	reservedSecretNames = map[string]bool{
		"PATH": true, "HOME": true, "USER": true, "SHELL": true, "PWD": true, "TMPDIR": true, "TEMP": true,
		"TMP": true, "IFS": true, "ENV": true, "BASH_ENV": true, "NODE_OPTIONS": true, "PYTHONPATH": true,
	}
	reservedSecretPrefixes = []string{"DUTYBOARD_", "LD_", "DYLD_"}
	newReservedSecretNames = map[string]bool{
		"PERL5OPT": true, "RUBYOPT": true, "JAVA_TOOL_OPTIONS": true, "NODE_PATH": true,
		"PYTHONSTARTUP": true, "PYTHONHOME": true, "GCONV_PATH": true, "PROMPT_COMMAND": true,
		"GIT_SSH_COMMAND": true, "GIT_ASKPASS": true,
		"HTTP_PROXY": true, "HTTPS_PROXY": true, "ALL_PROXY": true, "NO_PROXY": true,
		"ANTHROPIC_BASE_URL": true, "ANTHROPIC_BEDROCK_BASE_URL": true, "ANTHROPIC_BEDROCK_MANTLE_BASE_URL": true,
		"ANTHROPIC_VERTEX_BASE_URL": true, "ANTHROPIC_FOUNDRY_BASE_URL": true,
		"OPENAI_BASE_URL": true, "AZURE_OPENAI_ENDPOINT": true, "GOOGLE_GEMINI_BASE_URL": true, "GOOGLE_VERTEX_BASE_URL": true,
	}
)

func allowedSecretNameUse(name string) secretNameUse {
	if !secretName.MatchString(name) || reservedSecretNames[name] {
		return secretNameForbidden
	}
	for _, p := range reservedSecretPrefixes {
		if strings.HasPrefix(name, p) {
			return secretNameForbidden
		}
	}
	if newReservedSecretNames[name] || strings.HasPrefix(name, "GIT_CONFIG_") {
		return secretNameExisting
	}
	return secretNameUnrestricted
}

// ValidSecretName reports whether a saved board secret name can be used on this machine.
func ValidSecretName(name string) bool {
	return allowedSecretNameUse(name) != secretNameForbidden
}

// DeclaredSecrets are the secrets the board names that this machine will keep a value for: each name
// once, valid, and of a kind this dutyboard knows how to give a session. None for a board whose profile
// did not come, or one from before board secrets.
func (v BoardView) DeclaredSecrets() []BoardSecret {
	if v.Profile == nil {
		return nil
	}
	var out []BoardSecret
	seen := map[string]bool{}
	for _, s := range v.Profile.Secrets {
		if s.As == "" {
			s.As = SecretEnv
		}
		if seen[s.Name] || !ValidSecretName(s.Name) || (s.As != SecretEnv && s.As != SecretFile) {
			continue
		}
		seen[s.Name] = true
		out = append(out, s)
	}
	return out
}

// DeploySecrets keeps the deploy's names in order, once each, and only while the board still
// declares them. Old profiles may retain names that have since been removed.
func (v BoardView) DeploySecrets() []string {
	declared := map[string]bool{}
	for _, s := range v.DeclaredSecrets() {
		declared[s.Name] = true
	}
	var out []string
	if v.Profile == nil {
		return out
	}
	for _, name := range v.Profile.Deploy.Secrets {
		if declared[name] {
			out = append(out, name)
			delete(declared, name)
		}
	}
	return out
}

// Kind says how a session is given the secret, in words for a person.
func (s BoardSecret) Kind() string {
	if s.As == SecretFile {
		return "file"
	}
	return "environment variable"
}

// CheckValue says why value cannot be kept for this secret, or nil when it can. It never repeats the
// value: what it says goes to logs and back to the console.
func (s BoardSecret) CheckValue(value string) error {
	n := utf8.RuneCountInString(value)
	switch {
	case n == 0:
		return fmt.Errorf("%s is empty", s.Name)
	case !utf8.ValidString(value):
		// Where there is no keyring it is kept in a JSON file, which would quietly change such bytes.
		return fmt.Errorf("%s is not text — encode a binary file first, as base64 for instance", s.Name)
	case strings.ContainsRune(value, 0):
		// Shell command substitution can drop these bytes from a file it reads.
		return fmt.Errorf("remove NUL characters from %s", s.Name)
	case utf8.RuneCountInString(strings.TrimSpace(value)) < redact.MinChars:
		return fmt.Errorf("%s is shorter than %d characters after trimming surrounding whitespace", s.Name, redact.MinChars)
	case s.As == SecretFile && n > MaxFileSecretChars:
		return fmt.Errorf("%s is longer than %d characters", s.Name, MaxFileSecretChars)
	case s.As != SecretFile && (n > MaxEnvSecretChars || strings.ContainsAny(value, "\r\n")):
		return fmt.Errorf("%s must be one line of at most %d characters — a value of several lines needs the secret to be a file", s.Name, MaxEnvSecretChars)
	}
	return nil
}
