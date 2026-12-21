'use strict';

// ClaudeTmuxView methods:
// the input pump, prompt history, image paste, drops and file links.
// Installed on the class prototype by ./index.js; `this` is the view provider.

const vscode = require('vscode');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { cfg, workspaceFolder } = require('../config');
const { tmuxPaneTarget, hasSymlinkSegment, writeFileNoFollow, privateRuntimeDir } = require('../util');
const { tmuxInput } = require('../tmux');
const { agentSpec, normalizedWorkspace } = require('../agents');
const { formatTerminalPath, uriToHostPath } = require('../sessions');
const { agentSessionInfo } = require('../launch');

// Paste payloads travel as one tmux argv string; Linux caps a single argument
// at 128 KiB (MAX_ARG_STRLEN), so larger pastes are refused with a reason
// rather than failing deep inside tmux with E2BIG.
const PASTE_MAX_BYTES = 100 * 1024;
// Clipboard/dragged images are written to a transient file on the tmux host
// (works over Remote-SSH too) and their path is bracketed-pasted into the pane.
const IMAGE_PASTE_MAX_BYTES = 10 * 1024 * 1024;
const IMAGE_MIME_EXT = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/bmp': 'bmp',
  'image/tiff': 'tiff',
  'image/svg+xml': 'svg',
};

// ---- the side-bar view -----------------------------------------------------

const HEX_BYTE_TABLE = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'));

module.exports = {
  queueInput(agent, data, immediate = false, system = false, forcePaste = false) {
    if (!this.hasInstance(agent) || !data) return Promise.resolve();
    const queue = this.inputQueues[agent];
    if (!system && this.handoff && ['drafting', 'delivering', 'awaitingAck', 'ackTimeout'].includes(this.handoff.phase)) {
      if (this.view) this.view.webview.postMessage({ type: 'inputSuspended', agent, reason: 'handoff' });
      return Promise.resolve(false);
    }
    if (!system && this.arbiter && ['delivering', 'gathering'].includes(this.arbiter.phase)
      && (!Array.isArray(this.arbiter.participants) || this.arbiter.participants.includes(agent))) {
      if (this.view) this.view.webview.postMessage({ type: 'inputSuspended', agent, reason: 'arbiter' });
      return Promise.resolve(false);
    }
    if (queue.suspended && !system) {
      if (this.view) this.view.webview.postMessage({ type: 'inputSuspended', agent });
      return Promise.resolve(false);
    }
    if (!system && this.writerAgent && agent !== this.writerAgent) {
      if (this.view) this.view.webview.postMessage({ type: 'inputLocked', agent, writerAgent: this.writerAgent });
      return Promise.resolve(false);
    }
    const cwd = normalizedWorkspace();
    if (!cwd) return Promise.resolve(false);
    if (!system) {
      this._lastInputAt = Date.now();
      this.recordPromptInput(agent, data);
    }
    if (queue.data && queue.cwd !== cwd) {
      if (queue.timer) clearTimeout(queue.timer);
      // Workspace switched with keystrokes still debounced in the queue: the
      // bytes belong to the old session and can never be delivered to the new
      // one — say so instead of dropping silently.
      const droppedBytes = Buffer.byteLength(queue.data, 'utf8');
      queue.data = '';
      queue.paste = false;
      queue.timer = null;
      if (!system && droppedBytes > 0) this.reportInputIssue(agent, { reason: 'workspace', failedBytes: droppedBytes });
    }
    queue.cwd = cwd;
    queue.data += data;
    queue.paste = queue.paste || !!forcePaste || (immediate && (data.length > 256 || data.includes('\n')));
    if (data.includes('\r')) {
      const state = this.agentState[agent];
      state.lastActivity = Date.now();
      this.setAgentStatus(agent, 'working');
      this.armStallWatchdog(agent);
    }
    if (queue.timer) clearTimeout(queue.timer);
    if (immediate || queue.data.length >= 2048) return this.flushInput(agent);
    queue.timer = setTimeout(() => this.flushInput(agent), 12);
    return queue.chain;
  },

  // ---- prompt recall ---------------------------------------------------------
  // Reconstruct submitted prompt lines from the keystroke stream. O(1) string
  // work per event; any escape sequence or bulk paste bails the current line
  // (storing a wrong guess is worse than storing nothing).
  recordPromptInput(agent, data) {
    if (cfg().get('promptHistory') === false) return;
    // Free-mode mirrors can attach to arbitrary shells (sudo/ssh/prompts); do
    // not persist keystrokes from them into workspaceState.
    if (agentSpec(agent)?.attachSession) return;
    const state = this.agentState[agent];
    if (data.includes('\x1b') || data.length > 200) {
      state.promptLine = null;
      return;
    }
    let line = state.promptLine;
    for (let i = 0; i < data.length; i++) {
      const ch = data[i];
      if (ch === '\r' || ch === '\n') {
        if (line != null) this.commitPrompt(line);
        line = '';
      } else if (ch === '\x7f' || ch === '\b') {
        if (line != null) line = line.slice(0, -1);
      } else if (ch >= ' ') {
        if (line != null && line.length < 2000) line += ch;
      } else {
        line = null; // other control byte: the TUI is editing, stop guessing
      }
    }
    state.promptLine = line;
  },

  commitPrompt(line) {
    // Honour the shell HISTCONTROL=ignorespace convention for sensitive lines.
    if (line.startsWith(' ')) return;
    const trimmed = line.trim();
    if (trimmed.length < 3) return;
    const key = 'claudeTmux.promptHistory';
    const history = this.context.workspaceState.get(key) || [];
    if (history[history.length - 1] === trimmed) return;
    history.push(trimmed);
    if (history.length > 50) history.splice(0, history.length - 50);
    this.context.workspaceState.update(key, history);
  },

  postPromptHistory() {
    if (!this.view) return;
    const history = this.context.workspaceState.get('claudeTmux.promptHistory') || [];
    this.view.webview.postMessage({ type: 'promptHistory', list: history.slice().reverse() });
  },

  clearPromptHistory() {
    this.context.workspaceState.update('claudeTmux.promptHistory', []);
    vscode.window.showInformationMessage('AgentMux prompt history cleared for this workspace.');
  },

  // ---- image paste & drag-and-drop -------------------------------------------
  // Saves clipboard or dropped images onto the tmux host (inside the gitignored
  // .claude/agentmux/ directory so sandboxed CLIs and Remote-SSH hosts can read
  // them, falling back to os.tmpdir()) and bracketed-pastes the file path into
  // the active agent pane so Claude Code, Codex, OpenCode, etc. attach it.
  async handlePasteImage(message) {
    const agent = message?.agent || this.activeAgent;
    if (!this.hasInstance(agent)) return { ok: false, reason: 'unknown-agent' };
    if (this.handoff && ['drafting', 'delivering', 'awaitingAck', 'ackTimeout'].includes(this.handoff.phase)) {
      if (this.view) this.view.webview.postMessage({ type: 'inputSuspended', agent, reason: 'handoff' });
      return { ok: false, reason: 'handoff' };
    }
    if (this.arbiter && ['delivering', 'gathering'].includes(this.arbiter.phase)
      && (!Array.isArray(this.arbiter.participants) || this.arbiter.participants.includes(agent))) {
      if (this.view) this.view.webview.postMessage({ type: 'inputSuspended', agent, reason: 'arbiter' });
      return { ok: false, reason: 'arbiter' };
    }
    if (this.writerAgent && agent !== this.writerAgent) {
      if (this.view) this.view.webview.postMessage({ type: 'inputLocked', agent, writerAgent: this.writerAgent });
      return { ok: false, reason: 'pair-locked' };
    }
    const mime = String(message?.mime || '').toLowerCase().split(';')[0].trim();
    const ext = IMAGE_MIME_EXT[mime];
    if (!ext) {
      if (this.view) this.view.webview.postMessage({ type: 'inputError', agent, reason: 'unsupported-image' });
      return { ok: false, reason: 'unsupported-image' };
    }
    const raw = typeof message?.data === 'string' ? message.data : '';
    const b64 = raw.startsWith('data:') ? raw.slice(raw.indexOf(',') + 1) : raw;
    if (!b64) return { ok: false, reason: 'empty' };
    // Quick pre-check before allocating a large Buffer (~4/3 base64 expansion).
    if (b64.length > Math.ceil((IMAGE_PASTE_MAX_BYTES * 4) / 3) + 16) {
      if (this.view) this.view.webview.postMessage({ type: 'inputError', agent, reason: 'image-too-large' });
      return { ok: false, reason: 'image-too-large' };
    }
    const buf = Buffer.from(b64, 'base64');
    if (!buf.length) return { ok: false, reason: 'empty' };
    if (buf.length > IMAGE_PASTE_MAX_BYTES) {
      if (this.view) this.view.webview.postMessage({ type: 'inputError', agent, reason: 'image-too-large' });
      return { ok: false, reason: 'image-too-large' };
    }
    let dir = null;
    try {
      dir = this.eventLog.ensureDir();
    } catch { dir = null; }
    if (!dir) dir = privateRuntimeDir();
    const fileName = `paste-${Date.now()}-${crypto.randomBytes(3).toString('hex')}.${ext}`;
    const filePath = path.join(dir, fileName);
    try {
      const ws = workspaceFolder();
      if (ws && dir.startsWith(ws) && hasSymlinkSegment(filePath, ws)) {
        throw new Error('symlink path refused');
      }
      await writeFileNoFollow(filePath, buf, { mode: 0o600 });
    } catch {
      if (this.view) this.view.webview.postMessage({ type: 'inputError', agent, reason: 'image-write' });
      return { ok: false, reason: 'image-write' };
    }
    const delivered = await this.queueInput(agent, formatTerminalPath(filePath) + ' ', true, false, true);
    if (delivered === false) return { ok: false, reason: 'not-delivered', path: filePath };
    if (this.view) this.view.webview.postMessage({ type: 'imagePasted', agent, name: fileName, path: filePath });
    return { ok: true, path: filePath };
  },

  async handleDropUris(message) {
    const agent = message?.agent || this.activeAgent;
    if (!this.hasInstance(agent)) return { ok: false, reason: 'unknown-agent' };
    const uris = Array.isArray(message?.uris) ? message.uris : [];
    const paths = uris.map(uriToHostPath).filter(Boolean).slice(0, 12);
    if (!paths.length) return { ok: false, reason: 'empty' };
    const payload = paths.map(formatTerminalPath).join(' ') + ' ';
    const delivered = await this.queueInput(agent, payload, true, false, true);
    if (delivered === false) return { ok: false, reason: 'not-delivered' };
    if (this.view) {
      this.view.webview.postMessage({
        type: 'imagePasted',
        agent,
        name: paths.length === 1 ? path.basename(paths[0]) : `${paths.length} files`,
        path: paths[0],
      });
    }
    return { ok: true, paths };
  },

  // ---- clickable paths -------------------------------------------------------
  async openFileFromMirror(message) {
    const cwd = workspaceFolder();
    if (!cwd || typeof message.path !== 'string' || !message.path || message.path.length > 1024) return;
    const raw = message.path.replace(/^\.\//, '');
    // A relative path on an agent's screen is relative to where that agent
    // runs: its own subfolder first, then the workspace root.
    const bases = [...new Set([this.instanceCwd(this.activeAgent), cwd])];
    let target = raw;
    let exists = false;
    for (const base of path.isAbsolute(raw) ? [''] : bases) {
      target = base ? path.join(base, raw) : raw;
      try { exists = (await fs.promises.stat(target)).isFile(); } catch { exists = false; }
      if (exists) break;
    }
    if (!exists) {
      const base = path.basename(raw);
      const found = await vscode.workspace.findFiles(`**/${base}`, '**/node_modules/**', 2);
      if (found.length !== 1) return; // missing or ambiguous: do nothing rather than guess
      target = found[0].fsPath;
    }
    try {
      const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(target));
      const editor = await vscode.window.showTextDocument(doc, { preview: true });
      const line = Math.min(Math.max(0, (parseInt(message.line, 10) || 1) - 1), doc.lineCount - 1);
      const col = Math.max(0, (parseInt(message.col, 10) || 1) - 1);
      const pos = new vscode.Position(line, col);
      editor.selection = new vscode.Selection(pos, pos);
      editor.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenter);
    } catch { /* binary or unreadable file: ignore */ }
  },

  flushInput(agent) {
    const queue = this.inputQueues[agent];
    if (queue.timer) { clearTimeout(queue.timer); queue.timer = null; }
    if (!queue.data || queue.inFlight) return queue.chain;
    // No external watchdog mutating inFlight/data here: every tmux call below
    // is time-bounded (tmuxExecFile timeout / control-client watchdog), so this
    // block always settles. A timer clearing flags from the outside would race
    // with a late-resolving send and let two flushes interleave on one pane.
    queue.inFlight = true;
    queue.chain = (async () => {
      while (queue.data) {
        const data = queue.data;
        const cwd = queue.cwd;
        const paste = queue.paste;
        queue.data = '';
        queue.cwd = null;
        queue.paste = false;
        const result = await this.sendInputData(agent, data, cwd, paste);
        if (!result.ok) {
          // A timeout or a dead transport means delivery is UNKNOWN, and
          // unknown is not "not delivered": the tmux client hands its command
          // to the server the moment it connects, so a server that answers
          // late still runs the send-keys after the client was killed.
          // Replaying the bytes would then type them twice — and a replayed
          // Enter submits whatever sits in the agent's prompt. So failed input
          // is reported with its reason and never re-sent (see the transport
          // rules at the top of this file); the user retypes what the hint
          // says was lost.
          const pendingBytes = Buffer.byteLength(queue.data, 'utf8');
          queue.data = '';
          queue.cwd = null;
          queue.paste = false;
          this.reportInputIssue(agent, {
            reason: result.reason || 'tmux',
            failedBytes: Buffer.byteLength(result.unsent || data, 'utf8'), pendingBytes,
          });
          return false;
        }
        this.noteInputSuccess(agent);
      }
      return true;
    })().finally(() => { queue.inFlight = false; });
    return queue.chain;
  },

  // Failed input is reported three ways — the hint line, the ledger (Timeline)
  // and the Output channel — with the reason ('timeout', 'transport',
  // 'no-session', 'workspace', 'tmux') so a bug report says which branch failed.
  reportInputIssue(agent, { reason, failedBytes = 0, pendingBytes = 0 }) {
    const state = this.agentState[agent];
    state.inputErrorCount = (state.inputErrorCount || 0) + 1;
    const count = state.inputErrorCount;
    if (this.view) this.view.webview.postMessage({
      type: 'inputError', agent, reason, failedBytes, pendingBytes, pendingDiscarded: pendingBytes > 0,
    });
    this.eventLog.append({ type: 'input-discarded', agent, reason, failedBytes, pendingBytes });
    // Throttled so a sustained outage logs the first failure and then one line in ten.
    if (count === 1 || count % 10 === 0) {
      const label = this.instanceLabel(agent);
      this.output().appendLine(
        `[${new Date().toLocaleTimeString()}] AgentMux: input to ${label} not delivered (${reason}): `
        + `${failedBytes} bytes discarded${pendingBytes ? `, ${pendingBytes} pending discarded` : ''} (#${count}).`
      );
    }
  },

  noteInputSuccess(agent) {
    const state = this.agentState[agent];
    if (state) state.inputErrorCount = 0;
  },

  // Text queued for a pane that no longer exists must never fire into whatever
  // reuses the session name next: drop it when the pane is destroyed.
  dropQueuedInput(agent) {
    const queue = this.inputQueues[agent];
    if (!queue) return;
    if (queue.timer) { clearTimeout(queue.timer); queue.timer = null; }
    queue.data = '';
    queue.cwd = null;
    queue.paste = false;
  },

  // Delivery result: { ok, transient, reason, unsent }. transient means "the
  // bytes may or may not have reached the pane" (timeout, dead transport);
  // unsent is the suffix that was definitely never handed to tmux, for the
  // report. Nothing is ever replayed either way (see flushInput).
  async sendInputData(agent, data, cwd = normalizedWorkspace(), paste = false) {
    if (!cwd || normalizedWorkspace() !== cwd) return { ok: false, reason: 'workspace' };
    // Hot path: reuse the session identity the presence loop verified moments
    // ago, so a keystroke flush costs one tmux process instead of four. When
    // the cache is cold, a recent presence-verified name is re-verified with a
    // single probe (cheaper than the full disambiguation) but never trusted
    // blindly — a pane recycled under the same name by another project must
    // never receive these keystrokes.
    let s = this.cachedReadySession(agent, cwd);
    if (!s) {
      const lastName = this.agentState[agent]?.present ? this.agentState[agent]?.lastName : null;
      if (lastName) {
        const verify = await agentSessionInfo(agent, lastName);
        if (verify.transient) return { ok: false, transient: true, reason: 'timeout', unsent: data };
        if (verify.ready) {
          s = lastName;
          this.rememberSession(agent, cwd, s, true);
        }
      }
      if (!s) {
        s = await this.sessionNameForInstance(agent);
        const info = await agentSessionInfo(agent, s);
        if (info.transient) return { ok: false, transient: true, reason: 'timeout', unsent: data };
        if (!s || !info.ready) {
          this.invalidateSessionCache(agent);
          return { ok: false, reason: 'no-session' };
        }
        this.rememberSession(agent, cwd, s, true);
      }
    }
    const left = await this.leavePaneMode(agent, s);
    if (!left.ok) return { ok: false, transient: true, reason: 'timeout', unsent: data };
    const fail = (reason, unsent, invalidate = true) => {
      if (invalidate) this.invalidateSessionCache(agent);
      const transient = reason === 'timeout' || reason === 'transport';
      return { ok: false, transient, reason, unsent: transient ? unsent : undefined };
    };
    const classify = (result) => {
      if (result.ok) return null;
      if (result.timedOut || result.transportFailed) return 'timeout';
      return 'tmux';
    };
    const bytes = Buffer.from(data, 'utf8');
    if (paste && bytes.length > PASTE_MAX_BYTES) return fail('too-large', data, false);
    if (paste && !data.includes('\0')) {
      const bufferName = `claude-tmux-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
      const loaded = await tmuxInput(['set-buffer', '-b', bufferName, '--', data]);
      const loadedErr = classify(loaded);
      if (loadedErr) return fail(loadedErr === 'timeout' ? 'timeout' : 'tmux', data);
      const pasted = await tmuxInput(['paste-buffer', '-dpr', '-b', bufferName, '-t', tmuxPaneTarget(s)]);
      const pastedErr = classify(pasted);
      if (pastedErr) {
        await tmuxInput(['delete-buffer', '-b', bufferName]);
        return fail(pastedErr === 'timeout' ? 'timeout' : 'tmux', data);
      }
      this.tick(false);
      return { ok: true };
    }
    let sentBytes = 0;
    for (let start = 0; start < bytes.length; start += 1024) {
      const chunk = bytes.subarray(start, start + 1024);
      const hex = new Array(chunk.length);
      for (let i = 0; i < chunk.length; i++) hex[i] = HEX_BYTE_TABLE[chunk[i]];
      const sent = await tmuxInput(['send-keys', '-t', tmuxPaneTarget(s), '-H', ...hex]);
      const err = classify(sent);
      if (err) {
        sentBytes = start;
        // Backtrack to a UTF-8 boundary so the preserved suffix decodes
        // cleanly (the sent prefix may end mid-character; that one char can
        // render oddly in the pane, which beats losing the whole suffix).
        while (sentBytes > 0 && (bytes[sentBytes] & 0xC0) === 0x80) sentBytes--;
        return fail(err === 'timeout' ? 'timeout' : 'tmux', bytes.subarray(sentBytes).toString('utf8'));
      }
    }
    this.tick(false);
    return { ok: true };
  },

  // copy-mode (and its view-mode twin) eats every key send-keys delivers —
  // typing "hello" scrolls and selects instead of reaching the agent, and
  // capture-pane never shows it. The presence probe reports the mode; when it
  // does, cancel it before the keys go in. Only these modes take -X commands,
  // and a stale flag costs one harmless "not in a mode" reply; anything else
  // (clock, tree) ends on its own with the first key.
  // Runs only while a mode is reported, so the ordinary keystroke path stays
  // one tmux command. Returns { ok }: a hard "not in a mode" error still means
  // "proceed" (best effort), while a timeout means "unknown" and the caller
  // must preserve the keys instead of typing into a possibly-modal pane.
  async leavePaneMode(agent, name) {
    const state = this.agentState[agent];
    if (!state || !state.paneMode) return { ok: true };
    const mode = state.paneMode;
    if (!['copy-mode', 'view-mode'].includes(mode)) {
      state.paneMode = '';
      return { ok: true };
    }
    const cancelled = await tmuxInput(['send-keys', '-t', tmuxPaneTarget(name), '-X', 'cancel']);
    if (cancelled.timedOut || cancelled.transportFailed) return { ok: false };
    state.paneMode = ''; // one cancel per reported mode: a repeat would only error
    return { ok: true };
  },

  async withInputSuspended(agent, action, requireFlush = false) {
    const queue = this.inputQueues[agent];
    // Depth-counted so overlapping suspends can't re-enable input early, and
    // watchdog-released so a wedged tmux call inside `action` can never leave
    // typing silently swallowed forever.
    queue.suspendDepth = (queue.suspendDepth || 0) + 1;
    queue.suspended = true;
    if (queue.timer) clearTimeout(queue.timer);
    queue.timer = null;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      queue.suspendDepth = Math.max(0, (queue.suspendDepth || 1) - 1);
      if (queue.suspendDepth === 0) queue.suspended = false;
    };
    const watchdog = setTimeout(release, 20000);
    try {
      this.flushInput(agent);
      const flushed = await queue.chain;
      if (requireFlush && flushed === false) return false;
      return await action();
    } finally {
      clearTimeout(watchdog);
      release();
    }
  },

  resetInputQueues() {
    for (const queue of Object.values(this.inputQueues)) {
      if (queue.timer) clearTimeout(queue.timer);
      queue.data = '';
      queue.cwd = null;
      queue.paste = false;
      queue.timer = null;
      queue.suspended = true;
    }
    this.inputQueues = {};
    for (const id of this.instanceIds()) this.inputQueues[id] = this.newInputQueue();
  },
};
