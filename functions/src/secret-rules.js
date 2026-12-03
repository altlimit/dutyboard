// The function and console share these lexical rules. The function alone decides whether a name
// is already declared, using the saved profile.
export const BOARD_SECRET_NAME = /^[A-Z][A-Z0-9_]{0,63}$/;

const RESERVED_PREFIXES = ["DUTYBOARD_", "LD_", "DYLD_"];
const RESERVED_NAMES = new Set(["PATH", "HOME", "USER", "SHELL", "PWD", "TMPDIR", "TEMP", "TMP", "IFS", "ENV", "BASH_ENV", "NODE_OPTIONS", "PYTHONPATH"]);

// These names also affect how commands load or where they connect. Older declarations remain
// usable. Keep both reservation tiers in step with cli/internal/board/secrets.go.
const NEW_RESERVED_PREFIXES = ["GIT_CONFIG_"];
const NEW_RESERVED_NAMES = new Set([
  "PERL5OPT", "RUBYOPT", "JAVA_TOOL_OPTIONS", "NODE_PATH", "PYTHONSTARTUP", "PYTHONHOME", "GCONV_PATH", "PROMPT_COMMAND",
  "GIT_SSH_COMMAND", "GIT_ASKPASS",
  "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY",
  "ANTHROPIC_BASE_URL", "ANTHROPIC_BEDROCK_BASE_URL", "ANTHROPIC_BEDROCK_MANTLE_BASE_URL",
  "ANTHROPIC_VERTEX_BASE_URL", "ANTHROPIC_FOUNDRY_BASE_URL",
  "OPENAI_BASE_URL", "AZURE_OPENAI_ENDPOINT", "GOOGLE_GEMINI_BASE_URL", "GOOGLE_VERTEX_BASE_URL",
]);

export function isReservedBoardSecretName(name, existing) {
  if (RESERVED_NAMES.has(name) || RESERVED_PREFIXES.some((prefix) => name.startsWith(prefix))) return true;
  return !existing && (NEW_RESERVED_NAMES.has(name) || NEW_RESERVED_PREFIXES.some((prefix) => name.startsWith(prefix)));
}

// How the credentials boards use begin: OpenAI, GitHub, Slack, altengine and DutyBoard's own keys.
const CREDENTIAL_PREFIXES = ["sk-", "ghp_", "github_pat_", "xoxb-", "xoxp-", "ak_", "db_", "dbm_"];

export const startsLikeCredential = (text) => CREDENTIAL_PREFIXES.some((prefix) => text.startsWith(prefix));

export function holdsCredential(text) {
  return text.split(/[^A-Za-z0-9_-]+/).some((word) => {
    const prefix = CREDENTIAL_PREFIXES.find((p) => word.startsWith(p));
    if (!prefix) return false;
    const suffix = word.slice(prefix.length);
    if (suffix.length < 8) return false;
    // db_ and ak_ also start ordinary identifiers. Eight-character suffixes with a digit still
    // look like credentials, as do longer base64url strings (DutyBoard issues 32-character suffixes).
    if (prefix === "db_" || prefix === "ak_") return /[0-9]/.test(suffix) || suffix.length >= 32;
    return true;
  });
}
