// The agent registry: the built-in table, free-mode (custom) agents, presets and instance ids.

const vscode = require('vscode');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { cfg, workspaceFolder } = require('./config');
const { runFile, decodeEscapes, escapeRegExp, safeRegExp, normalizedPath, shellQuote } = require('./util');
const {
  claudeLaunchArgs, codexLaunchArgs, antigravityLaunchArgs, devinLaunchArgs, opencodeLaunchArgs,
  piLaunchArgs,
} = require('./agent-args');
const {
  getProjectDir, listSessions, listOpencodeSessions, listDevinSessions, listHermesSessions,
  listPiSessions, listCodexSessions,
} = require('./history');

// The agent registry drives everything generic: tabs, presence, handoff peers,
// arbiter participants, preflight and resume. Adding an agent here (plus its
// two settings in package.json) is all a new CLI needs.
//   paneRe/paneAliases — recognize an agent already running in a pane we did
//     not launch (matched against basename(pane_current_command)).
//   listSessions       — enumerate past conversations for the resume overlay,
//     or null when the CLI keeps no readable local transcripts.
//   resumeById         — command to resume one listed conversation.
//   resumeLatest       — command behind "Resume previous session"; for CLIs
//     with their own picker (or a --continue flag) this is what runs.
//   installCmd         — hint shown by the preflight banner when the CLI is
//     missing from PATH ("copy install cmd" button).
//   launchArgs         — argument composer when the agent needs more than the
//     plain argsSetting (hook/plugin wiring); omitted = plain argsSetting.
//   deleteConversation — how the resume list's delete button removes a past
//     conversation; omitted = no delete button offered.
//   modEnter           — the bytes this agent reads as "newline, do not submit"
//     when you press Shift+Enter. There is NO universal encoding: measured in
//     live panes, Codex speaks CSI-u (\x1b[13;2u) while Hermes, pi and
//     Antigravity speak xterm modifyOtherKeys (\x1b[27;2;13~). Sending the wrong
//     one types visible garbage into the input box, so an agent with no verified
//     sequence keeps the plain carriage return it has always had.
//   accent/mark        — the tab's identity: a product colour and a two-glyph
//     mark. Six tabs in a narrow side bar ellipsize to "Cl…"/"Co…", which is no
//     identity at all; the colour carries it in the space an underline already
//     occupies, and the mark replaces the label once the tab is too narrow for
//     one. Vendor colours where the product publishes one, otherwise a hue
//     picked to stay distinct from the other five.
function safeCliSessionId(id) {
  const text = String(id || '');
  return !!text && !text.startsWith('-') && /^[A-Za-z0-9._:@/-]{1,128}$/.test(text);
}

const BUILTIN_AGENTS = {
  claude: {
    label: 'Claude',
    accent: '#d97757',
    mark: 'CC',
    modEnter: '\x1b[13;2u',
    command: 'claude',
    prefixSetting: 'sessionPrefix',
    defaultPrefix: 'tmux_claude_',
    argsSetting: 'claudeArgs',
    installCmd: 'npm install -g @anthropic-ai/claude-code',
    paneRe: /claude/i,
    // 'node' was an alias here until 0.13.0. It made every Node process in the
    // workspace read as Claude, so it is gone: an interpreter is resolved by
    // the pane title instead (Claude Code puts the conversation summary there).
    paneAliases: [],
    paneVersionCommand: true, // some builds report their own version as the command
    paneTitleRe: /claude/i,
    listSessions: (cwd) => listSessions(getProjectDir(cwd)),
    resumeById: (id, args) => `claude --resume ${shellQuote(id)}${args ? ' ' + args : ''}`,
    resumeLatest: null, // the extension's own picker covers Claude
    launchArgs: claudeLaunchArgs,
    // --remote-control takes an optional name; always pass one so the flag can
    // never swallow whatever argument follows it.
    remoteControl: (name) => `--remote-control ${shellQuote(name)}`,
    deleteConversation: async (id, cwd) => {
      const projectDir = getProjectDir(cwd);
      if (!projectDir || !id || id.includes('/') || id.includes('\\')) return false;
      try { fs.unlinkSync(path.join(projectDir, `${path.basename(id)}.jsonl`)); return true; } catch { return false; }
    },
  },
  codex: {
    label: 'Codex',
    accent: '#10a37f',
    mark: 'CX',
    modEnter: '\x1b[13;2u',
    command: 'codex',
    prefixSetting: 'codexSessionPrefix',
    defaultPrefix: 'tmux_codex_',
    argsSetting: 'codexArgs',
    installCmd: 'npm install -g @openai/codex',
    paneRe: /(?:^|-)codex(?:$|-)/i,
    paneAliases: [],
    listSessions: (cwd) => listCodexSessions(cwd),
    resumeById: (id, args) => `codex resume ${shellQuote(id)}${args ? ' ' + args : ''}`,
    resumeLatest: (args) => `codex resume${args ? ' ' + args : ''}`,
    launchArgs: codexLaunchArgs,
    deleteConversation: async (id, cwd) => {
      const match = (await listCodexSessions(cwd)).find((s) => s.id === id);
      try { if (match?.file) { fs.unlinkSync(match.file); return true; } } catch { /* unreadable */ }
      return false;
    },
  },
  // opencode. Unlike the others it exposes its own session index as JSON, so the
  // resume overlay is populated by asking the CLI instead of reading transcripts.
  opencode: {
    label: 'OpenCode',
    accent: '#4d8bf0',
    mark: 'OC',
    modEnter: '\x1b[13;2u',
    command: 'opencode',
    prefixSetting: 'opencodeSessionPrefix',
    defaultPrefix: 'tmux_opencode_',
    argsSetting: 'opencodeArgs',
    installCmd: 'curl -fsSL https://opencode.ai/install | bash',
    paneRe: /(?:^|-)opencode(?:$|-)/i,
    paneAliases: [],
    paneTitleRe: /opencode/i,
    listSessions: (cwd) => listOpencodeSessions(cwd),
    resumeById: (id, args) => `opencode --session ${shellQuote(id)}${args ? ' ' + args : ''}`,
    resumeLatest: (args) => `opencode --continue${args ? ' ' + args : ''}`,
    launchArgs: opencodeLaunchArgs,
    deleteConversation: async (id, cwd) => (
      safeCliSessionId(id) && (await runFile('opencode', ['session', 'delete', id], cwd, 15000)).ok
    ),
  },
  // Nous Research Hermes. Sessions live in its own SQLite store, so the resume
  // list comes from the CLI's `sessions list --workspace <dir>` table (parsed
  // from its header, see listHermesSessions) and resume goes through
  // --continue/--resume. `hermes sessions browse` remains the interactive
  // picker inside the pane. Approval policy is NOT a launch flag here — it is
  // approvals.mode in ~/.hermes/config.yaml — so nothing about permissions is
  // implied by args.
  hermes: {
    label: 'Hermes',
    accent: '#d6689a',
    mark: 'HR',
    modEnter: '\x1b[27;2;13~',
    command: 'hermes',
    prefixSetting: 'hermesSessionPrefix',
    defaultPrefix: 'tmux_hermes_',
    argsSetting: 'hermesArgs',
    installCmd: 'curl -fsSL https://hermes-agent.nousresearch.com/install.sh | bash',
    // Hermes runs as `python` and, measured in a live pane, leaves the tmux
    // title at its default (the hostname) — so neither the command nor the
    // title identifies it, and a Hermes started OUTSIDE TmuxAgents is still not
    // adopted. Sessions TmuxAgents launches are unaffected: they carry a marker.
    paneRe: /(?:^|-)hermes(?:$|-)/i,
    paneAliases: [],
    listSessions: (cwd) => listHermesSessions(cwd),
    // --in <cwd> pins the resume to the open project: Hermes would otherwise
    // cd into the session's recorded directory on resume (verified in
    // hermes_cli/main.py: --in sets no_restore_cwd), so a session from another
    // folder could pull the agent out of the workspace TmuxAgents manages.
    resumeById: (id, args, cwd) => `hermes --resume ${shellQuote(id)}${cwd ? ` --in ${shellQuote(cwd)}` : ''}${args ? ' ' + args : ''}`,
    resumeLatest: (args, cwd) => `hermes --continue${cwd ? ` --in ${shellQuote(cwd)}` : ''}${args ? ' ' + args : ''}`,
    deleteConversation: async (id, cwd) => (
      safeCliSessionId(id) && (await runFile('hermes', ['sessions', 'delete', id, '--yes'], cwd, 15000)).ok
    ),
  },
  // pi (Earendil). Readable per-directory JSONL transcripts, so it gets a real
  // resume list read from disk. Both resume paths are workspace-anchored by
  // pi's own lookup order: --continue takes the most recent transcript in THIS
  // directory's session dir, and --session resolves an id against the current
  // project before falling back to a global search — and every id we offer
  // comes from this project's dir, so the local match always wins.
  pi: {
    label: 'Pi',
    accent: '#96bbb5',
    mark: 'π',
    modEnter: '\x1b[27;2;13~',
    command: 'pi',
    prefixSetting: 'piSessionPrefix',
    defaultPrefix: 'tmux_pi_',
    argsSetting: 'piArgs',
    installCmd: 'npm install -g --ignore-scripts @earendil-works/pi-coding-agent',
    // Verified in a live pane: pane_current_command really is "pi" (it is a
    // bundled JS CLI but sets its own process title), so an externally started
    // pi is adopted without aliasing a runtime name like "node".
    paneRe: /(?:^|-)pi(?:$|-)/i,
    paneAliases: [],
    // Measured in a live pane: pi sets its tmux title to "π - <folder>", so on
    // setups where it reports as `node` the product mark still identifies it.
    paneTitleRe: /π/,
    listSessions: (cwd) => listPiSessions(cwd),
    resumeById: (id, args) => `pi --session ${shellQuote(id)}${args ? ' ' + args : ''}`,
    resumeLatest: (args) => `pi --continue${args ? ' ' + args : ''}`,
    launchArgs: piLaunchArgs,
    deleteConversation: async (id, cwd) => {
      const match = (await listPiSessions(cwd)).find((s) => s.id === id);
      try { if (match?.file) { fs.unlinkSync(match.file); return true; } } catch { /* unreadable */ }
      return false;
    },
  },
  // Google Antigravity. Its conversations live in a local database rather than
  // readable per-folder transcripts, so the resume overlay offers the CLI's own
  // --continue instead of an extension-side list; --conversation still resumes
  // a specific ID when one is known.
  antigravity: {
    label: 'Antigravity',
    accent: '#8957e5',
    mark: 'AG',
    modEnter: '\x1b[27;2;13~',
    command: 'agy',
    prefixSetting: 'antigravitySessionPrefix',
    defaultPrefix: 'tmux_agy_',
    argsSetting: 'antigravityArgs',
    installCmd: 'Install Google Antigravity and ensure its "agy" CLI is on PATH',
    paneRe: /(?:^|-)(?:agy|antigravity)(?:$|-)/i,
    paneAliases: [],
    listSessions: null,
    resumeById: (id, args) => `agy --conversation ${shellQuote(id)}${args ? ' ' + args : ''}`,
    resumeLatest: (args) => `agy --continue${args ? ' ' + args : ''}`,
    launchArgs: antigravityLaunchArgs,
    remoteControl: () => '--remote-control', // agy's flag takes no name
  },
  // Devin (Cognition). Uses JSON session indexing (`devin list --format json`),
  // native resume options (`devin -c` / `devin -r <id>`) and deletion (`devin rm --force`).
  devin: {
    label: 'Devin',
    accent: '#06b6d4',
    mark: 'DV',
    // Measured live in a tmux pane: Devin's chisel REPL reads CSI-u (\x1b[13;2u)
    // for a multi-line newline; modifyOtherKeys is ignored without a newline.
    modEnter: '\x1b[13;2u',
    command: 'devin',
    prefixSetting: 'devinSessionPrefix',
    defaultPrefix: 'tmux_devin_',
    argsSetting: 'devinArgs',
    installCmd: 'curl -fsSL https://cli.devin.ai/install.sh | bash',
    paneRe: /(?:^|-)devin(?:$|-)/i,
    paneAliases: [],
    paneTitleRe: /devin/i,
    listSessions: (cwd) => listDevinSessions(cwd),
    resumeById: (id, args) => `devin -r ${shellQuote(id)}${args ? ' ' + args : ''}`,
    resumeLatest: (args) => `devin -c${args ? ' ' + args : ''}`,
    launchArgs: devinLaunchArgs,
    deleteConversation: async (id, cwd) => (
      safeCliSessionId(id) && (await runFile('devin', ['rm', '--force', id], cwd, 15000)).ok
    ),
  },
};

// Every agent shipped in a release, in tab order. This list is never filtered:
// reserved-id checks and cleanup still need to name an agent the user turned
// off, so that its id can never be reused and its old tmux sessions can still
// be found.
const BUILTIN_AGENT_IDS = Object.keys(BUILTIN_AGENTS);

// The runtime roster: the built-ins the user enabled through
// tmuxAgents.enabledAgents, followed by the free-mode agents from
// tmuxAgents.customAgents. Every per-agent structure is keyed to this object,
// so a disabled agent is absent everywhere at once: no tab, no presence probe,
// no status bar entry. Seeded with every built-in so the module is coherent
// before activate() runs; rebuildAgentRegistry() narrows it.
const AGENTS = {};
const AGENT_IDS = [];
function resetAgentRegistry(ids) {
  for (const id of Object.keys(AGENTS)) delete AGENTS[id];
  AGENT_IDS.length = 0;
  for (const id of ids) {
    if (!BUILTIN_AGENTS[id]) continue;
    AGENTS[id] = BUILTIN_AGENTS[id];
    AGENT_IDS.push(id);
  }
}
resetAgentRegistry(BUILTIN_AGENT_IDS);

// ---- free mode: agents declared in settings ---------------------------------
// tmuxAgents.customAgents adds entries to the registry above without a release.
// Two shapes:
//   { id, label, command, args }  — TmuxAgents launches and manages it exactly
//       like a built-in agent: its own tab, tmux session, presence, status,
//       input, handoffs, arbiter, cleanup.
//   { id, label, session }        — FREE mode: the tab mirrors an EXISTING tmux
//       session by name. TmuxAgents never creates it, never restarts it and never
//       lists it for cleanup; it only mirrors it and types into it. That is why
//       such a session is exempt from the workspace-root check every managed
//       session must pass: you named it explicitly, so mirroring it is the
//       point, and no destructive path can reach it anyway.
const CUSTOM_ID_RE = /^[a-z][a-z0-9_-]{0,23}$/;
const CUSTOM_AGENT_LIMIT = 12;

// A free-mode agent has no product colour, so one is derived from its id: the
// same id always gets the same hue, and the saturation/lightness are fixed so
// it sits alongside the built-in palette instead of shouting over it.
function derivedAccent(id) {
  let hash = 0;
  for (const ch of String(id)) hash = (Math.imul(hash, 31) + ch.charCodeAt(0)) >>> 0;
  const hue = hash % 360;
  const [s, l] = [0.42, 0.62];
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs(((hue / 60) % 2) - 1));
  const m = l - c / 2;
  const [r, g, b] = hue < 60 ? [c, x, 0] : hue < 120 ? [x, c, 0] : hue < 180 ? [0, c, x]
    : hue < 240 ? [0, x, c] : hue < 300 ? [x, 0, c] : [c, 0, x];
  const hex = (v) => Math.round((v + m) * 255).toString(16).padStart(2, '0');
  return `#${hex(r)}${hex(g)}${hex(b)}`;
}

// "#rrggbb" -> "r, g, b", so the stylesheet can build any alpha from one value.
function accentChannels(hex) {
  const match = /^#([0-9a-f]{6})$/i.exec(String(hex || ''));
  if (!match) return '128, 128, 128';
  const n = parseInt(match[1], 16);
  return `${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}`;
}

// Two glyphs at most: it stands in for the label when the tab is too narrow.
function derivedMark(label, id) {
  const letters = String(label || id).replace(/[^A-Za-z0-9]/g, '');
  return (letters.slice(0, 2) || String(id).slice(0, 2)).toUpperCase();
}

// Resume commands are templates: {id} expands to the shell-quoted conversation
// id, {args} to the agent's configured launch arguments.
function fillCommandTemplate(template, id, args) {
  return String(template)
    .replace(/\{id\}/g, id ? shellQuote(id) : '')
    .replace(/\{args\}/g, args || '')
    .trim();
}

// A tmux session name TmuxAgents can actually address. Names reach tmux as argv,
// never through a shell, so this is not about quoting: it is about not building
// an unaddressable target. ':' and '.' separate session:window.pane inside a
// tmux target (tmux forbids them in session names for exactly that reason), and
// whitespace cannot survive a control-mode command line.
function validSessionName(value) {
  const name = String(value || '').trim();
  if (!name || name.length > 128) return '';
  return /[:.\s]/.test(name) ? '' : name;
}

const AGENT_PRESETS = [
  {
    id: 'aider',
    label: 'Aider',
    command: 'aider',
    accent: '#0984e3',
    mark: 'Ai',
    installCmd: 'pip install aider-chat',
    detection: {
      needsInput: [{ region: 'foot', any: ['>', 'yes/no', '[y/N]'] }],
      working: [{ region: 'tail', any: ['Thinking', 'Tokens:', 'Applied edit', 'Search and replace'] }],
    },
    resume: { latest: 'aider --restore' },
  },
  {
    id: 'goose',
    label: 'Goose',
    command: 'goose',
    args: 'session',
    accent: '#00b894',
    mark: 'Go',
    installCmd: 'curl -fsSL https://github.com/block/goose/releases/download/stable/download_cli.sh | bash',
    detection: {
      needsInput: [{ region: 'foot', any: ['Goo', 'goose>', '(?i)confirm'] }],
      working: [{ region: 'tail', any: ['thinking', 'running tool', 'processing'] }],
    },
    resume: { latest: 'goose session --resume' },
  },
  {
    id: 'cursor',
    label: 'Cursor Agent',
    command: 'cursor-agent',
    accent: '#6c5ce7',
    mark: 'Cu',
    installCmd: 'npm install -g cursor-agent',
    detection: {
      needsInput: [{ region: 'foot', any: ['?', 'Enter to continue', '[y/N]'] }],
      working: [{ region: 'tail', any: ['Generating', 'Applying'] }],
    },
  },
  {
    id: 'continue',
    label: 'Continue',
    command: 'cn',
    accent: '#e17055',
    mark: 'Cn',
    installCmd: 'npm install -g @continuedev/cli',
    detection: {
      needsInput: [{ region: 'foot', any: ['>', '>>>'] }],
      working: [{ region: 'tail', any: ['Thinking...', 'Working...'] }],
    },
  },
];

async function promptAddAgentPreset() {
  const current = cfg().get('customAgents') || [];
  const existingIds = new Set([...BUILTIN_AGENT_IDS,
    ...current.map((c) => c && c.id).filter(Boolean),
    ...mirroredAgentEntries().map((c) => c && c.id).filter(Boolean)]);
  const available = AGENT_PRESETS.filter((p) => !existingIds.has(p.id));

  if (!available.length) {
    vscode.window.showInformationMessage('All built-in presets (Aider, Goose, Cursor, Continue) are already in your configuration.');
    return;
  }

  const items = available.map((p) => ({
    label: p.label,
    description: `${p.command}${p.args ? ' ' + p.args : ''} · ${p.installCmd}`,
    preset: p,
  }));

  const pick = await vscode.window.showQuickPick(items, {
    placeHolder: 'Select an agent preset to add to TmuxAgents',
  });
  if (!pick) return;

  const target = pick.preset;
  const next = [...current, target];
  await cfg().update('customAgents', next, vscode.ConfigurationTarget.Global);
  const action = await vscode.window.showInformationMessage(
    `Added ${target.label} to TmuxAgents custom agents. Reload window to load the new agent tab.`,
    'Reload Window'
  );
  if (action === 'Reload Window') {
    vscode.commands.executeCommand('workbench.action.reloadWindow');
  }
}

// Mirrors added through the UI live in workspaceState, not settings: a mirror
// is a pointer at a tmux session on THIS machine. A user-level customAgents
// entry would surface the tab in every TmuxAgents window, and a workspace-level
// entry can still be committed with .vscode/settings.json and leak onto other
// machines. A `session` entry written by hand into settings remains the
// deliberate way to share a mirror beyond this window.
let mirrorStore = null;
const MIRROR_STORE_KEY = 'tmuxAgents.mirrorAgents';
function setMirrorStore(memento) { mirrorStore = memento || null; }
function writeMirrorStore(next) {
  return mirrorStore ? mirrorStore.update(MIRROR_STORE_KEY, next) : Promise.resolve();
}
function mirroredAgentEntries() {
  try {
    const list = mirrorStore ? mirrorStore.get(MIRROR_STORE_KEY) : null;
    return Array.isArray(list) ? list : [];
  } catch { return []; }
}

function customAgentSpecs() {
  const fromSettings = cfg().get('customAgents');
  const raw = [...(Array.isArray(fromSettings) ? fromSettings : []), ...mirroredAgentEntries()];
  if (!raw.length) return [];
  const specs = [];
  const seen = new Set();
  for (const entry of raw.slice(0, CUSTOM_AGENT_LIMIT)) {
    if (!entry || typeof entry !== 'object') continue;
    const id = String(entry.id || '').trim();
    if (!CUSTOM_ID_RE.test(id) || seen.has(id) || BUILTIN_AGENTS[id]) continue;
    const command = String(entry.command || '').trim();
    const attachSession = validSessionName(entry.session);
    if (!command && !attachSession) continue; // nothing to launch, nothing to mirror
    seen.add(id);
    const args = String(entry.args || '').trim();
    const prefix = String(entry.sessionPrefix || '').trim();
    const detection = entry.detection && typeof entry.detection === 'object' ? entry.detection : null;
    const resume = entry.resume && typeof entry.resume === 'object' ? entry.resume : {};
    specs.push({
      id,
      custom: true,
      label: String(entry.label || '').trim().slice(0, 24) || id,
      accent: /^#[0-9a-fA-F]{6}$/.test(String(entry.accent || '')) ? entry.accent : derivedAccent(id),
      mark: String(entry.mark || '').trim().slice(0, 2)
        || derivedMark(entry.label, id),
      // "\x1b[13;2u" style escapes are written as readable text in settings and
      // decoded here; anything unrecognised leaves Shift+Enter as plain Enter.
      modEnter: decodeEscapes(entry.modEnter),
      command: command || null,
      attachSession: attachSession || null,
      prefixSetting: null, // custom agents carry their prefix inline
      defaultPrefix: /^[A-Za-z0-9_.-]{1,32}$/.test(prefix) ? prefix : `tmux_${id}_`,
      argsSetting: null,
      installCmd: String(entry.installCmd || '').trim(),
      paneRe: safeRegExp(
        entry.pane,
        new RegExp(`(?:^|-)${escapeRegExp(command ? path.basename(command.split(/\s+/)[0]) : id)}(?:$|-)`, 'i')
      ),
      paneAliases: [],
      detection: detection ? {
        needsInput: Array.isArray(detection.needsInput) ? detection.needsInput : undefined,
        working: Array.isArray(detection.working) ? detection.working : undefined,
      } : null,
      listSessions: null,
      resumeById: typeof resume.byId === 'string' && resume.byId.trim()
        ? (id2, args2) => fillCommandTemplate(resume.byId, id2, args2) : null,
      resumeLatest: typeof resume.latest === 'string' && resume.latest.trim()
        ? (args2) => fillCommandTemplate(resume.latest, '', args2) : null,
      launchArgs: () => args,
    });
  }
  return specs;
}

// Built-in agents enabled when tmuxAgents.enabledAgents is unset or unusable,
// matching package.json's default. Hermes and pi are opt-in: they are the two
// integrations most likely to be absent from PATH, and a permanent tab that
// cannot start is noise. Add them (or any other shipped agent) back through
// settings to show their tab again.
const DEFAULT_ENABLED_AGENTS = ['claude', 'codex', 'opencode', 'antigravity', 'devin'];

// Keep only ids that name a built-in agent, in the registry's own order: the
// tab order must not follow the order the user happened to type. An empty or
// wholly unknown list falls back to the default — a roster with no agent would
// leave every per-agent structure (state, queues, tabs) with nothing to key on.
function normalizedEnabledAgents(raw) {
  const wanted = new Set((Array.isArray(raw) ? raw : DEFAULT_ENABLED_AGENTS)
    .map((id) => String(id || '').trim().toLowerCase())
    .filter((id) => BUILTIN_AGENT_IDS.includes(id)));
  const chosen = BUILTIN_AGENT_IDS.filter((id) => wanted.has(id));
  return chosen.length ? chosen : [...DEFAULT_ENABLED_AGENTS];
}

let registeredEnabledAgents = null;

function enabledAgentsChanged() {
  const raw = cfg().get('enabledAgents');
  return JSON.stringify(Array.isArray(raw) ? raw : null) !== registeredEnabledAgents;
}

// Registered once, at activation, so every roster-driven path sees the chosen
// built-ins plus the free-mode agents with no special case. Editing either
// setting needs a window reload, which activate() offers when it notices the
// value changed. Custom agents are never filtered: adding one to
// tmuxAgents.customAgents is already an explicit choice.
let registeredCustomAgents = '[]';

function rebuildAgentRegistry() {
  resetAgentRegistry(normalizedEnabledAgents(cfg().get('enabledAgents')));
  const raw = cfg().get('enabledAgents');
  registeredEnabledAgents = JSON.stringify(Array.isArray(raw) ? raw : null);
  registerCustomAgents();
  return AGENT_IDS;
}

function registerCustomAgents() {
  registeredCustomAgents = JSON.stringify(cfg().get('customAgents') || []);
  const specs = customAgentSpecs();
  for (const spec of specs) {
    if (BUILTIN_AGENTS[spec.id] || AGENTS[spec.id]) continue; // never shadow a built-in agent
    AGENTS[spec.id] = spec;
    AGENT_IDS.push(spec.id);
  }
  return specs;
}

function customAgentsChanged() {
  return JSON.stringify(cfg().get('customAgents') || []) !== registeredCustomAgents;
}

// A stable, valid id derived from the session name, unique against both the
// built-in roster and the entries already in the list.
function freeAgentId(session, existing = []) {
  const base = String(session).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 20);
  let candidate = /^[a-z]/.test(base) ? base : `s-${base}`;
  candidate = candidate.slice(0, 24);
  const taken = new Set([...BUILTIN_AGENT_IDS, ...AGENT_IDS, ...existing.map((entry) => String(entry?.id || ''))]);
  if (!taken.has(candidate) && CUSTOM_ID_RE.test(candidate)) return candidate;
  for (let n = 2; n < 100; n++) {
    const next = `${candidate.slice(0, 21)}-${n}`;
    if (!taken.has(next) && CUSTOM_ID_RE.test(next)) return next;
  }
  return `s-${crypto.randomBytes(4).toString('hex')}`;
}

// Sessions a free-mode agent only mirrors. Nothing destructive may include them.
function mirroredSessionNames() {
  const names = new Set();
  for (const agent of AGENT_IDS) {
    if (AGENTS[agent].attachSession) names.add(AGENTS[agent].attachSession);
  }
  return names;
}

// Per-agent map built from the registry, so no call site has to know the roster.
function byAgent(make) {
  const out = {};
  for (const agent of AGENT_IDS) out[agent] = make(agent);
  return out;
}

// ---- multi-instance identity & tmux target resolution -----------------------
// An instance ID is either the base agent type (slot 1, e.g. "claude") for
// backward compatibility with settings, keybindings, IPC and existing sessions,
// or "<agentType>-<n>" (n >= 2, e.g. "claude-2", "codex-3") for additional
// simultaneous instances of the same CLI.
function parseInstanceId(id) {
  if (!id || typeof id !== 'string') return null;
  if (AGENTS[id]) return { id, agentType: id, instanceNum: 1 };
  const match = /^([a-z][a-z0-9_-]*)-(\d+)$/.exec(id);
  if (match) {
    const base = match[1];
    const num = parseInt(match[2], 10);
    if (AGENTS[base] && num >= 2) return { id, agentType: base, instanceNum: num };
  }
  if (BUILTIN_AGENTS[id]) return { id, agentType: id, instanceNum: 1 };
  if (match && BUILTIN_AGENTS[match[1]] && parseInt(match[2], 10) >= 2) {
    return { id, agentType: match[1], instanceNum: parseInt(match[2], 10) };
  }
  return null;
}

function agentTypeOf(id) {
  return parseInstanceId(id)?.agentType || null;
}

function agentSpec(id) {
  const type = agentTypeOf(id);
  return type ? (AGENTS[type] || null) : null;
}

function formatInstanceId(agentType, instanceNum) {
  return instanceNum <= 1 ? agentType : `${agentType}-${instanceNum}`;
}

// The workspace folder changes rarely; re-resolve it once on demand and keep it
// for a much longer TTL than arbitrary paths, so the hot path never stalls on
// realpathSync while typing, resizing, or polling.
let _workspaceCwd = null;
let _workspaceNorm = '';
let _workspaceTs = 0;
const WORKSPACE_NORM_TTL = 30000;

function invalidateWorkspacePathCache() {
  _workspaceCwd = null;
  _workspaceTs = 0;
}

function normalizedWorkspace() {
  const cwd = workspaceFolder();
  const now = Date.now();
  if (cwd === _workspaceCwd && now - _workspaceTs < WORKSPACE_NORM_TTL) return _workspaceNorm;
  _workspaceCwd = cwd;
  _workspaceNorm = cwd ? normalizedPath(cwd) : '';
  _workspaceTs = now;
  return _workspaceNorm;
}

module.exports = {
  BUILTIN_AGENTS, BUILTIN_AGENT_IDS, AGENTS, AGENT_IDS, derivedAccent, accentChannels, derivedMark,
  validSessionName, AGENT_PRESETS, promptAddAgentPreset, setMirrorStore, writeMirrorStore,
  mirroredAgentEntries, customAgentSpecs, DEFAULT_ENABLED_AGENTS, enabledAgentsChanged,
  rebuildAgentRegistry, registerCustomAgents, customAgentsChanged, freeAgentId, mirroredSessionNames,
  byAgent, parseInstanceId, agentTypeOf, agentSpec, formatInstanceId, invalidateWorkspacePathCache,
  normalizedWorkspace,
};
