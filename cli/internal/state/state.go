// Package state is what the program keeps on this machine: where its folders are, its config, and
// its credentials.
//
//	~/.dutyboard/                    %LOCALAPPDATA%\DutyBoard on Windows; DUTYBOARD_HOME overrides
//	  config.json                    which DutyBoard, this machine's identity, limits
//	  credentials.json               only when the OS keyring is unavailable (0600)
//	  secrets.json                   the names of the board secrets kept here, never a value (0600)
//	  workspaces.json                linked folders
//	  tools/  logs/  run/  cache/
//	  worktrees/                     where duties' worktrees were made before they moved to the
//	                                 projects root; what is left of them moves there when it can
//
// No session the daemon starts is told where this folder is, nor works inside it (localmcp.BridgeEnv).
package state

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
)

// Home is the program's own folder.
func Home() string {
	if h := os.Getenv("DUTYBOARD_HOME"); h != "" {
		return h
	}
	return defaultHome()
}

// IsDefaultHome reports whether Home is where the program keeps its things when nobody says
// otherwise — true too when $DUTYBOARD_HOME is set and names that same folder, as a service's is.
func IsDefaultHome() bool { return samePath(Home(), defaultHome()) }

// samePath compares two folders as the filesystem would: cleaned, absolute, and without regard to
// case on Windows.
func samePath(a, b string) bool { return canonical(a) == canonical(b) }

// InHome reports whether p is Home or a path inside it, compared as samePath compares.
func InHome(p string) bool {
	rel, err := filepath.Rel(canonical(Home()), canonical(p))
	return err == nil && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator))
}

func canonical(p string) string {
	if abs, err := filepath.Abs(p); err == nil {
		p = abs
	}
	p = filepath.Clean(p)
	if runtime.GOOS == "windows" {
		p = strings.ToLower(p)
	}
	return p
}

// defaultHome is Home with nothing in the environment naming one.
func defaultHome() string {
	if runtime.GOOS == "windows" {
		if d := os.Getenv("LOCALAPPDATA"); d != "" {
			return filepath.Join(d, "DutyBoard")
		}
	}
	h, err := os.UserHomeDir()
	if err != nil {
		return ".dutyboard"
	}
	return filepath.Join(h, ".dutyboard")
}

// Path joins parts under Home.
func Path(parts ...string) string { return filepath.Join(append([]string{Home()}, parts...)...) }

// Config is config.json.
type Config struct {
	// Server is the DutyBoard function this machine is paired with, e.g.
	// https://k3x9-fn.altengine.app/board.
	Server string `json:"server,omitempty"`
	// Console is where people approve pairings and file duties.
	Console string `json:"console,omitempty"`
	// Altengine is the API origin the deployment lives on, kept for upgrades.
	Altengine string `json:"altengine,omitempty"`
	// Instances names the deployment's instances, by service, kept for upgrades.
	Instances map[string]string `json:"instances,omitempty"`
	// AltengineSignedIn says the altengine key kept on this machine came from "Sign in with
	// altengine": it reaches only instances whose names start with `dutyboard`.
	AltengineSignedIn bool `json:"altengine_signed_in,omitempty"`

	MachineID   string `json:"machine_id,omitempty"`
	MachineName string `json:"machine_name,omitempty"`
	AgentPrefix string `json:"agent_prefix,omitempty"`

	// ProjectsRoot is the only folder a setup requested from the console may clone into.
	ProjectsRoot string `json:"projects_root,omitempty"`

	// ToolPath are folders the tools installed from the console put their commands in — ~/.local/bin
	// for Claude Code, the tools folder for the GitHub CLI. The daemon puts them on its PATH, and so on
	// every session's: a service's PATH is the one it was installed with.
	ToolPath []string `json:"tool_path,omitempty"`

	// Sandbox is whether sessions are kept from writing outside their own folders: "on", "off", or ""
	// for the default (Sandboxed). Set with `dutyboard --sandbox`; read at each session's start.
	Sandbox string `json:"sandbox,omitempty"`
	// SandboxWrite are more paths a sandboxed session may write, for a toolchain kept outside the usual
	// places; "~/" is the home folder. Edited by hand.
	SandboxWrite []string `json:"sandbox_write,omitempty"`
}

// Sandbox settings.
const (
	SandboxOn  = "on"
	SandboxOff = "off"
)

// Sandboxed reports whether sessions on this machine are to be sandboxed. Off unless turned on, until
// it has been run on real boards (docs/design/session-sandbox.md); turning the default on is here.
func (c *Config) Sandboxed() bool { return c.Sandbox == SandboxOn }

// AddToolPath records dir in ToolPath, once.
func (c *Config) AddToolPath(dir string) bool {
	for _, d := range c.ToolPath {
		if d == dir {
			return false
		}
	}
	c.ToolPath = append(c.ToolPath, dir)
	return true
}

// LoadConfig reads config.json; a missing file is an empty config.
func LoadConfig() (*Config, error) {
	var c Config
	err := readJSON(Path("config.json"), &c)
	if errors.Is(err, os.ErrNotExist) {
		return &c, nil
	}
	return &c, err
}

// Save writes config.json.
func (c *Config) Save() error { return WriteJSON(Path("config.json"), c, 0o600) }

func readJSON(p string, out any) error {
	b, err := os.ReadFile(p)
	if err != nil {
		return err
	}
	return json.Unmarshal(b, out)
}

// WriteJSON writes v to p atomically: a crash mid-write leaves the old file, never half of a new one.
func WriteJSON(p string, v any, mode os.FileMode) error {
	return writeJSON(p, v, mode, false)
}

func writeJSON(p string, v any, mode os.FileMode, durable bool) error {
	if err := os.MkdirAll(filepath.Dir(p), 0o700); err != nil {
		return err
	}
	b, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		return err
	}
	tmp, err := os.CreateTemp(filepath.Dir(p), "."+filepath.Base(p)+".*")
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name())
	if _, err := tmp.Write(append(b, '\n')); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Chmod(mode); err != nil && runtime.GOOS != "windows" {
		tmp.Close()
		return err
	}
	if durable {
		if err := tmp.Sync(); err != nil {
			return errors.Join(err, tmp.Close())
		}
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if durable {
		return replaceDurable(tmp.Name(), p)
	}
	return os.Rename(tmp.Name(), p)
}
