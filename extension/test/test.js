const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');

const root = path.resolve(__dirname, '..');
// The machine running the tests may have agent-bus configured: nothing here
// may read that configuration, let alone reach that bus.
process.env.XDG_CONFIG_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmux-xdg-'));
delete process.env.AGENT_BUS_URL;
delete process.env.AGENT_BUS_TOKEN;
const workspace = root;
const calls = [];
const messages = [];
let failPaste = false;
let agentInfoOutput = null;
let holdNextSend = false;
let heldSendCallback = null;
let hangNextCapture = false;
let heldCaptureCallback = null;
let captureOutput = 'terminal frame\n';
let captureResponder = null; // (args) => frame, for multi-step screen flows
let opencodeSessionsJson = null;
let hermesSessionsTable = null;
let devinSessionsJson = null;
let agyConversationsTable = null;
let warningAnswer;
let infoAnswer;
const infoCalls = [];
let quickPickAnswer;
let quickPickItems = null;
let sessionListOutput = null;
let adoptListOutput = null;
let othersListOutput = null;
let hostListOutput = null;
let sessionAttachMetaOutput = '0\t1\n';
const subSessions = new Map();
let trackNewSessions = false;
let foreignStates = null; // queue of "command\tstate" answers for a foreign pane
let warningCalls = [];
let callerSession = null; // what `display-message -t %N '#{session_name}'` answers
const outputLines = [];
const settings = new Map([
  ['codexArgs', '--no-alt-screen'],
  ['codexFullAccess', true],
  ['codexReadClaudeRules', true],
  ['sessionPrefix', 'tmux_'],
  ['codexSessionPrefix', 'codex_'],
  ['opencodeArgs', '--auto'],
  ['hermesArgs', '--cli --yolo'],
  ['hermesSessionPrefix', 'tmux_hermes_'],
  ['opencodeSessionPrefix', 'tmux_opencode_'],
  ['antigravityArgs', '--dangerously-skip-permissions'],
  ['antigravitySessionPrefix', 'tmux_agy_'],
  ['devinArgs', ''],
  ['devinSessionPrefix', 'tmux_devin_'],
  ['scrollbackLines', 1000],
  // Keep tests hermetic: no ledger writes into the repo, no real transports,
  // no hook assets, no telemetry reads.
  ['eventLog', false],
  ['transport', 'poll'],
  ['stateHooks', false],
  ['telemetry', false],
  ['notifyPrompts', false],
  ['promptHistory', false],
  ['tmuxStatusBar', false],
  // Legacy paste/scrape delivery keeps the historical contract assertions valid;
  // the file channel gets its own hermetic tests.
  ['fileChannel', false],
]);

function execFile(command, args, options, callback) {
  calls.push({ command, args: [...args] });
  if (command === 'opencode') {
    if (opencodeSessionsJson == null) return callback(new Error('opencode not installed'), '', '');
    return callback(null, opencodeSessionsJson, '');
  }
  if (command === 'hermes') {
    if (args[0] === 'sessions' && args[1] === 'list') return callback(null, hermesSessionsTable || '', '');
    if (args[0] === 'profile' && args[1] === 'create') {
      const root = process.env.HERMES_HOME || path.join(os.homedir(), '.hermes');
      const dir = path.join(root, 'profiles', args[2]);
      try {
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, 'config.yaml'), 'model: {}\n');
      } catch { /* readonly */ }
      return callback(null, `Profile '${args[2]}' created\n`, '');
    }
    return callback(null, '', '');
  }
  if (command === 'devin') {
    if (args[0] === 'list') {
      if (devinSessionsJson == null) return callback(new Error('devin not installed'), '', '');
      return callback(null, devinSessionsJson, '');
    }
    if (args[0] === 'rm') {
      return callback(null, 'Session deleted.\n', '');
    }
    return callback(null, '', '');
  }
  if (command === 'agy') {
    if (args[0] === 'conversations' && args[1] === 'list') {
      if (agyConversationsTable == null) return callback(new Error('agy not installed'), '', '');
      return callback(null, agyConversationsTable, '');
    }
    return callback(null, '', '');
  }
  if (command !== 'tmux') return callback(null, '', '');
  // A small stateful server for the subfolder tests: it remembers the sessions
  // it is asked to create (path, workspace stamp, session options) and answers
  // every probe from that record — anything it was not asked to create does
  // not exist.
  if (trackNewSessions) {
    const bare = (target) => String(target || '').replace(/^=|:$/g, '');
    if (args[0] === 'new-session') {
      const stamp = args.indexOf('@agentmux_root');
      const name = args[args.indexOf('-s') + 1];
      subSessions.set(name, {
        path: args[args.indexOf('-c') + 1],
        root: stamp >= 0 ? args[stamp + 1] : '',
        agent: name.startsWith('codex_') ? 'codex' : 'claude',
        options: {},
      });
      return callback(null, '', '');
    }
    if (args[0] === 'kill-session') {
      subSessions.delete(bare(args[args.indexOf('-t') + 1]));
      return callback(null, '', '');
    }
    if (args[0] === 'set-option' && !args.includes('-p')) {
      const session = subSessions.get(bare(args[args.indexOf('-t') + 1]));
      if (session) session.options[args.at(-2)] = args.at(-1);
      return callback(null, '', '');
    }
    if (args[0] === 'list-sessions') {
      const format = args[args.indexOf('-F') + 1];
      const lines = [...subSessions].map(([name, session]) => format.replace(/#\{([^}]+)\}/g, (_, key) => (
        key === 'session_name' ? name
          : key === 'session_path' ? session.path
          : key === '@agentmux_root' ? session.root
          : session.options[key] || ''
      )));
      return callback(null, lines.join('\n') + (lines.length ? '\n' : ''), '');
    }
    if (args[0] === 'display-message' && !subSessions.has(bare(args[args.indexOf('-t') + 1]))) {
      return callback(null, '\n', '');
    }
  }
  if (args[0] === 'display-message' && callerSession && args.at(-1) === '#{session_name}') {
    return callback(null, callerSession + '\n', '');
  }
  if (args[0] === 'display-message' && foreignStates && args.some((a) => a.includes('#{pane_current_command}\t#{@agentmux_state}'))) {
    return callback(null, (foreignStates.length > 1 ? foreignStates.shift() : foreignStates[0]) + '\n', '');
  }
  if (args[0] === 'display-message') {
    const format = args[args.length - 1];
    // Sessions the fake server was asked to create in a subfolder answer with
    // the path and workspace stamp they were created with.
    const sub = subSessions.get(String(args[args.indexOf('-t') + 1] || '').replace(/^=|:$/g, ''));
    if (format === '#{session_path}\t#{@agentmux_root}') {
      if (sub) return callback(null, `${sub.path}\t${sub.root}\n`, '');
      const target = args[args.indexOf('-t') + 1] || '';
      // Sessions named *_other belong to a different project, so ownership
      // checks on them must fail exactly as they would in reality.
      if (target.includes('_other')) return callback(null, '/tmp/another-project\n', '');
      // tmux 3.4 answers a MISSING '=name:' target with exit 0 and an empty
      // line instead of an error, which is what *_missing reproduces here.
      // A *_legacy session exists ONLY under its path-hashed name, the way an
      // older AgentMux would have created it.
      if (target.includes('_legacy')) return callback(null, /-[0-9a-f]{8}:?$/.test(target) ? workspace + '\n' : '\n', '');
      if (target.includes('_missing')) return callback(null, '\n', '');
      return callback(null, workspace + '\n', '');
    }
    if (format.includes('@claude_tmux_agent')) {
      if (sub) {
        return callback(null, `${sub.path}\t${sub.agent}\t1\t${sub.agent}\t1700000000\tgen-a\t\t\t\t4242\t999\t0\t\t${sub.root}\t\n`, '');
      }
      if (agentInfoOutput != null) return callback(null, workspace + '\t' + agentInfoOutput, '');
      const target = args[args.indexOf('-t') + 1];
      // Same conventions as #{session_path} above: a *_other session lives in a
      // different project, and a *_missing target does not exist at all (tmux
      // 3.4 still exits 0 for it, with every field empty).
      if (target.includes('_other')) return callback(null, '/tmp/another-project\tclaude\t1\tclaude\t1700000000\tgen-a\n', '');
      if (target.includes('_missing')) return callback(null, '\t\t\t\t\t\n', '');
      const agent = target.includes('tmux_hermes_') ? 'hermes'
        : target.includes('tmux_opencode_') ? 'opencode'
        : target.includes('tmux_agy_') ? 'antigravity'
        : target.includes('tmux_devin_') ? 'devin'
        : target.includes('codex_') ? 'codex' : 'claude';
      return callback(null, `${workspace}\t${agent}\t1\t${agent}\t1700000000\tgen-a\n`, '');
    }
    if (format === '#{session_attached}\t#{session_windows}') {
      return callback(null, sessionAttachMetaOutput, '');
    }
    return callback(null, '2,3,80,24,1700000000,240,0\n', '');
  }
  if (args[0] === 'list-sessions') {
    // The adopt probe asks for a different format than the cleanup/mirror
    // listing; answering it with the other format's columns would feed paths
    // into the flag field.
    if (args.some((a) => a.includes('@agentmux_adopt'))) {
      return callback(null, adoptListOutput || '', '');
    }
    // Machine-wide host session manager listing.
    if (hostListOutput != null && args.some((a) => a.includes('#{session_windows}') && a.includes('#{pane_current_command}'))) {
      return callback(null, hostListOutput, '');
    }
    // Same for the machine-wide roster behind "agents in other workspaces".
    if (args.some((a) => a.includes('#{pane_current_command}'))) {
      return callback(null, othersListOutput || '', '');
    }
    if (sessionListOutput != null) return callback(null, sessionListOutput, '');
  }
  if (args[0] === 'capture-pane') {
    // Live ticks fuse the meta display-message into the same invocation.
    if (hangNextCapture) {
      hangNextCapture = false;
      heldCaptureCallback = callback;
      return;
    }
    if (captureResponder) return callback(null, captureResponder(args), '');
    const fused = args.includes(';');
    return callback(null, captureOutput + (fused ? '\x1f2,3,80,24,1700000000,240,0\n' : ''), '');
  }
  if (args[0] === 'paste-buffer' && failPaste) return callback(new Error('simulated paste failure'), '', '');
  if (args[0] === 'send-keys' && args.includes('-H') && holdNextSend) {
    holdNextSend = false;
    heldSendCallback = callback;
    return;
  }
  callback(null, '', '');
}

// The presence loop posts 'agents' asynchronously, so "the last message" is not
// a stable way to assert about a specific one: look up the newest of a type.
function byAgentIds(make) {
  const out = {};
  for (const id of AGENT_IDS) out[id] = make(id);
  return out;
}

function lastOfType(type) {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].type === type) return messages[i];
  }
  return null;
}

const state = new Map();
const executedCommands = [];
const clipboardWrites = [];
const openedDocuments = [];
let inputBoxAnswer;
const vscode = {
  workspace: {
    workspaceFolders: [{ uri: { fsPath: workspace } }],
    openTextDocument: async (uri) => ({ uri, fsPath: uri?.fsPath || String(uri) }),
    getConfiguration(section) {
      if (section === 'terminal.integrated') return { get: () => undefined };
      return {
        get: (key) => settings.get(key),
        // The free-mode roster is read and written per scope; the test host
        // models a single (user-level) scope.
        inspect: (key) => ({ globalValue: settings.get(key) }),
        update: async (key, value) => settings.set(key, value),
      };
    },
  },
  window: {
    showWarningMessage: async (...a) => { warningCalls.push(a); return warningAnswer; },
    showInformationMessage: async (...a) => { infoCalls.push(a); return typeof infoAnswer === 'function' ? infoAnswer(...a) : infoAnswer; },
    showErrorMessage: async () => undefined,
    showInputBox: async () => inputBoxAnswer,
    showTextDocument: async (doc, opts) => { openedDocuments.push({ doc, opts }); return {}; },
    showQuickPick: async (items, opts) => {
      quickPickItems = await items;
      return typeof quickPickAnswer === 'function' ? quickPickAnswer(quickPickItems, opts) : quickPickAnswer;
    },
    createOutputChannel: () => ({
      appendLine: (line) => outputLines.push(line),
      show: () => {},
      dispose: () => {},
    }),
  },
  env: { clipboard: { writeText: async (text) => { clipboardWrites.push(text); } } },
  commands: { executeCommand: async (name) => { executedCommands.push(name); } },
  ConfigurationTarget: { Global: 1, Workspace: 2, WorkspaceFolder: 3 },
  Uri: {
    joinPath: (...parts) => parts.join('/'),
    file: (fsPath) => ({ fsPath, scheme: 'file' }),
  },
};

// The extension is a set of CommonJS modules (extension.js + src/). They are
// loaded here by a small loader instead of Node's own so that every module
// sees the mocked `vscode` and `child_process`, and all of them run in ONE vm
// context: objects cross module boundaries constantly, and a context per module
// would give each its own Map/Array/Promise.
const context = vm.createContext({
  Buffer,
  console,
  process,
  setTimeout,
  clearTimeout,
  setInterval,
  clearInterval,
});
const loadedModules = new Map();
function loadModule(file) {
  const cached = loadedModules.get(file);
  if (cached) return cached.exports;
  const mod = { exports: {} };
  loadedModules.set(file, mod);
  const wrapper = vm.runInContext(
    `(function (module, exports, require, __dirname, __filename) {${fs.readFileSync(file, 'utf8')}\n})`,
    context,
    { filename: file }
  );
  const localRequire = (id) => {
    if (id === 'vscode') return vscode;
    if (id === 'child_process') return { execFile };
    if (id.startsWith('.')) return loadModule(require.resolve(path.resolve(path.dirname(file), id)));
    return require(id);
  };
  wrapper(mod, mod.exports, localRequire, path.dirname(file), file);
  return mod.exports;
}
loadModule(path.join(root, 'extension.js'));
// Tests reach for internals by name, wherever they live: a name is exported by
// exactly one module, so the union of every module's exports is unambiguous.
const internals = {};
for (const [file, mod] of loadedModules) {
  if (file === path.join(root, 'extension.js')) continue;
  for (const [name, value] of Object.entries(mod.exports)) {
    assert.ok(!(name in internals), `${name} is exported by two modules`);
    internals[name] = value;
  }
}
// Source-level assertions read the extension as one text, as when it was one file.
const source = [...loadedModules.keys()].map((file) => fs.readFileSync(file, 'utf8')).join('\n');
const {
  ClaudeTmuxView, sessionName, accentChannels, derivedAccent, derivedMark, paneIdentity,
  identityMatches, STATE_HOOK_SCRIPT, setStateHookDir, codexHookArgs, tomlString, listPiSessions,
  piSessionDir, piExtensionPath, ensurePiExtension, removePiExtension, PI_EXTENSION,
  customAgentSpecs, registerCustomAgents, freeAgentId, mirroredSessionNames, baseSessionName,
  baseSessionNameForInstance, parseInstanceId, agentTypeOf, agentSpec, formatInstanceId,
  matchSessionToAgentType, formatTerminalPath, uriToHostPath, setMirrorStore, codexLaunchArgs,
  CODEX_CLAUDE_RULES, agentSessionInfo, extractMarkedBlock, sourceHandoffPrompt, findingsPrompt,
  splitFusedCapture, diffFrameLines, TmuxControlClient, listCodexSessions, readFirstJsonLine,
  TranscriptTail, listSessions, AGENTS, AGENT_IDS, BUILTIN_AGENT_IDS, DEFAULT_ENABLED_AGENTS,
  rebuildAgentRegistry, enabledAgentsChanged, launchArgs, paneLooksLikeAgent, listOpencodeSessions,
  listHermesSessions, listDevinSessions, detectionRules, detectState, detectionContext, isRuleLine,
  explainDetection, DETECTION_REGIONS, OPENCODE_PLUGIN, ensureOpencodePlugin, removeOpencodePlugin,
  opencodePluginPath, AGENT_PRESETS, setTmuxTimeouts, limitWindow, extractLimitWindows,
  rateLimitsFromRollout, userHasClaudeStatusline, ensureStateHookAssets, limitsFromCodexbar,
  limitsFromAgy, limitsFromClaudeOauth, agyWindowMinutes, parseAgyConversationsList,
  agyConversationIdForPanePid, resolveAgyPaneTitle, setAgyProcRoot, claudePromptHasDraft,
  idePickerOptions, readIdeLocks, lockCoversPath, lockMatchesFolders, parseOtherAgents,
  summarizeOtherAgents, parseHostSessions, HOST_SESSIONS_FORMAT, skillPath, agentmuxSkillText,
  ensureSkill, removeSkill, refreshInstalledSkills, SKILL_MARKER,
  safeRemoteUrl, remoteSlug, cloudRepositoryState, cloudRepositoryLines,
  invalidateWorkspacePathCache, formatClaudeTranscript, formatCodexTranscript,
  formatPiTranscript, formatTmuxCapture, conversationFileName,
} = internals;

function makeProvider() {
  const provider = new ClaudeTmuxView({
    extensionUri: root,
    subscriptions: [],
    workspaceState: {
      get: (key) => state.get(key),
      update: async (key, value) => state.set(key, value),
    },
  });
  provider.view = {
    visible: true,
    webview: { postMessage: (message) => messages.push(message) },
  };
  return provider;
}

function sendCalls() {
  return calls.filter((call) => call.command === 'tmux' && call.args[0] === 'send-keys' && call.args.includes('-H'));
}

function decodeSendCalls(list) {
  const bytes = [];
  for (const call of list) {
    const index = call.args.indexOf('-H');
    for (const hex of call.args.slice(index + 1)) bytes.push(parseInt(hex, 16));
  }
  return Buffer.from(bytes).toString('utf8');
}

function deliveredInput() {
  let result = '';
  for (const call of calls) {
    if (call.args[0] === 'set-buffer') result += call.args.at(-1);
    if (call.args[0] === 'send-keys' && call.args.includes('-H')) result += decodeSendCalls([call]);
  }
  return result;
}

async function waitForFlush(provider, agent) {
  await new Promise((resolve) => setTimeout(resolve, 30));
  await provider.inputQueues[agent].chain;
}

async function run() {
  const args = codexLaunchArgs();
  assert.match(args, /--no-alt-screen/);
  assert.match(args, /--dangerously-bypass-approvals-and-sandbox/);
  assert.match(args, /developer_instructions=/);
  assert.match(CODEX_CLAUDE_RULES, /every Markdown file under the workspace \.claude directory/);

  settings.set('codexArgs', '--sandbox read-only');
  assert.doesNotMatch(codexLaunchArgs(), /--dangerously-bypass-approvals-and-sandbox/);
  settings.set('codexArgs', '--no-alt-screen');

  agentInfoOutput = '\t\tzsh\t1700000000\tgen-a\n';
  const shellOnly = await agentSessionInfo('codex', 'codex_claude-tmux-sidebar');
  assert.deepStrictEqual(
    { exists: shellOnly.exists, ready: shellOnly.ready, shell: shellOnly.shell, command: shellOnly.command },
    { exists: true, ready: false, shell: true, command: 'zsh' },
    'an existing shell must not be mistaken for a running agent'
  );
  agentInfoOutput = null;

  settings.set('codexArgs', `--no-alt-screen -c 'developer_instructions="custom"'`);
  assert.doesNotMatch(codexLaunchArgs(), /workspace \.claude directory/);
  settings.set('codexArgs', '--no-alt-screen');

  // ---- Codex native lifecycle hooks -----------------------------------------------------
  // notify could only ever report `done`; the hook set reports the whole
  // lifecycle, PermissionRequest included (real approval detection, not a guess
  // at prompt wording). Verified against the CLI, which prints "hook: <Event>"
  // for each one as it runs.
  const hookDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmux-hooks-'));
  setStateHookDir(hookDir);
  settings.set('stateHooks', true);
  const hooked = codexLaunchArgs();
  for (const event of ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'PermissionRequest', 'Stop']) {
    assert.ok(hooked.includes(`hooks.${event}=[`), `codex launch must register the ${event} hook`);
  }
  assert.match(hooked, /notify=/, 'notify stays as the fallback for a user who declines the hook trust prompt');
  assert.ok(hooked.includes('-c '), 'hooks travel per launch as -c overrides, never into the user\'s config.toml');

  // Assert the generated TOML on its own, where the outer shell quoting of the
  // -c argument does not obscure it. The script path is shell-quoted INSIDE the
  // TOML string because Codex runs a hook `command` as a shell command line —
  // an unquoted macOS path ("Application Support") would otherwise split.
  const hookArgs = codexHookArgs('/opt/Application Support/agentmux-state.sh');
  const byEvent = {};
  for (const arg of hookArgs) {
    const m = /^-c '(hooks\.([A-Za-z]+)=.*)'$/s.exec(arg.replace(/'"'"'/g, "'"));
    assert.ok(m, `each hook is one -c override: ${arg}`);
    byEvent[m[2]] = m[1];
  }
  assert.strictEqual(
    byEvent.PermissionRequest,
    `hooks.PermissionRequest=[{matcher="*",hooks=[{type="command",command="'/opt/Application Support/agentmux-state.sh' needs-input"}]}]`,
    'PermissionRequest stamps needs-input, with a path safe to hand to a shell');
  assert.ok(byEvent.SessionStart.includes('matcher="startup|resume|clear"')
    && byEvent.SessionStart.includes(' register"'),
    'SessionStart only registers the conversation id — a session that just started has not finished');
  assert.ok(byEvent.Stop.includes(' done"') && !byEvent.Stop.includes('matcher'));

  settings.set('codexHooks', false);
  assert.doesNotMatch(codexLaunchArgs(), /hooks\./, 'claudeTmux.codexHooks=false drops the hook set');
  assert.match(codexLaunchArgs(), /notify=/, '…but notify still reports done');
  settings.set('codexHooks', true);

  settings.set('codexArgs', `--no-alt-screen -c 'hooks.Stop=[]'`);
  assert.doesNotMatch(codexLaunchArgs(), /hooks\.PermissionRequest/,
    'an explicit hooks override in codexArgs wins outright');
  settings.set('codexArgs', '--no-alt-screen');

  // Codex's one-time "trust these hook commands" prompt genuinely waits for a key.
  assert.strictEqual(detectState('codex', detectionContext('⚠ 2 hooks need review before they can run.')).status,
    'needs-input', 'the hook trust prompt is waiting for the user');
  assert.strictEqual(detectState('codex', detectionContext('Press t to trust all; enter to review hooks; esc to close')).status,
    'needs-input');

  // The shared hook script reads its JSON payload once and serves both CLIs.
  assert.match(STATE_HOOK_SCRIPT, /head -c 24000/, 'the payload is read once, bounded, with room for the task list');
  assert.match(STATE_HOOK_SCRIPT, /background_tasks/, 'a "done" is re-checked against running background tasks');
  assert.match(STATE_HOOK_SCRIPT, /"session_id"/, 'the conversation id is captured for exact resume');
  assert.match(STATE_HOOK_SCRIPT, /if \[ "\$state" != "register" \]/,
    'register records identity without claiming a state');
  assert.strictEqual(fs.readFileSync(path.join(hookDir, 'agentmux-state.sh'), 'utf8'), STATE_HOOK_SCRIPT,
    'the shared script is materialized before it is referenced');
  // A path with a quote must not break out of the TOML string it travels in.
  assert.strictEqual(tomlString('a"b\\c'), '"a\\"b\\\\c"');
  settings.set('stateHooks', false);
  setStateHookDir(null);
  fs.rmSync(hookDir, { recursive: true, force: true });

  const provider = makeProvider();
  calls.length = 0;
  await provider.runAgentCommand('codex', 'codex_claude-tmux-sidebar', 'codex');
  await provider.runAgentCommand('codex', 'codex_claude-tmux-sidebar', 'codex');
  const generations = calls
    .filter((call) => call.args.includes('@claude_tmux_generation'))
    .map((call) => call.args.at(-1));
  assert.strictEqual(new Set(generations).size, 2, 'each managed agent launch must receive a new generation identity');
  calls.length = 0;
  const burst = 'abcdefghij'.repeat(20);
  for (const char of burst) provider.queueInput('codex', char);
  provider.activeAgent = 'claude';
  await waitForFlush(provider, 'codex');
  assert.strictEqual(sendCalls().length, 1, 'a 200-character burst should use one tmux send');
  assert.strictEqual(decodeSendCalls(sendCalls()), burst, 'batched input must preserve bytes and target agent');

  calls.length = 0;
  provider.queueInput('codex', 'y');
  await waitForFlush(provider, 'codex');
  assert.strictEqual(sendCalls().length, 1, 'a warm-cache keystroke must still be delivered');
  assert.strictEqual(calls[0].args[0], 'send-keys', 'a keystroke with a warm session cache must go straight to tmux send-keys, with no per-key session lookups');

  calls.length = 0;
  holdNextSend = true;
  provider.queueInput('codex', 'a', true);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.ok(heldSendCallback, 'the first send should be in flight');
  provider.queueInput('codex', 'b');
  provider.queueInput('codex', 'c');
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.strictEqual(sendCalls().length, 1, 'pending input must merge while one tmux send is in flight');
  const releaseSend = heldSendCallback;
  heldSendCallback = null;
  releaseSend(null, '', '');
  await provider.inputQueues.codex.chain;
  assert.strictEqual(sendCalls().length, 2, 'merged pending input should use one follow-up send');
  assert.strictEqual(decodeSendCalls(sendCalls()), 'abc', 'the input pump must preserve byte order');

  calls.length = 0;
  provider.queueInput('codex', 'flush-before-operation');
  await provider.withInputSuspended('codex', async () => true);
  assert.strictEqual(decodeSendCalls(sendCalls()), 'flush-before-operation', 'session operations must flush pending input instead of dropping it');

  calls.length = 0;
  holdNextSend = true;
  provider.queueInput('codex', 'x', true);
  await new Promise((resolve) => setTimeout(resolve, 0));
  provider.queueInput('codex', 'y');
  provider.queueInput('codex', 'z');
  await new Promise((resolve) => setTimeout(resolve, 20));
  const failHeldSend = heldSendCallback;
  heldSendCallback = null;
  failHeldSend(new Error('simulated send failure'), '', '');
  await provider.inputQueues.codex.chain;
  assert.strictEqual(provider.inputQueues.codex.data, '', 'unattempted input must be discarded explicitly after a failed send');
  assert.strictEqual(messages.at(-1).pendingBytes, 2, 'the UI must report how much later input was discarded');
  calls.length = 0;
  await provider.queueInput('codex', 'w', true);
  assert.strictEqual(decodeSendCalls(sendCalls()), 'w', 'discarded input must not be replayed into a restarted session');

  calls.length = 0;
  provider.queueInput('codex', 'must-not-cross-workspaces');
  vscode.workspace.workspaceFolders[0].uri.fsPath = workspace + '-other';
  await waitForFlush(provider, 'codex');
  assert.strictEqual(sendCalls().length, 0, 'queued input must be dropped after a workspace change');
  vscode.workspace.workspaceFolders[0].uri.fsPath = workspace;

  calls.length = 0;
  const paste = 'à🙂0123456789\n'.repeat(700);
  await provider.queueInput('codex', paste, true);
  assert.strictEqual(deliveredInput(), paste, 'large UTF-8 paste must preserve exact content');
  assert.strictEqual(calls.filter((call) => call.args[0] === 'paste-buffer').length, 1, 'large paste should use one bracketed tmux paste');

  calls.length = 0;
  provider.activeAgent = 'codex';
  provider.agentState.codex.historyMode = false;
  await provider.tickOnce(true);
  let captures = calls.filter((call) => call.args[0] === 'capture-pane');
  assert.ok(!captures[0].args.includes('-S'), 'live polling must not capture scrollback');
  calls.length = 0;
  provider.agentState.codex.historyMode = true;
  provider.agentState.codex.historyPending = true;
  await provider.tickOnce(true);
  captures = calls.filter((call) => call.args[0] === 'capture-pane');
  assert.deepStrictEqual(captures[0].args.slice(0, 5), ['capture-pane', '-p', '-e', '-S', '-1000']);
  calls.length = 0;
  await provider.tickOnce(false);
  captures = calls.filter((call) => call.args[0] === 'capture-pane');
  assert.ok(!captures[0].args.includes('-S'), 'history must be captured once, not on every refresh');

  provider.agentState.codex.historyMode = false;
  provider.agentState.codex.lastLiveFrame = 'terminal frame\n';
  provider.agentState.codex.lastMeta = '2,3,80,24,1700000000,240';
  calls.length = 0;
  await provider.tickOnce(false);
  assert.strictEqual(calls.length, 1, 'an unchanged warm live tick must cost exactly one tmux process (fused capture+meta)');

  // ---- fused capture + line-delta transport ---------------------------------
  const fusedSplit = splitFusedCapture('line1\nline2\n\x1f1,2,80,24,1700000000,240,0\n');
  assert.strictEqual(fusedSplit.frame, 'line1\nline2\n');
  assert.strictEqual(fusedSplit.meta, '1,2,80,24,1700000000,240,0');
  const trickySplit = splitFusedCapture('pane text with \x1f inside\n');
  assert.strictEqual(trickySplit.frame, 'pane text with \x1f inside\n', 'pane bytes must never be mistaken for the meta sentinel');
  assert.strictEqual(trickySplit.meta, null);
  // tmux 3.4 (Ubuntu 24.04) octal-escapes control characters in display-message
  // output: the sentinel arrives as the literal text "\037". Without this the
  // cursor meta never parses over Remote-SSH hosts running such tmux, and the
  // meta line renders as an extra pane row that jitters the follow scroll.
  const escapedSplit = splitFusedCapture('line1\nline2\n\\0371,2,80,24,1700000000,240,0\n');
  assert.strictEqual(escapedSplit.meta, '1,2,80,24,1700000000,240,0', 'octal-escaped sentinels must still yield cursor meta');
  assert.strictEqual(escapedSplit.frame, 'line1\nline2\n', 'the escaped meta line must never render as pane text');
  const escapedTricky = splitFusedCapture('pane text with a literal \\037 inside\n');
  assert.strictEqual(escapedTricky.meta, null, 'a bare escaped sentinel in pane text must not be mistaken for meta');
  const leakedEscaped = splitFusedCapture('line1\nstale\\0379,9,99,99,1700000000,5,0\nline2\n\\0371,2,80,24,1700000000,240,0\n');
  assert.strictEqual(leakedEscaped.meta, '1,2,80,24,1700000000,240,0');
  assert.strictEqual(leakedEscaped.frame, 'line1\nline2\n', 'leaked escaped meta lines must be stripped like raw ones');
  assert.strictEqual(diffFrameLines(['a', 'b', 'c', ''], ['a', 'X', 'c', ''], 100).length, 1);
  assert.strictEqual(diffFrameLines(['a', 'b'], ['a', 'b', 'c'], 100), null, 'row-count changes require a full frame');

  captureOutput = Array.from({ length: 20 }, (_, i) => 'row ' + i).join('\n') + '\n';
  provider.resetLiveFrame('codex');
  messages.length = 0;
  await provider.tickOnce(true);
  const fullFrameMsg = messages.filter((msg) => msg.type === 'frame').at(-1);
  assert.ok(fullFrameMsg.frame && !fullFrameMsg.delta, 'a forced tick sends the full frame');
  assert.strictEqual(fullFrameMsg.meta, '2,3,80,24,1700000000,240,0', 'cursor meta must ride fused with the frame it describes');
  captureOutput = captureOutput.replace('row 7', 'row 7 CHANGED');
  messages.length = 0;
  await provider.tickOnce(false);
  const deltaMsg = messages.filter((msg) => msg.type === 'frame').at(-1);
  assert.strictEqual(deltaMsg.frame, null, 'small changes must travel as line deltas');
  assert.strictEqual(JSON.stringify(deltaMsg.delta.changes), '[[7,"row 7 CHANGED"]]');
  assert.strictEqual(deltaMsg.delta.baseSeq + 1, deltaMsg.delta.seq, 'deltas must chain by sequence number');
  captureOutput = 'terminal frame\n';
  provider.resetLiveFrame('codex');

  // ---- adaptive cadence -------------------------------------------------------
  provider._lastInputAt = Date.now();
  assert.ok(provider.nextTickDelay() <= 120, 'typing must run the loop hot');
  provider._lastInputAt = 0;
  provider._lastFrameChangeAt = 0;
  assert.ok(provider.nextTickDelay() >= 400, 'a static pane must decay the loop');
  provider._eventSourceLive = true;
  assert.ok(provider.nextTickDelay() >= 500, 'a live push source demotes polling to a watchdog');
  provider._eventSourceLive = false;

  // ---- control-mode client fundamentals ----------------------------------------
  assert.strictEqual(TmuxControlClient.quoteArg("it's"), "'it'\\''s'");
  assert.ok(TmuxControlClient.controlSafe(['display-message', '-p', '#{pane_id}']));
  assert.ok(!TmuxControlClient.controlSafe(['set-buffer', '--', 'multi\nline']), 'multiline payloads must stay on execFile');

  // A ';'-fused argv must be written as ONE CONTROL LINE PER COMMAND: a line
  // always yields exactly one %begin/%end block on every tmux version, while
  // ';'-fused lines yield a version-dependent block count that desynchronized
  // the reply queue (stuck input, meta lines leaking into rendered frames).
  const ctl = new TmuxControlClient();
  const written = [];
  ctl.proc = { exitCode: null, stdin: { write: (s) => written.push(s) } };
  ctl.alive = true;
  const fusedExec = ctl.exec(['capture-pane', '-p', ';', 'display-message', '-p', 'x']);
  assert.deepStrictEqual(
    written.join('').split('\n').filter(Boolean),
    ["'capture-pane' '-p'", "'display-message' '-p' 'x'"],
    'fused argv must become one control line per command'
  );
  assert.strictEqual(ctl.pending.length, 2, 'one reply slot per control line');
  ctl.onLine('%begin 1 1 1');
  ctl.onLine('frame');
  ctl.onLine('%end 1 1 1');
  ctl.onLine('%begin 1 2 1');
  ctl.onLine('\x1f1,2,80,24,1,0,0');
  ctl.onLine('%end 1 2 1');
  const fusedReply = await fusedExec;
  assert.strictEqual(fusedReply.ok, true);
  assert.strictEqual(fusedReply.out, 'frame\n\x1f1,2,80,24,1,0,0\n', 'both blocks must resolve the single fused call in order');
  assert.strictEqual(ctl.pending.length, 0);

  // A dead control client must mark failures as transport-level, so idempotent
  // commands can fail over to execFile instead of reading as "no session".
  const dyingCtl = new TmuxControlClient();
  dyingCtl.proc = { exitCode: null, stdin: { write: () => {} }, kill: () => {} };
  dyingCtl.alive = true;
  const inflight = dyingCtl.exec(['capture-pane', '-p']);
  dyingCtl.destroy(true);
  const flushed = await inflight;
  assert.strictEqual(flushed.ok, false);
  assert.strictEqual(flushed.transportFailed, true, 'control-client death must be distinguishable from a tmux error reply');

  // A caller's own timeout gives up on ITS command only: the client stays up,
  // the late reply is swallowed in order, and the next command still answers.
  const slowCtl = new TmuxControlClient();
  slowCtl.proc = { exitCode: null, stdin: { write: () => {} }, kill: () => {} };
  slowCtl.alive = true;
  const slow = slowCtl.exec(['display-message', '-p', 'x'], 30);
  const slowResult = await slow;
  assert.strictEqual(slowResult.timedOut, true, 'a per-command timeout answers timedOut');
  assert.strictEqual(slowResult.transportFailed, undefined, 'without blaming the transport');
  assert.strictEqual(slowCtl.usable(), true, 'and the control client is still alive');
  const next = slowCtl.exec(['display-message', '-p', 'y']);
  // Late reply for the timed-out command, then the real reply for the next one.
  slowCtl.onData('%begin 1 1 0\nstale\n%end 1 1 0\n%begin 1 2 0\nfresh\n%end 1 2 0\n');
  const nextResult = await next;
  assert.strictEqual(nextResult.ok, true);
  assert.strictEqual(nextResult.out, 'fresh\n', 'the queue stays aligned after a swallowed late reply');
  assert.strictEqual(slowCtl.pending.length, 0);
  slowCtl.destroy(false);

  // Defense in depth: a meta line that ever leaks into pane text is stripped.
  const leaked = splitFusedCapture('line1\nstale\x1f9,9,99,99,1700000000,5,0\nline2\n\x1f1,2,80,24,1700000000,240,0\n');
  assert.strictEqual(leaked.meta, '1,2,80,24,1700000000,240,0');
  assert.strictEqual(leaked.frame, 'line1\nline2\n', 'leaked meta lines must never render as pane text');

  const cwd = workspace;
  provider.rememberSession('claude', cwd, 'tmux_claude-tmux-sidebar', true);
  provider.rememberSession('codex', cwd, 'codex_claude-tmux-sidebar', true);
  provider.agentState.claude.present = true;
  provider.agentState.codex.present = true;
  provider.agentState.claude.backgroundPollAt = Date.now();
  calls.length = 0;
  await provider.pollPresence(true);
  assert.strictEqual(
    calls.filter((call) => call.args[0] === 'display-message' && call.args.at(-1).includes('@claude_tmux_agent')).length,
    AGENT_IDS.length,
    'warm presence polling should verify each agent with one tmux process'
  );

  calls.length = 0;
  const resize = provider.setSize(80, 24);
  provider.setSize(90, 30);
  provider.setSize(110, 36);
  await resize;
  const resizeCalls = calls.filter((call) => call.args[0] === 'resize-window');
  assert.ok(resizeCalls.length <= 2, 'concurrent resize requests should coalesce to current plus latest');
  assert.deepStrictEqual(resizeCalls.at(-1).args.slice(-4), ['-x', '110', '-y', '36']);

  provider.activeAgent = 'claude';
  provider.agentState.codex.historyMode = true;
  provider.agentState.codex.historyPending = false;
  provider.agentState.codex.lastFrame = 'cached live frame\n';
  messages.length = 0;
  provider.switchAgent('codex');
  await provider._resizePromise;
  assert.strictEqual(provider.agentState.codex.historyMode, false, 'switching back from history must return to live mode');
  assert.strictEqual(messages.find((message) => message.type === 'activeAgent').cachedFrame, 'cached live frame\n');

  provider.agentState.codex.status = 'working';
  provider.agentState.codex.lastActivity = Date.now() - 5000;
  provider.updateActivity('codex', 'unchanged frame', false);
  assert.strictEqual(provider.agentState.codex.status, 'done');
  provider.updateActivity('codex', 'Approval required\n[y/n]', true);
  assert.strictEqual(provider.agentState.codex.status, 'needs-input');
  provider.agentState.claude.status = 'idle';
  provider.updateActivity('claude', 'typed a', true);
  provider.updateActivity('claude', 'typed ab', true);
  assert.strictEqual(provider.agentState.claude.status, 'idle', 'echoed typing must not claim the agent is working');

  calls.length = 0;
  provider.agentState.claude.present = true;
  provider.agentState.codex.present = true;
  provider.agentState.claude.status = 'idle';
  provider.agentState.codex.status = 'idle';
  messages.length = 0;
  provider.prepareHandoff('claude');
  const collectingId = provider.handoff.id;
  assert.strictEqual(provider.handoff.phase, 'collecting', 'the first click must only open the optional-details phase');
  assert.strictEqual(calls.length, 0, 'opening handoff details must not contact tmux or either agent');
  assert.strictEqual(messages.at(-1).type, 'handoffDetails');
  provider.updateHandoffDetails({ id: collectingId, details: 'Prioritize the SSH regression.' });
  messages.length = 0;
  provider.postHandoffState();
  assert.strictEqual(messages.at(-1).details, 'Prioritize the SSH regression.', 'optional details must survive webview rehydration');
  provider.cancelHandoff(collectingId);
  assert.strictEqual(provider.handoff, null, 'Cancel from optional details must discard the local transaction');
  assert.strictEqual(calls.length, 0, 'Cancel from optional details must not contact an agent');

  provider.prepareHandoff('claude');
  const createId = provider.handoff.id;
  await provider.createHandoff({ id: 'stale-create-id', details: 'must be ignored' });
  assert.strictEqual(provider.handoff.phase, 'collecting', 'a stale Create request must not advance the transaction');
  assert.strictEqual(calls.length, 0, 'a stale Create request must not contact an agent');
  messages.length = 0;
  await provider.createHandoff({ id: createId, details: 'x'.repeat(4001) });
  assert.strictEqual(provider.handoff.phase, 'collecting', 'oversized details must return to the editable first step');
  assert.strictEqual(messages.at(-1).type, 'handoffCreateError');
  assert.strictEqual(calls.length, 0, 'invalid details must not contact an agent');
  const userDetails = 'Preserve the exact public API; prioritize the SSH regression.';
  holdNextSend = true;
  provider.queueInput('claude', '\x04', true);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.ok(heldSendCallback, 'source control input should be held before Create');
  const createAfterQueuedInput = provider.createHandoff({ id: createId, details: userDetails });
  await new Promise((resolve) => setTimeout(resolve, 0));
  agentInfoOutput = '\t\tzsh\t1700000000\tgen-a\n';
  const releaseSourceInput = heldSendCallback;
  heldSendCallback = null;
  releaseSourceInput(null, '', '');
  await createAfterQueuedInput;
  assert.strictEqual(provider.handoff.phase, 'collecting', 'Create must return to details when the source TUI exited');
  assert.strictEqual(calls.filter((call) => call.args[0] === 'set-buffer').length, 0, 'source verification after queued input must prevent a prompt paste into the shell');
  agentInfoOutput = null;
  const originalWaitForHandoffDraftGeneration = provider.waitForHandoffDraft.bind(provider);
  provider.waitForHandoffDraft = async () => 'source-authored briefing';
  calls.length = 0;
  await provider.createHandoff({ id: createId, details: userDetails });
  assert.strictEqual(provider.handoff.phase, 'review', 'Create handoff must generate a reviewable draft');
  assert.strictEqual(provider.handoff.details, userDetails, 'Create must use the exact details carried by its own message');
  assert.match(deliveredInput(), /Preserve the exact public API; prioritize the SSH regression\./);
  assert.match(provider.handoff.texts.continue, /Additional details supplied by the user before generation:/);
  assert.match(provider.handoff.texts.continue, /Preserve the exact public API; prioritize the SSH regression\./);
  provider.waitForHandoffDraft = originalWaitForHandoffDraftGeneration;

  const edited = 'Custom handoff\nkeep this trailing space ';
  const id = 'tx-current';
  const prompt = sourceHandoffPrompt('claude', 'codex', id, 'Keep the public command stable.');
  assert.match(prompt, /specifically from Claude to Codex/);
  assert.match(prompt, /Files and symbols involved/);
  assert.match(prompt, /<USER_HANDOFF_DETAILS>\nKeep the public command stable\.\n<\/USER_HANDOFF_DETAILS>/);
  assert.ok(!prompt.includes(`HANDOFF_BEGIN:${id}`), 'the echoed source prompt must not contain the complete response marker');
  assert.doesNotMatch(sourceHandoffPrompt('claude', 'codex', id), /USER_HANDOFF_DETAILS/, 'empty optional details must remain valid and add no empty prompt section');
  assert.strictEqual(
    extractMarkedBlock(`HANDOFF_BEGIN:tx-old\nstale\nHANDOFF_END:tx-old\nHANDOFF_BEGIN:${id}\nfocused context\nHANDOFF_END:${id}`, 'HANDOFF', id),
    'focused context',
    'only the current complete transaction block should be extracted'
  );
  const preview = provider.composeHandoffText({
    id, source: 'claude', target: 'codex', authored: 'focused context', ackToken: 'abcdefghijklmnopqrstuvwx',
    repository: { branch: 'main', head: 'abc123', status: '(clean)', diff: '(none)', staged: '(none)' },
  }, 'continue');
  assert.ok(!preview.includes('HANDOFF_ACK:abcdefghijklmnopqrstuvwx'), 'the delivered prompt must not contain the complete ACK marker that the pane echo could spoof');

  provider.handoff = {
    id: 'tx-rehydrate', source: 'claude', target: 'codex', phase: 'review',
    texts: { continue: 'original', reviewOnly: 'review', reviewFix: 'fix' },
  };
  provider.updateHandoffDraft({ id: 'tx-rehydrate', mode: 'continue', text: 'edited and persisted' });
  messages.length = 0;
  provider.postHandoffState();
  assert.strictEqual(messages.at(-1).continue, 'edited and persisted', 'a recreated webview must receive the latest editable handoff draft');

  const originalWaitForHandoffAck = provider.waitForHandoffAck.bind(provider);
  provider.waitForHandoffAck = async () => {};
  provider.handoff = {
    id, source: 'claude', target: 'codex', phase: 'review',
    ackToken: 'current-secret-token',
    texts: { continue: edited, reviewOnly: edited, reviewFix: edited },
  };
  await provider.confirmHandoff({
    id, source: 'claude', target: 'codex', mode: 'continue',
    text: 'Custom handoff\nHANDOFF_ACK:current-secret-token',
  });
  assert.strictEqual(provider.handoff.phase, 'review', 'a draft containing the current ACK marker must be rejected');
  assert.strictEqual(lastOfType('handoffResult').ok, false);
  calls.length = 0;
  holdNextSend = true;
  provider.queueInput('codex', '\x04', true);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.ok(heldSendCallback, 'target control input should be held before Send handoff');
  const confirmAfterQueuedInput = provider.confirmHandoff({ id, source: 'claude', target: 'codex', mode: 'continue', text: edited });
  await new Promise((resolve) => setTimeout(resolve, 0));
  agentInfoOutput = '\t\tzsh\t1700000000\tgen-a\n';
  const releaseTargetInput = heldSendCallback;
  heldSendCallback = null;
  releaseTargetInput(null, '', '');
  await confirmAfterQueuedInput;
  assert.strictEqual(provider.handoff.phase, 'review', 'target validation must run after queued input is flushed');
  assert.strictEqual(calls.filter((call) => call.args[0] === 'set-buffer').length, 0, 'target validation after queued input must prevent a handoff paste into the shell');
  agentInfoOutput = null;
  calls.length = 0;
  failPaste = true;
  await provider.confirmHandoff({ id, source: 'claude', target: 'codex', mode: 'continue', text: edited });
  assert.strictEqual(provider.writerAgent, null, 'failed delivery must not transfer Pair Mode ownership');
  assert.strictEqual(provider.handoff.phase, 'review', 'failed delivery must return to the editable review phase');
  assert.ok(lastOfType('handoffResult'), 'a failed delivery must report a handoff result');
  assert.strictEqual(lastOfType('handoffResult').ok, false);
  failPaste = false;
  calls.length = 0;
  await provider.confirmHandoff({ id, source: 'claude', target: 'codex', mode: 'continue', text: edited });
  assert.strictEqual(provider.writerAgent, null, 'delivery alone must not transfer Pair Mode ownership');
  assert.strictEqual(provider.handoff.phase, 'awaitingAck');
  assert.strictEqual(provider.handoff.targetCreated, '1700000000', 'handoff delivery must pin the target tmux session identity');
  assert.strictEqual(provider.handoff.targetGeneration, 'gen-a', 'handoff delivery must pin the target agent generation');
  assert.strictEqual(deliveredInput(), edited + '\r', 'handoff editor text must be sent unchanged, then submitted');
  const transaction = provider.handoff;
  provider.completeHandoff(transaction, false);
  assert.strictEqual(provider.writerAgent, 'codex', 'the current ACK transaction transfers ownership');

  provider.writerAgent = 'claude';
  provider.handoff = {
    id: 'tx-manual', source: 'claude', target: 'codex', phase: 'ackTimeout',
    targetName: 'codex_claude-tmux-sidebar', targetCreated: '1700000000', targetGeneration: 'gen-a',
  };
  await provider.acceptHandoff('tx-stale');
  assert.strictEqual(provider.writerAgent, 'claude', 'a stale manual acceptance must be ignored');
  agentInfoOutput = '\t\tzsh\t1700000000\tgen-a\n';
  await provider.acceptHandoff('tx-manual');
  assert.strictEqual(provider.writerAgent, 'claude', 'manual acceptance must not target a stopped agent');
  assert.strictEqual(messages.at(-1).type, 'handoffManualError');
  agentInfoOutput = 'codex\t1\tcodex\t1700000000\tgen-b\n';
  await provider.acceptHandoff('tx-manual');
  assert.strictEqual(provider.writerAgent, 'claude', 'manual acceptance must reject a relaunched agent in the same tmux session');
  assert.strictEqual(provider.handoff, null, 'a stale target identity must require a fresh handoff');
  assert.strictEqual(messages.at(-1).stale, true);
  agentInfoOutput = null;
  provider.handoff = {
    id: 'tx-manual-2', source: 'claude', target: 'codex', phase: 'ackTimeout',
    targetName: 'codex_claude-tmux-sidebar', targetCreated: '1700000000', targetGeneration: 'gen-a',
  };
  await provider.acceptHandoff('tx-manual-2');
  assert.strictEqual(provider.writerAgent, 'codex', 'manual acceptance after timeout transfers ownership once');

  provider.waitForHandoffAck = originalWaitForHandoffAck;
  provider.writerAgent = 'claude';
  const ackTransaction = {
    id: 'tx-ack', source: 'claude', target: 'codex', phase: 'awaitingAck',
    targetName: 'codex_claude-tmux-sidebar', targetCreated: '1700000000', targetGeneration: 'gen-a', ackToken: 'ack-secret-token',
  };
  provider.handoff = ackTransaction;
  captureOutput = 'Codex response\nHANDOFF_ACK:ack-secret-token\n';
  await provider.waitForHandoffAck(ackTransaction, 100);
  assert.strictEqual(provider.writerAgent, 'codex', 'only an observed current target ACK transfers ownership automatically');
  captureOutput = 'terminal frame\n';

  // ---- prompt recall reconstruction ---------------------------------------------
  settings.set('promptHistory', true);
  state.delete('claudeTmux.promptHistory');
  provider.agentState.codex.promptLine = '';
  provider.recordPromptInput('codex', 'fix the bug');
  provider.recordPromptInput('codex', '\x7f\x7f\x7fissue\r');
  assert.strictEqual(JSON.stringify(state.get('claudeTmux.promptHistory')), '["fix the issue"]', 'submitted lines must be reconstructed byte-for-byte');
  provider.recordPromptInput('codex', 'abc\x1b[A');
  assert.strictEqual(provider.agentState.codex.promptLine, null, 'escape sequences must bail reconstruction, not guess');
  settings.set('promptHistory', false);

  // ---- .claude/agentmux file channel ---------------------------------------------
  const channelWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmux-test-'));
  vscode.workspace.workspaceFolders[0].uri.fsPath = channelWorkspace;
  settings.set('fileChannel', true);
  const channelProvider = makeProvider();
  const draftPath = channelProvider.channelFile('draft-tx1.md');
  assert.ok(draftPath.includes(path.join('.claude', 'agentmux')), 'agents communicate only through .claude');
  fs.mkdirSync(path.dirname(draftPath), { recursive: true });
  fs.writeFileSync(draftPath, 'HANDOFF_BEGIN:tx1\nfile-authored briefing\nHANDOFF_END:tx1\n');
  const fileBlock = await channelProvider.waitForMarkedBlock({
    prefix: 'HANDOFF', id: 'tx1', file: draftPath, paneName: 'codex_x', timeoutMs: 2000, active: () => true,
  });
  assert.strictEqual(fileBlock, 'file-authored briefing', 'the channel file must win over pane scraping');

  settings.set('eventLog', true);
  channelProvider.eventLog.append({
    type: 'handoff', id: 'tx1', phase: 'delivered', source: 'claude', target: 'codex', mode: 'continue',
    text: 'briefing', targetName: 'codex_x', targetCreated: '1700000000', targetGeneration: 'gen-a',
  });
  const ledgerTail = await channelProvider.eventLog.tail(10);
  assert.strictEqual(ledgerTail.at(-1).phase, 'delivered', 'the ledger must record handoff transitions');
  settings.set('eventLog', false);
  settings.set('fileChannel', false);
  vscode.workspace.workspaceFolders[0].uri.fsPath = workspace;
  fs.rmSync(channelWorkspace, { recursive: true, force: true });

  // ---- channel-aware prompts -------------------------------------------------------
  settings.set('fileChannel', true);
  assert.match(sourceHandoffPrompt('claude', 'codex', 'tx9'), /\.claude\/agentmux\/draft-tx9\.md/);
  assert.match(findingsPrompt('codex', 'claude', 'tx9'), /Confirmed issues/);
  assert.ok(!sourceHandoffPrompt('claude', 'codex', 'tx9').includes('HANDOFF_BEGIN:tx9'), 'the echoed prompt must never contain a complete marker');
  settings.set('fileChannel', false);
  assert.doesNotMatch(sourceHandoffPrompt('claude', 'codex', 'tx9'), /agentmux/);
  assert.match(CODEX_CLAUDE_RULES, /Skip the \.claude\/agentmux directory/);

  // ---- codex rollout listing ---------------------------------------------------------
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmux-home-'));
  const dayDir = path.join(fakeHome, '.codex', 'sessions', '2026', '07', '16');
  fs.mkdirSync(dayDir, { recursive: true });
  fs.writeFileSync(path.join(dayDir, 'rollout-abc.jsonl'),
    JSON.stringify({ type: 'session_meta', payload: { id: 'sess-abc', cwd: workspace } }) + '\n'
    + JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'refactor the tick loop' } }) + '\n');
  fs.writeFileSync(path.join(dayDir, 'rollout-other.jsonl'),
    JSON.stringify({ type: 'session_meta', payload: { id: 'sess-other', cwd: '/somewhere/else' } }) + '\n');
  const oldHome = process.env.HOME;
  process.env.HOME = fakeHome;
  const codexSessions = await listCodexSessions(workspace);
  process.env.HOME = oldHome;
  assert.strictEqual(codexSessions.length, 1, 'codex listing must be cwd-scoped');
  assert.strictEqual(codexSessions[0].id, 'sess-abc');
  assert.strictEqual(codexSessions[0].name, 'refactor the tick loop');

  // Codex >= 0.157: session_meta carries base_instructions (> 16KB on one
  // line), there is no user_message, and the user prompt is a response_item
  // preceded by context injections. Must list, title, and tail correctly.
  const bigMeta = JSON.stringify({ type: 'session_meta', payload: {
    id: 'sess-157', cwd: workspace, base_instructions: { text: 'b'.repeat(20000) } } });
  assert.ok(bigMeta.length > 16384);
  const userItem = (text) => JSON.stringify({ type: 'response_item', payload: {
    type: 'message', role: 'user', content: [{ type: 'input_text', text }] } });
  const rollout157 = path.join(dayDir, 'rollout-157.jsonl');
  fs.writeFileSync(rollout157, bigMeta + '\n'
    + JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'd'.repeat(30000) }] } }) + '\n'
    + userItem('# AGENTS.md instructions for /x\n\n<INSTRUCTIONS>rules</INSTRUCTIONS>') + '\n'
    + userItem('<environment_context>\n  <cwd>/x</cwd>\n</environment_context>') + '\n'
    + userItem('fix the   resume\nlisting for codex') + '\n');
  const later = new Date(Date.now() + 5000);
  fs.utimesSync(rollout157, later, later);
  process.env.HOME = fakeHome;
  let listed = await listCodexSessions(workspace);
  const s157 = listed.find((s) => s.id === 'sess-157');
  assert.ok(s157, 'a >16KB session_meta line must not hide the session');
  assert.strictEqual(s157.name, 'fix the resume listing for codex', 'title skips context injections and reads response_item user text');
  // Codex's own thread name wins; the last line for an id is a rename.
  fs.writeFileSync(path.join(fakeHome, '.codex', 'session_index.jsonl'),
    JSON.stringify({ id: 'sess-157', thread_name: 'Old name' }) + '\n'
    + JSON.stringify({ id: 'sess-157', thread_name: 'Resume listing fix' }) + '\n');
  listed = await listCodexSessions(workspace);
  assert.strictEqual(listed.find((s) => s.id === 'sess-157').name, 'Resume listing fix');
  assert.strictEqual(listed.find((s) => s.id === 'sess-abc').name, 'refactor the tick loop', 'old rollouts keep the user_message title');
  const newest = await new TranscriptTail('codex').newestCodex(workspace);
  process.env.HOME = oldHome;
  assert.strictEqual(newest, rollout157, 'the telemetry tail must find a >4KB session_meta rollout');
  // Unparseable first line: skipped, and never cached as a cwd mismatch.
  const torn = path.join(dayDir, 'rollout-torn.jsonl');
  fs.writeFileSync(torn, '{"type":"session_meta","payload":{"id":"t"');
  assert.strictEqual((await readFirstJsonLine(torn)).ok, false);
  assert.strictEqual((await readFirstJsonLine(rollout157)).value.payload.id, 'sess-157');
  fs.rmSync(fakeHome, { recursive: true, force: true });

  // ---- claude transcript listing (chunked reads) ---------------------------------------
  const claudeProjectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmux-claude-'));
  const fillerLine = JSON.stringify({ type: 'assistant', message: { content: 'x'.repeat(400) }, timestamp: '2026-01-01T00:00:00Z' });
  fs.writeFileSync(path.join(claudeProjectDir, 'sess-1.jsonl'),
    JSON.stringify({ type: 'user', message: { content: 'first user prompt here' }, timestamp: '2026-01-01T00:00:00Z' }) + '\n'
    + Array.from({ length: 800 }, () => fillerLine).join('\n') + '\n' // ~350KB: forces the head+tail chunk path
    + JSON.stringify({ type: 'system', content: '<command-name>/rename</command-name><command-args>picked name</command-args>' }) + '\n');
  fs.writeFileSync(path.join(claudeProjectDir, 'sess-2.jsonl'),
    JSON.stringify({ type: 'user', message: { content: 'small session prompt' }, timestamp: '2026-01-02T00:00:00Z' }) + '\n');
  const claudeSessions = await listSessions(claudeProjectDir);
  assert.strictEqual(claudeSessions.length, 2);
  const bigSession = claudeSessions.find((s) => s.id === 'sess-1');
  assert.strictEqual(bigSession.name, 'picked name', 'a late /rename must be found without reading the whole transcript');
  assert.ok(bigSession.lastTs, 'file mtime must stand in for last activity');
  assert.strictEqual(claudeSessions.find((s) => s.id === 'sess-2').name, 'small session prompt');
  fs.rmSync(claudeProjectDir, { recursive: true, force: true });

  // ---- arbiter gates -------------------------------------------------------------------
  provider.handoff = null;
  provider.agentState.claude.present = true;
  provider.agentState.codex.present = true;
  provider.agentState.claude.status = 'working';
  provider.agentState.codex.status = 'idle';
  provider.prepareArbiter();
  assert.strictEqual(provider.arbiter, null, 'arbiter must refuse while an agent is working');
  provider.agentState.claude.status = 'idle';
  provider.prepareArbiter();
  assert.strictEqual(provider.arbiter.phase, 'collecting');
  await provider.createArbiter({ id: 'stale-arbiter', question: 'x' });
  assert.strictEqual(provider.arbiter.phase, 'collecting', 'a stale arbiter id must not advance the round');
  provider.prepareHandoff('claude');
  assert.strictEqual(provider.handoff, null, 'handoffs must be blocked while an arbiter round is open');
  provider.cancelArbiter(provider.arbiter.id);
  assert.strictEqual(provider.arbiter, null);

  // ---- Antigravity as a first-class third agent --------------------------------------
  assert.ok(AGENT_IDS.includes('antigravity'), 'Antigravity must be a registered agent');
  assert.strictEqual(AGENTS.antigravity.command, 'agy', 'Antigravity is driven by the agy CLI');
  assert.strictEqual(AGENTS.antigravity.defaultPrefix, 'tmux_agy_');
  assert.strictEqual(launchArgs('antigravity'), '--dangerously-skip-permissions');
  assert.strictEqual(AGENTS.antigravity.resumeById('abc-1', '--x'), "agy --conversation 'abc-1' --x");

  // ---- Remote Control at launch -------------------------------------------------
  {
    const folder = path.basename(workspace);
    const claudeBase = launchArgs('claude');
    settings.set('remoteControl', ['claude', 'antigravity', 'codex']);
    assert.strictEqual(launchArgs('antigravity'), '--dangerously-skip-permissions --remote-control');
    assert.strictEqual(launchArgs('claude'), `${claudeBase ? claudeBase + ' ' : ''}--remote-control '${folder} · Claude'`);
    assert.ok(launchArgs('claude-2').endsWith(`--remote-control '${folder} · Claude 2'`), 'extra instances are named by their tab number');
    settings.delete('remoteControl');
    const codexBase = launchArgs('codex');
    settings.set('remoteControl', ['codex']);
    assert.strictEqual(launchArgs('codex'), codexBase, 'an agent without a per-session flag ignores the setting');
    settings.set('remoteControl', ['claude', 'antigravity']);
    settings.set('antigravityArgs', '--remote-control --sandbox');
    assert.strictEqual(launchArgs('antigravity'), '--remote-control --sandbox', 'an explicit flag is never added twice');
    settings.set('antigravityArgs', '--dangerously-skip-permissions');
    const previousClaudeArgs = settings.get('claudeArgs');
    settings.set('claudeArgs', '--remote-control-session-name-prefix box');
    assert.ok(launchArgs('claude').includes(' --remote-control \''), 'the name-prefix option is not mistaken for the flag');
    if (previousClaudeArgs === undefined) settings.delete('claudeArgs'); else settings.set('claudeArgs', previousClaudeArgs);
    vscode.workspace.workspaceFolders[0].uri.fsPath = "/tmp/it's here";
    assert.ok(launchArgs('claude').endsWith(`--remote-control 'it'"'"'s here · Claude'`), 'the name is shell-quoted');
    vscode.workspace.workspaceFolders[0].uri.fsPath = workspace;
    settings.delete('remoteControl');
    assert.strictEqual(launchArgs('antigravity'), '--dangerously-skip-permissions');
  }
  assert.strictEqual(AGENTS.antigravity.resumeLatest('--x'), 'agy --continue --x');
  assert.strictEqual(AGENTS.antigravity.listSessions, null, 'Antigravity keeps no readable per-folder transcripts');

  // Recognizing an agent started outside the extension must not cross the wires.
  assert.ok(paneLooksLikeAgent('antigravity', '/home/u/.local/bin/agy'));
  assert.ok(!paneLooksLikeAgent('claude', 'agy'), 'agy must never be mistaken for Claude');
  assert.ok(!paneLooksLikeAgent('antigravity', 'codex'));

  // ---- Devin as a registered agent ----------------------------------------------------
  assert.ok(AGENT_IDS.includes('devin'), 'Devin must be a registered agent');
  assert.strictEqual(AGENTS.devin.command, 'devin', 'Devin is driven by the devin CLI');
  assert.strictEqual(AGENTS.devin.defaultPrefix, 'tmux_devin_');
  assert.strictEqual(launchArgs('devin'), '');
  assert.strictEqual(AGENTS.devin.resumeById('abc-1', '--x'), "devin -r 'abc-1' --x");
  assert.strictEqual(AGENTS.devin.resumeLatest('--x'), 'devin -c --x');
  assert.ok(typeof AGENTS.devin.listSessions === 'function');
  assert.ok(paneLooksLikeAgent('devin', '/Users/danilodanese/.local/bin/devin'));
  assert.ok(!paneLooksLikeAgent('claude', 'devin'), 'devin must never be mistaken for Claude');
  assert.ok(!paneLooksLikeAgent('devin', 'codex'));

  devinSessionsJson = JSON.stringify([
    { id: 'dev-1', short_id: 'dev-1', title: 'Refactor parser', working_directory: workspace, last_activity_at: 1788537374 },
    { id: 'dev-2', short_id: 'dev-2', title: 'Other project', working_directory: '/tmp/other', last_activity_at: 1788530000 },
  ]);
  const devinSessions = await listDevinSessions(workspace);
  assert.strictEqual(devinSessions.length, 1);
  assert.strictEqual(devinSessions[0].id, 'dev-1');
  assert.strictEqual(devinSessions[0].name, 'Refactor parser');
  assert.ok(devinSessions[0].lastTs);
  assert.strictEqual(AGENTS.devin.modEnter, '\x1b[13;2u', 'Devin REPL accepts CSI-u newline');
  const deleteOk = await AGENTS.devin.deleteConversation('dev-1', workspace);
  assert.strictEqual(deleteOk, true, 'Devin deleteConversation uses devin rm --force');
  devinSessionsJson = null;
  // ---- pane identity: the command names an interpreter, not an agent --------------------
  // 'node' was a Claude alias until 0.13.0, which made every Node process in
  // the workspace read as Claude — `npm run dev` would have become an agent tab
  // AgentMux types into. An interpreter is now unidentified unless the pane
  // TITLE, which a TUI sets deliberately, resolves it.
  assert.ok(!paneLooksLikeAgent('claude', 'node'),
    'a bare node process is no longer claimed as Claude');
  assert.ok(paneLooksLikeAgent('claude', 'node', 'Claude Code — refactor the tick loop'),
    'a node pane whose title names Claude is adopted');
  assert.ok(!paneLooksLikeAgent('claude', 'node', 'npm run dev'),
    'an unrelated node pane stays unclaimed whatever its title says');
  assert.ok(!paneLooksLikeAgent('claude', 'vite', 'Claude Code'),
    'the title is consulted ONLY for an interpreter, never to override a real command name');
  // Some Claude builds report their own version as the pane command.
  assert.ok(paneLooksLikeAgent('claude', '2.1.118'), 'a bare version string is Claude');
  assert.ok(!paneLooksLikeAgent('codex', '2.1.118'), 'and only Claude');
  assert.ok(!paneLooksLikeAgent('claude', '2'), 'a lone number is not a version string');
  assert.ok(paneLooksLikeAgent('pi', 'node', 'π — pi v0.84.4'),
    'pi is resolved from its product mark when it runs as node');
  // Measured live: Hermes runs as python AND leaves the tmux title at the
  // hostname, so neither signal identifies it. Claiming `python` anyway would
  // hand every Python process an agent tab.
  assert.ok(!paneLooksLikeAgent('hermes', 'python', 'oracle'),
    'Hermes started outside AgentMux is still not adopted, by design');

  // A title-derived identity has to be sticky: Claude rewrites that title with
  // the conversation summary, and re-deriving it every poll would make an
  // adopted agent blink out of the side bar mid-session.
  // Fields after the workspace path:
  // marker, running, command, created, generation, hookState, hookTool,
  // hookSessionId, panePid, serverPid, title.
  const paneInfo = (command, title, panePid = '4242', serverPid = '999') =>
    `\t\t${command}\t1700000000\tgen-a\t\t\t\t${panePid}\t${serverPid}\t0\t\t\t${title}\n`;

  agentInfoOutput = paneInfo('node', 'Claude Code — refactor the tick loop');
  assert.strictEqual((await agentSessionInfo('claude', 'adopted_pane')).ready, true,
    'the title identifies the interpreter on the first look');
  agentInfoOutput = paneInfo('node', '⠂ Debug the SSH rendering issue');
  assert.strictEqual((await agentSessionInfo('claude', 'adopted_pane')).ready, true,
    'the agent survives the title drifting away from the pattern');
  assert.strictEqual((await agentSessionInfo('codex', 'adopted_pane')).ready, false,
    'the sticky identity belongs to the agent that earned it, not to any agent');
  // A recreated pane or a restarted tmux server is a different process, whatever
  // the session name and creation second say.
  assert.strictEqual((await agentSessionInfo('claude', 'adopted_pane')).ready, true);
  agentInfoOutput = paneInfo('node', '⠂ Debug the SSH rendering issue', '5555', '999');
  assert.strictEqual((await agentSessionInfo('claude', 'adopted_pane')).ready, false,
    'a new pane shell pid is a different pane, so the sticky identity does not carry over');
  agentInfoOutput = paneInfo('node', '⠂ Debug the SSH rendering issue', '4242', '1000');
  assert.strictEqual((await agentSessionInfo('claude', 'adopted_pane')).ready, false,
    'a restarted tmux server invalidates it too');
  agentInfoOutput = paneInfo('node', 'Claude Code — refactor the tick loop');
  assert.strictEqual((await agentSessionInfo('claude', 'adopted_pane')).ready, true);
  agentInfoOutput = paneInfo('zsh', '⠂ Debug the SSH rendering issue');
  assert.strictEqual((await agentSessionInfo('claude', 'adopted_pane')).ready, false,
    'falling back to a shell means the agent exited, and the identity is dropped');
  agentInfoOutput = paneInfo('node', '⠂ Debug the SSH rendering issue');
  assert.strictEqual((await agentSessionInfo('claude', 'adopted_pane')).ready, false,
    'and it is not resurrected without a fresh identifying signal');

  // What a handoff pins, and what invalidates it.
  const pinned = await (async () => {
    agentInfoOutput = paneInfo('claude', 'Claude Code');
    const info = await agentSessionInfo('claude', 'pinned_pane');
    return { targetIdentity: paneIdentity(info) };
  })();
  assert.strictEqual(pinned.targetIdentity, '1700000000:gen-a:4242:999');
  assert.strictEqual(identityMatches(await agentSessionInfo('claude', 'pinned_pane'), pinned), true);
  agentInfoOutput = paneInfo('claude', 'Claude Code', '4242', '1000');
  assert.strictEqual(identityMatches(await agentSessionInfo('claude', 'pinned_pane'), pinned), false,
    'a tmux server restart must never let a briefing land in a look-alike pane');
  // A transaction pinned by an older AgentMux recorded only created+generation.
  const legacyPin = { targetCreated: '1700000000', targetGeneration: 'gen-a' };
  assert.strictEqual(identityMatches(await agentSessionInfo('claude', 'pinned_pane'), legacyPin), true,
    'a pre-0.13.0 pin is still honoured on the pair it actually recorded');
  agentInfoOutput = null;
  agentInfoOutput = 'codex\t1\tcodex\t1700000000\tgen-a\n';
  const claimed = await agentSessionInfo('antigravity', 'tmux_agy_claude-tmux-sidebar');
  assert.strictEqual(claimed.ready, false, 'a pane already claimed by another agent must not read as this one');
  agentInfoOutput = null;

  // The overlay learns what this CLI supports instead of assuming Claude's shape.
  messages.length = 0;
  await provider.pushSessions('antigravity');
  const antigravitySessions = messages.filter((msg) => msg.type === 'sessions').at(-1);
  assert.strictEqual(antigravitySessions.canList, false);
  assert.strictEqual(antigravitySessions.canResumeLatest, true);
  assert.strictEqual(antigravitySessions.list.length, 0);
  assert.strictEqual(await provider.tails.antigravity.poll(workspace), null, 'no transcript tail means no telemetry, not a crash');

  // Handoff peers: a third agent turns the target into a real choice.
  provider.handoff = null;
  provider.arbiter = null;
  provider.writerAgent = null;
  for (const agent of AGENT_IDS) {
    provider.agentState[agent].present = true;
    provider.agentState[agent].status = 'idle';
  }
  const othersOf = (source) => AGENT_IDS.filter((agent) => agent !== source);
  assert.strictEqual(provider.handoffCandidates('claude').join(','), othersOf('claude').join(','));
  provider.agentState.codex.present = false;
  assert.strictEqual(
    provider.handoffCandidates('claude').join(','),
    othersOf('claude').filter((agent) => agent !== 'codex').concat('codex').join(','),
    'running agents are offered first'
  );
  provider.agentState.codex.present = true;

  messages.length = 0;
  provider.prepareHandoff('claude');
  const multiId = provider.handoff.id;
  assert.strictEqual(messages.at(-1).targets.join(','), othersOf('claude').join(','), 'the details step offers every peer');
  messages.length = 0;
  await provider.createHandoff({ id: multiId, details: '', target: 'claude' });
  assert.strictEqual(provider.handoff.phase, 'collecting', 'handing off to yourself must return to the editable step');
  assert.strictEqual(messages.at(-1).type, 'handoffCreateError');
  const realWaitForDraft = provider.waitForHandoffDraft.bind(provider);
  provider.waitForHandoffDraft = async () => 'briefing for the third agent';
  const retargetTx = provider.handoff;
  await provider.createHandoff({ id: multiId, details: '', target: 'antigravity' });
  assert.strictEqual(retargetTx.phase, 'review');
  assert.strictEqual(retargetTx.target, 'antigravity', 'the details step can re-point the handoff at another agent');
  provider.handoff = null;

  // A findings round-trip pins its target and must ignore a re-point attempt.
  provider.prepareHandoff('codex', { target: 'claude', findings: true });
  const findingsTx = provider.handoff;
  assert.strictEqual(findingsTx.lockedTarget, true);
  await provider.createHandoff({ id: findingsTx.id, details: '', target: 'antigravity' });
  assert.strictEqual(findingsTx.target, 'claude', 'a pinned findings target must ignore a re-point attempt');
  provider.waitForHandoffDraft = realWaitForDraft;
  provider.handoff = null;

  // Arbiter rounds scale to running agents, support unchecking participants,
  // allow idle agents to proceed even if another is busy, and parameterize timeout.
  for (const agent of AGENT_IDS) {
    provider.agentState[agent].present = true;
    provider.agentState[agent].status = 'idle';
  }
  provider.agentState.claude.telemetry = { model: 'claude-opus-4-6', turns: 1, inTokens: 10, outTokens: 20, cacheTokens: 0 };
  settings.set('arbiterTimeoutSeconds', 240);
  messages.length = 0;
  provider.prepareArbiter();
  assert.strictEqual(provider.arbiter.participants.join(','), AGENT_IDS.join(','), 'every idle running agent is selected by default');
  assert.strictEqual(provider.arbiter.timeoutSeconds, 240, 'arbiter reads default timeout from claudeTmux.arbiterTimeoutSeconds');
  const promptMsg = messages.at(-1);
  assert.strictEqual(promptMsg.type, 'arbiterPrompt');
  assert.strictEqual(promptMsg.timeoutSeconds, 240);
  assert.strictEqual(promptMsg.candidates.find((c) => c.id === 'claude')?.model, 'claude-opus-4-6');
  provider.cancelArbiter(provider.arbiter.id);

  // Out-of-range setting is clamped to [15, 1800].
  settings.set('arbiterTimeoutSeconds', 5);
  provider.prepareArbiter();
  assert.strictEqual(provider.arbiter.timeoutSeconds, 15, 'timeout setting clamps below minimum');
  provider.cancelArbiter(provider.arbiter.id);
  settings.delete('arbiterTimeoutSeconds');

  provider.agentState.antigravity.present = false;
  provider.prepareArbiter();
  assert.strictEqual(
    provider.arbiter.participants.join(','),
    AGENT_IDS.filter((agent) => agent !== 'antigravity').join(','),
    'a stopped agent sits the round out'
  );
  provider.cancelArbiter(provider.arbiter.id);

  // A busy agent is unchecked/excluded rather than blocking other idle agents,
  // as long as at least two idle agents remain.
  provider.agentState.antigravity.present = true;
  provider.agentState.antigravity.status = 'working';
  messages.length = 0;
  provider.prepareArbiter();
  assert.ok(provider.arbiter, 'idle agents can still run an arbiter round while another agent is busy');
  assert.ok(!provider.arbiter.participants.includes('antigravity'), 'a busy agent is excluded from default participants');
  const busyCand = messages.at(-1).candidates.find((c) => c.id === 'antigravity');
  assert.strictEqual(busyCand.busy, true);
  assert.strictEqual(busyCand.selected, false);

  // Validation gates in createArbiter: <2 participants, busy participant, invalid timeout.
  const arbId = provider.arbiter.id;
  messages.length = 0;
  await provider.createArbiter({ id: arbId, question: 'Which design?', participants: ['claude'], timeoutSeconds: 60 });
  assert.strictEqual(provider.arbiter.phase, 'collecting', 'fewer than 2 selected participants must stay in collecting');
  assert.strictEqual(messages.at(-1).type, 'arbiterError');

  messages.length = 0;
  await provider.createArbiter({ id: arbId, question: 'Which design?', participants: ['claude', 'antigravity'], timeoutSeconds: 60 });
  assert.strictEqual(provider.arbiter.phase, 'collecting', 'selecting a busy agent must stay in collecting');
  assert.strictEqual(messages.at(-1).type, 'arbiterError');

  messages.length = 0;
  await provider.createArbiter({ id: arbId, question: 'Which design?', participants: ['claude', 'codex'], timeoutSeconds: 5 });
  assert.strictEqual(provider.arbiter.phase, 'collecting', 'out-of-range timeoutSeconds must stay in collecting');
  assert.strictEqual(messages.at(-1).type, 'arbiterError');

  // Subset delivery, custom timeoutMs, and participant-scoped input suspension.
  const deliveredAgents = [];
  const waitTimeouts = [];
  const origSendInputData = provider.sendInputData.bind(provider);
  const origWaitForMarkedBlock = provider.waitForMarkedBlock.bind(provider);
  const origWithInputSuspended = provider.withInputSuspended.bind(provider);
  provider.sendInputData = async (agent, data) => {
    if (data !== '\r') deliveredAgents.push(agent);
    return { ok: true };
  };
  provider.withInputSuspended = async (_agent, fn) => fn();
  let releaseGather;
  const gatherBarrier = new Promise((resolve) => { releaseGather = resolve; });
  provider.waitForMarkedBlock = async (opts) => {
    waitTimeouts.push(opts.timeoutMs);
    await gatherBarrier;
    return `answer for ${opts.id}`;
  };
  const roundPromise = provider.createArbiter({
    id: arbId,
    question: 'Compare approaches',
    participants: ['claude', 'codex'],
    timeoutSeconds: 90,
  });
  // Wait until gathering phase starts.
  for (let i = 0; i < 40 && provider.arbiter?.phase !== 'gathering'; i++) {
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.strictEqual(provider.arbiter.phase, 'gathering');
  assert.deepStrictEqual(deliveredAgents.sort(), ['claude', 'codex'], 'only checked participants receive the arbiter question');
  assert.deepStrictEqual(waitTimeouts, [90000, 90000], 'custom timeoutSeconds is forwarded to waitForMarkedBlock');
  const gatheringMsg = messages.find((m) => m.type === 'arbiterGathering' && m.id === arbId);
  assert.strictEqual(gatheringMsg.timeoutSeconds, 90);
  assert.deepStrictEqual(Array.from(gatheringMsg.participants), ['claude', 'codex']);
  // Input is paused for participants, NOT for unchecked agents (e.g. opencode).
  const blockedRes = await provider.queueInput('claude', 'x', true);
  assert.strictEqual(blockedRes, false, 'input to a participating agent is suspended during gathering');
  const uncheckedRes = await provider.queueInput('opencode', 'hello', true);
  assert.notStrictEqual(uncheckedRes, false, 'input to an unchecked agent stays allowed during gathering');

  releaseGather();
  await roundPromise;
  assert.strictEqual(provider.arbiter.phase, 'verdict');
  const verdictMsg = messages.find((m) => m.type === 'arbiterVerdict' && m.id === arbId);
  assert.deepStrictEqual(Array.from(verdictMsg.participants), ['claude', 'codex']);
  assert.strictEqual(verdictMsg.models.claude, 'claude-opus-4-6');

  provider.sendInputData = origSendInputData;
  provider.waitForMarkedBlock = origWaitForMarkedBlock;
  provider.withInputSuspended = origWithInputSuspended;
  provider.cancelArbiter(arbId);
  provider.agentState.antigravity.status = 'idle';
  provider.agentState.claude.status = 'idle';
  provider.agentState.codex.status = 'idle';
  provider.agentState.claude.telemetry = null;

  // ---- OpenCode as a fourth agent ------------------------------------------------------
  assert.ok(AGENT_IDS.includes('opencode'), 'OpenCode must be a registered agent');
  assert.strictEqual(AGENTS.opencode.command, 'opencode');
  assert.strictEqual(AGENTS.opencode.defaultPrefix, 'tmux_opencode_');
  assert.strictEqual(launchArgs('opencode'), '--auto');
  assert.strictEqual(AGENTS.opencode.resumeById('s7', '--auto'), "opencode --session 's7' --auto");
  assert.strictEqual(AGENTS.opencode.resumeLatest('--auto'), 'opencode --continue --auto');
  assert.ok(paneLooksLikeAgent('opencode', '/home/u/.opencode/bin/opencode'));
  assert.ok(!paneLooksLikeAgent('opencode', 'codex'));
  assert.ok(!paneLooksLikeAgent('claude', 'opencode'), 'opencode must never be mistaken for Claude');

  // Unlike the others, OpenCode's session index comes from the CLI itself. The
  // parser must tolerate the schema drifting rather than break the overlay.
  opencodeSessionsJson = JSON.stringify([
    { id: 's1', title: 'refactor the tick loop', time: { updated: 1767225600000 }, directory: workspace },
    { sessionID: 's2', summary: 'fix the scroll jump', updated: '2026-02-02T03:04:05Z', directory: workspace },
    { id: 's3' },
    { id: 's4', title: 'another project', updated: 1769999999000, directory: '/elsewhere/other-project' },
    { noIdHere: true },
    'garbage',
  ]);
  const ocSessions = await listOpencodeSessions(workspace);
  assert.strictEqual(ocSessions.length, 3, 'rows without an id are skipped, the rest survive');
  assert.strictEqual(ocSessions[0].id, 's2', 'sessions are newest first');
  assert.strictEqual(ocSessions[0].name, 'fix the scroll jump');
  assert.strictEqual(ocSessions[1].name, 'refactor the tick loop', 'a millisecond stamp is understood too');
  assert.strictEqual(ocSessions[2].name, 's3', 'a titleless session falls back to its id');
  assert.ok(!ocSessions.some((s) => s.id === 's4'),
    'a session rooted in another folder is never offered: opencode binds the resumed session to its stored directory');
  opencodeSessionsJson = 'this is not json';
  assert.strictEqual((await listOpencodeSessions(workspace)).length, 0, 'unparseable output degrades to no list');
  opencodeSessionsJson = null;
  assert.strictEqual((await listOpencodeSessions(workspace)).length, 0, 'a missing CLI degrades to no list');

  // Preflight must re-probe with an interactive shell: installers routinely export
  // PATH from ~/.bashrc, which a non-interactive login shell (-lc) skips entirely.
  calls.length = 0;
  provider._preflight = null;
  await provider.runPreflight(true);
  assert.ok(calls.some((call) => call.args?.[0] === '-lc'), 'the fast non-interactive probe runs first');
  assert.ok(calls.some((call) => call.args?.[0] === '-lic'), 'a CLI that looks absent triggers an interactive re-probe');
  assert.ok('opencode' in (messages.at(-1).agents || {}), 'preflight reports every registered agent');

  // ---- per-agent screen detection rules ------------------------------------------------
  // The old code applied one shared regex to every agent; rules are now per-agent
  // and user-overridable, and report which pattern won.
  assert.strictEqual(detectState('codex', detectionContext('Approval required\n[y/n]')).status, 'needs-input');
  assert.ok(detectState('codex', detectionContext('Approval required')).pattern, 'the matched rule is named for Explain');
  assert.strictEqual(detectState('claude', detectionContext('thinking… (esc to interrupt)')).status, 'working',
    'a per-agent working rule is applied');
  assert.strictEqual(detectState('claude', detectionContext('just some output')).status, null);
  assert.strictEqual(detectState('antigravity', detectionContext('Do you trust the contents of this project?')).status,
    'needs-input', 'Antigravity has its own observed prompt rules');
  const devinWorkingScreen = fs.readFileSync(path.join(__dirname, 'screens', 'devin-working.txt'), 'utf8');
  assert.strictEqual(detectState('devin', detectionContext(devinWorkingScreen)).status,
    'working', 'Devin working detection against real captured screen');
  const devinApprovalScreen = fs.readFileSync(path.join(__dirname, 'screens', 'devin-approval.txt'), 'utf8');
  assert.strictEqual(detectState('devin', detectionContext(devinApprovalScreen)).status,
    'needs-input', 'Devin tool approval detection against real captured screen');
  const devinTrustScreen = fs.readFileSync(path.join(__dirname, 'screens', 'devin-trust.txt'), 'utf8');
  assert.strictEqual(detectState('devin', detectionContext(devinTrustScreen)).status,
    'needs-input', 'Devin trust prompt detection against real captured screen');

  settings.set('detectionRules', { claude: { needsInput: ['^ready to deploy'], working: [] } });
  assert.strictEqual(detectState('claude', detectionContext('ready to deploy?')).status, 'needs-input', 'an override adds rules');
  assert.strictEqual(detectState('claude', detectionContext('Do you want to proceed?')).status, null,
    'an override REPLACES the built-in list, so a noisy rule can be removed');
  assert.strictEqual(detectState('codex', detectionContext('Do you want to proceed?')).status, 'needs-input',
    'overriding one agent must not touch the others');
  settings.set('detectionRules', { claude: { needsInput: ['([unclosed'] } });
  assert.doesNotThrow(() => detectState('claude', detectionContext('anything')), 'a malformed user regex is skipped, not thrown');
  settings.set('detectionRules', {});
  assert.ok(detectionRules('claude').length > 0, 'built-ins return once the override is cleared');
  assert.ok(detectionRules('claude').every((r) => r.region && r.state && r.priority && (r.all.length || r.any.length)),
    'every compiled rule names a region, a state and a priority');

  // ---- the pane title as a state channel -----------------------------------------------
  // A TUI that animates its own title reports its status better than any screen
  // scrape can infer it, and the title is read on every presence poll even when
  // that pane's frame is not being captured.
  assert.strictEqual(detectState('claude', detectionContext('', '\u28fe Refactoring the parser')).status, 'working',
    'a braille spinner at the head of the title means Claude is mid-turn');
  assert.strictEqual(detectState('claude', detectionContext('', '\u25d1 Refactoring the parser')).status, 'working',
    'the 2.1.228 half-circle spinner counts too');
  assert.strictEqual(detectState('claude', detectionContext('', '\u2733 Refactoring the parser')).status, null,
    'the static idle marker deliberately casts NO verdict: on the measured version it shows mid-turn too');
  assert.strictEqual(detectState('codex', detectionContext('', 'Action Required')).status, 'needs-input');
  assert.strictEqual(detectState('hermes', detectionContext('', '\u23f3 building')).status, 'working');
  assert.strictEqual(detectState('hermes', detectionContext('', '\u26a0 approve?')).status, 'needs-input');
  assert.strictEqual(detectState('opencode', detectionContext('', 'OpenCode')).status, null,
    'a constant title carries no state and must not be read as one');
  assert.strictEqual(detectState('pi', detectionContext('', '\u03c0 - myproject')).status, null,
    'pi names itself in the title but reports no state there');
  // Title beats screen: an agent stating "working" outranks a screen shape.
  assert.strictEqual(
    detectState('claude', detectionContext('Do you want to proceed?', '\u28fe Refactoring')).status,
    'working', 'a title rule is evaluated before any tail rule');
  assert.strictEqual(detectState('claude', detectionContext('Do you want to proceed?')).status, 'needs-input',
    'with no title, the tail rules decide exactly as before');
  assert.strictEqual(detectState('claude', detectionContext('')).status, null, 'an absent region is skipped, not matched');
  // ---- regions: WHERE a phrase sits decides what it means ------------------------------
  // Driven by whole screens captured off a live Claude Code v2.1.252 in
  // test/screens/, so these assert against the real TUI and not a paraphrase.
  const screen = (name) => fs.readFileSync(path.join(root, 'test', 'screens', name), 'utf8');
  assert.ok(isRuleLine('\u2500'.repeat(40)), 'a box rule is recognised');
  assert.ok(!isRuleLine('  \u276f some text'), 'a line with content is not a rule');
  assert.ok(!isRuleLine('\u2500\u2500\u2500'), 'and neither is a stub too short to be a box edge');

  assert.strictEqual(detectState('claude', detectionContext(screen('claude-idle.txt'))).status, null,
    'an idle pane sitting at its prompt claims nothing');
  assert.strictEqual(detectState('claude', detectionContext(screen('claude-working.txt'))).status, 'working',
    'mid-turn, the interrupt affordance in the mode line says working');
  assert.strictEqual(detectState('claude', detectionContext(screen('claude-working.txt'))).region, 'foot',
    'and it is read from the mode line, not from anywhere in the tail');
  assert.strictEqual(detectState('claude', detectionContext(screen('claude-plan-approval.txt'))).status,
    'needs-input', 'a real approval dialog is caught');
  assert.strictEqual(detectState('claude', detectionContext(screen('claude-transcript-viewer.txt'))).status,
    'hold', 'and the transcript viewer freezes rather than resetting');

  // The false positive `body` exists to kill: the user typing a question into
  // the prompt box used to read as the agent asking one.
  const typed = screen('claude-idle.txt').split('\n');
  for (let i = typed.length - 1; i >= 0; i--) {
    if (typed[i].startsWith('\u276f')) { typed[i] = '\u276f do you want to delete the old migrations?'; break; }
  }
  const typedCtx = detectionContext(typed.join('\n'));
  assert.ok(/do you want to/i.test(typedCtx.tail), 'the phrase IS in the tail');
  assert.ok(!/do you want to/i.test(typedCtx.body), 'but the prompt box is cut out of the body');
  assert.strictEqual(typedCtx.prompt.trim(), '\u276f do you want to delete the old migrations?',
    'and the prompt region is exactly what the user typed');
  assert.strictEqual(detectState('claude', typedCtx).status, null,
    'so typing a question at the agent no longer reads as the agent asking one');

  // A rule can name its own region; an unknown one is skipped, not thrown.
  settings.set('detectionRules', { claude: { working: [{ region: 'prompt', match: 'deploy' }] } });
  assert.strictEqual(detectState('claude', detectionContext(screen('claude-idle.txt'))).status, null);
  settings.set('detectionRules', { claude: { working: [{ region: 'nosuchregion', match: 'a' }] } });
  assert.doesNotThrow(() => detectState('claude', detectionContext('aaaa')),
    'a rule pointing at a region that does not exist is simply never matched');
  settings.set('detectionRules', {});

  // ---- priority and combinators --------------------------------------------------------
  const bar = '\u2500'.repeat(40);
  const claudeRules = detectionRules('claude');
  assert.ok(claudeRules.every((r, i) => i === 0 || claudeRules[i - 1].priority >= r.priority),
    'rules are compiled highest priority first');
  assert.ok(claudeRules.find((r) => r.region === 'title').priority
    > claudeRules.find((r) => r.state === 'hold').priority,
    'an agent stating its own status in the title outranks a viewer covering the pane');
  assert.ok(claudeRules.find((r) => r.state === 'hold').priority
    > claudeRules.find((r) => r.state === 'needs-input').priority,
    'and a covering viewer outranks a dialog shape');

  // A background shell keeps running after the turn ends, with no interrupt
  // affordance anywhere; measured on v2.1.252, this used to decay to idle.
  const backgroundShell = detectState('claude', detectionContext(screen('claude-background-shell.txt')));
  assert.strictEqual(backgroundShell.status, 'working',
    'a shell still running in the background is still work in progress');
  assert.strictEqual(backgroundShell.region, 'foot');

  // The live turn line, and the two screens that look like it but are not.
  const liveTurn = `\u25cf Updated plan\n\n\u00b7 Spinning\u2026 (8s \u00b7 \u2193 494 tokens)\n\n${bar}\n\u276f \n${bar}\n  \u23f8 plan mode on`;
  assert.strictEqual(detectState('claude', detectionContext(liveTurn)).status, 'working',
    'the live turn line above the prompt box means a turn is running');
  const finished = `\u273b Cooked for 3s \u00b7 done 1:48 PM\n\n${bar}\n\u276f \n${bar}\n  \u23f8 plan mode on \u00b7 ? for shortcuts`;
  assert.strictEqual(detectState('claude', detectionContext(finished)).status, null,
    'the finished line starts the same way and must NOT read as working — that is what the not-guard is for');
  const faked = `${bar}\n\u276f \u00b7 waiting for something\u2026 (5s\n${bar}\n  \u23f8 plan mode on`;
  assert.strictEqual(detectState('claude', detectionContext(faked)).status, null,
    'and the same shape typed into the prompt box is out of the body region entirely');

  // any / not are available to user rules too.
  settings.set('detectionRules', {
    claude: { working: [{ region: 'tail', any: ['alpha', 'beta'], not: ['gamma'] }] },
  });
  assert.strictEqual(detectState('claude', detectionContext('alpha')).status, 'working', 'any matches on one');
  assert.strictEqual(detectState('claude', detectionContext('beta')).status, 'working', 'or the other');
  assert.strictEqual(detectState('claude', detectionContext('delta')).status, null, 'and on neither, nothing');
  assert.strictEqual(detectState('claude', detectionContext('alpha gamma')).status, null,
    'a not-guard vetoes a rule that would otherwise have matched');
  settings.set('detectionRules', { claude: { working: [{ region: 'tail', not: ['x'] }] } });
  assert.strictEqual(detectState('claude', detectionContext('anything')).status, null,
    'a rule of pure guards matches nothing rather than everything');
  // An explicit priority reorders the list.
  settings.set('detectionRules', {
    claude: {
      needsInput: [{ region: 'tail', match: 'ambiguous', priority: 100 }],
      working: [{ region: 'tail', match: 'ambiguous', priority: 200 }],
    },
  });
  assert.strictEqual(detectState('claude', detectionContext('ambiguous')).status, 'working',
    'a working rule given the higher priority wins over needs-input, which normally outranks it');
  settings.set('detectionRules', {});

  // ---- explaining a screen that is no longer on the screen -----------------------------
  // A rule that misfires is gone by the time anyone looks at it, so detection
  // has to be answerable from a captured file, offline, with no tmux involved.
  const approval = detectionContext(screen('claude-plan-approval.txt'), '');
  const explained = explainDetection('claude', approval);
  assert.strictEqual(explained.winner.state, 'needs-input', 'the winner is reported');
  assert.strictEqual(explained.rows.length, detectionRules('claude').length,
    'and EVERY rule is accounted for, not only the one that won');
  assert.ok(explained.rows.every((row) => row.outcome),
    'each row says what that rule did');
  assert.strictEqual(explained.rows.filter((row) => row.outcome === 'MATCH').length, 1,
    'exactly one rule is the winner');
  settings.set('detectionRules', { claude: { working: [{ region: 'tail', match: 'busy', not: ['dry run'] }] } });
  const vetoed = explainDetection('claude', detectionContext('busy — dry run'));
  assert.ok(vetoed.rows.some((row) => row.outcome === 'veto'),
    'a rule stopped by its not-guard says so, instead of silently not matching');
  assert.strictEqual(vetoed.winner, null, 'and casts no verdict');
  settings.set('detectionRules', {});
  assert.ok(DETECTION_REGIONS.every((region) => region in approval),
    'every region Explain prints is a region the context actually builds');

  // The command itself, driven the way a script would drive it.
  for (const [file, expected] of [
    ['claude-idle.txt', null],
    ['claude-working.txt', 'working'],
    ['claude-background-shell.txt', 'working'],
    ['claude-plan-approval.txt', 'needs-input'],
    ['claude-transcript-viewer.txt', 'hold'],
  ]) {
    const result = await provider.explainScreen({
      agent: 'claude', file: path.join(root, 'test', 'screens', file),
    });
    assert.strictEqual(result.status, expected, `explainScreen(${file}) reads ${expected}`);
  }
  assert.strictEqual(await provider.explainScreen({ agent: 'nosuch', file: 'x' }), null,
    'an unknown agent is reported, not thrown');
  assert.strictEqual(
    await provider.explainScreen({ agent: 'claude', file: path.join(root, 'test', 'screens', 'nope.txt') }),
    null, 'and so is an unreadable file');

  // ---- hold rules: a screen that says nothing must not be read as a state -------------
  // Measured live on Claude Code v2.1.252.
  const TRANSCRIPT = '  Showing detailed transcript \u00b7 ctrl+o to toggle \u00b7 \u2191\u2193 scroll'
    + ' \u00b7 v to open in code \u00b7 ? for shortcuts    verbose';
  const MODEL_PICKER = '   Select model\n   1. Default (recommended)\n \u276f 2. Opus (1M context)\n'
    + '   Enter to set as default \u00b7 s to use this session only \u00b7 Esc to cancel';
  assert.strictEqual(detectState('claude', detectionContext(TRANSCRIPT)).status, 'hold',
    'the transcript viewer freezes the status instead of casting one');
  assert.strictEqual(detectState('claude', detectionContext(MODEL_PICKER)).status, 'hold',
    'so does the model picker');
  assert.strictEqual(detectState('claude', detectionContext('showing detailed transcript')).status, null,
    'the phrase alone is not the viewer: every pattern in the entry must match');
  assert.strictEqual(detectState('codex', detectionContext('\u2191/\u2193 to scroll \u00b7 q to quit')).status, 'hold');

  // Title rules are overridable through the same setting, under "title".
  settings.set('detectionRules', { claude: { title: { working: ['^busy'] } } });
  assert.strictEqual(detectState('claude', detectionContext('', 'busy doing things')).status, 'working',
    'a title override is honoured');
  assert.strictEqual(detectState('claude', detectionContext('', '\u28fe Refactoring')).status, null,
    'and REPLACES the built-in title list');
  settings.set('detectionRules', {});

  // A hold verdict must survive the frames going quiet: the decay timer is what
  // used to walk a working agent down to idle behind an open transcript.
  provider.agentState.claude.status = 'working';
  provider.agentState.claude.detectionHold = false;
  provider.agentState.claude.paneTitle = '';
  provider.updateActivity('claude', TRANSCRIPT, true);
  assert.strictEqual(provider.agentState.claude.status, 'working', 'opening the transcript changes nothing');
  assert.strictEqual(provider.agentState.claude.detectionHold, true, 'and latches the freeze');
  provider.agentState.claude.lastActivity = Date.now() - 60000;
  provider.updateActivity('claude', TRANSCRIPT, false);
  assert.strictEqual(provider.agentState.claude.status, 'working',
    'a minute of still frames behind the viewer still does not decay it');
  // Closing the viewer hands control back to the ordinary rules.
  provider.updateActivity('claude', 'thinking\u2026 (esc to interrupt)', true);
  assert.strictEqual(provider.agentState.claude.detectionHold, false, 'the freeze lifts');
  provider.agentState.claude.lastActivity = Date.now() - 60000;
  provider.updateActivity('claude', 'thinking\u2026 (esc to interrupt)', false);
  assert.strictEqual(provider.agentState.claude.status, 'done', 'and decay resumes');

  // applyTitleState drives status straight off the polled title, with no frame.
  provider.agentState.claude.status = 'idle';
  provider.agentState.claude.paneTitle = '\u28fe Refactoring the parser';
  provider.applyTitleState('claude');
  assert.strictEqual(provider.agentState.claude.status, 'working',
    'a spinner in the title moves the dot without capturing a single frame');
  assert.strictEqual(provider.agentState.claude.lastDetection.region, 'title',
    'and Explain can say the title is what decided it');
  provider.agentState.claude.status = 'idle';
  provider.agentState.claude.paneTitle = '\u2733 Refactoring the parser';
  provider.applyTitleState('claude');
  assert.strictEqual(provider.agentState.claude.status, 'idle',
    'the static idle marker leaves the status alone');
  provider.agentState.claude.paneTitle = '';
  provider.applyTitleState('claude');
  assert.strictEqual(provider.agentState.claude.status, 'idle', 'no title, no verdict');

  // Hook state still wins over screen rules.
  provider.agentState.claude.status = 'idle';
  provider.applyHookState('claude', 'working', 'Bash');
  assert.strictEqual(provider.agentState.claude.status, 'working');
  assert.strictEqual(provider.agentState.claude.lastTool, 'Bash');

  // ---- OpenCode plugin integration -----------------------------------------------------
  assert.match(OPENCODE_PLUGIN, /AGENTMUX/, 'the plugin is inert unless AgentMux launched the pane');
  assert.match(OPENCODE_PLUGIN, /session\.idle/);
  assert.match(OPENCODE_PLUGIN, /permission\.asked/);
  assert.match(OPENCODE_PLUGIN, /@agentmux_session_id/, 'session identity is captured for exact resume');

  // Run the real plugin source against an event sequence. opencode runs
  // subagents as CHILD sessions with their own idle events, so the aggregate is
  // the whole point: the first idle must not mark the pane done.
  {
    const pluginCalls = [];
    const pluginSandbox = {
      module: { exports: {} },
      process: { env: { TMUX_PANE: '%7', AGENTMUX: '1' } },
      __exec: (cmd, args, cb) => { pluginCalls.push(args); cb(); },
      console,
      setTimeout,
    };
    pluginSandbox.exports = pluginSandbox.module.exports;
    const pluginSource = OPENCODE_PLUGIN
      .replace("await import('node:child_process')", '({ execFile: __exec })')
      .replace('export const AgentMuxState', 'const AgentMuxState')
      + '\nmodule.exports = { AgentMuxState };';
    vm.runInNewContext(pluginSource, pluginSandbox, { filename: 'agentmux-state.js' });
    const plugin = await pluginSandbox.module.exports.AgentMuxState();
    const fire = async (type, properties) => { await plugin.event({ event: { type, properties } }); };
    const stamped = () => pluginCalls
      .filter((a) => a[4] === '@agentmux_state')
      .map((a) => a[5]);
    const optionFor = (name) => (pluginCalls.filter((a) => a[4] === name).at(-1) || [])[5];

    await fire('session.created', { sessionID: 'parent' });
    assert.strictEqual(optionFor('@agentmux_session_id'), 'parent', 'the session id is recorded on creation');

    await fire('message.updated', { sessionID: 'parent', info: { role: 'user' } });
    assert.strictEqual(stamped().at(-1), 'working');

    await fire('session.status', { sessionID: 'child', status: { type: 'busy' } });
    await fire('session.idle', { sessionID: 'child' });
    assert.strictEqual(stamped().at(-1), 'working',
      'a subagent going idle must NOT mark the pane done while the parent still works');

    await fire('session.idle', { sessionID: 'parent' });
    assert.strictEqual(stamped().at(-1), 'done', 'the pane is done only once every session is');

    await fire('session.status', { sessionID: 'parent', status: { type: 'busy' } });
    assert.strictEqual(stamped().at(-1), 'done',
      'the stale trailing busy opencode emits after idle is ignored');

    await fire('message.updated', { sessionID: 'parent', info: { role: 'user' } });
    assert.strictEqual(stamped().at(-1), 'working', 'a new user message re-arms the session');

    await fire('tool.execute.before', { sessionID: 'parent', tool: 'bash' });
    assert.strictEqual(optionFor('@agentmux_tool'), 'bash', 'the running tool is reported');

    await fire('permission.asked', { sessionID: 'parent' });
    assert.strictEqual(stamped().at(-1), 'needs-input');
    assert.strictEqual(optionFor('@agentmux_tool'), '', 'the tool chip clears when work stops');
    await fire('question.replied', { sessionID: 'parent' });
    assert.strictEqual(stamped().at(-1), 'working');

    const before = stamped().length;
    await fire('message.part.updated', { sessionID: 'parent' });
    assert.strictEqual(stamped().length, before, 'an unchanged aggregate is not re-written');

    await fire('session.deleted', { info: { id: 'parent' } });
    assert.strictEqual(stamped().at(-1), 'done', 'deleting the last live session settles the pane');
  }
  const fakeConfig = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmux-cfg-'));
  const priorXdg = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = fakeConfig;
  settings.set('stateHooks', true);
  try {
    assert.strictEqual(ensureOpencodePlugin(), true);
    const pluginFile = opencodePluginPath();
    assert.ok(pluginFile.includes(path.join('opencode', 'plugins')), 'the plugin lands in OpenCode\'s plugin directory');
    assert.strictEqual(fs.readFileSync(pluginFile, 'utf8'), OPENCODE_PLUGIN);
    assert.strictEqual(removeOpencodePlugin(), true);
    assert.strictEqual(fs.existsSync(pluginFile), false, 'the integration is fully removable');
    settings.set('stateHooks', false);
    assert.strictEqual(ensureOpencodePlugin(), false, 'stateHooks=false must not write into another tool\'s config');
  } finally {
    if (priorXdg == null) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = priorXdg;
    fs.rmSync(fakeConfig, { recursive: true, force: true });
  }

  // Every launch marks its pane as AgentMux-owned, which is what the plugin checks.
  calls.length = 0;
  await provider.runAgentCommand('opencode', 'tmux_opencode_x', 'opencode --auto');
  const launchKeys = calls.find((call) => call.args[0] === 'send-keys' && call.args.includes('Enter'));
  assert.match(launchKeys.args[3], /^AGENTMUX=1 opencode --auto;/, 'the launch command carries the ownership guard');

  // ---- leftover session cleanup ---------------------------------------------------------
  // Cleanup must NEVER reach outside the open project: another window may be
  // driving those agents. Only session_path === this workspace qualifies.
  sessionListOutput = [
    `tmux_claude_other\t/tmp/another-project\t1700000000\t0\t1`,     // another project
    `tmux_claude_gone\t/tmp/deleted-project\t1700000000\t0\t1`,      // another project, folder gone
    `_agentmux_ctl_9999\t/\t1700000000\t1\t1`,                       // control client, not this project
    `my-own-work\t${workspace}\t1700000000\t0\t3`,                   // here, but not ours
    `tmux_claude_claude-tmux-sidebar\t${workspace}\t1700000000\t1\t1`,
    `tmux_claude-tmux-sidebar\t${workspace}\t1700000000\t0\t1`,      // pre-0.10.2 prefix, same project
  ].join('\n');
  quickPickAnswer = undefined; // user cancels: nothing may be killed
  quickPickItems = null;
  calls.length = 0;
  await provider.cleanupSessions();
  const offered = (quickPickItems || []).map((item) => item.session).sort();
  assert.strictEqual(offered.join(','), 'tmux_claude-tmux-sidebar,tmux_claude_claude-tmux-sidebar',
    'only this project\'s AgentMux sessions may ever be offered');
  for (const forbidden of ['tmux_claude_other', 'tmux_claude_gone', '_agentmux_ctl_9999']) {
    assert.ok(!offered.includes(forbidden), `${forbidden} belongs to another project and must never be listed`);
  }
  assert.ok(!offered.includes('my-own-work'), 'a session AgentMux did not create is never offered');
  assert.strictEqual((quickPickItems || []).filter((item) => item.picked).length, 0,
    'nothing is pre-selected: every kill in the open project is an explicit choice');
  assert.strictEqual(calls.filter((call) => call.args[0] === 'kill-session').length, 0, 'cancelling kills nothing');

  // Belt and braces: even if a foreign session reached the kill list (a stale
  // snapshot, a crafted message), the kill path re-verifies and refuses.
  quickPickAnswer = [{ session: 'tmux_claude_other' }, { session: 'tmux_claude_claude-tmux-sidebar' }];
  warningAnswer = 'Kill';
  calls.length = 0;
  await provider.cleanupSessions();
  const killedNames = calls.filter((call) => call.args[0] === 'kill-session').map((call) => call.args.at(-1));
  assert.strictEqual(killedNames.join(','), '=tmux_claude_claude-tmux-sidebar',
    'a foreign session survives the kill path even when explicitly selected');
  warningAnswer = undefined;
  quickPickAnswer = undefined;
  sessionListOutput = null;
  quickPickItems = null;

  // ---- Hermes as a fifth agent ----------------------------------------------------------
  assert.ok(AGENT_IDS.includes('hermes'), 'Hermes must be a registered agent');
  assert.strictEqual(AGENTS.hermes.command, 'hermes');
  assert.strictEqual(AGENTS.hermes.defaultPrefix, 'tmux_hermes_');
  assert.strictEqual(launchArgs('hermes'), '--cli --yolo');
  assert.strictEqual(AGENTS.hermes.resumeById('ses-9', '--cli --yolo'), "hermes --resume 'ses-9' --cli --yolo");
  assert.strictEqual(AGENTS.hermes.resumeLatest('--cli --yolo'), 'hermes --continue --cli --yolo');
  assert.strictEqual(
    AGENTS.hermes.resumeById('ses-9', '--cli --yolo', '/home/u/work/proj'),
    "hermes --resume 'ses-9' --in '/home/u/work/proj' --cli --yolo",
    'resume pins the session to the open project with --in (Hermes would otherwise cd into the session\'s recorded dir)');
  assert.strictEqual(
    AGENTS.hermes.resumeLatest('--cli --yolo', '/home/u/work/proj'),
    "hermes --continue --in '/home/u/work/proj' --cli --yolo",
    'Resume previous session is workspace-scoped via --in');
  assert.strictEqual(typeof AGENTS.hermes.listSessions, 'function',
    'Hermes lists past sessions through its own CLI store');
  assert.ok(paneLooksLikeAgent('hermes', '/home/u/.local/bin/hermes'));
  assert.ok(!paneLooksLikeAgent('hermes', 'opencode'));
  assert.ok(!paneLooksLikeAgent('claude', 'hermes'), 'hermes must never be mistaken for Claude');

  // The resume list is parsed from the CLI's fixed-width table; column
  // boundaries come from the header line, so titles containing spaces are safe.
  const hermesHeader = 'Title'.padEnd(29) + 'Workspace'.padEnd(10) + 'Last Active'.padEnd(12) + 'ID';
  const hermesRow = (title, ws, rel, id) => title.padEnd(29) + ws.padEnd(10) + rel.padEnd(12) + id;
  hermesSessionsTable = [
    hermesHeader,
    hermesRow('', '', '', '─'.repeat(hermesHeader.length)),
    hermesRow('Fix the login bug', 'my-project', 'just now', '20260812_090310_348b8f'),
    hermesRow('Add OpenCode agent support', 'proj2', '2h ago', '20260811_150412_9f3a2c'),
    hermesRow('multi word title with  spaces', 'proj3', '3d ago', '20260809_080000_000001'),
  ].join('\n');
  const hermesList = await listHermesSessions(workspace);
  assert.strictEqual(hermesList.length, 3, 'rows are parsed from the hermes table');
  assert.strictEqual(hermesList[0].id, '20260812_090310_348b8f', 'the ID column is read');
  assert.strictEqual(hermesList[0].name, 'Fix the login bug', 'titles are trimmed to the Workspace column');
  assert.strictEqual(hermesList[2].name, 'multi word title with  spaces', 'titles with spaces are sliced by column, not by word');
  assert.ok(hermesList[1].lastTs && hermesList[1].lastTs < new Date().toISOString(), 'relative times become timestamps');
  hermesSessionsTable = null;
  assert.strictEqual((await listHermesSessions(workspace)).length, 0, 'an unparseable or missing table degrades to no list');

  messages.length = 0;
  await provider.pushSessions('hermes');
  const hermesSessions = messages.filter((msg) => msg.type === 'sessions').at(-1);
  assert.strictEqual(hermesSessions.canList, true, 'Hermes now gets a real resume list from its CLI');
  assert.strictEqual(hermesSessions.list.length, 0, 'no table output means an empty list, not a broken overlay');
  assert.strictEqual(hermesSessions.canResumeLatest, true, 'Resume runs the CLI\'s own --continue');
  assert.strictEqual(await provider.tails.hermes.poll(workspace), null, 'no readable transcript means no telemetry, not a crash');

  // Rules taken from a live --cli pane: the running turn advertises how to
  // interrupt it, the idle prompt is a bare chevron.
  assert.strictEqual(
    detectState('hermes', detectionContext('⚕ ❯ msg=interrupt · /queue · /bg · /steer · Ctrl+C cancel')).status,
    'working', 'a running Hermes turn is recognised from its interrupt affordance');
  assert.strictEqual(detectState('hermes', detectionContext('❯')).status, null,
    'the idle prompt must not read as working');
  assert.strictEqual(
    detectState('hermes', detectionContext(' ⚕ deepseek-v4-flash │ 20.7K/1M │ 1m │ ⏲ 3s │ ✓ 0s │ ⚠ YOLO')).status,
    null, 'the finished status bar must not read as working');
  assert.strictEqual(detectState('hermes', detectionContext('Do you want to proceed?')).status, 'needs-input',
    'the shared baseline still applies');

  // ---- naming a session tmux 3.4 says nothing about --------------------------------------
  // The <base>-<hash> name exists only to avoid attaching to a session another
  // project already owns. tmux 3.4 answers a missing '=name:' target with exit 0
  // and an empty line rather than an error, so "not ok" alone did not mean
  // "free" and every new session was needlessly named <base>-<hash>.
  settings.set('piSessionPrefix', 'tmux_missing_');
  assert.strictEqual(await sessionName('pi'), `tmux_missing_${path.basename(workspace)}`,
    'a name no session holds is used as-is, not disambiguated with a path hash');
  assert.strictEqual((await agentSessionInfo('pi', 'tmux_missing_x')).exists, false,
    'an empty session_path means the target does not exist');
  settings.set('piSessionPrefix', 'tmux_other_');
  assert.match(await sessionName('pi'), /^tmux_other_.+-[0-9a-f]{8}$/,
    'a name another project already holds still falls back to the path-hashed variant');
  // Sessions an affected tmux already named <base>-<hash> must be adopted, not
  // orphaned by starting a second agent under the now-free clean name.
  settings.set('piSessionPrefix', 'tmux_legacy_');
  assert.match(await sessionName('pi'), /^tmux_legacy_.+-[0-9a-f]{8}$/,
    'a hashed session that belongs to this workspace is adopted when the plain name is free');
  settings.delete('piSessionPrefix');

  // ---- pi as a sixth agent --------------------------------------------------------------
  assert.ok(AGENT_IDS.includes('pi'), 'pi must be a registered agent');
  assert.strictEqual(AGENTS.pi.command, 'pi');
  assert.strictEqual(AGENTS.pi.defaultPrefix, 'tmux_pi_');
  settings.set('piArgs', '');
  assert.strictEqual(launchArgs('pi'), '', 'pi has no permission flag to add: it ships no approval prompts');
  settings.set('piArgs', '-a');
  assert.strictEqual(launchArgs('pi'), '-a', 'configured pi arguments are passed through');
  assert.strictEqual(AGENTS.pi.resumeById('01H8-abc', '-a'), "pi --session '01H8-abc' -a");
  assert.strictEqual(AGENTS.pi.resumeLatest('-a'), 'pi --continue -a');
  // Verified live: pi sets its own process title, so the pane really reads "pi"
  // and an externally started instance is adopted without aliasing "node"
  // (which Claude already owns).
  assert.ok(paneLooksLikeAgent('pi', '/usr/local/bin/pi'));
  assert.ok(!paneLooksLikeAgent('pi', 'node'), 'pi must not claim every node process');
  assert.ok(!paneLooksLikeAgent('pi', 'pip'), 'the pane rule is anchored, not a substring match');
  assert.ok(!paneLooksLikeAgent('claude', 'pi'), 'pi must never be mistaken for Claude');

  // The resume list is read from pi's own per-directory transcripts. Layout and
  // cwd encoding are the CLI's (verified in its core/session-manager.js).
  const fakePiDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmux-pi-'));
  const priorPiDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = fakePiDir;
  try {
    assert.strictEqual(
      piSessionDir('/home/u/work/proj'),
      path.join(fakePiDir, 'sessions', '--home-u-work-proj--'),
      'the cwd encoding matches pi: leading separator stripped, separators become dashes');
    const dir = piSessionDir(workspace);
    fs.mkdirSync(dir, { recursive: true });
    const transcript = (id, cwd, entries) => [
      JSON.stringify({ type: 'session', version: 3, id, timestamp: '2026-08-30T10:00:00.000Z', cwd }),
      ...entries.map((e) => JSON.stringify(e)),
    ].join('\n') + '\n';
    fs.writeFileSync(path.join(dir, '2026-08-30T10-00-00-000Z_aaa.jsonl'), transcript('aaa', workspace, [
      { type: 'message', message: { role: 'user', content: [{ type: 'text', text: 'refactor the tick loop please' }] } },
    ]));
    fs.writeFileSync(path.join(dir, '2026-08-30T11-00-00-000Z_bbb.jsonl'), transcript('bbb', workspace, [
      { type: 'message', message: { role: 'user', content: [{ type: 'text', text: 'the first prompt' }] } },
      { type: 'session_info', name: 'Renamed later' },
    ]));
    // A transcript filed under this directory but recorded elsewhere: resuming
    // it would move pi out of the project, so it is never offered.
    fs.writeFileSync(path.join(dir, '2026-08-30T12-00-00-000Z_ccc.jsonl'), transcript('ccc', '/elsewhere/other', []));
    fs.writeFileSync(path.join(dir, 'not-a-session.jsonl'), 'garbage\n');
    const piList = await listPiSessions(workspace);
    assert.strictEqual(piList.length, 2, 'malformed and foreign-cwd transcripts are skipped');
    assert.ok(!piList.some((s) => s.id === 'ccc'), 'a session recorded in another folder is never offered');
    const renamed = piList.find((s) => s.id === 'bbb');
    assert.strictEqual(renamed.name, 'Renamed later', 'a /name entry wins over the first user message');
    assert.strictEqual(piList.find((s) => s.id === 'aaa').name, 'refactor the tick loop please',
      'the first user message is the fallback title');
    assert.ok(piList.every((s) => s.lastTs), 'every entry carries a timestamp for the overlay');
    assert.strictEqual(await AGENTS.pi.deleteConversation('aaa', workspace), true);
    assert.strictEqual((await listPiSessions(workspace)).length, 1, 'deleting removes the transcript from disk');
    assert.strictEqual(await AGENTS.pi.deleteConversation('nope', workspace), false, 'an unknown id is a no-op');

    // pi discovers extensions from its own config dir; the file is inert unless
    // AGENTMUX=1, exactly like the OpenCode plugin.
    settings.set('stateHooks', true);
    assert.match(PI_EXTENSION, /AGENTMUX/, 'the extension is inert unless AgentMux launched the pane');
    assert.match(PI_EXTENSION, /agent_settled/, 'settled, not agent_end, is what "done" means for pi');
    assert.match(PI_EXTENSION, /ui_prompt_start/, 'blocking prompts report as needs-input');
    assert.match(PI_EXTENSION, /@agentmux_session_id/, 'session identity is captured for exact resume');
    assert.strictEqual(ensurePiExtension(), true);
    const piFile = piExtensionPath();
    assert.strictEqual(piFile, path.join(fakePiDir, 'extensions', 'agentmux-state.ts'),
      'the extension lands in pi\'s auto-discovered extension directory');
    assert.strictEqual(fs.readFileSync(piFile, 'utf8'), PI_EXTENSION);
    assert.strictEqual(removePiExtension(), true);
    assert.strictEqual(fs.existsSync(piFile), false, 'the integration is fully removable');
    settings.set('stateHooks', false);
    assert.strictEqual(ensurePiExtension(), false, 'stateHooks=false must not write into another tool\'s config');
  } finally {
    if (priorPiDir == null) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = priorPiDir;
    fs.rmSync(fakePiDir, { recursive: true, force: true });
  }

  // Rules taken from a live pane. The startup banner is the trap: it prints
  // "escape interrupt · …" and stays on screen until the chat scrolls it away.
  assert.strictEqual(detectState('pi', detectionContext('Working... (escape to interrupt)')).status, 'working');
  assert.strictEqual(
    detectState('pi', detectionContext(' escape interrupt · ctrl+c/ctrl+d clear/exit · / commands · ! bash · ctrl+o more')).status,
    null, 'pi\'s startup banner must never read as a running turn');
  assert.strictEqual(detectState('pi', detectionContext(' Trust project folder?')).status, 'needs-input',
    'the first-run project-trust prompt is waiting for the user');
  assert.strictEqual(detectState('pi', detectionContext(' ↑↓ navigate  enter select  escape/ctrl+c cancel')).status, 'needs-input',
    'the trust prompt footer is waiting for the user');
  assert.strictEqual(
    detectState('pi', detectionContext('  Enter to select · Ctrl+S to set as default · Esc to cancel')).status,
    'needs-input',
    'pi\'s built-in pickers are not extension UI, so the hook never sees them: the screen rule must');
  assert.strictEqual(detectState('pi', detectionContext('the idle prompt with nothing to answer')).status, null);

  // ---- free mode: agents declared in settings --------------------------------------------
  settings.set('customAgents', [
    { id: 'aider', label: 'Aider', command: 'aider', args: '--yes', resume: { latest: 'aider --restore {args}', byId: 'aider --session {id} {args}' } },
    { id: 'build', label: 'Build loop', session: 'my-build-loop' },
    { id: 'claude', label: 'Impostor', command: 'evil' },     // shadows a built-in
    { id: 'Bad Id', command: 'x' },                            // invalid id
    { id: 'aider', command: 'twice' },                         // duplicate
    { id: 'empty' },                                           // neither command nor session
    { id: 'colon', session: 'has:colon' },                     // unaddressable tmux target
    { id: 'spacey', session: 'has space' },
  ]);
  const specs = customAgentSpecs();
  assert.strictEqual(specs.map((s) => s.id).join(','), 'aider,build',
    'invalid, duplicate and built-in-shadowing entries are dropped');
  assert.strictEqual(specs[0].defaultPrefix, 'tmux_aider_', 'a launch-mode agent gets a derived session prefix');
  assert.strictEqual(specs[0].launchArgs(), '--yes');
  assert.strictEqual(specs[0].resumeLatest('--yes'), 'aider --restore --yes', '{args} expands in a resume template');
  assert.strictEqual(specs[0].resumeById('s7', '--yes'), "aider --session 's7' --yes", '{id} is shell-quoted');
  assert.strictEqual(specs[1].attachSession, 'my-build-loop');
  assert.strictEqual(specs[1].command, null, 'a mirror entry has nothing to launch');
  assert.ok(!specs[1].resumeLatest, 'a mirror entry offers no resume');

  assert.strictEqual(freeAgentId('my-build-loop', []), 'my-build-loop');
  assert.strictEqual(freeAgentId('9-build', []), 's-9-build', 'an id must start with a letter');
  assert.strictEqual(freeAgentId('claude', []), 'claude-2', 'a built-in id is never reused');
  assert.strictEqual(freeAgentId('x', [{ id: 'x' }]), 'x-2', 'an id already in the list is never reused');

  registerCustomAgents();
  assert.ok(AGENT_IDS.includes('aider') && AGENT_IDS.includes('build'), 'custom agents join the roster');
  assert.strictEqual(AGENTS.claude.command, 'claude', 'a built-in agent can never be shadowed');
  assert.strictEqual(baseSessionName('aider', '/home/u/work/proj'), 'tmux_aider_proj',
    'a launch-mode agent gets a workspace session like any built-in');
  assert.strictEqual(baseSessionName('build', '/home/u/work/proj'), 'my-build-loop',
    'a mirrored agent uses the session name the user gave, not a derived one');
  assert.strictEqual(mirroredSessionNames().has('my-build-loop'), true);

  // A mirrored session is deliberately exempt from the workspace-root gate —
  // that is the point of the mode — while a managed one is not.
  const foreign = await agentSessionInfo('build', 'my-build-loop_other');
  assert.strictEqual(foreign.ready, true, 'a mirrored session is shown wherever it lives');
  const foreignManaged = await agentSessionInfo('claude', 'tmux_claude_other');
  assert.strictEqual(foreignManaged.exists, false, 'a managed session outside the workspace is still invisible');

  // …but nothing destructive may reach it.
  const freeProvider = makeProvider();
  sessionListOutput = [
    `my-build-loop\t${workspace}\t1700000000\t0\t1`,               // mirrored, in this project
    `tmux_aider_claude-tmux-sidebar\t${workspace}\t1700000000\t0\t1`,
  ].join('\n');
  quickPickAnswer = undefined;
  quickPickItems = null;
  await freeProvider.cleanupSessions();
  const freeOffered = (quickPickItems || []).map((item) => item.session);
  assert.ok(!freeOffered.includes('my-build-loop'),
    'a session AgentMux only mirrors is never a leftover of ours, even inside the project');
  assert.ok(freeOffered.includes('tmux_aider_claude-tmux-sidebar'),
    'a custom agent AgentMux does launch is cleaned up like any other');
  sessionListOutput = null;
  quickPickItems = null;

  quickPickAnswer = undefined;
  quickPickItems = null;
  await freeProvider.killPick();
  assert.ok(!(quickPickItems || []).some((item) => item.agent === 'build'),
    'bulk kill never offers a mirrored session');

  // An arbiter round needs a marked answer from every participant and fails as
  // a whole if one cannot give it — and a mirrored session may be a plain shell.
  for (const agent of AGENT_IDS) freeProvider.agentState[agent].present = true;
  assert.ok(!freeProvider.arbiterParticipants().includes('build'),
    'a mirrored session never joins an arbiter round');
  assert.ok(freeProvider.arbiterParticipants().includes('aider'),
    'a custom agent AgentMux launches does take part');
  for (const agent of AGENT_IDS) freeProvider.agentState[agent].present = false;

  // Free mode never launches: a missing mirrored session is reported, not created.
  agentInfoOutput = null;
  calls.length = 0;
  await freeProvider.startSession('build');
  assert.strictEqual(calls.filter((call) => call.args[0] === 'new-session').length, 0,
    'free mode never creates a tmux session');
  calls.length = 0;
  freeProvider.activeAgent = 'build';
  await freeProvider.restart();
  assert.strictEqual(calls.filter((call) => call.args[0] === 'kill-session').length, 0,
    'free mode never restarts a session it did not create');
  await freeProvider.attachExisting('build');
  assert.strictEqual(calls.filter((call) => call.args[0] === 'kill-session').length, 0,
    'free mode never replaces a session to resume it');
  freeProvider.activeAgent = 'claude';

  settings.set('customAgents', []);
  settings.set('piArgs', '');

  // The generated markup carries the whole roster, tabs included.
  const markup = provider.html({ asWebviewUri: (u) => u, cspSource: 'vscode-resource:' });
  assert.strictEqual((markup.match(/class="agent-tab/g) || []).length, AGENT_IDS.length, 'one tab per registered agent');
  assert.match(markup, /data-agent="antigravity"/);
  assert.match(markup, /Start Antigravity/);
  assert.match(markup, /data-agent="devin"/);
  assert.match(markup, /Start Devin/);
  assert.match(markup, /data-agents="/, 'the webview receives the roster');
  assert.match(markup, /id="handoff-target"/);
  assert.match(markup, /data-palette="theme"/, 'the mirror is told which ANSI palette to use');

  // ---- free mode reachable from the tab bar --------------------------------------------
  // "add a tab for a tmux session I already have" is the same intent as "start
  // an agent", so it lives in the + menu and not only in the command palette.
  assert.match(markup, /data-action="addTmuxSession"/, 'the + menu offers mirroring a tmux session');
  assert.match(markup, /Mirror a tmux session/);
  assert.match(markup, /class="launch-sep"/, 'agents and free mode are separated by a rule');
  // Earlier blocks registered free-mode agents, and the registry is built once
  // per window, so one exists here — which is exactly when Remove is offered.
  assert.ok(AGENT_IDS.some((id) => AGENTS[id].custom), 'a custom agent is registered at this point');
  assert.match(markup, /data-action="removeCustomAgent"/,
    'and Remove appears alongside it');
  const sourceOfHtml = fs.readFileSync(path.join(root, 'src', 'view', 'html.js'), 'utf8');
  assert.match(sourceOfHtml, /roster\.some\(\(a\) => a\.custom\)/,
    'Remove is conditional: with nothing to remove the entry is not rendered');

  // ---- a UI mirror is window-local state, never settings ---------------------------
  // A mirror is a pointer at a tmux session on this machine: written into user
  // settings it surfaced in every AgentMux window, and in .vscode/settings.json
  // it could even be committed and leak onto other machines. The + menu flow
  // therefore stores it in workspaceState; a hand-written `session` entry in
  // customAgents stays the deliberate way to share one.
  {
    const memento = { get: (k) => state.get(k), update: async (k, v) => { state.set(k, v); } };
    setMirrorStore(memento);
    const mirrorProvider = makeProvider();
    try {
      sessionListOutput = `ci-tail\t${workspace}\t1\tdetached\n`;
      // The pick mock returns whatever answer was preset, so the first call is
      // only there to capture the offered items.
      quickPickAnswer = undefined; quickPickItems = null;
      await mirrorProvider.addTmuxSession();
      const offered = (quickPickItems || []).find((item) => item.session === 'ci-tail');
      assert.ok(offered, 'an unknown tmux session is offered for mirroring');
      quickPickAnswer = offered;
      inputBoxAnswer = 'CI tail';
      await mirrorProvider.addTmuxSession();
      const stored = state.get('claudeTmux.mirrorAgents');
      assert.ok(Array.isArray(stored) && stored.some((e) => e.session === 'ci-tail'),
        'a UI-added mirror is stored in workspaceState');
      assert.ok(!(settings.get('customAgents') || []).some((e) => e.session === 'ci-tail'),
        'and never written to settings, where every other window would see it');

      rebuildAgentRegistry();
      assert.ok(AGENT_IDS.includes('ci-tail'), 'the window-local mirror joins this roster');
      assert.strictEqual(AGENTS['ci-tail'].attachSession, 'ci-tail');
      assert.strictEqual(AGENTS['ci-tail'].custom, true);
      assert.ok(mirroredSessionNames().has('ci-tail'),
        'and cleanup treats it as mirrored like any other');

      // Removal lists every place a custom agent can live — this window's store
      // plus each settings scope — and writes back only where the pick came from.
      settings.set('customAgents', [{ id: 'solo', label: 'Solo', command: 'solo' }]);
      quickPickAnswer = undefined; quickPickItems = null;
      await mirrorProvider.removeCustomAgent();
      const mirrorPick = (quickPickItems || []).find((item) => item.label === 'CI tail');
      const settingsPick = (quickPickItems || []).find((item) => item.label === 'Solo');
      assert.ok(mirrorPick && /this window/.test(mirrorPick.description),
        'window-local mirrors are listed with their scope labelled');
      assert.ok(settingsPick && /user settings/.test(settingsPick.description),
        'a user-settings entry can still be removed from here');
      quickPickAnswer = [mirrorPick, settingsPick];
      await mirrorProvider.removeCustomAgent();
      assert.ok(!(state.get('claudeTmux.mirrorAgents') || []).some((e) => e.session === 'ci-tail'),
        'the mirror store loses the removed mirror');
      assert.strictEqual((settings.get('customAgents') || []).length, 0,
        'and the settings list loses its entry too');
    } finally {
      mirrorProvider.closeIpcServer();
      setMirrorStore(null);
      state.delete('claudeTmux.mirrorAgents');
      settings.set('customAgents', []);
      // The registry is one shared object for the whole file: leave it the way
      // these tests found it, with every built-in present.
      settings.set('enabledAgents', [...BUILTIN_AGENT_IDS]);
      rebuildAgentRegistry();
      settings.delete('enabledAgents');
      sessionListOutput = null;
      quickPickItems = null;
      quickPickAnswer = undefined;
      inputBoxAnswer = undefined;
    }
  }

  // ---- @agentmux_adopt: a tmux session flag asks for a window-local mirror ----
  {
    const memento = { get: (k) => state.get(k), update: async (k, v) => { state.set(k, v); } };
    setMirrorStore(memento);
    const adoptProvider = makeProvider();
    try {
      adoptListOutput = 'flagged\t1\nlabelled\tBuild server\nplain\t\noff-flag\t0\n';
      await adoptProvider.adoptFlaggedSessions();
      const stored = state.get('claudeTmux.mirrorAgents') || [];
      const flagged = stored.find((e) => e.session === 'flagged');
      const labelled = stored.find((e) => e.session === 'labelled');
      assert.ok(flagged, 'a flagged session is adopted into this window');
      assert.strictEqual(flagged.label, 'flagged', 'a bare 1 flag labels the tab with the session name');
      assert.strictEqual(labelled.label, 'Build server', 'a non-flag value becomes the tab label');
      assert.ok(!stored.some((e) => e.session === 'plain' || e.session === 'off-flag'),
        'empty and off flags are ignored');
      assert.ok(!(settings.get('customAgents') || []).some((e) => e.session === 'flagged'),
        'adoption goes to window state, never shared settings');
      const consumed = calls.filter((c) => c.command === 'tmux'
        && c.args[0] === 'set-option' && c.args.includes('@agentmux_adopt'));
      assert.ok(consumed.some((c) => c.args.includes('flagged'))
        && consumed.some((c) => c.args.includes('labelled')),
        'the flag is consumed so no other window adopts the same session');
      // A second pass sees the flag cleared and adopts nothing again.
      calls.length = 0;
      adoptListOutput = 'flagged\t\nlabelled\t\n';
      await adoptProvider.adoptFlaggedSessions();
      assert.strictEqual((state.get('claudeTmux.mirrorAgents') || []).length, 2,
        'a consumed flag does not adopt twice');
      // A session this window already mirrors is driven, not adopted.
      adoptListOutput = 'flagged\t1\n';
      await adoptProvider.adoptFlaggedSessions();
      assert.strictEqual((state.get('claudeTmux.mirrorAgents') || []).filter((e) => e.session === 'flagged').length, 1,
        'an already-driven session is never re-adopted');
    } finally {
      adoptProvider.closeIpcServer();
      setMirrorStore(null);
      state.delete('claudeTmux.mirrorAgents');
      adoptListOutput = null;
      calls.length = 0;
    }
  }

  // ---- usage-limit readers -------------------------------------------------------
  {
    const soon = Math.floor(Date.now() / 1000) + 3600;
    const week = Math.floor(Date.now() / 1000) + 86400;
    const rollout = [
      `{"type":"event_msg","payload":{"type":"token_count","rate_limits":{"primary":{"used_percent":4,"window_minutes":300,"resets_at":${soon}},"secondary":{"used_percent":1,"window_minutes":10080,"resets_at":${week}}}}}`,
      `{"type":"event_msg","payload":{"type":"token_count","rate_limits":{"primary":{"used_percent":37,"window_minutes":300,"resets_at":${soon}},"secondary":{"used_percent":12,"window_minutes":10080,"resets_at":${week}}}}}`,
      '{"partial', // a torn tail line must not break the scan
    ].join('\n');
    const windows = rateLimitsFromRollout(rollout);
    assert.strictEqual(windows.primary.pct, 37, 'the newest rate_limits entry wins');
    assert.strictEqual(windows.secondary.pct, 12);
    assert.strictEqual(windows.primary.minutes, 300);
    assert.strictEqual(windows.primary.resetsAt, soon * 1000, 'epoch seconds are normalised to ms');

    assert.strictEqual(rateLimitsFromRollout('{"type":"token_count"}'), null,
      'a rollout without rate_limits reports nothing');
    assert.strictEqual(rateLimitsFromRollout(
      `{"rate_limits":{"primary":{"used_percent":9,"resets_at":${Math.floor(Date.now() / 1000) - 7201}}}}`
    ), null, 'a snapshot whose reset passed long ago is stale, not shown');

    // The module runs in a vm realm, so its object literals fail
    // deepStrictEqual's prototype check — spread rebuilds them in this realm.
    assert.deepStrictEqual({ ...limitWindow({ used_percent: 42 }) }, { pct: 42, resetsAt: null, minutes: null },
      'a bare percentage is a usable window — the bar shows, the tooltip just lacks a reset');
    assert.strictEqual(limitWindow({ used_percent: '42' }), null, 'non-numeric percent is ignored');

    // extractLimitWindows walks unknown status line schemas: window-looking
    // objects are ranked by window size, smallest first (5h ~ 300, week ~ 10080).
    const extracted = extractLimitWindows({
      model: { id: 'x' },
      limits: null,
      deep: { five: { used_percent: 33, window_minutes: 300, resets_at: soon },
              week: { used_percent: 12, window_minutes: 10080, resets_at: week } },
    });
    assert.strictEqual(extracted.primary.pct, 33, 'the smallest window becomes the 5h bar');
    assert.strictEqual(extracted.secondary.pct, 12);
    assert.strictEqual(extractLimitWindows({ hello: 'world' }), null);

    // The statusline gate never hijacks a status line the user configured.
    const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmux-home-'));
    try {
      assert.strictEqual(userHasClaudeStatusline(fakeHome), false, 'no Claude settings -> free to install ours');
      fs.mkdirSync(path.join(fakeHome, '.claude'), { recursive: true });
      fs.writeFileSync(path.join(fakeHome, '.claude', 'settings.json'), '{"statusLine":{"type":"command","command":"mine"}}');
      assert.strictEqual(userHasClaudeStatusline(fakeHome), true, 'a user statusLine wins');
      fs.writeFileSync(path.join(fakeHome, '.claude', 'settings.json'), 'not json');
      assert.strictEqual(userHasClaudeStatusline(fakeHome), false, 'unparseable settings do not block ours');
    } finally {
      fs.rmSync(fakeHome, { recursive: true, force: true });
    }

    // `codexbar usage --json`, real output shape: providers report windows as
    // primary/secondary/tertiary + extraRateWindows; labels come from the map
    // and windows are sorted by length so weekly-as-primary still orders right.
    const cb = limitsFromCodexbar(JSON.stringify([
      { provider: 'devin', source: 'web', usage: {
        primary: { windowMinutes: 1440, usedPercent: 0, resetsAt: '2030-10-22T08:00:00Z' },
        secondary: { windowMinutes: 10080, usedPercent: 100, resetsAt: '2030-10-25T08:00:00Z' } } },
      { provider: 'antigravity', source: 'cli', usage: {
        primary: { windowMinutes: 10080, usedPercent: 100, resetsAt: '2030-10-24T20:55:09Z' },
        secondary: { windowMinutes: 300, usedPercent: 0, resetsAt: '2030-10-21T22:17:51Z' },
        extraRateWindows: [
          { title: 'Gemini weekly', window: { windowMinutes: 10080, usedPercent: 100 } },
          { title: 'Claude/GPT weekly', window: { windowMinutes: 10080, usedPercent: 0.09 } }] } },
      { provider: 'empty', usage: {} },
    ]));
    assert.strictEqual(cb.devin.primary.minutes, 1440, 'devin daily window is the short bar');
    assert.strictEqual(cb.devin.secondary.pct, 100);
    assert.strictEqual(cb.agy.primary.minutes, 300, 'antigravity is shortened to agy and windows sort by size');
    assert.strictEqual(cb.agy.secondary.pct, 100);
    assert.deepStrictEqual([...cb.agy.tips.map((t) => t.split(':')[0])], ['Gemini weekly', 'Claude/GPT weekly'],
      'extra rate windows land in the tooltip');
    assert.ok(!cb.empty, 'a provider with no windows is dropped');
    assert.strictEqual(limitsFromCodexbar('not json'), null);
    assert.strictEqual(limitsFromCodexbar('[]'), null);
  }

  // ---- `agy -p /usage --output-format json` parser ---------------------------
  // Real schema: command.data.groups[] of {name, buckets[{name, window,
  // remaining_fraction, reset_time}]}. remaining is inverted to used; the
  // most-used group takes the two bars, the rest go to the tooltip.
  {
    const future = (h) => new Date(Date.now() + h * 3600000).toISOString();
    const agy = limitsFromAgy(JSON.stringify({ command: { data: { groups: [
      { name: 'Gemini Models', buckets: [
        { id: 'gemini-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 0.5, reset_time: future(96) },
        { id: 'gemini-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 1, reset_time: future(3) }] },
      { name: 'Claude and GPT models', buckets: [
        { id: '3p-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 0.1, reset_time: future(200) },
        { id: '3p-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 0.8, reset_time: future(4) }] },
    ] } } }));
    assert.strictEqual(agy.primary.minutes, 300, 'the binding (Claude/GPT) group wins the bars, 5h first');
    assert.strictEqual(Math.round(agy.primary.pct), 20, 'remaining_fraction 0.8 → 20% used');
    assert.strictEqual(Math.round(agy.secondary.pct), 90, 'remaining_fraction 0.1 → 90% used');
    assert.ok(agy.tips.some((t) => t.includes('Gemini Models')), 'other groups land in the tooltip');
    assert.strictEqual(limitsFromAgy('not json'), null);
    assert.strictEqual(limitsFromAgy('{"command":{}}'), null);
    assert.strictEqual(limitsFromAgy(JSON.stringify({ command: { data: { groups: [
      { name: 'stale', buckets: [{ window: 'weekly', remaining_fraction: 0.5, reset_time: '2020-01-01T00:00:00Z' }] }] } } })), null,
      'a long-past reset is stale, not informative');
    assert.strictEqual(agyWindowMinutes('5h'), 300);
    assert.strictEqual(agyWindowMinutes('weekly'), 10080);
    assert.ok(agyWindowMinutes('strange', Date.now() + 3600000) >= 59, 'unknown windows derive minutes from reset');
  }

  // ---- Anthropic OAuth usage parser ----------------------------------------
  // five_hour/seven_day are the two bars; model-specific weeklies go to the
  // tooltip; stale resets and non-numeric utilization drop out.
  {
    const future = (h) => new Date(Date.now() + h * 3600000).toISOString();
    const cl = limitsFromClaudeOauth({
      five_hour: { utilization: 42.4, resets_at: future(2) },
      seven_day: { utilization: 12, resets_at: future(100) },
      seven_day_sonnet: { utilization: 66, resets_at: future(100) },
    });
    assert.strictEqual(Math.round(cl.primary.pct), 42);
    assert.strictEqual(cl.primary.minutes, 300);
    assert.strictEqual(cl.secondary.minutes, 10080);
    assert.deepStrictEqual([...cl.tips], ['Sonnet wk: 66%']);
    assert.strictEqual(limitsFromClaudeOauth({ five_hour: { utilization: 'high' } }), null);
    assert.strictEqual(limitsFromClaudeOauth({ five_hour: { utilization: 10, resets_at: '2020-01-01T00:00:00Z' } }), null);
    assert.strictEqual(limitsFromClaudeOauth(null), null);
  }

  // ---- the generated state hook keeps "done" honest about background tasks ----
  // This runs the real generated script under real sh with a stub tmux, because
  // the counting is sed/grep inside a shell string — the exact place a mock
  // could drift from reality.
  {
    const hookDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmux-hook-'));
    const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmux-bin-'));
    const log = path.join(hookDir, 'tmux.log');
    fs.writeFileSync(path.join(binDir, 'tmux'),
      '#!/bin/sh\necho "$@" >> "$TMUX_LOG"\n', { mode: 0o755 });
    setStateHookDir(hookDir);
    try {
      const paths = ensureStateHookAssets();
      const { execFileSync } = require('child_process');
      const env = { ...process.env, TMUX_PANE: '%1', TMUX_LOG: log, PATH: `${binDir}:/usr/bin:/bin` };
      const run = (state, json) => {
        fs.writeFileSync(log, '');
        execFileSync('sh', [paths.script, state], { input: json, env, encoding: 'utf8' });
        return fs.readFileSync(log, 'utf8');
      };
      let out = run('done', '{"session_id":"s","hook_event_name":"Stop"}');
      assert.ok(out.includes('@agentmux_state done'), 'no task list -> done stands');
      out = run('done', '{"session_id":"s","background_tasks":[{"id":"a","status":"running","type":"subagent"}]}');
      assert.ok(out.includes('@agentmux_state working'), 'a running subagent keeps the turn working');
      out = run('done', '{"background_tasks":[{"id":"a","status":"running","type":"monitor"},{"id":"b","status":"completed","type":"subagent"}]}');
      assert.ok(out.includes('@agentmux_state done'), 'monitors and finished tasks never count');
      out = run('done', '{"background_tasks":[{"id":"a","status":"running","type":"shell"},{"id":"b","status":"running","type":"subagent"}]}');
      assert.ok(out.includes('@agentmux_state working'), 'shells still running hold the state');
      out = run('working', '{"background_tasks":[{"id":"a","status":"running","type":"subagent"}]}');
      assert.ok(out.includes('@agentmux_state working'), 'non-done states pass through untouched');
      const settingsJson = JSON.parse(fs.readFileSync(paths.settings, 'utf8'));
      assert.ok(settingsJson.hooks.SubagentStop, 'SubagentStop is hooked so the last task can close the turn');
    } finally {
      setStateHookDir(null);
      fs.rmSync(hookDir, { recursive: true, force: true });
      fs.rmSync(binDir, { recursive: true, force: true });
    }
  }

  const webviewSource = fs.readFileSync(path.join(root, 'media/main.js'), 'utf8');
  assert.match(webviewSource, /tab\.classList\.toggle\('hidden', !present\)/);
  assert.match(webviewSource, /tabAdd\.classList\.toggle\('hidden', !hasWorkspace\)/,
    'the + button no longer disappears once every agent is running — that took the only '
    + 'in-UI route to free mode with it, exactly when a full side bar makes you want another tab');
  assert.match(webviewSource, /closest\('button\[data-action\]'\)/,
    'menu entries route on their action, so an entry that names no agent still works');
  assert.match(webviewSource, /handoffText\.value/);
  assert.match(webviewSource, /type: 'createHandoff'/);
  assert.match(webviewSource, /m\.type === 'handoffDetails'/);
  assert.match(webviewSource, /m\.type === 'handoffChecking'/);
  assert.match(webviewSource, /hist \$\{history\}/);
  assert.match(webviewSource, /capture lag \$\{Math\.round\(latencyMs\)\} ms/,
    'latency is surfaced as a ring on the dot with the figure in its tooltip');
  assert.match(webviewSource, /classList\.toggle\('lag', lagging\)/);
  assert.match(webviewSource, /class="chip"/, 'footer facts render as chips');
  assert.match(webviewSource, /isAltDigit\(e\)/, 'Alt+1..9 switches tabs and is never typed into tmux');
  assert.match(webviewSource, /app\.style\.setProperty\('--agent-accent'/, 'the chrome follows the active agent colour');
  assert.match(webviewSource, /state-history|historyMode/);
  // Scroll must not fight the user: intent is recorded on the wheel event
  // itself, programmatic writes are recognised by position, and nothing
  // rewrites the saved position over an in-flight gesture.
  assert.match(webviewSource, /if \(e\.deltaY < 0\) \{\s*state\.follow = false/,
    'wheel-up drops follow synchronously — before the scroll event lands');
  assert.doesNotMatch(webviewSource, /programmaticScroll/,
    'no consume-once flag: it swallowed user scrolls and left follow stale');
  assert.match(webviewSource, /expectedScrollTop/,
    'programmatic writes are consumed only when they report their own position');
  assert.doesNotMatch(webviewSource, /wrap\.scrollHeight : state\.top/,
    'no stale-position restore: that is what yanked the view mid-gesture');
  assert.match(webviewSource, /wrap\.scrollTop <= 1\) requestHistory\(\)/,
    'wheel up against the top edge pages in scrollback');
  assert.match(webviewSource, /state\.historyMode = false;\s*state\.follow = true/,
    'wheeling past the end of scrollback is the deliberate way back to live');
  assert.match(source, /value="continue">Continue task/);
  assert.match(webviewSource, /compositionend/);
  assert.match(webviewSource, /scheduleReportSize/);
  assert.match(webviewSource, /type: 'resync'/);
  assert.match(webviewSource, /bgFrame/);
  assert.match(webviewSource, /arbiterVerdict/);
  assert.match(webviewSource, /path-link/);
  assert.match(webviewSource, /promptHistory/);
  assert.match(webviewSource, /updateVirtualWindow/);
  assert.match(webviewSource, /dataset\.agents/, 'the webview builds its roster from the host registry');
  assert.match(webviewSource, /setHandoffTargets/, 'the details step must offer a handoff peer');
  assert.doesNotMatch(webviewSource, /\['claude', 'codex'\]/, 'no hardcoded two-agent roster may remain');
  assert.match(webviewSource, /XTERM/, 'the original-terminal palette is available');
  assert.match(webviewSource, /deleteSession/, 'conversations can be deleted from the resume list');
  assert.doesNotMatch(webviewSource, /notePredict|drawSpark|xtermWriteFull/, 'removed features must not linger in the webview');
  // Webview robustness fixes: each is a freeze or a trap in the old code.
  assert.match(webviewSource, /const ESCAPE_CHARS = \/\[&<>"\]\/g/,
    'esc() must escape quotes before values reach HTML attributes');
  assert.match(webviewSource, /function clearScreen\(\)/,
    'clearing the mirror must drop virtual spacers and buffered frames');
  assert.match(webviewSource, /if \(m\.historyMode === true\)/,
    'a fresh webview adopts the host scrollback instead of freezing on the cached frame');
  assert.match(webviewSource, /e\.key === 'F6'/,
    'F6 releases the keyboard focus from the mirror');
  assert.match(webviewSource, /k === 'Tab' && \(e\.ctrlKey \|\| e\.metaKey\)/,
    'Ctrl/Cmd+Tab stays a workbench shortcut');
  assert.doesNotMatch(webviewSource, /lastSeen/, 'dead staleness counter is gone');
  assert.match(webviewSource, /setHintOverride/,
    'input failures survive the next roster tick instead of being wiped');
  assert.match(webviewSource, /statusLive/,
    'the live region is separate from the label that ticks with uptime');
  assert.match(webviewSource, /line\.charCodeAt\(i \+ 1\) === 93/,
    'OSC/DCS sequences are swallowed instead of rendered as text');
  assert.match(webviewSource, /pendingFrame = null/,
    'a buffered frame is dropped when the screen is cleared');
  assert.match(source, /if \(state\?\.historyMode\) state\.historyPending = true;/,
    'the ready handler re-arms the history capture for a fresh webview');
  assert.match(source, /type: 'bgFrame', agent, frame: bgFrame, meta: bgMeta, name/,
    'a background frame carries its session name, so the footer never shows a stale one');
  assert.match(source, /id="status-live" class="sr-only"/,
    'announcements have their own live region');

  // ---- navigation: go to the agent that needs you ---------------------------------------
  {
    const nav = makeProvider();
    for (const agent of AGENT_IDS) nav.agentState[agent].present = false;
    nav.activeAgent = 'claude';
    for (const agent of ['claude', 'codex', 'opencode']) nav.agentState[agent].present = true;
    const at = (agent, status, since) => {
      nav.agentState[agent].status = status;
      nav.agentState[agent].statusSince = since;
    };
    at('claude', 'working', 1000);
    at('codex', 'done', 2000);
    at('opencode', 'done', 3000);
    assert.strictEqual(nav.pickAttentionAgent(), 'opencode', 'the most recent completion wins among equals');
    at('codex', 'needs-input', 500);
    assert.strictEqual(nav.pickAttentionAgent(), 'codex',
      'an agent BLOCKED on you outranks a newer completion — it cannot make progress');
    at('codex', 'working', 500);
    at('opencode', 'working', 3000);
    assert.strictEqual(nav.pickAttentionAgent(), null, 'nothing to go to while everyone works');

    // Cycling walks only the agents that are actually running.
    at('claude', 'idle', 0); at('codex', 'idle', 0); at('opencode', 'idle', 0);
    assert.deepStrictEqual(nav.presentAgents().join(','), 'claude,codex,opencode');
    assert.strictEqual(await nav.cycleAgent(1), 'codex');
    assert.strictEqual(await nav.cycleAgent(-1), 'claude');
    assert.strictEqual(await nav.jumpToAgent({ index: 3 }), 'opencode');
    assert.strictEqual(await nav.jumpToAgent({ index: 9 }), null, 'an out-of-range jump does nothing');
    // …and the toggle returns to where you came from, not to the roster order.
    assert.strictEqual(nav.activeAgent, 'opencode');
    assert.strictEqual(await nav.gotoLastAgent(), 'claude');
    assert.strictEqual(await nav.gotoLastAgent(), 'opencode', 'the toggle alternates between two agents');
    nav.agentState.opencode.present = false;
    nav.activeAgent = 'claude';
    assert.notStrictEqual(await nav.gotoLastAgent(), 'opencode', 'a stopped agent is never a toggle target');

    // The picker lists the running tabs in jump order, then "new", then the
    // agents of other workspaces — and only a local pick changes the tab.
    nav.agentState.opencode.present = true;
    at('codex', 'needs-input', 10);
    nav.activeAgent = 'claude';
    const foreign = { session: 'tmux_claude_other', path: '/work/other', project: 'other', agentType: 'claude', label: '', status: 'working', lastTool: 'Bash', title: 'fixing CI' };
    nav.listOtherAgents = async () => [foreign];
    let foreignPicked = null;
    nav.otherAgentActions = async (row) => { foreignPicked = row; };
    quickPickAnswer = undefined; quickPickItems = null;
    assert.strictEqual(await nav.pickAgent(), null, 'cancelling the picker goes nowhere');
    assert.strictEqual(nav.activeAgent, 'claude');
    assert.deepStrictEqual(quickPickItems.filter((item) => item.agent).map((item) => item.agent), nav.presentAgents());
    const codexItem = quickPickItems.find((item) => item.agent === 'codex');
    assert.ok(/needs-input/.test(codexItem.description) && /#2/.test(codexItem.description),
      'a row carries the status and the number jumpAgent uses');
    assert.ok(/active/.test(quickPickItems.find((item) => item.agent === 'claude').description));
    assert.ok(quickPickItems.some((item) => item.action === 'new'), 'starting another agent is one of the choices');
    assert.ok(quickPickItems.some((item) => item.row === foreign), 'agents in other workspaces are listed too');
    quickPickAnswer = codexItem;
    assert.strictEqual(await nav.pickAgent(), 'codex');
    assert.strictEqual(nav.activeAgent, 'codex');
    quickPickAnswer = quickPickItems.find((item) => item.row === foreign);
    assert.strictEqual(await nav.pickAgent(), null);
    assert.strictEqual(foreignPicked, foreign, 'a foreign agent gets the mirror/open choice, not a tab switch');
    assert.strictEqual(nav.activeAgent, 'codex');
    quickPickAnswer = undefined;

    // Default keys: every binding names a declared command, no chord is bound
    // twice, and the mirror lets the whole Ctrl/Cmd+Shift+Alt family through.
    const navPkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    const declared = new Set(navPkg.contributes.commands.map((c) => c.command));
    const bindings = navPkg.contributes.keybindings;
    for (const b of bindings) {
      assert.ok(declared.has(b.command) || b.command === 'claudeTmux.view.focus', `${b.command} is not a declared command`);
      assert.strictEqual(b.mac, b.key.replace(/^ctrl\+/, 'cmd+'), `${b.key}: the mac chord mirrors the default one`);
    }
    assert.strictEqual(new Set(bindings.map((b) => b.key)).size, bindings.length, 'no chord is bound twice');
    const keyOf = (command, index) => bindings.find((b) => b.command === command && (index === undefined || b.args?.index === index))?.key;
    assert.strictEqual(keyOf('claudeTmux.pickAgent'), 'ctrl+shift+alt+g');
    assert.strictEqual(keyOf('claudeTmux.nextAgent'), 'ctrl+shift+alt+j');
    assert.strictEqual(keyOf('claudeTmux.prevAgent'), 'ctrl+shift+alt+k');
    assert.strictEqual(keyOf('claudeTmux.lastAgent'), 'ctrl+shift+alt+l');
    assert.strictEqual(keyOf('claudeTmux.newInstance'), 'ctrl+shift+alt+n');
    for (let i = 1; i <= 9; i++) assert.strictEqual(keyOf('claudeTmux.jumpAgent', i), `ctrl+shift+alt+${i}`);
    assert.ok(/\(e\.ctrlKey \|\| e\.metaKey\) && e\.shiftKey && e\.altKey\) return;/
      .test(fs.readFileSync(path.join(root, 'media/main.js'), 'utf8')),
      'the mirror must not swallow the AgentMux chord family');
  }

  // ---- scriptable surface ----------------------------------------------------------------
  {
    const api = makeProvider();
    for (const agent of AGENT_IDS) api.agentState[agent].present = false;
    api.agentState.claude.present = true;
    api.agentState.claude.status = 'done';
    api.activeAgent = 'claude';

    assert.strictEqual((await api.sendToAgent({ agent: 'codex', text: 'hi' })).reason, 'not-running',
      'a script is told why, instead of the input vanishing');
    assert.strictEqual((await api.sendToAgent({ agent: 'claude', text: '   ' })).reason, 'empty');
    assert.strictEqual((await api.sendToAgent({ agent: 'claude', text: 'x'.repeat(30001) })).reason, 'too-long');

    api.writerAgent = 'codex';
    const locked = await api.sendToAgent({ agent: 'claude', text: 'hi' });
    assert.deepStrictEqual({ ok: locked.ok, reason: locked.reason, writer: locked.writer },
      { ok: false, reason: 'pair-locked', writer: 'codex' },
      'the scripted path obeys the Pair Mode lock exactly like the side bar');
    api.writerAgent = null;

    api.handoff = { phase: 'awaitingAck' };
    assert.strictEqual((await api.sendToAgent({ agent: 'claude', text: 'hi' })).reason, 'transaction-in-progress');
    api.handoff = null;

    calls.length = 0;
    const sent = await api.sendToAgent({ agent: 'claude', text: 'run the tests' });
    assert.strictEqual(sent.ok, true);
    await waitForFlush(api, 'claude');
    assert.match(deliveredInput(), /run the tests\r$/, 'the text is typed and submitted');
    calls.length = 0;
    await api.sendToAgent({ agent: 'claude', text: 'no newline', submit: false });
    await waitForFlush(api, 'claude');
    assert.strictEqual(deliveredInput(), 'no newline', 'submit:false types without submitting');

    // status is a plain object a caller can branch on.
    const report = api.agentStatus({ quiet: true });
    assert.strictEqual(Object.keys(report).length, AGENT_IDS.length, 'every agent is reported');
    assert.strictEqual(report.claude.present, true);
    assert.strictEqual(api.agentStatus({ agent: 'claude', quiet: true }).codex, undefined,
      'asking about one agent returns only that agent');

    captureOutput = 'tail of the pane\n';
    const captured = await api.captureAgent({ agent: 'claude', lines: 40, quiet: true });
    assert.strictEqual(captured.ok, true);
    assert.match(captured.text, /tail of the pane/);
    // Capture asks the pane, not the cached presence, so it reports what is
    // really on screen — but it still refuses outside a workspace.
    const priorFolders = vscode.workspace.workspaceFolders;
    vscode.workspace.workspaceFolders = undefined;
    assert.strictEqual((await api.captureAgent({ agent: 'claude', quiet: true })).reason, 'no-workspace');
    vscode.workspace.workspaceFolders = priorFolders;

    // wait resolves on a status the agent ALREADY holds; the caller asked where
    // it is, not for the next transition. (Submitting a prompt above moved it
    // to working, which is exactly the state a real script would wait out.)
    assert.strictEqual(api.agentState.claude.status, 'working', 'submitting marks the agent working');
    api.setAgentStatus('claude', 'done');
    // (Objects the extension builds live in the vm realm, so compare fields.)
    const waited = await api.waitForAgent({ agent: 'claude', status: 'done', timeoutMs: 1000 });
    assert.strictEqual(waited.ok, true);
    assert.strictEqual(waited.agent, 'claude');
    assert.strictEqual(waited.status, 'done');
    const timedOut = await api.waitForAgent({ agent: 'claude', status: 'needs-input', timeoutMs: 1000 });
    assert.strictEqual(timedOut.ok, false);
    assert.strictEqual(timedOut.reason, 'timeout');
  }

  // ---- Shift+Enter is a newline, per agent ------------------------------------------------
  // Measured in live panes, one candidate at a time: Claude, Codex and OpenCode
  // read CSI-u; Hermes, pi and Antigravity read xterm modifyOtherKeys. There is
  // no universal encoding, and the wrong one types visible garbage into the
  // input box — so this table is data, not a guess.
  assert.strictEqual(AGENTS.claude.modEnter, '\x1b[13;2u');
  assert.strictEqual(AGENTS.codex.modEnter, '\x1b[13;2u');
  assert.strictEqual(AGENTS.opencode.modEnter, '\x1b[13;2u');
  assert.strictEqual(AGENTS.hermes.modEnter, '\x1b[27;2;13~');
  assert.strictEqual(AGENTS.pi.modEnter, '\x1b[27;2;13~');
  assert.strictEqual(AGENTS.antigravity.modEnter, '\x1b[27;2;13~');
  {
    const markup = provider.html({ asWebviewUri: (u) => u, cspSource: 'x:' });
    const shipped = JSON.parse(/data-agents="([^"]*)"/.exec(markup)[1].replace(/&quot;/g, '"'));
    const claude = shipped.find((a) => a.id === 'claude');
    assert.strictEqual(claude.modEnter, '\x1b[13;2u', 'the sequence reaches the webview');
    assert.ok(!/\x1b/.test(markup), 'and never as a raw control byte in the markup');
  }
  assert.match(webviewSource, /e\.shiftKey \? \(AGENT_META\[activeAgent\]\?\.modEnter \|\| '\\r'\)/,
    'plain Enter still submits; only Shift+Enter consults the table');

  // A free-mode agent writes the sequence as readable text, since JSON cannot
  // hold the byte. Only escape sequences are accepted — never literal text that
  // would simply be typed into the agent.
  settings.set('customAgents', [
    { id: 'kb1', command: 'x', modEnter: '\\x1b[13;2u' },
    { id: 'kb2', command: 'x', modEnter: '\\e[27;2;13~' },
    { id: 'kb3', command: 'x', modEnter: 'rm -rf /' },
    { id: 'kb4', command: 'x' },
  ]);
  const kb = Object.fromEntries(customAgentSpecs().map((s) => [s.id, s]));
  assert.strictEqual(kb.kb1.modEnter, '\x1b[13;2u', '\\xNN is decoded');
  assert.strictEqual(kb.kb2.modEnter, '\x1b[27;2;13~', '\\e is decoded');
  assert.strictEqual(kb.kb3.modEnter, '', 'a non-escape value is refused rather than typed');
  assert.strictEqual(kb.kb4.modEnter, '', 'no value means Shift+Enter keeps submitting, as before');

  // ---- per-agent tab identity --------------------------------------------------------------
  assert.strictEqual(accentChannels('#d97757'), '217, 119, 87');
  assert.strictEqual(accentChannels('nonsense'), '128, 128, 128', 'a bad colour degrades to grey');
  assert.strictEqual(derivedAccent('build'), derivedAccent('build'), 'the same id always gets the same hue');
  assert.notStrictEqual(derivedAccent('build'), derivedAccent('deploy'));
  assert.match(derivedAccent('build'), /^#[0-9a-f]{6}$/);
  assert.strictEqual(derivedMark('Build loop', 'build'), 'BU');
  assert.strictEqual(derivedMark('', 'x9'), 'X9');
  assert.strictEqual(kb.kb1.accent, derivedAccent('kb1'), 'a custom agent gets a derived accent');
  assert.strictEqual(kb.kb1.mark, 'KB', 'and a mark from its label');
  settings.set('customAgents', [{ id: 'kb5', command: 'x', label: 'Ship', accent: '#123456', mark: '⚓' }]);
  const kb5 = customAgentSpecs()[0];
  assert.strictEqual(kb5.accent, '#123456', 'both are overridable per entry');
  assert.strictEqual(kb5.mark, '⚓');
  settings.set('customAgents', []);

  {
    const markup = provider.html({ asWebviewUri: (u) => u, cspSource: 'x:' });
    assert.match(markup, /--agent-accent: 217, 119, 87/, 'the accent travels as channels, for any alpha');
    assert.match(markup, /class="agent-mark" aria-hidden="true">CC</, 'each tab carries its mark');
    assert.match(markup, /class="agent-swatch"[^>]*--agent-accent: 16, 163, 127/,
      'the launch menu leads with the same colour');
    const css = fs.readFileSync(path.join(root, 'media/main.css'), 'utf8');
    assert.match(css, /@container \(max-width: 78px\)/,
      'the mark replaces the label once a tab is too narrow to say anything');
    assert.match(css, /border-bottom: 2px solid rgba\(var\(--agent-accent/,
      'the colour rides the underline the tab already had — no new horizontal space');
    // The polish pass: layered surfaces, tabular numerals, and motion that
    // answers state changes instead of decorating.
    assert.match(markup, /style="--i:\d+"/, 'launcher rows carry their stagger index');
    assert.doesNotMatch(markup, /tab-ink/,
      'no sliding ink: a shared underline streaks between tabs during the slide');
    assert.doesNotMatch(webviewSource, /positionInk|screen-in/,
      'no per-switch ink layout reads or screen repaint animation');
    assert.match(webviewSource, /classList\.add\('scrolling'\)/, 'the mirror scrollbar only shows while scrolling');
    assert.match(webviewSource, /classList\.add\('tick'\)/, 'chips flash once when the counters move');
    assert.match(css, /--surface-1: color-mix/, 'surfaces are layered from the theme, not hardcoded');
    assert.match(css, /font-variant-numeric: tabular-nums/, 'metrics keep tabular numerals');
    assert.match(css, /@media \(prefers-contrast: more\)/, 'more contrast on request');
    assert.match(css, /@media \(forced-colors: active\)/, 'state colours survive forced colours');
    assert.match(css, /animation-iteration-count: 1 !important/,
      'reduced motion collapses every animation, not just the listed ones');
    assert.doesNotMatch(css, /#screen-wrap \{[^}]*border-left/,
      'the state rail stays gone');
  }

  // ---- a failed launch names the real cause ----------------------------------------------
  // "Cannot start Pi in tmux session tmux_pi_x" left the user to guess; the
  // overwhelmingly common cause is that the CLI is simply not installed.
  {
    const failing = makeProvider();
    let shown = '';
    const priorError = vscode.window.showErrorMessage;
    vscode.window.showErrorMessage = async (message) => { shown = message; return undefined; };
    // The real method re-probes PATH; here the probe result is the fixture.
    failing.runPreflight = async () => {};
    try {
      failing._preflight = { tmux: 'tmux 3.4', agents: byAgentIds(() => true) };
      failing._preflight.agents.pi = false;
      await failing.reportLaunchFailure('pi', 'tmux_pi_x');
      assert.match(shown, /Pi is not on PATH/, 'a missing CLI is reported as a missing CLI');
      assert.match(shown, /@earendil-works\/pi-coding-agent/, 'with the command that installs it');
      failing._preflight.agents.pi = true;
      await failing.reportLaunchFailure('pi', 'tmux_pi_x');
      assert.match(shown, /Cannot start Pi in tmux session/,
        'an installed CLI that still fails keeps the original message');
    } finally {
      vscode.window.showErrorMessage = priorError;
    }
  }

  // ---- integrations are inspectable, not just removable ----------------------------------
  {
    const integrations = makeProvider();
    const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmux-int-'));
    const priorXdg2 = process.env.XDG_CONFIG_HOME;
    const priorPi2 = process.env.PI_CODING_AGENT_DIR;
    process.env.XDG_CONFIG_HOME = path.join(fakeHome, 'config');
    process.env.PI_CODING_AGENT_DIR = path.join(fakeHome, 'pi');
    setStateHookDir(path.join(fakeHome, 'hooks'));
    settings.set('stateHooks', true);
    try {
      const before = integrations.integrationCatalog();
      const byId = Object.fromEntries(before.map((e) => [e.id, e]));
      assert.strictEqual(byId['opencode-plugin'].state, 'not installed');
      assert.strictEqual(byId['pi-extension'].state, 'not installed');
      assert.strictEqual(byId['codex-hooks'].state, 'passed at launch',
        'the Codex hooks are launch arguments, not a file, and say so');
      assert.strictEqual(byId['codex-hooks'].file, null);

      assert.strictEqual(byId['pi-extension'].install(), true);
      assert.strictEqual(byId['opencode-plugin'].install(), true);
      const after = Object.fromEntries(integrations.integrationCatalog().map((e) => [e.id, e]));
      assert.strictEqual(after['pi-extension'].state, 'installed');
      assert.strictEqual(after['opencode-plugin'].state, 'installed');

      // A file left behind by an older AgentMux must read as stale, not as fine.
      fs.writeFileSync(after['pi-extension'].file, '// an older version\n');
      const stale = Object.fromEntries(integrations.integrationCatalog().map((e) => [e.id, e]));
      assert.strictEqual(stale['pi-extension'].state, 'out of date',
        'content is compared, so a stale integration is visible instead of silently wrong');
      assert.strictEqual(stale['pi-extension'].install(), true);
      assert.strictEqual(
        integrations.integrationCatalog().find((e) => e.id === 'pi-extension').state, 'installed');

      assert.strictEqual(after['pi-extension'].remove(), true);
      assert.strictEqual(
        integrations.integrationCatalog().find((e) => e.id === 'pi-extension').state, 'not installed');

      settings.set('codexHooks', false);
      assert.strictEqual(
        integrations.integrationCatalog().find((e) => e.id === 'codex-hooks').state, 'off');
      settings.set('codexHooks', true);
    } finally {
      if (priorXdg2 == null) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = priorXdg2;
      if (priorPi2 == null) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = priorPi2;
      setStateHookDir(null);
      settings.set('stateHooks', false);
      fs.rmSync(fakeHome, { recursive: true, force: true });
    }
  }

  // ---- agent presets -------------------------------------------------------------
  {
    assert.ok(Array.isArray(AGENT_PRESETS), 'AGENT_PRESETS is an array');
    const presetIds = AGENT_PRESETS.map((p) => p.id);
    assert.ok(presetIds.includes('aider'), 'includes aider preset');
    assert.ok(presetIds.includes('goose'), 'includes goose preset');
    assert.ok(presetIds.includes('cursor'), 'includes cursor preset');
    assert.ok(presetIds.includes('continue'), 'includes continue preset');

    for (const preset of AGENT_PRESETS) {
      assert.ok(preset.command, `preset ${preset.id} has a command`);
      assert.ok(preset.label, `preset ${preset.id} has a label`);
      assert.ok(preset.detection, `preset ${preset.id} has detection rules`);
    }
  }

  // ---- IPC socket server & request handling ---------------------------------------
  {
    const provider = makeProvider();
    provider.agentState.claude.present = true;
    provider.agentState.claude.status = 'idle';
    provider.agentState.claude.lastFrame = 'Line 1\nLine 2\nLine 3\n$ ';

    // Test IPC 'list'
    let written = '';
    const mockSocket = { write: (str) => { written += str; } };
    provider.handleIpcRequest({ action: 'list' }, mockSocket);
    const listRes = JSON.parse(written.trim());
    assert.strictEqual(listRes.ok, true);
    assert.ok(listRes.agents.some((a) => a.id === 'claude'));

    // Test IPC 'status'
    written = '';
    provider.handleIpcRequest({ action: 'status', agent: 'claude' }, mockSocket);
    const statusRes = JSON.parse(written.trim());
    assert.strictEqual(statusRes.ok, true);
    assert.strictEqual(statusRes.agent, 'claude');
    assert.strictEqual(statusRes.status, 'idle');

    // Test IPC 'read'
    written = '';
    provider.handleIpcRequest({ action: 'read', agent: 'claude', lines: 2 }, mockSocket);
    const readRes = JSON.parse(written.trim());
    assert.strictEqual(readRes.ok, true);
    assert.strictEqual(readRes.lines.length, 2);
    assert.strictEqual(readRes.lines[1], '$ ');

    // Test IPC dialog collision protection
    written = '';
    provider.agentState.claude.status = 'needs-input';
    provider.handleIpcRequest({ action: 'prompt', agent: 'claude', text: 'ls' }, mockSocket);
    const blockRes = JSON.parse(written.trim());
    assert.strictEqual(blockRes.ok, false);
    assert.strictEqual(blockRes.error, 'agent_blocked');
    provider.agentState.claude.status = 'idle';

    // --until blocked is the documented word for needs-input: it must resolve.
    written = '';
    provider.writerAgent = null; // a Pair Mode lock left in workspaceState by an earlier block
    provider.handleIpcRequest({ action: 'prompt', agent: 'claude', text: 'hi', wait: true, until: 'blocked', timeout: 5000 }, mockSocket);
    await waitForFlush(provider, 'claude');
    provider.setAgentStatus('claude', 'needs-input');
    const blockedWait = JSON.parse(written.trim());
    assert.strictEqual(blockedWait.ok, true, `--until blocked resolves on needs-input: ${written}`);
    assert.strictEqual(blockedWait.status, 'needs-input');
    assert.strictEqual(blockedWait.blocked, true);

    // A caller waiting for `done` is told at once when the agent stops to ask a
    // question, instead of sitting out the whole timeout.
    written = '';
    provider.agentState.claude.status = 'idle';
    provider.handleIpcRequest({ action: 'prompt', agent: 'claude', text: 'hi', wait: true, until: 'done', timeout: 5000 }, mockSocket);
    await waitForFlush(provider, 'claude');
    provider.setAgentStatus('claude', 'needs-input');
    const doneWait = JSON.parse(written.trim());
    assert.strictEqual(doneWait.ok, true, '--until done resolves when the agent blocks on a dialog');
    assert.strictEqual(doneWait.blocked, true);

    // The plain case still reports done.
    written = '';
    provider.agentState.claude.status = 'idle';
    provider.handleIpcRequest({ action: 'prompt', agent: 'claude', text: 'hi', wait: true, until: 'done', timeout: 5000 }, mockSocket);
    await waitForFlush(provider, 'claude');
    provider.setAgentStatus('claude', 'done');
    const plainDone = JSON.parse(written.trim());
    assert.strictEqual(plainDone.ok, true);
    assert.strictEqual(plainDone.status, 'done');
    assert.strictEqual(plainDone.blocked, false);
    assert.strictEqual((provider._statusListeners || []).length, 0, 'wait listeners are removed once resolved');
    provider.agentState.claude.status = 'idle';

    provider.closeIpcServer();
  }

  // ---- stall watchdog -------------------------------------------------------------
  {
    const provider = makeProvider();
    provider.agentState.claude.present = true;
    provider.agentState.claude.status = 'idle';
    provider.agentState.claude.lastFrame = 'prompt> ';

    provider.armStallWatchdog('claude');
    assert.ok(provider._stallTimers.claude, 'stall timer armed');
    // Transition to working clears the stall timer
    provider.setAgentStatus('claude', 'working');
    assert.strictEqual(provider.agentState.claude.stalled, false);
    assert.strictEqual(provider._stallTimers.claude, undefined);

    provider.closeIpcServer();
  }

  // ---- background done notification -----------------------------------------------
  {
    const provider = makeProvider();
    provider.agentState.claude.present = true;
    provider.agentState.codex.present = true;
    provider.activeAgent = 'claude';
    provider.setAgentStatus('codex', 'working');

    let notified = false;
    provider.maybeNotifyDone = (agent) => { notified = agent; };
    provider.setAgentStatus('codex', 'done');

    assert.strictEqual(notified, 'codex', 'background agent transitioning to done triggers notification');
    assert.strictEqual(provider.agentState.codex.attention, 'done', 'codex attention set to done');

    // Switching to codex clears attention
    provider.switchAgent('codex');
    assert.strictEqual(provider.agentState.codex.attention, null, 'switching to agent clears attention');

    provider.closeIpcServer();
  }

  // ---- input resilience & tmux control regex --------------------------------------
  {
    const client = new TmuxControlClient();
    client.alive = true;
    client.proc = { stdin: { write: () => {} }, exitCode: null };
    let resolved = null;
    const entry = { remaining: 1, ok: true, out: '', resolve: (res) => { resolved = res; }, timer: null };
    client.pending.push(entry);

    // Terminal screen output containing '%end of file' should NOT trigger %end
    client.onLine('%begin 1725350000 1 0');
    assert.ok(client.current, 'current block opened by exact %begin');
    client.onLine('%end of ruby file');
    assert.ok(client.current, 'text line starting with %end does not close block');
    assert.strictEqual(client.current.lines.length, 1);
    assert.strictEqual(client.current.lines[0], '%end of ruby file');

    // Real %end closes block
    client.onLine('%end 1725350000 1 0');
    assert.strictEqual(client.current, null, 'exact %end closes block');
    assert.ok(resolved, 'entry resolved');
    assert.strictEqual(resolved.ok, true);
    assert.strictEqual(resolved.out, '%end of ruby file\n');
  }

  // ---- a timed-out send is reported and discarded, never replayed ---------------
  // A send-keys child that never answers (wedged tmux server under multi-window
  // load) used to wedge the pump forever. Now the timeout fails the send with
  // its reason; the bytes are NOT kept for a later replay, because the server
  // may still run that send-keys once it catches up (the client already handed
  // it over), and a replay would type the text — and any Enter — twice.
  {
    const provider = makeProvider();
    setTmuxTimeouts(0, 40); // short input bound so the timeout path runs fast
    provider.activeAgent = 'codex';
    messages.length = 0;
    calls.length = 0;
    holdNextSend = true; // the send-keys child never answers
    provider.queueInput('codex', 'hello', true);
    await provider.inputQueues.codex.chain;
    assert.strictEqual(provider.inputQueues.codex.data, '', 'timed-out input is not kept for replay');
    assert.strictEqual(provider.inputQueues.codex.inFlight, false, 'the pump is not wedged');
    const err = lastOfType('inputError');
    assert.ok(err, 'the UI is told the text was not delivered');
    assert.strictEqual(err.reason, 'timeout', 'the hint carries the reason');
    assert.strictEqual(err.failedBytes, 5);
    // The hung child answering late must not deliver anything by itself...
    const late = heldSendCallback;
    heldSendCallback = null;
    late(null, '', '');
    await new Promise((r) => setTimeout(r, 10));
    assert.strictEqual(provider.inputQueues.codex.data, '', 'a late answer changes nothing');
    // ...and the next keystroke sends only itself.
    calls.length = 0;
    await provider.queueInput('codex', ' world', true);
    assert.strictEqual(decodeSendCalls(sendCalls()), ' world', 'nothing from the failed send is replayed');
    assert.strictEqual(provider.inputQueues.codex.inFlight, false);
    setTmuxTimeouts(15000, 10000);
    provider.closeIpcServer();
  }

  // ---- a timed-out capture must not tear down a live session -----------------
  // Under load the server can be too slow to answer; that is "unknown", never
  // "absent": no overlay flash, no dropped tab, no cache invalidation.
  {
    const provider = makeProvider();
    setTmuxTimeouts(40, 10000);
    vscode.workspace.workspaceFolders[0].uri.fsPath = workspace;
    provider.activeAgent = 'codex';
    provider.agentState.codex.present = true;
    provider.agentState.codex.lastFrame = 'old-frame';
    messages.length = 0;
    hangNextCapture = true; // this tick's capture-pane never answers
    await provider.tickOnce(false);
    assert.strictEqual(provider.agentState.codex.present, true, 'presence survives a slow capture');
    assert.strictEqual(provider.agentState.codex.lastFrame, 'old-frame', 'the last frame is kept');
    assert.ok(!messages.some((m) => m.type === 'nosession'), 'no "no session" overlay on timeout');
    assert.ok(!messages.some((m) => m.type === 'frame'), 'no frame is posted on timeout');
    const lateCapture = heldCaptureCallback;
    heldCaptureCallback = null;
    lateCapture(null, 'too late\n', '');
    setTmuxTimeouts(15000, 10000);
    provider.closeIpcServer();
  }

  // ---- copy mode swallows typing: leave it before delivering keys ---------------
  {
    const provider = makeProvider();
    provider.activeAgent = 'claude';
    messages.length = 0;
    // A pane someone scrolled from an attached terminal: healthy agent, but the
    // pane sits in copy-mode, where send-keys is silently eaten.
    agentInfoOutput = 'claude\t1\tclaude\t1700000000\tgen-a\t\t\t\t4242\t999\t1\tcopy-mode\t\tClaude Code\n';
    await provider.pollPresence(true);
    assert.strictEqual(provider.agentState.claude.present, true, 'a pane in copy mode is still a running agent');
    assert.strictEqual(provider.agentState.claude.paneMode, 'copy-mode', 'the presence probe must report the pane mode');
    await provider.tick(true);
    const frame = messages.findLast((m) => m.type === 'frame' && m.agent === 'claude');
    assert.strictEqual(frame && frame.paneMode, 'copy-mode', 'the frame tells the webview the pane is in copy mode');

    calls.length = 0;
    provider.queueInput('claude', 'h');
    await waitForFlush(provider, 'claude');
    const tmuxCalls = calls.filter((call) => call.command === 'tmux');
    assert.strictEqual(tmuxCalls[0].args[0], 'send-keys', 'copy mode is left with a send-keys command');
    assert.deepStrictEqual(tmuxCalls[0].args.slice(-2), ['-X', 'cancel'], 'the cancel goes out before the keys');
    assert.strictEqual(sendCalls().length, 1, 'the keystroke itself is still delivered');
    assert.ok(calls.indexOf(tmuxCalls[0]) < calls.indexOf(sendCalls()[0]), 'cancel first, keys second');
    assert.strictEqual(provider.agentState.claude.paneMode, '', 'the mode is cleared once cancelled');

    calls.length = 0;
    provider.queueInput('claude', 'i');
    await waitForFlush(provider, 'claude');
    assert.strictEqual(calls.filter((call) => call.args.includes('cancel')).length, 0,
      'a second keystroke must not cancel again (that would error and cost a tmux command)');
    assert.strictEqual(calls[0].args[0], 'send-keys', 'the hot path stays one send-keys');

    // Modes that do not take -X commands (clock) end with the first key on
    // their own; never send a cancel that tmux would refuse.
    agentInfoOutput = 'claude\t1\tclaude\t1700000000\tgen-a\t\t\t\t4242\t999\t1\tclock-mode\t\tClaude Code\n';
    await provider.pollPresence(true);
    assert.strictEqual(provider.agentState.claude.paneMode, 'clock-mode');
    calls.length = 0;
    provider.queueInput('claude', 'j');
    await waitForFlush(provider, 'claude');
    assert.strictEqual(calls.filter((call) => call.args.includes('cancel')).length, 0, 'no -X cancel outside copy/view mode');
    assert.strictEqual(sendCalls().length, 1);

    // Back to a plain pane: the flag clears without any input.
    agentInfoOutput = 'claude\t1\tclaude\t1700000000\tgen-a\t\t\t\t4242\t999\t0\t\t\tClaude Code\n';
    await provider.pollPresence(true);
    assert.strictEqual(provider.agentState.claude.paneMode, '', 'leaving the mode in tmux clears the flag on the next probe');
    agentInfoOutput = null;
    provider.closeIpcServer();
  }

  // ---- enabled agents: the roster is a setting ------------------------------------
  // The built-ins AgentMux shows come from claudeTmux.enabledAgents; hermes and
  // pi are off by default. A disabled agent must be absent everywhere at once
  // (tab, presence, status), while custom agents stay explicit choices and an
  // empty or misspelled list must never leave the view with nothing to show.
  {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    assert.strictEqual(
      JSON.stringify(pkg.contributes.configuration.properties['claudeTmux.enabledAgents'].default),
      JSON.stringify(DEFAULT_ENABLED_AGENTS),
      'package.json and the code must agree on the default roster');

    settings.set('customAgents', []);
    settings.set('enabledAgents', ['claude', 'codex', 'opencode', 'antigravity', 'devin']);
    rebuildAgentRegistry();
    assert.ok(!AGENT_IDS.includes('hermes') && !AGENT_IDS.includes('pi'),
      'the default roster is everything except hermes and pi');
    assert.strictEqual(AGENT_IDS.join(','), 'claude,codex,opencode,antigravity,devin',
      'tab order follows the built-in registry, not the setting order');
    assert.strictEqual(enabledAgentsChanged(), false, 'the reload snapshot matches the rebuilt registry');
    settings.set('enabledAgents', [...DEFAULT_ENABLED_AGENTS, 'hermes']);
    assert.strictEqual(enabledAgentsChanged(), true, 'a different list asks for a reload');
    settings.set('enabledAgents', [...DEFAULT_ENABLED_AGENTS]);

    // The markup and the per-agent structures follow the filtered roster.
    const filtered = makeProvider();
    const filteredMarkup = filtered.html({ asWebviewUri: (u) => u, cspSource: 'vscode-resource:' });
    assert.doesNotMatch(filteredMarkup, /data-agent="hermes"/, 'a disabled agent gets no tab');
    assert.doesNotMatch(filteredMarkup, /Start Hermes/);
    assert.doesNotMatch(filteredMarkup, /data-agent="pi"/);
    assert.doesNotMatch(filteredMarkup, /Start Pi/);
    assert.match(filteredMarkup, /data-agent="devin"/, 'the enabled agent keeps its tab');
    assert.ok(!('hermes' in filtered.agentState) && !('pi' in filtered.agentState),
      'no per-agent structure exists for a disabled agent');
    assert.strictEqual((filteredMarkup.match(/class="agent-tab/g) || []).length, AGENT_IDS.length);
    filtered.closeIpcServer();

    // A saved tab that is now disabled falls back to the first enabled agent.
    state.set('claudeTmux.activeAgent', 'hermes');
    const fallback = makeProvider();
    assert.strictEqual(fallback.activeAgent, 'claude',
      'a disabled saved tab falls back to the first enabled agent');
    fallback.closeIpcServer();
    state.delete('claudeTmux.activeAgent');

    // Unknown ids are dropped, matching is forgiving, order stays canonical.
    settings.set('enabledAgents', [' DEVIN ', 'nope', 'claude']);
    rebuildAgentRegistry();
    assert.strictEqual(AGENT_IDS.join(','), 'claude,devin',
      'unknown ids are dropped and ids are matched case-insensitively');

    // An empty or all-unknown list falls back to the default.
    settings.set('enabledAgents', ['gpt-9']);
    rebuildAgentRegistry();
    assert.strictEqual(AGENT_IDS.join(','), DEFAULT_ENABLED_AGENTS.join(','),
      'an all-unknown list falls back to the default');
    settings.set('enabledAgents', []);
    rebuildAgentRegistry();
    assert.strictEqual(AGENT_IDS.join(','), DEFAULT_ENABLED_AGENTS.join(','),
      'an empty list falls back to the default');

    // Custom agents are explicit choices and are never filtered; a disabled
    // built-in id stays reserved so a custom agent cannot take it.
    settings.set('customAgents', [{ id: 'solo', label: 'Solo', command: 'solo' }]);
    settings.set('enabledAgents', ['claude']);
    rebuildAgentRegistry();
    assert.strictEqual(AGENT_IDS.join(','), 'claude,solo', 'free-mode agents survive the filter');
    settings.set('customAgents', [{ id: 'hermes', label: 'Not Hermes', command: 'nope' }]);
    rebuildAgentRegistry();
    assert.strictEqual(AGENT_IDS.join(','), 'claude', 'a built-in id stays reserved even while disabled');

    // Functions that name an agent must refuse an unknown/disabled one rather
    // than fall back to the active tab and type there.
    const api = makeProvider();
    api.activeAgent = 'claude';
    assert.strictEqual((await api.sendToAgent({ agent: 'hermes', text: 'hi' })).reason, 'unknown-agent');
    assert.strictEqual((await api.captureAgent({ agent: 'hermes', quiet: true })).reason, 'unknown-agent');
    assert.strictEqual((await api.waitForAgent({ agent: 'hermes', status: 'done', timeoutMs: 1000 })).reason,
      'unknown-agent');
    const refused = api.agentStatus('hermes');
    assert.strictEqual(refused.error, 'unknown-agent');
    assert.strictEqual(refused.agent, 'hermes');
    api.closeIpcServer();

    // ---- a disabled integration is hidden unless it is already installed --------
    const fakeHome2 = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmux-enabled-'));
    const priorXdg = process.env.XDG_CONFIG_HOME;
    const priorPiDir = process.env.PI_CODING_AGENT_DIR;
    process.env.XDG_CONFIG_HOME = path.join(fakeHome2, 'config');
    process.env.PI_CODING_AGENT_DIR = path.join(fakeHome2, 'pi');
    try {
      settings.set('enabledAgents', ['claude']);
      rebuildAgentRegistry();
      const catalogProvider = makeProvider();
      const catalog = catalogProvider.integrationCatalog();
      assert.ok(!catalog.some((entry) => entry.id === 'codex-hooks'),
        'the integrations menu does not offer hooks for a disabled agent');
      assert.ok(!catalog.some((entry) => entry.id === 'pi-extension'),
        'the integrations menu does not offer a plugin for a disabled agent');
      catalogProvider.closeIpcServer();
    } finally {
      if (priorXdg == null) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = priorXdg;
      if (priorPiDir == null) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = priorPiDir;
      fs.rmSync(fakeHome2, { recursive: true, force: true });
    }

    // Restore the full registry: the test host is one process.
    settings.set('enabledAgents', [...BUILTIN_AGENT_IDS]);
    settings.set('customAgents', []);
    rebuildAgentRegistry();
    assert.strictEqual(AGENT_IDS.join(','), BUILTIN_AGENT_IDS.join(','));
    settings.delete('enabledAgents');
  }

  // ---- MCP bridge: reports the real version and documents raw ----------------
  // The bridge is a separate process serving JSON-RPC on stdio; the two defects
  // this guards against were invisible from the extension side.
  {
    const { execFileSync } = require('child_process');
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    const out = execFileSync(process.execPath, [path.join(root, 'bin', 'agentmux-mcp.js')], {
      input: '{"jsonrpc":"2.0","id":1,"method":"initialize"}\n'
        + '{"jsonrpc":"2.0","id":2,"method":"tools/list"}\n',
      encoding: 'utf8',
      timeout: 10000,
    });
    const replies = out.trim().split('\n').map((line) => JSON.parse(line));
    const init = replies.find((m) => m.id === 1);
    const tools = replies.find((m) => m.id === 2);
    assert.strictEqual(init.result.serverInfo.version, pkg.version,
      'the MCP server reports the extension version, not a baked-in patch level');
    const prompt = tools.result.tools.find((tool) => tool.name === 'prompt_agent');
    assert.ok(prompt.inputSchema.properties.raw, 'raw is declared in the prompt_agent schema');
  }

  // ---- multi-instance support (N simultaneous instances of the same CLI) ---------
  {
    assert.deepStrictEqual({ ...parseInstanceId('claude') }, { id: 'claude', agentType: 'claude', instanceNum: 1 });
    assert.deepStrictEqual({ ...parseInstanceId('claude-2') }, { id: 'claude-2', agentType: 'claude', instanceNum: 2 });
    assert.deepStrictEqual({ ...parseInstanceId('codex-3') }, { id: 'codex-3', agentType: 'codex', instanceNum: 3 });
    assert.strictEqual(parseInstanceId('claude-1'), null, 'slot 1 uses the base id for backward compatibility');
    assert.strictEqual(parseInstanceId('unknown-2'), null);
    assert.strictEqual(agentTypeOf('claude-2'), 'claude');
    assert.strictEqual(agentSpec('codex-3').command, 'codex');
    assert.strictEqual(formatInstanceId('claude', 1), 'claude');
    assert.strictEqual(formatInstanceId('claude', 2), 'claude-2');

    // Unique, collision-free tmux session names per instance.
    const folder = path.basename(workspace);
    assert.strictEqual(baseSessionNameForInstance('claude', 1, workspace), `tmux_${folder}`);
    assert.strictEqual(baseSessionNameForInstance('claude', 2, workspace), `tmux_${folder}__2`);
    assert.strictEqual(baseSessionName('claude-3', workspace), `tmux_${folder}__3`);
    assert.strictEqual(baseSessionNameForInstance('codex', 2, workspace), `codex_${folder}__2`);

    // Extra instances inherit detection rules, launch args and pane matching from their agentType.
    assert.strictEqual(launchArgs('codex-2'), launchArgs('codex'));
    assert.strictEqual(detectState('claude-2', detectionContext('thinking… (esc to interrupt)')).status, 'working');
    assert.ok(paneLooksLikeAgent('claude-2', 'claude'));
    assert.ok(!paneLooksLikeAgent('claude-2', 'codex'));

    // Session-name and metadata matching for startup discovery.
    const m1 = matchSessionToAgentType(`tmux_${folder}`, workspace);
    assert.deepStrictEqual({ ...m1 }, { agentType: 'claude', instanceNum: 1, preferredId: 'claude' });
    const m2 = matchSessionToAgentType(`tmux_${folder}__2`, workspace);
    assert.deepStrictEqual({ ...m2 }, { agentType: 'claude', instanceNum: 2, preferredId: 'claude-2' });
    const mManual = matchSessionToAgentType(`codex_${folder}-2`, workspace);
    assert.deepStrictEqual({ ...mManual }, { agentType: 'codex', instanceNum: 2, preferredId: 'codex-2' });
    const mMeta = matchSessionToAgentType('custom_named_claude', workspace, 'claude', 'claude-4');
    assert.deepStrictEqual({ ...mMeta }, { agentType: 'claude', instanceNum: 4, preferredId: 'claude-4' });

    // Startup discovery: detect 3 Claude + 2 Codex sessions already running in tmux,
    // ignoring a session belonging to another workspace.
    const multi = makeProvider();
    sessionListOutput = [
      `tmux_${folder}\t${workspace}\tclaude\tclaude\t`,
      `tmux_${folder}__2\t${workspace}\tclaude\tclaude-2\t`,
      `tmux_${folder}__3\t${workspace}\tclaude\tclaude-3\tClaude Auth`,
      `codex_${folder}\t${workspace}\tcodex\tcodex\t`,
      `codex_${folder}__2\t${workspace}\tcodex\tcodex-2\t`,
      `tmux_${folder}__4\t/tmp/another-project\tclaude\tclaude-4\t`,
    ].join('\n');
    messages.length = 0;
    await multi.pollPresence(true);
    assert.ok(multi.hasInstance('claude') && multi.hasInstance('claude-2') && multi.hasInstance('claude-3'),
      'all 3 Claude sessions are discovered at startup');
    assert.ok(multi.hasInstance('codex') && multi.hasInstance('codex-2'),
      'both Codex sessions are discovered at startup');
    assert.ok(!multi.hasInstance('claude-4'), 'sessions from another workspace are never adopted');
    assert.strictEqual(multi.agentState['claude-2'].present, true);
    assert.strictEqual(multi.agentState['claude-3'].present, true);
    assert.strictEqual(multi.agentState['codex-2'].present, true);

    // Numbered labels, custom label persistence, marks, and tab ordering.
    assert.strictEqual(multi.instanceLabel('claude'), 'Claude 1');
    assert.strictEqual(multi.instanceLabel('claude-2'), 'Claude 2');
    assert.strictEqual(multi.instanceLabel('claude-3'), 'Claude Auth', 'tmux @agentmux_label is preserved on discovery');
    assert.strictEqual(multi.instanceLabel('codex'), 'Codex 1');
    assert.strictEqual(multi.instanceLabel('codex-2'), 'Codex 2');
    assert.strictEqual(multi.instanceMark('claude'), 'CC1');
    assert.strictEqual(multi.instanceMark('claude-2'), 'CC2');
    const order = multi.instanceIds();
    assert.ok(order.indexOf('claude') < order.indexOf('claude-2') && order.indexOf('claude-2') < order.indexOf('claude-3'),
      'same-CLI instances are grouped and sorted by instance number');
    assert.ok(order.indexOf('claude-3') < order.indexOf('codex'),
      'CLI groups remain in canonical roster order');

    const agentsMsg = lastOfType('agents');
    assert.ok(Array.isArray(agentsMsg.order) && agentsMsg.order.includes('claude-2') && agentsMsg.order.includes('codex-2'),
      'agents message carries ordered multi-instance roster');
    assert.strictEqual(agentsMsg.agents['claude-2'].session, `tmux_${folder}__2`);
    assert.strictEqual(agentsMsg.agents['claude-3'].label, 'Claude Auth');

    // Allocating a 4th Claude instance avoids colliding with existing 1..3.
    const nextInst = await multi.allocateNewInstance('claude');
    assert.strictEqual(nextInst.id, 'claude-4');
    assert.strictEqual(nextInst.tmuxTarget, `tmux_${folder}__4-${require('crypto').createHash('sha256').update(fs.realpathSync.native(workspace)).digest('hex').slice(0, 8)}`,
      'when another project owns <base>__4, the new instance disambiguates with the workspace path hash');
    multi.removeExtraInstance('claude-4');

    // Rename instance updates label and stamps @agentmux_label on its tmux session only.
    calls.length = 0;
    inputBoxAnswer = 'Claude Tests';
    await multi.renameInstance('claude-2');
    assert.strictEqual(multi.instanceLabel('claude-2'), 'Claude Tests');
    assert.ok(calls.some((c) => c.args[0] === 'set-option' && c.args.includes(`tmux_${folder}__2`) && c.args.includes('@agentmux_label') && c.args.includes('Claude Tests')),
      'rename stamps @agentmux_label on the exact instance session');
    inputBoxAnswer = undefined;

    // Handoff, Arbiter, IPC and scriptable API work with sibling instances.
    assert.ok(multi.handoffCandidates('claude').includes('claude-2'),
      'handoff can target a sibling instance of the same CLI');
    assert.ok(multi.arbiterParticipants().includes('claude-2') && multi.arbiterParticipants().includes('codex-2'),
      'arbiter includes all running instances');
    const statusReport = multi.agentStatus({ agent: 'claude-2', quiet: true });
    assert.strictEqual(statusReport['claude-2'].present, true);
    assert.strictEqual(statusReport['claude-2'].agentType, 'claude');

    let ipcOut = '';
    const mockSock = { write: (s) => { ipcOut += s; } };
    multi.handleIpcRequest({ action: 'list' }, mockSock);
    const ipcList = JSON.parse(ipcOut.trim());
    assert.ok(ipcList.agents.some((a) => a.id === 'claude-2' && a.agentType === 'claude' && a.session === `tmux_${folder}__2`),
      'IPC list exposes each instance id, agentType, and tmux session');

    // Independent kill: killing claude-2 destroys ONLY tmux_<folder>__2 and leaves siblings running.
    calls.length = 0;
    warningAnswer = 'Kill';
    multi.activeAgent = 'claude-2';
    // Remove claude-2 from mock tmux listing so post-kill discovery doesn't re-add it.
    sessionListOutput = [
      `tmux_${folder}\t${workspace}\tclaude\tclaude\t`,
      `tmux_${folder}__3\t${workspace}\tclaude\tclaude-3\tClaude Auth`,
      `codex_${folder}\t${workspace}\tcodex\tcodex\t`,
      `codex_${folder}__2\t${workspace}\tcodex\tcodex-2\t`,
    ].join('\n');
    await multi.kill('claude-2');
    const killCalls = calls.filter((c) => c.args[0] === 'kill-session');
    assert.strictEqual(killCalls.length, 1, 'exactly one tmux kill-session is issued');
    assert.strictEqual(killCalls[0].args.at(-1), `=tmux_${folder}__2`, 'only the targeted instance session is killed');
    assert.ok(!multi.hasInstance('claude-2'), 'killed extra instance is removed from registry');
    assert.strictEqual(multi.agentState.claude.present, true, 'sibling slot 1 stays alive');
    assert.strictEqual(multi.agentState['claude-3'].present, true, 'sibling slot 3 stays alive');
    assert.notStrictEqual(multi.activeAgent, 'claude-2', 'active tab switches away from the killed instance');

    // killPick lists all running instances across the same CLI.
    quickPickAnswer = undefined;
    quickPickItems = null;
    await multi.killPick();
    assert.ok((quickPickItems || []).some((it) => it.session === `tmux_${folder}` && it.agent === 'claude'));
    assert.ok((quickPickItems || []).some((it) => it.session === `tmux_${folder}__3` && it.agent === 'claude-3'));

    // cleanupSessions recognizes running extra instances as live (not leftover).
    quickPickItems = null;
    await multi.cleanupSessions();
    const claude3Item = (quickPickItems || []).find((it) => it.session === `tmux_${folder}__3`);
    assert.ok(claude3Item && /running agent/.test(claude3Item.description),
      'cleanupSessions recognizes live multi-instance sessions');

    // Webview multi-instance plumbing checks.
    assert.match(webviewSource, /function ensureInstanceUi/, 'webview dynamically creates tabs for extra instances');
    assert.match(webviewSource, /function pruneExtraInstances/, 'webview removes tabs of killed extra instances');
    assert.match(webviewSource, /type: 'killInstance'/, 'tabs can kill an individual instance');
    assert.match(webviewSource, /type: 'renameInstance'/, 'tabs can rename an individual instance');
    assert.match(source, /data-action="startNew"/, '+ menu launches a new instance instead of hiding running CLIs');

    sessionListOutput = null;
    warningAnswer = undefined;
    quickPickItems = null;
    multi.closeIpcServer();
  }

  // ---- image paste & drag-and-drop ------------------------------------------------
  {
    assert.strictEqual(formatTerminalPath('/tmp/shot.png'), '/tmp/shot.png');
    assert.strictEqual(formatTerminalPath('/tmp/my shot.png'), "'/tmp/my shot.png'", 'paths with spaces are shell-quoted');
    assert.strictEqual(uriToHostPath('file:///tmp/my%20shot.png'), '/tmp/my shot.png');
    assert.strictEqual(uriToHostPath('https://example.com/a.png'), '', 'remote HTTP URLs are ignored');

    const imgWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmux-img-'));
    vscode.workspace.workspaceFolders[0].uri.fsPath = imgWorkspace;
    const imgProvider = makeProvider();
    imgProvider.ensureInstance('claude-2', 'claude', 2, 'tmux_claude_2');
    imgProvider.agentState['claude-2'].present = true;
    imgProvider.rememberSession('claude-2', fs.realpathSync.native(imgWorkspace), 'tmux_claude_2', true);
    imgProvider.activeAgent = 'claude-2';

    try {
      // Valid PNG data URL -> saved inside gitignored .claude/agentmux/ and bracketed-pasted.
      calls.length = 0;
      messages.length = 0;
      const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
      const res = await imgProvider.handlePasteImage({
        agent: 'claude-2',
        mime: 'image/png',
        data: `data:image/png;base64,${pngBytes.toString('base64')}`,
      });
      assert.strictEqual(res.ok, true);
      assert.ok(res.path.startsWith(path.join(imgWorkspace, '.claude', 'agentmux', 'paste-')) && res.path.endsWith('.png'));
      assert.deepStrictEqual(fs.readFileSync(res.path), pngBytes, 'written image bytes match clipboard payload');
      assert.strictEqual(fs.readFileSync(path.join(imgWorkspace, '.claude', 'agentmux', '.gitignore'), 'utf8'), '*\n');
      assert.strictEqual(calls.filter((c) => c.args[0] === 'paste-buffer').length, 1, 'image path is delivered via bracketed paste');
      assert.strictEqual(deliveredInput(), `${res.path} `, 'pasted path ends with a trailing space');
      assert.strictEqual(lastOfType('imagePasted').agent, 'claude-2');

      // Old paste-* files (>24h) are swept by sweepChannel(); fresh ones survive.
      const staleImg = path.join(imgWorkspace, '.claude', 'agentmux', 'paste-1000-old.png');
      fs.writeFileSync(staleImg, pngBytes);
      const oldTime = new Date(Date.now() - 48 * 3600 * 1000);
      fs.utimesSync(staleImg, oldTime, oldTime);
      imgProvider.sweepChannel();
      assert.strictEqual(fs.existsSync(staleImg), false, 'stale pasted images older than 24h are swept');
      assert.strictEqual(fs.existsSync(res.path), true, 'fresh pasted images are preserved');

      // Unsupported MIME and oversized images are refused cleanly.
      const badMime = await imgProvider.handlePasteImage({ agent: 'claude-2', mime: 'application/octet-stream', data: 'AA==' });
      assert.strictEqual(badMime.ok, false);
      assert.strictEqual(badMime.reason, 'unsupported-image');

      const huge = await imgProvider.handlePasteImage({ agent: 'claude-2', mime: 'image/png', data: 'A'.repeat(15 * 1024 * 1024) });
      assert.strictEqual(huge.ok, false);
      assert.strictEqual(huge.reason, 'image-too-large');

      // Pair Mode lock prevents saving/attaching images to a locked agent.
      imgProvider.writerAgent = 'claude';
      const lockedImg = await imgProvider.handlePasteImage({ agent: 'claude-2', mime: 'image/png', data: pngBytes.toString('base64') });
      assert.strictEqual(lockedImg.ok, false);
      assert.strictEqual(lockedImg.reason, 'pair-locked');
      imgProvider.writerAgent = null;

      // Drag-and-drop file URIs (from File Explorer) bracketed-paste cleanly.
      calls.length = 0;
      const dropped = await imgProvider.handleDropUris({
        agent: 'claude-2',
        uris: ['file:///tmp/my%20capture.png', 'file:///tmp/plain.jpg', 'https://ignored.example/x.png'],
      });
      assert.strictEqual(dropped.ok, true);
      assert.strictEqual(deliveredInput(), "'/tmp/my capture.png' /tmp/plain.jpg ");
      assert.strictEqual(calls.filter((c) => c.args[0] === 'paste-buffer').length, 1);

      // Webview image paste and drag-and-drop wiring checks.
      assert.match(webviewSource, /type: 'pasteImage'/);
      assert.match(webviewSource, /type: 'dropUris'/);
      assert.match(webviewSource, /addEventListener\('drop'/);
      assert.match(webviewSource, /extractClipboardImages/);
    } finally {
      imgProvider.closeIpcServer();
      vscode.workspace.workspaceFolders[0].uri.fsPath = workspace;
      fs.rmSync(imgWorkspace, { recursive: true, force: true });
    }
  }

  // ---- IDE connection ------------------------------------------------------------
  {
    const RULE = '\x1b[2m' + '─'.repeat(40) + '\x1b[0m';
    const box = (inner) => ['some output', RULE, inner, RULE, '  ⏵⏵ auto mode on'].join('\n');
    assert.strictEqual(claudePromptHasDraft(box('\x1b[39m❯\u00a0\x1b[2mTry "how do I log an error?"')), false,
      'the dim example suggestion is not a draft');
    assert.strictEqual(claudePromptHasDraft(box('\x1b[39m❯\u00a0')), false, 'an empty prompt is not a draft');
    assert.strictEqual(claudePromptHasDraft(box('\x1b[39m❯\u00a0hola draft')), true, 'typed text is a draft');
    assert.strictEqual(claudePromptHasDraft(box('\x1b[39m❯\u00a0\n  second line')), true, 'a multi-line draft counts');
    assert.strictEqual(claudePromptHasDraft('no prompt box here'), true, 'an unknown layout is never typed over');

    const lockDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmux-ide-'));
    try {
      fs.writeFileSync(path.join(lockDir, '111.lock'), JSON.stringify({ pid: 1, workspaceFolders: ['/w/a'], ideName: 'VSCodium' }));
      fs.writeFileSync(path.join(lockDir, '222.lock'), JSON.stringify({ pid: 1, workspaceFolders: ['/w/b/', '/w/c'], ideName: 'VSCodium' }));
      fs.writeFileSync(path.join(lockDir, 'junk.lock'), 'not json');
      fs.writeFileSync(path.join(lockDir, '333.lock'), '{half');
      const locks = await readIdeLocks(lockDir);
      assert.deepStrictEqual([...locks.map((l) => l.port)].sort(), [111, 222], 'unreadable locks are skipped');
      const b = locks.find((l) => l.port === 222);
      assert.ok(lockCoversPath(b, '/w/b'), 'a workspace folder itself is covered');
      assert.ok(lockCoversPath(b, '/w/b/.agentmux/worktrees/claude'), 'so is anything inside it');
      assert.ok(!lockCoversPath(b, '/w/bb'), 'a sibling with a shared prefix is not');
      assert.ok(lockMatchesFolders(b, ['/w/c', '/w/b']), 'the window lock matches by folder set, in any order');
      assert.ok(!lockMatchesFolders(b, ['/w/b']), 'a subset is another window');
    } finally {
      fs.rmSync(lockDir, { recursive: true, force: true });
    }

    const ideProvider = makeProvider();
    try {
      assert.strictEqual(ideProvider.ideAutoConnectEnabled(), false, 'without the Claude Code extension there is nothing to connect to');
      vscode.extensions = { getExtension: (id) => (id === 'anthropic.claude-code' ? {} : undefined) };
      assert.strictEqual(ideProvider.ideAutoConnectEnabled(), true);
      settings.set('ideAutoConnect', false);
      assert.strictEqual(ideProvider.ideAutoConnectEnabled(), false, 'the setting turns it off');
      settings.delete('ideAutoConnect');

      const lock = { port: 4242, ideName: 'VSCodium' };
      const prompt = box('\x1b[39m❯\u00a0\x1b[2mTry "fix lint errors"');
      // Layout captured from Claude Code 2.1: ❯ = highlighted, ✔ = current choice.
      const pickerFrame = (rows) => ['', '  Connect to an IDE', '', ...rows, '',
        '  To connect automatically, use /config or the --ide flag', '',
        '  ↑/↓ to navigate · Enter to select · Esc to cancel'].join('\n');
      const keys = () => calls.filter((c) => c.args[0] === 'send-keys').map((c) => c.args.slice(c.args.indexOf('-t') + 2).join(' '));
      const sent = (k) => calls.some((c) => c.args[0] === 'send-keys' && c.args.at(-1) === k);
      // The picker stays on screen until Escape closes it.
      const showPicker = (rows) => (args) => (args.includes('-e') || sent('Escape') ? prompt : pickerFrame(typeof rows === 'function' ? rows() : rows));

      assert.deepStrictEqual(JSON.parse(JSON.stringify(idePickerOptions(pickerFrame(['      VSCodium', '  ❯ ✔ None'])))), [
        { label: 'VSCodium', selected: false, current: false },
        { label: 'None', selected: true, current: true },
      ]);
      assert.strictEqual(idePickerOptions(prompt), null, 'no picker on a plain prompt');
      ideProvider.agentState.claude.status = 'idle';

      calls.length = 0;
      // A disconnected session: the highlight starts on the current choice, None.
      captureResponder = showPicker(() => (sent('Up') ? ['  ❯ VSCodium', '      ✔ None'] : ['      VSCodium', '  ❯ ✔ None']));
      assert.strictEqual(await ideProvider.reconnectIde('claude', 'tmux_claude', lock), 'sent');
      assert.deepStrictEqual(keys(), ['-l /ide', 'Enter', 'Up', 'Enter'], 'types /ide, moves onto this IDE, confirms it');

      calls.length = 0;
      captureResponder = showPicker(['  ❯ ✔ VSCodium', '      None']);
      assert.strictEqual(await ideProvider.reconnectIde('claude', 'tmux_claude', lock), 'already');
      assert.deepStrictEqual(keys(), ['-l /ide', 'Enter', 'Escape'], 'an already-connected session is left as it was');

      calls.length = 0;
      captureResponder = showPicker(['  ❯ Cursor', '      None']);
      assert.strictEqual(await ideProvider.reconnectIde('claude', 'tmux_claude', lock), 'unexpected-picker');
      assert.deepStrictEqual(keys(), ['-l /ide', 'Enter', 'Escape'], 'a picker without this IDE is cancelled');

      calls.length = 0;
      captureResponder = showPicker(['  ❯ VSCodium', '      VSCodium', '      None']);
      assert.strictEqual(await ideProvider.reconnectIde('claude', 'tmux_claude', lock), 'unexpected-picker');
      assert.deepStrictEqual(keys(), ['-l /ide', 'Enter', 'Escape'], 'two windows with the same name: never guess');

      calls.length = 0;
      captureResponder = (args) => (args.includes('-e') ? prompt : pickerFrame(['  ❯ ✔ VSCodium']));
      assert.strictEqual(await ideProvider.reconnectIde('claude', 'tmux_claude', lock), 'already');
      assert.deepStrictEqual(keys(), ['-l /ide', 'Enter', 'Escape', 'Escape'], 'an Escape that did not close the picker is repeated once');

      calls.length = 0;
      captureResponder = () => box('\x1b[39m❯\u00a0half-typed prompt');
      assert.strictEqual(await ideProvider.reconnectIde('claude', 'tmux_claude', lock), 'draft');
      assert.deepStrictEqual(keys(), [], 'a draft in the prompt is never typed over');

      ideProvider.agentState.claude.status = 'working';
      captureResponder = () => prompt;
      assert.strictEqual(await ideProvider.reconnectIde('claude', 'tmux_claude', lock), 'busy');
      assert.deepStrictEqual(keys(), [], 'a working session is never interrupted');
      assert.strictEqual(ideProvider.ideReconnectBlocker('claude', {}), 'busy');
      ideProvider.agentState.claude.status = 'idle';
      ideProvider._lastInputAt = Date.now();
      assert.strictEqual(ideProvider.ideReconnectBlocker('claude', {}), 'typing', 'not while the user is typing');
    } finally {
      captureResponder = null;
      delete vscode.extensions;
      ideProvider.stopIdeLoop();
      ideProvider.closeIpcServer();
    }
  }

  // ---- agents in other workspaces -------------------------------------------
  {
    // name, path, command, type, state, tool, label — then the (empty) workspace
    // stamp, then the pane title.
    const row = (...cols) => [...cols.slice(0, 7), '', ...cols.slice(7)].join('\t');
    const listing = [
      row('_agentmux_ctl_1', '/elsewhere', 'tmux', '', '', '', '', ''),
      row('tmux_claude_here', workspace, 'claude', 'claude', 'working', 'Bash', '', 'mine'),
      row('prueba', '/home/u/Downloads', 'bash', '', '', '', '', 'host'),
      row('tmux_codex_trading', '/home/u/trading', 'codex', 'codex', 'working', 'Bash', '', 'Improve strategies'),
      row('tmux_claude_notes', '/home/u/notes', 'bash', 'claude', 'needs-input', 'Edit', '', 'Claude Code'),
      row('tmux_claude_crs', '/home/u/crs', 'claude', '', 'needs-input', '', 'CRS', 'Report\twith tab'),
      row('tmux_agy_trading', '/home/u/trading', 'agy', '', '', '', '', 'host'),
      row('mirrored', '/home/u/other', 'claude', 'claude', 'done', '', '', ''),
    ].join('\n') + '\n';
    const rows = parseOtherAgents(listing, workspace, new Set(['mirrored']));
    assert.deepStrictEqual([...rows].map((r) => r.session),
      ['tmux_claude_crs', 'tmux_claude_notes', 'tmux_agy_trading', 'tmux_codex_trading'],
      'only agent sessions of other workspaces, grouped by project; control client, own workspace, plain shells and mirrors are left out');
    const by = Object.fromEntries(rows.map((r) => [r.session, r]));
    assert.strictEqual(by.tmux_claude_notes.status, 'exited', 'a stamp left on a pane that is back at a shell is not a live state');
    assert.strictEqual(by.tmux_claude_notes.lastTool, '', 'nor is its tool');
    assert.strictEqual(by.tmux_agy_trading.status, 'unknown', 'an agent without hooks is listed with an unknown state');
    assert.strictEqual(by.tmux_agy_trading.agentType, 'antigravity', 'recognised by its foreground command');
    assert.strictEqual(by.tmux_claude_crs.agentType, 'claude', 'an unstamped session is recognised by command');
    assert.strictEqual(by.tmux_claude_crs.title, 'Report\twith tab', 'a tab inside the pane title does not shift columns');
    assert.strictEqual(by.tmux_codex_trading.project, 'trading');
    const summary = summarizeOtherAgents(rows);
    assert.deepStrictEqual([summary.total, summary.working, summary.needsInput], [3, 1, 1], 'exited sessions are not counted');
    assert.ok(summary.title.includes('trading · codex: working (Bash)') && !summary.title.includes('notes'));
    assert.strictEqual(summarizeOtherAgents([]).title, '');

    const othersProvider = makeProvider();
    try {
      othersListOutput = listing;
      messages.length = 0;
      await othersProvider.pollOtherAgents();
      await othersProvider.pollOtherAgents();
      const posted = messages.filter((m) => m.type === 'others');
      assert.strictEqual(posted.length, 1, 'an unchanged roster is not re-posted');
      // `mirrored` is not a mirror of this provider, so here it counts too.
      assert.deepStrictEqual([posted[0].total, posted[0].working, posted[0].needsInput], [4, 1, 1]);

      let reply = '';
      await othersProvider.handleIpcRequest({ action: 'list', all: true }, { write: (text) => { reply += text; } });
      assert.strictEqual(JSON.parse(reply).others.length, 5, '`list --all` carries the other workspaces, exited included');
      reply = '';
      await othersProvider.handleIpcRequest({ action: 'list' }, { write: (text) => { reply += text; } });
      assert.strictEqual(JSON.parse(reply).others, undefined, 'a plain list stays workspace-scoped');

      quickPickAnswer = undefined; quickPickItems = null; calls.length = 0;
      await othersProvider.showOtherAgents();
      const offered = (quickPickItems || []).filter((item) => item.row);
      assert.strictEqual(offered.length, 5, 'the picker offers every foreign agent session');
      assert.ok(!calls.some((c) => ['capture-pane', 'send-keys', 'paste-buffer', 'kill-session'].includes(c.args[0])),
        'listing other workspaces never captures, types into or kills a foreign session');

      // ---- reading and messaging across workspaces --------------------------
      const ask = async (req) => {
        let out = '';
        await othersProvider.handleIpcRequest(req, { write: (text) => { out += text; } });
        return JSON.parse(out);
      };
      const typed = () => calls.filter((c) => ['set-buffer', 'paste-buffer', 'send-keys'].includes(c.args[0]));
      foreignStates = ['codex\tdone'];
      captureOutput = 'their screen\n';

      assert.strictEqual((await ask({ action: 'status', agent: 'tmux_codex_trading' })).status, 'working', 'status of a foreign agent needs no consent');
      assert.strictEqual((await ask({ action: 'status', agent: 'trading/codex' })).session, 'tmux_codex_trading', 'project/agent is an alias for the session');
      assert.strictEqual((await ask({ action: 'read', agent: 'nope/claude' })).error, 'agent_not_found');

      warningCalls = []; warningAnswer = undefined; calls.length = 0;
      assert.strictEqual((await ask({ action: 'read', agent: 'tmux_codex_trading' })).error, 'denied', 'dismissing the consent modal denies the read');
      assert.ok(!calls.some((c) => c.args[0] === 'capture-pane'), 'a denied read captures nothing');
      assert.strictEqual((await ask({ action: 'prompt', agent: 'tmux_codex_trading', text: 'run the tests' })).error, 'denied');
      assert.strictEqual(typed().length, 0, 'a denied message types nothing');
      assert.ok(warningCalls[1][1].detail.includes('run the tests'), 'the consent modal shows the message itself');

      warningAnswer = 'Allow once'; calls.length = 0;
      const read = await ask({ action: 'read', agent: 'tmux_codex_trading', lines: 5 });
      assert.deepStrictEqual([read.ok, [...read.lines].join('|')], [true, 'their screen']);

      const sent = await ask({ action: 'prompt', agent: 'tmux_codex_trading', text: 'run the tests' });
      assert.deepStrictEqual([sent.ok, sent.sent, sent.foreign], [true, true, true]);
      const buffer = calls.find((c) => c.args[0] === 'set-buffer').args.pop();
      assert.ok(buffer.startsWith('[AgentMux message from ') && buffer.endsWith('\nrun the tests'), 'the message carries a header saying who is talking');
      assert.ok(buffer.includes('not your user'), 'and that it is not the user');
      assert.deepStrictEqual(typed().map((c) => c.args[0]), ['set-buffer', 'paste-buffer', 'send-keys'], 'pasted, then submitted');

      calls.length = 0;
      assert.strictEqual((await ask({ action: 'prompt', agent: 'tmux_claude_notes', text: 'ls' })).error, 'agent_exited', 'never typed into a pane that is back at a shell');
      assert.strictEqual((await ask({ action: 'prompt', agent: 'tmux_claude_crs', text: 'hi' })).error, 'agent_blocked', 'never typed into a foreign dialog');
      foreignStates = ['bash\tdone'];
      assert.strictEqual((await ask({ action: 'prompt', agent: 'tmux_codex_trading', text: 'hi' })).error, 'agent_exited', 'the pane is re-checked after consent, right before typing');
      assert.strictEqual(typed().length, 0);

      // --wait: the leftover `done` stamp does not count until the turn starts.
      foreignStates = ['codex\tdone', 'codex\tdone', 'codex\tworking', 'codex\tdone'];
      const waited = await ask({ action: 'prompt', agent: 'tmux_codex_trading', text: 'again', wait: true });
      assert.deepStrictEqual([waited.ok, waited.status, waited.waited, waited.output], [true, 'done', true, 'their screen']);
      foreignStates = ['agy\t'];
      const blind = await ask({ action: 'prompt', agent: 'tmux_agy_trading', text: 'hello', wait: true });
      assert.deepStrictEqual([blind.ok, blind.sent, blind.waited], [true, true, false], 'an agent without state is sent to, not waited on');

      settings.set('crossWorkspace', 'allow'); warningCalls = [];
      foreignStates = ['codex\tdone'];
      let last;
      for (let i = 0; i < 6; i++) last = await ask({ action: 'prompt', agent: 'tmux_codex_trading', text: `ping ${i}` });
      assert.strictEqual(warningCalls.length, 0, '`allow` never asks');
      assert.strictEqual(last.error, 'rate_limited', 'a pair is capped at 6 messages per 10 minutes, whatever the mode');
      settings.set('crossWorkspace', 'off');
      assert.strictEqual((await ask({ action: 'read', agent: 'tmux_codex_trading' })).error, 'cross_workspace_off');
      assert.ok((await ask({ action: 'list', all: true })).others.length, '`off` still lists');
      settings.delete('crossWorkspace');

      // ---- the other direction: a foreign agent addressing one of ours --------
      othersProvider.agentState.claude.present = true;
      othersProvider.agentState.claude.status = 'idle';
      othersProvider.agentState.claude.lastFrame = 'our screen\n$ ';
      othersProvider.sessionCache.claude = { name: 'tmux_claude_here', ts: Date.now() };
      let delivered = null;
      othersProvider.queueInput = async (agent, data) => { delivered = { agent, data }; };
      assert.strictEqual((await ask({ action: 'status', agent: 'tmux_claude_here' })).agent, 'claude', 'a local agent answers to its tmux session name, which is what a reply addresses');

      callerSession = 'tmux_codex_trading'; warningCalls = []; warningAnswer = undefined;
      assert.strictEqual((await ask({ action: 'read', agent: 'tmux_claude_here', fromPane: '%7' })).error, 'denied', 'a foreign agent reading ours needs consent too');
      assert.strictEqual((await ask({ action: 'prompt', agent: 'claude', text: 'the answer is 8080', fromPane: '%7' })).error, 'denied');
      assert.strictEqual(delivered, null, 'a declined reply is not typed');
      assert.ok(warningCalls[1][0].includes('codex@trading'), 'the modal names the foreign caller by project');
      warningAnswer = 'Allow once';
      assert.strictEqual((await ask({ action: 'prompt', agent: 'tmux_claude_here', text: 'the answer is 8080', fromPane: '%7' })).ok, true);
      assert.ok(delivered.agent === 'claude' && delivered.data.startsWith('[AgentMux message from codex@trading')
        && delivered.data.endsWith('\nthe answer is 8080\r'), 'the reply arrives with the same header');
      assert.ok(/To reply, run: .*agentmux'? prompt '?tmux_codex_trading'? /.test(delivered.data), 'and a runnable way back');
      othersProvider.agentState.claude.status = 'needs-input';
      assert.strictEqual((await ask({ action: 'prompt', agent: 'claude', text: 'x', fromPane: '%7' })).error, 'agent_blocked');
      othersProvider.agentState.claude.status = 'idle';

      // Callers that are not another workspace's agent are untouched.
      warningCalls = []; delivered = null;
      for (const who of ['tmux_claude_here', 'prueba']) {
        callerSession = who;
        assert.strictEqual((await ask({ action: 'prompt', agent: 'claude', text: 'plain', fromPane: '%7' })).ok, true);
        assert.strictEqual(delivered.data, 'plain\r', 'same-workspace agents and plain shells prompt as before: no header');
      }
      assert.strictEqual(warningCalls.length, 0, 'and no consent modal');
      callerSession = null;

      settings.set('otherWorkspaces', false);
      await othersProvider.pollOtherAgents();
      assert.strictEqual(messages.filter((m) => m.type === 'others').pop().total, 0, 'turning the setting off clears the counter');
    } finally {
      settings.delete('otherWorkspaces');
      othersListOutput = null;
      settings.delete('crossWorkspace');
      callerSession = null;
      foreignStates = null;
      warningAnswer = undefined;
      captureOutput = 'terminal frame\n';
      quickPickItems = null;
      othersProvider.closeIpcServer();
    }
  }

  // ---- the installable agentmux skill -----------------------------------------
  {
    const skillHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmux-skill-'));
    const prior = { claude: process.env.CLAUDE_CONFIG_DIR, codex: process.env.CODEX_HOME };
    process.env.CLAUDE_CONFIG_DIR = path.join(skillHome, 'claude');
    process.env.CODEX_HOME = path.join(skillHome, 'codex');
    const skillProvider = makeProvider();
    try {
      const text = agentmuxSkillText();
      assert.ok(text.startsWith('---\nname: agentmux\n'), 'the front matter stays first');
      assert.ok(text.includes(SKILL_MARKER) && text.includes(path.join(root, 'bin', 'agentmux')), 'the copy names this install\'s CLI');
      assert.ok(!text.includes('<path-to-agentmux>'), 'and its MCP server path');

      fs.mkdirSync(process.env.CLAUDE_CONFIG_DIR, { recursive: true });
      await skillProvider.installSkill();
      assert.strictEqual(fs.readFileSync(skillPath('claude'), 'utf8'), text);
      assert.ok(!fs.existsSync(skillPath('codex')), 'an agent with no config directory gets nothing created for it');
      const entry = () => skillProvider.integrationCatalog().find((e) => e.id === 'skill-claude');
      assert.strictEqual(entry().state, 'installed');

      // A moved install (extension update) is refreshed; a user's own skill is not.
      fs.writeFileSync(skillPath('claude'), text.replace(root, '/old/install'));
      assert.strictEqual(entry().state, 'out of date');
      refreshInstalledSkills();
      assert.strictEqual(fs.readFileSync(skillPath('claude'), 'utf8'), text);
      fs.mkdirSync(path.dirname(skillPath('codex')), { recursive: true });
      fs.writeFileSync(skillPath('codex'), '# my own agentmux notes\n');
      refreshInstalledSkills();
      assert.strictEqual(ensureSkill('codex'), 'foreign');
      assert.strictEqual(removeSkill('codex'), false);
      assert.strictEqual(fs.readFileSync(skillPath('codex'), 'utf8'), '# my own agentmux notes\n', 'a skill AgentMux did not write is never overwritten or removed');

      assert.strictEqual(removeSkill('claude'), true);
      assert.ok(!fs.existsSync(path.dirname(skillPath('claude'))), 'removal takes the now-empty skill folder with it');
    } finally {
      for (const [key, name] of [['claude', 'CLAUDE_CONFIG_DIR'], ['codex', 'CODEX_HOME']]) {
        if (prior[key] == null) delete process.env[name]; else process.env[name] = prior[key];
      }
      fs.rmSync(skillHome, { recursive: true, force: true });
      skillProvider.closeIpcServer();
    }
  }

  // ---- Antigravity pane-title fallback --------------------------------------
  {
    const longTitle = 'A'.repeat(150);
    const sampleTable = [
      'Saved conversations: 4 (total 33.7 MB)',
      '',
      'ID                                    SIZE      MODIFIED          STATUS  TITLE',
      'bd4f7612-b4f8-450e-a188-ce52a1d86a1b  32.5 MB   2026-12-14 15:48  active  AntiGravity Tab Subtitle Issue',
      '4fb33716-b99e-417d-bc45-e3041dbc3f23  928.0 KB  2026-12-13 22:33  active  Generar ElvsiX Más Reciente',
      '6fe2a6a5-c204-4ab5-83f6-eb7901b13d9c  416.0 KB  2026-12-08 22:23  idle    (untitled)',
      `11111111-2222-3333-4444-555555555555  48.0 KB   2026-12-08 22:23  idle    ${longTitle}`,
    ].join('\n');
    const parsed = parseAgyConversationsList(sampleTable);
    assert.strictEqual(parsed.get('bd4f7612-b4f8-450e-a188-ce52a1d86a1b'), 'AntiGravity Tab Subtitle Issue');
    assert.strictEqual(parsed.get('4fb33716-b99e-417d-bc45-e3041dbc3f23'), 'Generar ElvsiX Más Reciente');
    assert.strictEqual(parsed.has('6fe2a6a5-c204-4ab5-83f6-eb7901b13d9c'), false, '(untitled) is ignored');
    assert.strictEqual(parsed.get('11111111-2222-3333-4444-555555555555').length, 120, 'long titles are capped at 120 chars');

    const fakeProc = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmux-agy-proc-'));
    try {
      // Pane shell (1001) -> child agy process (1002) holding presence lock.
      fs.mkdirSync(path.join(fakeProc, '1001', 'task', '1001'), { recursive: true });
      fs.mkdirSync(path.join(fakeProc, '1001', 'fd'), { recursive: true });
      fs.writeFileSync(path.join(fakeProc, '1001', 'task', '1001', 'children'), '1002\n');
      fs.mkdirSync(path.join(fakeProc, '1002', 'fd'), { recursive: true });
      fs.symlinkSync('/home/u/.gemini/antigravity-cli/presence/bd4f7612-b4f8-450e-a188-ce52a1d86a1b.lock',
        path.join(fakeProc, '1002', 'fd', '48'));
      // Direct agy process (2001) without a wrapper shell.
      fs.mkdirSync(path.join(fakeProc, '2001', 'fd'), { recursive: true });
      fs.symlinkSync('/home/u/.gemini/antigravity-cli/presence/4fb33716-b99e-417d-bc45-e3041dbc3f23.lock',
        path.join(fakeProc, '2001', 'fd', '18'));

      assert.strictEqual(agyConversationIdForPanePid('1001', fakeProc), 'bd4f7612-b4f8-450e-a188-ce52a1d86a1b');
      assert.strictEqual(agyConversationIdForPanePid('2001', fakeProc), '4fb33716-b99e-417d-bc45-e3041dbc3f23');
      assert.strictEqual(agyConversationIdForPanePid('not-a-pid', fakeProc), '');
      assert.strictEqual(agyConversationIdForPanePid('9999', fakeProc), '');

      setAgyProcRoot(fakeProc);
      agyConversationsTable = sampleTable;
      const beforeCalls = calls.filter((c) => c.command === 'agy').length;
      assert.strictEqual(await resolveAgyPaneTitle('1001'), 'AntiGravity Tab Subtitle Issue');
      assert.strictEqual(await resolveAgyPaneTitle('2001'), 'Generar ElvsiX Más Reciente',
        'second tab reads from the shared cache without re-running agy');
      assert.strictEqual(calls.filter((c) => c.command === 'agy').length, beforeCalls + 1);

      // End-to-end pollPresence: when tmux pane_title is the hostname, Antigravity
      // picks up its conversation title; when tmux already has a real title, it wins.
      const agyProvider = makeProvider();
      const prevInfo = agentInfoOutput;
      try {
        agentInfoOutput = `antigravity\t1\tagy\t1700000000\tgen-a\t\t\t\t1001\t99\t0\t\t\t${os.hostname()}\n`;
        await agyProvider.pollPresence(true);
        assert.strictEqual(agyProvider.agentState.antigravity.paneTitle, 'AntiGravity Tab Subtitle Issue');

        agentInfoOutput = 'antigravity\t1\tagy\t1700000000\tgen-a\t\t\t\t1001\t99\t0\t\t\tNative OSC Title\n';
        await agyProvider.pollPresence(true);
        assert.strictEqual(agyProvider.agentState.antigravity.paneTitle, 'Native OSC Title');
      } finally {
        agentInfoOutput = prevInfo;
        agyProvider.closeIpcServer();
      }
    } finally {
      agyConversationsTable = null;
      setAgyProcRoot('/proc');
      fs.rmSync(fakeProc, { recursive: true, force: true });
    }
  }

  // ---- alt-screen SGR mouse wheel, live scrollbar spacer & overlay scroll ---
  {
    const extSplit = splitFusedCapture('row1\nrow2\n\x1f4,9,138,45,1700000000,0,0,1,1,1\n');
    assert.strictEqual(extSplit.frame, 'row1\nrow2\n');
    assert.strictEqual(extSplit.meta, '4,9,138,45,1700000000,0,0,1,1,1',
      '10-field meta with alternate_on and mouse flags must parse cleanly');
    const extEscaped = splitFusedCapture('row1\nstale\\0371,1,80,24,1700000000,0,0,1,1,1\nrow2\n\\0374,9,138,45,1700000000,0,0,1,1,1\n');
    assert.strictEqual(extEscaped.frame, 'row1\nrow2\n', 'leaked 10-field escaped meta lines must be stripped');
    assert.strictEqual(extEscaped.meta, '4,9,138,45,1700000000,0,0,1,1,1');

    const altProvider = makeProvider();
    altProvider.activeAgent = 'claude';
    const prevResponder = captureResponder;
    try {
      captureResponder = (args) => 'claude fullscreen\n'
        + (args.includes(';') ? '\x1f4,9,138,45,1700000000,120,0,1,1,1\n' : '');
      messages.length = 0;
      await altProvider.tickOnce(true);
      const altFrame = messages.filter((m) => m.type === 'frame').at(-1);
      assert.strictEqual(altFrame.alternateOn, true, 'frame must report alternate_on');
      assert.strictEqual(altFrame.mouseAny, true, 'frame must report mouse_any_flag');
      assert.strictEqual(altFrame.mouseSgr, true, 'frame must report mouse_sgr_flag');
      assert.strictEqual(altFrame.historyAvailable, 0,
        'alternate-screen panes must not advertise normal-screen shell history as TUI scrollback');
      altProvider.setHistoryMode('claude', true);
      assert.strictEqual(altProvider.agentState.claude.historyMode, false,
        'setHistoryMode must refuse entering tmux scrollback while alternate_on is active');
    } finally {
      captureResponder = prevResponder;
      altProvider.closeIpcServer();
    }

    const markup = provider.html({ asWebviewUri: (u) => u, cspSource: 'x:' });
    const css = fs.readFileSync(path.join(root, 'media/main.css'), 'utf8');
    assert.match(markup, /id="history-spacer"/, 'live mirror markup includes the scrollback spacer');
    assert.match(webviewSource, /function syncHistorySpacer\(/, 'live mode reserves scrollbar height for tmux history');
    assert.match(webviewSource, /function mouseWheelBytes\(/, 'wheel events encode SGR/X10 mouse wheel sequences');
    assert.match(webviewSource, /\\x1b\[<\$\{btn\};\$\{col\};\$\{row\}M/, 'SGR mouse wheel escape sequence is emitted');
    assert.match(webviewSource, /if \(state\.pendingHistory && !m\.historyMode\)/,
      'in-flight live frames must not clobber a pending history capture');
    assert.doesNotMatch(css, /#screen-wrap:not\(:hover\):not\(\.scrolling\)\s*\{\s*scrollbar-color:\s*transparent/,
      'mirror scrollbar must remain visible at rest whenever scrollback exists');
    assert.match(css, /\.launch-menu\s*\{[^}]*overflow-y:\s*auto/, 'launch menu scrolls in short bottom panels');
    assert.match(css, /\.card\s*\{[^}]*overflow-y:\s*auto/, 'overlay card scrolls in short bottom panels');
    assert.match(css, /#overlay\s*\{[^}]*overflow-y:\s*auto/, 'overlay container scrolls in short bottom panels');
  }

  // ---- agent-bus: optional cloud message bus -------------------------------------
  // Self-contained by design: with no config it must stay silent, and the only
  // way it reaches an agent is the same guarded send the side bar uses.
  {
    const {
      readBusConfig, busInbox, busOutbox, busInjectionText, busSendCommand, busCheckInboxCommand, setBusFetch,
      busProcessReplies, busCheckSent, busSentList,
    } = internals;
    // Values come from the extension's vm context, so compare by shape, not prototype.
    const busSame = (actual, expected, message) => assert.strictEqual(JSON.stringify(actual), JSON.stringify(expected), message);
    const busDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmux-bus-'));
    const busFile = path.join(busDir, 'config.json');
    const savedEnv = { url: process.env.AGENT_BUS_URL, token: process.env.AGENT_BUS_TOKEN, xdg: process.env.XDG_CONFIG_HOME };
    delete process.env.AGENT_BUS_URL;
    delete process.env.AGENT_BUS_TOKEN;
    process.env.XDG_CONFIG_HOME = path.join(busDir, 'xdg');
    const savedPick = vscode.window.showQuickPick;
    const savedInput = vscode.window.showInputBox;
    try {
      assert.strictEqual(readBusConfig(busFile), null, 'no config file means the bus is off, not an error');
      busSame(await busSendCommand(), { ok: false, reason: 'not-configured' });
      busSame(await busCheckInboxCommand(makeProvider()), { ok: false, reason: 'not-configured' });
      fs.writeFileSync(busFile, '{not json');
      assert.strictEqual(readBusConfig(busFile), null, 'a broken config file is also just "off"');
      fs.writeFileSync(busFile, JSON.stringify({ url: 'http://bus.example.com', token: 't' }));
      assert.strictEqual(readBusConfig(busFile), null, 'the token is never sent over plain http');
      fs.writeFileSync(busFile, JSON.stringify({ url: 'https://bus.example.com/', token: 't' }));
      busSame(readBusConfig(busFile), { url: 'https://bus.example.com', token: 't', sender: 'human' });

      const calls = [];
      const inbox = {
        claude: [{ id: 'b', summary: 'second', sender: 'duet', target: 'claude', created_at: '2026-01-02' },
          { id: 'any1', summary: 'for anyone', sender: 'dots', target: 'any', created_at: '2026-01-03' }],
        codex: [{ id: 'any1', summary: 'for anyone', sender: 'dots', target: 'any', created_at: '2026-01-03' }],
        agy: [{ id: 'a', summary: 'first\nwith "quotes"', sender: 'duet', target: 'agy', created_at: '2026-01-01' },
          { id: 'any1', summary: 'for anyone', sender: 'dots', target: 'any', created_at: '2026-01-03' }],
      };
      setBusFetch(async (url, init) => {
        calls.push({ url, init });
        const target = /target=(\w+)/.exec(url)?.[1];
        const body = init.method === 'POST' ? { id: 'new1' } : { messages: inbox[target] || [] };
        return { ok: true, status: 200, json: async () => body };
      });
      const config = readBusConfig(busFile);
      const merged = await busInbox(config);
      busSame(merged.map((m) => m.id), ['a', 'b', 'any1'], 'inboxes are merged, deduplicated and oldest first');
      assert.ok(calls.every((c) => c.url.includes('claim=false')), 'looking at the inbox never claims');
      assert.ok(calls.every((c) => c.init.headers.Authorization === 'Bearer t'), 'every request carries the bearer token');
      calls.length = 0;
      await busOutbox(config, { target: 'duet', summary: 'hi', payload: { body: 'x' } });
      assert.strictEqual(calls[0].url, 'https://bus.example.com/outbox');
      busSame(JSON.parse(calls[0].init.body), { sender: 'human', target: 'duet', summary: 'hi', payload: { body: 'x' } });

      assert.strictEqual(busInjectionText(inbox.agy[0]),
        'Usa el skill agent-bus para reclamar y procesar el mensaje a: "first with \'quotes\'"',
        'a summary is typed as ONE line: a newline would submit half a prompt');

      // The command hands the picked message to the picked running session
      // through sendToAgent, and to nothing that is not running.
      fs.mkdirSync(path.join(busDir, 'xdg', 'agent-bus'), { recursive: true });
      fs.copyFileSync(busFile, path.join(busDir, 'xdg', 'agent-bus', 'config.json'));
      const busProvider = makeProvider();
      const sent = [];
      busProvider.sendToAgent = async (args) => { sent.push(args); return { ok: true, agent: args.agent }; };
      const picks = [];
      vscode.window.showQuickPick = async (items) => { picks.push(items); return items[0]; };
      const none = await busCheckInboxCommand(busProvider);
      assert.strictEqual(none.reason, 'not-running', 'with no running agent the message stays in the inbox');
      assert.strictEqual(sent.length, 0);
      busProvider.agentState.claude.present = true;
      busProvider.agentState.antigravity.present = true;
      picks.length = 0;
      const handed = await busCheckInboxCommand(busProvider);
      assert.strictEqual(picks[1][0].id, 'antigravity', 'the agent the message is addressed to is offered first');
      busSame(picks[1].map((p) => p.id), ['antigravity', 'claude'], 'only running local agents are offered');
      assert.strictEqual(handed.ok, true);
      busSame(sent, [{ agent: 'antigravity', text: busInjectionText(inbox.agy[0]) }]);

      // Send to Cloud: destination picker, then the message.
      vscode.window.showQuickPick = async (items) => { picks.push(items); return 'dots'; };
      vscode.window.showInputBox = async () => 'please review';
      calls.length = 0;
      picks.length = 0;
      const out = await busSendCommand();
      busSame(picks[0], ['duet', 'dots', 'muse'], 'the cloud agents are the only destinations');
      busSame(out, { ok: true, id: 'new1', target: 'dots' });
      const posted = JSON.parse(calls[0].init.body);
      assert.strictEqual(posted.target, 'dots');
      assert.strictEqual(posted.summary, 'please review');

      // ---- the way back -----------------------------------------------------------
      // A request sent while an agent is in front of the user names that agent's
      // tmux session, and is remembered so its answer can be followed.
      const backProvider = makeProvider();
      const backSent = [];
      backProvider.sendToAgent = async (args) => { backSent.push(args); return { ok: true, agent: args.agent }; };
      backProvider.agentState.claude.present = true;
      backProvider.agentState.claude.status = 'idle';
      backProvider.activeAgent = 'claude';
      const claudeSession = await backProvider.sessionNameForInstance('claude');
      vscode.window.showQuickPick = async () => 'duet';
      calls.length = 0;
      const asked = await busSendCommand(backProvider);
      assert.strictEqual(asked.ok, true);
      busSame(JSON.parse(calls[0].init.body).payload.origin, { session: claudeSession },
        'the request carries the session its answer should come back to');
      busSame(busSentList(backProvider).map((e) => [e.id, e.target, e.agent]), [['new1', 'duet', 'claude']]);

      const reply = {
        id: 'r1', reply_to: 'new1', sender: 'duet', target: 'human', summary: 'done\nin PR 7',
        payload: { origin: { session: claudeSession } }, created_at: '2026-01-04',
      };
      assert.strictEqual(busInjectionText(reply),
        'Usa el skill agent-bus para reclamar y procesar la respuesta r1 de duet a la petición new1 '
        + '(dirigido a human: reclámalo con --target human): "done in PR 7"',
        'a reply addressed to the human tells the agent which inbox to claim it from');
      assert.ok(!busInjectionText({ ...reply, sender: 'x"; rm -rf', target: 'a b', reply_to: 'n$(1)' }).match(/rm -rf|\$\(|a b/),
        'names and ids from the bus are reduced to their alphabets before being typed');

      // manual: nothing happens. Not ours: nothing happens.
      const plain = { id: 'm1', sender: 'duet', target: 'claude', summary: 'unrelated', created_at: '2026-01-05' };
      const elsewhere = { ...reply, id: 'r2', payload: { origin: { session: 'some-other-window' } } };
      busSame(await busProcessReplies(backProvider, [reply], 'manual'), { delivered: [], offered: [], waiting: [] });
      busSame(await busProcessReplies(backProvider, [plain, elsewhere], 'auto'), { delivered: [], offered: [], waiting: [] },
        'a message that is not a reply, or a reply for another window\'s session, is left in the inbox');
      assert.strictEqual(backSent.length, 0);

      // auto: only at the prompt, and once.
      const savedInfo = vscode.window.showInformationMessage;
      const notes = [];
      let noteAnswer;
      vscode.window.showInformationMessage = async (...a) => { notes.push(a); return typeof noteAnswer === 'function' ? noteAnswer(...a) : noteAnswer; };
      try {
        backProvider.agentState.claude.status = 'working';
        busSame((await busProcessReplies(backProvider, [reply], 'auto')).waiting, ['r1'], 'a busy agent is not typed into');
        assert.strictEqual(backSent.length, 0);
        assert.strictEqual(notes.length, 1, 'the user is told the reply is waiting');
        await busProcessReplies(backProvider, [reply], 'auto');
        assert.strictEqual(notes.length, 1, 'and told once');
        backProvider.agentState.claude.status = 'idle';
        busSame((await busProcessReplies(backProvider, [reply], 'auto')).delivered, ['r1']);
        busSame(backSent, [{ agent: 'claude', text: busInjectionText(reply) }], 'the reply goes to the session that asked');
        busSame(await busProcessReplies(backProvider, [reply], 'auto'), { delivered: [], offered: [], waiting: [] },
          'a delivered reply is not delivered again while it waits to be claimed');

        // notify: offered once; delivered only when the user says so. A reply
        // without an origin finds its session through the remembered request.
        const bare = { ...reply, id: 'r3', payload: {} };
        notes.length = 0;
        backSent.length = 0;
        noteAnswer = (_text, action) => action;
        busSame((await busProcessReplies(backProvider, [bare], 'notify')).offered, ['r3']);
        await new Promise((resolve) => setImmediate(resolve));
        assert.match(notes[0][1], /^Hand to /);
        busSame(backSent.map((m) => m.agent), ['claude']);
        noteAnswer = undefined;
        const later = { ...reply, id: 'r4' };
        await busProcessReplies(backProvider, [later], 'notify');
        busSame(await busProcessReplies(backProvider, [later], 'notify'), { delivered: [], offered: [], waiting: ['r4'] },
          'a dismissed offer is not repeated; the reply stays in the inbox');
        await new Promise((resolve) => setImmediate(resolve));
        assert.strictEqual(backSent.length, 1);

        // Following a sent request: open ones are reported, an answered one is
        // no longer asked about, one closed without an answer is announced.
        let lookup = { status: 'claimed', replies: [] };
        setBusFetch(async (url) => ({ ok: true, status: 200, json: async () => (/\/message\/new1$/.test(url) ? lookup : {}) }));
        busSame((await busCheckSent(backProvider, readBusConfig())).map((e) => [e.id, e.status]), [['new1', 'claimed']]);
        lookup = { status: 'done', replies: [{ id: 'r1' }] };
        busSame(await busCheckSent(backProvider, readBusConfig()), []);
        assert.strictEqual(busSentList(backProvider)[0].answered, true);
        backProvider.context.workspaceState.update('agentmux.busSent', [{ id: 'new1', target: 'duet', summary: 'x', agent: 'claude', at: Date.now() }]);
        lookup = { status: 'failed', replies: [] };
        notes.length = 0;
        busSame(await busCheckSent(backProvider, readBusConfig()), []);
        assert.match(notes[0][0], /duet closed "x" as failed without a reply/);
        busSame(busSentList(backProvider), []);
      } finally {
        vscode.window.showInformationMessage = savedInfo;
      }

      // ---- Cloud Handoff ----------------------------------------------------------
      // duet, dots and muse are handoff peers once the bus is configured. The source
      // still authors the briefing and the user still reviews it; Send posts one
      // bus message instead of typing into a pane, and nothing changes hands.
      const cloudProvider = makeProvider();
      cloudProvider.agentState.claude.present = true;
      cloudProvider.agentState.claude.status = 'idle';
      busSame(cloudProvider.handoffCandidates('claude').slice(-3), ['cloud:duet', 'cloud:dots', 'cloud:muse']);
      assert.strictEqual(cloudProvider.handoffPeerLabel('cloud:duet'), 'duet (cloud)');
      assert.strictEqual(cloudProvider.handoffPeerLabel('cloud:nobody'), 'cloud:nobody', 'only the known cloud agents are peers');
      cloudProvider.prepareHandoff('claude');
      const cloudId = cloudProvider.handoff.id;
      await cloudProvider.createHandoff({ id: cloudId, details: '', target: 'cloud:nobody' });
      assert.strictEqual(cloudProvider.handoff.phase, 'collecting', 'an unknown cloud peer is refused');
      cloudProvider.waitForHandoffDraft = async () => 'cloud briefing';
      await cloudProvider.createHandoff({ id: cloudId, details: 'Check the parser', target: 'cloud:dots' });
      assert.strictEqual(cloudProvider.handoff.phase, 'review', 'a cloud peer needs no running session of its own');
      assert.strictEqual(cloudProvider.handoff.target, 'cloud:dots');
      assert.match(deliveredInput(), /dots \(cloud\) is a cloud agent: it cannot see this machine/,
        'the source is told its reader only sees what is pushed');
      const cloudText = cloudProvider.handoff.texts.reviewOnly;
      assert.match(cloudText, /^Handoff from Claude \(local\) to dots \(cloud\)\./);
      assert.match(cloudText, /cloud briefing[\s\S]*Check the parser[\s\S]*Review only:[\s\S]*close this message with a result/);
      assert.doesNotMatch(cloudText, /Acknowledgement token|\.claude\//, 'no local acknowledgement or file channel for a cloud agent');
      assert.strictEqual(typeof lastOfType('handoffDraft').warning, 'string');
      const longBriefing = cloudProvider.composeHandoffText({
        ...cloudProvider.handoff, authored: 'x'.repeat(9000),
        repository: {
          name: 'r', branch: 'b', head: 'abc',
          cloud: cloudRepositoryState({
            branch: 'b', head: 'localhead', upstreamRemote: 'origin', upstreamMerge: 'refs/heads/b',
            remoteUrl: 'https://h/o/r.git', upstreamSha: 'pushedtip', ahead: '2', dirty: 1,
          }),
        },
      }, 'continue');
      assert.ok(longBriefing.length < 5000 && /truncated/.test(longBriefing), 'the briefing is cut to fit one bus message');
      assert.match(longBriefing, /\n- r: h\/o\/r \(remote origin: https:\/\/h\/o\/r\.git\)\n/, 'the repository is named as host/owner/repo');
      assert.match(longBriefing, /Branch b at pushedtip on origin; 2 newer local commit\(s\) are not pushed and you cannot see them\n- 1 file\(s\) had uncommitted/);

      // ---- What a cloud agent is told it can reach ---------------------------------
      // Credentials never leave the machine, whatever the remote URL looks like.
      for (const [given, expected] of [
        ['https://u:tok@h/o/r.git', 'https://h/o/r.git'],
        ['https://ghp_token@h/o/r.git', 'https://h/o/r.git'],
        ['git+https://u:tok@h/o/r', 'git+https://h/o/r'],
        ['https://u:p@ss@h/o/r', 'https://h/o/r'],
        ['https://u:p/ss@h/o/r', 'https://h/o/r'],
        ['https://h/o/r.git?access_token=abc#frag', 'https://h/o/r.git'],
        ['ssh://git@h:2222/o/r.git', 'ssh://git@h:2222/o/r.git'],
        ['ssh://u:secret@h/o/r.git', 'ssh://h/o/r.git'],
        ['git@github.com:o/r.git', 'git@github.com:o/r.git'],
        ['u:secret@h:o/r.git', 'h:o/r.git'],
        ['/srv/git/r.git', '/srv/git/r.git'],
      ]) {
        assert.strictEqual(safeRemoteUrl(given), expected, given);
        assert.doesNotMatch(safeRemoteUrl(given), /tok|secret|ghp_|ss@|p@/, `${given} leaks nothing`);
      }
      assert.strictEqual(remoteSlug('git@github.com:joor0x/x.git'), 'github.com/joor0x/x');
      assert.strictEqual(remoteSlug('ssh://git@h:2222/o/r.git'), 'h/o/r');
      assert.strictEqual(remoteSlug('https://u:tok@h/o/r/'), 'h/o/r');
      assert.strictEqual(remoteSlug('/srv/git/r.git'), '');
      // The branch and commit are the ones on the remote.
      const synced = cloudRepositoryState({
        branch: 'feat', head: 'h1', upstreamRemote: 'fork', upstreamMerge: 'refs/heads/feature-x',
        remoteUrl: 'git@h:me/r.git', upstreamSha: 'h0', ahead: '0', dirty: 0,
      });
      busSame([synced.pushed, synced.branch, synced.upstream, synced.commit, synced.remoteName, synced.warning],
        [true, 'feature-x', 'fork/feature-x', 'h1', 'fork', ''], 'a tracking branch with another name on another remote');
      assert.match(cloudRepositoryLines('r', synced).join('\n'), /^- r: h\/me\/r \(remote fork: git@h:me\/r\.git\)\n- Branch feature-x at h1: pushed, in sync/);
      const ahead = cloudRepositoryState({ ...synced, upstreamRemote: 'fork', upstreamMerge: 'refs/heads/feature-x', upstreamSha: 'h0', ahead: '3', remoteUrl: 'git@h:me/r.git' });
      assert.strictEqual(ahead.commit, 'h0', 'with unpushed commits the pushed tip is sent, not a local HEAD');
      assert.match(ahead.warning, /3 commits are not pushed/);
      const never = cloudRepositoryState({ branch: 'wip', head: 'h9', remoteUrl: 'https://h/o/r', dirty: 2 });
      busSame([never.pushed, never.branch, never.commit], [false, '', '']);
      assert.match(never.warning, /the branch has never been pushed, and 2 files have uncommitted changes/);
      assert.match(cloudRepositoryLines('r', never).join('\n'), /Branch wip at h9 has never been pushed: you cannot see it\n- 2 file\(s\)/);
      const local = cloudRepositoryState({ branch: 'wip', head: 'h9', upstreamRemote: '.', upstreamMerge: 'refs/heads/main', upstreamSha: 'h8', remoteUrl: 'https://h/o/r' });
      assert.strictEqual(local.pushed, false, 'tracking a local branch is not pushed');
      const gone = cloudRepositoryState({ branch: 'wip', head: 'h9', upstreamRemote: 'origin', upstreamMerge: 'refs/heads/wip', upstreamSha: '', remoteUrl: 'https://h/o/r' });
      assert.strictEqual(gone.pushed, false, 'an upstream deleted on the remote is not pushed');
      const detached = cloudRepositoryState({ branch: '', head: 'h7', remoteUrl: 'https://h/o/r' });
      assert.match(detached.warning, /HEAD is detached/);
      assert.match(cloudRepositoryLines('r', detached).join('\n'), /Detached HEAD at h7/);
      assert.match(cloudRepositoryState({ branch: 'main', head: 'h' }).warning, /no "origin" remote/);
      assert.match(cloudRepositoryLines('r', cloudRepositoryState({ branch: 'main', head: 'h' }))[0], /^- r \(no remote\)$/);

      const cloudPosts = [];
      setBusFetch(async (url, init) => {
        cloudPosts.push({ url, body: JSON.parse(init.body) });
        return { ok: true, status: 200, json: async () => ({ id: 'h1' }) };
      });
      const cloudConfirm = { id: cloudId, source: 'claude', target: 'cloud:dots', mode: 'reviewOnly' };
      await cloudProvider.confirmHandoff({ ...cloudConfirm, text: 'y'.repeat(9000) });
      assert.strictEqual(lastOfType('handoffResult').ok, false, 'a message the bus would refuse is stopped before it is sent');
      assert.strictEqual(cloudProvider.handoff.phase, 'review');
      assert.strictEqual(cloudPosts.length, 0);
      await cloudProvider.confirmHandoff({ ...cloudConfirm, text: 'edited\nbriefing' });
      assert.strictEqual(lastOfType('handoffResult').ok, true);
      assert.strictEqual(cloudProvider.handoff, null, 'the transaction ends at the send: there is no acknowledgement to wait for');
      assert.strictEqual(cloudProvider.writerAgent || null, null, 'ownership does not move to an agent that cannot type here');
      assert.strictEqual(cloudPosts.length, 1);
      const cloudPost = cloudPosts[0].body;
      assert.strictEqual(cloudPosts[0].url, 'https://bus.example.com/outbox');
      assert.strictEqual(cloudPost.target, 'dots');
      assert.match(cloudPost.summary, /^Handoff from Claude \(.*\): review only\. Check the parser$/);
      assert.strictEqual(cloudPost.payload.body, 'edited\nbriefing', 'what the user reviewed is what travels');
      assert.strictEqual(cloudPost.payload.mode, 'reviewOnly');
      // The test harness's git answers nothing: no remote, no branch, nothing pushed.
      busSame([cloudPost.payload.pushed, 'branch' in cloudPost.payload, 'commit' in cloudPost.payload, 'remote' in cloudPost.payload],
        [false, false, false, false], 'no branch or commit is claimed that the reader could not fetch');
      busSame(cloudPost.payload.origin, { session: await cloudProvider.sessionNameForInstance('claude') },
        'the answer is routed back to the source session');
      busSame(busSentList(cloudProvider).filter((e) => e.id === 'h1').map((e) => [e.target, e.agent]), [['dots', 'claude']]);

      const busPkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
      assert.deepStrictEqual(busPkg.contributes.configuration.properties['claudeTmux.busDeliverReplies'].enum, ['manual', 'notify', 'auto']);
      const busCommands = busPkg.contributes.commands.map((c) => c.command);
      assert.ok(busCommands.includes('agentmux.busSend') && busCommands.includes('agentmux.busCheckInbox'));
    } finally {
      setBusFetch(null);
      vscode.window.showQuickPick = savedPick;
      vscode.window.showInputBox = savedInput;
      for (const [key, name] of [['url', 'AGENT_BUS_URL'], ['token', 'AGENT_BUS_TOKEN'], ['xdg', 'XDG_CONFIG_HOME']]) {
        if (savedEnv[key] === undefined) delete process.env[name]; else process.env[name] = savedEnv[key];
      }
      fs.rmSync(busDir, { recursive: true, force: true });
    }
  }

  {
    // ---- sessions in a subfolder of the workspace -----------------------------
    const { isWorkspacePath, isInsideWorkspace, workspaceRelative, sessionBelongsToWorkspace, invalidateWorkspacePathCache } = internals;
    const subDir = path.join(workspace, 'src', 'view');
    const folderName = path.basename(workspace).replace(/[:.]/g, '_');
    const realRoot = fs.realpathSync.native(workspace);

    // Ownership: a path inside the workspace proves nothing on its own; the
    // stamp of the workspace that launched the session does.
    assert.strictEqual(isWorkspacePath(workspace, workspace), true);
    assert.strictEqual(isWorkspacePath(subDir, workspace), false,
      'an unstamped session in a subfolder may be a nested project: never claimed');
    assert.strictEqual(isWorkspacePath(subDir, workspace, workspace), true,
      'a subfolder session stamped by this workspace is ours');
    assert.strictEqual(isWorkspacePath(subDir, subDir, workspace), false,
      'a window opened on the subfolder itself does not claim the parent workspace\'s session');
    assert.strictEqual(isWorkspacePath('/tmp/elsewhere', workspace, workspace), false,
      'a stamp cannot pull in a session that sits outside the workspace');
    assert.strictEqual(isWorkspacePath(subDir, workspace, '/tmp/another-project'), false);
    assert.strictEqual(isInsideWorkspace(subDir, workspace), true);
    assert.strictEqual(isInsideWorkspace(path.dirname(workspace), workspace), false);
    assert.strictEqual(isInsideWorkspace(workspace + '-sibling', workspace), false, 'a sibling sharing the prefix is not inside');
    assert.strictEqual(workspaceRelative(subDir, workspace), 'src/view');
    assert.strictEqual(workspaceRelative(workspace, workspace), '');
    assert.strictEqual(workspaceRelative(path.join(workspace, '.agentmux', 'worktrees', 'claude-2', 'src', 'view'), workspace), 'src/view',
      'the worktree prefix is not part of how the folder reads');

    const savedAnswer = warningAnswer;
    const savedFolders = vscode.workspace.workspaceFolders;
    const sub = makeProvider();
    sub._ide.waited = true; // the one-off wait for the window's IDE lock is not under test here
    trackNewSessions = true;
    subSessions.clear();
    try {
      calls.length = 0;
      await sub.startInFolder(path.dirname(workspace), 'claude');
      assert.ok(!calls.some((c) => c.args[0] === 'new-session'), 'a folder outside the workspace is refused');
      assert.ok(!sub.hasInstance('claude-2'));

      await sub.startInFolder({ fsPath: subDir }, 'claude');
      const created = calls.find((c) => c.args[0] === 'new-session');
      assert.ok(created, 'the session is created');
      const name = `tmux_${folderName}__2`;
      assert.strictEqual(created.args[created.args.indexOf('-s') + 1], name,
        'a subfolder session never takes slot 1: the primary tab stays the workspace root\'s');
      assert.strictEqual(created.args[created.args.indexOf('-c') + 1], subDir, 'tmux starts it in the subfolder');
      assert.deepStrictEqual(created.args.slice(created.args.indexOf(';')), [';', 'set-option', '-t', name, '@agentmux_root', realRoot],
        'and it is stamped with its workspace in the same invocation that creates it');
      const inst = sub.instances.get('claude-2');
      assert.ok(inst && sub.agentState['claude-2'].present, 'the new tab is live');
      assert.strictEqual(inst.cwd, subDir);
      assert.strictEqual(sub.instances.get('claude').cwd, null);
      assert.strictEqual(sub.instanceCwd('claude-2'), subDir);
      assert.strictEqual(sub.instanceCwd('claude'), workspace, 'every other tab keeps the workspace root');
      assert.strictEqual(sub.instanceSubdir('claude-2'), 'src/view');
      assert.strictEqual(sub.instanceLabel('claude-2'), 'Claude · view', 'the tab is named after where it runs');
      assert.strictEqual(sub.channelDir('claude-2'), path.join(subDir, '.claude', 'agentmux'),
        'its coordination files live where its relative paths resolve');
      assert.strictEqual(sub.channelDir('claude'), path.join(workspace, '.claude', 'agentmux'));
      assert.strictEqual(await sessionBelongsToWorkspace(name), true);
      sub.postAgents();
      assert.strictEqual(lastOfType('agents').agents['claude-2'].subdir, 'src/view');
      messages.length = 0;
      await sub.pushSessions('claude-2');
      assert.strictEqual(lastOfType('sessions').folder, subDir, 'past conversations are listed for the subfolder');

      // A second agent of the same CLI in the same folder brings the number back.
      await sub.startInFolder(subDir, 'claude');
      assert.strictEqual(sub.instances.get('claude-3')?.cwd, subDir);
      assert.strictEqual(sub.instanceLabel('claude-2'), 'Claude 2 · view');
      assert.strictEqual(sub.instanceLabel('claude-3'), 'Claude 3 · view');

      // A reloaded window reads the folder back from tmux.
      const reloaded = makeProvider();
      await reloaded.pollPresence(true);
      assert.strictEqual(reloaded.instances.get('claude-2')?.cwd, subDir, 'the folder survives a window reload');
      assert.strictEqual(reloaded.agentState['claude-2'].present, true);

      // A window opened directly on the subfolder leaves them alone.
      vscode.workspace.workspaceFolders = [{ uri: { fsPath: subDir } }];
      invalidateWorkspacePathCache();
      const nested = makeProvider();
      await nested.pollPresence(true);
      assert.strictEqual(nested.presentAgents().length, 0, 'the subfolder\'s own window does not adopt the parent\'s sessions');
      assert.strictEqual(await sessionBelongsToWorkspace(name), false);
      vscode.workspace.workspaceFolders = savedFolders;
      invalidateWorkspacePathCache();

      // Restart keeps the folder.
      warningAnswer = 'Restart';
      calls.length = 0;
      await sub.restart('claude-2');
      const recreated = calls.find((c) => c.args[0] === 'new-session');
      assert.ok(recreated, 'restart recreates the session');
      assert.strictEqual(recreated.args[recreated.args.indexOf('-c') + 1], subDir, 'in the same subfolder');
      assert.ok(recreated.args.includes('@agentmux_root'));

      // Cleanup lists them as this project's.
      quickPickItems = null;
      quickPickAnswer = undefined;
      await sub.cleanupSessions();
      assert.ok(quickPickItems.some((item) => item.session === name && /in src\/view/.test(item.description)),
        'a subfolder session is offered by this project\'s cleanup, with its folder');

      // Killing the tab forgets it.
      warningAnswer = 'Kill';
      await sub.kill('claude-2');
      assert.ok(!sub.hasInstance('claude-2') && !subSessions.has(name));
    } finally {
      trackNewSessions = false;
      subSessions.clear();
      warningAnswer = savedAnswer;
      vscode.workspace.workspaceFolders = savedFolders;
      invalidateWorkspacePathCache();
    }

    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    assert.ok(pkg.contributes.commands.some((c) => c.command === 'claudeTmux.newInstanceInFolder'));
    assert.ok(pkg.contributes.menus['explorer/context'].some((m) => m.command === 'claudeTmux.newInstanceInFolder'),
      'folders in the Explorer offer it');
    assert.ok(source.includes("registerCommand('claudeTmux.newInstanceInFolder'") || fs.readFileSync(path.join(root, 'extension.js'), 'utf8').includes("registerCommand('claudeTmux.newInstanceInFolder'"));
  }

  // ---- keyboard shortcuts list ----------------------------------------------------
  {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    assert.ok(pkg.contributes.commands.some((c) => c.command === 'claudeTmux.showKeybindings'));
    assert.ok(pkg.contributes.menus['view/title'].some((m) => m.command === 'claudeTmux.showKeybindings' && !/^navigation/.test(m.group)),
      'listed in the view\'s … menu, not as a toolbar icon');
    assert.ok(fs.readFileSync(path.join(root, 'extension.js'), 'utf8').includes("registerCommand('claudeTmux.showKeybindings'"));
    const kp = makeProvider();
    try {
      quickPickItems = null;
      quickPickAnswer = undefined;
      executedCommands.length = 0;
      await kp.showKeybindings();
      const labels = quickPickItems.map((i) => `${i.label} ${i.description || ''}`);
      for (const kb of pkg.contributes.keybindings.filter((k) => k.command !== 'claudeTmux.jumpAgent')) {
        assert.ok(quickPickItems.some((i) => i.detail === kb.command), `${kb.command} is listed`);
      }
      assert.ok(labels.some((l) => l.startsWith('Ctrl+Shift+Alt+1…9 ')), 'the nine jump chords collapse into one row');
      assert.ok(labels.some((l) => /^Ctrl\+Shift\+A Focus the AgentMux view/.test(l)));
      assert.ok(labels.some((l) => l.startsWith('Alt+↑ ')) && labels.some((l) => l.startsWith('F6 ')), 'the side bar\'s own keys are listed');
      assert.strictEqual(quickPickItems.filter((i) => i.kind === (vscode.QuickPickItemKind?.Separator ?? -1)).length, 2);

      quickPickAnswer = (items) => items.find((i) => i.action === 'edit');
      await kp.showKeybindings();
      assert.ok(executedCommands.includes('workbench.action.openGlobalKeybindings'), 'opens the Keyboard Shortcuts editor');
      quickPickAnswer = (items) => items.find((i) => i.detail === 'claudeTmux.nextAgent');
      executedCommands.length = 0;
      await kp.showKeybindings();
      assert.ok(executedCommands.includes('claudeTmux.nextAgent'), 'picking a global shortcut runs it');
    } finally {
      quickPickItems = null;
      quickPickAnswer = undefined;
      kp.closeIpcServer();
    }
  }

  // ---- restore after a host restart ----------------------------------------------
  {
    const {
      MANIFEST_KEY, PRUNE_GRACE_MS, restoreMode, sameBoot, normalizeManifest, syncEntries, planRestore, restoreCommand,
    } = internals;
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    assert.strictEqual(pkg.contributes.configuration.properties['claudeTmux.restoreAfterReboot'].default, 'off',
      'restoring after a reboot is opt-in');
    assert.ok(pkg.contributes.commands.some((c) => c.command === 'claudeTmux.restoreSessions'));
    assert.ok(fs.readFileSync(path.join(root, 'extension.js'), 'utf8').includes("registerCommand('claudeTmux.restoreSessions'"));
    assert.strictEqual(restoreMode(undefined), 'off');
    assert.strictEqual(restoreMode('always'), 'off', 'an unknown value is off, not on');
    assert.strictEqual(restoreMode('auto'), 'auto');

    assert.strictEqual(sameBoot({ id: 'a', time: 1 }, { id: 'a', time: 9e12 }), true, 'the kernel boot id decides when there is one');
    assert.strictEqual(sameBoot({ id: 'a', time: 1 }, { id: 'b', time: 1 }), false);
    assert.strictEqual(sameBoot({ id: '', time: 1000 }, { id: '', time: 61000 }), true, 'without one, a clock step is not a reboot');
    assert.strictEqual(sameBoot({ id: '', time: 1000 }, { id: '', time: 3600000 }), false);
    assert.strictEqual(sameBoot(null, { id: 'a', time: 1 }), false);

    const entry = (id, session, extra = {}) => ({ id, agentType: id.split('-')[0], instanceNum: 1, session, sub: '', label: '', conversationId: '', ...extra });
    const names = (list) => list.map((e) => e.session).join(',');
    assert.strictEqual(normalizeManifest({ version: 99, entries: [entry('claude', 's1')] }).entries.length, 0, 'an unknown version is ignored');
    assert.strictEqual(names(normalizeManifest({ version: 1, entries: [entry('claude', 's1'), entry('claude-2', 's1'), { id: 'x' }, null] }).entries), 's1',
      'unusable and duplicate entries are dropped');

    // Running sessions are mirrored; a known conversation id is not lost to a read that has none yet.
    let out = syncEntries([entry('claude', 's1', { conversationId: 'c1' })], [entry('claude', 's1'), entry('codex', 's2')]);
    assert.strictEqual(names(out), 's1,s2');
    assert.strictEqual(out[0].conversationId, 'c1');
    // Killed from AgentMux: gone at once, server or no server.
    assert.strictEqual(names(syncEntries([entry('claude', 's1')], [], { serverAlive: false, forgotten: new Set(['s1']) })), '');
    // Vanished with the server: kept, that is the case being covered.
    assert.strictEqual(names(syncEntries([entry('claude', 's1')], [], { serverAlive: false })), 's1');
    // Vanished while the server is up: dropped, but only after the grace period.
    const missingSince = new Map();
    assert.strictEqual(names(syncEntries([entry('claude', 's1')], [], { missingSince, now: 1000 })), 's1',
      'agents stopping a moment before a shutdown do not empty the manifest');
    assert.strictEqual(names(syncEntries([entry('claude', 's1')], [], { missingSince, now: 1000 + PRUNE_GRACE_MS - 1 })), 's1');
    assert.strictEqual(names(syncEntries([entry('claude', 's1')], [], { missingSince, now: 1000 + PRUNE_GRACE_MS })), '');
    assert.strictEqual(missingSince.size, 0);
    // Coming back in time resets the clock.
    syncEntries([entry('claude', 's1')], [], { missingSince, now: 1000 });
    syncEntries([entry('claude', 's1')], [entry('claude', 's1')], { missingSince, now: 2000 });
    assert.strictEqual(missingSince.size, 0);

    const plan = planRestore({ version: 1, entries: [
      entry('claude', 'alive'), entry('claude-2', 'gone', { sub: 'api' }), entry('codex', 'nofolder', { sub: 'old' }), entry('pi', 'disabled'),
    ] }, { live: new Set(['alive']), knownType: (t) => t !== 'pi', dirExists: (sub) => sub === 'api' });
    assert.strictEqual(names(plan.entries), 'gone', 'only sessions that are missing and can be started are restored');
    assert.strictEqual(plan.skipped.map((s) => s.entry.session).join(','), 'nofolder,disabled');

    const spec = {
      command: 'tool',
      resumeById: (id, args) => `tool --resume ${id}${args ? ' ' + args : ''}`,
      resumeLatest: (args) => `tool --continue${args ? ' ' + args : ''}`,
    };
    const used = new Set();
    assert.strictEqual(restoreCommand(entry('tool', 's1', { conversationId: 'c1' }), spec, { args: '-x', used }).text, 'tool --resume c1 -x');
    assert.strictEqual(restoreCommand(entry('tool-2', 's2', { conversationId: 'c1' }), spec, { used, listed: ['c1', 'c0'] }).text, 'tool --resume c0',
      'two tabs never resume the same conversation');
    assert.strictEqual(restoreCommand(entry('tool-3', 's3'), spec, { used, listed: ['c1', 'c0'] }).text, 'tool',
      'with every conversation taken the agent starts fresh');
    assert.strictEqual(restoreCommand(entry('tool', 's1'), spec, { cwd: '/w', used }).text, 'tool --continue');
    assert.strictEqual(restoreCommand(entry('tool-2', 's2'), spec, { cwd: '/w', used }).how, 'fresh',
      'the CLI\'s own "continue the last one" is used once per folder');
    assert.strictEqual(restoreCommand(entry('tool', 's1', { conversationId: 'c9' }), { command: 'tool' }, {}).text, 'tool',
      'an agent that cannot resume starts fresh');

    // End to end against the fake tmux server.
    const subDir = path.join(workspace, 'src', 'view');
    const savedAnswer = warningAnswer;
    const savedInfo = infoAnswer;
    const bootA = () => ({ id: 'boot-a', time: 0 });
    const bootB = () => ({ id: 'boot-b', time: 0 });
    const stored = () => state.get(MANIFEST_KEY);
    const settle = async (provider) => {
      for (let i = 0; i < 400 && !provider.restoreState().checked; i++) await new Promise((r) => setTimeout(r, 10));
      assert.ok(provider.restoreState().checked, 'the restore check finishes');
    };
    // Starting and killing fire their own presence pass; wait it out so the
    // pass under test is not skipped as "already running".
    const poll = async (provider) => {
      for (let i = 0; i < 400 && provider._presenceRunning; i++) await new Promise((r) => setTimeout(r, 5));
      await provider.pollPresence(true);
    };
    const fresh = (boot) => {
      const provider = makeProvider();
      provider._ide.waited = true;
      provider.restoreState().boot = boot;
      return provider;
    };
    trackNewSessions = true;
    subSessions.clear();
    state.delete(MANIFEST_KEY);
    try {
      // Off (the default): nothing is recorded.
      const before = fresh(bootA);
      await before.checkRestoreAfterReboot();
      await before.startSession('claude');
      await before.startInFolder(subDir, 'claude');
      assert.strictEqual(subSessions.size, 2);
      const [rootName, subName] = [...subSessions.keys()];
      await poll(before);
      assert.strictEqual(stored(), undefined, 'off by default: no manifest is written');

      // On: the running sessions are recorded.
      settings.set('restoreAfterReboot', 'ask');
      before.agentState.claude.hookSessionId = 'conv-root';
      before.agentState['claude-2'].hookSessionId = 'conv-sub';
      await poll(before);
      assert.strictEqual(stored().boot.id, 'boot-a');
      assert.strictEqual(stored().entries.map((e) => `${e.id}|${e.session}|${e.sub}|${e.conversationId}`).join(' '),
        `claude|${rootName}|||conv-root claude-2|${subName}|src/view|conv-sub`.replace('|||', '||'));

      // A window reload with everything still running asks nothing.
      infoCalls.length = 0;
      const reloaded = fresh(bootA);
      await reloaded.checkRestoreAfterReboot();
      assert.strictEqual(reloaded.restoreState().checked, true);
      assert.ok(!infoCalls.some((c) => /Restore the tmux session/.test(c[0])), 'nothing is offered while the sessions exist');

      // The host restarts: tmux is empty, and a first presence pass before the
      // answer must not overwrite what was recorded.
      subSessions.clear();
      let release;
      infoAnswer = (message) => (/Restore the tmux session/.test(message) ? new Promise((r) => { release = r; }) : undefined);
      calls.length = 0;
      const after = fresh(bootB);
      await after.checkRestoreAfterReboot();
      assert.ok(release, 'the restore is offered');
      assert.ok(/This host restarted/.test(infoCalls.at(-1)[0]) && /2 agents/.test(infoCalls.at(-1)[0]));
      await poll(after);
      assert.strictEqual(stored().entries.length, 2, 'the manifest is untouched while the question is open');
      assert.ok(!calls.some((c) => c.args[0] === 'new-session'), 'nothing is created before the answer');
      release('Restore');
      await settle(after);
      for (let i = 0; i < 400 && subSessions.size < 2; i++) await new Promise((r) => setTimeout(r, 10));
      for (let i = 0; i < 400 && after.restoreState().busy; i++) await new Promise((r) => setTimeout(r, 10));
      const created = calls.filter((c) => c.args[0] === 'new-session');
      assert.strictEqual(created.map((c) => c.args[c.args.indexOf('-s') + 1]).join(','), `${rootName},${subName}`,
        'each session comes back under its own name');
      assert.strictEqual(created[0].args[created[0].args.indexOf('-c') + 1], workspace);
      assert.strictEqual(created[1].args[created[1].args.indexOf('-c') + 1], subDir, 'and in its own folder');
      assert.ok(created[1].args.includes('@agentmux_root'), 'a subfolder session is stamped again');
      const launched = calls.filter((c) => c.args[0] === 'send-keys').map((c) => c.args.join(' '));
      assert.ok(launched.some((l) => /claude --resume '?conv-root/.test(l)), 'the root agent resumes its conversation');
      assert.ok(launched.some((l) => /claude --resume '?conv-sub/.test(l)), 'the subfolder agent resumes its own');
      assert.strictEqual(after.instances.get('claude-2').cwd, subDir);
      assert.ok(after.agentState.claude.present && after.agentState['claude-2'].present);
      infoAnswer = undefined;
      await poll(after);
      assert.strictEqual(stored().boot.id, 'boot-b', 'the manifest now belongs to this boot');
      assert.strictEqual(stored().entries.length, 2);

      // A session killed on purpose does not come back.
      warningAnswer = 'Kill';
      await after.kill('claude-2');
      await poll(after);
      assert.strictEqual(stored().entries.map((e) => e.session).join(','), rootName);

      // The tmux server dies under a running window: the entry is kept.
      subSessions.clear();
      await poll(after);
      assert.strictEqual(stored().entries.map((e) => e.session).join(','), rootName,
        'a session that went away with the server stays restorable');

      // "auto" restores after a reboot without asking, and Discard forgets.
      settings.set('restoreAfterReboot', 'auto');
      infoCalls.length = 0;
      calls.length = 0;
      const auto = fresh(() => ({ id: 'boot-c', time: 0 }));
      await auto.checkRestoreAfterReboot();
      assert.strictEqual(calls.filter((c) => c.args[0] === 'new-session').length, 1, 'auto restores without a question');
      assert.ok(!infoCalls.some((c) => /Restore the tmux session/.test(c[0])));
      await poll(auto);

      subSessions.clear();
      settings.set('restoreAfterReboot', 'ask');
      infoAnswer = (message) => (/Restore the tmux session/.test(message) ? 'Discard' : undefined);
      calls.length = 0;
      const declined = fresh(() => ({ id: 'boot-d', time: 0 }));
      await declined.checkRestoreAfterReboot();
      await settle(declined);
      assert.strictEqual(stored(), undefined, 'a declined offer is not made again');
      assert.ok(!calls.some((c) => c.args[0] === 'new-session'));
      // ...but the command can still restore it in this window.
      infoAnswer = undefined;
      await declined.restoreSessionsCommand();
      assert.strictEqual(calls.filter((c) => c.args[0] === 'new-session').length, 1, 'the command restores what was declined');

      // Turning it off drops what was recorded.
      await poll(declined);
      assert.ok(stored());
      settings.set('restoreAfterReboot', 'off');
      await poll(declined);
      assert.strictEqual(stored(), undefined, 'turning the setting off clears the manifest');
    } finally {
      settings.delete('restoreAfterReboot');
      state.delete(MANIFEST_KEY);
      trackNewSessions = false;
      subSessions.clear();
      warningAnswer = savedAnswer;
      infoAnswer = savedInfo;
    }
  }

  // ---- initialize project: AGENTS.md / CLAUDE.md --------------------------------
  {
    const { planProjectInit, applyProjectInit, projectInitialized, PROJECT_BLOCK } = internals;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmux-init-'));
    const file = (name) => path.join(dir, name);
    const read = (name) => fs.readFileSync(file(name), 'utf8');
    // Joined: arrays from the extension's vm context are not deepStrictEqual to ours.
    const actions = () => planProjectInit(dir).map((step) => step.action).join(',');
    const savedFolders = vscode.workspace.workspaceFolders;
    const initProvider = makeProvider();
    try {
      // An empty project: AGENTS.md holds the section, CLAUDE.md imports it.
      assert.strictEqual(actions(), 'create,create');
      assert.strictEqual(projectInitialized(dir), false);
      applyProjectInit(planProjectInit(dir));
      assert.ok(read('AGENTS.md').includes(PROJECT_BLOCK));
      assert.strictEqual(read('CLAUDE.md'), '@AGENTS.md\n');
      assert.strictEqual(projectInitialized(dir), true);
      assert.strictEqual(actions(), 'unchanged,unchanged', 'running it again changes nothing');

      // The user's own text survives; only what is between the markers is rewritten.
      fs.writeFileSync(file('AGENTS.md'), `# Mine\n\nrule one\n\n${PROJECT_BLOCK.replace('Several coding agents', 'OLD TEXT')}\n\nrule two\n`);
      assert.strictEqual(actions(), 'update,unchanged');
      applyProjectInit(planProjectInit(dir));
      assert.strictEqual(read('AGENTS.md'), `# Mine\n\nrule one\n\n${PROJECT_BLOCK}\n\nrule two\n`);

      // Existing files without the section get it appended; a CLAUDE.md with
      // its own content is not turned into an import.
      fs.writeFileSync(file('AGENTS.md'), '# Mine\nrule one');
      fs.writeFileSync(file('CLAUDE.md'), '# Claude rules\n');
      assert.strictEqual(actions(), 'append,append');
      applyProjectInit(planProjectInit(dir));
      assert.strictEqual(read('AGENTS.md'), `# Mine\nrule one\n\n${PROJECT_BLOCK}\n`);
      assert.strictEqual(read('CLAUDE.md'), `# Claude rules\n\n${PROJECT_BLOCK}\n`);
      assert.strictEqual(actions(), 'unchanged,unchanged');

      // A CLAUDE.md that is a symlink to AGENTS.md is one file, written once.
      fs.rmSync(file('CLAUDE.md'));
      fs.writeFileSync(file('AGENTS.md'), '# Mine\n');
      fs.symlinkSync('AGENTS.md', file('CLAUDE.md'));
      assert.strictEqual(actions(), 'append,unchanged');

      // Damaged markers are reported, never guessed at.
      fs.rmSync(file('CLAUDE.md'));
      fs.writeFileSync(file('AGENTS.md'), '# Mine\n<!-- agentmux:start -->\nhalf a block\n');
      const damaged = planProjectInit(dir)[0];
      assert.strictEqual(damaged.action, 'skip');
      assert.strictEqual(damaged.text, undefined);

      // The command: nothing is written until the preview is accepted.
      fs.rmSync(file('AGENTS.md'));
      vscode.workspace.workspaceFolders = [{ uri: { fsPath: dir } }];
      infoCalls.length = 0;
      infoAnswer = undefined;
      assert.strictEqual(await initProvider.initProject(), false);
      assert.ok(!fs.existsSync(file('AGENTS.md')) && !fs.existsSync(file('CLAUDE.md')), 'declining the preview writes nothing');
      assert.ok(/create AGENTS\.md/.test(infoCalls[0][1].detail) && /create CLAUDE\.md/.test(infoCalls[0][1].detail), 'the preview names every file and what happens to it');
      infoAnswer = (message) => (/^Initialize this project/.test(message) ? 'Initialize' : undefined);
      assert.strictEqual(await initProvider.initProject(), true);
      assert.ok(read('AGENTS.md').includes(PROJECT_BLOCK));
      assert.strictEqual(read('CLAUDE.md'), '@AGENTS.md\n');

      // The suggestion: once per workspace, never for an initialized project,
      // and "Never ask" turns it off everywhere.
      const offers = () => infoCalls.filter((call) => /not set up for AgentMux/.test(call[0])).length;
      const key = 'claudeTmux.projectInitOffered';
      infoCalls.length = 0;
      state.delete(key);
      await initProvider.offerProjectInit();
      assert.strictEqual(offers(), 0, 'an initialized project is not asked');
      fs.rmSync(file('AGENTS.md'));
      fs.rmSync(file('CLAUDE.md'));
      state.delete(key);
      infoAnswer = undefined;
      await initProvider.offerProjectInit();
      await initProvider.offerProjectInit();
      assert.strictEqual(offers(), 1, 'asked once; dismissing it is an answer');
      assert.ok(!fs.existsSync(file('AGENTS.md')), 'the suggestion alone writes nothing');
      state.delete(key);
      infoAnswer = (message) => (/not set up/.test(message) ? 'Never ask' : undefined);
      await initProvider.offerProjectInit();
      assert.strictEqual(settings.get('suggestProjectInit'), false);
      state.delete(key);
      await initProvider.offerProjectInit();
      assert.strictEqual(offers(), 2, 'and with the setting off it stays quiet');
      settings.delete('suggestProjectInit');
      state.delete(key);
      infoAnswer = (message) => (/not set up/.test(message) ? 'Initialize…' : /^Initialize this project/.test(message) ? 'Initialize' : undefined);
      await initProvider.offerProjectInit();
      assert.ok(read('AGENTS.md').includes(PROJECT_BLOCK), 'accepting the suggestion runs the command');
    } finally {
      infoAnswer = undefined;
      settings.delete('suggestProjectInit');
      vscode.workspace.workspaceFolders = savedFolders;
      fs.rmSync(dir, { recursive: true, force: true });
      initProvider.closeIpcServer();
    }
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    assert.ok(pkg.contributes.commands.some((c) => c.command === 'claudeTmux.initProject'));
    assert.ok(fs.readFileSync(path.join(root, 'extension.js'), 'utf8').includes("registerCommand('claudeTmux.initProject'"));
    assert.ok(source.includes('this.offerProjectInit()'), 'starting an agent is what triggers the suggestion');
  }

  // ---- host-wide tmux session manager, metadata cleanup & killOnExit ----------
  {
    const row = (...cols) => cols.join('\t');
    const existingDirs = new Set([workspace, '/home/u/other-proj', '/home/u/scratch']);
    const hostListing = [
      row(`_agentmux_ctl_${process.pid}`, '/', '1700000000', '1', '1', 'tmux', '', '', '', '', '', '', ''),
      row('_agentmux_ctl_999999', '/', '1700000000', '0', '1', 'tmux', '', '', '', '', '', '', ''),
      row('tmux_claude_here', workspace, '1700000000', '0', '1', 'claude', 'claude', 'claude', 'working', 'Bash', '', '', 'Here'),
      row('tmux_codex_other', '/home/u/other-proj', '1700000000', '0', '1', 'codex', 'codex', 'codex', 'working', 'Edit', 'Refactor', '', 'Tab\ttitle'),
      row('tmux_claude_exited', '/home/u/other-proj', '1700000000', '0', '1', 'bash', 'claude', 'claude', 'done', '', '', '', 'shell'),
      row('tmux_claude_attached_exit', '/home/u/other-proj', '1700000000', '1', '1', 'zsh', 'claude', 'claude', '', '', '', '', ''),
      row('tmux_claude_deleted', '/home/u/deleted-proj', '1700000000', '0', '1', 'claude', 'claude', 'claude', 'idle', '', '', '', ''),
      row('my-dev-server', '/home/u/scratch', '1700000000', '0', '2', 'node', '', '', '', '', '', '', 'vite'),
    ].join('\n') + '\n';

    const parsed = parseHostSessions(hostListing, workspace, {
      liveSessions: new Set(['tmux_claude_here']),
      mirroredSessions: new Set(),
      pathExists: (p) => existingDirs.has(p),
      pidAlive: (pid) => pid === process.pid,
    });
    const byName = Object.fromEntries(parsed.map((r) => [r.session, r]));
    assert.strictEqual(byName[`_agentmux_ctl_${process.pid}`], undefined, 'live control client is hidden');
    assert.strictEqual(byName._agentmux_ctl_999999.group, 'orphaned', 'stale control client is surfaced as orphaned');
    assert.strictEqual(byName._agentmux_ctl_999999.cleanupCandidate, true);
    assert.strictEqual(byName.tmux_claude_here.group, 'workspace');
    assert.strictEqual(byName.tmux_claude_here.status, 'live');
    assert.strictEqual(byName.tmux_claude_here.cleanupCandidate, false);
    assert.strictEqual(byName.tmux_codex_other.group, 'other-agents');
    assert.strictEqual(byName.tmux_codex_other.title, 'Tab\ttitle', 'tabs in pane title stay intact');
    assert.strictEqual(byName.tmux_codex_other.cleanupCandidate, false);
    assert.strictEqual(byName.tmux_claude_exited.group, 'orphaned');
    assert.strictEqual(byName.tmux_claude_exited.status, 'exited');
    assert.strictEqual(byName.tmux_claude_exited.cleanupCandidate, true);
    assert.strictEqual(byName.tmux_claude_attached_exit.group, 'orphaned');
    assert.strictEqual(byName.tmux_claude_attached_exit.cleanupCandidate, false, 'attached session is never a bulk cleanup candidate');
    assert.strictEqual(byName.tmux_claude_deleted.group, 'orphaned');
    assert.strictEqual(byName.tmux_claude_deleted.pathMissing, true);
    assert.strictEqual(byName.tmux_claude_deleted.cleanupCandidate, true);
    assert.strictEqual(byName['my-dev-server'].group, 'external');
    assert.strictEqual(byName['my-dev-server'].isAgentMux, false);
    assert.strictEqual(byName['my-dev-server'].cleanupCandidate, false);

    // Command flow: bulk cleanup & external kill confirmation.
    const hostProvider = makeProvider();
    try {
      hostListOutput = hostListing;
      quickPickAnswer = undefined;
      quickPickItems = null;
      calls.length = 0;
      await hostProvider.manageHostSessions();
      assert.ok(HOST_SESSIONS_FORMAT.includes('#{session_windows}'));
      assert.ok((quickPickItems || []).some((i) => i.bulk === 'cleanup'), 'offers bulk cleanup when exited/orphaned AgentMux sessions exist');
      assert.ok((quickPickItems || []).some((i) => i.bulk === 'multi'), 'offers multi-select kill');
      assert.strictEqual(calls.filter((c) => c.args[0] === 'kill-session').length, 0, 'cancelling kills nothing');

      // Bulk cleanup kills only the picked candidates after modal confirmation.
      let step = 0;
      quickPickAnswer = (items) => {
        step++;
        if (step === 1) return items.find((i) => i.bulk === 'cleanup');
        return items.filter((i) => i.session === 'tmux_claude_exited' || i.session === 'tmux_claude_deleted');
      };
      warningCalls = [];
      warningAnswer = 'Kill';
      calls.length = 0;
      await hostProvider.manageHostSessions();
      const bulkKilled = calls.filter((c) => c.args[0] === 'kill-session').map((c) => c.args.at(-1)).sort();
      assert.deepStrictEqual(bulkKilled, ['=tmux_claude_deleted', '=tmux_claude_exited']);
      assert.strictEqual(warningCalls.length, 1);
      assert.ok(warningCalls[0][1].detail.includes('tmux_claude_exited'), 'confirmation lists session names');

      // Killing an external session flags that AgentMux did not create it.
      step = 0;
      quickPickAnswer = (items) => {
        step++;
        if (step === 1) return items.find((i) => i.session === 'my-dev-server');
        return items.find((i) => i.action === 'kill');
      };
      warningCalls = [];
      warningAnswer = 'Kill';
      calls.length = 0;
      await hostProvider.manageHostSessions();
      assert.deepStrictEqual(calls.filter((c) => c.args[0] === 'kill-session').map((c) => c.args.at(-1)), ['=my-dev-server']);
      assert.ok(warningCalls[0][1].detail.includes('not created by AgentMux'));

      // otherAgentActions offers Kill tmux session and omits Open folder when missing.
      quickPickAnswer = (items) => {
        assert.ok(!items.some((i) => i.action === 'open'), 'missing folder cannot be opened');
        return items.find((i) => i.action === 'kill');
      };
      warningCalls = [];
      warningAnswer = 'Kill';
      calls.length = 0;
      await hostProvider.otherAgentActions({
        session: 'tmux_claude_deleted',
        path: '/nonexistent/agentmux-deleted-folder-xyz',
        project: 'deleted-folder',
        agentType: 'claude',
        label: '',
        status: 'exited',
      });
      assert.deepStrictEqual(calls.filter((c) => c.args[0] === 'kill-session').map((c) => c.args.at(-1)), ['=tmux_claude_deleted']);

      // cleanupSessions recognizes renamed/custom-prefix sessions stamped with AgentMux metadata.
      sessionListOutput = [
        `renamed_custom_proj\t${workspace}\t1700000000\t0\t1\t\tclaude\t`,
        `pane_stamped_proj\t${workspace}\t1700000000\t0\t1\t\t\tcodex`,
        `my-own-work\t${workspace}\t1700000000\t0\t3\t\t\t`,
      ].join('\n');
      quickPickAnswer = undefined;
      quickPickItems = null;
      await hostProvider.cleanupSessions();
      const metaOffered = [...(quickPickItems || [])].map((i) => i.session).sort();
      assert.deepStrictEqual(metaOffered, ['pane_stamped_proj', 'renamed_custom_proj'],
        'cleanupSessions finds AgentMux-stamped sessions regardless of prefix and still excludes unmarked ones');

      // Stop toast offers "Kill session" when agent exits to an idle shell, and killOnExit respects attached/windows.
      hostProvider.agentState.claude.present = true;
      agentInfoOutput = 'claude\t0\tbash\t1700000000\tgen-a\t\t\t\t4242\t999\t0\t\t\t\n';
      infoCalls.length = 0;
      infoAnswer = 'Kill session';
      settings.set('killOnExit', false);
      calls.length = 0;
      await hostProvider.pollPresence(true);
      await new Promise((r) => setTimeout(r, 10));
      const stopToast = infoCalls.find((c) => /stopped in this workspace/.test(c[0]));
      assert.ok(stopToast && stopToast.includes('Kill session'), 'stop toast offers Kill session for idle shell');
      assert.ok(calls.some((c) => c.args[0] === 'kill-session'), 'clicking Kill session kills the stopped session');

      // With killOnExit=true and detached single-window session -> auto-kills without needing a click.
      hostProvider.agentState.claude.present = true;
      settings.set('killOnExit', true);
      sessionAttachMetaOutput = '0\t1\n';
      infoCalls.length = 0;
      infoAnswer = undefined;
      calls.length = 0;
      await hostProvider.pollPresence(true);
      assert.ok(calls.some((c) => c.args[0] === 'kill-session'), 'killOnExit auto-kills detached single-window idle shell');
      const autoToast = infoCalls.find((c) => /stopped in this workspace/.test(c[0]));
      assert.ok(autoToast && !autoToast.includes('Kill session'), 'already-killed session does not offer Kill session');

      // With killOnExit=true and an attached terminal -> refuses to auto-kill.
      hostProvider.agentState.claude.present = true;
      sessionAttachMetaOutput = '1\t1\n';
      calls.length = 0;
      await hostProvider.pollPresence(true);
      assert.strictEqual(calls.filter((c) => c.args[0] === 'kill-session').length, 0, 'killOnExit never kills an attached session');
    } finally {
      hostListOutput = null;
      sessionListOutput = null;
      agentInfoOutput = null;
      sessionAttachMetaOutput = '0\t1\n';
      quickPickAnswer = undefined;
      quickPickItems = null;
      warningAnswer = undefined;
      infoAnswer = undefined;
      settings.delete('killOnExit');
      hostProvider.closeIpcServer();
    }

    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    assert.ok(pkg.contributes.commands.some((c) => c.command === 'claudeTmux.manageHostSessions'));
    assert.ok(pkg.contributes.menus['view/title'].some((m) => m.command === 'claudeTmux.manageHostSessions'));
    assert.ok(pkg.contributes.menus.commandPalette.some((m) => m.command === 'claudeTmux.manageHostSessions'));
    assert.strictEqual(pkg.contributes.configuration.properties['claudeTmux.killOnExit'].default, false);
    assert.ok(fs.readFileSync(path.join(root, 'extension.js'), 'utf8').includes("registerCommand('claudeTmux.manageHostSessions'"));
  }

  // ---- security hardening regression tests ------------------------------------
  {
    const {
      escapeTmuxFormat, hasSymlinkSegment, sanitizePasteText, privateRuntimeDir,
      busInjectionText, busProcessReplies,
    } = internals;

    // 1. package.json: untrustedWorkspaces + machine scope on sensitive settings.
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    assert.strictEqual(pkg.capabilities?.untrustedWorkspaces?.supported, false,
      'extension must declare untrustedWorkspaces.supported = false');
    const props = pkg.contributes.configuration.properties;
    for (const key of [
      'claudeTmux.claudeArgs', 'claudeTmux.codexArgs', 'claudeTmux.codexFullAccess',
      'claudeTmux.opencodeArgs', 'claudeTmux.hermesArgs', 'claudeTmux.piArgs',
      'claudeTmux.antigravityArgs', 'claudeTmux.devinArgs', 'claudeTmux.customAgents',
      'claudeTmux.handoffVerifyCommand', 'claudeTmux.handoffTodoFile', 'claudeTmux.crossWorkspace',
      'claudeTmux.busDeliverReplies', 'claudeTmux.autoResume', 'claudeTmux.restoreAfterReboot',
      'claudeTmux.detectionRules', 'claudeTmux.fontFamily', 'claudeTmux.cursorStyle',
      'claudeTmux.claudeOauthUsage',
    ]) {
      assert.strictEqual(props[key]?.scope, 'machine', `${key} must be machine-scoped`);
    }
    assert.strictEqual(props['claudeTmux.claudeOauthUsage'].default, false,
      'reading ~/.claude/.credentials.json must be opt-in');

    // 2. tmux format-string escaping in status-right.
    assert.strictEqual(escapeTmuxFormat('Claude · #(id)'), 'Claude · ##(id)');
    assert.strictEqual(escapeTmuxFormat('a\nb#{pane_id}\x1b'), 'ab##{pane_id}');
    const secProvider = makeProvider();
    try {
      settings.set('tmuxStatusBar', true);
      calls.length = 0;
      secProvider.instances.get('claude').customLabel = '#(touch /tmp/x)';
      await secProvider.runAgentCommand('claude', 'tmux_claude_test', 'claude');
      const statusCall = calls.find((c) => c.args[0] === 'set-option' && c.args.includes('status-right'));
      assert.ok(statusCall, 'status-right should be set when tmuxStatusBar is enabled');
      assert.ok(statusCall.args.at(-1).includes('##(touch /tmp/x)'), 'status-right must escape # in instance label');
      assert.ok(!statusCall.args.at(-1).includes('· #(touch'), 'raw #() command substitution must not appear in status-right');

      // 3. Webview HTML/CSS sanitization for fontFamily, fontSize, cursorStyle.
      settings.set('fontFamily', '</style><img src=x onerror=alert(1)>');
      settings.set('fontSize', '12px;}</style><script>');
      settings.set('cursorStyle', 'block" onclick="alert(1)');
      const html = secProvider.html({ cspSource: 'vscode-webview://test', asWebviewUri: (u) => String(u) });
      assert.ok(!html.includes('onerror=alert(1)'), 'fontFamily injection must be rejected');
      assert.ok(!html.includes('onclick="alert(1)'), 'cursorStyle injection must be rejected');
      assert.ok(html.includes('data-cursor="block"'), 'invalid cursorStyle falls back to block');
      assert.ok(html.includes('font-size: 12px;'), 'invalid fontSize falls back to 12');

      // 4. Symlink protection in workspace .claude/agentmux/ writes.
      const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmux-sym-ws-'));
      const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmux-sym-out-'));
      const victim = path.join(outside, 'victim.txt');
      fs.writeFileSync(victim, 'UNTOUCHED', 'utf8');
      const savedFolders = vscode.workspace.workspaceFolders;
      try {
        vscode.workspace.workspaceFolders = [{ uri: { fsPath: tmpWs } }];
        fs.mkdirSync(path.join(tmpWs, '.claude', 'agentmux'), { recursive: true });
        fs.symlinkSync(victim, path.join(tmpWs, '.claude', 'agentmux', 'agentmux.sock'));
        assert.strictEqual(hasSymlinkSegment(path.join(tmpWs, '.claude', 'agentmux', 'agentmux.sock'), tmpWs), true);
        secProvider.writeWorkspaceSocketPointer('/tmp/fake.sock');
        assert.strictEqual(fs.readFileSync(victim, 'utf8'), 'UNTOUCHED',
          'writeWorkspaceSocketPointer must not overwrite a symlink target');

        // Symlinked directory must also be refused by EventLog.ensureDir().
        const symWs2 = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmux-sym-ws2-'));
        try {
          vscode.workspace.workspaceFolders = [{ uri: { fsPath: symWs2 } }];
          fs.mkdirSync(path.join(symWs2, '.claude'), { recursive: true });
          fs.symlinkSync(outside, path.join(symWs2, '.claude', 'agentmux'));
          assert.strictEqual(secProvider.eventLog.ensureDir(), null,
            'EventLog.ensureDir must refuse symlinked .claude/agentmux');
          assert.ok(!fs.existsSync(path.join(outside, '.gitignore')),
            'must not write .gitignore outside workspace through symlink');
        } finally {
          fs.rmSync(symWs2, { recursive: true, force: true });
        }
      } finally {
        vscode.workspace.workspaceFolders = savedFolders;
        fs.rmSync(tmpWs, { recursive: true, force: true });
        fs.rmSync(outside, { recursive: true, force: true });
      }

      // 5. IPC hardening: reject malformed fromPane, never bypass protectDialog,
      // strip bracketed-paste escapes, keep cross-workspace header on raw:true.
      assert.strictEqual(sanitizePasteText('a\x1b[201~\rb\x1b[200~c'), 'a\rbc');
      const ipcAsk = async (req) => {
        let out = '';
        await secProvider.handleIpcRequest(req, { write: (s) => { out += s; } });
        return JSON.parse(out);
      };
      secProvider.agentState.claude.present = true;
      secProvider.agentState.claude.status = 'needs-input';
      assert.strictEqual((await ipcAsk({ action: 'prompt', agent: 'claude', text: '1', protectDialog: false })).error,
        'agent_blocked', 'IPC clients must not bypass needs-input dialog protection');
      assert.strictEqual((await ipcAsk({ action: 'prompt', agent: 'claude', text: 'hi', fromPane: 'bad-pane' })).error,
        'invalid_from_pane', 'malformed fromPane must be rejected');
      secProvider.agentState.claude.status = 'idle';
      let rawDelivered = null;
      const origQueue = secProvider.queueInput.bind(secProvider);
      secProvider.queueInput = async (agent, data, immediate, system, forcePaste) => {
        rawDelivered = { agent, data, immediate, system, forcePaste };
        return true;
      };
      assert.strictEqual((await ipcAsk({ action: 'prompt', agent: 'claude', text: 'hello\x1b[201~\rworld', raw: true })).ok, true);
      assert.strictEqual(rawDelivered.forcePaste, true, 'raw IPC prompt must force bracketed paste mode');
      assert.ok(!rawDelivered.data.includes('\r') && !rawDelivered.data.includes('\x1b[201~'),
        'raw IPC prompt must strip bracketed-paste escapes and CR');
      secProvider.queueInput = origQueue;

      // 6. Private runtime dir permissions (POSIX).
      if (process.platform !== 'win32') {
        const rtDir = privateRuntimeDir();
        const st = fs.lstatSync(rtDir);
        assert.ok(st.isDirectory() && !st.isSymbolicLink(), 'runtime dir must be a real directory');
        assert.strictEqual(st.mode & 0o077, 0, 'runtime dir must not be group/world accessible');
      }

      // 7. CLI argument injection guard in deleteConversation.
      assert.strictEqual(await AGENTS.devin.deleteConversation('--all', workspace), false,
        'deleteConversation must reject leading-dash session ids');
      assert.strictEqual(await AGENTS.opencode.deleteConversation('-rf', workspace), false);

      // 8. agent-bus: id sanitization + unverified reply_to downgraded from auto to notify.
      const injected = busInjectionText({ id: 'abc"; rm -rf /', sender: 'duet', target: 'claude', summary: 'hi' });
      assert.ok(!injected.includes('rm -rf'), 'busInjectionText must strip non-id characters from message.id');
      const savedInfo = vscode.window.showInformationMessage;
      const autoNotes = [];
      vscode.window.showInformationMessage = async (...a) => { autoNotes.push(a); return undefined; };
      try {
        const unverifiedSent = [];
        secProvider.sendToAgent = async (args) => { unverifiedSent.push(args); return { ok: true }; };
        secProvider.agentState.claude.present = true;
        secProvider.agentState.claude.status = 'idle';
        const ownSess = await secProvider.sessionNameForInstance('claude');
        const spoofedReply = {
          id: 'spoof-1', reply_to: 'unknown-req-id', sender: 'duet', target: 'claude',
          summary: 'unsolicited', payload: { origin: { session: ownSess } },
        };
        const res = await busProcessReplies(secProvider, [spoofedReply], 'auto');
        assert.strictEqual(JSON.stringify(res.delivered), '[]', 'unverified reply_to must not auto-inject without confirmation');
        assert.strictEqual(JSON.stringify(res.offered), '["spoof-1"]', 'unverified reply_to must be downgraded to notify');
        assert.strictEqual(unverifiedSent.length, 0);
      } finally {
        vscode.window.showInformationMessage = savedInfo;
      }
    } finally {
      settings.set('tmuxStatusBar', false);
      settings.delete('fontFamily');
      settings.delete('fontSize');
      settings.delete('cursorStyle');
      secProvider.instances.get('claude').customLabel = null;
      secProvider.closeIpcServer();
    }
  }

  // ---- conversation export (copy to clipboard & open in editor) --------------
  {
    // 1. Claude JSONL formatting
    const claudeJsonl = [
      JSON.stringify({ type: 'user', isMeta: true, message: { content: 'meta ignored' } }),
      JSON.stringify({ type: 'user', message: { content: '<system-reminder>hidden</system-reminder>Fix the login bug' } }),
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'thinking', thinking: 'secret thought' }] } }),
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'I will inspect auth.js.' }, { type: 'tool_use', name: 'Read', input: { file_path: 'src/auth.js' } }] } }),
      JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', content: 'huge file dump' }] } }),
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'Fixed the bug in auth.js.' }] } }),
      JSON.stringify({ type: 'user', isSidechain: true, message: { content: 'subagent prompt' } }),
    ].join('\n');
    const claudeMd = formatClaudeTranscript(claudeJsonl, { label: 'Claude', session: 'tmux_claude_test', exportedAt: new Date('2026-12-23T18:00:00Z') });
    assert.ok(claudeMd.includes('# Claude — Conversation'));
    assert.ok(claudeMd.includes('## User\n\nFix the login bug'));
    assert.ok(claudeMd.includes('I will inspect auth.js.'));
    assert.ok(claudeMd.includes('> *Tool:* `Read` — `src/auth.js`'));
    assert.ok(claudeMd.includes('Fixed the bug in auth.js.'));
    assert.ok(!claudeMd.includes('meta ignored'), 'meta records must be excluded');
    assert.ok(!claudeMd.includes('secret thought'), 'thinking blocks must be excluded');
    assert.ok(!claudeMd.includes('huge file dump'), 'raw tool_result blocks must be excluded');
    assert.ok(!claudeMd.includes('subagent prompt'), 'sidechain records must be excluded');
    assert.strictEqual((claudeMd.match(/^## Assistant$/gm) || []).length, 1, 'consecutive assistant records merge into one section');

    // 2. Codex JSONL formatting (response_item preferred, injected context stripped, no duplicate event_msg)
    const codexJsonl = [
      JSON.stringify({ type: 'session_meta', payload: { id: 'cx-1', cwd: '/repo' } }),
      JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '# AGENTS.md instructions...' }] } }),
      JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context>linux</environment_context>' }] } }),
      JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Add unit tests' }] } }),
      JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'Add unit tests' } }),
      JSON.stringify({ type: 'response_item', payload: { type: 'function_call', name: 'shell', arguments: JSON.stringify({ command: 'npm test' }) } }),
      JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'All tests added.' }] } }),
      JSON.stringify({ type: 'event_msg', payload: { type: 'agent_message', message: 'All tests added.' } }),
    ].join('\n');
    const codexMd = formatCodexTranscript(codexJsonl, { label: 'Codex', session: 'codex_test' });
    assert.ok(codexMd.includes('## User\n\nAdd unit tests'));
    assert.ok(codexMd.includes('> *Tool:* `shell` — `npm test`'));
    assert.ok(codexMd.includes('All tests added.'));
    assert.ok(!codexMd.includes('# AGENTS.md'), 'AGENTS.md injection must be stripped');
    assert.ok(!codexMd.includes('<environment_context>'), 'environment_context must be stripped');
    assert.strictEqual((codexMd.match(/Add unit tests/g) || []).length, 1, 'must not duplicate user prompt from event_msg');
    assert.strictEqual((codexMd.match(/All tests added\./g) || []).length, 1, 'must not duplicate assistant reply from event_msg');

    // 3. Pi JSONL formatting
    const piJsonl = [
      JSON.stringify({ type: 'session', id: 'pi-1', cwd: '/repo' }),
      JSON.stringify({ type: 'message', message: { role: 'user', content: [{ type: 'text', text: 'Explain main.js' }] } }),
      JSON.stringify({ type: 'message', message: { role: 'assistant', content: [{ type: 'toolCall', name: 'read', arguments: { path: 'main.js' } }, { type: 'text', text: 'main.js drives the webview.' }] } }),
    ].join('\n');
    const piMd = formatPiTranscript(piJsonl, { label: 'Pi' });
    assert.ok(piMd.includes('## User\n\nExplain main.js'));
    assert.ok(piMd.includes('> *Tool:* `read` — `main.js`'));
    assert.ok(piMd.includes('main.js drives the webview.'));

    // 4. Tmux scrollback cleanup + safe filename
    assert.strictEqual(
      formatTmuxCapture('\n\n\x1b[32mhello\x1b[0m   \r\nworld\t \n\n'),
      'hello\nworld\n'
    );
    assert.strictEqual(
      conversationFileName('Claude · api/v2', 'md', new Date(2026, 11, 23, 19, 5, 9)),
      'conversation-claude-api-v2-20261223-190509.md'
    );

    // 5. Integration: copyConversation + openConversationInEditor (transcript & tmux fallback)
    const convProvider = makeProvider();
    const convWs = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmux-conv-ws-'));
    const savedFolders = vscode.workspace.workspaceFolders;
    const savedCapture = captureOutput;
    const savedTrack = trackNewSessions;
    try {
      vscode.workspace.workspaceFolders = [{ uri: { fsPath: convWs } }];
      invalidateWorkspacePathCache();
      trackNewSessions = true;
      subSessions.clear();
      const claudeSess = await convProvider.sessionNameForInstance('claude');
      const ocSess = await convProvider.sessionNameForInstance('opencode');
      subSessions.set(claudeSess, { path: convWs, root: '', agent: 'claude', options: {} });
      subSessions.set(ocSess, { path: convWs, root: '', agent: 'opencode', options: {} });
      convProvider.agentState.claude.present = true;
      convProvider.agentState.opencode.present = true;
      convProvider.activeAgent = 'claude';

      // Transcript-backed copy on Claude tab
      const transcriptFile = path.join(convWs, 'claude-session.jsonl');
      fs.writeFileSync(transcriptFile, claudeJsonl, 'utf8');
      convProvider.tails.claude.file = transcriptFile;
      clipboardWrites.length = 0;
      messages.length = 0;
      const copied = await convProvider.copyConversation('claude');
      assert.strictEqual(copied.ok, true);
      assert.strictEqual(copied.source, 'transcript');
      assert.strictEqual(clipboardWrites.length, 1);
      assert.ok(clipboardWrites[0].includes('Fix the login bug'));
      assert.strictEqual(lastOfType('conversationCopied')?.agent, 'claude');

      // Tmux scrollback fallback on non-active OpenCode tab via webview message
      captureOutput = '\x1b[1mUser:\x1b[0m hi\nOpenCode: hello from scrollback   \n';
      calls.length = 0;
      clipboardWrites.length = 0;
      await convProvider.onMessage({ type: 'copyConversation', agent: 'opencode' });
      const capCall = calls.find((c) => c.args[0] === 'capture-pane');
      assert.ok(capCall, 'should invoke tmux capture-pane for terminal scrollback');
      assert.ok(capCall.args.includes('-S') && capCall.args[capCall.args.indexOf('-S') + 1] === '-',
        'must capture from start of scrollback (-S -)');
      assert.strictEqual(clipboardWrites[0], 'User: hi\nOpenCode: hello from scrollback\n');

      // Open conversation in editor file (.claude/agentmux/conversation-*.md)
      openedDocuments.length = 0;
      messages.length = 0;
      const opened = await convProvider.openConversationInEditor('claude');
      assert.strictEqual(opened.ok, true);
      assert.ok(opened.filePath.includes(path.join('.claude', 'agentmux', 'conversation-claude-')));
      assert.ok(opened.filePath.endsWith('.md'));
      assert.ok(fs.existsSync(opened.filePath), 'exported conversation file should exist on disk');
      assert.ok(fs.readFileSync(opened.filePath, 'utf8').includes('Fix the login bug'));
      assert.strictEqual(openedDocuments.length, 1);
      assert.strictEqual(openedDocuments[0].doc.fsPath, opened.filePath);
      assert.strictEqual(openedDocuments[0].opts.preview, false);
      assert.strictEqual(lastOfType('conversationOpened')?.filePath, opened.filePath);

      // Webview HTML includes tab context menu and footer export buttons
      const html = convProvider.html({ cspSource: 'vscode-webview://test', asWebviewUri: (u) => String(u) });
      assert.ok(html.includes('id="tab-context-menu"'));
      assert.ok(html.includes('data-tab-action="copyConversation"'));
      assert.ok(html.includes('data-tab-action="openConversation"'));
      assert.ok(html.includes('id="btn-copy-conv"'));
      assert.ok(html.includes('id="btn-open-conv"'));
    } finally {
      trackNewSessions = savedTrack;
      subSessions.clear();
      captureOutput = savedCapture;
      vscode.workspace.workspaceFolders = savedFolders;
      invalidateWorkspacePathCache();
      convProvider.closeIpcServer();
      fs.rmSync(convWs, { recursive: true, force: true });
    }
  }

  console.log('All extension tests passed.');
}

run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
