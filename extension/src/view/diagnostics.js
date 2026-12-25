'use strict';

// TmuxAgentsView methods:
// explain-state reports, the output channel and preflight.
// Installed on the class prototype by ./index.js; `this` is the view provider.

const vscode = require('vscode');
const fs = require('fs');
const { cfg } = require('../config');
const { runFile, fmtDurationShort } = require('../util');
const { transportMode } = require('../tmux');
const { AGENTS, AGENT_IDS, byAgent, agentTypeOf, agentSpec, normalizedWorkspace } = require('../agents');
const { detectionContext, explainDetection, explainLines } = require('../detection');
const { paneIdentity, agentSessionInfo } = require('../launch');

module.exports = {
  // ---- explain state -----------------------------------------------------------
  // Most of an agent's status is inferred, so when the dot is wrong the user
  // needs to see WHICH signal won: the hook, a screen rule, or decay.
  async explainState(agent = this.activeAgent) {
    const spec = agentSpec(agent);
    if (!spec) return;
    const state = this.agentState[agent];
    if (!state) return;
    const cwd = normalizedWorkspace();
    const name = this.cachedReadySession(agent, cwd) || await this.sessionNameForInstance(agent);
    const info = await agentSessionInfo(agent, name);
    const hooksOn = cfg().get('stateHooks') !== false;
    const lines = [
      `${this.instanceLabel(agent)} (${agent}) — ${new Date().toLocaleTimeString()}`,
      `  tmux session   : ${name}${info.exists ? '' : '  (not found for this workspace)'}`
        + (spec.attachSession ? '  [free mode: mirrored, not managed]' : ''),
      `  pane command   : ${info.command || '(none)'}`,
      `  pane title     : ${info.title || '(none)'}`,
      `  ready          : ${info.ready}`,
      `  pane identity  : ${paneIdentity(info)}  (created:generation:pane pid:tmux server pid)`,
      `  status shown   : ${state.status} (for ${fmtDurationShort(Date.now() - state.statusSince)})`,
      '',
      `  hook state     : ${info.hookState || '(none reported)'}${hooksOn ? '' : '  [stateHooks disabled]'}`,
      `  hook tool      : ${info.hookTool || '(none)'}`,
      `  hook session id: ${info.hookSessionId || '(none)'}`,
      `  authority      : ${hooksOn && info.hookState ? 'hook (authoritative)' : 'screen rules + decay (fallback)'}`,
      '',
      `  last rule hit  : ${state.lastDetection?.status
        ? `${state.lastDetection.status}  <-  [${state.lastDetection.region}] /${state.lastDetection.pattern}/`
        : '(no rule matched the last changed frame)'}`,
      `  frozen         : ${state.detectionHold ? 'yes — a hold rule matched (viewer/picker covering the pane)' : 'no'}`,
      '',
      ...explainLines(agent, detectionContext(state.lastFrame || '', state.paneTitle)),
      `  override these : tmuxAgents.detectionRules -> "${agentTypeOf(agent) || agent}"`,
      '',
      `  last frame chg : ${state.lastChange ? fmtDurationShort(Date.now() - state.lastChange) + ' ago' : '(never)'}`,
      `  last activity  : ${state.lastActivity ? fmtDurationShort(Date.now() - state.lastActivity) + ' ago' : '(never)'}`,
      `  telemetry      : ${state.telemetry ? `${state.telemetry.turns} turns, model ${state.telemetry.model || '?'}` : '(none — this CLI has no readable transcript)'}`,
      `  transport      : ${transportMode()}${this._eventSourceLive ? ' (push source live)' : ' (polling)'}`,
    ];
    this.output().appendLine(lines.join('\n'));
    this.output().appendLine('');
    this.output().show(true);
  },

  // Explain a screen captured to a FILE instead of the live pane. A rule that
  // misfires is usually gone by the time anyone looks, so the useful loop is:
  //   tmux capture-pane -p -t =<session>: > screen.txt
  // and then run this against it. It reads no tmux state at all, so it works
  // for a screen captured on another machine, pasted into a bug report, or
  // committed as a fixture — which is exactly what test/screens holds.
  async explainScreen(args) {
    let agent = typeof args?.agent === 'string' ? args.agent : null;
    let file = typeof args?.file === 'string' ? args.file : null;
    const title = typeof args?.title === 'string' ? args.title : '';
    if (!agent) {
      const picked = await vscode.window.showQuickPick(
        AGENT_IDS.map((id) => ({ label: AGENTS[id].label, description: id, id })),
        { title: 'Explain a captured screen', placeHolder: 'Whose rules should be run against it?' }
      );
      if (!picked) return null;
      agent = picked.id;
    }
    if (!AGENTS[agent]) {
      vscode.window.showErrorMessage(`TmuxAgents: no agent "${agent}".`);
      return null;
    }
    if (!file) {
      const chosen = await vscode.window.showOpenDialog({
        title: 'Screen captured with: tmux capture-pane -p -t =<session>: > screen.txt',
        canSelectMany: false,
        openLabel: 'Explain',
      });
      if (!chosen?.length) return null;
      file = chosen[0].fsPath;
    }
    let frame;
    try {
      frame = fs.readFileSync(file, 'utf8');
    } catch (err) {
      vscode.window.showErrorMessage(`TmuxAgents: cannot read ${file} — ${err.message}`);
      return null;
    }
    const ctx = detectionContext(frame, title);
    const { winner } = explainDetection(agent, ctx);
    this.output().appendLine([
      `${AGENTS[agent].label} (${agent}) — ${file}`,
      `  pane title     : ${title || '(none supplied — pass { title } to include one)'}`,
      '',
      ...explainLines(agent, ctx),
    ].join('\n'));
    this.output().appendLine('');
    this.output().show(true);
    return {
      agent,
      file,
      status: winner ? winner.state : null,
      region: winner ? winner.region : null,
      priority: winner ? winner.priority : 0,
      pattern: winner ? winner.source : null,
    };
  },

  output() {
    if (!this._output) {
      this._output = vscode.window.createOutputChannel('TmuxAgents');
      this.context.subscriptions.push(this._output);
    }
    return this._output;
  },

  // ---- preflight -------------------------------------------------------------
  // One-shot environment check (never on the live path): are tmux and every
  // registered agent CLI actually reachable from a login shell on this
  // (possibly remote) host?
  async runPreflight(force = false) {
    if (!this._preflight || force) {
      const shell = process.env.SHELL || '/bin/sh';
      // One probe line per agent, keyed by index so agent ids stay out of the
      // shell string entirely. A free-mode agent that only mirrors an existing
      // session has no CLI to look for, and a custom command that is not a
      // plain program name is not built into a shell line at all — both simply
      // count as available.
      const probeable = (agent) => {
        const cmd = AGENTS[agent].command || '';
        return /^[A-Za-z0-9._/+-]+$/.test(cmd) && !cmd.startsWith('-');
      };
      const probe = AGENT_IDS
        .map((agent, i) => (probeable(agent) ? `echo "${i}:$(command -v -- ${AGENTS[agent].command})"` : ''))
        .filter(Boolean)
        .join('; ');
      const [tmuxVersion, tools] = await Promise.all([
        runFile('tmux', ['-V']),
        runFile(shell, ['-lc', probe], undefined, 8000),
      ]);
      const seen = (out) => {
        const lines = (out || '').split('\n');
        return (prefix) => lines.some((l) => l.startsWith(prefix) && l.slice(prefix.length).trim());
      };
      let found = seen(tools.out);
      const agents = byAgent((agent) => (!probeable(agent) || found(`${AGENT_IDS.indexOf(agent)}:`)));
      // Installers commonly export PATH from ~/.bashrc, which a NON-interactive
      // login shell skips outright — while the interactive shell tmux starts
      // runs it in full. Without this re-probe an agent that launches perfectly
      // in the pane is reported "not on PATH". Interactive only as a fallback:
      // it is the slower, noisier shell, so the fast path stays the common one.
      if (AGENT_IDS.some((agent) => !agents[agent])) {
        const interactive = await runFile(shell, ['-lic', probe], undefined, 8000);
        found = seen(interactive.out);
        for (const agent of AGENT_IDS) {
          if (!agents[agent] && found(`${AGENT_IDS.indexOf(agent)}:`)) agents[agent] = true;
        }
      }
      this._preflight = {
        tmux: tmuxVersion.ok ? tmuxVersion.out.trim() : null,
        agents,
      };
    }
    if (this.view) this.view.webview.postMessage({ type: 'preflight', ...this._preflight });
  },
};
