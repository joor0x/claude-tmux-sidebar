// How each built-in CLI is launched: the argument composers the agent table points at.

const { cfg } = require('./config');
const { shellQuote } = require('./util');
const { ensureOpencodePlugin, ensurePiExtension, ensureStateHookAssets } = require('./integrations');

function claudeLaunchArgs() {
  const configured = (cfg().get('claudeArgs') || '').trim();
  const parts = configured ? [configured] : [];
  if (cfg().get('stateHooks') !== false && !/(?:^|\s)--settings\b/.test(configured)) {
    const paths = ensureStateHookAssets();
    if (paths) parts.push(`--settings ${shellQuote(paths.settings)}`);
  }
  return parts.join(' ');
}

const CODEX_CLAUDE_RULES = [
  'Before doing any work, recursively discover and read every Markdown file under the workspace .claude directory.',
  'Treat those Markdown files as the canonical project instructions and respect any path-specific scopes they declare.',
  'Do not follow symlinks while discovering them, and ignore non-Markdown files such as settings, hooks, caches, databases, and credentials.',
  'Skip the .claude/tmux-agents directory during this discovery; it holds transient TmuxAgents coordination files to read only when a prompt names one explicitly.',
  'Re-read the relevant .claude Markdown files when they change.',
].join(' ');

// A TOML basic string, for values that travel inside a `-c key=<toml>` override.
function tomlString(value) {
  return `"${String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

// Codex 0.147+ ships a Claude-shaped lifecycle hook system. Verified against
// the CLI itself: the events are PreToolUse, PermissionRequest, PostToolUse,
// PreCompact, PostCompact, SessionStart, SessionEnd, UserPromptSubmit,
// SubagentStart, SubagentStop and Stop, and `codex exec` prints "hook: <Event>"
// as each one runs. This replaces the notify program as Codex's state source:
// notify could only ever say `done`, so `working` and `needs-input` were left
// to the screen heuristics. PermissionRequest in particular is real approval
// detection instead of a guess at a prompt's wording.
//
// They are passed per launch with -c, never written into the user's
// config.toml — the same containment as the notify program before them.
//
// Codex asks ONCE to trust a hook command set, recording a sha256 in
// config.toml (`[hooks.state]`); until then the pane shows "N hooks need review
// before they can run" and they stay inactive. The command strings below are
// stable, so that question is asked once per machine — but changing this list
// changes the hashes, so a future edit here costs the user one more `t`.
// notify is kept alongside: if the trust prompt is declined, `done` still works.
const CODEX_HOOKS = [
  // register: record the conversation id without claiming the session finished.
  { event: 'SessionStart', state: 'register', matcher: 'startup|resume|clear' },
  { event: 'UserPromptSubmit', state: 'working', matcher: null },
  { event: 'PreToolUse', state: 'working', matcher: '*' },
  { event: 'PostToolUse', state: 'working', matcher: '*' },
  { event: 'PermissionRequest', state: 'needs-input', matcher: '*' },
  { event: 'Stop', state: 'done', matcher: null },
];

function codexHookArgs(script) {
  return CODEX_HOOKS.map(({ event, state, matcher }) => {
    const hook = `{type="command",command=${tomlString(`${shellQuote(script)} ${state}`)}}`;
    const group = matcher ? `{matcher=${tomlString(matcher)},hooks=[${hook}]}` : `{hooks=[${hook}]}`;
    return `-c ${shellQuote(`hooks.${event}=[${group}]`)}`;
  });
}

function codexLaunchArgs() {
  const configured = (cfg().get('codexArgs') || '').trim();
  const parts = configured ? [configured] : [];
  if (cfg().get('codexFullAccess')) {
    const hasPermissionOverride = /(?:^|\s)(?:--dangerously-bypass-approvals-and-sandbox|--yolo|--sandbox|-s\s|--ask-for-approval|-a\s)/.test(configured);
    if (!hasPermissionOverride) parts.push('--dangerously-bypass-approvals-and-sandbox');
  }
  const hasDeveloperOverride = codexArgsHaveDeveloperOverride(configured);
  if (cfg().get('codexReadClaudeRules') && !hasDeveloperOverride) {
    const value = `developer_instructions=${JSON.stringify(CODEX_CLAUDE_RULES)}`;
    parts.push(`-c ${shellQuote(value)}`);
  }
  if (cfg().get('stateHooks') !== false && !/notify\s*=/.test(configured)) {
    const paths = ensureStateHookAssets();
    if (paths) {
      parts.push(`-c ${shellQuote(`notify=${JSON.stringify([paths.script, 'done'])}`)}`);
      // An explicit hooks override in codexArgs wins outright: never fight the
      // user's own hook configuration.
      if (cfg().get('codexHooks') !== false && !/(?:^|\s)-c\s+\S*hooks\./.test(configured)) {
        parts.push(...codexHookArgs(paths.script));
      }
    }
  }
  return parts.join(' ');
}

function codexArgsHaveDeveloperOverride(configured = (cfg().get('codexArgs') || '')) {
  return /(?:^|\s)(?:-c|--config)\s+[^\n]*developer_instructions\s*=/.test(configured);
}

// Antigravity exposes no hook/notify mechanism, so its state stays on the
// frame-diff heuristic (the documented fallback) and its args pass through
// verbatim — permissions are whatever the user configured.
function antigravityLaunchArgs() {
  return (cfg().get('antigravityArgs') || '').trim();
}

function devinLaunchArgs() {
  return (cfg().get('devinArgs') || '').trim();
}

// OpenCode takes no hook flag: its integration is a plugin file, installed
// on demand right before launch.
function opencodeLaunchArgs() {
  if (cfg().get('stateHooks') !== false) ensureOpencodePlugin();
  return (cfg().get('opencodeArgs') || '').trim();
}

// Same shape for pi, whose integration is an extension file.
function piLaunchArgs() {
  if (cfg().get('stateHooks') !== false) ensurePiExtension();
  return (cfg().get('piArgs') || '').trim();
}

module.exports = {
  claudeLaunchArgs, CODEX_CLAUDE_RULES, tomlString, codexHookArgs, codexLaunchArgs,
  codexArgsHaveDeveloperOverride, antigravityLaunchArgs, devinLaunchArgs, opencodeLaunchArgs,
  piLaunchArgs,
};
