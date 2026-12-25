'use strict';

// TmuxAgentsView methods:
// keeping the restore manifest in step with the running sessions, and creating
// those sessions again after the tmux server went away with the host.
// Installed on the class prototype by ./index.js; `this` is the view provider.
//
// Off unless tmuxAgents.restoreAfterReboot says otherwise: with the setting at
// "off" nothing here talks to tmux and nothing is stored.

const vscode = require('vscode');
const fs = require('fs');
const path = require('path');
const { cfg, workspaceFolder } = require('../config');
const { hasSymlinkSegment } = require('../util');
const { tmux } = require('../tmux');
const { AGENTS } = require('../agents');
const { isInsideWorkspace } = require('../sessions');
const { launchArgs } = require('../launch');
const {
  MANIFEST_KEY, MANIFEST_VERSION, restoreMode, currentBoot, sameBoot, normalizeManifest, syncEntries,
  planRestore, restoreCommand,
} = require('../persistence');

module.exports = {
  // Per-window bookkeeping, created on first use.
  //   checked      — the start-up check has finished; until then the manifest
  //                  is what the previous run left and must not be rewritten
  //   busy         — a restore is creating sessions right now
  //   offer        — the entries last offered, kept so the command can still
  //                  restore them after the notification was dismissed
  //   forgotten    — sessions killed from TmuxAgents since the last sync
  //   missingSince — see syncEntries
  restoreState() {
    if (!this._restore) {
      this._restore = {
        started: false, checked: false, busy: false, offer: null,
        forgotten: new Set(), missingSince: new Map(), written: null, boot: currentBoot,
      };
    }
    return this._restore;
  },

  restoreSetting() {
    return restoreMode(cfg().get('restoreAfterReboot'));
  },

  readRestoreManifest() {
    return normalizeManifest(this.context.workspaceState.get(MANIFEST_KEY));
  },

  // True while `id` is the tab a restore is creating a session for: a presence
  // pass that runs in between must not drop the tab as having no session.
  restoreHolds(id) {
    return Boolean(this._restore && this._restore.creating === id);
  },

  // A session killed on purpose must not come back after the next reboot.
  forgetRestoreEntry(session) {
    if (session && this.restoreSetting() !== 'off') this.restoreState().forgotten.add(session);
  },

  // The sessions TmuxAgents runs in this workspace right now, as manifest
  // entries. Mirrored (free mode) sessions are the user's own: TmuxAgents did not
  // start them and does not know how to.
  liveRestoreEntries() {
    const entries = [];
    for (const id of this.instanceIds()) {
      const inst = this.instances.get(id);
      const spec = inst && AGENTS[inst.agentType];
      if (!spec || spec.attachSession || !this.agentState[id]?.present) continue;
      const session = inst.tmuxTarget || this.sessionCache[id]?.name;
      if (!session) continue;
      entries.push({
        id,
        agentType: inst.agentType,
        instanceNum: inst.instanceNum,
        session,
        sub: this.instanceSubdir(id),
        label: inst.customLabel || '',
        conversationId: this.agentState[id].hookSessionId || '',
      });
    }
    return entries;
  },

  // The names of every session on the tmux server; null when the server could
  // not be asked (as opposed to "is not running", which is an empty set).
  async tmuxSessionNames() {
    const listed = await tmux(['list-sessions', '-F', '#{session_name}']);
    if (listed.timedOut || listed.transportFailed) return null;
    const names = new Set();
    if (listed.ok) {
      for (const line of listed.out.split('\n')) if (line.trim()) names.add(line.trim());
    }
    return names;
  },

  // Called at the end of every presence pass.
  async syncRestoreManifest() {
    const r = this.restoreState();
    if (!r.checked || r.busy) return;
    const store = this.context.workspaceState;
    if (this.restoreSetting() === 'off') {
      // Turned off: what was recorded while it was on must not resurface later.
      if (store.get(MANIFEST_KEY) !== undefined) await store.update(MANIFEST_KEY, undefined);
      r.forgotten.clear();
      r.missingSince.clear();
      r.written = null;
      return;
    }
    if (!workspaceFolder()) return;
    const prev = this.readRestoreManifest().entries;
    const live = this.liveRestoreEntries();
    const liveNames = new Set(live.map((entry) => entry.session));
    let serverAlive = true;
    if (prev.some((entry) => !liveNames.has(entry.session) && !r.forgotten.has(entry.session))) {
      const names = await this.tmuxSessionNames();
      if (!names) return; // unknown: decide on a later pass
      serverAlive = names.size > 0;
    }
    const entries = syncEntries(prev, live, { serverAlive, forgotten: r.forgotten, missingSince: r.missingSince });
    r.forgotten.clear();
    const manifest = { version: MANIFEST_VERSION, boot: r.boot(), entries };
    const written = JSON.stringify([manifest.boot.id, entries]);
    if (written === r.written) return;
    r.written = written;
    await store.update(MANIFEST_KEY, entries.length ? manifest : undefined);
  },

  restoreEntryLabel(entry) {
    if (entry.label) return entry.label;
    const base = AGENTS[entry.agentType]?.label || entry.agentType;
    const name = entry.instanceNum > 1 && !entry.sub ? `${base} ${entry.instanceNum}` : base;
    return entry.sub ? `${name} · ${path.basename(entry.sub)}` : name;
  },

  async planRestoreNow(manifest) {
    const root = workspaceFolder();
    if (!root) return null;
    const live = await this.tmuxSessionNames();
    if (!live) return null;
    return planRestore(manifest, {
      live,
      knownType: (type) => Boolean(AGENTS[type] && !AGENTS[type].attachSession),
      dirExists: (sub) => {
        try {
          const full = path.join(root, sub);
          if (hasSymlinkSegment(full, root) || !isInsideWorkspace(full, root)) return false;
          return fs.statSync(full).isDirectory();
        } catch { return false; }
      },
    });
  },

  // Once per window, when the side bar first opens: if the manifest names
  // sessions that no longer exist, restore them ("auto", after a reboot) or
  // offer to. Resolves when there is nothing left to decide without the user;
  // an offer stays open on its own.
  async checkRestoreAfterReboot() {
    const r = this.restoreState();
    if (r.started) return;
    r.started = true;
    let offered = false;
    try {
      const mode = this.restoreSetting();
      if (mode === 'off') return;
      const manifest = this.readRestoreManifest();
      if (!manifest.entries.length) return;
      const plan = await this.planRestoreNow(manifest);
      if (!plan || !plan.entries.length) return; // a window reload: everything is still running
      const rebooted = !sameBoot(manifest.boot, r.boot());
      r.offer = manifest;
      if (mode === 'auto' && rebooted) {
        r.checked = true;
        await this.restoreSessions();
        return;
      }
      offered = true;
      this.offerRestore(plan, rebooted);
    } catch (error) {
      console.error('TmuxAgents: restore check failed:', error);
    } finally {
      if (!offered) r.checked = true;
    }
  },

  // The manifest is left untouched while the question is open, so answering it
  // minutes later still restores what was running before the restart.
  async offerRestore(plan, rebooted) {
    const r = this.restoreState();
    try {
      const labels = plan.entries.map((entry) => this.restoreEntryLabel(entry));
      const what = labels.length === 1 ? `${labels[0]} was` : `${labels.length} agents (${labels.join(', ')}) were`;
      const choice = await vscode.window.showInformationMessage(
        `${rebooted ? 'This host restarted' : 'The tmux server stopped'} while ${what} running in this workspace. `
        + 'Restore the tmux session' + (labels.length === 1 ? '' : 's') + ' and resume the conversation' + (labels.length === 1 ? '' : 's') + '?',
        'Restore', 'Discard'
      );
      if (choice === 'Restore') {
        r.checked = true;
        await this.restoreSessions();
      } else {
        // Declined or dismissed. The stored manifest goes back to mirroring
        // what runs; the offer itself stays available to the command for as
        // long as this window lives.
        await this.context.workspaceState.update(MANIFEST_KEY, undefined);
        r.written = null;
      }
    } catch (error) {
      console.error('TmuxAgents: restore failed:', error);
    } finally {
      r.checked = true;
    }
  },

  // Create again every session of the pending offer (or of the stored manifest)
  // that does not exist, each resuming its conversation where the agent can.
  // Returns the number of sessions restored.
  async restoreSessions({ announce = true } = {}) {
    const r = this.restoreState();
    const root = workspaceFolder();
    if (r.busy || !root) return 0;
    r.busy = true;
    const restored = [];
    const failed = [];
    let plan = null;
    try {
      const manifest = r.offer || this.readRestoreManifest();
      plan = await this.planRestoreNow(manifest);
      if (!plan) {
        if (announce) vscode.window.showWarningMessage('TmuxAgents: tmux did not answer, so no session was restored.');
        return 0;
      }
      const previousActive = this.context.workspaceState.get('tmuxAgents.activeAgent');
      const used = new Set();
      const listings = new Map(); // agent type + folder → past conversation ids
      for (const entry of plan.entries) {
        const label = this.restoreEntryLabel(entry);
        const spec = AGENTS[entry.agentType];
        const occupied = this.instances.get(entry.id);
        if (occupied && this.agentState[entry.id]?.present) {
          // Something else was started in this slot since the manifest was written.
          plan.skipped.push({ entry, reason: 'its tab is in use' });
          continue;
        }
        r.creating = entry.id;
        const inst = this.ensureInstance(entry.id, entry.agentType, entry.instanceNum, entry.session, entry.label || null);
        if (!inst) { r.creating = null; failed.push(label); continue; }
        inst.tmuxTarget = entry.session;
        inst.cwd = entry.sub ? path.join(root, entry.sub) : null;
        const cwd = this.instanceCwd(entry.id);
        let listed = [];
        if (spec.listSessions && spec.resumeById && !entry.conversationId) {
          const key = `${entry.agentType}\n${cwd}`;
          if (!listings.has(key)) {
            let list = [];
            try { list = await spec.listSessions(cwd); } catch { list = []; }
            listings.set(key, (list || []).map((s) => s.id).filter(Boolean));
          }
          listed = listings.get(key);
        }
        const command = restoreCommand(entry, spec, { args: launchArgs(entry.id, cwd), cwd, listed, used });
        r.creating = entry.id;
        try { await this.createSession(entry.id, command.text); } finally { r.creating = null; }
        if (this.agentState[entry.id]?.present) restored.push(label);
        else failed.push(label);
      }
      if (restored.length && previousActive && previousActive !== this.activeAgent
        && this.agentState[previousActive]?.present) {
        this.switchAgent(previousActive);
      }
    } finally {
      r.creating = null;
      r.offer = null;
      r.busy = false;
    }
    if (announce) {
      const parts = [];
      if (restored.length) parts.push(`Restored ${restored.length === 1 ? restored[0] : `${restored.length} agents (${restored.join(', ')})`}.`);
      if (failed.length) parts.push(`Could not start ${failed.join(', ')}.`);
      for (const { entry, reason } of plan.skipped) parts.push(`${this.restoreEntryLabel(entry)} skipped: ${reason}.`);
      if (!parts.length) parts.push('Nothing to restore: every recorded session is already running.');
      const show = failed.length || plan.skipped.length ? vscode.window.showWarningMessage : vscode.window.showInformationMessage;
      show(`TmuxAgents: ${parts.join(' ')}`);
    }
    this.pollPresence(true);
    return restored.length;
  },

  // The command: restore on demand, whatever was answered at start-up.
  async restoreSessionsCommand() {
    if (!workspaceFolder()) {
      vscode.window.showWarningMessage('Open a folder before restoring agent sessions.');
      return;
    }
    const r = this.restoreState();
    const manifest = r.offer || this.readRestoreManifest();
    if (!manifest.entries.length) {
      vscode.window.showInformationMessage(this.restoreSetting() === 'off'
        ? 'TmuxAgents: nothing to restore. Sessions are recorded only while tmuxAgents.restoreAfterReboot is "ask" or "auto".'
        : 'TmuxAgents: nothing to restore for this workspace.');
      return;
    }
    r.checked = true;
    await this.restoreSessions();
  },
};
