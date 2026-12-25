'use strict';

// TmuxAgentsView methods:
// moving between agents.
// Installed on the class prototype by ./index.js; `this` is the view provider.

const vscode = require('vscode');
const fs = require('fs');
const path = require('path');
const { EXTENSION_ROOT } = require('../config');
const { AGENT_PICK_ICONS } = require('../sessions');

// Keys the side bar handles itself, while the mirror (or the named part of the
// view) has focus. They are not VS Code keybindings and cannot be rebound.
const VIEW_KEYS = [
  ['Shift+Enter', 'New line in the prompt without sending it'],
  ['Shift+PageUp / Shift+PageDown', 'Scroll back through the agent\'s output'],
  ['Alt+↑', 'Recall a prompt you sent earlier'],
  ['Alt+1…9', 'Switch to the Nth tab'],
  ['F6', 'Leave the mirror (focus the tab bar)'],
  ['← / →', 'On the tab bar: previous / next tab'],
  ['1…9', 'On the start card: start the Nth listed agent'],
  ['Ctrl+C', 'Copy when text is selected (otherwise sent to the agent)'],
  ['Ctrl+V', 'Paste (images included)'],
  ['Ctrl+Shift+C / Ctrl+Shift+V', 'Copy / paste, always'],
  ['Esc', 'Close the prompt recall list, the timeline or a dialog'],
];

function prettyKey(key) {
  return String(key || '').split('+')
    .map((part) => (part.length === 1 ? part.toUpperCase() : part.charAt(0).toUpperCase() + part.slice(1)))
    .join('+');
}

function extensionManifest(context) {
  if (context?.extension?.packageJSON) return context.extension.packageJSON;
  try { return JSON.parse(fs.readFileSync(path.join(EXTENSION_ROOT, 'package.json'), 'utf8')); } catch { return {}; }
}

// The global shortcuts as the extension contributes them, one row per command
// (Jump to agent 1…9 collapses into one). User overrides live in the client's
// keybindings.json, which an extension cannot read: the editor shows those.
function keybindingRows(manifest) {
  const titles = new Map((manifest.contributes?.commands || []).map((c) => [c.command, c.title]));
  titles.set('tmuxAgents.view.focus', 'Focus the TmuxAgents view');
  const rows = [];
  const jumps = [];
  for (const kb of manifest.contributes?.keybindings || []) {
    if (!kb?.command || !kb.key) continue;
    if (kb.command === 'tmuxAgents.jumpAgent' && kb.args?.index) { jumps.push(kb); continue; }
    rows.push({ key: prettyKey(kb.key), title: titles.get(kb.command) || kb.command, command: kb.command, args: kb.args });
  }
  if (jumps.length) {
    const first = prettyKey(jumps[0].key);
    rows.push({
      key: jumps.length > 1 ? `${first.slice(0, -1)}1…${jumps.length}` : first,
      title: 'Jump to the Nth running agent',
      command: 'tmuxAgents.jumpAgent',
      args: jumps[0].args,
    });
  }
  return rows;
}

module.exports = {
  // A read-only list of every shortcut: the rebindable ones first (picking one
  // runs it), then the keys the side bar handles itself.
  async showKeybindings() {
    const manifest = extensionManifest(this.context);
    const extId = manifest.publisher && manifest.name ? `${manifest.publisher}.${manifest.name}` : '';
    const sep = (label) => ({ label, kind: vscode.QuickPickItemKind?.Separator ?? -1 });
    const items = [
      { label: '$(keyboard) Customize in Keyboard Shortcuts…', description: 'see your own overrides, rebind', action: 'edit' },
      sep('Anywhere in the window · rebindable · Cmd instead of Ctrl on macOS'),
      ...keybindingRows(manifest).map((row) => ({
        label: row.key, description: row.title, detail: row.command, action: 'run', row,
      })),
      sep('In the side bar · fixed · Cmd instead of Ctrl on macOS'),
      ...VIEW_KEYS.map(([key, what]) => ({ label: key, description: what })),
    ];
    const picked = await vscode.window.showQuickPick(items, {
      title: 'TmuxAgents keyboard shortcuts',
      placeHolder: 'Type to filter. Pick a global shortcut to run it.',
      matchOnDescription: true,
      matchOnDetail: true,
    });
    if (!picked?.action) return;
    if (picked.action === 'edit') {
      await vscode.commands.executeCommand('workbench.action.openGlobalKeybindings', extId ? `@ext:${extId}` : 'tmuxAgents');
      return;
    }
    await vscode.commands.executeCommand(picked.row.command, ...(picked.row.args ? [picked.row.args] : []));
  },

  // ---- navigation -----------------------------------------------------------------
  // With six or more tabs, "next agent" is rarely what you want — "take me to
  // whichever agent needs me" is. These commands are the keyboard half of the
  // information the status bar already carries.

  presentAgents() {
    return this.instanceIds().filter((agent) => this.agentState[agent]?.present);
  },

  async focusAgentTab(agent) {
    if (!this.hasInstance(agent)) return false;
    await vscode.commands.executeCommand('tmuxAgents.view.focus');
    if (agent !== this.activeAgent) this.switchAgent(agent);
    return true;
  },

  // The agent most worth going to: one that is blocked on you first, then the
  // most recent completion. Ties break on how long the status has been held.
  pickAttentionAgent() {
    const rank = (agent) => (this.agentState[agent].status === 'needs-input' ? 1 : 0);
    return this.presentAgents()
      .filter((agent) => ['needs-input', 'done'].includes(this.agentState[agent].status))
      .sort((a, b) => rank(b) - rank(a) || this.agentState[b].statusSince - this.agentState[a].statusSince)[0]
      || null;
  },

  async gotoAttention() {
    const agent = this.pickAttentionAgent();
    if (!agent) {
      vscode.window.showInformationMessage('No agent is waiting for you or has just finished.');
      return null;
    }
    await this.focusAgentTab(agent);
    return agent;
  },

  // Toggle back to the agent you were on before this one.
  async gotoLastAgent() {
    const previous = (this.focusHistory || [])
      .find((agent) => agent !== this.activeAgent && this.agentState[agent]?.present);
    if (!previous) {
      vscode.window.showInformationMessage('No other agent has been focused in this workspace yet.');
      return null;
    }
    await this.focusAgentTab(previous);
    return previous;
  },

  async cycleAgent(step) {
    const present = this.presentAgents();
    if (present.length < 2) return null;
    const at = present.indexOf(this.activeAgent);
    const next = present[((at < 0 ? 0 : at) + step + present.length) % present.length];
    await this.focusAgentTab(next);
    return next;
  },

  // 1-indexed over the agents currently running, matching what the tabs show.
  async jumpToAgent(args = {}) {
    const index = Number(typeof args === 'number' ? args : args?.index);
    const present = this.presentAgents();
    if (!Number.isFinite(index) || index < 1 || index > present.length) return null;
    await this.focusAgentTab(present[index - 1]);
    return present[index - 1];
  },

  // Every agent you could go to, in one list: the running tabs of this
  // workspace (numbered as the tabs and jumpAgent number them), a way to start
  // another, and the agents in other workspaces. The keyboard answer to "which
  // one was it?" once there are more tabs than fit a glance.
  async pickAgent() {
    const present = this.presentAgents();
    const items = present.map((agent, i) => {
      const state = this.agentState[agent];
      const title = state.paneTitle ? ` — ${state.paneTitle}` : '';
      return {
        label: `${AGENT_PICK_ICONS[state.status] || AGENT_PICK_ICONS.idle} ${this.instanceLabel(agent)}${title}`,
        description: [agent === this.activeAgent ? 'active' : '', state.status, state.lastTool, i < 9 ? `#${i + 1}` : '']
          .filter(Boolean).join(' · '),
        agent,
      };
    });
    items.push({ label: '$(add) Start a new agent…', action: 'new', alwaysShow: true });
    let others = [];
    try { others = await this.listOtherAgents(); } catch { /* the local list is still worth showing */ }
    items.push(...this.otherAgentItems(others));
    const picked = await vscode.window.showQuickPick(items, {
      placeHolder: present.length ? 'Go to agent…' : 'No agent is running in this workspace',
      matchOnDescription: true,
      matchOnDetail: true,
    });
    if (!picked) return null;
    if (picked.action === 'new') { await this.promptNewInstance(); return null; }
    if (picked.row) { await this.otherAgentActions(picked.row); return null; }
    await this.focusAgentTab(picked.agent);
    return picked.agent;
  },
};
