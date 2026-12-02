package prompt

import (
	"encoding/base64"
	"encoding/binary"
	"fmt"
	"runtime"
	"strings"
	"unicode/utf16"

	"github.com/altlimit/dutyboard/cli/internal/runner"
	"github.com/altlimit/dutyboard/cli/internal/worktree"
)

// WithSecretsCommand names this executable in the shell the session uses. PowerShell needs
// its call operator to run a quoted path; Git Bash needs forward slashes in Windows paths.
func WithSecretsCommand(exe string) string {
	return withSecretsCommand(exe, runtime.GOOS, worktree.GitBash())
}

func withSecretsCommand(exe, goos, gitBash string) string {
	if goos != "windows" {
		return runner.ShellCommand([]string{exe}) + " with-secrets"
	}
	exe = strings.ReplaceAll(exe, `\`, "/")
	powershell := goos == "windows" && gitBash == ""
	prefix := ""
	if powershell {
		prefix = "& "
	}
	return prefix + shellQuote(exe, powershell) + " with-secrets"
}

func shellQuote(s string, powershell bool) string {
	if powershell {
		return "'" + strings.ReplaceAll(s, "'", "''") + "'"
	}
	return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'"
}

// DeployCommand is the command run after landing, with names only: values are supplied by
// with-secrets to its child process. Windows follows worktree.Shell's Git Bash/PowerShell choice.
func (in Input) DeployCommand() (string, error) {
	return deployCommand(in, runtime.GOOS, worktree.GitBash())
}

func deployCommand(in Input, goos, gitBash string) (string, error) {
	if in.Board.Profile == nil {
		return "", nil
	}
	command := in.Board.Profile.Deploy.Command
	names := in.Board.DeploySecrets()
	if len(names) == 0 {
		return command, nil
	}
	if in.WithSecrets == "" {
		return "", fmt.Errorf("deploy secrets need the with-secrets command")
	}
	shell := "sh -c"
	powershell := goos == "windows" && gitBash == ""
	if powershell {
		// Windows PowerShell's native argument marshalling drops embedded double quotes.
		// EncodedCommand preserves the script across both the session and wrapper processes.
		shell = "powershell -NoProfile -NonInteractive -EncodedCommand"
		var encoded []byte
		for _, unit := range utf16.Encode([]rune(command)) {
			encoded = binary.LittleEndian.AppendUint16(encoded, unit)
		}
		command = base64.StdEncoding.EncodeToString(encoded)
	} else if goos == "windows" {
		shell = shellQuote(strings.ReplaceAll(gitBash, `\`, "/"), false) + " -c"
	}
	return in.WithSecrets + " " + strings.Join(names, " ") + " -- " + shell + " " + shellQuote(command, powershell), nil
}
