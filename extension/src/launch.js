// Launching and recognising agents in panes: final launch arguments, pane identity, session
// info.

const path = require('path');
const { cfg, workspaceFolder } = require('./config');
const { shellQuote, tmuxPaneTarget } = require('./util');
const { TMUX_PROBE_TIMEOUT_MS, tmux } = require('./tmux');
const { isWorkspacePath, workspaceRelative } = require('./sessions');
const { hermesProfileSlug, hermesProfileHome, ensureHermesProfile } = require('./history');
const {
  BUILTIN_AGENTS, AGENTS, parseInstanceId, agentTypeOf, agentSpec, normalizedWorkspace,
} = require('./agents');

// Remote Control at launch (tmuxAgents.remoteControl lists the agent types).
// Only agents whose CLI has a per-session flag carry `remoteControl` in the
// registry; a listed agent without one is ignored. An explicit flag in the
// user's own args wins: it is never added twice.
function remoteControlEnabled(agent) {
  const type = agentTypeOf(agent);
  const list = cfg().get('remoteControl');
  return !!type && Array.isArray(list) && list.includes(type) && !!AGENTS[type]?.remoteControl;
}

// What the session is called on the phone: the project (and the subfolder the
// session runs in, when it is not the root), then which tab.
function remoteControlName(agent, cwd = '') {
  const inst = parseInstanceId(agent);
  const spec = agentSpec(agent);
  const folder = workspaceFolder();
  const tab = `${spec?.label || agent}${inst?.instanceNum > 1 ? ` ${inst.instanceNum}` : ''}`;
  if (!folder) return tab;
  const sub = cwd ? workspaceRelative(cwd, folder) : '';
  return `${path.basename(folder)}${sub ? '/' + sub : ''} · ${tab}`;
}

// `cwd` is the folder the session runs in when that is not the workspace root.
function launchArgs(agent, cwd = '') {
  const spec = agentSpec(agent);
  if (!spec) return '';
  // Agents whose args need composition (hook/plugin wiring) carry a launcher
  // in the registry; everyone else is the plain argsSetting.
  const args = spec.launchArgs ? spec.launchArgs() : (cfg().get(spec.argsSetting) || '').trim();
  if (!remoteControlEnabled(agent) || /(?:^|\s)--remote-control(?:[\s=]|$)/.test(args)) return args;
  const flag = spec.remoteControl(remoteControlName(agent, cwd));
  return args ? `${args} ${flag}` : flag;
}

// tmux reports a pane's FOREGROUND PROCESS, which for several agents is not the
// agent: a Node CLI shows up as `node`, Hermes as `python`, and some Claude Code
// builds report their own version string as the command. Treating an
// interpreter name as an agent would claim every node/python process running in
// the workspace — `npm run dev` would appear as an agent tab TmuxAgents types
// into — so interpreters count as UNIDENTIFIED and only the pane title, which a
// TUI sets deliberately, is allowed to resolve them.
const GENERIC_INTERPRETERS = new Set(['node', 'python', 'python3', 'bun', 'deno', 'ruby']);

// A bare dotted version ("2.1.118") is never a real command name.
function looksLikeVersionString(value) {
  return /^\d+(?:\.\d+){1,3}$/.test(value);
}

// Does a pane already running something look like this agent, even though we
// did not launch it (so it carries no @tmux_agents_agent marker)?
function paneLooksLikeAgent(agent, command, title = '') {
  const spec = agentSpec(agent);
  if (!spec) return false;
  const base = path.basename(command || '');
  if (!base) return false;
  if (spec.paneRe.test(base) || (spec.paneAliases || []).includes(base)) return true;
  if (spec.paneVersionCommand && looksLikeVersionString(base)) return true;
  if (!GENERIC_INTERPRETERS.has(base.toLowerCase())) return false;
  return !!(spec.paneTitleRe && title && spec.paneTitleRe.test(title));
}

// Everything that must match for "this is still the exact process I validated":
// the session's creation stamp, the launch generation TmuxAgents stamped on it,
// the pane's shell pid and the tmux server's. A handoff briefing must never be
// pasted into a pane that merely reuses the name — session_created has
// one-second resolution and an adopted agent carries no generation at all, so
// neither is sufficient on its own.
function paneIdentity(info) {
  return [info?.created || '', info?.generation || '', info?.panePid || '', info?.serverPid || ''].join(':');
}

// Does a live pane still match what a handoff pinned? Transactions pinned
// before 0.13.0 — one rehydrated from an older ledger — recorded only the
// created/generation pair, so they are compared against what they actually
// have rather than being reported stale on sight.
function identityMatches(info, pinned) {
  if (!info || !pinned) return false;
  if (pinned.targetIdentity) return paneIdentity(info) === pinned.targetIdentity;
  return info.created === pinned.targetCreated && info.generation === pinned.targetGeneration;
}

// A title-derived identity is sticky. The title that revealed it drifts —
// Claude rewrites it with the conversation summary as work goes on — and losing
// the classification would make an adopted agent vanish from the side bar
// mid-session. Keyed by the session's tmux identity, and dropped the moment the
// pane falls back to a shell (the agent exited).
const paneIdentityCache = new Map();

function isShellCommand(command) {
  return /^(?:ba|da|fi|k|tc|z)?sh$|^(?:fish|nu|pwsh|powershell)$/.test(path.basename(command || ''));
}

async function agentSessionInfo(agent, name) {
  const result = await tmux([
    'display-message', '-p', '-t', tmuxPaneTarget(name),
    '#{session_path}\t#{@tmux_agents_agent}\t#{@tmux_agents_running}\t#{pane_current_command}\t#{session_created}\t#{@tmux_agents_generation}\t#{@tmux_agents_state}\t#{@tmux_agents_tool}\t#{@tmux_agents_session_id}\t#{pane_pid}\t#{pid}\t#{pane_in_mode}\t#{pane_mode}\t#{@tmux_agents_root}\t#{pane_title}',
  ], TMUX_PROBE_TIMEOUT_MS);
  // Timed out or transport-dead is "unknown", never "absent": callers on the
  // live path (tick, presence, input) must skip the cycle rather than tear
  // down state for a session that is probably still there.
  if (result.timedOut || result.transportFailed) return { exists: false, ready: false, transient: true };
  if (!result.ok) return { exists: false, ready: false };
  const fields = result.out.replace(/\r?\n$/, '').split('\t');
  const [sessionPath, marker, running, command = '', created = '', generation = '',
    hookState = '', hookTool = '', hookSessionId = '', panePid = '', serverPid = '',
    inModeFlag = '', modeName = '', rootStamp = ''] = fields;
  // The title is last so a tab inside it cannot shift any other field.
  const title = fields.slice(14).join('\t');
  // A pane sitting in copy mode (someone scrolled it from an attached
  // terminal, then walked away) swallows every key send-keys delivers while
  // capture-pane still shows the ordinary screen underneath. Surfacing the
  // mode lets the input path leave it before typing, instead of losing keys
  // with no visible reason.
  const paneMode = inModeFlag === '1' ? (modeName || 'mode') : '';
  const shell = isShellCommand(command);
  // panePid is the pane's shell process and serverPid the tmux server's, so the
  // pair distinguishes "this is the same pane I validated" from "a pane that
  // reuses its name after a recreate or a tmux server restart". session_created
  // alone cannot: it has one-second resolution.
  const base = { shell, command, created, generation, hookState, hookTool, hookSessionId, panePid, serverPid, title, paneMode, sessionPath };
  // Free mode: the user named this session explicitly, so mirroring it is the
  // whole point and it is not bound to the workspace root the way a managed
  // session is. Whatever runs in it — agent or plain shell — is ready to
  // mirror. Nothing destructive can reach it: creation, restart, kill-pick and
  // cleanup all exclude mirrored sessions.
  // An empty session_path means the target does not exist: tmux 3.4 answers a
  // missing '=name:' target with exit 0 and an empty line, not an error.
  const agentType = agentTypeOf(agent) || agent;
  if (!sessionPath) return { exists: false, ready: false };
  if (AGENTS[agentType]?.attachSession) return { exists: true, ready: true, ...base };
  if (!isWorkspacePath(sessionPath, normalizedWorkspace(), rootStamp.trim())) return { exists: false, ready: false };
  if (marker === agent || marker === agentType) {
    if (running === 'starting' && !shell) {
      await tmux(['set-option', '-p', '-t', tmuxPaneTarget(name), '@tmux_agents_running', '1']);
      return { exists: true, ready: true, ...base };
    }
    return { exists: true, ready: running === '1', ...base };
  }
  // A pane already claimed by another agent must never read as this one. A
  // disabled built-in still owns its marked panes, or turning an agent off
  // would hand its session to whichever other pane pattern happens to match.
  const markerType = agentTypeOf(marker) || marker;
  const claimedByOther = marker && (AGENTS[markerType] || BUILTIN_AGENTS[markerType]) && markerType !== agentType;
  const identityKey = [serverPid, name, created, panePid].join(":");
  if (shell) paneIdentityCache.delete(identityKey); // the agent exited
  let direct = false;
  if (!claimedByOther) {
    direct = paneLooksLikeAgent(agentType, command, title);
    if (direct) {
      // Panes killed without a shell fallback (kill-pane, kill-server, reboot)
      // never hit the delete above — cap the cache so weeks of session churn
      // cannot accumulate stale identities. FIFO drop of the oldest.
      if (paneIdentityCache.size >= 256) paneIdentityCache.delete(paneIdentityCache.keys().next().value);
      paneIdentityCache.set(identityKey, agentType);
    }
    else if (!shell && paneIdentityCache.get(identityKey) === agentType) direct = true;
  }
  return { exists: true, ready: direct, ...base };
}

// Env prefix for the launch command line: empty for every agent except hermes,
// which gets HERMES_HOME=<profile dir> HERMES_PROFILE=<slug>.
async function launchEnvPrefix(agent) {
  if ((agentTypeOf(agent) || agent) !== 'hermes') return '';
  const cwd = workspaceFolder();
  if (!cwd) return '';
  const slug = hermesProfileSlug(cwd);
  if (!(await ensureHermesProfile(slug))) return '';
  return `HERMES_HOME=${shellQuote(hermesProfileHome(slug))} HERMES_PROFILE=${slug} `;
}

module.exports = {
  launchArgs, paneLooksLikeAgent, paneIdentity, identityMatches, agentSessionInfo, launchEnvPrefix,
};
