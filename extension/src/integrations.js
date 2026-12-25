// Files TmuxAgents installs for the agents: state hooks, the OpenCode plugin, the pi extension,
// the tmux-agents skill.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { EXTENSION_ROOT, cfg } = require('./config');
const { shellQuote, expandHome } = require('./util');

// ---- ground-truth agent state ------------------------------------------------
// Claude Code lifecycle hooks and Codex's notify program run a one-line script
// that stamps the agent's true state into tmux pane options; the presence loop
// already reads pane options every ~900ms, so the read-back is free and the
// frame-diff heuristic becomes a fallback instead of the only signal.
let stateHookDir = null; // set in activate() from globalStorageUri

function setStateHookDir(dir) {
  stateHookDir = dir || null;
}

// One script serves every hook of both CLIs. $1 is the state to stamp, or the
// literal "register", which records the conversation id WITHOUT touching the
// state — a session that has just started is not "finished", and stamping done
// there would raise a completion badge on an agent that has done nothing.
const STATE_HOOK_SCRIPT = `#!/bin/sh
# TmuxAgents: stamp agent state into tmux pane options. Generated file - do not edit.
[ -n "$TMUX_PANE" ] || exit 0
state="$1"
tool=""
session=""
# Claude and Codex both deliver the hook payload as JSON on stdin. Read it ONCE
# (bounded) and pull both fields from the copy: a second read would find the
# pipe already drained. A hook with no payload simply leaves them empty. 24k
# leaves room for Stop's background_tasks list; a truncated read just leaves
# fields empty, which is the same behaviour as no payload at all.
if [ ! -t 0 ]; then
  payload=$(head -c 24000 2>/dev/null)
  tool=$(printf '%s' "$payload" | sed -n 's/.*"tool_name"[[:space:]]*:[[:space:]]*"\\([^"]\\{1,40\\}\\)".*/\\1/p' | head -n 1)
  session=$(printf '%s' "$payload" | sed -n 's/.*"session_id"[[:space:]]*:[[:space:]]*"\\([^"]\\{1,64\\}\\)".*/\\1/p' | head -n 1)
fi
[ -n "$session" ] && tmux set-option -p -t "$TMUX_PANE" @tmux_agents_session_id "$session" 2>/dev/null
if [ "$state" != "register" ]; then
  # A turn end is not "done" while background tasks still run. Claude Code
  # puts the live list into background_tasks on Stop and SubagentStop; when
  # the field is absent the claimed state stands. Monitor tasks run for good,
  # so they never count. tr splits the array into one object per line, the
  # greps keep running non-monitor entries.
  if [ "$state" = "done" ] && [ -n "$payload" ]; then
    running=$(printf '%s' "$payload" | sed -n 's/.*"background_tasks"[[:space:]]*:[[:space:]]*\\[\\([^]]*\\)\\].*/\\1/p' \\
      | tr '{' '\\n' \\
      | grep '"status"[[:space:]]*:[[:space:]]*"running"' \\
      | grep -v '"type"[[:space:]]*:[[:space:]]*"monitor"' \\
      | wc -l | tr -d ' ')
    if [ "\${running:-0}" -gt 0 ] 2>/dev/null; then state="working"; fi
  fi
  tmux set-option -p -t "$TMUX_PANE" @tmux_agents_state "$state" 2>/dev/null
  tmux set-option -p -t "$TMUX_PANE" @tmux_agents_tool "$tool" 2>/dev/null
fi
exit 0
`;

// Claude's usage limits only reach the status line payload, so the bars in the
// footer need a status line installed. Ours is a pure sink: it stashes the JSON
// and prints nothing, and it is only added to the generated settings when the
// user's own settings do not already define a status line (theirs would win
// otherwise, and hijacking a configured one is worse than no bars).
const STATUSLINE_SCRIPT = `#!/bin/sh
# TmuxAgents: stash Claude Code's status line payload for the usage-limit bars.
# Generated file - do not edit. Prints nothing on purpose.
umask 077
cat > "$(dirname "$0")/claude-statusline.json" 2>/dev/null || true
printf ''
`;

function userHasClaudeStatusline(home = os.homedir()) {
  for (const name of ['settings.json', 'settings.local.json']) {
    try {
      const file = path.join(home, '.claude', name);
      if (fs.existsSync(file) && JSON.parse(fs.readFileSync(file, 'utf8'))?.statusLine) return true;
    } catch { /* unreadable or non-JSON settings: do not guess */ }
  }
  return false;
}

// OpenCode has no hook flag, but it does load plugins from its config dir, and
// its plugin API emits exactly the lifecycle events we need. The plugin is the
// only asset TmuxAgents writes into another tool's user config, so it is inert by
// default: it acts only when TMUX_AGENTS=1 is present, which we set on the launch
// command. An opencode you start yourself is never touched.
const OPENCODE_PLUGIN = `// TmuxAgents: report OpenCode lifecycle state into tmux pane options.
// Generated file - do not edit. Remove it with the TmuxAgents
// "Remove agent integrations" command, or just delete this file.
const PANE = process.env.TMUX_PANE || '';
const OWNED = process.env.TMUX_AGENTS === '1';

async function run(args) {
  try {
    const { execFile } = await import('node:child_process');
    await new Promise((resolve) => execFile('tmux', args, () => resolve()));
  } catch { /* no tmux here: TmuxAgents falls back to screen detection */ }
}

// Writes are serialized: each one is its own tmux process, and an out-of-order
// pair would leave the tab showing the older state.
let writes = Promise.resolve();
let reportedState = '';
let reportedTool = '';

function write(state, tool) {
  writes = writes.then(async () => {
    await run(['set-option', '-p', '-t', PANE, '@tmux_agents_state', state]);
    await run(['set-option', '-p', '-t', PANE, '@tmux_agents_tool', tool || '']);
  }, () => {});
  return writes;
}

// opencode runs subagents as CHILD SESSIONS that emit their own idle events, so
// reporting the first idle would mark the whole pane done while the parent is
// still working. Every session's status is tracked and only the AGGREGATE is
// reported: anything waiting wins, then anything working, otherwise done.
const statusBySession = new Map();
const acceptWorking = new Map();
const deletedSessions = new Set();
let lastTool = '';

function aggregate() {
  const all = [...statusBySession.values()];
  if (all.includes('needs-input')) return 'needs-input';
  if (all.includes('working')) return 'working';
  return 'done';
}

async function report(tool) {
  if (tool !== undefined) lastTool = tool;
  const state = aggregate();
  const nextTool = state === 'working' ? lastTool : '';
  if (state === reportedState && nextTool === reportedTool) return;
  reportedState = state;
  reportedTool = nextTool;
  await write(state, nextTool);
}

async function setStatus(id, status, tool) {
  if (!PANE || !OWNED || !id || deletedSessions.has(id)) return;
  const previous = statusBySession.get(id);
  // A 'done' for a session that was never seen working is noise, not an edge.
  if (status === 'done' && previous === undefined) return;
  // opencode can emit a trailing stale 'busy' AFTER the 'idle' that closed a
  // turn. Ignore it; the next user message re-arms this session below.
  if (status === 'working' && acceptWorking.get(id) === false) return;
  if (previous !== status) {
    statusBySession.set(id, status);
    acceptWorking.set(id, status !== 'done');
  }
  await report(tool);
}

async function stampSession(id) {
  if (!PANE || !OWNED || !id) return;
  await run(['set-option', '-p', '-t', PANE, '@tmux_agents_session_id', String(id)]);
}

function pickSessionId(p) {
  const props = p || {};
  return props.sessionID || props.sessionId || props.session_id
    || (props.info && props.info.id) || props.id || '';
}

async function onEvent(type, properties) {
  if (!type) return;
  const props = properties || {};
  const id = pickSessionId(props);
  if (type === 'session.created') return stampSession(id);
  if (type === 'session.deleted') {
    const gone = pickSessionId(props) || (props.info && props.info.id);
    if (!gone) return;
    deletedSessions.add(gone);
    acceptWorking.delete(gone);
    if (statusBySession.delete(gone)) await report();
    return;
  }
  if (type === 'permission.asked' || type === 'question.asked') return setStatus(id, 'needs-input', '');
  if (type === 'permission.replied' || type === 'question.replied') return setStatus(id, 'working');
  if (type === 'session.idle' || type === 'session.error') return setStatus(id, 'done', '');
  if (type === 'session.status') {
    const kind = (props.status && props.status.type) || props.status || '';
    if (kind === 'busy') return setStatus(id, 'working');
    if (kind === 'idle') return setStatus(id, 'done', '');
    return;
  }
  if (type === 'tool.execute.before') {
    return setStatus(id, 'working', String(props.tool || props.name || '').slice(0, 40));
  }
  if (type === 'message.updated' || type === 'message.part.updated') {
    // A new user message re-arms a session that had gone quiet.
    const role = (props.info && props.info.role) || props.role || '';
    if (role === 'user' && id) acceptWorking.set(id, true);
    return setStatus(id, 'working');
  }
}

export const TmuxAgentsState = async () => ({
  // opencode has shipped both a single 'event' hook and per-event keys; declare
  // both so reporting survives either shape. Unknown keys are simply ignored.
  event: async (input) => {
    const payload = (input && input.event) || input || {};
    await onEvent(payload.type, payload.properties || payload);
  },
  'session.created': async (i) => onEvent('session.created', (i && i.properties) || i),
  'session.deleted': async (i) => onEvent('session.deleted', (i && i.properties) || i),
  'session.idle': async (i) => onEvent('session.idle', (i && i.properties) || i),
  'session.error': async (i) => onEvent('session.error', (i && i.properties) || i),
  'session.status': async (i) => onEvent('session.status', (i && i.properties) || i),
  'permission.asked': async (i) => onEvent('permission.asked', (i && i.properties) || i),
  'permission.replied': async (i) => onEvent('permission.replied', (i && i.properties) || i),
  'question.asked': async (i) => onEvent('question.asked', (i && i.properties) || i),
  'question.replied': async (i) => onEvent('question.replied', (i && i.properties) || i),
  'message.updated': async (i) => onEvent('message.updated', (i && i.properties) || i),
  'tool.execute.before': async (i) => onEvent('tool.execute.before', (i && i.properties) || i),
});
`;

// ---- the tmux-agents skill ------------------------------------------------------
// Claude Code and Codex both load personal skills from <config>/skills/<name>/
// SKILL.md. The installed copy is the bundled skill with two things resolved
// against this install: the CLI path (agents rarely have `tmux-agents` on PATH)
// and the MCP server path. The marker is what lets a later version refresh or
// remove the file without ever touching a skill the user wrote themselves.
const SKILL_MARKER = '<!-- Installed by TmuxAgents. Reinstalling overwrites edits to this file. -->';
const SKILL_AGENTS = {
  claude: { label: 'Claude Code', home: () => process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude') },
  codex: { label: 'Codex', home: () => process.env.CODEX_HOME || path.join(os.homedir(), '.codex') },
};

function skillPath(agent) {
  return path.join(SKILL_AGENTS[agent].home(), 'skills', 'tmux-agents', 'SKILL.md');
}

function tmuxAgentsSkillText(root = EXTENSION_ROOT) {
  if (!root) return null;
  let source;
  try { source = fs.readFileSync(path.join(root, 'skills', 'tmux-agents', 'SKILL.md'), 'utf8'); } catch { return null; }
  const cli = `node ${shellQuote(path.join(root, 'bin', 'tmux-agents'))}`;
  const note = `${SKILL_MARKER}\n\n> If \`tmux-agents\` is not on your PATH, run every command below as \`${cli} …\` instead.\n`;
  // The front matter has to stay the first thing in the file.
  const end = source.startsWith('---') ? source.indexOf('\n---', 3) : -1;
  const cut = end < 0 ? 0 : source.indexOf('\n', end + 1) + 1;
  return (source.slice(0, cut) + (cut ? '\n' : '') + note + source.slice(cut))
    .replace(/<path-to-tmux-agents>/g, root);
}

function skillIsOurs(file) {
  try { return fs.readFileSync(file, 'utf8').includes(SKILL_MARKER); } catch { return false; }
}

// Returns 'installed', 'foreign' (a skill of that name we did not write: left
// alone) or 'failed'.
function ensureSkill(agent, root) {
  const text = tmuxAgentsSkillText(root);
  if (!text) return 'failed';
  const file = skillPath(agent);
  if (fs.existsSync(file) && !skillIsOurs(file)) return 'foreign';
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text, 'utf8');
    return 'installed';
  } catch { return 'failed'; }
}

function removeSkill(agent) {
  const file = skillPath(agent);
  if (!skillIsOurs(file)) return false;
  try {
    fs.unlinkSync(file);
    try { fs.rmdirSync(path.dirname(file)); } catch { /* the user keeps other files there */ }
    return true;
  } catch { return false; }
}

// An extension update moves the install directory, which the installed copy
// names. Only copies that are already there — and ours — are rewritten.
function refreshInstalledSkills(root) {
  let text;
  for (const agent of Object.keys(SKILL_AGENTS)) {
    const file = skillPath(agent);
    try {
      const current = fs.readFileSync(file, 'utf8');
      if (!current.includes(SKILL_MARKER)) continue;
      text ??= tmuxAgentsSkillText(root);
      if (!text) return;
      if (current !== text) fs.writeFileSync(file, text, 'utf8');
    } catch { /* best effort */ }
  }
}

function opencodePluginPath() {
  const home = os.homedir();
  const xdg = (process.env.XDG_CONFIG_HOME || '').trim();
  const base = xdg || path.join(home, '.config');
  return path.join(base, 'opencode', 'plugins', 'tmux-agents-state.js');
}

function ensureOpencodePlugin() {
  if (cfg().get('stateHooks') === false) return false;
  try {
    const file = opencodePluginPath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const current = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    if (current !== OPENCODE_PLUGIN) fs.writeFileSync(file, OPENCODE_PLUGIN);
    return true;
  } catch {
    return false; // read-only config dir: state stays heuristic
  }
}

function removeOpencodePlugin() {
  try {
    fs.unlinkSync(opencodePluginPath());
    return true;
  } catch {
    return false;
  }
}

// pi's config root, honouring the CLI's own PI_CODING_AGENT_DIR override
// (verified in its config.js: getAgentDir()).
function piAgentDir() {
  const env = (process.env.PI_CODING_AGENT_DIR || '').trim();
  return env ? expandHome(env) : path.join(os.homedir(), '.pi', 'agent');
}

// pi has no hook flag either, but it auto-discovers extensions from
// ~/.pi/agent/extensions/*.ts and its event set is the richest of any agent
// here: agent_settled is documented as the event "status integrations" should
// use, and ui_prompt_start/end mark exactly the spans where pi is blocked on
// the user. Same containment as the OpenCode plugin: the factory returns
// immediately unless TMUX_AGENTS=1, so a pi you start yourself never touches tmux.
// Loaded through jiti, so this file may be plain JS in a .ts extension.
const PI_EXTENSION = `// TmuxAgents: report pi lifecycle state into tmux pane options.
// Generated file - do not edit. Remove it with the TmuxAgents
// "Remove agent integrations" command, or just delete this file.
import { execFile } from "node:child_process";

const PANE = process.env.TMUX_PANE || "";
const OWNED = process.env.TMUX_AGENTS === "1";

function run(args) {
  return new Promise((resolve) => {
    try { execFile("tmux", args, () => resolve()); }
    catch { resolve(); } // no tmux here: TmuxAgents falls back to screen detection
  });
}

async function stamp(state, tool) {
  await run(["set-option", "-p", "-t", PANE, "@tmux_agents_state", state]);
  await run(["set-option", "-p", "-t", PANE, "@tmux_agents_tool", tool || ""]);
}

export default function (pi) {
  if (!PANE || !OWNED) return;
  // What pi goes back to once a blocking prompt closes, so a /model picker
  // opened mid-run does not leave the tab reading "waiting for input".
  let resting = "done";
  pi.on("session_start", async (_event, ctx) => {
    const id = ctx && ctx.sessionManager && ctx.sessionManager.getSessionId
      ? ctx.sessionManager.getSessionId() : "";
    if (id) await run(["set-option", "-p", "-t", PANE, "@tmux_agents_session_id", String(id)]);
    resting = "done";
    await stamp("done", "");
  });
  pi.on("agent_start", async () => { resting = "working"; await stamp("working", ""); });
  pi.on("tool_execution_start", async (event) => {
    resting = "working";
    await stamp("working", String((event && event.toolName) || "").slice(0, 40));
  });
  pi.on("tool_execution_end", async () => {
    if (resting === "working") await stamp("working", "");
  });
  // agent_settled, not agent_end: after a run ends pi may still auto-retry,
  // auto-compact or drain queued messages, and only "settled" means it stopped.
  pi.on("agent_settled", async () => { resting = "done"; await stamp("done", ""); });
  pi.on("ui_prompt_start", async () => { await stamp("needs-input", ""); });
  pi.on("ui_prompt_end", async () => { await stamp(resting, ""); });
}
`;

function piExtensionPath() {
  return path.join(piAgentDir(), 'extensions', 'tmux-agents-state.ts');
}

function ensurePiExtension() {
  if (cfg().get('stateHooks') === false) return false;
  try {
    const file = piExtensionPath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const current = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    if (current !== PI_EXTENSION) fs.writeFileSync(file, PI_EXTENSION);
    return true;
  } catch {
    return false; // read-only config dir: state stays heuristic
  }
}

function removePiExtension() {
  try {
    fs.unlinkSync(piExtensionPath());
    return true;
  } catch {
    return false;
  }
}

function stateHookPaths() {
  if (!stateHookDir) return null;
  return {
    script: path.join(stateHookDir, 'tmux-agents-state.sh'),
    statusline: path.join(stateHookDir, 'tmux-agents-statusline.sh'),
    statuslineData: path.join(stateHookDir, 'claude-statusline.json'),
    settings: path.join(stateHookDir, 'claude-hooks.json'),
  };
}

function ensureStateHookAssets() {
  const paths = stateHookPaths();
  if (!paths) return null;
  try {
    fs.mkdirSync(stateHookDir, { recursive: true, mode: 0o700 });
    const current = fs.existsSync(paths.script) ? fs.readFileSync(paths.script, 'utf8') : '';
    if (current !== STATE_HOOK_SCRIPT) fs.writeFileSync(paths.script, STATE_HOOK_SCRIPT, { mode: 0o700 });
    const wantStatusline = cfg().get('usageLimits') !== false && !userHasClaudeStatusline();
    if (wantStatusline) {
      const existing = fs.existsSync(paths.statusline) ? fs.readFileSync(paths.statusline, 'utf8') : '';
      if (existing !== STATUSLINE_SCRIPT) fs.writeFileSync(paths.statusline, STATUSLINE_SCRIPT, { mode: 0o700 });
    } else if (fs.existsSync(paths.statusline)) {
      // Bars off or a user's own status line: the sink is unreferenced, so the
      // file should not linger as an unexplained leftover either.
      fs.unlinkSync(paths.statusline);
    }
    const hook = (state) => [{ hooks: [{ type: 'command', command: `${shellQuote(paths.script)} ${state}` }] }];
    const settings = JSON.stringify({
      hooks: {
        UserPromptSubmit: hook('working'),
        PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: `${shellQuote(paths.script)} working` }] }],
        Notification: hook('needs-input'),
        Stop: hook('done'),
        SubagentStop: hook('done'),
      },
      // See STATUSLINE_SCRIPT: sink only, never installed over a user's own.
      ...(wantStatusline ? { statusLine: { type: 'command', command: shellQuote(paths.statusline) } } : {}),
    }, null, 2);
    const existing = fs.existsSync(paths.settings) ? fs.readFileSync(paths.settings, 'utf8') : '';
    if (existing !== settings) fs.writeFileSync(paths.settings, settings, { mode: 0o600 });
    return paths;
  } catch {
    return null;
  }
}

module.exports = {
  setStateHookDir, STATE_HOOK_SCRIPT, userHasClaudeStatusline, OPENCODE_PLUGIN, SKILL_MARKER,
  SKILL_AGENTS, skillPath, tmuxAgentsSkillText, ensureSkill, removeSkill, refreshInstalledSkills,
  opencodePluginPath, ensureOpencodePlugin, removeOpencodePlugin, piAgentDir, PI_EXTENSION,
  piExtensionPath, ensurePiExtension, removePiExtension, stateHookPaths, ensureStateHookAssets,
};
