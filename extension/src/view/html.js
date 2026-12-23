'use strict';

// ClaudeTmuxView methods:
// the webview markup.
// Installed on the class prototype by ./index.js; `this` is the view provider.

const vscode = require('vscode');
const crypto = require('crypto');
const { cfg } = require('../config');
const { AGENTS, AGENT_IDS, derivedAccent, accentChannels, derivedMark } = require('../agents');

module.exports = {
  html(webview) {
    const asset = (f) => webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'media', f));
    const nonce = crypto.randomBytes(16).toString('hex');

    // Match the official terminal's font so Nerd Font / Powerline glyphs render.
    const settings = cfg();
    const termCfg = vscode.workspace.getConfiguration('terminal.integrated');
    const fallback = 'ui-monospace, "SF Mono", Menlo, Monaco, "Cascadia Mono", Consolas, "DejaVu Sans Mono", monospace';
    const rawFont = (settings.get('fontFamily') || '').trim() || (termCfg.get('fontFamily') || '').trim() || fallback;
    let fontFamily = /^[A-Za-z0-9\s,"'._-]+$/.test(rawFont) ? rawFont : fallback;
    if (!/monospace\s*$/.test(fontFamily)) fontFamily += ', monospace';
    const rawFontSize = Number((settings.get('fontSize') || 0) || termCfg.get('fontSize') || 12);
    const fontSize = Number.isFinite(rawFontSize) ? Math.max(6, Math.min(48, rawFontSize)) : 12;
    const rawCursor = settings.get('cursorStyle');
    const cursorStyle = ['block', 'bar', 'underline'].includes(rawCursor) ? rawCursor : 'block';
    const flag = (key) => (settings.get(key) === false ? '0' : '1');
    const palette = settings.get('ansiPalette') === 'terminal' ? 'terminal' : 'theme';

    const csp = [
      `default-src 'none'`,
      `img-src ${webview.cspSource}`,
      `font-src ${webview.cspSource}`,
      `style-src ${webview.cspSource} 'unsafe-inline'`,
      `script-src 'nonce-${nonce}'`,
    ].join('; ');

    // Everything agent-shaped in the markup is generated from the registry, so
    // the webview never hardcodes a roster. Ids/labels are registry constants
    // (no user input), and the roster also travels as a data attribute the
    // script parses to build its per-agent state.
    const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;')
      .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    // canStart is false for a free-mode agent: its session is the user's, so
    // there is nothing for AgentMux to launch or resume — the tab simply
    // appears once that session is running.
    const roster = AGENT_IDS.map((agent) => ({
      id: agent,
      label: AGENTS[agent].label,
      mark: AGENTS[agent].mark || derivedMark(AGENTS[agent].label, agent),
      accent: AGENTS[agent].accent || derivedAccent(agent),
      // JSON-encoded into the data attribute: the escape byte travels as the
      // six characters of its \u escape, so no control character reaches the markup.
      modEnter: AGENTS[agent].modEnter || '',
      canStart: !AGENTS[agent].attachSession,
      canList: !!AGENTS[agent].listSessions,
      canResumeLatest: !!AGENTS[agent].resumeLatest && !AGENTS[agent].attachSession,
      installCmd: AGENTS[agent].installCmd || '',
      custom: !!AGENTS[agent].custom,
    }));
    // The accent travels as channels so the stylesheet can build any alpha from
    // it; container queries then swap the label for the mark once a tab is too
    // narrow to say anything useful.
    const tabsHtml = roster.map((a) => `
      <button id="tab-${esc(a.id)}" class="agent-tab hidden" role="tab" data-agent="${esc(a.id)}" aria-selected="false" aria-controls="screen" style="--agent-accent: ${esc(accentChannels(a.accent))}">
        <span class="agent-mark" aria-hidden="true">${esc(a.mark)}</span><span class="agent-text"><span class="agent-label">${esc(a.label)}</span><span class="agent-subtitle"></span></span><span class="writer-mark" aria-hidden="true">◆</span><span class="agent-state" aria-hidden="true"></span><span class="tab-close" role="button" tabindex="-1" title="Kill session" aria-label="Kill ${esc(a.label)}">×</span>
      </button>`).join('');
    // The same accent leads every entry that names an agent, so the launcher
    // and the tabs teach the same colour.
    const swatch = (a) => `<i class="agent-swatch" aria-hidden="true" style="--agent-accent: ${esc(accentChannels(a.accent))}"></i>`;
    const launchMenuHtml = roster.filter((a) => a.canStart).map((a) => `
        <button role="menuitem" data-action="startNew" data-agent="${esc(a.id)}" data-kind="start">${swatch(a)}<span class="launch-item-label">Start ${esc(a.label)}</span><span class="launch-count hidden"></span></button>`
      + (a.canList || a.canResumeLatest
        ? `\n        <button role="menuitem" data-action="attach" data-agent="${esc(a.id)}" data-create-new="1" data-kind="resume">${swatch(a)}<span class="launch-item-label">Resume ${esc(a.label)}…</span></button>`
        : '')).join('');
    // Free mode belongs in this menu, not only in the command palette: "add a
    // tab for a tmux session I already have" is the same intent as "start an
    // agent", and until now the only way to reach it was knowing the command's
    // name. The Remove entry appears only once there is something to remove.
    const freeMenuHtml = `
        <div class="launch-sep" role="separator"></div>
        <button role="menuitem" data-action="startInFolder" title="Start an agent in a subfolder of this workspace instead of its root"><i class="agent-swatch swatch-none" aria-hidden="true"></i>New agent in folder…</button>
        <button role="menuitem" data-action="addTmuxSession"><i class="agent-swatch swatch-none" aria-hidden="true"></i>Mirror a tmux session…</button>`
      + (roster.some((a) => a.custom)
        ? `
        <button role="menuitem" data-action="removeCustomAgent"><i class="agent-swatch swatch-none" aria-hidden="true"></i>Remove a custom agent…</button>`
        : '');
    const launcherHtml = roster.filter((a) => a.canStart).map((a, i) =>
      `\n            <button data-launch-agent="${esc(a.id)}" style="--i:${i}">${swatch(a)}<span class="launch-label">Start ${esc(a.label)}</span>`
      + (i < 9 ? `<kbd aria-hidden="true">${i + 1}</kbd>` : '') + '</button>').join('');
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${asset('main.css')}">
<style nonce="${nonce}">
  #screen, #status-name, .card-sub, .sess-name { font-family: ${fontFamily}; }
  #screen { font-size: ${fontSize}px; }
</style>
</head>
<body>
  <div id="app" data-cursor="${cursorStyle}" data-links="${flag('fileLinks')}" data-palette="${palette}" data-agents="${esc(JSON.stringify(roster))}">
    <div id="agent-tabs" role="tablist" aria-label="Tmux agent"><div id="tab-list" class="tab-list">${tabsHtml}</div>
      <button id="tab-add" class="tab-add" type="button" aria-label="Start an agent, or mirror a tmux session" title="Start an agent instance, or mirror a tmux session" aria-expanded="false" aria-controls="agent-launch-menu">＋</button>
      <div id="agent-launch-menu" class="launch-menu hidden" role="menu">${launchMenuHtml}${freeMenuHtml}
      </div>
    </div>
    <div id="tab-context-menu" class="tab-context-menu hidden" role="menu" aria-label="Tab actions">
      <button role="menuitem" data-tab-action="copyConversation">Copy conversation</button>
      <button role="menuitem" data-tab-action="openConversation">Open conversation in editor</button>
      <div class="launch-sep" role="separator"></div>
      <button role="menuitem" data-tab-action="renameInstance">Rename tab…</button>
      <button role="menuitem" data-tab-action="killInstance" class="danger">Kill session</button>
    </div>
    <div id="screen-wrap">
      <div id="terminal">
        <div id="history-spacer" aria-hidden="true"></div>
        <div id="screen" tabindex="0" role="tabpanel" aria-label="Tmux terminal mirror" title="F6 moves focus out of the mirror"></div>
        <div id="cursor"></div>
      </div>
      <div id="hint">click to type</div>

      <div id="prompt-recall" class="hidden" role="dialog" aria-label="Prompt history">
        <input id="recall-filter" type="text" placeholder="Recall a prompt… (Esc to close)" aria-label="Filter prompt history" />
        <div id="recall-list"></div>
      </div>

      <div id="timeline" class="hidden" role="dialog" aria-label="Session timeline">
        <div id="timeline-head">
          <span class="tl-title">Timeline</span>
          <span class="tl-actions"><button id="timeline-clear">Clear</button><button id="timeline-close" aria-label="Close timeline">✕</button></span>
        </div>
        <div id="timeline-list"></div>
      </div>

      <div id="overlay" class="hidden">
        <div class="card">
          <div class="card-logo">
            <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
              <rect x="2.5" y="4.5" width="19" height="15" rx="3" stroke="currentColor" stroke-width="1.6"/>
              <path fill="currentColor" fill-rule="evenodd" d="M13.8 5.2 H18.6 A2.6 2.6 0 0 1 21.2 7.8 V16.2 A2.6 2.6 0 0 1 18.6 18.8 H13.8 Z M17.5 10 L18 11.5 L19.5 12 L18 12.5 L17.5 14 L17 12.5 L15.5 12 L17 11.5 Z"/>
            </svg>
          </div>
          <div class="card-title" id="overlay-title">Attach to an agent session</div>
          <div class="card-sub" id="overlay-folder"></div>
          <div id="preflight" class="hidden" aria-label="Environment check"></div>
          <input id="session-filter" class="hidden" type="text" placeholder="Filter sessions…" aria-label="Filter sessions" />
          <div id="session-list" aria-label="Existing agent sessions"></div>
          <div id="launcher-actions" class="card-actions hidden">${launcherHtml}
          </div>
          <div class="card-actions">
            <button id="btn-start" class="primary">＋ Start new session</button>
            <button id="btn-resume" class="hidden">↩ Resume previous session</button>
          </div>
        </div>
      </div>
    </div>

    <div id="statusbar">
      <span id="status-name" title="tmux session"></span>
      <span id="status-right">
        <button id="btn-copy-conv" class="footer-action" title="Copy conversation to clipboard" aria-label="Copy conversation to clipboard"><svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><rect x="5" y="5" width="8.5" height="9" rx="1.4" stroke="currentColor" stroke-width="1.3"/><path d="M3.5 11H3a1 1 0 0 1-1-1V3a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v.5" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/></svg></button>
        <button id="btn-open-conv" class="footer-action" title="Open conversation in editor" aria-label="Open conversation in editor"><svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M4 2.5h5l3 3V13a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V3.5a1 1 0 0 1 1-1Z" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/><path d="M9 2.5v3h3M5.5 8.5h5M5.5 11h3.5" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/></svg></button>
        <button id="btn-timeline" class="footer-action" title="Session timeline" aria-label="Session timeline">◷</button>
        <button id="btn-arbiter" class="footer-action" title="Ask the agents (arbiter)" aria-label="Ask the agents">⚖</button>
        <button id="btn-findings" class="footer-action hidden" title="Request findings and hand back" aria-label="Request findings and hand back">↩</button>
        <button id="btn-pair" class="footer-action" title="Hand off to the other agent" aria-label="Hand off to the other agent">⇄</button>
        <button id="btn-unlock" class="footer-action hidden" title="Release Pair Mode lock" aria-label="Release Pair Mode lock">◇</button>
        <button id="btn-others" class="footer-others hidden" aria-label="Agents in other workspaces"></button>
        <span id="status-limits" title=""></span>
        <span id="status-meta"></span>
        <span id="status-state"><span class="dot" id="status-dot"></span><span id="status-label">connecting…</span><span id="status-live" class="sr-only" role="status" aria-live="polite"></span></span>
      </span>
    </div>

    <div id="arbiter-modal" class="modal hidden" role="dialog" aria-modal="true" aria-labelledby="arbiter-title">
      <div class="modal-card">
        <div class="modal-title" id="arbiter-title">Ask the agents</div>
        <div class="modal-meta" id="arbiter-meta">One question, two independent answers, no file changes. The winner becomes Pair Mode writer.</div>
        <div id="arbiter-body">
          <textarea id="arbiter-text" spellcheck="false" placeholder="Design question, bug diagnosis, 'which approach is right'…"></textarea>
        </div>
        <div id="arbiter-error" class="modal-error hidden" role="alert"></div>
        <div class="modal-actions">
          <button id="arbiter-cancel">Cancel</button>
          <button id="arbiter-send" class="primary">Ask the agents</button>
        </div>
      </div>
    </div>

    <div id="handoff-modal" class="modal hidden" role="dialog" aria-modal="true" aria-labelledby="handoff-title">
      <div class="modal-card">
        <div class="modal-title" id="handoff-title">AgentMux handoff</div>
        <div class="modal-meta" id="handoff-meta"></div>
        <label id="handoff-target-label" for="handoff-target" class="hidden">Hand off to</label>
        <select id="handoff-target" class="hidden"></select>
        <label id="handoff-mode-label" for="handoff-mode">Mode</label>
        <select id="handoff-mode">
          <option value="continue">Continue task</option>
          <option value="reviewFix">Review &amp; Fix</option>
          <option value="reviewOnly">Review only</option>
        </select>
        <label id="handoff-text-label" for="handoff-text">Message — fully editable before sending</label>
        <textarea id="handoff-text" spellcheck="false"></textarea>
        <div id="handoff-error" class="modal-error hidden" role="alert"></div>
        <div class="modal-actions">
          <button id="handoff-cancel">Cancel</button>
          <button id="handoff-send" class="primary">Send handoff</button>
        </div>
      </div>
    </div>
  </div>
  <script nonce="${nonce}" src="${asset('main.js')}"></script>
</body>
</html>`;
  },
};
