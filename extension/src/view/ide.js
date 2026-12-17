'use strict';

// ClaudeTmuxView methods:
// keeping Claude sessions connected to this window's IDE.
// Installed on the class prototype by ./index.js; `this` is the view provider.

const vscode = require('vscode');
const { cfg, workspaceFolder } = require('../config');
const { tmuxPaneTarget, delay } = require('../util');
const { tmux, tmuxInput } = require('../tmux');
const {
  readIdeLocks, lockCoversPath, lockMatchesFolders, probePort, paneConnectedToPort, idePickerOptions,
  claudePromptHasDraft,
} = require('../ide');
const { agentSessionInfo } = require('../launch');

// ---- IDE connection (Claude Code `/ide`) ------------------------------------
//
// The Claude Code IDE extension running in each editor window advertises itself
// with a lock file, ~/.claude/ide/<port>.lock, holding that window's
// workspaceFolders. A `claude` started with `--ide` (or autoConnectIde) connects
// ONCE, at startup, and only if such a lock already covers its cwd. Two
// situations leave an AgentMux session unconnected:
//  - a session launched or resumed while the window was still opening, before
//    the extension wrote its lock (fixed by waiting for the lock before launch);
//  - a session that outlived its IDE: a window reload or editor restart brings
//    the IDE back on a NEW port and the old session never learns of it (fixed by
//    driving `/ide` in that session once it is idle with an empty prompt).
// Whether a session is connected is read from the OS socket table, never
// guessed: the claude process holds an ESTABLISHED TCP socket to the lock's port.

const IDE_LOCK_WAIT_MS = 6000;      // first launch after activation: wait this long for the window's lock
const IDE_POLL_MS = 5000;           // how often the lock directory is re-read
const IDE_SETTLE_MS = 8000;         // grace for a newly seen session to connect by itself
const IDE_TYPING_QUIET_MS = 5000;   // never type /ide within this long of the user's last keystroke
const IDE_GIVE_UP_MS = 30 * 60 * 1000;

module.exports = {
  // ---- IDE connection --------------------------------------------------------
  // See the module notes above readIdeLocks(). Off when the setting is off or
  // the Claude Code extension is not installed in this window — without it
  // there is no IDE to connect to, and nothing here may cost anything.
  ideAutoConnectEnabled() {
    if (cfg().get('ideAutoConnect') === false) return false;
    return !!vscode.extensions?.getExtension?.('anthropic.claude-code');
  },

  windowFolders() {
    return (vscode.workspace.workspaceFolders || []).map((f) => f.uri?.fsPath).filter(Boolean);
  },

  // This window's live IDE lock, or null.
  async ownIdeLock() {
    const folders = this.windowFolders();
    for (const lock of await readIdeLocks()) {
      if (lockMatchesFolders(lock, folders) && await probePort(lock.port)) return lock;
    }
    return null;
  },

  // Waits (only on the first launch after activation, when the window may still
  // be opening) for this window's lock to appear. Every later launch just looks.
  async waitForOwnIde() {
    if (!this.ideAutoConnectEnabled()) return null;
    const budget = this._ide.waited ? 0 : IDE_LOCK_WAIT_MS;
    this._ide.waited = true;
    const deadline = Date.now() + budget;
    for (;;) {
      const lock = await this.ownIdeLock();
      if (lock || Date.now() >= deadline) {
        if (!lock && budget) this.output().appendLine(`[ide] no Claude Code IDE lock for this window after ${budget}ms; launching anyway`);
        return lock;
      }
      await delay(250);
    }
  },

  startIdeLoop() {
    if (this._ide.timer || !this.ideAutoConnectEnabled()) return;
    this._ide.timer = setInterval(() => this.ideTick(), IDE_POLL_MS);
    this.ideTick();
  },

  stopIdeLoop() {
    if (this._ide.timer) { clearInterval(this._ide.timer); this._ide.timer = null; }
  },

  // Why `/ide` cannot be typed into this session right now, or null.
  ideReconnectBlocker(agent, info) {
    const state = this.agentState[agent];
    const queue = this.inputQueues[agent];
    if (!state || !['idle', 'done'].includes(state.status)) return 'busy';
    if (info.paneMode) return 'pane-mode';
    if (Date.now() - this._lastInputAt < IDE_TYPING_QUIET_MS) return 'typing';
    if (this.handoff && ['drafting', 'delivering', 'awaitingAck', 'ackTimeout'].includes(this.handoff.phase)) return 'handoff';
    if (this.arbiter && ['delivering', 'gathering'].includes(this.arbiter.phase)
      && (!Array.isArray(this.arbiter.participants) || this.arbiter.participants.includes(agent))) return 'arbiter';
    if (!queue || queue.suspended || queue.data || queue.inFlight) return 'input';
    return null;
  },

  // Each pass: find this window's IDE; when its port is new, every Claude
  // session must be re-verified against it. A session that is not connected is
  // queued, and `/ide` runs in it the first time it is idle with an empty
  // prompt. Steady state costs one small readdir and one localhost probe.
  async ideTick() {
    const ide = this._ide;
    if (ide.running || !this.view) return;
    ide.running = true;
    try {
      const lock = await this.ownIdeLock();
      if (!lock) { ide.port = null; ide.pending.clear(); return; }
      if (lock.port !== ide.port) {
        ide.port = lock.port;
        ide.checked.clear();
        ide.pending.clear();
      }
      const now = Date.now();
      for (const agent of this.instanceIds()) {
        if (this.instances.get(agent)?.agentType !== 'claude') continue;
        const state = this.agentState[agent];
        if (!state?.present) { ide.checked.delete(agent); ide.pending.delete(agent); continue; }
        const name = this.sessionCache[agent]?.name || this.instances.get(agent)?.tmuxTarget;
        if (!name) continue;
        const info = await agentSessionInfo(agent, name);
        if (!info.ready || !info.panePid) continue;
        // One verification per session incarnation per IDE port.
        const identity = [name, info.serverPid, info.panePid, info.created, info.generation].join(':');
        if (ide.checked.get(agent) === identity) continue;
        let entry = ide.pending.get(agent);
        if (!entry || entry.identity !== identity) {
          // A session met for the first time may be mid-startup and about to
          // connect on its own: give it a moment before judging.
          entry = { identity, since: now, attempts: 0 };
          ide.pending.set(agent, entry);
          continue;
        }
        if (now - entry.since < IDE_SETTLE_MS) continue;
        if (now - entry.since > IDE_GIVE_UP_MS || entry.attempts >= 2) {
          ide.checked.set(agent, identity);
          ide.pending.delete(agent);
          this.output().appendLine(`[ide] gave up reconnecting ${this.instanceLabel(agent)} to ${lock.ideName}:${lock.port}`);
          continue;
        }
        const connected = await paneConnectedToPort(info.panePid, lock.port);
        if (connected === true) {
          ide.checked.set(agent, identity);
          ide.pending.delete(agent);
          continue;
        }
        if (this.ideReconnectBlocker(agent, info)) continue;
        // Two windows covering this folder: the picker order is not ours to
        // guess. The user picks with /ide.
        const cwd = workspaceFolder();
        const candidates = [];
        for (const other of await readIdeLocks()) {
          if (lockCoversPath(other, cwd) && await probePort(other.port)) candidates.push(other);
        }
        if (candidates.length !== 1 || candidates[0].port !== lock.port) {
          ide.checked.set(agent, identity);
          ide.pending.delete(agent);
          const key = `${agent}:${lock.port}`;
          if (!ide.warned.has(key)) {
            ide.warned.add(key);
            this.output().appendLine(`[ide] ${candidates.length} IDEs cover ${cwd}; not choosing one for ${this.instanceLabel(agent)} (use /ide)`);
          }
          continue;
        }
        entry.attempts++;
        const outcome = await this.reconnectIde(agent, name, lock);
        if (outcome === 'draft' || outcome === 'busy') { entry.attempts--; continue; }
        const verified = outcome === 'sent' ? await paneConnectedToPort(info.panePid, lock.port) : null;
        this.output().appendLine(`[ide] ${this.instanceLabel(agent)} → ${lock.ideName}:${lock.port}: ${outcome}${verified === null ? '' : verified ? ' (connected)' : ' (not connected)'}`);
        if (outcome === 'already' || verified === true || (outcome === 'sent' && verified === null)) {
          ide.checked.set(agent, identity);
          ide.pending.delete(agent);
          if (outcome === 'sent') vscode.window.setStatusBarMessage?.(`AgentMux: ${this.instanceLabel(agent)} reconnected to ${lock.ideName}`, 4000);
        }
      }
    } catch (error) {
      this.output().appendLine(`[ide] check failed: ${error?.message || error}`);
    } finally {
      ide.running = false;
    }
  },

  // Types `/ide`, moves the picker's highlight onto this IDE and confirms it —
  // only when exactly one option is this IDE and it is not already the current
  // choice (✔ marks the current one, `None` included). Anything unexpected is
  // cancelled with Escape. Sidebar input is held meanwhile so no keystroke can
  // land inside the picker.
  async reconnectIde(agent, name, lock) {
    return this.withInputSuspended(agent, async () => {
      const pane = tmuxPaneTarget(name);
      const screen = async (escapes = false) => {
        const r = await tmux(['capture-pane', '-p', ...(escapes ? ['-e'] : []), '-t', pane]);
        return r.ok ? r.out : null;
      };
      const key = async (k) => (await tmuxInput(['send-keys', '-t', pane, k])).ok;
      const readPicker = async () => {
        for (let i = 0; i < 15; i++) {
          await delay(200);
          const options = idePickerOptions(await screen());
          if (options) return options;
        }
        return null;
      };
      const before = await screen(true);
      if (before == null) return 'capture-failed';
      if (claudePromptHasDraft(before)) return 'draft';
      if (!['idle', 'done'].includes(this.agentState[agent]?.status)) return 'busy';
      if (!(await tmuxInput(['send-keys', '-t', pane, '-l', '/ide'])).ok) return 'send-failed';
      // Let the slash-command menu settle so Enter runs /ide itself.
      await delay(400);
      if (!await key('Enter')) return 'send-failed';
      let options = await readPicker();
      if (!options) return 'no-picker';
      // An Escape that lands while the picker is still mounting can be lost:
      // confirm it closed, once.
      const cancel = async (outcome) => {
        await key('Escape');
        await delay(300);
        if (idePickerOptions(await screen())) { await key('Escape'); await delay(300); }
        return outcome;
      };
      const targets = options.map((o, i) => (o.label === lock.ideName ? i : -1)).filter((i) => i >= 0);
      if (targets.length !== 1) return cancel('unexpected-picker');
      const target = targets[0];
      if (options[target].current) return cancel('already');
      let selected = options.findIndex((o) => o.selected);
      if (selected < 0) return cancel('unexpected-picker');
      for (let moves = 0; selected !== target && moves < 6; moves++) {
        if (!await key(target < selected ? 'Up' : 'Down')) return cancel('send-failed');
        await delay(150);
        options = idePickerOptions(await screen());
        if (!options) return 'no-picker';
        selected = options.findIndex((o) => o.selected);
      }
      if (selected !== target || options[target]?.label !== lock.ideName) return cancel('unexpected-picker');
      if (!await key('Enter')) return 'send-failed';
      await delay(1500);
      return 'sent';
    });
  },
};
