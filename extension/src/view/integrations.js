'use strict';

// TmuxAgentsView methods:
// the Agent integrations picker and the skill.
// Installed on the class prototype by ./index.js; `this` is the view provider.

const vscode = require('vscode');
const fs = require('fs');
const { cfg } = require('../config');
const {
  STATE_HOOK_SCRIPT, OPENCODE_PLUGIN, SKILL_AGENTS, skillPath, tmuxAgentsSkillText, ensureSkill,
  removeSkill, opencodePluginPath, ensureOpencodePlugin, removeOpencodePlugin, PI_EXTENSION,
  piExtensionPath, ensurePiExtension, removePiExtension, stateHookPaths, ensureStateHookAssets,
} = require('../integrations');
const { AGENTS } = require('../agents');
const path = require('path');
const { workspaceFolder } = require('../config');
const { planProjectInit, applyProjectInit, projectInitialized } = require('../project-init');

const PROJECT_INIT_OFFERED = 'tmuxAgents.projectInitOffered';
const STEP_VERBS = {
  create: 'create', append: 'add the TmuxAgents section to', update: 'refresh the TmuxAgents section in',
};

module.exports = {
  // ---- integrations ----------------------------------------------------------------
  // Everything TmuxAgents can write outside its own storage, in one inspectable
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
        detail: 'Reports OpenCode lifecycle state. Inert unless TMUX_AGENTS=1 is set on the pane.',
        file: opencodePluginPath(),
        expected: OPENCODE_PLUGIN,
        install: () => ensureOpencodePlugin(),
        remove: () => removeOpencodePlugin(),
      },
      {
        id: 'pi-extension',
        agent: 'pi',
        label: 'pi extension',
        detail: 'Reports pi lifecycle state. Inert unless TMUX_AGENTS=1 is set on the pane.',
        file: piExtensionPath(),
        expected: PI_EXTENSION,
        install: () => ensurePiExtension(),
        remove: () => removePiExtension(),
      },
      // The skill is documentation for the agent, not a state hook: it stays
      // manageable when tmuxAgents.stateHooks is off.
      ...Object.keys(SKILL_AGENTS).map((agent) => ({
        id: `skill-${agent}`,
        agent,
        label: `tmux-agents skill for ${SKILL_AGENTS[agent].label}`,
        detail: 'Teaches the agent the tmux-agents CLI: listing, reading and prompting other agents, and how to answer a message from one.',
        file: skillPath(agent),
        expected: tmuxAgentsSkillText(),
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
        ? 'Disabled by tmuxAgents.codexHooks.'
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
        ? 'Agent integrations — tmuxAgents.stateHooks is off, so nothing is installed'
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
      vscode.window.showWarningMessage('tmuxAgents.stateHooks is off, so integrations are not written. Turn it on first.');
      return;
    }
    const ok = entry.install();
    vscode.window.showInformationMessage(ok
      ? `${entry.label} installed at ${entry.file}.`
      : `Could not write ${entry.label} — is its config directory writable?`);
  },

  // Everything TmuxAgents writes outside its own storage, removable in one step.
  // Install or refresh the skill for every agent whose config directory exists.
  // A skill named tmux-agents that TmuxAgents did not write is never overwritten.
  async installSkill() {
    const lines = [];
    let installed = 0;
    for (const agent of Object.keys(SKILL_AGENTS)) {
      const { label, home } = SKILL_AGENTS[agent];
      if (!fs.existsSync(home())) continue;
      const result = ensureSkill(agent);
      if (result === 'installed') installed++;
      lines.push(result === 'installed' ? `${label}: ${skillPath(agent)}`
        : result === 'foreign' ? `${label}: skipped — ${skillPath(agent)} exists and was not written by TmuxAgents`
          : `${label}: could not write ${skillPath(agent)}`);
    }
    if (!lines.length) {
      vscode.window.showWarningMessage('Neither ~/.claude nor ~/.codex exists, so there is nowhere to install the tmux-agents skill.');
      return;
    }
    this.output().appendLine(`tmux-agents skill:\n  ${lines.join('\n  ')}\n`);
    const message = `tmux-agents skill — ${lines.join(' · ')}`;
    if (installed === lines.length) vscode.window.showInformationMessage(`${message}. Sessions started from now on load it.`);
    else vscode.window.showWarningMessage(message);
  },

  // ---- initialize project -----------------------------------------------------
  // Writes AGENTS.md / CLAUDE.md in the workspace root, after showing what will
  // change. Safe to re-run: only the marked TmuxAgents section is rewritten.
  async initProject() {
    const root = workspaceFolder();
    if (!root) {
      vscode.window.showWarningMessage('Open a folder first: there is no project to initialize for TmuxAgents.');
      return false;
    }
    const steps = planProjectInit(root);
    const name = (step) => path.basename(step.file);
    const skipped = steps.filter((step) => step.action === 'skip');
    const changes = steps.filter((step) => step.text != null);
    await this.context.workspaceState.update(PROJECT_INIT_OFFERED, true);
    if (!changes.length) {
      if (skipped.length) vscode.window.showWarningMessage(`TmuxAgents left ${skipped.map((step) => `${name(step)} alone: ${step.reason}`).join('; ')}.`);
      else vscode.window.showInformationMessage('This project is already initialized for TmuxAgents: AGENTS.md and CLAUDE.md are up to date.');
      return false;
    }
    const detail = [
      ...changes.map((step) => `• ${STEP_VERBS[step.action]} ${name(step)}`),
      ...skipped.map((step) => `• leave ${name(step)} alone: ${step.reason}`),
      '',
      `In ${root}. Text you wrote in these files is kept; only the section between the tmux-agents markers is TmuxAgents's.`,
    ].join('\n');
    const go = await vscode.window.showInformationMessage('Initialize this project for TmuxAgents?', { modal: true, detail }, 'Initialize');
    if (go !== 'Initialize') return false;
    const done = applyProjectInit(changes);
    const failed = done.filter((step) => step.failed);
    this.output().appendLine(`Initialize project (${root}):\n  ${done.map((step) => `${step.failed ? 'FAILED ' : ''}${step.action} ${step.file}`).join('\n  ')}\n`);
    if (failed.length) {
      vscode.window.showWarningMessage(`TmuxAgents could not write ${failed.map(name).join(' and ')} — is the folder writable?`);
      return false;
    }
    // The section points agents at the skill, which is installed per user.
    const skillMissing = Object.keys(SKILL_AGENTS).some((agent) => fs.existsSync(SKILL_AGENTS[agent].home()) && !fs.existsSync(skillPath(agent)));
    const actions = ['Open AGENTS.md', ...(skillMissing ? ['Install the tmux-agents skill'] : [])];
    vscode.window.showInformationMessage(
      `Project initialized for TmuxAgents: ${done.map(name).join(' and ')} written. Agents started from now on read ${done.length > 1 ? 'them' : 'it'}.`,
      ...actions
    ).then(async (action) => {
      if (action === 'Install the tmux-agents skill') return this.installSkill();
      if (action !== 'Open AGENTS.md') return;
      const doc = await vscode.workspace.openTextDocument(path.join(root, 'AGENTS.md'));
      await vscode.window.showTextDocument(doc, { preview: true });
    }, () => {});
    return true;
  },

  // Asked once per workspace, when an agent is first started in it, and never
  // for a project that already has the section. Dismissing it is an answer.
  async offerProjectInit() {
    const root = workspaceFolder();
    if (!root || cfg().get('suggestProjectInit') === false) return;
    if (this.context.workspaceState.get(PROJECT_INIT_OFFERED)) return;
    await this.context.workspaceState.update(PROJECT_INIT_OFFERED, true);
    if (projectInitialized(root)) return;
    const answer = await vscode.window.showInformationMessage(
      'This project is not set up for TmuxAgents. Add a short section to AGENTS.md / CLAUDE.md so its agents know they share the repository and how to reach each other?',
      'Initialize…', 'Never ask'
    );
    if (answer === 'Initialize…') await this.initProject();
    else if (answer === 'Never ask') await cfg().update('suggestProjectInit', false, vscode.ConfigurationTarget.Global);
  },

  async removeIntegrations() {
    const go = await vscode.window.showWarningMessage(
      'Remove TmuxAgents integration files? This deletes the OpenCode plugin, the pi extension, the installed tmux-agents skill and the generated hook assets. Agent state falls back to screen detection.',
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
