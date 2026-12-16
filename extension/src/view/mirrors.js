'use strict';

// ClaudeTmuxView methods:
// free mode: mirrored tmux sessions, custom agents and agents in other workspaces.
// Installed on the class prototype by ./index.js; `this` is the view provider.

const vscode = require('vscode');
const { cfg, workspaceFolder } = require('../config');
const { TMUX_PROBE_TIMEOUT_MS, tmux } = require('../tmux');
const {
  validSessionName, writeMirrorStore, mirroredAgentEntries, freeAgentId, mirroredSessionNames,
} = require('../agents');
const { AGENT_PICK_ICONS, parseOtherAgents, summarizeOtherAgents } = require('../sessions');

// ---- agents in other workspaces -------------------------------------------
// The tmux server is shared by every project on the machine, and the state
// hooks stamp pane options no matter which window launched the agent. So one
// list-sessions call is the whole machine-wide roster — session formats resolve
// pane fields against each session's active pane. Read-only by construction:
// nothing here ever captures, types into or manages a foreign session.
const OTHER_AGENTS_FORMAT = [
  '#{session_name}', '#{session_path}', '#{pane_current_command}', '#{@agentmux_agent_type}',
  '#{@agentmux_state}', '#{@agentmux_tool}', '#{@agentmux_label}', '#{@agentmux_root}', '#{pane_title}',
].join('\t');

module.exports = {
  // ---- free mode ---------------------------------------------------------------
  // Point a tab at a tmux session you already have. This is the whole reason
  // free mode exists: a new agent (or any long-running tmux) becomes usable in
  // the side bar by editing settings, never by shipping a new AgentMux.
  async addTmuxSession() {
    const listed = await tmux(['list-sessions', '-F',
      '#{session_name}\t#{session_path}\t#{session_windows}\t#{?session_attached,attached,detached}']);
    if (!listed.ok) {
      vscode.window.showInformationMessage('No tmux server is running — start a session first.');
      return;
    }
    // Sessions AgentMux already drives (managed or mirrored) are not offered.
    const taken = new Set();
    for (const agent of this.instanceIds()) {
      const name = await this.sessionNameForInstance(agent);
      if (name) taken.add(name);
    }
    const items = [];
    for (const line of listed.out.split('\n')) {
      if (!line.trim()) continue;
      const [name, sessionPath = '', windows = '', attached = ''] = line.split('\t');
      if (!name || taken.has(name)) continue;
      if (name.startsWith('_agentmux_ctl_')) continue; // our own control client
      if (!validSessionName(name)) continue;
      items.push({
        label: name,
        description: sessionPath,
        detail: `${windows || 1} window(s) · ${attached}`,
        session: name,
      });
    }
    if (!items.length) {
      vscode.window.showInformationMessage('Every running tmux session is already shown in AgentMux.');
      return;
    }
    const picked = await vscode.window.showQuickPick(items, {
      placeHolder: 'Mirror which existing tmux session in the side bar?',
      matchOnDescription: true,
      matchOnDetail: true,
    });
    if (!picked) return;
    const label = await vscode.window.showInputBox({
      prompt: 'Tab label for this session',
      value: picked.session.slice(0, 24),
      validateInput: (value) => (value.trim() ? null : 'Enter a label.'),
    });
    if (label === undefined) return;
    await this.mirrorSession(picked.session, label);
  },

  // A mirror is a pointer at a tmux session on this machine: it goes into
  // workspaceState so no other window ever picks it up — and it can never be
  // committed to a shared settings file. The id only has to stay unique
  // against the roster this window already knows.
  async mirrorSession(session, label) {
    const settingsAgents = cfg().get('customAgents');
    const existing = [...(Array.isArray(settingsAgents) ? settingsAgents : []), ...mirroredAgentEntries()];
    const mirrors = [...mirroredAgentEntries(),
      { id: freeAgentId(session, existing), label: label.trim().slice(0, 24), session }];
    await writeMirrorStore(mirrors);
    this.offerReload(`"${session}" is now a free-mode agent.`);
  },

  // ---- agents in other workspaces ------------------------------------------------
  // `force` is for addressing: whether cross-workspace messaging is allowed is
  // claudeTmux.crossWorkspace's call, not the footer counter's.
  async listOtherAgents(force = false) {
    if (!force && cfg().get('otherWorkspaces') === false) return [];
    const listed = await tmux(['list-sessions', '-F', OTHER_AGENTS_FORMAT], TMUX_PROBE_TIMEOUT_MS);
    if (!listed.ok) return [];
    return parseOtherAgents(listed.out, workspaceFolder(), mirroredSessionNames());
  },

  // The footer counter. One tmux call every 5 s while the view is visible, and
  // a message to the webview only when the numbers or the tooltip changed.
  async pollOtherAgents() {
    if (this._othersRunning) return;
    this._othersRunning = true;
    try {
      const summary = summarizeOtherAgents(await this.listOtherAgents());
      const key = JSON.stringify(summary);
      if (key === this._othersKey) return;
      this._othersKey = key;
      this.view?.webview.postMessage({ type: 'others', ...summary });
    } catch { /* best effort: the counter just keeps its last value */ } finally {
      this._othersRunning = false;
    }
  },

  async showOtherAgents() {
    const others = await this.listOtherAgents();
    if (!others.length) {
      vscode.window.showInformationMessage(cfg().get('otherWorkspaces') === false
        ? 'Agents in other workspaces are turned off (claudeTmux.otherWorkspaces).'
        : 'No agents are running in other workspaces on this tmux server.');
      return;
    }
    const items = this.otherAgentItems(others);
    const picked = await vscode.window.showQuickPick(items, {
      placeHolder: 'Agents in other workspaces (read-only list)',
      matchOnDescription: true,
      matchOnDetail: true,
    });
    if (!picked?.row) return;
    return this.otherAgentActions(picked.row);
  },

  // Picker rows for agents in other workspaces, one separator per project.
  otherAgentItems(others) {
    const items = [];
    let project = null;
    for (const row of others) {
      if (row.project !== project) {
        project = row.project;
        items.push({ label: project, kind: vscode.QuickPickItemKind?.Separator ?? -1 });
      }
      items.push({
        label: `${AGENT_PICK_ICONS[row.status] || AGENT_PICK_ICONS.unknown} ${row.label || row.agentType}${row.title ? ` — ${row.title}` : ''}`,
        description: row.status + (row.lastTool ? ` · ${row.lastTool}` : ''),
        detail: `${row.session} · ${row.path}`,
        row,
      });
    }
    return items;
  },

  // A foreign agent cannot become the active tab directly: it is either
  // mirrored here or its own window is opened.
  async otherAgentActions(row) {
    const actions = [{ label: '$(mirror) Mirror in this side bar', description: 'free mode — never restarted or cleaned up from here', action: 'mirror' }];
    if (row.path) actions.push({ label: '$(folder-opened) Open its folder in a new window', description: row.path, action: 'open' });
    const action = await vscode.window.showQuickPick(actions, { placeHolder: `${row.session} — ${row.status}` });
    if (!action) return;
    if (action.action === 'mirror') return this.mirrorSession(row.session, `${row.project}/${row.label || row.agentType}`);
    // Re-root the current workspace URI so the folder opens on the same host
    // (Remote-SSH, WSL) the tmux server — and therefore the path — lives on.
    const base = vscode.workspace.workspaceFolders?.[0]?.uri;
    const uri = base ? base.with({ path: row.path }) : vscode.Uri.file(row.path);
    return vscode.commands.executeCommand('vscode.openFolder', uri, { forceNewWindow: true });
  },

  // `tmux set-option @agentmux_adopt 1` on a session is a request for a mirror
  // tab — the CLI-side way to do what "Mirror a tmux session…" does from the
  // + menu. Anything but 1/on is taken as the tab label. The flag is consumed
  // after adopting so a second window cannot pick the same session up: a
  // mirror belongs to the window that claimed it (same store the picker uses).
  async adoptFlaggedSessions() {
    const listed = await tmux(['list-sessions', '-F', '#{session_name}\t#{@agentmux_adopt}'], TMUX_PROBE_TIMEOUT_MS);
    if (!listed.ok || !listed.out.trim()) return;
    const driven = mirroredSessionNames();
    for (const e of mirroredAgentEntries()) if (e.session) driven.add(e.session);
    for (const agent of this.instanceIds()) {
      const name = this.sessionCache[agent]?.name || this.instances.get(agent)?.tmuxTarget;
      if (name) driven.add(name);
    }
    const adopted = [];
    for (const line of listed.out.split('\n')) {
      const [name, flag = ''] = line.split('\t');
      if (!name || !flag || flag === '0' || flag === 'off' || driven.has(name)) continue;
      driven.add(name);
      const settingsAgents = cfg().get('customAgents');
      const existing = [...(Array.isArray(settingsAgents) ? settingsAgents : []), ...mirroredAgentEntries()];
      const label = (flag === '1' || flag === 'on' ? name : flag).slice(0, 24);
      const mirrors = [...mirroredAgentEntries(), { id: freeAgentId(name, existing), label, session: name }];
      await writeMirrorStore(mirrors);
      adopted.push(label);
      tmux(['set-option', '-u', '-t', name, '@agentmux_adopt']).catch(() => {});
    }
    if (adopted.length) {
      this.eventLog.append({ type: 'session', agent: 'tmux', action: 'adopted' });
      this.offerReload(`${adopted.length === 1 ? `"${adopted[0]}" is` : `${adopted.length} sessions are`} now mirrored.`);
    }
  },

  // Custom agents can live in three places: this window's mirror store, and
  // the settings scopes customAgents can be defined in. Listing all of them —
  // with the scope labelled — is also the only way a user can remove a mirror
  // an older version leaked into user settings, where it surfaced in every
  // window on the machine.
  async removeCustomAgent() {
    const buckets = [];
    const mirrors = mirroredAgentEntries();
    if (mirrors.length) {
      buckets.push({
        scope: 'this window', value: mirrors,
        write: (next) => writeMirrorStore(next),
      });
    }
    const inspected = (cfg().inspect ? cfg().inspect('customAgents') : null) || {};
    const folderUri = vscode.workspace.workspaceFolders?.[0]?.uri;
    for (const [target, value, scope] of [
      [vscode.ConfigurationTarget.WorkspaceFolder, inspected.workspaceFolderValue, 'folder settings'],
      [vscode.ConfigurationTarget.Workspace, inspected.workspaceValue, 'workspace settings'],
      [vscode.ConfigurationTarget.Global, inspected.globalValue, 'user settings'],
    ]) {
      if (!Array.isArray(value) || !value.length) continue;
      const conf = target === vscode.ConfigurationTarget.WorkspaceFolder && folderUri
        ? vscode.workspace.getConfiguration('claudeTmux', folderUri) : cfg();
      buckets.push({
        scope, value,
        write: (next) => conf.update('customAgents', next, target),
      });
    }
    const items = [];
    buckets.forEach((bucket, bi) => bucket.value.forEach((entry, index) => items.push({
      label: String(entry?.label || entry?.id || '(unnamed)'),
      description: `${bucket.scope} · ${entry?.session ? `mirrors tmux "${entry.session}"` : `runs ${entry?.command || '?'}`}`,
      index,
      bi,
    })));
    if (!items.length) {
      vscode.window.showInformationMessage('No custom agents are configured.');
      return;
    }
    const picked = await vscode.window.showQuickPick(items, {
      canPickMany: true,
      placeHolder: 'Remove which custom agents? Their tmux sessions keep running.',
      matchOnDescription: true,
    });
    if (!picked || !picked.length) return;
    for (const [bi, bucket] of buckets.entries()) {
      const drop = new Set(picked.filter((item) => item.bi === bi).map((item) => item.index));
      if (!drop.size) continue;
      await bucket.write(bucket.value.filter((_, index) => !drop.has(index)));
    }
    this.offerReload(`Removed ${picked.length} custom agent(s).`);
  },

  // The registry is built once at activation, so a roster change needs a
  // window reload to take effect. Say so instead of half-applying it.
  async offerReload(message) {
    const go = await vscode.window.showInformationMessage(
      `${message} Reload the window to apply the change.`, 'Reload Window'
    );
    if (go === 'Reload Window') vscode.commands.executeCommand('workbench.action.reloadWindow');
  },
};
