'use strict';

// ClaudeTmuxView methods:
// the presence loop and tmux push notifications.
// Installed on the class prototype by ./index.js; `this` is the view provider.

const vscode = require('vscode');
const os = require('os');
const path = require('path');
const { cfg, workspaceFolder } = require('../config');
const { normalizedPath, tmuxSessionTarget, tmuxPaneTarget } = require('../util');
const { controlClient, transportMode, tmux } = require('../tmux');
const { getProjectDir, listSessions } = require('../history');
const { AGENT_IDS, agentTypeOf, agentSpec, normalizedWorkspace } = require('../agents');
const { sessionName } = require('../sessions');
const { META_SENTINEL, META_FORMAT, splitFusedCapture } = require('../frames');
const { paneLooksLikeAgent, agentSessionInfo } = require('../launch');
const { resolveAgyPaneTitle } = require('../limits');

module.exports = {
  startPresenceLoop() {
    if (this.presenceTimer) clearInterval(this.presenceTimer);
    this.presenceTimer = setInterval(() => this.pollPresence(false), 900);
  },

  async pollPresence(force) {
    if (this._presenceRunning || !this.view) return;
    if (!force && !this.view.visible) {
      this._presenceHiddenSkips = (this._presenceHiddenSkips + 1) % 3;
      if (this._presenceHiddenSkips !== 0) return;
    } else {
      this._presenceHiddenSkips = 0;
    }
    this._presenceRunning = true;
    let changed = false;
    try {
      if (!workspaceFolder()) {
        for (const state of Object.values(this.agentState)) state.present = false;
        this.postAgents();
        return;
      }
      const cwd = normalizedWorkspace();
      // Discover pre-existing or externally launched multi-instance sessions on
      // forced polls (startup, start/kill, visibility reveal) and periodically.
      this._discoverTick = (this._discoverTick || 0) + 1;
      if (force || this._discoverTick === 1 || this._discoverTick % 5 === 0) {
        if (await this.discoverWorkspaceSessions()) changed = true;
      }
      const agentList = this.instanceIds();
      const sessionInfos = await Promise.all(agentList.map(async (agent) => {
        const cached = this.sessionCache[agent];
        const inst = this.instances.get(agent);
        const name = cached?.cwd === cwd
          ? cached.name
          : (inst?.tmuxTarget || await this.sessionNameForInstance(agent));
        const info = await agentSessionInfo(agent, name);
        return { agent, name, info };
      }));
      const hostname = os.hostname();
      const hooksOn = cfg().get('stateHooks') !== false;
      const telemetryOn = cfg().get('telemetry') !== false;
      const stopped = [];
      const autoKill = [];
      const deadExtra = [];
      // Per-agent follow-up (transcript tail, background capture) touches only
      // that agent's state, so it runs concurrently: N agents used to mean N
      // sequential tmux round-trips on top of the active tick, every 900ms.
      await Promise.all(sessionInfos.map(async ({ agent, name, info }) => {
        const state = this.agentState[agent];
        if (!state) return;
        // The server was too slow to answer: keep everything as it was and let
        // the next pass re-verify. Marking the session absent here is what used
        // to flash "no session" overlays and drop tabs under multi-window load.
        if (info.transient) return;
        this.rememberSession(agent, cwd, name, info.ready);
        const present = info.ready;
        if (info.hookSessionId) state.hookSessionId = info.hookSessionId;
        // The pane title came free with the presence read. Hosts that never set
        // one leave it at the machine name, which is noise, not a summary.
        let paneTitle = present && info.title && info.title !== hostname ? info.title.slice(0, 120) : '';
        if (!paneTitle && present && info.panePid
          && (agentTypeOf(agent) === 'antigravity' || paneLooksLikeAgent('antigravity', info.command))) {
          paneTitle = await resolveAgyPaneTitle(info.panePid);
        }
        if (paneTitle !== state.paneTitle) { state.paneTitle = paneTitle; changed = true; }
        const paneMode = present ? (info.paneMode || '') : '';
        if (paneMode !== state.paneMode) { state.paneMode = paneMode; changed = true; }
        if (present && info.hookState && hooksOn) {
          this.applyHookState(agent, info.hookState, info.hookTool);
        } else if (present) {
          this.applyTitleState(agent);
        }
        if (state.present !== present) {
          const wasPresent = state.present;
          state.present = present;
          state.lastFrame = null;
          this.resetLiveFrame(agent);
          state.historyMode = false;
          state.historyPending = false;
          changed = true;
          if (!present) this.setAgentStatus(agent, 'idle');
          if (wasPresent && !present) {
            this.eventLog.append({ type: 'session', agent, action: 'stopped' });
            const inst = this.instances.get(agent);
            const canKill = Boolean(info.exists && info.shell && !agentSpec(agent)?.attachSession);
            const entry = {
              agent,
              session: name,
              canKill,
              label: this.instanceLabel(agent),
              targetType: inst?.agentType || agentTypeOf(agent) || agent,
              folder: inst?.cwd ? path.join(workspaceFolder(), this.instanceSubdir(agent)) : null,
            };
            if (canKill && cfg().get('killOnExit')) autoKill.push(entry);
            stopped.push(entry);
          } else if (present) {
            this.eventLog.append({ type: 'session', agent, action: 'detected' });
          }
        }
        if (!present) {
          const inst = this.instances.get(agent);
          // A tab being restored has no session yet for a moment: it is not dead.
          if (inst && inst.id !== inst.agentType && !info.exists && !this.restoreHolds(agent)) deadExtra.push(agent);
          return;
        }
        const now = Date.now();
        const backgroundDue = state.status === 'working' || now - state.backgroundPollAt >= 1800;
        const captureBackground = this.view.visible && agent !== this.activeAgent && backgroundDue;
        if (captureBackground) state.backgroundPollAt = now;
        // Transcripts are filed under the folder the agent runs in, which for
        // a subfolder session is not the workspace root.
        const ownCwd = this.instances.get(agent)?.cwd;
        const [stats, tail] = await Promise.all([
          telemetryOn ? this.tails[agent].poll(ownCwd ? normalizedPath(ownCwd) : cwd, state.hookSessionId || '') : null,
          captureBackground ? tmux([
            'capture-pane', '-p', '-e', '-t', tmuxPaneTarget(name),
            ';', 'display-message', '-p', '-t', tmuxPaneTarget(name), META_SENTINEL + META_FORMAT,
          ]) : null,
        ]);
        if (telemetryOn) {
          state.telemetry = stats;
          const sig = stats ? `${stats.turns}|${stats.inTokens}|${stats.outTokens}|${stats.lastTool}|${stats.model}` : '';
          if (sig !== state._telemetrySig) { state._telemetrySig = sig; changed = true; }
        }
        if (tail && tail.ok && state.present) {
          const { frame: bgFrame, meta: bgMeta } = splitFusedCapture(tail.out);
          const frameChanged = bgFrame !== state.backgroundFrame;
          state.backgroundFrame = bgFrame;
          this.updateActivity(agent, bgFrame, frameChanged);
          // This capture is already paid for — ship it, with its cursor meta,
          // to the webview's tab cache so switching paints an at-most-
          // seconds-old frame with a correctly placed cursor instantly.
          state.lastFrame = bgFrame;
          if (bgMeta != null) state.lastMeta = bgMeta;
          if (frameChanged && this.view?.visible && agent !== this.activeAgent) {
            this.view.webview.postMessage({ type: 'bgFrame', agent, frame: bgFrame, meta: bgMeta, name });
          }
        }
      }));
      for (const entry of autoKill) {
        if (await this.killStoppedSession(entry.agent, entry.session, { auto: true })) {
          entry.canKill = false;
          changed = true;
        }
      }
      if (stopped.length) this.notifyStopped(stopped);
      for (const extraId of deadExtra) {
        if (this.removeExtraInstance(extraId)) changed = true;
      }

      if (this.writerAgent && !this.agentState[this.writerAgent]?.present) {
        this.writerAgent = null;
        this.context.workspaceState.update('claudeTmux.pairWriter', undefined);
        changed = true;
      }

      if (this.lastCompletedHandoff) {
        const { source, target } = this.lastCompletedHandoff;
        if (!this.agentState[source]?.present || !this.agentState[target]?.present) {
          this.lastCompletedHandoff = null;
          changed = true;
        }
      }

      if (!this.agentState[this.activeAgent]?.present) {
        const fallback = this.presentAgents()[0] || (this.hasInstance(this.activeAgent) ? null : (AGENT_IDS[0] || 'claude'));
        if (fallback && fallback !== this.activeAgent) {
          this.activeAgent = fallback;
          this.context.workspaceState.update('claudeTmux.activeAgent', fallback);
          this.postActiveAgent();
          changed = true;
        }
      }
      if (force || changed) this.postAgents();
      if (changed && this.agentState[this.activeAgent]?.present) this.tick(true);
      // Background checks piggyback on this loop's visibility gating: an
      // adoption flag or a fresh usage snapshot only matters to a viewer that
      // can see it. Each is fire-and-forget on its own slow timer.
      if (this.view.visible) {
        const now = Date.now();
        if (now - (this._adoptCheckedAt || 0) > 15000) {
          this._adoptCheckedAt = now;
          this.adoptFlaggedSessions();
        }
        if (now - (this._limitsPolledAt || 0) > 60000) {
          this._limitsPolledAt = now;
          this.pollLimits();
        }
        if (now - (this._othersPolledAt || 0) > 5000) {
          this._othersPolledAt = now;
          this.pollOtherAgents();
        }
      }
      await this.syncRestoreManifest();
      await this.ensureEventSources();
    } finally {
      this._presenceRunning = false;
    }
  },

  // One toast per presence pass, not one per agent: a tmux server going away
  // takes every session with it, and seven "stopped" notifications stacked on
  // top of each other say less than one line that names them all.
  notifyStopped(entries) {
    const normalized = entries.map((e) => (typeof e === 'string'
      ? {
        agent: e,
        session: null,
        canKill: false,
        label: this.instanceLabel(e),
        targetType: this.instances.get(e)?.agentType || agentTypeOf(e) || e,
        folder: this.instances.get(e)?.cwd ? path.join(workspaceFolder(), this.instanceSubdir(e)) : null,
      }
      : e));
    const labels = normalized.map((e) => e.label);
    if (normalized.length === 1) {
      const { agent, session, canKill, targetType, folder } = normalized[0];
      const buttons = canKill && session ? ['Start again', 'Kill session'] : ['Start again'];
      vscode.window.showInformationMessage(`${labels[0]} stopped in this workspace.`, ...buttons)
        .then((choice) => {
          if (choice === 'Start again') this.startNewSession(targetType, folder);
          else if (choice === 'Kill session') this.killStoppedSession(agent, session);
        });
      return;
    }
    vscode.window.showInformationMessage(
      `${labels.length} agents stopped in this workspace: ${labels.join(', ')}.`, 'Manage sessions…'
    ).then((choice) => { if (choice) vscode.commands.executeCommand('claudeTmux.killPick'); });
  },

  // ---- push-driven refresh (control-mode subscriptions or pipe tap) ---------

  onControlNotification(line) {
    if (!line.startsWith('%subscription-changed ')) return;
    const name = line.split(' ')[1] || '';
    if (!name.startsWith('agentmux-')) return;
    const agent = name.slice('agentmux-'.length);
    if (this.hasInstance(agent)) this.onPaneEvent(agent);
  },

  onPaneEvent(agent) {
    if (!this.agentState[agent]) return;
    if (agent === this.activeAgent) {
      if (this._eventTickTimer) return;
      this._eventTickTimer = setTimeout(() => {
        this._eventTickTimer = null;
        this.tick(false);
      }, 16); // coalesce notification bursts into one capture
    } else {
      this.agentState[agent].backgroundPollAt = 0; // capture on the next presence pass
    }
  },

  // Watch the ACTIVE agent's pane via a control-mode format subscription.
  // Subscriptions are scoped to the client's attached session, so the client
  // rides along on the active session; the background agent stays covered by
  // the presence loop's existing capture cadence.
  async syncSubscriptions() {
    const agent = this.activeAgent;
    const state = this.agentState[agent];
    const name = this.sessionCache[agent]?.name || null;
    const key = state?.present && name ? name : null;
    if (this._subscribed.agent === agent && this._subscribed.name === key) return !!key;
    if (this._subscribed.agent) {
      await controlClient.exec(['refresh-client', '-B', `agentmux-${this._subscribed.agent}`]);
    }
    this._subscribed = { agent: null, name: null };
    if (!key) {
      await controlClient.attachTo(null);
      return false;
    }
    if (!await controlClient.attachTo(key)) return false;
    const pane = await tmux(['display-message', '-p', '-t', tmuxPaneTarget(key), '#{pane_id}']);
    const paneId = pane.ok ? pane.out.trim() : '';
    if (!paneId.startsWith('%')) return false;
    const sub = await controlClient.exec([
      'refresh-client', '-B',
      `agentmux-${agent}:${paneId}:#{history_size},#{cursor_x},#{cursor_y},#{pane_width},#{pane_height}`,
    ]);
    if (!sub.ok) return false;
    this._subscribed = { agent, name: key };
    return true;
  },

  // Pick the best available push source for the current transport setting;
  // polling silently remains the watchdog (and the whole story on 'poll').
  async ensureEventSources() {
    const mode = transportMode();
    let live = false;
    if (['auto', 'control'].includes(mode) && controlClient.usable()) {
      controlClient.notificationHandler = (line) => this.onControlNotification(line);
      live = await this.syncSubscriptions();
    } else if (this._subscribed.name) {
      this._subscribed = { agent: null, name: null };
    }
    if (!live && ['auto', 'pipe'].includes(mode)) {
      const agent = this.activeAgent;
      const name = this.sessionCache[agent]?.name || null;
      if (this.agentState[agent]?.present && name && this.view?.visible) {
        this.pipeTap.onEvent = (a) => this.onPaneEvent(a);
        live = await this.pipeTap.arm(agent, name);
      } else if (this.pipeTap.live()) {
        await this.pipeTap.disarm();
      }
    } else if (this.pipeTap.live()) {
      await this.pipeTap.disarm();
    }
    this._eventSourceLive = live;
  },

  // Optionally resume the folder's most recent conversation on open.
  async maybeAutoResume() {
    if (this.activeAgent !== 'claude' || !cfg().get('autoResume')) return;
    const cwd = workspaceFolder();
    if (!cwd) return;
    const s = await sessionName('claude');
    const has = await tmux(['has-session', '-t', tmuxSessionTarget(s)]);
    if (has.ok) return; // already running
    const list = await listSessions(getProjectDir(cwd));
    if (list.length) await this.startResumed(list[0].id);
  },
};
