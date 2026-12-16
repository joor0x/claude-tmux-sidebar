'use strict';

// ClaudeTmuxView methods:
// the Agent integrations picker and the skill.
// Installed on the class prototype by ./index.js; `this` is the view provider.

const vscode = require('vscode');
const fs = require('fs');
const { cfg } = require('../config');
const {
  STATE_HOOK_SCRIPT, OPENCODE_PLUGIN, SKILL_AGENTS, skillPath, agentmuxSkillText, ensureSkill,
  removeSkill, opencodePluginPath, ensureOpencodePlugin, removeOpencodePlugin, PI_EXTENSION,
  piExtensionPath, ensurePiExtension, removePiExtension, stateHookPaths, ensureStateHookAssets,
} = require('../integrations');
const { AGENTS } = require('../agents');

module.exports = {
  // ---- integrations ----------------------------------------------------------------
  // Everything AgentMux can write outside its own storage, in one inspectable
  // list: where each file lives, whether it is installed and up to date, and
  // what it is for. Writing them silently at launch with removal as the only
  // visible control asked the user to trust something they could not see.
  integrationCatalog() {
    const hookPaths = stateHookPaths();
    const entries = [
      {
        id: 'hook-script',
        label: 'Shared state hook script',
        detail: 'Stamps agent state into tmux pane options. Used by Claude and Codex.',
        file: hookPaths?.script || null,
        expected: STATE_HOOK_SCRIPT,
        install: () => !!ensureStateHookAssets(),
      },
      {
        id: 'claude-settings',
        agent: 'claude',
        label: 'Claude Code hook settings',
        detail: 'Passed per launch with --settings; your own ~/.claude/settings.json is never touched.',
        file: hookPaths?.settings || null,
        expected: null, // generated from the script path, compared by existence
        install: () => !!ensureStateHookAssets(),
      },
      {
        id: 'opencode-plugin',
        agent: 'opencode',
        label: 'OpenCode plugin',
        detail: 'Reports OpenCode lifecycle state. Inert unless AGENTMUX=1 is set on the pane.',
        file: opencodePluginPath(),
        expected: OPENCODE_PLUGIN,
        install: () => ensureOpencodePlugin(),
        remove: () => removeOpencodePlugin(),
      },
      {
        id: 'pi-extension',
        agent: 'pi',
        label: 'pi extension',
        detail: 'Reports pi lifecycle state. Inert unless AGENTMUX=1 is set on the pane.',
        file: piExtensionPath(),
        expected: PI_EXTENSION,
        install: () => ensurePiExtension(),
        remove: () => removePiExtension(),
      },
      // The skill is documentation for the agent, not a state hook: it stays
      // manageable when claudeTmux.stateHooks is off.
      ...Object.keys(SKILL_AGENTS).map((agent) => ({
        id: `skill-${agent}`,
        agent,
        label: `agentmux skill for ${SKILL_AGENTS[agent].label}`,
        detail: 'Teaches the agent the agentmux CLI: listing, reading and prompting other agents, and how to answer a message from one.',
        file: skillPath(agent),
        expected: agentmuxSkillText(),
        always: true,
        install: () => ensureSkill(agent) === 'installed',
        remove: () => removeSkill(agent),
      })),
    ];
    for (const entry of entries) {
      entry.exists = !!(entry.file && fs.existsSync(entry.file));
      let current = null;
      if (entry.exists) {
        try { current = fs.readFileSync(entry.file, 'utf8'); } catch { current = null; }
      }
      entry.current = !entry.exists ? false
        : (entry.expected == null ? true : current === entry.expected);
      entry.state = !entry.exists ? 'not installed' : entry.current ? 'installed' : 'out of date';
    }
    // Codex's hooks are not a file at all — they are -c overrides on the launch
    // command line — so they are listed for honesty, not for management.
    const codexHooksOn = !!AGENTS.codex && cfg().get('codexHooks') !== false && cfg().get('stateHooks') !== false;
    entries.push({
      id: 'codex-hooks',
      agent: 'codex',
      label: 'Codex lifecycle hooks',
      detail: cfg().get('codexHooks') === false
        ? 'Disabled by claudeTmux.codexHooks.'
        : 'Passed per launch with -c, never written to your config.toml. Codex asks once to trust them.',
      file: null,
      exists: codexHooksOn,
      current: true,
      state: codexHooksOn ? 'passed at launch' : 'off',
    });
    // An integration that serves a disabled agent is hidden unless it is
    // already on disk: its only remaining job would be removal, and a menu that
    // offers to install a plugin for a tab you cannot open is noise.
    return entries.filter((entry) => !entry.agent || AGENTS[entry.agent] || entry.exists);
  },

  async manageIntegrations() {
    const entries = this.integrationCatalog();
    const hooksOff = cfg().get('stateHooks') === false;
    const items = entries.map((entry) => ({
      label: `${entry.state === 'installed' || entry.state === 'passed at launch' ? '$(check)' : entry.state === 'out of date' ? '$(warning)' : '$(circle-outline)'} ${entry.label}`,
      description: entry.state,
      detail: `${entry.detail}${entry.file ? `\n${entry.file}` : ''}`,
      entry,
    }));
    const picked = await vscode.window.showQuickPick(items, {
      placeHolder: hooksOff
        ? 'Agent integrations — claudeTmux.stateHooks is off, so nothing is installed'
        : 'Agent integrations — pick one to install, refresh or remove',
      matchOnDescription: true,
      matchOnDetail: true,
    });
    if (!picked) return;
    const entry = picked.entry;
    if (!entry.file) {
      vscode.window.showInformationMessage(`${entry.label}: ${entry.detail}`);
      return;
    }
    const actions = [];
    if (entry.install) actions.push(entry.exists ? 'Reinstall' : 'Install');
    if (entry.remove && entry.exists) actions.push('Remove');
    actions.push('Reveal');
    const action = await vscode.window.showQuickPick(actions, { placeHolder: entry.file });
    if (!action) return;
    if (action === 'Reveal') {
      try {
        const doc = await vscode.workspace.openTextDocument(entry.file);
        await vscode.window.showTextDocument(doc, { preview: true });
      } catch {
        vscode.window.showWarningMessage(`Cannot open ${entry.file}.`);
      }
      return;
    }
    if (action === 'Remove') {
      const ok = entry.remove();
      vscode.window.showInformationMessage(ok ? `Removed ${entry.label}.` : `${entry.label} was not present.`);
      return;
    }
    if (hooksOff && !entry.always) {
      vscode.window.showWarningMessage('claudeTmux.stateHooks is off, so integrations are not written. Turn it on first.');
      return;
    }
    const ok = entry.install();
    vscode.window.showInformationMessage(ok
      ? `${entry.label} installed at ${entry.file}.`
      : `Could not write ${entry.label} — is its config directory writable?`);
  },

  // Everything AgentMux writes outside its own storage, removable in one step.
  // Install or refresh the skill for every agent whose config directory exists.
  // A skill named agentmux that AgentMux did not write is never overwritten.
  async installSkill() {
    const lines = [];
    let installed = 0;
    for (const agent of Object.keys(SKILL_AGENTS)) {
      const { label, home } = SKILL_AGENTS[agent];
      if (!fs.existsSync(home())) continue;
      const result = ensureSkill(agent);
      if (result === 'installed') installed++;
      lines.push(result === 'installed' ? `${label}: ${skillPath(agent)}`
        : result === 'foreign' ? `${label}: skipped — ${skillPath(agent)} exists and was not written by AgentMux`
          : `${label}: could not write ${skillPath(agent)}`);
    }
    if (!lines.length) {
      vscode.window.showWarningMessage('Neither ~/.claude nor ~/.codex exists, so there is nowhere to install the agentmux skill.');
      return;
    }
    this.output().appendLine(`agentmux skill:\n  ${lines.join('\n  ')}\n`);
    const message = `agentmux skill — ${lines.join(' · ')}`;
    if (installed === lines.length) vscode.window.showInformationMessage(`${message}. Sessions started from now on load it.`);
    else vscode.window.showWarningMessage(message);
  },

  async removeIntegrations() {
    const go = await vscode.window.showWarningMessage(
      'Remove AgentMux integration files? This deletes the OpenCode plugin, the pi extension, the installed agentmux skill and the generated hook assets. Agent state falls back to screen detection.',
      { modal: true }, 'Remove'
    );
    if (go !== 'Remove') return;
    const removed = [];
    if (removeOpencodePlugin()) removed.push(opencodePluginPath());
    if (removePiExtension()) removed.push(piExtensionPath());
    for (const agent of Object.keys(SKILL_AGENTS)) {
      const file = skillPath(agent);
      if (removeSkill(agent)) removed.push(file);
    }
    const paths = stateHookPaths();
    for (const file of [paths?.script, paths?.settings, paths?.statusline, paths?.statuslineData]) {
      if (!file) continue;
      try { fs.unlinkSync(file); removed.push(file); } catch { /* already gone */ }
    }
    vscode.window.showInformationMessage(removed.length
      ? `Removed ${removed.length} integration file(s).`
      : 'No integration files were present.');
    if (removed.length) this.output().appendLine(`Removed integrations:\n  ${removed.join('\n  ')}\n`);
  },
};
