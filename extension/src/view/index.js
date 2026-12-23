// ClaudeTmuxView: the webview provider behind the AgentMux view. This file holds the
// constructor, instance bookkeeping and message routing; the rest of the class is in the sibling
// files, installed on the prototype at the bottom.

const vscode = require('vscode');
const fs = require('fs');
const path = require('path');
const { cfg, workspaceFolder } = require('../config');
const { normalizedPath, escapeTmuxFormat } = require('../util');
const { TMUX_PROBE_TIMEOUT_MS, tmux, PipeTap } = require('../tmux');
const {
  AGENTS, AGENT_IDS, derivedAccent, derivedMark, mirroredSessionNames, agentTypeOf, agentSpec,
  formatInstanceId,
} = require('../agents');
const {
  baseSessionNameForInstance, pathHash, isWorkspacePath, isInsideWorkspace, workspaceRelative,
  matchSessionToAgentType, sessionName, uriToHostPath,
} = require('../sessions');
const { launchArgs } = require('../launch');
const { TranscriptTail, EventLog } = require('../telemetry');

// How long a verified (name, ready) session identity may be reused by the input
// hot path before it must be re-verified against tmux. The presence loop
// refreshes it every ~900ms, so entries are normally always fresh.
const SESSION_CACHE_TTL_MS = 3000;

class ClaudeTmuxView {
  constructor(context) {
    this.context = context;
    this.view = null;
    this.timer = null;
    this.presenceTimer = null;
    this.cols = 80;
    this.rows = 24;
    this.instances = new Map();
    this.agentState = {};
    this.inputQueues = {};
    this.sessionCache = {};
    this.tails = {};
    this.initInstances();
    const savedAgent = context.workspaceState.get('claudeTmux.activeAgent');
    this.activeAgent = this.hasInstance(savedAgent) ? savedAgent : (AGENT_IDS[0] || 'claude');
    const savedWriter = context.workspaceState.get('claudeTmux.pairWriter');
    this.writerAgent = this.hasInstance(savedWriter) ? savedWriter : null;
    this.unseen = 0;   // changes seen while the view was hidden (badge count)
    this._lastHiddenTickAt = 0;
    this._tickRunning = false;
    this._tickQueued = false;
    this._tickForce = false;
    this._loopGeneration = 0;
    this._lastInputAt = 0;        // adaptive cadence: run hot while typing…
    this._lastFrameChangeAt = 0;  // …or while output is actively changing
    this._eventSourceLive = false; // a push source (control mode / pipe tap) drives ticks
    this._eventTickTimer = null;
    this._subscribed = { agent: null, name: null };
    this.pipeTap = new PipeTap();
    this.eventLog = new EventLog();
    this._statusItem = null;
    this.arbiter = null;
    this.lastCompletedHandoff = null;
    this.focusHistory = [];   // most recently focused agents first, for the toggle
    this._presenceRunning = false;
    this._presenceHiddenSkips = 0;
    this._discoverTick = 0;
    this._resizeRunning = false;
    this._resizeQueued = false;
    this._resizePromise = Promise.resolve();
    this.handoff = null;
    this._ipcServer = null;
    this._ipcSocketPath = null;
    this._statusListeners = [];
    this._stallTimers = {};
    // IDE connection bookkeeping: the port this window's Claude Code extension
    // listens on, which session incarnations were verified against it, and the
    // ones still waiting for a safe moment to run `/ide`.
    this._ide = { timer: null, running: false, waited: false, port: null, checked: new Map(), pending: new Map(), warned: new Set() };
    this.initIpcServer();
  }

  initInstances() {
    this.instances.clear();
    this.agentState = {};
    this.inputQueues = {};
    this.sessionCache = {};
    this.tails = {};
    for (const id of AGENT_IDS) {
      this.ensureInstance(id, id, 1, null, null);
    }
  }

  hasInstance(id) {
    return !!(id && this.instances.has(id));
  }

  ensureInstance(id, agentType, instanceNum = 1, tmuxTarget = null, customLabel = null) {
    if (!id || !agentType || !AGENTS[agentType]) return null;
    let inst = this.instances.get(id);
    if (!inst) {
      inst = {
        id,
        agentType,
        instanceNum,
        tmuxTarget: tmuxTarget || null,
        customLabel: customLabel ? String(customLabel).trim().slice(0, 24) : null,
        // The folder the session runs in when that is NOT the workspace root
        // (a session started in a subfolder); null means the root.
        cwd: null,
      };
      this.instances.set(id, inst);
    } else {
      if (tmuxTarget) inst.tmuxTarget = tmuxTarget;
      if (customLabel !== undefined && customLabel !== null) {
        inst.customLabel = String(customLabel).trim().slice(0, 24) || null;
      }
    }
    if (!this.agentState[id]) this.agentState[id] = this.newAgentState();
    if (!this.inputQueues[id]) this.inputQueues[id] = this.newInputQueue();
    if (!(id in this.sessionCache)) this.sessionCache[id] = null;
    if (!this.tails[id]) this.tails[id] = new TranscriptTail(agentType);
    return inst;
  }

  removeExtraInstance(id) {
    const inst = this.instances.get(id);
    if (!inst || id === inst.agentType) return false;
    this.dropQueuedInput(id);
    if (this._stallTimers?.[id]) {
      clearTimeout(this._stallTimers[id]);
      delete this._stallTimers[id];
    }
    this.instances.delete(id);
    delete this.agentState[id];
    delete this.inputQueues[id];
    delete this.sessionCache[id];
    delete this.tails[id];
    this.focusHistory = (this.focusHistory || []).filter((a) => a !== id);
    if (this.writerAgent === id) {
      this.writerAgent = null;
      this.context.workspaceState.update('claudeTmux.pairWriter', undefined);
    }
    return true;
  }

  // Ordered list of all registered instance IDs: grouped by AGENT_IDS order,
  // then sorted by instanceNum within each CLI type.
  instanceIds() {
    const out = [];
    for (const type of AGENT_IDS) {
      const group = [];
      for (const inst of this.instances.values()) {
        if (inst.agentType === type) group.push(inst);
      }
      group.sort((a, b) => a.instanceNum - b.instanceNum);
      for (const inst of group) out.push(inst.id);
    }
    return out;
  }

  // ---- per-instance folder ---------------------------------------------------
  // Every session has one folder it runs in. For most that is the workspace
  // root; one started in a subfolder keeps its own. Whatever is keyed by the
  // agent's working directory — its transcripts, its resume list, the git
  // delta, the file channel, relative paths on its screen — must ask here
  // instead of assuming the root.
  instanceCwd(id) {
    return this.instances.get(id)?.cwd || workspaceFolder();
  }

  // The instance's folder relative to the workspace root; '' at the root.
  instanceSubdir(id) {
    const cwd = this.instances.get(id)?.cwd;
    return cwd ? workspaceRelative(cwd) : '';
  }

  instanceLabel(id) {
    const inst = this.instances.get(id);
    const spec = inst ? AGENTS[inst.agentType] : agentSpec(id);
    if (!spec) return id || '';
    if (inst?.customLabel) return inst.customLabel;
    if (!inst) return spec.label;
    // A subfolder session is told apart by where it runs, not by its slot
    // number: "Claude · api" says more than "Claude 2". The number comes back
    // only when two of the same CLI share the folder.
    const sub = this.instanceSubdir(id);
    if (sub) {
      let twin = false;
      for (const other of this.instances.values()) {
        if (other !== inst && other.agentType === inst.agentType && this.agentState[other.id]?.present
          && this.instanceSubdir(other.id) === sub) twin = true;
      }
      const name = twin ? `${spec.label} ${inst.instanceNum}` : spec.label;
      const room = Math.max(6, 24 - name.length - 3);
      const leaf = path.basename(sub);
      return `${name} · ${leaf.length > room ? leaf.slice(0, room - 1) + '…' : leaf}`;
    }
    if (inst.instanceNum > 1) return `${spec.label} ${inst.instanceNum}`;
    let presentOfType = 0;
    for (const other of this.instances.values()) {
      if (other.agentType === inst.agentType && this.agentState[other.id]?.present) presentOfType++;
    }
    return presentOfType > 1 ? `${spec.label} 1` : spec.label;
  }

  instanceMark(id) {
    const inst = this.instances.get(id);
    const spec = inst ? AGENTS[inst.agentType] : agentSpec(id);
    if (!spec) return derivedMark('', id || '');
    const baseMark = spec.mark || derivedMark(spec.label, inst ? inst.agentType : id);
    if (!inst) return baseMark;
    if (inst.instanceNum > 1) return `${baseMark}${inst.instanceNum}`;
    let presentOfType = 0;
    for (const other of this.instances.values()) {
      if (other.agentType === inst.agentType && this.agentState[other.id]?.present) presentOfType++;
    }
    return presentOfType > 1 ? `${baseMark}1` : baseMark;
  }

  instanceAccent(id) {
    const inst = this.instances.get(id);
    const spec = inst ? AGENTS[inst.agentType] : agentSpec(id);
    return spec?.accent || derivedAccent(inst ? inst.agentType : id);
  }

  async sessionNameForInstance(id) {
    const inst = this.instances.get(id);
    if (inst?.tmuxTarget) return inst.tmuxTarget;
    return sessionName(id);
  }

  // Scan the tmux server for all workspace sessions matching registered
  // startable CLIs so multiple pre-existing or externally launched instances
  // of the same CLI are discovered and listed automatically.
  async discoverWorkspaceSessions() {
    const cwd = workspaceFolder();
    if (!cwd) return false;
    const listed = await tmux([
      'list-sessions', '-F',
      '#{session_name}\t#{session_path}\t#{@agentmux_agent_type}\t#{@agentmux_instance}\t#{@agentmux_label}\t#{@agentmux_root}',
    ], TMUX_PROBE_TIMEOUT_MS);
    if (!listed.ok || !listed.out.trim()) return false;
    const mirrored = mirroredSessionNames();
    const knownTargets = new Map();
    for (const inst of this.instances.values()) {
      const target = inst.tmuxTarget || this.sessionCache[inst.id]?.name;
      if (target) knownTargets.set(target, inst);
    }
    let added = false;
    for (const line of listed.out.split('\n')) {
      if (!line.trim()) continue;
      const [name, sessionPath = '', explicitType = '', explicitInstance = '', explicitLabel = '', rootStamp = ''] = line.split('\t');
      if (!name || name.startsWith('_agentmux_ctl_') || mirrored.has(name)) continue;
      if (!isWorkspacePath(sessionPath, cwd, rootStamp.trim())) continue;
      // A stamped session away from the root is a subfolder session: the
      // folder it runs in is read back from tmux, so it survives a reload.
      const subCwd = rootStamp.trim() && normalizedPath(sessionPath) !== normalizedPath(cwd) ? sessionPath : null;
      const existing = knownTargets.get(name);
      if (existing) {
        if (!existing.tmuxTarget) existing.tmuxTarget = name;
        if ((existing.cwd || null) !== subCwd) {
          existing.cwd = subCwd;
          added = true;
        }
        const cleanLabel = explicitLabel.trim().slice(0, 24) || null;
        if (cleanLabel && !existing.customLabel) {
          existing.customLabel = cleanLabel;
          added = true;
        }
        continue;
      }
      const matched = matchSessionToAgentType(name, cwd, explicitType.trim(), explicitInstance.trim());
      if (!matched || !AGENTS[matched.agentType] || AGENTS[matched.agentType].attachSession) continue;
      const { agentType } = matched;
      let instanceNum = matched.instanceNum;
      let id = matched.preferredId;
      // Avoid clobbering an already-bound slot pointing at a different tmux session.
      const primaryTarget = this.instances.get(agentType)?.tmuxTarget || this.sessionCache[agentType]?.name;
      const primaryBusy = this.agentState[agentType]?.present && primaryTarget && primaryTarget !== name;
      if (id === agentType && primaryBusy) {
        id = null;
        instanceNum = null;
      } else if (id && id !== agentType && this.instances.has(id) && this.instances.get(id).tmuxTarget !== name) {
        id = null;
        instanceNum = null;
      }
      if (!id || !instanceNum) {
        let n = primaryBusy || this.agentState[agentType]?.present ? 2 : 1;
        while (n < 100) {
          const candId = formatInstanceId(agentType, n);
          const candInst = this.instances.get(candId);
          if (!candInst || (!candInst.tmuxTarget && !this.agentState[candId]?.present)) {
            id = candId;
            instanceNum = n;
            break;
          }
          n++;
        }
      }
      if (!id || !instanceNum) continue;
      const wasNew = !this.instances.has(id);
      const inst = this.ensureInstance(id, agentType, instanceNum, name, explicitLabel.trim() || null);
      if (inst) {
        knownTargets.set(name, inst);
        if (wasNew || (inst.cwd || null) !== subCwd) added = true;
        inst.cwd = subCwd;
      }
    }
    return added;
  }

  // Allocate the next collision-free instance slot and unique tmux session name
  // for `agentType`. Slot 1 is reused when idle/absent; otherwise `<type>-2`,
  // `<type>-3`, ... with `<base>__<n>` (disambiguated by pathHash if another
  // workspace owns that name).
  //
  // `folder` starts the session in a subfolder of the workspace instead of its
  // root. Such a session never takes slot 1: the primary tab of each CLI is the
  // workspace root's, so "Start Claude" keeps meaning what it always meant.
  async allocateNewInstance(agentType, folder = null) {
    const cwd = workspaceFolder();
    if (!cwd || !AGENTS[agentType] || AGENTS[agentType].attachSession) return null;
    const subCwd = folder && normalizedPath(folder) !== normalizedPath(cwd) ? folder : null;
    if (subCwd && !isInsideWorkspace(subCwd, cwd)) return null;
    await this.discoverWorkspaceSessions();
    const listed = await tmux(['list-sessions', '-F', '#{session_name}\t#{session_path}\t#{@agentmux_root}'], TMUX_PROBE_TIMEOUT_MS);
    const allSessions = new Map();
    const stamps = new Map();
    if (listed.ok && listed.out) {
      for (const line of listed.out.split('\n')) {
        if (!line.trim()) continue;
        const [name, sessionPath = '', rootStamp = ''] = line.split('\t');
        if (name) {
          allSessions.set(name, sessionPath);
          stamps.set(name, rootStamp.trim());
        }
      }
    }
    const owned = (name) => isWorkspacePath(allSessions.get(name), cwd, stamps.get(name));
    const hash = pathHash(cwd);
    const inUseTargets = new Set();
    for (const inst of this.instances.values()) {
      if (this.agentState[inst.id]?.present) {
        const t = inst.tmuxTarget || this.sessionCache[inst.id]?.name;
        if (t) inUseTargets.add(t);
      }
    }
    for (let n = subCwd ? 2 : 1; n < 100; n++) {
      const id = formatInstanceId(agentType, n);
      if (this.agentState[id]?.present) continue;
      const base = baseSessionNameForInstance(agentType, n, cwd);
      if (!base) return null;
      let candidate = base;
      const ownerPath = allSessions.get(base);
      if (ownerPath !== undefined) {
        if (!owned(base)) {
          candidate = `${base}-${hash}`;
        } else {
          // A session with this name already exists in this workspace.
          // If it's slot 1 and not running (e.g., idle shell), startSession
          // can reuse it; if another live session or extra slot already sits
          // on it, pick the next slot number to guarantee zero collisions.
          if (inUseTargets.has(base) || n >= 2) continue;
        }
      }
      if (allSessions.has(candidate) && candidate !== base) {
        // Disambiguated hashed name also exists; skip if already in use or n >= 2.
        if (inUseTargets.has(candidate) || n >= 2 || !owned(candidate)) continue;
      }
      const inst = this.ensureInstance(id, agentType, n, candidate);
      if (inst) inst.cwd = subCwd;
      return inst;
    }
    return null;
  }

  async startNewSession(agentType, folder = null) {
    const type = agentTypeOf(agentType) || agentType;
    if (!AGENTS[type]) return;
    if (AGENTS[type].attachSession) return this.startSession(type);
    const inst = await this.allocateNewInstance(type, folder);
    if (!inst) {
      vscode.window.showWarningMessage(workspaceFolder()
        ? 'An agent can only be started in the workspace folder or one of its subfolders.'
        : 'Open a folder before starting a tmux agent.');
      return;
    }
    return this.startSession(inst.id);
  }

  // "New Agent in Folder…": from the command palette or the + menu (asks for
  // the folder) and from the Explorer's context menu (the folder is the one
  // right-clicked; a file stands for the folder it is in).
  async startInFolder(target, agentType) {
    const root = workspaceFolder();
    if (!root) {
      vscode.window.showWarningMessage('Open a folder before starting a tmux agent.');
      return;
    }
    let folder = typeof target === 'string' ? uriToHostPath(target) : (target?.fsPath || '');
    if (!folder) {
      const base = vscode.workspace.workspaceFolders?.[0]?.uri;
      const picked = await vscode.window.showOpenDialog({
        canSelectFiles: false,
        canSelectFolders: true,
        canSelectMany: false,
        defaultUri: base,
        openLabel: 'Start agent here',
        title: 'AgentMux: folder to start the agent in',
      });
      folder = picked?.[0]?.fsPath || '';
      if (!folder) return;
    }
    try {
      if (!(await fs.promises.stat(folder)).isDirectory()) folder = path.dirname(folder);
    } catch {
      vscode.window.showWarningMessage(`"${folder}" is not a folder on this host.`);
      return;
    }
    if (!isInsideWorkspace(folder, root)) {
      vscode.window.showWarningMessage(
        `"${folder}" is outside this workspace. An agent can only be started in "${path.basename(root)}" or one of its subfolders.`
      );
      return;
    }
    const type = typeof agentType === 'string' && AGENTS[agentType] && !AGENTS[agentType].attachSession
      ? agentType
      : await this.pickAgentType(`Start which CLI agent in ${workspaceRelative(folder, root) || path.basename(root)}?`);
    if (!type) return;
    // From the Explorer the side bar may not even be open yet: show where the
    // new tab is about to appear.
    try { await vscode.commands.executeCommand('claudeTmux.view.focus'); } catch { /* view not available */ }
    return this.startNewSession(type, folder);
  }

  async pickAgentType(placeHolder) {
    const startable = AGENT_IDS.filter((id) => !AGENTS[id]?.attachSession);
    if (startable.length <= 1) return startable[0] || null;
    const picked = await vscode.window.showQuickPick(
      startable.map((id) => ({ label: AGENTS[id].label, agentType: id })), { placeHolder }
    );
    return picked?.agentType || null;
  }

  async promptNewInstance() {
    const items = AGENT_IDS
      .filter((id) => !AGENTS[id]?.attachSession)
      .map((id) => {
        let count = 0;
        for (const inst of this.instances.values()) {
          if (inst.agentType === id && this.agentState[inst.id]?.present) count++;
        }
        return {
          label: AGENTS[id].label,
          description: count ? `${count} running — launch another instance` : 'Start new session',
          agentType: id,
        };
      });
    const picked = await vscode.window.showQuickPick(items, {
      placeHolder: 'Start a new instance of which CLI agent?',
    });
    if (!picked) return;
    await this.startNewSession(picked.agentType);
  }

  async renameInstance(id = this.activeAgent) {
    const inst = this.instances.get(id);
    if (!inst || !this.agentState[id]?.present) {
      vscode.window.showInformationMessage('Select a running agent tab to rename.');
      return;
    }
    const current = this.instanceLabel(id);
    const next = await vscode.window.showInputBox({
      prompt: `Tab label for ${id} (leave blank to reset to default)`,
      value: inst.customLabel || current,
    });
    if (next === undefined) return;
    const trimmed = next.trim().slice(0, 24);
    inst.customLabel = trimmed || null;
    const s = this.sessionCache[id]?.name || inst.tmuxTarget || await this.sessionNameForInstance(id);
    if (s) {
      if (inst.customLabel) {
        await tmux(['set-option', '-t', s, '@agentmux_label', inst.customLabel]);
      } else {
        await tmux(['set-option', '-u', '-t', s, '@agentmux_label']);
      }
      if (cfg().get('tmuxStatusBar') !== false) {
        await tmux(['set-option', '-t', s, 'status-right',
          ` AgentMux · ${escapeTmuxFormat(this.instanceLabel(id))}#{?@agentmux_state, · #{@agentmux_state},}#{?@agentmux_tool, · #{@agentmux_tool},} `]);
      }
    }
    this.postAgents();
    this.postActiveAgent();
  }

  newAgentState() {
    return {
      lastFrame: null,
      sessionsSent: false,
      present: false,
      status: 'idle',
      statusSince: Date.now(),
      lastActivity: 0,
      lastChange: 0,
      historyMode: false,
      historyPending: false,
      historySize: 0,
      alternateOn: false,
      mouseAny: false,
      mouseSgr: false,
      lastLiveFrame: null,
      lastFrameLines: null,
      frameSeq: 0,
      lastMeta: '',
      lastName: '',
      backgroundPollAt: 0,
      attention: null,
      stalled: false,
      lastPromptTime: 0,
      paneTitle: '',           // what the TUI wrote there (Claude: the conversation summary)
      paneMode: '',            // tmux mode the pane sits in ('copy-mode'): keys are swallowed until it ends
      detectionHold: false,    // a viewer/picker is covering the pane: freeze the status
      promptLine: '',          // reconstructed prompt for Alt+Up recall (null = bailed)
    };
  }

  armStallWatchdog(agent) {
    if (this._stallTimers?.[agent]) clearTimeout(this._stallTimers[agent]);
    this._stallTimers = this._stallTimers || {};
    const startFrame = this.agentState[agent]?.lastFrame;
    this._stallTimers[agent] = setTimeout(() => {
      const state = this.agentState[agent];
      if (state && state.present && state.status === 'idle') {
        const currentFrame = state.lastFrame;
        if (currentFrame === startFrame) {
          state.stalled = true;
          this.eventLog.append({ type: 'stall', agent, reason: 'No transition to working within 5s' });
          if (this.view) this.view.webview.postMessage({ type: 'agentStalled', agent });
        }
      }
    }, 5000);
  }

  newInputQueue() {
    return { data: '', cwd: null, paste: false, timer: null, chain: Promise.resolve(), inFlight: false, suspended: false };
  }

  // Forget the last delivered frame so the next tick sends a FULL frame — the
  // webview's line cache is only valid against an unbroken delta chain.
  resetLiveFrame(agent) {
    const state = this.agentState[agent];
    if (!state) return;
    state.lastLiveFrame = null;
    state.lastFrameLines = null;
  }

  cachedSessionEntry(agent, cwd) {
    const entry = this.sessionCache[agent];
    if (entry && entry.cwd === cwd && Date.now() - entry.ts < SESSION_CACHE_TTL_MS) return entry;
    return null;
  }

  cachedReadySession(agent, cwd) {
    const entry = this.cachedSessionEntry(agent, cwd);
    return entry && entry.ready ? entry.name : null;
  }

  rememberSession(agent, cwd, name, ready) {
    this.sessionCache[agent] = { name, cwd, ready, ts: Date.now() };
  }

  invalidateSessionCache(agent) {
    if (agent) this.sessionCache[agent] = null;
    else {
      for (const id of this.instanceIds()) this.sessionCache[id] = null;
    }
  }

  resolveWebviewView(view) {
    this.view = view;
    view.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(this.context.extensionUri, 'media')],
    };
    view.webview.html = this.html(view.webview);

    view.webview.onDidReceiveMessage((m) => this.onMessage(m));
    view.onDidChangeVisibility(() => {
      // Revealing the sidebar re-arms the slow background checks so an
      // adoption flag or new limit data lands on the next presence pass.
      if (view.visible) { this.clearBadge(); this.tick(true); this._adoptCheckedAt = 0; this._limitsPolledAt = 0; }
    });
    view.onDidDispose(() => { this.stopLoops(); this.view = null; });

    this.startLoop();
    this.startPresenceLoop();
    this.startIdeLoop();
    // Sessions lost to a reboot come back first (when that is enabled), so the
    // auto-resume below finds them running instead of starting a second agent.
    this.checkRestoreAfterReboot().then(() => this.maybeAutoResume());
    this.runPreflight();
    this.rehydrateHandoff();
    this.sweepChannel();
  }

  onMessage(m) {
    switch (m.type) {
      case 'ready': {
        // A fresh webview has no scrollback to show. If the active agent is
        // still in history mode, re-arm its capture so the next tick re-sends
        // the full frame instead of leaving the mirror frozen on the cached
        // live frame (historyPending was consumed by the previous webview).
        const state = this.agentState[this.activeAgent];
        if (state?.historyMode) state.historyPending = true;
        // The limit bars' sig dedup would skip reposting to a fresh webview.
        this._limitsSig = null;
        this._limitsPolledAt = 0;
        this.postActiveAgent();
        this.postAgents();
        this.postHandoffState();
        this.pollPresence(true);
        return this.tick(true);
      }
      case 'switchAgent': return this.switchAgent(m.agent);
      case 'input':   return this.queueInput(m.agent, m.data, !!m.immediate);
      case 'resize':  return this.setSize(m.cols, m.rows);
      case 'start':   return m.createNew ? this.startNewSession(m.agent) : this.startSession(m.agent);
      case 'startNew': return this.startNewSession(m.agent);
      case 'startInFolder': return this.startInFolder();
      case 'killInstance': return this.kill(m.agent);
      case 'renameInstance': return this.renameInstance(m.agent);
      case 'attach':  return this.attachExisting(m.agent, { createNew: !!m.createNew });
      case 'addTmuxSession':   return this.addTmuxSession();
      case 'showOtherAgents':  return this.showOtherAgents();
      case 'removeCustomAgent': return this.removeCustomAgent();
      case 'resume':  return this.startResumed(m.id, m.agent);
      case 'refresh': if (this.agentState[this.activeAgent]) this.agentState[this.activeAgent].sessionsSent = false; return this.tick(true);
      case 'resync':  this.resetLiveFrame(this.activeAgent); return this.tick(true);
      case 'paste':   return this.queueInput(m.agent, m.data, true);
      case 'pasteImage': return this.handlePasteImage(m);
      case 'dropUris': return this.handleDropUris(m);
      case 'historyMode': return this.setHistoryMode(m.agent, m.enabled);
      case 'openFile': return this.openFileFromMirror(m);
      case 'promptHistory': return this.postPromptHistory();
      case 'preflightRecheck': return this.runPreflight(true);
      case 'timeline': return this.postTimeline();
      case 'timelineClear': return this.eventLog.clear().then(() => this.postTimeline());
      case 'prepareHandoff': return this.prepareHandoff(m.source);
      case 'createHandoff': return this.createHandoff(m);
      case 'confirmHandoff': return this.confirmHandoff(m);
      case 'updateHandoffDetails': return this.updateHandoffDetails(m);
      case 'updateHandoffDraft': return this.updateHandoffDraft(m);
      case 'acceptHandoff': return this.acceptHandoff(m.id);
      case 'cancelHandoff': return this.cancelHandoff(m.id);
      case 'cancelPair': return this.cancelPairMode();
      case 'requestFindings': return this.requestFindings();
      case 'prepareArbiter': return this.prepareArbiter();
      case 'createArbiter': return this.createArbiter(m);
      case 'arbiterPick': return this.arbiterPick(m);
      case 'arbiterCancel': return this.cancelArbiter(m.id);
      case 'deleteSession': return this.deleteConversation(m.agent, m.id);
      case 'copyConversation': return this.copyConversation(m.agent, { source: m.source });
      case 'openConversation': return this.openConversationInEditor(m.agent, { source: m.source });
    }
  }

  postActiveAgent() {
    if (!this.view) return;
    const state = this.agentState[this.activeAgent];
    if (!state) return;
    this.view.webview.postMessage({
      type: 'activeAgent',
      agent: this.activeAgent,
      agentType: this.instances.get(this.activeAgent)?.agentType || agentTypeOf(this.activeAgent) || this.activeAgent,
      label: this.instanceLabel(this.activeAgent),
      cachedFrame: state.lastFrame,
      cachedMeta: state.lastMeta,
      cachedName: state.lastName,
      historyMode: state.historyMode,
    });
  }

  switchAgent(agent) {
    if (!this.hasInstance(agent) || !this.agentState[agent]?.present || agent === this.activeAgent) return;
    this.focusHistory = [this.activeAgent, ...this.focusHistory.filter((a) => a !== this.activeAgent)].slice(0, 8);
    this.activeAgent = agent;
    const state = this.agentState[agent];
    state.attention = null;
    state.historyMode = false;
    state.historyPending = false;
    this.resetLiveFrame(agent);
    this.context.workspaceState.update('claudeTmux.activeAgent', agent);
    this.clearBadge();
    this.postActiveAgent();
    this.postAgents();
    this.maybeAutoResume();
    this.setSize(this.cols, this.rows);
    this.ensureEventSources();
  }

  // Push the folder's past conversations to the webview list (once per
  // disconnected state, to avoid re-reading JSONL every tick).
  async pushSessions(agent = this.activeAgent) {
    if (!this.view) return;
    if (!workspaceFolder()) return;
    // A subfolder session's conversations are filed under its own folder.
    const cwd = this.instanceCwd(agent);
    const spec = agentSpec(agent);
    const list = spec?.listSessions ? await spec.listSessions(cwd) : [];
    this.view.webview.postMessage({
      type: 'sessions',
      agent,
      folder: cwd,
      list: list.map((s) => ({ id: s.id, name: s.name, lastTs: s.lastTs })),
      canResumeLatest: !!spec?.resumeLatest,
      canList: !!spec?.listSessions,
    });
  }

  // Create (or replace) the folder's tmux session resuming one conversation.
  async startResumed(id, agent = 'claude', { createNew = false } = {}) {
    const spec = agentSpec(agent);
    if (!id || !spec?.resumeById || spec.attachSession) return;
    const type = agentTypeOf(agent) || agent;
    if (type === 'codex') await this.warnCodexRuleConflict();
    if (createNew) {
      const inst = await this.allocateNewInstance(type);
      if (!inst) return;
      await this.createSession(inst.id, spec.resumeById(id, launchArgs(inst.id), workspaceFolder()));
      return;
    }
    const cwd = this.instanceCwd(agent);
    await this.replaceSession(agent, spec.resumeById(id, launchArgs(agent, cwd), cwd), 'Resume');
  }
}

// The rest of the class, one file per concern. Each exports plain methods that
// are installed exactly as a class body would define them (non-enumerable), so
// `this.someMethod()` works across files and a duplicate name fails at load.
for (const methods of [
  require('./ipc'),
  require('./status'),
  require('./presence'),
  require('./input'),
  require('./diagnostics'),
  require('./loop'),
  require('./lifecycle'),
  require('./ide'),
  require('./navigation'),
  require('./api'),
  require('./mirrors'),
  require('./restore'),
  require('./integrations'),
  require('./handoff'),
  require('./arbiter'),
  require('./conversation'),
  require('./html'),
]) {
  for (const [name, value] of Object.entries(methods)) {
    if (Object.prototype.hasOwnProperty.call(ClaudeTmuxView.prototype, name)) {
      throw new Error(`ClaudeTmuxView.${name} is defined twice`);
    }
    Object.defineProperty(ClaudeTmuxView.prototype, name, { value, writable: true, configurable: true, enumerable: false });
  }
}

module.exports = { ClaudeTmuxView };
