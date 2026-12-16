'use strict';

// ClaudeTmuxView methods:
// the refresh loop: sizing, ticking and capturing the active pane.
// Installed on the class prototype by ./index.js; `this` is the view provider.

const { cfg, workspaceFolder } = require('../config');
const { tmuxPaneTarget } = require('../util');
const { TMUX_CAPTURE_TIMEOUT_MS, controlClient, tmux } = require('../tmux');
const { normalizedWorkspace } = require('../agents');
const { META_SENTINEL, META_FORMAT, splitFusedCapture, diffFrameLines } = require('../frames');
const { agentSessionInfo } = require('../launch');

// A static screen still gets its cursor/uptime meta refreshed, but not on every
// 80–120ms tick: at most this often unless the frame or the meta changed.
const META_HEARTBEAT_MS = 1000;

module.exports = {
  async setSize(cols, rows) {
    cols = Math.max(20, Math.min(500, cols | 0));
    rows = Math.max(5, Math.min(200, rows | 0));
    if (!cols || !rows) return;
    this.cols = cols;
    this.rows = rows;
    if (this._resizeRunning) {
      this._resizeQueued = true;
      return this._resizePromise;
    }
    this._resizeRunning = true;
    this._resizePromise = (async () => {
      do {
        this._resizeQueued = false;
        const requestedCols = this.cols;
        const requestedRows = this.rows;
        const agent = this.activeAgent;
        const cwd = normalizedWorkspace();
        if (!cwd) break;
        let s = this.cachedReadySession(agent, cwd);
        if (!s) {
          s = await this.sessionNameForInstance(agent);
          const info = await agentSessionInfo(agent, s);
          if (!info.ready) break;
          this.rememberSession(agent, cwd, s, true);
        }
        await tmux(['set-window-option', '-t', tmuxPaneTarget(s), 'window-size', 'manual']);
        await tmux(['resize-window', '-t', tmuxPaneTarget(s), '-x', String(requestedCols), '-y', String(requestedRows)]);
      } while (this._resizeQueued);
    })().finally(() => {
      this._resizeRunning = false;
      this.tick(true);
    });
    return this._resizePromise;
  },

  // Adaptive cadence: run hot while the user is typing or output is streaming,
  // at the configured rate normally, and decay when the pane has been static.
  // When a push source (control mode / pipe tap) reports output itself, the
  // loop is only a slow watchdog for repaints the push signal cannot see.
  nextTickDelay() {
    const base = Math.max(80, cfg().get('refreshMs') || 120);
    const sinceActive = Date.now() - Math.max(this._lastInputAt, this._lastFrameChangeAt);
    if (this._eventSourceLive) return sinceActive < 10000 ? Math.max(base, 500) : 1500;
    if (sinceActive < 2000) return Math.max(80, Math.min(120, base));
    if (sinceActive < 10000) return base;
    return Math.max(400, base);
  },

  startLoop() {
    this.stopLoop();
    const generation = ++this._loopGeneration;
    const schedule = () => {
      if (generation !== this._loopGeneration) return;
      this.timer = setTimeout(async () => {
        this.timer = null;
        try { await this.tick(false); } finally { schedule(); }
      }, this.nextTickDelay());
    };
    schedule();
  },

  stopLoop() {
    this._loopGeneration++;
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
  },

  stopLoops() {
    this.stopLoop();
    if (this.presenceTimer) { clearInterval(this.presenceTimer); this.presenceTimer = null; }
    this.stopIdeLoop();
    if (this._eventTickTimer) { clearTimeout(this._eventTickTimer); this._eventTickTimer = null; }
    this.pipeTap.disarm();
    this._eventSourceLive = false;
    this.resetInputQueues();
  },

  setHistoryMode(agent, enabled) {
    if (!this.hasInstance(agent)) return;
    const state = this.agentState[agent];
    if (state.historyMode === !!enabled) return;
    const limit = Math.max(0, Math.min(5000, cfg().get('scrollbackLines') ?? 1000));
    if (enabled && (limit === 0 || state.alternateOn)) return;
    state.historyMode = !!enabled;
    state.historyPending = !!enabled;
    if (!enabled) this.resetLiveFrame(agent);
    if (agent === this.activeAgent) this.tick(true);
  },

  async tick(force) {
    if (this._tickRunning) {
      this._tickQueued = true;
      this._tickForce = this._tickForce || force;
      return;
    }
    this._tickRunning = true;
    try {
      await this.tickOnce(force);
    } finally {
      this._tickRunning = false;
      if (this._tickQueued) {
        const queuedForce = this._tickForce;
        this._tickQueued = false;
        this._tickForce = false;
        setTimeout(() => this.tick(queuedForce), 0);
      }
    }
  },

  async tickOnce(force) {
    if (!this.view) return;
    const visible = this.view.visible;

    // When hidden, poll slowly just to drive the "unread activity" badge.
    if (!visible) {
      const now = Date.now();
      if (now - this._lastHiddenTickAt < 2000) return;
      this._lastHiddenTickAt = now;
    } else {
      this._lastHiddenTickAt = 0;
    }

    const cwd = workspaceFolder();
    const agent = this.activeAgent;
    if (!cwd) {
      if (visible) this.view.webview.postMessage({ type: 'noWorkspace', agent });
      return;
    }
    const state = this.agentState[agent];
    if (!state) return;
    const cwdNorm = normalizedWorkspace();
    const cachedEntry = this.cachedSessionEntry(agent, cwdNorm);
    const s = cachedEntry ? cachedEntry.name : await this.sessionNameForInstance(agent);
    const configuredScrollback = cfg().get('scrollbackLines');
    const scrollback = Math.trunc(Math.max(0, Math.min(5000, configuredScrollback == null ? 1000 : configuredScrollback)));
    const historyMode = state.historyMode;
    const historyPending = state.historyPending;
    const captureHistory = historyMode && historyPending;
    const captureArgs = ['capture-pane', '-p', '-e'];
    if (captureHistory) captureArgs.push('-S', `-${scrollback}`);
    captureArgs.push('-t', tmuxPaneTarget(s));
    // One process per tick: frame + cursor/size meta, fused and atomic.
    captureArgs.push(';', 'display-message', '-p', '-t', tmuxPaneTarget(s), META_SENTINEL + META_FORMAT);
    const captureStartedAt = Date.now();
    const frame = await tmux(captureArgs, TMUX_CAPTURE_TIMEOUT_MS);
    const latencyMs = Date.now() - captureStartedAt;
    if (agent !== this.activeAgent) return;
    if (state.historyMode !== historyMode || state.historyPending !== historyPending) return;

    // Slow server, not a dead session: keep the last frame and presence as
    // they were. Invalidating here is what used to hide live tabs and flash
    // the launcher whenever several windows hammered one tmux server.
    if (frame.timedOut || frame.transportFailed) return;

    if (!frame.ok) {
      this.invalidateSessionCache(agent);
      state.lastFrame = null;
      state.present = false;
      this.postAgents();
      if (!visible) return;
      this.view.webview.postMessage({ type: 'nosession', agent, name: s, folder: this.instanceCwd(agent) });
      if (!state.sessionsSent) { state.sessionsSent = true; this.pushSessions(agent); }
      return;
    }
    // The presence loop re-verifies readiness every ~900ms; only fall back to a
    // direct check when the cache has nothing fresh for this pane.
    let sessionReady = this.cachedReadySession(agent, cwdNorm) === s;
    if (!sessionReady) {
      sessionReady = (await agentSessionInfo(agent, s)).ready;
      if (sessionReady) this.rememberSession(agent, cwdNorm, s, true);
    }
    if (!sessionReady) {
      state.lastFrame = null;
      this.resetLiveFrame(agent);
      state.present = false;
      this.postAgents();
      if (visible) this.view.webview.postMessage({ type: 'nosession', agent, name: s, folder: this.instanceCwd(agent) });
      if (!state.sessionsSent) { state.sessionsSent = true; this.pushSessions(agent); }
      return;
    }
    state.sessionsSent = false;

    const { frame: frameOut, meta: fusedMeta } = splitFusedCapture(frame.out);
    const frameChanged = frameOut !== state.lastLiveFrame;
    const changed = force || frameChanged;
    state.present = true;
    let delta = null;
    if (captureHistory) {
      state.historyPending = false;
    } else {
      let minorChange = false;
      if (frameChanged) {
        this._lastFrameChangeAt = Date.now();
        const newLines = frameOut.split('\n');
        if (!historyMode && state.lastFrameLines) {
          const changes = diffFrameLines(state.lastFrameLines, newLines, frameOut.length);
          if (changes) {
            minorChange = changes.length <= 2;
            if (visible && !force) delta = { baseSeq: state.frameSeq, seq: state.frameSeq + 1, changes };
          }
        }
        state.frameSeq++;
        state.lastFrameLines = newLines;
      }
      state.lastLiveFrame = frameOut;
      state.lastFrame = frameOut;
      this.updateActivity(agent, frameOut, frameChanged, minorChange);
    }
    const metaChanged = fusedMeta != null && fusedMeta !== state.lastMeta;
    if (fusedMeta != null) state.lastMeta = fusedMeta; // keep the switch cache fresh even when hidden

    if (!visible) {
      if (changed) {
        this.unseen = 1;
        this.updateBadge();
      }
      return;
    }

    let metaText = state.lastMeta;
    if (agent !== this.activeAgent) return;
    const metaParts = metaText.split(',');
    state.historySize = parseInt(metaParts[5], 10) || 0;
    state.alternateOn = metaParts[7] === '1';
    state.mouseAny = metaParts[8] === '1';
    state.mouseSgr = metaParts[9] === '1';
    state.lastName = s;
    // Our own control client rides on the active session; don't count it in
    // the footer's "clients" number.
    if (controlClient.attachedSession === s && metaParts.length >= 7) {
      metaParts[6] = String(Math.max(0, (parseInt(metaParts[6], 10) || 0) - 1));
      metaText = metaParts.join(',');
    }

    // Content travels as changed lines when the change is small, as the full
    // frame otherwise. A static screen still gets a tiny status message (live
    // dot, cursor, uptime) — but not on every tick: unless the frame, the
    // meta or the pane mode moved, at most one heartbeat per META_HEARTBEAT_MS.
    // That is the difference between ~10 and ~1 webview messages per second
    // while you read an idle agent.
    const fullFrame = captureHistory ? frameOut : (!historyMode && changed && !delta ? frameOut : null);
    const now = Date.now();
    const heartbeatDue = now - (state.lastPostAt || 0) >= META_HEARTBEAT_MS;
    if (fullFrame == null && !delta && !metaChanged && !heartbeatDue && state.lastPostedPaneMode === state.paneMode) return;
    state.lastPostAt = now;
    state.lastPostedPaneMode = state.paneMode;
    this.view.webview.postMessage({
      type: 'frame',
      agent,
      frame: fullFrame,
      delta: fullFrame == null ? delta : null,
      seq: state.frameSeq,
      meta: metaText,
      name: s,
      historyMode,
      historyAvailable: state.alternateOn ? 0 : Math.min(state.historySize, scrollback),
      alternateOn: state.alternateOn,
      mouseAny: state.mouseAny,
      mouseSgr: state.mouseSgr,
      latencyMs,
      paneMode: state.paneMode,
    });
  },
};
