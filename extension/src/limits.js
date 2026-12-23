// Account rate limits and Antigravity pane titles, read from each CLI's own local data.

const { execFile } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { stateHookPaths } = require('./integrations');

// ---- usage-limit bars ------------------------------------------------------------
// Account-level rate limits shown as two tiny bars per provider in the footer.
// Codex writes a rate_limits object into every token_count entry of its
// rollout JSONL files; Claude only hands the data to the status line, which
// STATUSLINE_SCRIPT stashes for us. Everything here is local file reads — no
// credentials, no network — and every failure just means "no bars".
async function tailText(file, bytes = 65536) {
  let handle;
  try {
    handle = await fs.promises.open(file, 'r');
    const { size } = await handle.stat();
    const start = Math.max(0, size - bytes);
    const buf = Buffer.alloc(size - start);
    await handle.read(buf, 0, buf.length, start);
    return buf.toString('utf8');
  } catch {
    return '';
  } finally {
    if (handle) await handle.close().catch(() => {});
  }
}

async function newestCodexRolloutFile() {
  const root = path.join(os.homedir(), '.codex', 'sessions');
  let newest = null;
  try {
    const years = (await fs.promises.readdir(root)).sort().reverse().slice(0, 2);
    for (const y of years) {
      const months = (await fs.promises.readdir(path.join(root, y))).sort().reverse().slice(0, 2);
      for (const mo of months) {
        // A rate_limits snapshot older than a day is stale anyway (its reset
        // windows rolled or the used% lies) — two day-dirs per month covers
        // today, yesterday and the month boundary without scanning history.
        const days = (await fs.promises.readdir(path.join(root, y, mo))).sort().reverse().slice(0, 2);
        for (const d of days) {
          for (const f of await fs.promises.readdir(path.join(root, y, mo, d))) {
            if (!f.startsWith('rollout-') || !f.endsWith('.jsonl')) continue;
            const full = path.join(root, y, mo, d, f);
            try {
              const { mtimeMs } = await fs.promises.stat(full);
              if (!newest || mtimeMs > newest[0]) newest = [mtimeMs, full];
            } catch { /* file raced the read */ }
          }
        }
      }
    }
  } catch {
    return null;
  }
  return newest ? newest[1] : null;
}

// One window object → normalized { pct, resetsAt (ms), minutes }, or null.
// A reset far in the past means the snapshot is stale, not informative.
function limitWindow(node) {
  if (!node || typeof node !== 'object') return null;
  const pct = node.used_percent ?? node.used_pct ?? node.percent ?? node.pct_used ?? node.pct;
  if (typeof pct !== 'number' || isNaN(pct)) return null;
  let resetsAt = node.resets_at ?? node.reset_at ?? node.resetsAt ?? null;
  if (typeof resetsAt === 'number') resetsAt = resetsAt > 1e12 ? resetsAt : resetsAt * 1000;
  else if (typeof resetsAt === 'string') resetsAt = Date.parse(resetsAt) || null;
  else resetsAt = null;
  if (resetsAt && resetsAt < Date.now() - 7200000) return null;
  const minutes = typeof (node.window_minutes ?? node.minutes) === 'number' ? (node.window_minutes ?? node.minutes) : null;
  return { pct, resetsAt, minutes };
}

// Claude's status line schema is not a stable API, so after trying the shapes
// we know (rate_limits.primary/secondary) the fallback collects every
// window-looking object and picks the two smallest windows — 5h ≈ 300min,
// week ≈ 10080min.
function extractLimitWindows(payload) {
  if (!payload || typeof payload !== 'object') return null;
  const rl = payload.rate_limits || payload.rateLimits || payload.limits;
  if (rl) {
    const primary = limitWindow(rl.primary) || limitWindow(rl.five_hour) || limitWindow(rl.fiveHour);
    const secondary = limitWindow(rl.secondary) || limitWindow(rl.seven_day) || limitWindow(rl.sevenDay) || limitWindow(rl.weekly);
    if (primary || secondary) return { primary: primary || null, secondary: secondary || null };
  }
  const found = [];
  const seen = new Set();
  const walk = (node, depth) => {
    if (!node || typeof node !== 'object' || depth > 6 || found.length > 12 || seen.has(node)) return;
    seen.add(node);
    const w = limitWindow(node);
    if (w) found.push(w);
    for (const v of Object.values(node)) if (v && typeof v === 'object') walk(v, depth + 1);
  };
  walk(payload, 0);
  found.sort((a, b) => (a.minutes ?? 1e9) - (b.minutes ?? 1e9));
  return found.length ? { primary: found[0] || null, secondary: found[1] || null } : null;
}

// The newest rate_limits entry in a rollout tail wins; older ones scroll away.
function rateLimitsFromRollout(text) {
  const lines = String(text || '').split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (!line.includes('rate_limits')) continue;
    try {
      const entry = JSON.parse(line);
      const rl = entry?.payload?.rate_limits || entry?.rate_limits;
      const windows = { primary: limitWindow(rl?.primary), secondary: limitWindow(rl?.secondary) };
      if (windows.primary || windows.secondary) return windows;
    } catch { /* the tail can cut a line in half */ }
  }
  return null;
}

async function readCodexRateLimits() {
  const file = await newestCodexRolloutFile();
  if (!file) return null;
  return rateLimitsFromRollout(await tailText(file));
}

async function readClaudeStatusLimits() {
  const paths = stateHookPaths();
  if (!paths) return null;
  try {
    if (!fs.existsSync(paths.statuslineData)) return null;
    return extractLimitWindows(JSON.parse(await fs.promises.readFile(paths.statuslineData, 'utf8')));
  } catch {
    return null;
  }
}

// ---- provider-native limit readers -------------------------------------------
// CodexBar's techniques, reimplemented at our scale: each provider's own CLI
// or the user's own credential file answers the question — we never handle
// browser cookies or run OAuth flows. Nothing leaves the machine except the
// provider's own API call; an absent binary or stale credential means no bar.

// agy's buckets name their window ("5h", "weekly", ...); map to minutes, else
// derive it from the reset timestamp so unknown labels still sort sensibly.
function agyWindowMinutes(window, resetsAt) {
  const w = String(window || '');
  if (/5\s*h|five.?hour/i.test(w)) return 300;
  if (/week/i.test(w)) return 10080;
  if (/day|daily/i.test(w)) return 1440;
  if (/month|mo\b/i.test(w)) return 43200;
  if (resetsAt) return Math.max(1, Math.round((resetsAt - Date.now()) / 60000));
  return null;
}

// `agy -p /usage --output-format json` (agy ≥1.1.11) returns
// {command:{data:{groups:[{name,buckets:[{name,window,remaining_fraction,
// reset_time}]}]}}}. Each group shares one weekly + one 5h limit across its
// models. Two bars can't carry every group, so the most-used group takes the
// bars and the rest land in the tooltip — the bottleneck is what matters.
function limitsFromAgy(text) {
  let doc;
  try { doc = JSON.parse(text); } catch { return null; }
  const groups = doc?.command?.data?.groups;
  if (!Array.isArray(groups)) return null;
  const parsed = [];
  for (const g of groups) {
    const wins = [];
    for (const b of g?.buckets || []) {
      const rem = b?.remaining_fraction;
      if (typeof rem !== 'number' || isNaN(rem)) continue;
      const resetsAt = Date.parse(b?.reset_time || '') || null;
      if (resetsAt && resetsAt < Date.now() - 7200000) continue;
      wins.push({ pct: Math.max(0, Math.min(100, (1 - rem) * 100)), resetsAt,
        minutes: agyWindowMinutes(b?.window, resetsAt), name: b?.name || b?.window || 'limit' });
    }
    if (wins.length) parsed.push({ name: g?.name || 'quota', wins, max: Math.max(...wins.map((w) => w.pct)) });
  }
  if (!parsed.length) return null;
  parsed.sort((a, b) => b.max - a.max); // binding constraint first, stable
  const main = parsed[0];
  main.wins.sort((a, b) => (a.minutes ?? 1e9) - (b.minutes ?? 1e9));
  const tips = parsed.slice(1).flatMap((g) =>
    g.wins.map((w) => `${g.name} · ${w.name}: ${Math.round(w.pct)}%`));
  return { primary: main.wins[0] || null, secondary: main.wins[1] || null, tips };
}

function execAgyUsage() {
  return new Promise((resolve) => {
    try {
      execFile('agy', ['-p', '/usage', '--output-format', 'json'],
        { timeout: 60000, maxBuffer: 2 * 1024 * 1024, cwd: os.tmpdir() },
        (err, stdout) => resolve(err ? '' : stdout));
    } catch {
      resolve('');
    }
  });
}

// ---- Antigravity pane-title fallback ----------------------------------------
// `agy` does not emit OSC title updates, so tmux leaves #{pane_title} at the
// host name and the tab subtitle stays blank. Each live `agy` process holds an
// open lock under ~/.gemini/antigravity-cli/presence/<uuid>.lock; matching that
// FD against the pane's process tree maps every Antigravity tab (including
// multiple instances in one workspace) to its exact conversation ID, and a
// cached `agy conversations list --limit 0` supplies its auto-generated title.
const AGY_TITLES_TTL_MS = 15000;
const AGY_TITLES_RETRY_MS = 5000;
const AGY_LOCK_RE = /[\\/]presence[\\/]([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.lock$/i;
let agyTitlesCache = new Map();
let agyTitlesFetchedAt = 0;
let agyTitlesPending = null;
let agyProcRoot = '/proc';

function setAgyProcRoot(root) {
  agyProcRoot = root || '/proc';
  agyTitlesCache = new Map();
  agyTitlesFetchedAt = 0;
  agyTitlesPending = null;
}

function readProcChildren(pid, procRoot) {
  try {
    const raw = fs.readFileSync(path.join(procRoot, pid, 'task', pid, 'children'), 'utf8').trim();
    return raw ? raw.split(/\s+/).filter((p) => /^\d+$/.test(p)) : [];
  } catch {
    return [];
  }
}

function agyConversationIdForPanePid(panePid, procRoot = agyProcRoot) {
  const rootPid = String(panePid || '').trim();
  if (!/^\d+$/.test(rootPid)) return '';
  if (procRoot === '/proc' && process.platform !== 'linux') return '';
  // Walk at most depth 2 (pane shell -> agy, or wrapper -> agy), bounded to 16 PIDs.
  const queue = [{ pid: rootPid, depth: 0 }];
  const seen = new Set([rootPid]);
  while (queue.length) {
    const { pid, depth } = queue.shift();
    try {
      const fds = fs.readdirSync(path.join(procRoot, pid, 'fd'));
      for (const fd of fds) {
        let target;
        try { target = fs.readlinkSync(path.join(procRoot, pid, 'fd', fd)); } catch { continue; }
        const match = AGY_LOCK_RE.exec(target);
        if (match) return match[1].toLowerCase();
      }
    } catch { /* process exited or unreadable */ }
    if (depth < 2) {
      for (const child of readProcChildren(pid, procRoot)) {
        if (!seen.has(child) && seen.size < 16) {
          seen.add(child);
          queue.push({ pid: child, depth: depth + 1 });
        }
      }
    }
  }
  return '';
}

function parseAgyConversationsList(text) {
  const titles = new Map();
  if (!text) return titles;
  let titleCol = -1;
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trimEnd();
    if (!line) continue;
    if (titleCol < 0 && /^ID\s+SIZE\s+MODIFIED\s+STATUS\s+TITLE\b/i.test(line)) {
      titleCol = line.indexOf('TITLE');
      continue;
    }
    const idMatch = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\s+/i.exec(line);
    if (!idMatch) continue;
    const id = idMatch[1].toLowerCase();
    let title = '';
    const rowMatch = /^[0-9a-f-]+\s+\S+(?:\s+[A-Za-z]+)?\s+\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}(?::\d{2})?\s+\S+\s+(.+)$/i.exec(line);
    if (rowMatch) {
      title = rowMatch[1].trim();
    } else if (titleCol > 0 && line.length > titleCol) {
      title = line.slice(titleCol).trim();
    }
    if (!title || /^\(untitled\)$/i.test(title)) continue;
    titles.set(id, title.slice(0, 120));
  }
  return titles;
}

function execAgyConversationsList() {
  return new Promise((resolve) => {
    try {
      execFile('agy', ['conversations', 'list', '--limit', '0'],
        { timeout: 5000, maxBuffer: 2 * 1024 * 1024, cwd: os.tmpdir() },
        (err, stdout) => resolve(err ? '' : stdout));
    } catch {
      resolve('');
    }
  });
}

async function resolveAgyPaneTitle(panePid) {
  const convId = agyConversationIdForPanePid(panePid);
  if (!convId) return '';
  const now = Date.now();
  const cached = agyTitlesCache.get(convId) || '';
  const stale = now - agyTitlesFetchedAt >= AGY_TITLES_TTL_MS;
  const retryMissing = !cached && now - agyTitlesFetchedAt >= AGY_TITLES_RETRY_MS;
  if (stale || retryMissing) {
    if (!agyTitlesPending) {
      agyTitlesPending = execAgyConversationsList()
        .then((out) => {
          const parsed = parseAgyConversationsList(out);
          // Keep last known titles on transient failure/empty output.
          if (out) agyTitlesCache = parsed;
          agyTitlesFetchedAt = Date.now();
          return agyTitlesCache;
        })
        .finally(() => { agyTitlesPending = null; });
    }
    // Serve cached titles immediately without stalling the poll tick; await
    // only on a cache miss so a newly-detected tab gets its title right away.
    if (!cached) await agyTitlesPending;
  }
  return agyTitlesCache.get(convId) || '';
}

// One small GET to the provider's own API, JSON out or null. 64 KB cap — a
// usage payload is a few hundred bytes; anything bigger is a redirect or an
// error page we don't want in the parser.
function httpsGetJson(urlStr, headers) {
  const https = require('https');
  return new Promise((resolve) => {
    let settled = false;
    const done = (v) => { if (!settled) { settled = true; resolve(v); } };
    try {
      const req = https.get(urlStr, { headers, timeout: 12000 }, (res) => {
        if (res.statusCode !== 200) { res.resume(); return done(null); }
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (c) => { body += c; if (body.length > 65536) { res.destroy(); done(null); } });
        res.on('end', () => { try { done(JSON.parse(body)); } catch { done(null); } });
      });
      req.on('timeout', () => { req.destroy(); done(null); });
      req.on('error', () => done(null));
    } catch {
      done(null);
    }
  });
}

// Anthropic's OAuth usage endpoint: five_hour is the session window,
// seven_day the weekly one; per-model weeklies go to the tooltip. utilization
// is a 0-100 percent. Stale resets mean the credential is long expired.
function limitsFromClaudeOauth(json) {
  if (!json || typeof json !== 'object') return null;
  const win = (node, minutes) => {
    const u = node?.utilization;
    if (typeof u !== 'number' || isNaN(u)) return null;
    const resetsAt = Date.parse(node?.resets_at || '') || null;
    if (resetsAt && resetsAt < Date.now() - 7200000) return null;
    return { pct: Math.max(0, Math.min(100, u)), resetsAt, minutes };
  };
  const tips = ['seven_day_sonnet', 'seven_day_opus']
    .map((k) => ({ k, w: win(json[k], 10080) }))
    .filter((e) => e.w)
    .map((e) => `${e.k === 'seven_day_sonnet' ? 'Sonnet' : 'Opus'} wk: ${Math.round(e.w.pct)}%`);
  const primary = win(json.five_hour, 300);
  const secondary = win(json.seven_day, 10080);
  if (!primary && !secondary && !tips.length) return null;
  return { primary, secondary, tips };
}

// ~/.claude/.credentials.json is Claude Code's file credential store (Linux;
// macOS keeps it in the Keychain — out of reach without a prompt we must
// never trigger). An expired access token would just 401, but checking
// expiresAt spares the round trip. We never refresh the token ourselves:
// rotating the refresh token could log the user out of the claude CLI.
async function readClaudeOauthLimits(homeDir = os.homedir()) {
  try {
    const creds = JSON.parse(await fs.promises.readFile(path.join(homeDir, '.claude', '.credentials.json'), 'utf8'));
    const oauth = creds?.claudeAiOauth;
    if (!oauth?.accessToken) return null;
    if (typeof oauth.expiresAt === 'number' && oauth.expiresAt < Date.now() + 60000) return null;
    return limitsFromClaudeOauth(await httpsGetJson('https://api.anthropic.com/api/oauth/usage', {
      Authorization: `Bearer ${oauth.accessToken}`,
      'anthropic-beta': 'oauth-2025-04-20',
    }));
  } catch {
    return null;
  }
}

// ---- CodexBar (optional gap-filler) ----------------------------------------
// CodexBar (github.com/steipete/CodexBar) owns what stays deliberately out of
// scope here: OAuth flows, browser cookies and ~100 provider fetchers. When
// its CLI happens to be installed, `codexbar usage --json` fills in providers
// the native readers can't reach (devin, opencode subscriptions, ...). It is
// strictly additive — every provider works without it, and nothing depends on
// it being present.
const CODEXBAR_LABELS = { antigravity: 'agy', opencodego: 'oc-go', opencode: 'opencode' };

function codexbarWindow(w) {
  if (!w || typeof w.usedPercent !== 'number' || isNaN(w.usedPercent)) return null;
  return {
    pct: w.usedPercent,
    resetsAt: Date.parse(w.resetsAt || '') || null,
    minutes: typeof w.windowMinutes === 'number' ? w.windowMinutes : null,
    label: typeof w.resetDescription === 'string' ? w.resetDescription : '',
  };
}

// [{provider, usage:{primary, secondary, tertiary, extraRateWindows:[{window,title}]}}]
// → { label: { primary, secondary, tips } }. Windows are sorted by size so a
// provider reporting weekly-as-primary still renders the short window first.
function limitsFromCodexbar(text) {
  let arr;
  try { arr = JSON.parse(text); } catch { return null; }
  if (!Array.isArray(arr)) return null;
  const out = {};
  for (const entry of arr) {
    const who = String(entry?.provider || '');
    if (!who) continue;
    const u = entry?.usage || {};
    const wins = [u.primary, u.secondary, u.tertiary].map(codexbarWindow).filter(Boolean);
    wins.sort((a, b) => (a.minutes ?? 1e9) - (b.minutes ?? 1e9));
    const tips = (Array.isArray(u.extraRateWindows) ? u.extraRateWindows : [])
      .map((e) => `${e?.title || 'extra'}: ${Math.round(e?.window?.usedPercent ?? NaN)}%`)
      .filter((s) => !s.includes('NaN'));
    if (!wins.length && !tips.length) continue;
    if (u.primary?.resetDescription && wins[0]) wins[0].label = u.primary.resetDescription;
    out[CODEXBAR_LABELS[who] || who] = { primary: wins[0] || null, secondary: wins[1] || null, tips };
  }
  return Object.keys(out).length ? out : null;
}

function execCodexbarJson() {
  return new Promise((resolve) => {
    try {
      execFile('codexbar', ['usage', '--json'], { timeout: 45000, maxBuffer: 8 * 1024 * 1024 },
        (err, stdout) => resolve(err ? '' : stdout));
    } catch {
      resolve('');
    }
  });
}

module.exports = {
  limitWindow, extractLimitWindows, rateLimitsFromRollout, readCodexRateLimits, readClaudeStatusLimits,
  agyWindowMinutes, limitsFromAgy, execAgyUsage, setAgyProcRoot, agyConversationIdForPanePid,
  parseAgyConversationsList, resolveAgyPaneTitle, limitsFromClaudeOauth, readClaudeOauthLimits,
  limitsFromCodexbar, execCodexbarJson,
};
