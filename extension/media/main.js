(function () {
  const vscode = acquireVsCodeApi();
  const wrap = document.getElementById('screen-wrap');
  const historySpacer = document.getElementById('history-spacer');
  const screen = document.getElementById('screen');
  const cursorEl = document.getElementById('cursor');
  const overlay = document.getElementById('overlay');
  const overlayTitle = document.getElementById('overlay-title');
  const overlayFolder = document.getElementById('overlay-folder');
  const sessionList = document.getElementById('session-list');
  const sessionFilter = document.getElementById('session-filter');
  const btnStart = document.getElementById('btn-start');
  const btnResume = document.getElementById('btn-resume');
  const launcherActions = document.getElementById('launcher-actions');
  const tabAdd = document.getElementById('tab-add');
  const launchMenu = document.getElementById('agent-launch-menu');
  const tabContextMenu = document.getElementById('tab-context-menu');
  const btnCopyConv = document.getElementById('btn-copy-conv');
  const btnOpenConv = document.getElementById('btn-open-conv');
  const btnPair = document.getElementById('btn-pair');
  const btnUnlock = document.getElementById('btn-unlock');
  const handoffModal = document.getElementById('handoff-modal');
  const handoffTitle = document.getElementById('handoff-title');
  const handoffMode = document.getElementById('handoff-mode');
  const handoffModeLabel = document.getElementById('handoff-mode-label');
  const handoffTarget = document.getElementById('handoff-target');
  const handoffTargetLabel = document.getElementById('handoff-target-label');
  const handoffText = document.getElementById('handoff-text');
  const handoffTextLabel = document.getElementById('handoff-text-label');
  const handoffSend = document.getElementById('handoff-send');
  const handoffCancel = document.getElementById('handoff-cancel');
  const handoffError = document.getElementById('handoff-error');
  const handoffMeta = document.getElementById('handoff-meta');
  const statusName = document.getElementById('status-name');
  const statusMeta = document.getElementById('status-meta');
  const statusLimits = document.getElementById('status-limits');
  const statusDot = document.getElementById('status-dot');
  const statusLabel = document.getElementById('status-label');
  const app = document.getElementById('app');
  const hintEl = document.getElementById('hint');
  const statusLive = document.getElementById('status-live');
  const recallEl = document.getElementById('prompt-recall');
  const recallFilter = document.getElementById('recall-filter');
  const recallList = document.getElementById('recall-list');
  const preflightEl = document.getElementById('preflight');
  const tabList = document.getElementById('tab-list');
  const allTabs = () => [...(tabList || document).querySelectorAll('.agent-tab')];
  const cursorStyle = (app && app.dataset.cursor) || 'block';
  const FLAGS = {
    links: app?.dataset.links !== '0',
  };
  // The agent roster comes from the host registry, so this file never hardcodes
  // which agents exist. Each entry:
  // { id, label, canStart, canList, canResumeLatest, installCmd }.
  let AGENT_LIST = [];
  try { AGENT_LIST = JSON.parse(app?.dataset.agents || '[]'); } catch { AGENT_LIST = []; }
  if (!AGENT_LIST.length) AGENT_LIST = [{ id: 'claude', label: 'Claude', canList: true, canResumeLatest: false }];
  const AGENT_IDS = AGENT_LIST.map((a) => a.id);
  const BASE_AGENT_SET = new Set(AGENT_IDS);
  let INSTANCE_IDS = [...AGENT_IDS];
  const AGENT_LABELS = {};
  const AGENT_META = {};
  const BASE_AGENT_LABELS = {};
  for (const a of AGENT_LIST) {
    AGENT_LABELS[a.id] = a.label;
    BASE_AGENT_LABELS[a.id] = a.label;
    AGENT_META[a.id] = { ...a, agentType: a.id };
  }
  const byAgent = (make) => {
    const out = {};
    for (const id of AGENT_IDS) out[id] = make(id);
    return out;
  };
  // Element lookups resolved once for base agents; extra instances register dynamically.
  const TAB_EL = byAgent((id) => document.getElementById(`tab-${id}`));
  const LAUNCH_BTN = byAgent((id) => [...launchMenu.querySelectorAll(`button[data-agent="${id}"]`)]);
  let activeAgent = AGENT_IDS.includes('claude') ? 'claude' : AGENT_IDS[0];
  let writerAgent = null;
  let handoffPhase = null;
  let handoffDraft = null;
  let handoffCurrentMode = 'continue';
  let arbiterPhase = null;
  let arbiterParticipants = [];
  let arbiterState = null; // { id, phase }
  const agentPresence = byAgent(() => ({ present: false, status: 'idle' }));
  const scrollState = byAgent(() => ({
    top: 0, follow: true, historyMode: false, historyAvailable: 0, pendingHistory: false,
    alternateOn: false, mouseAny: false, mouseSgr: false,
  }));
  const frameCache = byAgent(() => ({ frame: null, meta: '', name: '', latencyMs: 0 }));

  function inferBaseType(id, explicitType) {
    if (explicitType && AGENT_META[explicitType]) return explicitType;
    if (BASE_AGENT_SET.has(id)) return id;
    const m = /^([a-z][a-z0-9_-]*)-\d+$/.exec(id || '');
    if (m && BASE_AGENT_SET.has(m[1])) return m[1];
    return id;
  }

  function ensureInstanceUi(id, info = null) {
    if (!id) return null;
    const baseType = inferBaseType(id, info?.agentType);
    const baseMeta = AGENT_META[baseType] || { id: baseType, label: baseType, mark: baseType.slice(0, 2).toUpperCase(), modEnter: '' };
    const label = info?.label || AGENT_LABELS[id] || baseMeta.label || id;
    AGENT_LABELS[id] = label;
    AGENT_META[id] = { ...baseMeta, ...(AGENT_META[id] || {}), id, agentType: baseType, label };
    if (!agentPresence[id]) agentPresence[id] = { present: false, status: 'idle', agentType: baseType };
    if (!scrollState[id]) {
      scrollState[id] = {
        top: 0, follow: true, historyMode: false, historyAvailable: 0, pendingHistory: false,
        alternateOn: false, mouseAny: false, mouseSgr: false,
      };
    }
    if (!frameCache[id]) frameCache[id] = { frame: null, meta: '', name: '', latencyMs: 0 };
    if (!TAB_EL[id] && tabList) {
      const btn = document.createElement('button');
      btn.id = `tab-${id}`;
      btn.className = 'agent-tab hidden';
      btn.setAttribute('role', 'tab');
      btn.dataset.agent = id;
      btn.setAttribute('aria-selected', 'false');
      btn.setAttribute('aria-controls', 'screen');
      const channels = info?.accentChannels || TAB_EL[baseType]?.style.getPropertyValue('--agent-accent') || '128, 128, 128';
      btn.style.setProperty('--agent-accent', channels);
      const mark = info?.mark || baseMeta.mark || id.slice(0, 2).toUpperCase();
      btn.innerHTML = `<span class="agent-mark" aria-hidden="true">${esc(mark)}</span>`
        + `<span class="agent-text"><span class="agent-label">${esc(label)}</span><span class="agent-subtitle"></span></span>`
        + '<span class="writer-mark" aria-hidden="true">◆</span>'
        + '<span class="agent-state" aria-hidden="true"></span>'
        + `<span class="tab-close" role="button" tabindex="-1" title="Kill session" aria-label="Kill ${esc(label)}">×</span>`;
      tabList.appendChild(btn);
      TAB_EL[id] = btn;
    }
    return TAB_EL[id];
  }

  function pruneExtraInstances(keepSet) {
    for (const id of Object.keys(TAB_EL)) {
      if (BASE_AGENT_SET.has(id) || keepSet.has(id)) continue;
      TAB_EL[id]?.remove();
      delete TAB_EL[id];
      delete agentPresence[id];
      delete scrollState[id];
      delete frameCache[id];
      delete AGENT_META[id];
      delete AGENT_LABELS[id];
    }
  }
  let renderedLineCount = 0;
  // Programmatic scrolls are recognised by the position they wrote, not by a
  // consume-once flag: a user scroll coalesced with our write used to be
  // swallowed whole, leaving `follow` stale and the view snapping back.
  let expectedScrollTop = null;
  let scrollFadeTimer = null;
  // Line cache for the delta frame transport: raw '\n' split (including the
  // trailing '' element) of the active agent's current live frame, plus the
  // sequence number it corresponds to. Deltas only apply to an unbroken chain.
  let liveLines = null;
  let liveSeq = 0;

  // ---- char metrics --------------------------------------------------------
  let charW = 7, charH = 14;
  const PAD_X = 8, PAD_Y = 6;

  function measure() {
    const probe = document.createElement('div');
    probe.style.position = 'absolute';
    probe.style.visibility = 'hidden';
    probe.style.whiteSpace = 'pre';
    const cs = getComputedStyle(screen);
    probe.style.fontFamily = cs.fontFamily;
    probe.style.fontSize = cs.fontSize;
    probe.style.lineHeight = cs.lineHeight;
    probe.textContent = 'M'.repeat(40);
    document.body.appendChild(probe);
    charW = probe.getBoundingClientRect().width / 40 || charW;
    probe.textContent = 'M';
    charH = probe.getBoundingClientRect().height || charH;
    document.body.removeChild(probe);
  }

  let lastCols = 0, lastRows = 0;
  let paneCols = 80, paneRows = 24;
  function reportSize() {
    const w = wrap.clientWidth - PAD_X * 2;
    const h = wrap.clientHeight - PAD_Y * 2;
    const cols = Math.max(20, Math.floor(w / charW));
    const rows = Math.max(5, Math.floor(h / charH));
    if (cols !== lastCols || rows !== lastRows) {
      lastCols = cols; lastRows = rows;
      vscode.postMessage({ type: 'resize', cols, rows });
    }
  }
  let resizeTimer = null;
  let resizeFrame = null;
  let resizeNeedsMeasure = false;
  function scheduleReportSize(remeasure = false) {
    resizeNeedsMeasure = resizeNeedsMeasure || remeasure;
    if (resizeTimer !== null) clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      resizeTimer = null;
      if (resizeFrame !== null) cancelAnimationFrame(resizeFrame);
      resizeFrame = requestAnimationFrame(() => {
        resizeFrame = null;
        if (resizeNeedsMeasure) measure();
        resizeNeedsMeasure = false;
        reportSize();
      });
    }, 80);
  }

  // ---- ANSI colour palette (themed where possible) -------------------------
  const NAMES = ['Black','Red','Green','Yellow','Blue','Magenta','Cyan','White'];
  // 'theme' remaps ANSI onto the VS Code terminal theme (default, matches the
  // rest of the editor). 'terminal' uses the classic xterm palette, so the
  // mirror shows the colours the program actually asked for — what you would
  // see attaching to the same tmux session in a real terminal.
  const XTERM = [
    ['#000000', '#cd0000', '#00cd00', '#cdcd00', '#0000ee', '#cd00cd', '#00cdcd', '#e5e5e5'],
    ['#7f7f7f', '#ff0000', '#00ff00', '#ffff00', '#5c5cff', '#ff00ff', '#00ffff', '#ffffff'],
  ];
  const useXterm = app?.dataset.palette === 'terminal';
  function basic(i, bright) {
    if (useXterm) return XTERM[bright ? 1 : 0][i];
    return `var(--vscode-terminal-ansi${bright ? 'Bright' : ''}${NAMES[i]})`;
  }
  function xterm256(n) {
    if (n < 16) return basic(n % 8, n >= 8);
    if (n >= 232) { const v = 8 + (n - 232) * 10; return `rgb(${v},${v},${v})`; }
    const c = n - 16;
    const r = Math.floor(c / 36), g = Math.floor((c % 36) / 6), b = c % 6;
    const conv = (x) => (x === 0 ? 0 : 55 + x * 40);
    return `rgb(${conv(r)},${conv(g)},${conv(b)})`;
  }

  function defaultStyle() {
    return { fg: null, bg: null, bold: false, dim: false, italic: false, underline: false, inverse: false };
  }
  function applySGR(st, codes) {
    for (let i = 0; i < codes.length; i++) {
      const c = codes[i];
      if (c === 0) Object.assign(st, defaultStyle());
      else if (c === 1) st.bold = true;
      else if (c === 2) st.dim = true;
      else if (c === 3) st.italic = true;
      else if (c === 4) st.underline = true;
      else if (c === 7) st.inverse = true;
      else if (c === 22) { st.bold = false; st.dim = false; }
      else if (c === 23) st.italic = false;
      else if (c === 24) st.underline = false;
      else if (c === 27) st.inverse = false;
      else if (c >= 30 && c <= 37) st.fg = basic(c - 30, false);
      else if (c === 39) st.fg = null;
      else if (c >= 40 && c <= 47) st.bg = basic(c - 40, false);
      else if (c === 49) st.bg = null;
      else if (c >= 90 && c <= 97) st.fg = basic(c - 90, true);
      else if (c >= 100 && c <= 107) st.bg = basic(c - 100, true);
      else if (c === 38 || c === 48) {
        const isFg = c === 38, mode = codes[i + 1];
        if (mode === 5) { const col = xterm256(codes[i + 2] | 0); if (isFg) st.fg = col; else st.bg = col; i += 2; }
        else if (mode === 2) { const col = `rgb(${codes[i+2]|0},${codes[i+3]|0},${codes[i+4]|0})`; if (isFg) st.fg = col; else st.bg = col; i += 4; }
      }
    }
  }
  function styleToCss(st) {
    let fg = st.fg, bg = st.bg;
    if (st.inverse) {
      fg = st.bg || 'var(--vscode-editor-background)';
      bg = st.fg || 'var(--vscode-editor-foreground)';
    }
    let s = '';
    if (fg) s += `color:${fg};`;
    if (bg) s += `background:${bg};`;
    if (st.bold) s += 'font-weight:bold;';
    if (st.dim) s += 'opacity:0.7;';
    if (st.italic) s += 'font-style:italic;';
    if (st.underline) s += 'text-decoration:underline;';
    return s;
  }

  const ESC = '\x1b';
  // One pass instead of four: this runs on every changed row.
  const ESCAPE_CHARS = /[&<>"]/g;
  function esc(s) {
    return String(s).replace(ESCAPE_CHARS, (c) => (c === '&' ? '&amp;' : c === '<' ? '&lt;' : c === '>' ? '&gt;' : '&quot;'));
  }

  // Hot path: every changed row goes through here. Text is copied out in
  // slices between escapes rather than one character at a time, CSI final
  // bytes are found by char code (0x40–0x7E, per ECMA-48) instead of a regex
  // per byte, and a run whose style is the default is emitted bare — no empty
  // <span> per \x1b[0m, which on a colourful TUI was a third of the row's nodes.
  function renderLine(line) {
    if (line.indexOf(ESC) < 0) {
      return esc(line.indexOf('\r') < 0 ? line : line.replace(/\r/g, ''));
    }
    const out = [];
    const st = defaultStyle();
    let css = '';
    let segStart = 0;
    const n = line.length;
    const emit = (end) => {
      if (end <= segStart) return;
      let text = line.slice(segStart, end);
      if (text.indexOf('\r') >= 0) text = text.replace(/\r/g, '');
      if (!text) return;
      out.push(css ? `<span style="${css}">${esc(text)}</span>` : esc(text));
    };
    for (let i = 0; i < n; i++) {
      if (line.charCodeAt(i) !== 27) continue;
      emit(i);
      if (line.charCodeAt(i + 1) === 91) { // '['
        let j = i + 2;
        let c = line.charCodeAt(j);
        while (j < n && !(c >= 0x40 && c <= 0x7e)) c = line.charCodeAt(++j);
        if (c === 109) { // 'm'
          const params = line.slice(i + 2, j);
          const codes = params === '' ? [0] : params.split(';').map((x) => (x === '' ? 0 : parseInt(x, 10)));
          applySGR(st, codes);
          css = styleToCss(st);
        }
        i = j;
      } else if (line.charCodeAt(i + 1) === 93 || line.charCodeAt(i + 1) === 80) { // ']' OSC, 'P' DCS
        // Hyperlinks (OSC 8) and other string sequences end at BEL or ST. An
        // unterminated one means the sequence continues on the next line, so
        // swallow the rest of this one instead of printing payload as text.
        let j = i + 2;
        while (j < n) {
          const cc = line.charCodeAt(j);
          if (cc === 7 || (cc === 27 && line.charCodeAt(j + 1) === 92)) break;
          j++;
        }
        if (j >= n) i = n - 1;
        else i = line.charCodeAt(j) === 7 ? j : j + 1;
      } else if (line.charCodeAt(i + 1) >= 0x28 && line.charCodeAt(i + 1) <= 0x2f) {
        i += 2; // ESC ( B and friends: a two-byte intermediate then a final
      } else {
        i += 1;
      }
      segStart = i + 1;
    }
    emit(n);
    return out.join('');
  }
  // ---- clickable file paths -------------------------------------------------
  // Wrap path-like tokens (with a '/' or a ':line' suffix) in spans; the host
  // verifies existence before opening, so false positives cost nothing.
  const PATH_RE = /(?:[\w.~-]+\/)*[\w-][\w.-]*\.[A-Za-z0-9]{1,8}(?::\d+(?::\d+)?)?/g;
  function linkifyRow(row, raw) {
    if (!FLAGS.links) return;
    const text = raw !== undefined ? raw : row.textContent;
    if (!text || text.indexOf('.') < 0 || text.length > 500) return;
    PATH_RE.lastIndex = 0;
    if (!PATH_RE.test(text)) return;
    // Text nodes in document order — a plain childNodes walk instead of a
    // TreeWalker per changed row (this runs per streamed line containing '.').
    const nodes = [];
    const stack = [row];
    while (stack.length) {
      const n = stack.pop();
      if (n.nodeType === 3) nodes.push(n);
      else for (let i = n.childNodes.length - 1; i >= 0; i--) stack.push(n.childNodes[i]);
    }
    for (const textNode of nodes) {
      const value = textNode.nodeValue;
      PATH_RE.lastIndex = 0;
      let match;
      let last = 0;
      let frag = null;
      while ((match = PATH_RE.exec(value))) {
        const token = match[0];
        if (!token.includes('/') && !/:\d/.test(token)) continue; // bare words stay prose
        if (!frag) frag = document.createDocumentFragment();
        if (match.index > last) frag.appendChild(document.createTextNode(value.slice(last, match.index)));
        const parts = token.match(/^(.*?)(?::(\d+))?(?::(\d+))?$/);
        const span = document.createElement('span');
        span.className = 'path-link';
        span.textContent = token;
        span.dataset.path = parts[1];
        if (parts[2]) span.dataset.line = parts[2];
        if (parts[3]) span.dataset.col = parts[3];
        frag.appendChild(span);
        last = match.index + token.length;
      }
      if (!frag) continue;
      if (last < value.length) frag.appendChild(document.createTextNode(value.slice(last)));
      textNode.parentNode.replaceChild(frag, textNode);
    }
  }

  // ---- virtualized scrollback ------------------------------------------------
  // History captures can be thousands of fixed-height lines; render only the
  // viewport (plus overscan) between two spacers instead of materializing all.
  const VIRT_MIN = 300;
  const VIRT_OVERSCAN = 30;
  let virt = null; // { lines, start, end, spacerTop, spacerBottom }
  let virtScrollFrame = null;
  let liveSpacerRows = 0;

  function resetHistorySpacer() {
    liveSpacerRows = 0;
    if (historySpacer) historySpacer.style.height = '0px';
  }

  // Reserve the tmux scrollback height above the live pane so the browser
  // shows a real, draggable vertical scrollbar even before history is loaded.
  function syncHistorySpacer(rows) {
    const next = Math.max(0, rows | 0);
    if (next === liveSpacerRows) return;
    const prevPx = liveSpacerRows * charH;
    const nextPx = next * charH;
    liveSpacerRows = next;
    if (historySpacer) historySpacer.style.height = nextPx ? `${nextPx}px` : '0px';
    const state = scrollState[activeAgent];
    if (state && state.follow) {
      setScrollTop(wrap.scrollHeight);
    } else if (prevPx !== nextPx) {
      setScrollTop(wrap.scrollTop + (nextPx - prevPx));
    }
  }

  function exitVirtual() {
    if (!virt) return;
    virt = null;
    screen.replaceChildren();
  }

  // Emptying the mirror must also drop the virtualized-history state and any
  // frame held back while a selection was active: leaving the spacers behind
  // made the next scroll throw, and a stale pending frame could resurrect a
  // dead session's output.
  function clearScreen() {
    exitVirtual();
    resetHistorySpacer();
    screen.replaceChildren();
    pendingFrame = null;
    liveLines = null;
    renderedLineCount = 0;
  }

  function updateVirtualWindow(force) {
    if (!virt) return;
    const total = virt.lines.length;
    const viewRows = Math.ceil(wrap.clientHeight / charH) || 24;
    let start = Math.floor((wrap.scrollTop - PAD_Y) / charH) - VIRT_OVERSCAN;
    start = Math.max(0, Math.min(start, Math.max(0, total - viewRows - VIRT_OVERSCAN)));
    const end = Math.min(total, start + viewRows + VIRT_OVERSCAN * 2);
    if (!force && start === virt.start && end === virt.end) return;
    virt.start = start;
    virt.end = end;
    virt.spacerTop.style.height = (start * charH) + 'px';
    virt.spacerBottom.style.height = ((total - end) * charH) + 'px';
    const needed = end - start;
    const rows = [];
    let row = virt.spacerTop.nextSibling;
    while (row && row !== virt.spacerBottom) { rows.push(row); row = row.nextSibling; }
    while (rows.length > needed) rows.pop().remove();
    while (rows.length < needed) {
      const fresh = document.createElement('div');
      fresh.className = 'row';
      screen.insertBefore(fresh, virt.spacerBottom);
      rows.push(fresh);
    }
    for (let i = 0; i < needed; i++) {
      const raw = virt.lines[start + i];
      if (rows[i]._raw !== raw) {
        rows[i]._raw = raw;
        rows[i].innerHTML = renderLine(raw) || '&nbsp;';
        if (FLAGS.links && raw.indexOf('.') >= 0) linkifyRow(rows[i], raw);
      }
    }
  }

  function render(frame) {
    const lines = Array.isArray(frame) ? frame.slice() : frame.split('\n');
    if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
    const st = scrollState[activeAgent];
    const seam = st.pendingHistory && st.historyMode;
    const prevSpacerPx = liveSpacerRows * charH;
    const prevFromBottom = Math.max(0, wrap.scrollHeight - wrap.clientHeight - wrap.scrollTop);
    if (st.historyMode) {
      resetHistorySpacer();
    } else {
      syncHistorySpacer(st.alternateOn ? 0 : st.historyAvailable);
    }
    if (lines.length > VIRT_MIN && st.historyMode) {
      screen.replaceChildren();
      virt = {
        lines, start: -1, end: -1,
        spacerTop: document.createElement('div'),
        spacerBottom: document.createElement('div'),
      };
      screen.appendChild(virt.spacerTop);
      screen.appendChild(virt.spacerBottom);
      renderedLineCount = lines.length;
      updateVirtualWindow(true);
    } else {
      exitVirtual();
      for (let i = 0; i < lines.length; i++) {
        let row = screen.children[i];
        if (!row) {
          row = document.createElement('div');
          row.className = 'row';
          screen.appendChild(row);
        }
        if (row._raw !== lines[i]) {
          row._raw = lines[i];
          row.innerHTML = renderLine(lines[i]) || '&nbsp;';
          if (FLAGS.links && lines[i].indexOf('.') >= 0) linkifyRow(row, lines[i]);
        }
      }
      while (screen.children.length > lines.length) screen.lastElementChild.remove();
      renderedLineCount = lines.length;
    }
    // The seam write has to wait until the scrollable height is real: fresh
    // spacers are heightless until updateVirtualWindow splits them, so a
    // scrollTop written earlier clamps to the top and the capture opens on
    // its oldest rows. Frames too short to scroll (e.g. the cached live frame
    // a fresh webview paints while its history capture is in flight) leave
    // pendingHistory armed for the capture it belongs to.
    if (seam && wrap.scrollHeight > wrap.clientHeight + charH) {
      st.pendingHistory = false;
      st.follow = false;
      const targetTop = (prevSpacerPx > 0 && prevFromBottom > charH * 2)
        ? (wrap.scrollHeight - wrap.clientHeight - prevFromBottom)
        : (wrap.scrollHeight - wrap.clientHeight * 1.8);
      setScrollTop(targetTop);
      if (virt) updateVirtualWindow(true); // paint the window the seam selected
      st.top = wrap.scrollTop;
    }
    const agentAtRender = activeAgent;
    const state = scrollState[agentAtRender];
    requestAnimationFrame(() => {
      if (agentAtRender === activeAgent) {
        if (state.follow) {
          setScrollTop(wrap.scrollHeight);
        }
        // Not following: never write the saved position back. The browser
        // already keeps scrollTop stable across content changes, and
        // re-writing the last saved value here was what yanked the view away
        // from an in-flight scroll gesture while output streamed in.
        state.top = wrap.scrollTop;
      }
      updateCursorVisibility();
    });
  }
  // Apply a line delta directly to the existing rows; false means a row index
  // fell outside the rendered screen and a full render is required instead.
  function patchRows(changes) {
    if (virt) return false; // deltas never target the virtualized history view
    for (const [idx, raw] of changes) {
      const row = screen.children[idx];
      if (!row) return false;
      if (row._raw !== raw) {
        row._raw = raw;
        row.innerHTML = renderLine(raw) || '&nbsp;';
        if (FLAGS.links && raw.indexOf('.') >= 0) linkifyRow(row, raw);
      }
    }
    return true;
  }

  function placeCursor(cx, cy, paneHeight) {
    const historyRows = Math.max(0, renderedLineCount - paneHeight);
    const spacerPx = liveSpacerRows * charH;
    const left = PAD_X + cx * charW, top = spacerPx + PAD_Y + (historyRows + cy) * charH;
    let w = charW, h = charH, t = top;
    if (cursorStyle === 'bar') { w = Math.max(1, Math.round(charW * 0.15)); }
    else if (cursorStyle === 'underline') { h = Math.max(1, Math.round(charH * 0.14)); t = top + charH - h; }
    cursorEl.style.transform = `translate3d(${left}px, ${t}px, 0)`;
    cursorEl.style.width = w + 'px';
    cursorEl.style.height = h + 'px';
  }

  function nearBottom() {
    return wrap.scrollHeight - wrap.clientHeight - wrap.scrollTop <= charH * 2;
  }
  // Without parsed cursor meta the cursor has no known position; hiding it
  // beats painting a stray block at the top-left corner.
  let cursorMetaValid = false;
  function updateCursorVisibility() {
    cursorEl.style.visibility = (cursorMetaValid && scrollState[activeAgent].follow) ? 'visible' : 'hidden';
  }
  function saveScroll() {
    const state = scrollState[activeAgent];
    state.top = wrap.scrollTop;
    state.follow = nearBottom();
  }
  // A programmatic write remembers where it put the viewport; the resulting
  // scroll event is consumed only if it reports that exact position, so a
  // user scroll landing on top of ours is always treated as the user's.
  function setScrollTop(value) {
    const target = Math.max(0, Math.min(value, wrap.scrollHeight - wrap.clientHeight));
    if (Math.abs(wrap.scrollTop - target) < 1) return;
    expectedScrollTop = target;
    wrap.scrollTop = target;
  }
  wrap.addEventListener('scroll', () => {
    // The mirror's scrollbar only shows while a scroll is in flight (or the
    // pointer hovers, handled in CSS) — a static screen keeps no stray track.
    wrap.classList.add('scrolling');
    clearTimeout(scrollFadeTimer);
    scrollFadeTimer = setTimeout(() => wrap.classList.remove('scrolling'), 700);
    if (virt && virtScrollFrame === null) {
      virtScrollFrame = requestAnimationFrame(() => {
        virtScrollFrame = null;
        updateVirtualWindow(false);
      });
    }
    if (expectedScrollTop !== null) {
      const ours = Math.abs(wrap.scrollTop - expectedScrollTop) < 2;
      expectedScrollTop = null;
      if (ours) return;
      // A user scroll landed while our write was in flight: fall through and
      // record it instead of swallowing it.
    }
    saveScroll();
    updateCursorVisibility();
    const st = scrollState[activeAgent];
    if (st && !st.historyMode && !st.pendingHistory && liveSpacerRows > 0 && !nearBottom()) {
      requestHistory();
    }
  });
  function requestHistory() {
    const state = scrollState[activeAgent];
    if (state.historyMode || state.alternateOn || state.historyAvailable <= 0) return false;
    state.historyMode = true;
    state.pendingHistory = true;
    state.follow = false;
    vscode.postMessage({ type: 'historyMode', agent: activeAgent, enabled: true });
    applyPairLock(); // the hint line advertises scrollback mode
    return true;
  }
  function mouseWheelBytes(e, deltaY, state) {
    const up = deltaY < 0;
    if (!state || !state.mouseAny) return up ? '\x1b[5~' : '\x1b[6~';
    const maxCols = Math.max(1, paneCols || lastCols || 80);
    const maxRows = Math.max(1, paneRows || lastRows || 24);
    let col = Math.max(1, Math.floor(maxCols / 2));
    let row = Math.max(1, Math.floor(maxRows / 2));
    if (e && typeof e.clientX === 'number' && typeof e.clientY === 'number') {
      const rect = screen.getBoundingClientRect();
      col = Math.max(1, Math.min(maxCols, Math.floor((e.clientX - rect.left - PAD_X) / charW) + 1));
      row = Math.max(1, Math.min(maxRows, Math.floor((e.clientY - rect.top - PAD_Y) / charH) + 1));
    }
    const btn = up ? 64 : 65;
    if (state.mouseSgr) return `\x1b[<${btn};${col};${row}M`;
    return `\x1b[M${String.fromCharCode(32 + btn, 32 + Math.min(223, col), 32 + Math.min(223, row))}`;
  }
  let lastForwardedWheel = 0;
  let wheelDeltaAccum = 0;
  let wheelLastAt = 0;
  function normalizeWheelDelta(e) {
    if (!e || typeof e.deltaY !== 'number') return 0;
    if (e.deltaMode === 1) return e.deltaY * charH;
    if (e.deltaMode === 2) return e.deltaY * wrap.clientHeight;
    return e.deltaY;
  }
  function forwardWheelToPane(e, state) {
    const dy = normalizeWheelDelta(e);
    if (!dy) return;
    const now = Date.now();
    if (now - wheelLastAt > 250 || (wheelDeltaAccum && Math.sign(wheelDeltaAccum) !== Math.sign(dy))) {
      wheelDeltaAccum = 0;
    }
    wheelLastAt = now;
    wheelDeltaAccum += dy;
    const stepPx = state.mouseAny ? 18 : 24;
    const minInterval = state.mouseAny ? 35 : 80;
    if (Math.abs(wheelDeltaAccum) < stepPx || now - lastForwardedWheel < minInterval) return;
    const ticks = state.mouseAny ? Math.max(1, Math.min(3, Math.floor(Math.abs(wheelDeltaAccum) / stepPx))) : 1;
    const dir = wheelDeltaAccum < 0 ? -1 : 1;
    wheelDeltaAccum = state.mouseAny ? (wheelDeltaAccum - dir * ticks * stepPx) : 0;
    lastForwardedWheel = now;
    const seq = mouseWheelBytes(e, dir, state);
    vscode.postMessage({ type: 'input', agent: activeAgent, data: seq.repeat(ticks), immediate: true });
  }
  wrap.addEventListener('wheel', (e) => {
    if (!overlay.classList.contains('hidden')) return;
    const state = scrollState[activeAgent];
    // Fullscreen TUIs (Claude Code 2.x, OpenCode, etc.) manage their own
    // scrollback inside the alternate screen and expect SGR/X10 mouse wheel
    // events directly instead of tmux history capture or bare PageUp/PageDown.
    if (state.mouseAny && (state.alternateOn || wrap.scrollHeight <= wrap.clientHeight + charH)) {
      e.preventDefault();
      forwardWheelToPane(e, state);
      return;
    }
    if (wrap.scrollHeight > wrap.clientHeight + charH) {
      // Scrollable: the browser scrolls natively, but the intent must be
      // recorded NOW — the scroll event lands a task later, and a frame
      // arriving in between would read a stale `follow` and snap the view to
      // the bottom while the gesture is still mid-flight.
      if (e.deltaY < 0) {
        state.follow = false;
        // At the top edge, wheeling further up asks for scrollback history.
        if (wrap.scrollTop <= 1) requestHistory();
        else if (!state.historyMode && liveSpacerRows > 0) requestHistory();
      } else if (state.historyMode && nearBottom()) {
        // Wheeling down PAST the end of the scrollback is a deliberate "back
        // to live". Merely arriving at the bottom (e.g. momentum overshoot)
        // does not eject you from history any more.
        state.historyMode = false;
        state.follow = true;
        vscode.postMessage({ type: 'historyMode', agent: activeAgent, enabled: false });
        applyPairLock();
      }
      return;
    }
    e.preventDefault();
    if (state.pendingHistory) return;
    if (e.deltaY < 0 && requestHistory()) return;
    forwardWheelToPane(e, state);
  }, { passive: false });

  // ---- selection-aware refresh (so you can copy text from the mirror) -------
  let pendingFrame = null;
  // Serialising the selection (getSelection().toString()) on every frame is
  // wasted work 99% of the time; the answer only changes on selectionchange,
  // so it is computed there and read as a flag from the frame path.
  let selectionActive = false;
  function computeSelection() {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || !sel.anchorNode || !screen.contains(sel.anchorNode)) return false;
    return sel.toString().length > 0;
  }
  function hasSelection() { return selectionActive; }
  document.addEventListener('selectionchange', () => {
    selectionActive = computeSelection();
    if (!selectionActive && pendingFrame != null) {
      if (pendingFrame.agent === activeAgent) {
        if (pendingFrame.useLive && liveLines) render(liveLines);
        else if (pendingFrame.frame != null) render(pendingFrame.frame);
      }
      pendingFrame = null;
    }
  });

  function fmtUptime(sec) {
    if (!sec || sec < 0) return '';
    if (sec < 60) return Math.floor(sec) + 's';
    if (sec < 3600) return Math.floor(sec / 60) + 'm';
    if (sec < 86400) { const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60); return h + 'h' + (m ? ' ' + m + 'm' : ''); }
    return Math.floor(sec / 86400) + 'd';
  }

  // ---- status footer -------------------------------------------------------
  function setStatus(name, cls, label, announce) {
    if (name) statusName.textContent = name;
    const dotClass = 'dot ' + cls + (statusDot.classList.contains('lag') ? ' lag' : '');
    if (statusDot.className !== dotClass) statusDot.className = dotClass;
    if (statusLabel.textContent !== label) statusLabel.textContent = label;
    // The visual label ticks with the uptime; the live region only speaks when
    // the state itself changes, or a screen reader announces every second.
    const spoken = announce === undefined ? label : announce;
    if (statusLive.textContent !== spoken) statusLive.textContent = spoken;
  }
  function clearMeta() {
    if (statusMeta.dataset.text === undefined && !statusMeta.firstChild) return;
    delete statusMeta.dataset.text;
    statusMeta.replaceChildren();
    statusMeta.title = '';
  }
  // Account rate limits as two tiny bars per provider (5h window, week). The
  // number sits beside its bar; the tooltip explains which is which.
  function fmtReset(ms) {
    const d = new Date(ms);
    const today = new Date();
    if (d.toDateString() === today.toDateString()) {
      return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
    }
    return d.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric' });
  }
  // A window's tag comes from its length: providers report anything from 5h
  // to monthly, so the label follows the data, not the slot.
  function limitTag(w) {
    const m = w && w.minutes;
    if (!m) return '';
    if (m >= 43200) return 'mo';
    if (m >= 10080) return 'wk';
    if (m >= 1440) return 'day';
    if (m >= 300) return '5h';
    return `${Math.round(m / 60)}h`;
  }
  function renderLimits(limits) {
    const sig = JSON.stringify(limits || {});
    if (statusLimits.dataset.sig === sig) return;
    statusLimits.dataset.sig = sig;
    const parts = [];
    const tips = [];
    for (const [who, l] of Object.entries(limits || {})) {
      const bars = [];
      [l.primary, l.secondary].forEach((w) => {
        if (!w) return;
        const pct = Math.max(0, Math.min(100, Math.round(w.pct)));
        bars.push(`<span class="lnum${pct >= 80 ? ' hot' : ''}">${pct}%</span>`);
        tips.push(`${who} ${limitTag(w)}: ${pct}%${w.label ? ` · ${w.label}` : w.resetsAt ? ` · resets ${fmtReset(w.resetsAt)}` : ''}`);
      });
      for (const tip of l.tips || []) tips.push(`${who} ${tip}`);
      if (bars.length) parts.push(`<span class="lchip">${esc(who)}${bars.join('')}</span>`);
    }
    statusLimits.innerHTML = parts.join('');
    statusLimits.title = tips.join('\n');
  }
  function fmtK(n) {
    n = n || 0;
    if (n >= 1000000) return (n / 1000000).toFixed(1) + 'M';
    if (n >= 1000) return (n / 1000).toFixed(n >= 10000 ? 0 : 1) + 'k';
    return String(n);
  }
  function applyFrameMeta(meta, name, latencyMs = 0) {
    const p = (meta || '').split(',');
    cursorMetaValid = p.length >= 4 && p[1] !== '' && !isNaN(parseInt(p[1], 10));
    if (cursorMetaValid) placeCursor(parseInt(p[0], 10) || 0, parseInt(p[1], 10) || 0, parseInt(p[3], 10) || lastRows || 24);
    updateCursorVisibility();
    const pw = p[2], ph = p[3], created = parseInt(p[4], 10) || 0;
    const parsedCols = parseInt(pw, 10) || 0;
    const parsedRows = parseInt(ph, 10) || 0;
    if (parsedCols > 0) paneCols = parsedCols;
    if (parsedRows > 0) paneRows = parsedRows;
    const history = parseInt(p[5], 10) || 0;
    const clients = parseInt(p[6], 10) || 0;
    const up = created ? fmtUptime(Date.now() / 1000 - created) : '';
    const ap = agentPresence[activeAgent] || {};
    const tel = ap.telemetry;
    const delta = ap.delta;
    // Footer facts as small chips (one <span> each), rebuilt only when the
    // text changes — the uptime chip ticks once a second, the rest rarely.
    const chips = [
      pw && ph ? `${pw}×${ph}` : '',
      up ? `up ${up}` : '',
      history ? `hist ${history}` : '',
      clients ? `${clients} client${clients === 1 ? '' : 's'}` : '',
      tel && (tel.inTokens || tel.outTokens) ? `↑${fmtK(tel.inTokens)} ↓${fmtK(tel.outTokens)}` : '',
      tel && tel.turns ? `t${tel.turns}` : '',
      delta && delta.files ? `Δ${delta.files} +${delta.insertions}−${delta.deletions}` : '',
    ].filter(Boolean);
    const nextMetaText = chips.join(' · ');
    if (statusMeta.dataset.text !== nextMetaText) {
      statusMeta.dataset.text = nextMetaText;
      statusMeta.innerHTML = chips.map((c) => `<span class="chip">${esc(c)}</span>`).join('');
      // One soft accent flash through the row when the numbers move.
      statusMeta.classList.remove('tick');
      void statusMeta.offsetWidth;
      statusMeta.classList.add('tick');
      statusMeta.title = nextMetaText
        + (tel && tel.model ? `\nmodel ${tel.model}` : '')
        + (delta && delta.names ? `\nlast turn: ${delta.names.join(', ')}` : '');
    }
    // Latency is a ring on the dot, not another word in the footer.
    const lagging = latencyMs >= 200;
    if (statusDot.classList.contains('lag') !== lagging) statusDot.classList.toggle('lag', lagging);
    if (lagging) statusDot.title = `capture lag ${Math.round(latencyMs)} ms`;
    else if (statusDot.title) statusDot.title = '';
    const agentStatus = ap.status || 'idle';
    let label = STATE_LABELS[agentStatus] || agentStatus;
    if (agentStatus === 'working') {
      if (ap.statusSince) label += ' ' + fmtUptime((Date.now() - ap.statusSince) / 1000);
      if (ap.lastTool) label += ' · ' + ap.lastTool;
    }
    setStatus(name, agentStatus, label, STATE_LABELS[agentStatus] || agentStatus);
  }
  // ---- input ---------------------------------------------------------------
  const graphemeSegmenter = Intl.Segmenter
    ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
    : null;
  function isTextKey(key) {
    if (!key || key === 'Dead' || key === 'Process' || key === 'Unidentified') return false;
    if (key.length === 1) return true;
    if (!graphemeSegmenter) return Array.from(key).length === 1;
    const segments = [...graphemeSegmenter.segment(key)];
    return segments.length === 1;
  }

  function keyToBytes(e) {
    const k = e.key;
    const altGraph = e.getModifierState && e.getModifierState('AltGraph');
    // Ctrl/Cmd+Tab belongs to the workbench, never to the agent: consuming it
    // was one more way the mirror could trap focus.
    if (k === 'Tab' && (e.ctrlKey || e.metaKey)) return null;
    if (e.ctrlKey && !e.altKey && !altGraph && k.length === 1) {
      const lc = k.toLowerCase().charCodeAt(0);
      if (lc >= 97 && lc <= 122) return String.fromCharCode(lc - 96);
      if (k === ' ' || k === '@' || k === '`' || k === '2') return '\x00';
      if (k === '[' || k === '3') return '\x1b';
      if (k === '\\' || k === '4') return '\x1c';
      if (k === ']' || k === '5') return '\x1d';
      if (k === '^' || k === '6') return '\x1e';
      if (k === '_' || k === '7') return '\x1f';
      if (k === '?' || k === '8') return '\x7f';
    }
    switch (k) {
      // Shift+Enter means "newline, do not submit" — but there is no universal
      // encoding for it, and sending the wrong one types visible garbage into
      // the agent's input box. Each agent's sequence was measured in a live
      // pane and travels on the roster; an agent without one keeps the plain
      // carriage return, so its behaviour is unchanged rather than broken.
      // (These bytes go in raw via send-keys -H, so tmux's own extended-keys
      // setting is not involved.)
      case 'Enter': return e.shiftKey ? (AGENT_META[activeAgent]?.modEnter || '\r') : '\r';
      case 'Backspace': return '\x7f';
      case 'Tab': return e.shiftKey ? '\x1b[Z' : '\t';
      case 'Escape': return '\x1b';
      case 'ArrowUp': return '\x1b[A';
      case 'ArrowDown': return '\x1b[B';
      case 'ArrowRight': return '\x1b[C';
      case 'ArrowLeft': return '\x1b[D';
      case 'Home': return '\x1b[H';
      case 'End': return '\x1b[F';
      case 'PageUp': return '\x1b[5~';
      case 'PageDown': return '\x1b[6~';
      case 'Delete': return '\x1b[3~';
    }
    if (isTextKey(k) && !e.metaKey && (!e.ctrlKey || altGraph)) {
      // Alt/Option is Meta in a terminal: send ESC plus the physical key, or
      // macOS mangles Option+a into 'å' and Windows/Linux drop the modifier.
      if (e.altKey && !altGraph) {
        const physical = /^Key([A-Z])$/.exec(e.code || '');
        if (physical) return ESC + (e.shiftKey ? physical[1] : physical[1].toLowerCase());
        if (e.code === 'Space') return ESC + ' ';
      }
      return k;
    }
    return null;
  }

  const isMac = navigator.platform.startsWith('Mac');
  // Alt+1..9 by physical key: on macOS Option+digit yields a symbol in e.key.
  function isAltDigit(e) {
    return e.altKey && !e.ctrlKey && !e.metaKey && typeof e.code === 'string' && /^Digit[1-9]$/.test(e.code);
  }
  let composing = false;
  let paneMode = ''; // tmux mode the pane sits in (copy-mode): typing here leaves it
  function isInputLocked() {
    return ['drafting', 'delivering', 'awaitingAck', 'ackTimeout'].includes(handoffPhase)
      || (['delivering', 'gathering'].includes(arbiterPhase) && arbiterParticipants.includes(activeAgent))
      || (!!writerAgent && activeAgent !== writerAgent);
  }

  // ---- prompt recall (Alt+Up) --------------------------------------------------
  const RECALL_MAX = 30; // only this many rows are rendered
  let recallItems = [];
  let recallFiltered = [];
  let recallIndex = 0;
  function renderRecall() {
    const q = (recallFilter.value || '').toLowerCase().trim();
    recallFiltered = q ? recallItems.filter((t) => t.toLowerCase().includes(q)) : recallItems.slice();
    recallIndex = Math.max(0, Math.min(recallIndex, Math.min(recallFiltered.length, RECALL_MAX) - 1));
    recallList.innerHTML = recallFiltered.length
      ? recallFiltered.slice(0, RECALL_MAX).map((t, i) =>
          `<button class="recall-item${i === recallIndex ? ' sel' : ''}" data-i="${i}">${esc(t)}</button>`).join('')
      : '<div class="sess-empty">No prompts recorded yet.</div>';
  }
  function closeRecall(focusScreen = true) {
    recallEl.classList.add('hidden');
    if (focusScreen) screen.focus({ preventScroll: true });
  }
  function pickRecall(text) {
    if (typeof text !== 'string' || !text) return;
    closeRecall();
    vscode.postMessage({ type: 'paste', agent: activeAgent, data: text });
  }
  recallFilter.addEventListener('input', () => { recallIndex = 0; renderRecall(); });
  recallEl.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.preventDefault(); closeRecall(); return; }
    if (e.key === 'Enter') {
      e.preventDefault();
      // Tab may have moved focus to a row without updating recallIndex; the
      // focused row is what the user means, never the remembered index.
      const focused = document.activeElement?.closest?.('.recall-item');
      pickRecall(focused ? recallFiltered[parseInt(focused.dataset.i, 10)] : recallFiltered[recallIndex]);
      return;
    }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const limit = Math.min(recallFiltered.length, RECALL_MAX) - 1;
      recallIndex = Math.max(0, Math.min(limit, recallIndex + (e.key === 'ArrowDown' ? 1 : -1)));
      renderRecall();
      recallList.querySelector('.recall-item.sel')?.scrollIntoView({ block: 'nearest' });
    }
  });
  // Keyboard focus (Tab) and the highlighted row must not disagree: track
  // focus without re-rendering, which would drop the focus itself.
  recallList.addEventListener('focusin', (e) => {
    const item = e.target.closest('.recall-item');
    if (!item) return;
    recallIndex = parseInt(item.dataset.i, 10) || 0;
    for (const el of recallList.querySelectorAll('.recall-item.sel')) el.classList.remove('sel');
    item.classList.add('sel');
  });
  recallList.addEventListener('click', (e) => {
    const item = e.target.closest('.recall-item');
    if (item) pickRecall(recallFiltered[parseInt(item.dataset.i, 10)]);
  });
  screen.addEventListener('keydown', (e) => {
    // Cmd stays a UI shortcut on macOS. On Windows/Linux, copy a selection with
    // Ctrl+C and paste with Ctrl+V; otherwise Ctrl combinations reach tmux.
    const key = e.key.toLowerCase();
    if (isAltDigit(e)) return; // tab chord: handled at the document level, never typed
    // Ctrl/Cmd+Shift+Alt is AgentMux's own chord family (go to agent, next,
    // previous, new, 1..9): it belongs to the workbench, never to the agent.
    if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.altKey) return;
    // F6 is the standard workbench "focus next part" and the documented way out
    // of the mirror: without it, Tab — which the agent needs — was a keyboard
    // trap for anyone without a pointer.
    if (e.key === 'F6' && !e.altKey && !e.ctrlKey && !e.metaKey) {
      e.preventDefault();
      const target = TAB_EL[activeAgent];
      (target && !target.classList.contains('hidden') ? target : tabAdd).focus();
      return;
    }
    if (isMac && e.metaKey && ['c', 'v', 'a', 'x'].includes(key)) return;
    if (!isMac && e.ctrlKey && ((key === 'c' && hasSelection()) || key === 'v')) return;
    if (!isMac && e.ctrlKey && e.shiftKey && ['c', 'v'].includes(key)) return;
    if (isInputLocked() && !['PageUp', 'PageDown'].includes(e.key)) {
      e.preventDefault();
      return;
    }
    if (composing || e.isComposing || e.key === 'Process' || e.keyCode === 229) return;
    if (e.altKey && e.key === 'ArrowUp' && !e.metaKey && !e.ctrlKey) {
      e.preventDefault();
      vscode.postMessage({ type: 'promptHistory' });
      return;
    }
    if (e.shiftKey && (e.key === 'PageUp' || e.key === 'PageDown')) {
      e.preventDefault();
      const state = scrollState[activeAgent];
      if (state.mouseAny && (state.alternateOn || wrap.scrollHeight <= wrap.clientHeight + charH)) {
        const seq = mouseWheelBytes(null, e.key === 'PageUp' ? -1 : 1, state);
        vscode.postMessage({ type: 'input', agent: activeAgent, data: seq.repeat(5), immediate: true });
        return;
      }
      if (state.alternateOn && wrap.scrollHeight <= wrap.clientHeight + charH) {
        vscode.postMessage({ type: 'input', agent: activeAgent, data: e.key === 'PageUp' ? '\x1b[5~' : '\x1b[6~', immediate: true });
        return;
      }
      // PageUp against the top edge pages in scrollback history; PageDown
      // that lands on the bottom edge re-engages follow and leaves history.
      if (e.key === 'PageUp' && wrap.scrollTop <= 1 && requestHistory()) return;
      if (e.key === 'PageUp') {
        state.follow = false;
        if (!state.historyMode && liveSpacerRows > 0) requestHistory();
      }
      wrap.scrollBy({ top: (e.key === 'PageUp' ? -1 : 1) * wrap.clientHeight * 0.85 });
      if (e.key === 'PageDown' && nearBottom()) {
        state.follow = true;
        if (state.historyMode) {
          state.historyMode = false;
          vscode.postMessage({ type: 'historyMode', agent: activeAgent, enabled: false });
        }
        applyPairLock();
      }
      return;
    }
    const bytes = keyToBytes(e);
    if (bytes !== null) {
      e.preventDefault();
      vscode.postMessage({
        type: 'input', agent: activeAgent, data: bytes,
        immediate: e.ctrlKey || !isTextKey(e.key),
      });
    }
  });
  screen.addEventListener('click', (e) => {
    if (!e.metaKey && !e.ctrlKey) return;
    const link = e.target.closest('.path-link');
    if (!link) return;
    e.preventDefault();
    vscode.postMessage({ type: 'openFile', path: link.dataset.path, line: link.dataset.line, col: link.dataset.col });
  });
  screen.addEventListener('compositionstart', () => { composing = true; });
  screen.addEventListener('compositionend', (e) => {
    composing = false;
    if (!e.data || isInputLocked()) return;
    vscode.postMessage({ type: 'input', agent: activeAgent, data: e.data });
  });
  const IMAGE_PASTE_MAX_BYTES = 10 * 1024 * 1024;
  function sendImageBlob(file) {
    if (!file || isInputLocked()) return;
    if (file.size > IMAGE_PASTE_MAX_BYTES) {
      setHintOverride('image too large (limit 10 MB) · not attached', 2500);
      return;
    }
    const targetAgent = activeAgent;
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result !== 'string') return;
      vscode.postMessage({
        type: 'pasteImage',
        agent: targetAgent,
        mime: file.type || 'image/png',
        name: file.name || '',
        data: reader.result,
      });
    };
    reader.readAsDataURL(file);
  }
  function extractClipboardImages(dt) {
    const images = [];
    if (!dt) return images;
    if (dt.items && dt.items.length) {
      for (const item of dt.items) {
        if (item.kind === 'file' && item.type && item.type.startsWith('image/')) {
          const f = item.getAsFile();
          if (f) images.push(f);
        }
      }
    }
    if (!images.length && dt.files && dt.files.length) {
      for (const f of dt.files) {
        if ((f.type && f.type.startsWith('image/')) || /\.(?:png|jpe?g|gif|webp|bmp|tiff?|svg)$/i.test(f.name || '')) {
          images.push(f);
        }
      }
    }
    return images;
  }
  screen.addEventListener('paste', (e) => {
    if (isInputLocked()) { e.preventDefault(); return; }
    const dt = e.clipboardData || window.clipboardData;
    const images = extractClipboardImages(dt);
    if (images.length) {
      e.preventDefault();
      for (const img of images.slice(0, 6)) sendImageBlob(img);
      return;
    }
    const text = dt && dt.getData('text');
    if (text) { e.preventDefault(); vscode.postMessage({ type: 'paste', agent: activeAgent, data: text }); }
  });
  // Drag-and-drop images or workspace files into the terminal mirror.
  let dragDepth = 0;
  wrap.addEventListener('dragenter', (e) => {
    if (isInputLocked()) return;
    e.preventDefault();
    dragDepth++;
    wrap.classList.add('drop-active');
  });
  wrap.addEventListener('dragover', (e) => {
    if (isInputLocked()) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
  });
  wrap.addEventListener('dragleave', () => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) wrap.classList.remove('drop-active');
  });
  wrap.addEventListener('drop', (e) => {
    dragDepth = 0;
    wrap.classList.remove('drop-active');
    if (isInputLocked()) return;
    const dt = e.dataTransfer;
    if (!dt) return;
    e.preventDefault();
    screen.focus({ preventScroll: true });
    // VS Code / VSCodium File Explorer drags provide text/uri-list (file:// or vscode-remote://).
    const uriList = dt.getData('text/uri-list') || dt.getData('application/vnd.code.uri-list') || '';
    const uris = uriList.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
    if (uris.length) {
      vscode.postMessage({ type: 'dropUris', agent: activeAgent, uris });
      return;
    }
    // OS / browser file drags carry File blobs directly.
    const images = extractClipboardImages(dt);
    if (images.length) {
      for (const img of images.slice(0, 6)) sendImageBlob(img);
    }
  });
  screen.addEventListener('mousedown', () => screen.focus({ preventScroll: true }));
  wrap.addEventListener('mousedown', (e) => {
    if (!e.target.closest('button, input, textarea, select, a, .path-link')) {
      screen.focus({ preventScroll: true });
    }
  });
  btnStart.addEventListener('click', () => vscode.postMessage({ type: 'start', agent: activeAgent }));
  btnResume.addEventListener('click', () => vscode.postMessage({ type: 'attach', agent: activeAgent }));

  function setActiveAgent(agent) {
    ensureInstanceUi(agent);
    if (!scrollState[agent]) return;
    const changed = agent !== activeAgent;
    if (changed && scrollState[activeAgent]) saveScroll();
    activeAgent = agent;
    for (const tab of allTabs()) {
      const selected = tab.dataset.agent === agent;
      tab.classList.toggle('active', selected);
      if (selected) {
        tab.classList.remove('attention-done', 'attention-needs-input');
        if (agentPresence[agent]) agentPresence[agent].attention = null;
        tab.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      }
      tab.setAttribute('aria-selected', selected ? 'true' : 'false');
      tab.tabIndex = selected ? 0 : -1;
    }
    screen.setAttribute('aria-label', `${cap(agent)} tmux terminal mirror`);
    screen.setAttribute('aria-labelledby', `tab-${agent}`);
    // One variable, the chrome follows: the cursor and the footer chips read
    // --agent-accent from #app.
    const accent = TAB_EL[agent]?.style.getPropertyValue('--agent-accent');
    if (accent) app.style.setProperty('--agent-accent', accent);
    exitVirtual();
    resetHistorySpacer();
    wheelDeltaAccum = 0;
    liveLines = null;
    liveSeq = 0;
    closeRecall(false);
    cursorEl.style.visibility = 'hidden';
    overlay.classList.add('hidden');
    statusName.textContent = '';
    clearMeta();
    const cached = frameCache[agent];
    if (cached.frame != null) {
      // Seed pane flags from cached meta so the vertical scrollbar / mouse mode
      // matches immediately on tab switch without waiting for the next tick.
      const mp = (cached.meta || '').split(',');
      const st = scrollState[agent];
      st.alternateOn = mp[7] === '1';
      st.mouseAny = mp[8] === '1';
      st.mouseSgr = mp[9] === '1';
      if (mp.length >= 6) st.historyAvailable = st.alternateOn ? 0 : (parseInt(mp[5], 10) || 0);
      // A click already painted this agent locally; when the host's echo
      // arrives for the same agent the row cache is still valid, so only rows
      // whose text really differs are touched (one full repaint per switch,
      // not two).
      if (changed) for (let i = 0; i < screen.children.length; i++) screen.children[i]._raw = null;
      render(cached.frame);
      applyFrameMeta(cached.meta, cached.name, cached.latencyMs);
    } else {
      clearScreen();
      setStatus('', 'idle', 'connecting…');
    }
    if (scrollState[agent].follow) setScrollTop(wrap.scrollHeight);
    else setScrollTop(scrollState[agent].top);
    applyPairLock();
  }

  tabList.addEventListener('click', (e) => {
    const closeBtn = e.target.closest('.tab-close');
    const tab = e.target.closest('.agent-tab');
    if (!tab) return;
    const agent = tab.dataset.agent;
    if (closeBtn) {
      e.stopPropagation();
      e.preventDefault();
      vscode.postMessage({ type: 'killInstance', agent });
      return;
    }
    if (e.detail > 0 && agent !== activeAgent) setActiveAgent(agent);
    vscode.postMessage({ type: 'switchAgent', agent });
    // Pointer users expect to type immediately. Keyboard-triggered clicks keep
    // focus on the tab so the ARIA tablist arrow navigation remains intact.
    if (e.detail > 0) screen.focus({ preventScroll: true });
  });
  tabList.addEventListener('dblclick', (e) => {
    if (e.target.closest('.tab-close')) return;
    const tab = e.target.closest('.agent-tab');
    if (!tab) return;
    e.preventDefault();
    vscode.postMessage({ type: 'renameInstance', agent: tab.dataset.agent });
  });
  let contextMenuAgent = null;
  function closeTabContextMenu(focusScreen = false) {
    if (!tabContextMenu || tabContextMenu.classList.contains('hidden')) return;
    tabContextMenu.classList.add('hidden');
    contextMenuAgent = null;
    if (focusScreen) screen.focus({ preventScroll: true });
  }
  function openTabContextMenu(agent, clientX, clientY) {
    if (!tabContextMenu || !agent) return;
    setLaunchMenu(false);
    contextMenuAgent = agent;
    tabContextMenu.classList.remove('hidden');
    const rect = tabContextMenu.getBoundingClientRect();
    const x = Math.max(6, Math.min(clientX, window.innerWidth - rect.width - 6));
    const y = Math.max(6, Math.min(clientY, window.innerHeight - rect.height - 6));
    tabContextMenu.style.left = `${x}px`;
    tabContextMenu.style.top = `${y}px`;
    tabContextMenu.querySelector('button[data-tab-action]')?.focus();
  }
  tabList.addEventListener('contextmenu', (e) => {
    const tab = e.target.closest('.agent-tab');
    if (!tab) return;
    e.preventDefault();
    openTabContextMenu(tab.dataset.agent, e.clientX, e.clientY);
  });
  if (tabContextMenu) {
    tabContextMenu.addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-tab-action]');
      if (!btn || !contextMenuAgent) return;
      const agent = contextMenuAgent;
      const action = btn.dataset.tabAction;
      closeTabContextMenu();
      vscode.postMessage({ type: action, agent });
    });
    tabContextMenu.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { e.preventDefault(); closeTabContextMenu(true); return; }
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        const items = [...tabContextMenu.querySelectorAll('button[data-tab-action]')];
        if (!items.length) return;
        const idx = items.indexOf(document.activeElement);
        const next = items[(idx + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length];
        next?.focus();
      }
    });
  }
  window.addEventListener('blur', () => closeTabContextMenu());
  let copyFlashTimer = null;
  if (btnCopyConv) {
    btnCopyConv.addEventListener('click', () => vscode.postMessage({ type: 'copyConversation', agent: activeAgent }));
  }
  if (btnOpenConv) {
    btnOpenConv.addEventListener('click', () => vscode.postMessage({ type: 'openConversation', agent: activeAgent }));
  }
  tabList.addEventListener('keydown', (e) => {
    const tab = e.target.closest('.agent-tab');
    if (!tab || !['ArrowLeft', 'ArrowRight'].includes(e.key)) return;
    e.preventDefault();
    const visibleTabs = allTabs().filter((item) => !item.classList.contains('hidden'));
    if (visibleTabs.length < 2) return;
    const index = visibleTabs.indexOf(tab);
    const agent = visibleTabs[(index + (e.key === 'ArrowRight' ? 1 : -1) + visibleTabs.length) % visibleTabs.length].dataset.agent;
    vscode.postMessage({ type: 'switchAgent', agent });
    TAB_EL[agent]?.focus();
  });

  function setLaunchMenu(open, focusMenu = false) {
    launchMenu.classList.toggle('hidden', !open);
    tabAdd.setAttribute('aria-expanded', open ? 'true' : 'false');
    if (open && focusMenu) launchMenu.querySelector('button:not(.hidden):not(:disabled)')?.focus();
  }
  tabAdd.addEventListener('click', () => setLaunchMenu(launchMenu.classList.contains('hidden'), true));
  launchMenu.addEventListener('click', (e) => {
    const button = e.target.closest('button[data-action]');
    if (!button) return;
    setLaunchMenu(false);
    // Agent entries carry a data-agent; the free-mode entries do not and simply
    // hand the action across on its own.
    vscode.postMessage({
      type: button.dataset.action,
      agent: button.dataset.agent,
      createNew: button.dataset.createNew === '1',
    });
  });
  document.addEventListener('click', (e) => {
    if (!launchMenu.contains(e.target) && e.target !== tabAdd) setLaunchMenu(false);
    if (tabContextMenu && !tabContextMenu.contains(e.target)) closeTabContextMenu();
  });
  launchMenu.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    e.preventDefault();
    setLaunchMenu(false);
    tabAdd.focus();
  });
  launcherActions.addEventListener('click', (e) => {
    const button = e.target.closest('button[data-launch-agent]');
    if (button) vscode.postMessage({ type: 'start', agent: button.dataset.launchAgent });
  });

  const STATE_LABELS = {
    working: 'working',
    done: 'finished',
    'needs-input': 'needs input',
    idle: 'idle',
  };

  // Transient input failures must not be wiped by the next `agents` tick
  // (~900 ms), or the feedback is invisible exactly when it matters.
  let hintOverrideUntil = 0;
  let hintOverrideTimer = null;
  let lastHint = null;
  function setHintOverride(text, ms) {
    if (hintEl.textContent !== text) hintEl.textContent = text;
    lastHint = null;
    hintOverrideUntil = Date.now() + ms;
    if (hintOverrideTimer !== null) clearTimeout(hintOverrideTimer);
    hintOverrideTimer = setTimeout(() => {
      hintOverrideTimer = null;
      hintOverrideUntil = 0;
      applyPairLock();
    }, ms);
  }
  function applyPairLock() {
    const transactionLocked = ['drafting', 'delivering', 'awaitingAck', 'ackTimeout'].includes(handoffPhase);
    const arbiterLocked = ['delivering', 'gathering'].includes(arbiterPhase) && arbiterParticipants.includes(activeAgent);
    const locked = isInputLocked();
    screen.classList.toggle('input-locked', locked);
    screen.setAttribute('aria-readonly', locked ? 'true' : 'false');
    btnUnlock.classList.toggle('hidden', !writerAgent);
    if (Date.now() < hintOverrideUntil) return;
    const inHistory = scrollState[activeAgent]?.historyMode;
    const multi = allTabs().filter((t) => !t.classList.contains('hidden')).length > 1;
    const base = multi ? 'click to type · Alt+1…9 tabs' : 'click to type';
    const hint = transactionLocked
      ? 'handoff in progress'
      : arbiterLocked ? 'arbiter round in progress'
        : locked ? `Pair Mode · ${cap(writerAgent)} is writer`
          : inHistory ? 'scrollback — wheel down at the end returns to live'
            : paneMode ? `pane is in tmux ${paneMode} · typing here leaves it`
              // Advertise the two invisible shortcuts — scrollback and prompt
              // recall — or nobody ever finds them.
              : `${base} · ⇧PgUp scroll · ⌥↑ prompts · F6 out`;
    if (hint === lastHint) return;
    lastHint = hint;
    hintEl.textContent = hint;
  }

  // Install hints come from the host registry (roster), so a missing agent just
  // shows its own command; an agent with no known hint shows no button.
  function renderPreflight(m) {
    const agents = m.agents || {};
    const missing = !m.tmux || AGENT_IDS.some((agent) => !agents[agent]);
    preflightEl.classList.toggle('hidden', !missing);
    if (!missing) return;
    const row = (ok, label, cmd) =>
      `<div class="pf-row ${ok ? 'ok' : 'miss'}"><span class="pf-mark">${ok ? '✓' : '✗'}</span><span class="pf-name">${esc(label)}</span>`
      + (ok || !cmd ? '' : `<button class="pf-copy" data-cmd="${esc(cmd)}">copy install cmd</button>`) + '</div>';
    preflightEl.innerHTML =
      row(!!m.tmux, m.tmux ? m.tmux : 'tmux not found', 'brew install tmux')
      + AGENT_IDS.map((agent) => row(
        !!agents[agent],
        agents[agent] ? `${cap(agent)} found` : `${cap(agent)} not on PATH`,
        AGENT_META[agent]?.installCmd || ''
      )).join('')
      + '<button id="pf-recheck">Recheck</button>';
  }
  preflightEl.addEventListener('click', (e) => {
    const copy = e.target.closest('.pf-copy');
    if (copy) {
      navigator.clipboard?.writeText(copy.dataset.cmd || '');
      copy.textContent = 'copied';
      return;
    }
    if (e.target.closest('#pf-recheck')) vscode.postMessage({ type: 'preflightRecheck' });
  });

  function renderAgents(message) {
    writerAgent = message.writerAgent || null;
    handoffPhase = message.handoffPhase || null;
    arbiterPhase = message.arbiterPhase || null;
    arbiterParticipants = Array.isArray(message.arbiterParticipants) ? message.arbiterParticipants : [];
    btnFindings.classList.toggle('hidden', !message.handBack);
    document.body.classList.toggle('tab-subtitles', !!message.tabSubtitles);
    const order = Array.isArray(message.order) && message.order.length ? message.order : AGENT_IDS;
    INSTANCE_IDS = order.slice();
    const keepSet = new Set(order);
    pruneExtraInstances(keepSet);
    // Ensure DOM tabs and per-instance state exist in exact roster order.
    for (let i = 0; i < order.length; i++) {
      const id = order[i];
      const info = message.agents?.[id] || null;
      const tab = ensureInstanceUi(id, info);
      if (tab && tabList && tabList.children[i] !== tab) {
        tabList.insertBefore(tab, tabList.children[i] || null);
      }
    }
    // An arbiter round needs at least two running agents, not two specific ones.
    const runningCount = order.filter((agent) => message.agents?.[agent]?.present).length;
    const canArbitrate = runningCount >= 2;
    btnArbiter.classList.toggle('hidden', !canArbitrate);
    btnArbiter.disabled = !canArbitrate || !!handoffPhase || !!arbiterPhase;
    const countByType = {};
    for (const agent of order) {
      const info = message.agents?.[agent] || { present: false, status: 'idle' };
      Object.assign(agentPresence[agent], info);
      const tab = TAB_EL[agent];
      if (!tab) continue;
      const present = !!agentPresence[agent].present;
      const status = agentPresence[agent].status || 'idle';
      const attention = agentPresence[agent].attention || null;
      const baseType = inferBaseType(agent, info.agentType);
      if (present) countByType[baseType] = (countByType[baseType] || 0) + 1;
      if (info.label) {
        AGENT_LABELS[agent] = info.label;
        if (AGENT_META[agent]) AGENT_META[agent].label = info.label;
        const labelEl = tab.querySelector('.agent-label');
        if (labelEl && labelEl.textContent !== info.label) labelEl.textContent = info.label;
        const closeEl = tab.querySelector('.tab-close');
        if (closeEl) closeEl.setAttribute('aria-label', `Kill ${info.label}`);
      }
      if (info.mark) {
        const markEl = tab.querySelector('.agent-mark');
        if (markEl && markEl.textContent !== info.mark) markEl.textContent = info.mark;
      }
      if (info.accentChannels && tab.style.getPropertyValue('--agent-accent') !== info.accentChannels) {
        tab.style.setProperty('--agent-accent', info.accentChannels);
      }
      if (!present && frameCache[agent].frame != null) frameCache[agent] = { frame: null, meta: '', name: '', latencyMs: 0 };
      tab.classList.toggle('hidden', !present);
      tab.classList.toggle('active', agent === activeAgent);
      tab.classList.toggle('writer', writerAgent === agent);
      for (const name of ['working', 'done', 'needs-input', 'idle']) tab.classList.toggle(`state-${name}`, status === name);
      tab.classList.toggle('attention-done', attention === 'done');
      tab.classList.toggle('attention-needs-input', attention === 'needs-input');
      const attentionLabel = attention === 'done' ? ', new completion' : attention === 'needs-input' ? ', awaiting input' : '';
      const label = `${cap(agent)}: ${STATE_LABELS[status] || status}${attentionLabel}${writerAgent === agent ? ', Pair Mode writer' : ''}`;
      // Agents that write a conversation summary into the tmux pane title get
      // it as a second tooltip line — the cheapest "what is this tab doing".
      // A background agent stuck on a question also gets the question itself:
      // hover the amber tab and read what it wants without switching to it.
      const paneTitle = agentPresence[agent].title || '';
      const subtitleEl = tab.querySelector('.agent-subtitle');
      if (subtitleEl && subtitleEl.textContent !== paneTitle) subtitleEl.textContent = paneTitle;
      tab.classList.toggle('has-subtitle', !!paneTitle);
      const peek = attention === 'needs-input' && agentPresence[agent].peek ? `\n\n${agentPresence[agent].peek}` : '';
      const sessionHint = (info.subdir ? `\nfolder: ${info.subdir}` : '') + (info.session ? `\ntmux: ${info.session}` : '');
      const title = (paneTitle ? `${label}\n${paneTitle}` : label) + sessionHint + peek;
      if (tab.title !== title) tab.title = title;
      if (tab.getAttribute('aria-label') !== label) tab.setAttribute('aria-label', label);
    }
    // Launch menu entries stay visible even when an instance is already running
    // so the user can spawn N simultaneous instances of any configured CLI.
    for (const type of AGENT_IDS) {
      const count = countByType[type] || 0;
      const baseLabel = BASE_AGENT_LABELS[type] || type;
      for (const button of LAUNCH_BTN[type] || []) {
        button.classList.remove('hidden');
        const labelSpan = button.querySelector('.launch-item-label');
        const countSpan = button.querySelector('.launch-count');
        if (button.dataset.kind === 'start') {
          if (labelSpan) labelSpan.textContent = `${count > 0 ? 'New' : 'Start'} ${baseLabel}`;
          if (countSpan) {
            countSpan.textContent = count > 0 ? String(count) : '';
            countSpan.classList.toggle('hidden', count === 0);
          }
        } else if (button.dataset.kind === 'resume') {
          if (labelSpan) labelSpan.textContent = count > 0 ? `Resume ${baseLabel} (new)…` : `Resume ${baseLabel}…`;
        }
      }
    }
    const presentAgents = order.filter((agent) => agentPresence[agent]?.present);
    const hasWorkspace = message.hasWorkspace !== false;
    tabAdd.classList.toggle('hidden', !hasWorkspace);
    for (const button of launcherActions.querySelectorAll('button')) button.disabled = !hasWorkspace;
    for (const button of launchMenu.querySelectorAll('button')) button.disabled = !hasWorkspace;
    const activePresent = !!agentPresence[activeAgent]?.present;
    btnPair.disabled = !activePresent || !!handoffPhase;
    if (btnCopyConv) btnCopyConv.disabled = !activePresent;
    if (btnOpenConv) btnOpenConv.disabled = !activePresent;
    applyPairLock();
    if (!hasWorkspace) {
      clearScreen();
      overlay.classList.remove('hidden');
      overlayTitle.textContent = 'Open a workspace folder';
      overlayFolder.textContent = 'Agent tmux sessions are never created outside a workspace.';
      sessionFilter.classList.add('hidden');
      sessionList.innerHTML = '';
      launcherActions.classList.remove('hidden');
      btnStart.parentElement.classList.add('hidden');
      statusName.textContent = '';
      clearMeta();
      setStatus('', 'dead', 'no workspace');
      return;
    }
    if (!presentAgents.length) {
      clearScreen();
      overlay.classList.remove('hidden');
      overlayTitle.textContent = 'Start a workspace agent';
      overlayFolder.textContent = 'Tabs appear only after their tmux session exists.';
      sessionFilter.classList.add('hidden');
      sessionList.innerHTML = '';
      launcherActions.classList.remove('hidden');
      btnStart.parentElement.classList.add('hidden');
      statusName.textContent = '';
      clearMeta();
      setStatus('', 'dead', 'no sessions');
    } else {
      launcherActions.classList.add('hidden');
      btnStart.parentElement.classList.remove('hidden');
    }
    const activeStatus = agentPresence[activeAgent]?.status || 'idle';
    if (agentPresence[activeAgent]?.present) setStatus('', activeStatus, STATE_LABELS[activeStatus] || activeStatus);
  }

  // The peer is only a real choice when more than one other agent exists;
  // with a single candidate the selector stays hidden and the meta line says it.
  function setHandoffTargets(targets, chosen, source) {
    const list = (Array.isArray(targets) ? targets : []).filter((id) => id && id !== source);
    const options = list.length ? list : (chosen ? [chosen] : []);
    handoffTarget.innerHTML = options
      .map((id) => `<option value="${esc(id)}">${esc(cap(id))}${isCloudPeer(id) || agentPresence[id]?.present ? '' : ' (not running)'}</option>`)
      .join('');
    if (chosen && options.includes(chosen)) handoffTarget.value = chosen;
    const show = options.length > 1;
    handoffTarget.classList.toggle('hidden', !show);
    handoffTargetLabel.classList.toggle('hidden', !show);
    handoffTarget.disabled = !show;
  }
  function hideHandoffTarget() {
    handoffTarget.classList.add('hidden');
    handoffTargetLabel.classList.add('hidden');
    handoffTarget.disabled = true;
  }
  handoffTarget.addEventListener('change', () => {
    if (handoffDraft?.phase !== 'collecting') return;
    handoffDraft.target = handoffTarget.value;
    handoffMeta.textContent = `${cap(handoffDraft.source)} → ${cap(handoffDraft.target)} · optional context`;
  });
  btnPair.addEventListener('click', () => vscode.postMessage({ type: 'prepareHandoff', source: activeAgent }));
  btnUnlock.addEventListener('click', () => vscode.postMessage({ type: 'cancelPair' }));

  // ---- agents in other workspaces ----------------------------------------------
  // Working and waiting counts only: those are the two numbers that change what
  // you do next. Everything else is in the tooltip and the picker behind it.
  const btnOthers = document.getElementById('btn-others');
  btnOthers.addEventListener('click', () => vscode.postMessage({ type: 'showOtherAgents' }));
  function renderOthers(m) {
    btnOthers.classList.toggle('hidden', !m.total);
    btnOthers.classList.toggle('attn', !!m.needsInput);
    const parts = [];
    if (m.working) parts.push(`${m.working}▸`);
    if (m.needsInput) parts.push(`${m.needsInput}?`);
    const text = `⧉ ${parts.length ? parts.join(' ') : m.total}`;
    if (btnOthers.textContent !== text) btnOthers.textContent = text;
    btnOthers.title = m.title || '';
  }

  // ---- findings round-trip + arbiter -------------------------------------------
  const btnFindings = document.getElementById('btn-findings');
  const btnArbiter = document.getElementById('btn-arbiter');
  const arbiterModal = document.getElementById('arbiter-modal');
  const arbiterMeta = document.getElementById('arbiter-meta');
  const arbiterBody = document.getElementById('arbiter-body');
  const arbiterError = document.getElementById('arbiter-error');
  const arbiterSend = document.getElementById('arbiter-send');
  const arbiterCancel = document.getElementById('arbiter-cancel');
  btnFindings.addEventListener('click', () => vscode.postMessage({ type: 'requestFindings' }));
  btnArbiter.addEventListener('click', () => vscode.postMessage({ type: 'prepareArbiter' }));

  function closeArbiter() {
    arbiterModal.classList.add('hidden');
    arbiterState = null;
    screen.focus({ preventScroll: true });
  }
  function arbiterQuestionValue() {
    const box = document.getElementById('arbiter-text');
    return box ? box.value : '';
  }
  function arbiterSelectedParticipants() {
    return [...arbiterBody.querySelectorAll('input[name="arbiter-agent"]:checked')]
      .map((el) => el.value)
      .filter(Boolean);
  }
  function arbiterTimeoutValue() {
    const input = document.getElementById('arbiter-timeout');
    return input ? input.value : '';
  }
  function fmtArbiterTimeout(seconds) {
    const s = Math.max(0, Math.round(Number(seconds) || 0));
    if (!s) return '';
    if (s < 60) return `${s}s`;
    const m = Math.floor(s / 60);
    const rem = s % 60;
    return rem ? `${m}m ${rem}s` : `${m}m`;
  }
  function updateArbiterFormState() {
    if (!arbiterState || arbiterState.phase !== 'collecting') return;
    const selected = arbiterSelectedParticipants();
    const countEl = document.getElementById('arbiter-selected-count');
    if (countEl) {
      countEl.textContent = `${selected.length} selected`;
      countEl.classList.toggle('warn', selected.length < 2);
    }
    const hintEl2 = document.getElementById('arbiter-timeout-hint');
    if (hintEl2) {
      const val = Number(arbiterTimeoutValue());
      hintEl2.textContent = Number.isFinite(val) && val > 0 ? fmtArbiterTimeout(val) : '';
    }
    arbiterSend.disabled = selected.length < 2;
  }
  arbiterSend.addEventListener('click', () => {
    if (!arbiterState) return;
    if (arbiterState.phase === 'collecting') {
      const participants = arbiterSelectedParticipants();
      if (participants.length < 2) {
        arbiterError.textContent = 'Select at least two running agents for an arbiter round.';
        arbiterError.classList.remove('hidden');
        return;
      }
      arbiterSend.disabled = true;
      arbiterSend.textContent = 'Asking…';
      arbiterError.classList.add('hidden');
      vscode.postMessage({
        type: 'createArbiter',
        id: arbiterState.id,
        question: arbiterQuestionValue(),
        participants,
        timeoutSeconds: arbiterTimeoutValue(),
      });
    }
  });
  arbiterCancel.addEventListener('click', () => {
    if (arbiterState) vscode.postMessage({ type: 'arbiterCancel', id: arbiterState.id });
    closeArbiter();
  });
  arbiterBody.addEventListener('change', (e) => {
    if (e.target.matches('input[name="arbiter-agent"], #arbiter-timeout')) updateArbiterFormState();
  });
  arbiterBody.addEventListener('input', (e) => {
    if (e.target.matches('#arbiter-timeout')) updateArbiterFormState();
  });
  arbiterBody.addEventListener('click', (e) => {
    const pick = e.target.closest('button[data-winner]');
    if (pick && arbiterState && arbiterState.phase === 'verdict') {
      vscode.postMessage({ type: 'arbiterPick', id: arbiterState.id, winner: pick.dataset.winner });
    }
  });

  // ---- session timeline -------------------------------------------------------
  const btnTimeline = document.getElementById('btn-timeline');
  const timelineEl = document.getElementById('timeline');
  const timelineList = document.getElementById('timeline-list');
  function fmtClock(ts) {
    try { return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }); } catch { return ''; }
  }
  // A cloud handoff peer ("cloud:duet") is not an agent tab and has no label entry.
  function isCloudPeer(agent) { return typeof agent === 'string' && agent.startsWith('cloud:'); }
  function cap(agent) {
    if (isCloudPeer(agent)) return `${agent.slice(6)} (cloud)`;
    return AGENT_LABELS[agent] || agent || '';
  }
  function describeEvent(e) {
    if (e.type === 'session') return `${cap(e.agent)} session ${e.action}`;
    if (e.type === 'turn') {
      const d = e.delta;
      return `${cap(e.agent)} ${e.status === 'needs-input' ? 'asked for input' : 'finished a turn'}`
        + ` after ${fmtUptime((e.durationMs || 0) / 1000) || '0s'}`
        + (e.tool ? ` · ${e.tool}` : '')
        + (d && d.files ? ` · ${d.files}f +${d.insertions}−${d.deletions}` : '');
    }
    if (e.type === 'input-discarded') return `input not delivered to ${cap(e.agent)} (${e.failedBytes || 0}B failed, ${e.pendingBytes || 0}B discarded${e.reason ? ` · ${e.reason}` : ''})`;
    if (e.type === 'handoff') {
      return `handoff ${e.phase}${e.source ? ` · ${cap(e.source)} → ${cap(e.target)}` : ''}${e.mode ? ` · ${e.mode}` : ''}`;
    }
    if (e.type === 'arbiter') return `arbiter ${e.phase || ''}${e.winner ? ` · winner ${cap(e.winner)}` : ''}`;
    return e.type || 'event';
  }
  function renderTimeline(events) {
    const items = (events || []).slice().reverse();
    timelineList.innerHTML = items.length
      ? items.map((e) => {
          const body = e.type === 'handoff' && e.text
            ? `<details><summary>${esc(fmtClock(e.ts))} · ${esc(describeEvent(e))}</summary><pre>${esc(e.text.slice(0, 4000))}</pre></details>`
            : `<div class="tl-row"><span class="tl-time">${esc(fmtClock(e.ts))}</span><span>${esc(describeEvent(e))}</span></div>`;
          return body;
        }).join('')
      : '<div class="sess-empty">Nothing recorded yet.</div>';
  }
  btnTimeline.addEventListener('click', () => vscode.postMessage({ type: 'timeline' }));
  timelineEl.addEventListener('click', (e) => {
    if (e.target.closest('#timeline-close')) { timelineEl.classList.add('hidden'); screen.focus({ preventScroll: true }); }
    else if (e.target.closest('#timeline-clear')) vscode.postMessage({ type: 'timelineClear' });
  });
  timelineEl.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.preventDefault(); timelineEl.classList.add('hidden'); screen.focus({ preventScroll: true }); }
  });
  handoffMode.addEventListener('change', () => {
    if (!handoffDraft || handoffDraft.phase !== 'review') return;
    handoffDraft[handoffCurrentMode] = handoffText.value;
    vscode.postMessage({ type: 'updateHandoffDraft', id: handoffDraft.id, mode: handoffCurrentMode, text: handoffText.value });
    handoffCurrentMode = handoffMode.value;
    handoffText.value = handoffDraft[handoffCurrentMode];
    // No need to re-post the newly shown mode's text: the host already has it
    // from the review message and the debounced edits sync.
  });
  // The host only needs the draft text at the next transition, not after every
  // keystroke; a 30 KB message per key was pure overhead. Debounced, and flushed
  // by the Send/Cancel handlers before they act.
  let handoffSyncTimer = null;
  function syncHandoffText() {
    if (handoffSyncTimer !== null) { clearTimeout(handoffSyncTimer); handoffSyncTimer = null; }
    if (handoffDraft?.phase === 'collecting') {
      handoffDraft.details = handoffText.value;
      vscode.postMessage({ type: 'updateHandoffDetails', id: handoffDraft.id, details: handoffText.value });
    } else if (handoffDraft?.phase === 'review') {
      handoffDraft[handoffCurrentMode] = handoffText.value;
      vscode.postMessage({ type: 'updateHandoffDraft', id: handoffDraft.id, mode: handoffCurrentMode, text: handoffText.value });
    }
  }
  handoffText.addEventListener('input', () => {
    if (handoffDraft?.phase === 'collecting') handoffDraft.details = handoffText.value;
    else if (handoffDraft?.phase === 'review') handoffDraft[handoffCurrentMode] = handoffText.value;
    if (handoffSyncTimer !== null) clearTimeout(handoffSyncTimer);
    handoffSyncTimer = setTimeout(syncHandoffText, 200);
  });
  handoffCancel.addEventListener('click', () => {
    if (handoffSyncTimer !== null) { clearTimeout(handoffSyncTimer); handoffSyncTimer = null; }
    if (handoffDraft?.id) vscode.postMessage({ type: 'cancelHandoff', id: handoffDraft.id });
    handoffModal.classList.add('hidden');
    handoffDraft = null;
    handoffError.classList.add('hidden');
    screen.focus({ preventScroll: true });
  });
  handoffSend.addEventListener('click', () => {
    if (!handoffDraft) return;
    if (handoffSyncTimer !== null) { clearTimeout(handoffSyncTimer); handoffSyncTimer = null; }
    if (handoffDraft.phase === 'collecting') {
      handoffDraft.details = handoffText.value;
      handoffDraft.phase = 'creating';
      handoffText.readOnly = true;
      handoffSend.disabled = true;
      handoffSend.textContent = 'Creating…';
      handoffError.classList.add('hidden');
      vscode.postMessage({
        type: 'createHandoff', id: handoffDraft.id, details: handoffText.value,
        target: handoffTarget.value || handoffDraft.target,
      });
      return;
    }
    if (handoffDraft.phase === 'ackTimeout') {
      handoffSend.disabled = true;
      handoffSend.textContent = 'Accepting…';
      vscode.postMessage({ type: 'acceptHandoff', id: handoffDraft.id });
      return;
    }
    if (handoffDraft.phase !== 'review') return;
    handoffDraft[handoffCurrentMode] = handoffText.value;
    handoffSend.disabled = true;
    handoffCancel.disabled = true;
    handoffMode.disabled = true;
    handoffText.readOnly = true;
    handoffSend.textContent = 'Sending…';
    handoffError.classList.add('hidden');
    vscode.postMessage({
      type: 'confirmHandoff',
      id: handoffDraft.id,
      source: handoffDraft.source,
      target: handoffDraft.target,
      mode: handoffMode.value,
      text: handoffText.value,
    });
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Tab' && !handoffModal.classList.contains('hidden')) {
      // Hidden-but-enabled controls (the mode select in the details step) are
      // not focusable: including them made Tab land on nothing and stop.
      const focusable = [...handoffModal.querySelectorAll('select, textarea, button')]
        .filter((item) => !item.disabled && !item.hidden && !item.classList.contains('hidden')
          && item.getClientRects().length > 0);
      if (!focusable.length) return;
      const index = focusable.indexOf(document.activeElement);
      if (index === -1) {
        e.preventDefault();
        (e.shiftKey ? focusable.at(-1) : focusable[0]).focus();
        return;
      }
      if (e.shiftKey && index === 0) { e.preventDefault(); focusable.at(-1).focus(); }
      else if (!e.shiftKey && index === focusable.length - 1) { e.preventDefault(); focusable[0].focus(); }
      return;
    }
    if (e.key === 'Escape' && !handoffModal.classList.contains('hidden')) {
      e.preventDefault();
      handoffCancel.click();
      return;
    }
    if (e.key === 'Escape' && tabContextMenu && !tabContextMenu.classList.contains('hidden')) {
      e.preventDefault();
      closeTabContextMenu(true);
      return;
    }
    if (e.key === 'Escape' && !arbiterModal.classList.contains('hidden')) {
      e.preventDefault();
      arbiterCancel.click();
      return;
    }
    const inField = document.activeElement && ['input', 'textarea', 'select'].includes(document.activeElement.tagName.toLowerCase());
    // Alt+1..9 jumps to the Nth visible tab — the browser convention, and a
    // chord no agent TUI reads. Intercepted here so it never reaches tmux.
    if (isAltDigit(e) && !inField) {
      const visibleTabs = allTabs().filter((tab) => !tab.classList.contains('hidden'));
      const target = visibleTabs[Number(e.code.slice(5)) - 1];
      if (target) {
        e.preventDefault();
        const agent = target.dataset.agent;
        if (agent !== activeAgent) setActiveAgent(agent);
        vscode.postMessage({ type: 'switchAgent', agent });
        screen.focus({ preventScroll: true });
      }
      return;
    }
    // On the launcher card a bare digit starts the Nth listed agent.
    if (!overlay.classList.contains('hidden') && !launcherActions.classList.contains('hidden')
      && !inField && !e.altKey && !e.ctrlKey && !e.metaKey && e.key >= '1' && e.key <= '9') {
      const buttons = [...launcherActions.querySelectorAll('button[data-launch-agent]')].filter((b) => !b.disabled);
      const button = buttons[Number(e.key) - 1];
      if (button) { e.preventDefault(); button.click(); }
      return;
    }
    // If the user starts typing while focus is on body/wrap (e.g. after
    // switching windows or clicking empty space), focus the screen AND deliver
    // the key: focusing alone would swallow this first keystroke (the screen's
    // keydown listener never sees an event dispatched before it was focused).
    if (document.activeElement !== screen) {
      const isInput = document.activeElement && ['input', 'textarea', 'select'].includes(document.activeElement.tagName.toLowerCase());
      const isModalOpen = !handoffModal.classList.contains('hidden') || !arbiterModal.classList.contains('hidden')
        || !overlay.classList.contains('hidden') || !recallEl.classList.contains('hidden') || !timelineEl.classList.contains('hidden')
        || (tabContextMenu && !tabContextMenu.classList.contains('hidden')) || !launchMenu.classList.contains('hidden');
      if (!isInput && !isModalOpen && !e.metaKey && !e.altKey && !e.isComposing && isTextKey(e.key)) {
        screen.focus({ preventScroll: true });
        if (!isInputLocked()) {
          const bytes = keyToBytes(e);
          if (bytes !== null) {
            e.preventDefault();
            vscode.postMessage({
              type: 'input', agent: activeAgent, data: bytes,
              immediate: e.ctrlKey || !isTextKey(e.key),
            });
            return;
          }
        }
      }
    }
  });

  // ---- session chooser (rendered inside the overlay) -----------------------
  let allSessions = [];
  function relTime(ts) {
    if (!ts) return '';
    const d = (Date.now() - new Date(ts).getTime()) / 1000;
    if (isNaN(d)) return '';
    if (d < 60) return 'just now';
    if (d < 3600) return Math.floor(d / 60) + 'm ago';
    if (d < 86400) return Math.floor(d / 3600) + 'h ago';
    if (d < 604800) return Math.floor(d / 86400) + 'd ago';
    try { return new Date(ts).toLocaleDateString(); } catch { return ''; }
  }
  function renderSessions(animate = false) {
    const q = (sessionFilter.value || '').toLowerCase().trim();
    const list = q ? allSessions.filter((s) => (s.name || s.id || '').toLowerCase().includes(q)) : allSessions;
    sessionList.classList.toggle('stagger', animate);
    if (!allSessions.length) {
      sessionList.innerHTML = '<div class="sess-empty">No past conversations in this folder.</div>';
      return;
    }
    if (!list.length) { sessionList.innerHTML = '<div class="sess-empty">No match.</div>'; return; }
    let html = '';
    let i = 0;
    for (const s of list) {
      html += `<div class="sess-row" style="--i:${Math.min(i++, 9)}">`
            + `<button class="sess-item" data-id="${esc(s.id)}" title="${esc(s.id)}">`
            + `<span class="sess-name">${esc(s.name || s.id)}</span>`
            + `<span class="sess-date">${esc(relTime(s.lastTs))} · ${esc((s.id || '').slice(0, 8))}</span>`
            + `</button>`
            + `<button class="sess-del" data-del="${esc(s.id)}" title="Delete this conversation" aria-label="Delete conversation">✕</button>`
            + `</div>`;
    }
    sessionList.innerHTML = html;
  }
  function setSessions(list) {
    allSessions = list || [];
    const showFilter = allSessions.length >= 6;
    sessionFilter.classList.toggle('hidden', !showFilter);
    // A filter you can no longer see must not keep filtering the list.
    if (!showFilter) sessionFilter.value = '';
    renderSessions(true);
  }
  sessionFilter.addEventListener('input', () => renderSessions());
  sessionList.addEventListener('click', (e) => {
    const del = e.target.closest('.sess-del');
    if (del && del.dataset.del) {
      e.stopPropagation();
      vscode.postMessage({ type: 'deleteSession', agent: activeAgent, id: del.dataset.del });
      return;
    }
    const item = e.target.closest('.sess-item');
    if (item && item.dataset.id) vscode.postMessage({ type: 'resume', agent: activeAgent, id: item.dataset.id });
  });

  // ---- messages from the extension ----------------------------------------
  window.addEventListener('message', (event) => {
    const m = event.data;
    if (m.type === 'activeAgent') {
      ensureInstanceUi(m.agent, { label: m.label, agentType: m.agentType });
      frameCache[m.agent] = {
        frame: m.cachedFrame ?? null, meta: m.cachedMeta || '', name: m.cachedName || '', latencyMs: 0,
      };
      const history = scrollState[m.agent];
      if (m.historyMode === true) {
        // The host is holding this agent in scrollback; a content frame only
        // follows when its historyPending is set, which the `ready` handler
        // re-arms for a fresh webview. Without adopting the mode here the
        // switch painted the cached live frame and then froze.
        history.historyMode = true;
        history.pendingHistory = true;
        history.follow = false;
      } else if (history.historyMode) {
        history.historyMode = false;
        history.pendingHistory = false;
        history.follow = true;
      }
      setActiveAgent(m.agent);
    } else if (m.type === 'agents') {
      renderAgents(m);
    } else if (m.type === 'handoffDetails') {
      handoffDraft = {
        id: m.id, source: m.source, target: m.target, phase: 'collecting', details: m.details || '',
      };
      handoffTitle.textContent = m.findings ? 'Request review findings' : 'Create AgentMux handoff';
      handoffMeta.textContent = `${cap(m.source)} → ${cap(m.target)} · ${m.findings ? 'findings report back to the author' : 'optional context'}`;
      setHandoffTargets(m.targets, m.target, m.source);
      handoffModeLabel.classList.add('hidden');
      handoffMode.classList.add('hidden');
      handoffTextLabel.textContent = 'Optional details to include in the handoff';
      handoffText.value = handoffDraft.details;
      handoffText.placeholder = 'What should the other agent know or prioritize?';
      handoffText.maxLength = 4000;
      handoffText.readOnly = false;
      handoffSend.disabled = false;
      handoffSend.textContent = 'Create handoff';
      handoffCancel.disabled = false;
      handoffCancel.textContent = 'Cancel';
      handoffError.classList.add('hidden');
      handoffModal.classList.add('details-step');
      handoffModal.classList.remove('hidden');
      handoffText.focus();
      handoffText.setSelectionRange(handoffText.value.length, handoffText.value.length);
    } else if (m.type === 'handoffChecking') {
      handoffDraft = { id: m.id, source: m.source, target: m.target, phase: 'checking' };
      handoffTitle.textContent = 'Create AgentMux handoff';
      handoffMeta.textContent = `${cap(m.source)} → ${cap(m.target)} · checking readiness`;
      hideHandoffTarget();
      handoffModeLabel.classList.add('hidden');
      handoffMode.classList.add('hidden');
      handoffTextLabel.textContent = 'Agent readiness';
      handoffText.value = 'Checking agents…';
      handoffText.readOnly = true;
      handoffMode.disabled = true;
      handoffSend.disabled = true;
      handoffSend.textContent = 'Checking…';
      handoffCancel.disabled = false;
      handoffError.classList.add('hidden');
      handoffModal.classList.add('details-step');
      handoffModal.classList.remove('hidden');
      handoffCancel.focus();
    } else if (m.type === 'handoffPreparing') {
      handoffDraft = { id: m.id, source: m.source, target: m.target, phase: 'preparing' };
      handoffTitle.textContent = 'Creating AgentMux handoff';
      handoffMeta.textContent = `${cap(m.source)} → ${cap(m.target)} · source-authored context`;
      hideHandoffTarget();
      handoffModeLabel.classList.add('hidden');
      handoffMode.classList.add('hidden');
      handoffTextLabel.textContent = 'Generated handoff';
      handoffText.value = `${cap(m.source)} is preparing a focused handoff…`;
      handoffText.maxLength = 4000;
      handoffText.readOnly = true;
      handoffMode.disabled = true;
      handoffSend.disabled = true;
      handoffSend.textContent = 'Preparing…';
      handoffCancel.disabled = false;
      handoffError.classList.add('hidden');
      handoffModal.classList.add('details-step');
      handoffModal.classList.remove('hidden');
      handoffCancel.focus();
    } else if (m.type === 'handoffDraft') {
      handoffDraft = {
        id: m.id,
        source: m.source,
        target: m.target,
        phase: 'review',
        continue: m.continue,
        reviewOnly: m.reviewOnly,
        reviewFix: m.reviewFix,
      };
      handoffTitle.textContent = 'Review AgentMux handoff';
      handoffMeta.textContent = `${cap(m.source)} → ${cap(m.target)} · authored by source, Git facts added by AgentMux`;
      hideHandoffTarget();
      handoffModeLabel.classList.remove('hidden');
      handoffMode.classList.remove('hidden');
      handoffTextLabel.textContent = 'Message — fully editable before sending';
      handoffText.placeholder = '';
      handoffText.maxLength = 30000;
      handoffMode.value = m.mode || 'continue';
      handoffCurrentMode = handoffMode.value;
      handoffMode.disabled = false;
      handoffText.readOnly = false;
      handoffText.value = handoffDraft[handoffCurrentMode];
      // Not an error: what a cloud agent will not be able to see. Sending stays possible.
      handoffError.textContent = m.warning || '';
      handoffError.classList.toggle('hidden', !m.warning);
      handoffSend.disabled = false;
      handoffSend.textContent = 'Send handoff';
      handoffCancel.disabled = false;
      handoffCancel.textContent = 'Cancel';
      handoffModal.classList.remove('details-step');
      handoffModal.classList.remove('hidden');
      handoffText.focus();
      handoffText.setSelectionRange(0, 0);
    } else if (m.type === 'inputLocked') {
      applyPairLock();
    } else if (m.type === 'inputSuspended') {
      setHintOverride(m.reason === 'handoff' ? 'handoff in progress' : 'session operation in progress', 1200);
    } else if (m.type === 'imagePasted') {
      if (m.agent === activeAgent) setHintOverride(`attached ${m.name || 'image'}`, 2200);
    } else if (m.type === 'conversationCopied') {
      setHintOverride(`copied ${cap(m.agent)} conversation · ${m.lines || 0} lines`, 2400);
      if (btnCopyConv) {
        btnCopyConv.classList.add('copied');
        clearTimeout(copyFlashTimer);
        copyFlashTimer = setTimeout(() => btnCopyConv.classList.remove('copied'), 1500);
      }
    } else if (m.type === 'conversationOpened') {
      setHintOverride(`opened ${cap(m.agent)} conversation · ${m.lines || 0} lines`, 2400);
    } else if (m.type === 'inputError') {
      if (m.reason === 'workspace') {
        setHintOverride('workspace changed · unsent text discarded', 2500);
      } else if (m.reason === 'too-large') {
        setHintOverride('paste too large (limit 100 KB) · not sent', 2500);
      } else if (m.reason === 'image-too-large') {
        setHintOverride('image too large (limit 10 MB) · not attached', 2500);
      } else if (m.reason === 'unsupported-image') {
        setHintOverride('unsupported image format · not attached', 2500);
      } else if (m.reason === 'image-write') {
        setHintOverride('could not save pasted image', 2500);
      } else {
        const why = m.reason ? ` (${m.reason})` : '';
        setHintOverride(m.pendingBytes
          ? `input not delivered${why} · later keys discarded, retype`
          : `input not delivered${why} · retype`, 2500);
        setStatus('', 'dead', 'input failed');
      }
    } else if (m.type === 'agentStalled') {
      if (m.agent === activeAgent) setHintOverride('agent stalled (no response to prompt)', 4000);
    } else if (m.type === 'handoffCreateError') {
      if (!handoffDraft || handoffDraft.id !== m.id) return;
      handoffDraft.phase = 'collecting';
      handoffDraft.details = m.details || '';
      if (m.target) handoffDraft.target = m.target;
      handoffTitle.textContent = 'Create AgentMux handoff';
      setHandoffTargets(m.targets, m.target || handoffDraft.target, m.source || handoffDraft.source);
      handoffModeLabel.classList.add('hidden');
      handoffMode.classList.add('hidden');
      handoffTextLabel.textContent = 'Optional details to include in the handoff';
      handoffText.value = handoffDraft.details;
      handoffText.placeholder = 'What should the other agent know or prioritize?';
      handoffText.maxLength = 4000;
      handoffText.readOnly = false;
      handoffSend.disabled = false;
      handoffSend.textContent = 'Create handoff';
      handoffCancel.disabled = false;
      handoffError.textContent = m.error || 'The handoff cannot be created yet.';
      handoffError.classList.remove('hidden');
      handoffModal.classList.add('details-step');
      handoffText.focus();
    } else if (m.type === 'handoffDraftError') {
      if (!handoffDraft || handoffDraft.id !== m.id) return;
      handoffDraft.phase = 'failed';
      handoffError.textContent = m.error || 'The source agent could not prepare the handoff.';
      handoffError.classList.remove('hidden');
      handoffSend.disabled = true;
      handoffSend.textContent = 'Unavailable';
    } else if (m.type === 'handoffAwaitingAck') {
      if (!handoffDraft || handoffDraft.id !== m.id) return;
      handoffDraft.phase = 'awaitingAck';
      handoffText.readOnly = true;
      handoffMode.disabled = true;
      handoffSend.disabled = true;
      handoffSend.textContent = 'Waiting for ACK…';
      handoffCancel.disabled = true;
      handoffError.classList.add('hidden');
    } else if (m.type === 'handoffDelivering') {
      if (!handoffDraft || handoffDraft.id !== m.id) return;
      handoffDraft.phase = 'delivering';
      handoffText.readOnly = true;
      handoffMode.disabled = true;
      handoffCancel.disabled = true;
      handoffSend.disabled = true;
      handoffSend.textContent = 'Sending…';
    } else if (m.type === 'handoffAckTimeout') {
      if (!handoffDraft || handoffDraft.id !== m.id) return;
      handoffDraft.phase = 'ackTimeout';
      handoffSend.disabled = false;
      handoffSend.textContent = 'Accept manually';
      handoffCancel.disabled = false;
      handoffCancel.textContent = 'Dismiss';
      handoffError.textContent = 'Delivered, but acknowledgement was not observed. Accept manually to transfer ownership, or dismiss (nothing is ever resent).';
      handoffError.classList.remove('hidden');
    } else if (m.type === 'handoffManualError') {
      if (!handoffDraft || handoffDraft.id !== m.id) return;
      handoffSend.disabled = !!m.stale;
      handoffSend.textContent = m.stale ? 'Prepare again' : 'Accept manually';
      handoffCancel.disabled = !m.stale;
      handoffError.textContent = m.error || 'The target is no longer available.';
      handoffError.classList.remove('hidden');
    } else if (m.type === 'handoffCancelled') {
      handoffModal.classList.add('hidden');
      handoffDraft = null;
      screen.focus({ preventScroll: true });
    } else if (m.type === 'handoffResult') {
      handoffSend.disabled = false;
      handoffSend.textContent = 'Send handoff';
      if (m.ok) {
        handoffModal.classList.add('hidden');
        handoffDraft = null;
        handoffError.classList.add('hidden');
        handoffMode.disabled = false;
        handoffText.readOnly = false;
        handoffCancel.disabled = false;
        screen.focus({ preventScroll: true });
      } else {
        handoffCancel.disabled = false;
        handoffMode.disabled = false;
        handoffText.readOnly = false;
        handoffError.textContent = m.error || 'Handoff failed.';
        handoffError.classList.remove('hidden');
        handoffText.focus();
      }
    } else if (m.type === 'frame') {
      if (m.agent !== activeAgent) return;
      overlay.classList.add('hidden');
      const state = scrollState[activeAgent];
      state.alternateOn = !!m.alternateOn;
      state.mouseAny = !!m.mouseAny;
      state.mouseSgr = !!m.mouseSgr;
      state.historyAvailable = state.alternateOn ? 0 : (parseInt(m.historyAvailable, 10) || 0);
      const histChanged = state.historyMode !== !!m.historyMode;
      if (state.pendingHistory && !m.historyMode) {
        // An in-flight live tick landed ahead of the history capture: keep
        // waiting (and leave the spacer/viewport intact) unless the host
        // reports no scrollback available.
        if (state.historyAvailable <= 0) {
          state.pendingHistory = false;
          state.historyMode = false;
        } else {
          if (m.frame != null) frameCache[m.agent].frame = m.frame;
          return;
        }
      } else {
        state.historyMode = !!m.historyMode;
      }
      if (!state.historyMode) {
        syncHistorySpacer(state.alternateOn ? 0 : state.historyAvailable);
      }
      if (m.frame != null) {
        liveSeq = m.seq || 0;
        liveLines = m.historyMode ? null : m.frame.split('\n');
        // History captures can be hundreds of KB — they belong to the virtual
        // scroller while viewed, not to the per-agent cache that paints tab
        // switches. Keeping the last live frame instead is also exactly what
        // a switch back wants, since switching exits history mode.
        if (!m.historyMode) frameCache[m.agent].frame = m.frame;
        if (hasSelection()) pendingFrame = { agent: m.agent, frame: m.frame }; // don't clobber a copy in progress
        else { render(m.frame); pendingFrame = null; }
      } else if (m.delta) {
        if (!liveLines || m.delta.baseSeq !== liveSeq) {
          vscode.postMessage({ type: 'resync' }); // broken chain -> ask for a full frame
        } else {
          liveSeq = m.delta.seq;
          for (const [idx, raw] of m.delta.changes) liveLines[idx] = raw;
          frameCache[m.agent].frame = liveLines;
          if (hasSelection() || pendingFrame) {
            pendingFrame = { agent: m.agent, useLive: true };
          } else if (!patchRows(m.delta.changes)) {
            render(liveLines);
          }
        }
      }
      frameCache[m.agent].meta = m.meta || frameCache[m.agent].meta;
      frameCache[m.agent].name = m.name || frameCache[m.agent].name;
      frameCache[m.agent].latencyMs = parseInt(m.latencyMs, 10) || 0;
      applyFrameMeta(frameCache[m.agent].meta, frameCache[m.agent].name, frameCache[m.agent].latencyMs);
      const mode = typeof m.paneMode === 'string' ? m.paneMode : '';
      if (mode !== paneMode || histChanged) { paneMode = mode; applyPairLock(); }
    } else if (m.type === 'bgFrame') {
      // Background agent captures keep the inactive tab's cache warm so a
      // switch paints an at-most-seconds-old frame (and cursor) instantly.
      if (frameCache[m.agent] && m.agent !== activeAgent) {
        frameCache[m.agent].frame = m.frame;
        if (m.meta) frameCache[m.agent].meta = m.meta;
        if (m.name) frameCache[m.agent].name = m.name;
      }
    } else if (m.type === 'timeline') {
      renderTimeline(m.events);
      timelineEl.classList.remove('hidden');
    } else if (m.type === 'arbiterPrompt') {
      arbiterState = { id: m.id, phase: 'collecting' };
      const candidates = Array.isArray(m.candidates) && m.candidates.length
        ? m.candidates
        : (Array.isArray(m.participants) ? m.participants : []).map((id) => ({
            id, label: cap(id), model: '', status: 'idle', busy: false, selected: true,
          }));
      const minSec = Number(m.minTimeoutSeconds) || 15;
      const maxSec = Number(m.maxTimeoutSeconds) || 1800;
      const defaultSec = Number(m.timeoutSeconds) || 180;
      const candidateHtml = candidates.map((c) => {
        const label = c.label || cap(c.id);
        const statusTag = c.busy
          ? `<span class="arb-agent-status">${c.status === 'needs-input' ? 'needs input' : 'busy'}</span>`
          : '';
        const modelTag = c.model ? `<span class="arb-agent-model" title="${esc(c.model)}">${esc(c.model)}</span>` : '';
        return `<label class="arb-agent-opt${c.busy ? ' busy' : ''}">`
          + `<input type="checkbox" name="arbiter-agent" value="${esc(c.id)}"${c.selected && !c.busy ? ' checked' : ''}${c.busy ? ' disabled' : ''}>`
          + `<span class="arb-agent-name">${esc(label)}</span>${modelTag}${statusTag}</label>`;
      }).join('');
      arbiterMeta.textContent = 'Ask selected running agents in parallel, no file changes. The winner becomes Pair Mode writer.';
      arbiterBody.innerHTML =
        `<div class="arb-section">`
        + `<div class="arb-row-head"><span>Participants (min 2)</span><span id="arbiter-selected-count" class="arb-count"></span></div>`
        + `<div class="arb-agents">${candidateHtml}</div>`
        + `</div>`
        + `<div class="arb-timeout-row">`
        + `<label for="arbiter-timeout">Response timeout (s)</label>`
        + `<div class="arb-timeout-ctrl">`
        + `<input id="arbiter-timeout" type="number" min="${minSec}" max="${maxSec}" step="15" value="${defaultSec}">`
        + `<span id="arbiter-timeout-hint" class="arb-timeout-hint">${esc(fmtArbiterTimeout(defaultSec))}</span>`
        + `</div>`
        + `</div>`
        + '<textarea id="arbiter-text" spellcheck="false" placeholder="Design question, bug diagnosis, \'which approach is right\'…"></textarea>';
      arbiterError.classList.add('hidden');
      arbiterSend.textContent = 'Ask the agents';
      arbiterSend.classList.remove('hidden');
      arbiterCancel.disabled = false;
      arbiterModal.classList.remove('hidden');
      updateArbiterFormState();
      document.getElementById('arbiter-text').focus();
    } else if (m.type === 'arbiterGathering') {
      if (!arbiterState || arbiterState.id !== m.id) return;
      arbiterState.phase = 'gathering';
      const who = Array.isArray(m.participants) && m.participants.length
        ? m.participants.map((agent) => cap(agent)).join(', ')
        : 'selected agents';
      const timeoutLabel = fmtArbiterTimeout(m.timeoutSeconds || 180) || '3m';
      arbiterMeta.textContent = 'Participating agents are answering… input to those panes is paused until the round finishes.';
      arbiterBody.innerHTML = `<div class="sess-empty">Waiting for ${esc(who)} (up to ${esc(timeoutLabel)})…</div>`;
      arbiterSend.disabled = true;
      arbiterSend.textContent = 'Gathering…';
    } else if (m.type === 'arbiterVerdict') {
      if (!arbiterState || arbiterState.id !== m.id) return;
      arbiterState.phase = 'verdict';
      arbiterMeta.textContent = 'Pick the answer to act on — the winner becomes the Pair Mode writer.';
      const models = m.models || {};
      const side = (agent, text) => {
        const modelTag = models[agent] ? ` <span class="arb-agent-model">${esc(models[agent])}</span>` : '';
        return text
          ? `<details open class="arb-answer"><summary>${esc(cap(agent))}${modelTag}</summary><pre>${esc(text)}</pre>`
            + `<button class="primary" data-winner="${esc(agent)}">Use ${esc(cap(agent))}'s answer</button></details>`
          : `<div class="sess-empty">${esc(cap(agent))} returned no marked answer.</div>`;
      };
      const answered = m.answers || {};
      const roster = (m.participants && m.participants.length) ? m.participants : INSTANCE_IDS;
      arbiterBody.innerHTML = roster.map((agent) => side(agent, answered[agent])).join('');
      arbiterSend.classList.add('hidden');
      arbiterCancel.disabled = false;
    } else if (m.type === 'arbiterError') {
      if (!arbiterState || arbiterState.id !== m.id) return;
      if (arbiterState.phase === 'collecting') {
        arbiterSend.textContent = 'Ask the agents';
        arbiterError.textContent = m.error || 'Arbiter round failed.';
        arbiterError.classList.remove('hidden');
        updateArbiterFormState();
      } else {
        arbiterError.textContent = m.error || 'Arbiter round failed.';
        arbiterError.classList.remove('hidden');
        arbiterSend.disabled = true;
        arbiterCancel.disabled = false;
      }
    } else if (m.type === 'arbiterDone' || m.type === 'arbiterCancelled') {
      closeArbiter();
    } else if (m.type === 'promptHistory') {
      recallItems = Array.isArray(m.list) ? m.list : [];
      recallIndex = 0;
      recallFilter.value = '';
      renderRecall();
      recallEl.classList.remove('hidden');
      recallFilter.focus();
    } else if (m.type === 'others') {
      renderOthers(m);
    } else if (m.type === 'limits') {
      renderLimits(m.limits);
    } else if (m.type === 'preflight') {
      renderPreflight(m);
    } else if (m.type === 'nosession') {
      if (m.agent !== activeAgent) return;
      frameCache[m.agent] = { frame: null, meta: '', name: '', latencyMs: 0 };
      clearScreen();
      scrollState[activeAgent] = {
        top: 0, follow: true, historyMode: false, historyAvailable: 0, pendingHistory: false,
        alternateOn: false, mouseAny: false, mouseSgr: false,
      };
      setScrollTop(0);
      overlay.classList.remove('hidden');
      overlayFolder.textContent = m.folder || '';
      clearMeta();
      setStatus(m.name, 'dead', 'stopped');
      if (paneMode) { paneMode = ''; applyPairLock(); }
    } else if (m.type === 'sessions') {
      if (m.agent !== activeAgent) return;
      btnStart.disabled = false;
      btnStart.textContent = `＋ Start new ${cap(m.agent)}`;
      // Two shapes, driven by what the agent's CLI actually supports:
      // an extension-side conversation list, and/or the CLI's own resume.
      const label = cap(m.agent);
      const canList = m.canList !== false;
      const hasList = !!(m.list && m.list.length);
      if (hasList) {
        overlayTitle.textContent = `Attach to a ${label} session`;
        setSessions(m.list);
      } else if (canList) {
        overlayTitle.textContent = `No ${label} session here yet`;
        setSessions(m.list);
      } else {
        overlayTitle.textContent = `Start or resume ${label}`;
        sessionFilter.classList.add('hidden');
        sessionFilter.value = '';
        sessionList.innerHTML = `<div class="sess-empty">${esc(label)} keeps no per-folder conversation list here; “Resume previous session” continues its most recent one.</div>`;
      }
      btnResume.classList.toggle('hidden', !m.canResumeLatest);
    } else if (m.type === 'noWorkspace') {
      if (m.agent !== activeAgent) return;
      clearScreen();
      overlay.classList.remove('hidden');
      overlayTitle.textContent = 'Open a workspace folder';
      overlayFolder.textContent = 'Agent tmux sessions are never created outside a workspace.';
      sessionFilter.classList.add('hidden');
      sessionList.innerHTML = '';
      btnResume.classList.add('hidden');
      btnStart.disabled = true;
      for (const button of launcherActions.querySelectorAll('button')) button.disabled = true;
      statusName.textContent = '';
      clearMeta();
      setStatus('', 'dead', 'no workspace');
    }
  });

  // ---- boot ----------------------------------------------------------------
  measure();
  reportSize();
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(() => scheduleReportSize(true));
  if (window.ResizeObserver) new ResizeObserver(() => scheduleReportSize()).observe(wrap);
  window.addEventListener('resize', () => scheduleReportSize());
  vscode.postMessage({ type: 'ready' });
  setTimeout(() => screen.focus({ preventScroll: true }), 200);
})();
