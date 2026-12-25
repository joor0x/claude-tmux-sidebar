'use strict';

// TmuxAgentsView methods:
// the local IPC socket behind the tmux-agents CLI and MCP server, including cross-workspace requests.
// Installed on the class prototype by ./index.js; `this` is the view provider.

const vscode = require('vscode');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const net = require('net');
const { cfg, workspaceFolder } = require('../config');
const {
  tmuxPaneTarget, stripAnsi, delay, hasSymlinkSegment, writeFileNoFollowSync, privateRuntimeDir, sanitizePasteText,
} = require('../util');
const { TMUX_PROBE_TIMEOUT_MS, tmux, tmuxInput } = require('../tmux');
const { agentTypeOf } = require('../agents');
const { SHELL_COMMANDS, OTHER_AGENT_STATES, crossMessageHeader, ipcWaitTargets } = require('../sessions');

// Longest single IPC request line accepted on the local socket (a prompt is
// capped at 30k chars downstream anyway).
const IPC_MAX_LINE_BYTES = 1024 * 1024;
const IPC_PASTE_MAX_BYTES = 100 * 1024;

// Cross-workspace messaging. The header tells the receiving agent who is
// talking (another agent, not its user) and how to answer; the limiter is the
// loop guard — it needs no cooperation from either agent, unlike a hop count
// they would have to carry along themselves.
const FOREIGN_STATE_FORMAT = '#{pane_current_command}\t#{@tmux_agents_state}';
const CROSS_RATE_LIMIT = 6;
const CROSS_RATE_WINDOW_MS = 10 * 60 * 1000;
const CROSS_START_GRACE_MS = 10000;

module.exports = {
  initIpcServer() {
    if (this._ipcServer) return;
    const sockPath = process.platform === 'win32'
      ? `\\\\.\\pipe\\tmux-agents-${process.pid}`
      : path.join(privateRuntimeDir(), `tmux-agents-${process.pid}.sock`);

    try {
      if (process.platform !== 'win32' && fs.existsSync(sockPath)) {
        fs.unlinkSync(sockPath);
      }
    } catch { /* best effort */ }

    const server = net.createServer((socket) => {
      let buf = '';
      socket.setEncoding('utf8');
      socket.on('data', (chunk) => {
        buf += chunk;
        // A client that never sends a newline must not grow this forever.
        if (buf.length > IPC_MAX_LINE_BYTES) {
          try { socket.write(JSON.stringify({ ok: false, error: 'request_too_large' }) + '\n'); } catch { /* gone */ }
          socket.destroy();
          return;
        }
        const lines = buf.split('\n');
        buf = lines.pop();
        for (const line of lines) {
          if (!line.trim()) continue;
          try {
            const req = JSON.parse(line);
            this.handleIpcRequest(req, socket);
          } catch (err) {
            socket.write(JSON.stringify({ ok: false, error: 'invalid_json', message: String(err.message) }) + '\n');
          }
        }
      });
      socket.on('error', () => { /* client disconnected */ });
    });

    server.on('error', () => { /* socket error */ });

    server.listen(sockPath, () => {
      server.unref();
      if (process.platform !== 'win32') {
        try { fs.chmodSync(sockPath, 0o600); } catch { /* best effort */ }
      }
      this._ipcSocketPath = sockPath;
      this.writeWorkspaceSocketPointer(sockPath);
    });

    this._ipcServer = server;
  },

  writeWorkspaceSocketPointer(sockPath) {
    try {
      const folder = workspaceFolder();
      if (!folder) return;
      const tmuxAgentsDir = path.join(folder, '.claude', 'tmux-agents');
      if (hasSymlinkSegment(tmuxAgentsDir, folder)) return;
      fs.mkdirSync(tmuxAgentsDir, { recursive: true });
      if (hasSymlinkSegment(tmuxAgentsDir, folder)) return;
      const ignore = path.join(tmuxAgentsDir, '.gitignore');
      if (!fs.existsSync(ignore) && !hasSymlinkSegment(ignore, folder)) {
        writeFileNoFollowSync(ignore, '*\n', { mode: 0o644 });
      }
      const pointer = path.join(tmuxAgentsDir, 'tmux-agents.sock');
      if (hasSymlinkSegment(pointer, folder)) return;
      writeFileNoFollowSync(pointer, sockPath, { mode: 0o600 });
    } catch { /* best effort */ }
  },

  closeIpcServer() {
    if (this._ipcServer) {
      try { this._ipcServer.close(); } catch {}
      this._ipcServer = null;
    }
    if (this._ipcSocketPath && process.platform !== 'win32') {
      try {
        if (fs.existsSync(this._ipcSocketPath)) fs.unlinkSync(this._ipcSocketPath);
      } catch {}
      this._ipcSocketPath = null;
    }
    try {
      const folder = workspaceFolder();
      if (folder) {
        const p = path.join(folder, '.claude', 'tmux-agents', 'tmux-agents.sock');
        if (!hasSymlinkSegment(p, folder) && fs.existsSync(p)) fs.unlinkSync(p);
      }
    } catch { /* best effort */ }
  },

  async handleIpcRequest(req, socket) {
    const action = req && req.action;
    if (req && req.fromPane !== undefined && req.fromPane !== '' && !/^%\d+$/.test(String(req.fromPane))) {
      socket.write(JSON.stringify({ ok: false, error: 'invalid_from_pane' }) + '\n');
      return;
    }
    // A target that is not one of this workspace's agents may name an agent in
    // another workspace: by tmux session name, or as project/agent.
    if (['status', 'read', 'prompt'].includes(action) && req.agent && !this.agentState[req.agent]?.present) {
      // A reply from another workspace names its target by tmux session, and
      // may land on the window that owns that session: map it back to the id.
      const local = this.localAgentBySession(String(req.agent));
      if (local) req = { ...req, agent: local };
      else {
        const foreign = await this.resolveOtherAgent(String(req.agent));
        if (foreign) return this.handleForeignIpc(action, req, socket, foreign);
      }
    }
    // The same consent, header and limit apply when the crossing goes the
    // other way: an agent of another workspace addressing one of ours.
    if ((action === 'read' || action === 'prompt') && /^%\d+$/.test(String(req.fromPane || ''))) {
      const inbound = await this.inboundCross(action, req);
      if (inbound?.error) {
        socket.write(JSON.stringify({ ok: false, ...inbound }) + '\n');
        return;
      }
      if (inbound?.text) req = { ...req, text: inbound.text };
    }
    switch (action) {
      case 'list': {
        const present = this.presentAgents();
        const agents = present.map((a) => ({
          id: a,
          agentType: this.instances.get(a)?.agentType || agentTypeOf(a) || a,
          label: this.instanceLabel(a),
          session: this.sessionCache[a]?.name || this.instances.get(a)?.tmuxTarget || '',
          // Where the agent runs; `subdir` is empty at the workspace root.
          path: this.instanceCwd(a) || '',
          subdir: this.instanceSubdir(a),
          status: this.agentState[a].status,
          attention: this.agentState[a].attention || null,
          lastTool: this.agentState[a].lastTool || '',
          turns: this.agentState[a].telemetry?.turns || 0,
          model: this.agentState[a].telemetry?.model || '',
        }));
        // `--all` adds the agents of every other workspace on this tmux server.
        // Listed only: they carry a tmux session name, not a promptable id.
        const others = req.all ? await this.listOtherAgents() : undefined;
        socket.write(JSON.stringify({ ok: true, agents, others }) + '\n');
        break;
      }

      case 'status': {
        const agent = req.agent || this.activeAgent;
        const state = this.agentState[agent];
        if (!state || !state.present) {
          socket.write(JSON.stringify({ ok: false, error: 'agent_not_found', agent }) + '\n');
          return;
        }
        socket.write(JSON.stringify({
          ok: true,
          agent,
          agentType: this.instances.get(agent)?.agentType || agentTypeOf(agent) || agent,
          label: this.instanceLabel(agent),
          session: this.sessionCache[agent]?.name || this.instances.get(agent)?.tmuxTarget || '',
          status: state.status,
          statusSince: state.statusSince,
          attention: state.attention || null,
          lastTool: state.lastTool || '',
          title: state.paneTitle || '',
          telemetry: state.telemetry || null,
          delta: state.lastTurnDelta || null,
        }) + '\n');
        break;
      }

      case 'read': {
        const agent = req.agent || this.activeAgent;
        const state = this.agentState[agent];
        if (!state || !state.present) {
          socket.write(JSON.stringify({ ok: false, error: 'agent_not_found', agent }) + '\n');
          return;
        }
        const frame = state.lastFrame || state.backgroundFrame || '';
        const lines = stripAnsi(frame).split('\n');
        const count = Math.max(1, Math.min(500, parseInt(req.lines, 10) || 50));
        socket.write(JSON.stringify({ ok: true, agent, lines: lines.slice(-count) }) + '\n');
        break;
      }

      case 'prompt': {
        const agent = req.agent || this.activeAgent;
        const state = this.agentState[agent];
        if (!state || !state.present) {
          socket.write(JSON.stringify({ ok: false, error: 'agent_not_found', agent }) + '\n');
          return;
        }
        if (state.status === 'needs-input') {
          socket.write(JSON.stringify({
            ok: false,
            error: 'agent_blocked',
            message: `${this.instanceLabel(agent)} is awaiting input on a question/permission dialog. Complete or cancel the dialog first.`
          }) + '\n');
          return;
        }
        const text = sanitizePasteText(req.text || '');
        if (!text.trim()) {
          socket.write(JSON.stringify({ ok: false, error: 'empty_prompt' }) + '\n');
          return;
        }
        if (text.includes('\0') || Buffer.byteLength(text, 'utf8') > IPC_PASTE_MAX_BYTES) {
          socket.write(JSON.stringify({ ok: false, error: 'request_too_large' }) + '\n');
          return;
        }
        // The listener is registered BEFORE the input goes out: a fast agent
        // (or a hook firing during the send-keys await) must not slip a
        // transition past a waiter that is not listening yet.
        const wanted = req.wait ? ipcWaitTargets(req.until) : null;
        const timeoutMs = Math.max(1000, Math.min(300000, parseInt(req.timeout, 10) || 60000));
        const start = Date.now();
        let resolved = false;
        let timer = null;
        let onStatus = null;
        const cleanup = () => {
          resolved = true;
          if (timer) clearTimeout(timer);
          const idx = (this._statusListeners || []).indexOf(onStatus);
          if (idx >= 0) this._statusListeners.splice(idx, 1);
        };
        const finish = (status) => {
          cleanup();
          const frame = state.lastFrame || state.backgroundFrame || '';
          const lines = stripAnsi(frame).split('\n').slice(-30);
          socket.write(JSON.stringify({
            ok: true,
            agent,
            status,
            // A caller waiting for `done` learns at once when the agent stopped
            // to ask a question instead of burning the whole timeout.
            blocked: status === 'needs-input',
            output: lines.join('\n'),
            durationMs: Date.now() - start
          }) + '\n');
        };
        if (wanted) {
          onStatus = ({ agent: a, status }) => {
            if (resolved || a !== agent) return;
            if (wanted.has(status)) finish(status);
          };
          this._statusListeners = this._statusListeners || [];
          this._statusListeners.push(onStatus);
          timer = setTimeout(() => {
            if (resolved) return;
            cleanup();
            socket.write(JSON.stringify({
              ok: false,
              error: 'timeout',
              agent,
              status: state.status,
              durationMs: Date.now() - start
            }) + '\n');
          }, timeoutMs);
        }

        const payload = req.raw ? text.replace(/\r/g, '\n') : text;
        const delivered = await this.queueInput(agent, payload + (req.raw ? '' : '\r'), true, false, !!req.raw);
        if (delivered === false) {
          cleanup();
          socket.write(JSON.stringify({ ok: false, error: 'not_delivered', agent }) + '\n');
          return;
        }
        if (!wanted) {
          socket.write(JSON.stringify({ ok: true, agent, sent: true }) + '\n');
          return;
        }
        break;
      }

      default:
        socket.write(JSON.stringify({ ok: false, error: 'unknown_action', action }) + '\n');
    }
  },

  // ---- cross-workspace IPC -------------------------------------------------------
  localAgentBySession(session) {
    return this.presentAgents().find((id) =>
      (this.sessionCache[id]?.name || this.instances.get(id)?.tmuxTarget) === session) || null;
  },

  crossRateCheck(pair) {
    this._crossSent = this._crossSent || new Map();
    const now = Date.now();
    const recent = (this._crossSent.get(pair) || []).filter((ts) => now - ts < CROSS_RATE_WINDOW_MS);
    this._crossSent.set(pair, recent);
    if (recent.length < CROSS_RATE_LIMIT) return null;
    return { error: 'rate_limited', message: `${CROSS_RATE_LIMIT} messages on ${pair} in the last 10 minutes already. This limit stops two agents from answering each other forever; ask your user before continuing.` };
  },

  crossRateRecord(pair) {
    this._crossSent.get(pair).push(Date.now());
  },

  // A request for one of this workspace's agents made by an agent of another
  // workspace. Returns null when the caller is not one (same workspace, or a
  // plain shell: those keep working exactly as before), an error to refuse
  // with, or the text to deliver with the header in front.
  async inboundCross(action, req) {
    const agent = req.agent || this.activeAgent;
    const state = this.agentState[agent];
    if (!state?.present) return null;
    const caller = await this.ipcCaller(req.fromPane);
    if (!caller.session || this.localAgentBySession(caller.session)) return null;
    const from = (await this.listOtherAgents(true)).find((row) => row.session === caller.session);
    if (!from) return null;
    caller.label = `${from.label || from.agentType}@${from.project}`;
    const cwd = workspaceFolder();
    const row = {
      session: this.sessionCache[agent]?.name || this.instances.get(agent)?.tmuxTarget || agent,
      project: cwd ? path.basename(cwd) : 'this workspace',
      path: this.instanceCwd(agent) || '',
      label: this.instanceLabel(agent),
      status: state.status,
    };
    const text = String(req.text || '');
    if (action === 'prompt') {
      if (!text.trim()) return null; // the normal path reports empty_prompt
      if (state.status === 'needs-input') {
        return { error: 'agent_blocked', message: `${row.project}/${row.label} is waiting on a question or permission dialog; only its own user can answer that.` };
      }
    }
    const denied = await this.crossWorkspaceGate(action, row, caller, text);
    if (denied) return denied;
    if (action !== 'prompt') return null;
    const pair = `${caller.session}\u2192${row.session}`;
    const limited = this.crossRateCheck(pair);
    if (limited) return limited;
    this.crossRateRecord(pair);
    this.eventLog.append({ type: 'cross', agent, action: 'prompt', from: caller.label });
    return { text: `${crossMessageHeader(caller)}\n${sanitizePasteText(text)}` };
  },

  async resolveOtherAgent(ref) {
    const others = await this.listOtherAgents(true);
    const exact = others.find((row) => row.session === ref);
    if (exact) return { row: exact };
    if (!ref.includes('/')) return null;
    const matches = others.filter((row) => [row.label, row.agentType].filter(Boolean)
      .some((name) => `${row.project}/${name}` === ref));
    if (matches.length === 1) return { row: matches[0] };
    return matches.length ? { ambiguous: matches.map((row) => row.session) } : null;
  },

  // Who is asking. The CLI and the MCP server pass along their $TMUX_PANE; it
  // names the calling agent well enough for a header and a consent prompt. It
  // is a label, not authentication: anything that can reach the tmux socket
  // could type into the pane directly.
  async ipcCaller(fromPane) {
    let session = '';
    if (/^%\d+$/.test(String(fromPane || ''))) {
      const found = await tmux(['display-message', '-p', '-t', fromPane, '#{session_name}'], TMUX_PROBE_TIMEOUT_MS);
      if (found.ok) session = found.out.trim();
    }
    const cwd = workspaceFolder();
    const local = session && this.presentAgents().find((id) =>
      (this.sessionCache[id]?.name || this.instances.get(id)?.tmuxTarget) === session);
    const label = local ? `${this.instanceLabel(local)}@${cwd ? path.basename(cwd) : 'workspace'}` : session;
    return { session, label };
  },

  // off / ask / allow. `ask` is a modal showing exactly what would be read or
  // sent; "until reload" remembers the answer per caller→target pair for the
  // life of this window. A prompt grant covers reads (its reply is a read).
  async crossWorkspaceGate(op, row, caller, text) {
    const mode = cfg().get('crossWorkspace') || 'ask';
    if (mode === 'off') {
      return { error: 'cross_workspace_off', message: 'Reading and prompting agents in other workspaces is turned off (tmuxAgents.crossWorkspace).' };
    }
    if (mode === 'allow') return null;
    this._crossGrants = this._crossGrants || new Map();
    const key = `${caller.session}→${row.session}`;
    const have = this._crossGrants.get(key);
    if (have === 'prompt' || (have === 'read' && op === 'read')) return null;
    const who = caller.label || 'An unidentified caller';
    const target = `${row.project}/${row.label || row.agentType}`;
    const once = 'Allow once';
    const keep = 'Allow until reload';
    const answer = await vscode.window.showWarningMessage(
      op === 'read' ? `${who} wants to read the terminal of ${target}.` : `${who} wants to send a message to ${target}.`,
      {
        modal: true,
        detail: `Target: tmux session "${row.session}" in ${row.path || 'an unknown folder'} (${row.status}).`
          + (op === 'prompt' ? `\n\n${text.length > 600 ? `${text.slice(0, 600)}…` : text}` : ''),
      },
      once, keep);
    if (answer === keep) this._crossGrants.set(key, op === 'prompt' ? 'prompt' : (have || 'read'));
    if (answer === once || answer === keep) return null;
    return { error: 'denied', message: `The user declined to let ${who} ${op} ${target}.` };
  },

  async foreignState(session) {
    const found = await tmux(['display-message', '-p', '-t', tmuxPaneTarget(session), FOREIGN_STATE_FORMAT], TMUX_PROBE_TIMEOUT_MS);
    if (!found.ok || !found.out.trim()) return 'gone';
    const [command = '', state = ''] = found.out.replace(/\n+$/, '').split('\t');
    if (!command) return 'gone';
    if (SHELL_COMMANDS.has(command)) return 'exited';
    return OTHER_AGENT_STATES.has(state) ? state : 'unknown';
  },

  async foreignTail(session, count) {
    const captured = await tmux(['capture-pane', '-p', '-J', '-S', `-${count}`, '-t', tmuxPaneTarget(session)]);
    if (!captured.ok) return null;
    return stripAnsi(captured.out).replace(/\n+$/, '').split('\n').slice(-count);
  },

  async handleForeignIpc(action, req, socket, foreign) {
    const reply = (body) => socket.write(JSON.stringify(body) + '\n');
    if (foreign.ambiguous) {
      return reply({ ok: false, error: 'ambiguous_agent', message: `"${req.agent}" matches several sessions: ${foreign.ambiguous.join(', ')}. Use the tmux session name.` });
    }
    const { row } = foreign;
    const agent = row.session;
    if (action === 'status') {
      return reply({ ok: true, agent, agentType: row.agentType, label: row.label || row.agentType, session: row.session,
        project: row.project, path: row.path, status: row.status, lastTool: row.lastTool, title: row.title, foreign: true });
    }
    const caller = await this.ipcCaller(req.fromPane);
    if (action === 'read') {
      const denied = await this.crossWorkspaceGate('read', row, caller, '');
      if (denied) return reply({ ok: false, ...denied });
      const lines = await this.foreignTail(agent, Math.max(1, Math.min(500, parseInt(req.lines, 10) || 50)));
      if (!lines) return reply({ ok: false, error: 'agent_not_found', agent });
      this.eventLog.append({ type: 'cross', agent, action: 'read', from: caller.label });
      return reply({ ok: true, agent, lines, foreign: true });
    }

    // prompt
    const text = sanitizePasteText(req.text || '');
    if (!text.trim()) return reply({ ok: false, error: 'empty_prompt' });
    if (text.includes('\0') || Buffer.byteLength(text, 'utf8') > IPC_PASTE_MAX_BYTES) {
      return reply({ ok: false, error: 'request_too_large' });
    }
    // Typing into a pane that is back at a shell would run the message as a
    // command, and typing into a dialog would answer it. Neither is ever sent.
    const refusal = (status) => status === 'exited' || status === 'gone'
      ? { error: 'agent_exited', message: `No agent is running in "${agent}" any more.` }
      : status === 'needs-input'
        ? { error: 'agent_blocked', message: `${row.project}/${row.label || row.agentType} is waiting on a question or permission dialog; only its own user can answer that.` }
        : null;
    if (refusal(row.status)) return reply({ ok: false, ...refusal(row.status) });
    const denied = await this.crossWorkspaceGate('prompt', row, caller, text);
    if (denied) return reply({ ok: false, ...denied });
    const pair = `${caller.session}→${agent}`;
    const now = Date.now();
    const limited = this.crossRateCheck(pair);
    if (limited) return reply({ ok: false, ...limited });
    // The consent modal can stay open for a long time: look again before typing.
    const fresh = await this.foreignState(agent);
    if (refusal(fresh)) return reply({ ok: false, ...refusal(fresh) });

    const pane = tmuxPaneTarget(agent);
    const bufferName = `tmux-agents-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
    const body = `${crossMessageHeader(caller)}\n${req.raw ? text.replace(/\r/g, '\n') : text}`;
    const loaded = await tmuxInput(['set-buffer', '-b', bufferName, '--', body]);
    const pasted = loaded.ok ? await tmuxInput(['paste-buffer', '-dpr', '-b', bufferName, '-t', pane]) : loaded;
    if (!pasted.ok) {
      if (loaded.ok) await tmuxInput(['delete-buffer', '-b', bufferName]);
      return reply({ ok: false, error: 'not_delivered', agent });
    }
    if (!req.raw) {
      await delay(150); // let the TUI take the paste in before the submit key
      const submitted = await tmuxInput(['send-keys', '-t', pane, 'Enter']);
      if (!submitted.ok) return reply({ ok: false, error: 'not_delivered', agent, message: 'The message was typed but could not be submitted.' });
    }
    this.crossRateRecord(pair);
    this.eventLog.append({ type: 'cross', agent, action: 'prompt', from: caller.label });

    // Without state hooks there is nothing to wait on: say so instead of
    // sitting out the timeout.
    if (!req.wait || req.raw || fresh === 'unknown') {
      return reply({ ok: true, agent, sent: true, foreign: true, waited: false,
        ...(req.wait && fresh === 'unknown' ? { message: 'This agent reports no state, so there is nothing to wait on. Read its output later.' } : {}) });
    }
    const wanted = ipcWaitTargets(req.until);
    const timeoutMs = Math.max(1000, Math.min(300000, parseInt(req.timeout, 10) || 60000));
    // The stamp still says `done` from the previous turn until the agent picks
    // the message up, so a wanted state only counts once the turn has started.
    let started = false;
    let status = fresh;
    while (Date.now() - now < timeoutMs) {
      await delay(started ? 500 : 200);
      status = await this.foreignState(agent);
      if (status === 'exited' || status === 'gone') break;
      if (status === 'working' || status === 'needs-input') started = true;
      if (started && wanted.has(status)) break;
      if (!started && Date.now() - now > CROSS_START_GRACE_MS) break;
    }
    const settled = started && wanted.has(status);
    const died = status === 'exited' || status === 'gone';
    const ok = !died && (settled || !started);
    const lines = (await this.foreignTail(agent, 30)) || [];
    return reply({
      ok,
      ...(ok ? {} : { error: died ? 'agent_exited' : 'timeout' }),
      agent, status, foreign: true, waited: started,
      blocked: status === 'needs-input',
      output: lines.join('\n'),
      durationMs: Date.now() - now,
    });
  },
};
