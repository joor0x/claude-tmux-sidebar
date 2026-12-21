// Transcript tailing (tokens, turns, current tool) and the event ledger.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { cfg, workspaceFolder } = require('./config');
const { normalizedPath, hasSymlinkSegment, writeFileNoFollowSync, writeFileNoFollow } = require('./util');
const { getProjectDir, readFirstJsonLine } = require('./history');

// ---- transcript telemetry ------------------------------------------------------
// Ground-truth session stats the pane can never show, tailed incrementally
// (offset reads only) from the CLIs' own JSONL transcripts. Pure fs work on the
// extension host: zero tmux processes, nothing on the live refresh path.
// Transcript formats are not a stable API — every parse is guarded and the
// whole feature degrades to hiding its chips.
class TranscriptTail {
  constructor(agent) {
    this.agent = agent;
    this.file = null;
    this.offset = 0;
    this.carry = '';
    this.stats = null;
    this._busy = false;
    this._scanAt = 0;
    this._cwdMismatch = new Set();
  }

  reset() {
    this.file = null;
    this.offset = 0;
    this.carry = '';
    this.stats = null;
  }

  async poll(cwd, preferredSessionId = '') {
    if (this._busy || !cwd) return this.stats;
    this._busy = true;
    try {
      const now = Date.now();
      if (!this.file || now - this._scanAt > 5000 || (preferredSessionId && this._preferredId !== preferredSessionId)) {
        this._scanAt = now;
        this._preferredId = preferredSessionId || '';
        // Agents without readable local transcripts (e.g. Antigravity, whose
        // conversations live in a database) simply report no telemetry.
        const newest = this.agent === 'claude' ? await this.newestClaude(cwd, preferredSessionId)
          : this.agent === 'codex' ? await this.newestCodex(cwd, preferredSessionId)
            : null;
        if (newest !== this.file) {
          this.reset();
          this.file = newest;
          if (this.file) {
            try {
              const size = (await fs.promises.stat(this.file)).size;
              if (size > 2 * 1024 * 1024) {
                this.offset = size - 512 * 1024;
                this.carry = null; // skip the first partial line; stats become approximate
              }
            } catch { /* file removed */ }
          }
        }
      }
      if (this.file) await this.readAppended();
    } catch { /* best-effort */ }
    finally { this._busy = false; }
    return this.stats;
  }

  async newestClaude(cwd, preferredSessionId = '') {
    const dir = getProjectDir(cwd);
    if (!dir) return null;
    if (preferredSessionId && !preferredSessionId.includes('/') && !preferredSessionId.includes('\\')) {
      const exact = path.join(dir, `${path.basename(preferredSessionId)}.jsonl`);
      try {
        await fs.promises.access(exact);
        return exact;
      } catch { /* fall back to newest */ }
    }
    try {
      const entries = await fs.promises.readdir(dir);
      let best = null;
      let bestM = 0;
      for (const f of entries) {
        if (!f.endsWith('.jsonl')) continue;
        const full = path.join(dir, f);
        try {
          const m = (await fs.promises.stat(full)).mtimeMs;
          if (m > bestM) { bestM = m; best = full; }
        } catch { /* removed mid-scan */ }
      }
      return best;
    } catch { return null; }
  }

  async newestCodex(cwd, preferredSessionId = '') {
    const root = path.join(os.homedir(), '.codex', 'sessions');
    const dayDirs = [];
    try {
      const years = (await fs.promises.readdir(root)).sort().reverse().slice(0, 1);
      for (const y of years) {
        const yDir = path.join(root, y);
        const months = (await fs.promises.readdir(yDir)).sort().reverse().slice(0, 2);
        for (const mo of months) {
          const mDir = path.join(yDir, mo);
          const days = (await fs.promises.readdir(mDir)).sort().reverse().slice(0, 3);
          for (const d of days) {
            dayDirs.push(path.join(mDir, d));
            if (dayDirs.length >= 3) break;
          }
          if (dayDirs.length >= 3) break;
        }
      }
    } catch { return null; }
    const candidates = [];
    for (const dir of dayDirs) {
      try {
        const files = await fs.promises.readdir(dir);
        for (const f of files) {
          if (!f.startsWith('rollout-') || !f.endsWith('.jsonl')) continue;
          const full = path.join(dir, f);
          try {
            const m = (await fs.promises.stat(full)).mtimeMs;
            candidates.push([m, full]);
          } catch { /* skip */ }
        }
      } catch { /* skip */ }
    }
    candidates.sort((a, b) => b[0] - a[0]);
    const wanted = normalizedPath(cwd);
    let fallback = null;
    for (const [, full] of candidates.slice(0, 10)) {
      if (this._cwdMismatch.has(full)) continue;
      // A parse failure (torn write, oversized line) is not "another cwd":
      // only a readable session_meta naming a different folder is remembered.
      const head = await readFirstJsonLine(full);
      if (!head.ok) continue;
      const payload = head.value?.payload || head.value || {};
      const sessionCwd = payload.cwd || '';
      if (!sessionCwd || normalizedPath(sessionCwd) !== wanted) {
        this._cwdMismatch.add(full);
        continue;
      }
      if (preferredSessionId) {
        const sid = payload.id || payload.session_id || '';
        if (sid === preferredSessionId) return full;
        if (!fallback) fallback = full;
      } else {
        return full;
      }
    }
    return fallback;
  }

  async readAppended() {
    try {
      const stat = await fs.promises.stat(this.file);
      if (stat.size < this.offset) { this.offset = 0; this.carry = ''; this.stats = null; }
      if (stat.size === this.offset) return;
      const handle = await fs.promises.open(this.file, 'r');
      try {
        const len = Math.min(stat.size - this.offset, 1024 * 1024);
        const buf = Buffer.alloc(len);
        const { bytesRead } = await handle.read(buf, 0, len, this.offset);
        this.offset += bytesRead;
        let text = buf.toString('utf8', 0, bytesRead);
        if (this.carry === null) {
          const nl = text.indexOf('\n');
          text = nl >= 0 ? text.slice(nl + 1) : '';
          this.carry = '';
          (this.stats || (this.stats = this.newStats())).approx = true;
        }
        text = this.carry + text;
        const lines = text.split('\n');
        this.carry = lines.pop();
        for (const line of lines) {
          if (!line) continue;
          try { this.ingest(JSON.parse(line)); } catch { /* skip malformed */ }
        }
      } finally {
        await handle.close();
      }
    } catch { /* file removed or read error */ }
  }

  newStats() {
    return { model: '', inTokens: 0, outTokens: 0, cacheTokens: 0, turns: 0, lastTool: '', turnStartedAt: 0, approx: false };
  }

  ingest(obj) {
    const s = this.stats || (this.stats = this.newStats());
    if (this.agent === 'claude') {
      if (obj.type === 'user' && !obj.isMeta) {
        s.turns++;
        s.turnStartedAt = Date.parse(obj.timestamp) || Date.now();
      }
      const msg = obj.message;
      if (obj.type === 'assistant' && msg) {
        if (msg.model) s.model = msg.model;
        const u = msg.usage;
        if (u) {
          s.outTokens += u.output_tokens || 0;
          s.inTokens = (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
          s.cacheTokens = u.cache_read_input_tokens || 0;
        }
        if (Array.isArray(msg.content)) {
          for (const block of msg.content) {
            if (block && block.type === 'tool_use' && block.name) s.lastTool = block.name;
          }
        }
      }
      return;
    }
    const payload = obj.payload || {};
    const kind = payload.type || obj.type || '';
    if (kind === 'user_message') {
      s.turns++;
      s.turnStartedAt = Date.parse(obj.timestamp) || Date.now();
    } else if (kind === 'token_count') {
      const u = payload.info?.total_token_usage || payload.total_token_usage || payload.usage;
      if (u) {
        s.inTokens = u.input_tokens || 0;
        s.outTokens = u.output_tokens || 0;
        s.cacheTokens = u.cached_input_tokens || u.cache_read_input_tokens || 0;
      }
    } else if (kind === 'session_meta') {
      const model = payload.payload?.model || payload.model;
      if (model) s.model = String(model);
    }
  }
}

// ---- workspace event ledger --------------------------------------------------
// Append-only JSONL under .claude/agentmux/: session lifecycle, turns, discarded
// input and every handoff transition. It powers the Timeline overlay and lets a
// delivered handoff survive an extension-host restart (rehydrated as
// manual-accept only — never resent). Writes are serialized and fire-and-forget
// so a slow disk can never block the tick or input paths.
class EventLog {
  constructor() {
    this._queue = Promise.resolve();
    this._appends = 0;
  }

  dir() {
    const cwd = workspaceFolder();
    return cwd ? path.join(cwd, '.claude', 'agentmux') : null;
  }

  file() {
    const dir = this.dir();
    return dir ? path.join(dir, 'ledger.jsonl') : null;
  }

  ensureDir() {
    const cwd = workspaceFolder();
    const dir = this.dir();
    if (!cwd || !dir || hasSymlinkSegment(dir, cwd)) return null;
    fs.mkdirSync(dir, { recursive: true });
    if (hasSymlinkSegment(dir, cwd)) return null;
    const ignore = path.join(dir, '.gitignore');
    if (!fs.existsSync(ignore) && !hasSymlinkSegment(ignore, cwd)) {
      writeFileNoFollowSync(ignore, '*\n', { mode: 0o644 });
    }
    return dir;
  }

  append(event) {
    if (cfg().get('eventLog') === false) return;
    const cwd = workspaceFolder();
    const file = this.file();
    if (!cwd || !file) return;
    this._queue = this._queue.then(async () => {
      if (!this.ensureDir()) return;
      if (hasSymlinkSegment(file, cwd)) return;
      await writeFileNoFollow(file, JSON.stringify({ ts: Date.now(), ...event }) + '\n', { append: true, mode: 0o600 });
      if (++this._appends % 50 === 0) await this.prune(file, cwd);
    }).catch(() => {});
  }

  async prune(file, cwd = workspaceFolder()) {
    if (!cwd || hasSymlinkSegment(file, cwd)) return;
    const stat = await fs.promises.lstat(file);
    if (stat.isSymbolicLink() || stat.size < 512 * 1024) return;
    const lines = (await fs.promises.readFile(file, 'utf8')).split('\n').filter(Boolean);
    if (lines.length > 200) await writeFileNoFollow(file, lines.slice(-200).join('\n') + '\n', { mode: 0o600 });
  }

  async tail(limit = 100) {
    const cwd = workspaceFolder();
    const file = this.file();
    if (!cwd || !file || hasSymlinkSegment(file, cwd)) return [];
    try {
      await this._queue;
      const raw = await fs.promises.readFile(file, 'utf8');
      const events = [];
      for (const line of raw.split('\n')) {
        if (!line) continue;
        try { events.push(JSON.parse(line)); } catch { /* skip malformed */ }
      }
      return events.slice(-limit);
    } catch {
      return [];
    }
  }

  async clear() {
    const cwd = workspaceFolder();
    const file = this.file();
    if (!cwd || !file || hasSymlinkSegment(file, cwd)) return;
    try { await writeFileNoFollow(file, '', { mode: 0o600 }); } catch { /* nothing to clear */ }
  }
}

module.exports = { TranscriptTail, EventLog };
