// Talking to tmux: the control-mode client, the pipe-pane tap, and the exec fallbacks.

const { execFile, spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { cfg } = require('./config');
const { runFile, shellQuote, tmuxPaneTarget, privateRuntimeDir } = require('./util');

// ---- tmux transport ----------------------------------------------------------
//
// Two transports share one contract ({ ok, out }):
//  - execFile: one fork/exec per command (always available, always the fallback).
//  - control mode: a single long-lived `tmux -C` client; each command is one
//    stdin line and one-or-more %begin/%end-framed replies. This removes the
//    steady-state fork/exec cost entirely. Probed on this platform: raw escape
//    bytes survive block output verbatim, and a ';'-fused line yields one
//    %begin block PER command, so replies are counted per fused part.
//
// Correctness rules: commands whose argv cannot be one control line (embedded
// newline/NUL, e.g. paste payloads) always use execFile; a wedged client hits a
// per-command timeout, everything in flight resolves ok:false, and NOTHING is
// ever replayed (failed input must be reported, not re-sent).

// Every tmux invocation is bounded: a tmux server shared with many sessions
// and several TmuxAgents windows can answer slowly, and an unanswered call must
// degrade to "try again" rather than wedge the input pump (queue.inFlight),
// the presence loop (_presenceRunning) or the tick loop forever — that wedge
// is what used to make typing silently stop working until a window reload.
// Timeouts resolve { ok:false, timedOut:true } so callers can tell "unknown"
// (keep state, keep the user's text) from a real tmux error (session gone).
let tmuxExecTimeoutMs = 15000;
let tmuxInputTimeoutMs = 10000;
// Session-identity probes are small and frequent: bound them tighter than full
// frame captures so a slow server degrades presence instead of stalling it.
const TMUX_PROBE_TIMEOUT_MS = 8000;
const TMUX_CAPTURE_TIMEOUT_MS = 20000;
// A control-mode command unanswered for this long means the client itself is
// wedged (not just one slow command): tear it down and fall back to execFile.
const CONTROL_WEDGED_MS = 10000;

// Test seam (see test/test.js): shorten the bounds so timeout paths run fast.
function setTmuxTimeouts(execMs, inputMs) {
  if (Number.isFinite(execMs) && execMs > 0) tmuxExecTimeoutMs = execMs;
  if (Number.isFinite(inputMs) && inputMs > 0) tmuxInputTimeoutMs = inputMs;
}

function tmuxExecFile(args, timeoutMs = tmuxExecTimeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    const done = (value) => {
      if (settled) return;
      settled = true;
      if (timer) { clearTimeout(timer); timer = null; }
      resolve(value);
    };
    let child = null;
    try {
      child = execFile('tmux', args, { maxBuffer: 16 * 1024 * 1024 }, (err, stdout) => {
        done(err && err.killed
          ? { ok: false, out: stdout || '', timedOut: true }
          : { ok: !err, out: stdout || '' });
      });
    } catch { done({ ok: false, out: '' }); }
    // One mechanism only (no execFile `timeout` option alongside this): the
    // flag above is what makes timeouts deterministic, including under the
    // test mock, which ignores spawn options entirely.
    if (!settled && timeoutMs > 0) {
      timer = setTimeout(() => {
        timer = null;
        if (child) { try { child.kill('SIGKILL'); } catch { /* already gone */ } }
        done({ ok: false, out: '', timedOut: true });
      }, timeoutMs);
    }
  });
}

class TmuxControlClient {
  constructor() {
    this.proc = null;
    this.alive = false;
    this.buffer = '';
    this.pending = [];      // one slot per expected %begin block
    this.current = null;    // { entry, lines } for the open block
    this.failures = 0;
    this.failedAt = 0;
    this.notificationHandler = null;
    this.sessionName = `_tmux_agents_ctl_${process.pid}`;
    // Subscriptions only fire for panes in the client's ATTACHED session
    // (probed on tmux 3.6), so the client parks on its own throwaway session
    // and switch-client's onto the active agent's session to watch it.
    this.attachedSession = null;
    this.sawExit = false;
  }

  static controlSafe(args) {
    for (const a of args) {
      const s = String(a);
      if (s.includes('\n') || s.includes('\r') || s.includes('\0')) return false;
    }
    return true;
  }

  static quoteArg(value) {
    return `'${String(value).replace(/'/g, `'\\''`)}'`;
  }

  usable() {
    return this.alive && this.proc && this.proc.exitCode === null;
  }

  ensure() {
    if (this.usable()) return true;
    if (this.proc) return false; // still starting or tearing down
    const now = Date.now();
    if (this.failures >= 3 && now - this.failedAt < 60000) return false; // circuit breaker
    let proc;
    try {
      proc = spawn('tmux', [
        '-C', 'new-session', '-A', '-D', '-s', this.sessionName, '-x', '2', '-y', '2',
      ], { stdio: ['pipe', 'pipe', 'ignore'] });
    } catch {
      this.fail();
      return false;
    }
    this.proc = proc;
    this.alive = true;
    this.buffer = '';
    this.pending = [{ remaining: 1, ok: true, out: '', resolve: () => {}, timer: null }]; // implicit connect reply
    this.current = null;
    this.attachedSession = this.sessionName;
    this.sawExit = false;
    proc.on('error', () => this.destroy(true));
    proc.on('exit', () => this.destroy(!this.sawExit));
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (chunk) => this.onData(chunk));
    // Never receive pane output floods; the parking session dies with us.
    // (set-option does not accept '='-exact session targets — plain name here.)
    this.exec(['refresh-client', '-f', 'no-output']);
    this.exec(['set-option', '-t', this.sessionName, 'destroy-unattached', 'on']);
    return true;
  }

  // Attach the client to `name` so subscriptions on its panes fire; with no
  // name, park back on the throwaway home session.
  async attachTo(name) {
    if (!this.usable()) return false;
    if (name) {
      if (this.attachedSession === name) return true;
      const switched = await this.exec(['switch-client', '-t', `=${name}`]);
      if (switched.ok) this.attachedSession = name;
      return switched.ok;
    }
    if (this.attachedSession === this.sessionName) return true;
    const parked = await this.exec(['new-session', '-A', '-D', '-s', this.sessionName, '-x', '2', '-y', '2']);
    if (parked.ok) {
      this.attachedSession = this.sessionName;
      this.exec(['set-option', '-t', this.sessionName, 'destroy-unattached', 'on']);
    }
    return parked.ok;
  }

  exec(args, timeoutMs = 0) {
    if (!this.usable()) return Promise.resolve({ ok: false, out: '', transportFailed: true });
    // One command per control line. A single line always yields exactly one
    // %begin/%end block, on every tmux version. ';'-fused lines do NOT: some
    // versions reply with one block per part, others with one block for the
    // whole line, which desynchronized this reply queue (stalled input for
    // 10s until the watchdog killed the client, and leaked the \x1f meta
    // line into rendered frames). Commands split from one argv are written in
    // a single stdin flush, so they still run back-to-back on the client.
    const commands = [[]];
    for (const a of args) {
      if (a === ';') commands.push([]);
      else commands[commands.length - 1].push(a);
    }
    const parts = commands.length;
    return new Promise((resolve) => {
      const entry = {
        remaining: parts, ok: true, out: '', resolve, softTimer: null,
        timer: setTimeout(() => this.destroy(true, { timedOut: true }), CONTROL_WEDGED_MS),
      };
      // Two clocks. The caller's own budget (a 1.5s probe, a 3s capture) only
      // gives up on THIS command: the entry answers `timedOut` now and its
      // late reply is swallowed when it arrives, so the queue stays in step
      // and the client keeps serving everyone else. Only the long watchdog
      // above says "the client itself is wedged" and tears it down.
      if (timeoutMs > 0 && timeoutMs < CONTROL_WEDGED_MS) {
        entry.softTimer = setTimeout(() => {
          entry.softTimer = null;
          if (!entry.resolve) return;
          const settle = entry.resolve;
          entry.resolve = null;
          settle({ ok: false, out: '', timedOut: true });
        }, timeoutMs);
      }
      for (let i = 0; i < parts; i++) this.pending.push(entry);
      const lines = commands
        .map((cmd) => cmd.map((a) => TmuxControlClient.quoteArg(a)).join(' '))
        .join('\n');
      try {
        this.proc.stdin.write(lines + '\n');
      } catch {
        this.destroy(true);
      }
    });
  }

  onData(chunk) {
    this.buffer += chunk;
    let idx;
    while ((idx = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, idx);
      this.buffer = this.buffer.slice(idx + 1);
      this.onLine(line);
    }
  }

  onLine(line) {
    if (this.current) {
      if (/^%end \d+ \d+/.test(line) || /^%error \d+ \d+/.test(line)) {
        const { entry, lines } = this.current;
        this.current = null;
        entry.ok = entry.ok && line.startsWith('%end ');
        entry.out += lines.length ? lines.join('\n') + '\n' : '';
        entry.remaining--;
        if (entry.remaining === 0) {
          if (entry.timer) clearTimeout(entry.timer);
          if (entry.softTimer) clearTimeout(entry.softTimer);
          // null: the caller's soft timeout already answered; this is the late
          // reply, consumed here only to keep the block queue aligned.
          if (entry.resolve) entry.resolve({ ok: entry.ok, out: entry.out });
        }
        return;
      }
      this.current.lines.push(line);
      return;
    }
    if (/^%begin \d+ \d+/.test(line)) {
      const entry = this.pending.shift();
      if (entry) this.current = { entry, lines: [] };
      else this.current = { entry: { remaining: 1, ok: true, out: '', resolve: () => {}, timer: null }, lines: [] };
      return;
    }
    if (line === '%exit') { this.sawExit = true; return; } // 'exit' event handles teardown
    if (line.startsWith('%session-changed ')) {
      this.attachedSession = line.split(' ').slice(2).join(' ');
    }
    if (this.notificationHandler) this.notificationHandler(line);
  }

  fail() {
    this.failures++;
    this.failedAt = Date.now();
  }

  destroy(failed = false, extra = null) {
    const proc = this.proc;
    this.proc = null;
    this.alive = false;
    const settled = new Set();
    const flush = (entry) => {
      if (!entry || settled.has(entry)) return;
      settled.add(entry);
      if (entry.timer) clearTimeout(entry.timer);
      if (entry.softTimer) clearTimeout(entry.softTimer);
      // transportFailed distinguishes "the control client died" from a real
      // tmux error reply, so callers can retry over execFile instead of
      // treating a wedged transport as a missing session or failed input.
      if (entry.resolve) entry.resolve({ ok: false, out: '', transportFailed: true, ...(extra || {}) });
    };
    if (this.current) flush(this.current.entry);
    for (const entry of this.pending) flush(entry);
    this.pending = [];
    this.current = null;
    if (failed) this.fail();
    if (proc && proc.exitCode === null) {
      try { proc.kill(); } catch { /* already gone */ }
    }
  }
}

const controlClient = new TmuxControlClient();

function transportMode() {
  const mode = cfg().get('transport') || 'auto';
  return ['auto', 'control', 'pipe', 'poll'].includes(mode) ? mode : 'auto';
}

// Run tmux with an argv array (no shell -> no quoting/injection issues).
// Resolves { ok, out } where ok=false means tmux exited non-zero (e.g. no session).
// Commands safe to re-run if the control client died with them in flight (the
// command may or may not have executed). Input commands (send-keys,
// paste-buffer) are deliberately absent: replaying them could double-type.
const TRANSPORT_RETRY_SAFE = new Set([
  'capture-pane', 'display-message', 'has-session', 'show-option',
  'set-option', 'set-window-option', 'resize-window', 'refresh-client', 'list-sessions',
]);

function tmux(args, timeoutMs) {
  if (['auto', 'control'].includes(transportMode())
    && TmuxControlClient.controlSafe(args) && controlClient.ensure()) {
    // A control-client death (watchdog kill, tmux exit) fails the command at
    // the transport layer, not in tmux; retry idempotent commands once over
    // execFile so a wedged client never masquerades as "no session".
    // Input commands (send-keys, set-buffer, paste-buffer) are deliberately
    // NOT retried: a command that died in flight may or may not have executed,
    // and replaying it would double-type into the agent's prompt. Callers
    // receive transportFailed/timedOut and preserve the text instead.
    return controlClient.exec(args, timeoutMs).then((result) => (
      result.transportFailed && TRANSPORT_RETRY_SAFE.has(args[0]) ? tmuxExecFile(args, timeoutMs) : result
    ));
  }
  return tmuxExecFile(args, timeoutMs);
}

// Input takes a dedicated execFile instead of queuing behind heavy captures on
// the shared control-mode FIFO: with several windows capturing against one
// tmux server, head-of-line stalls make keystrokes time out and read as "not
// delivered". One fork per input burst is negligible next to that.
function tmuxInput(args) {
  if (transportMode() === 'control') return tmux(args);
  return tmuxExecFile(args, tmuxInputTimeoutMs);
}

// Event-tap fallback when control-mode subscriptions are unavailable:
// `pipe-pane -O` tees the active pane's output into a FIFO the extension holds
// open, so any byte means "output happened" and the poll loop can idle slowly
// while repaints stay instant. Only panes we marked ourselves are (re)claimed.
class PipeTap {
  constructor() {
    this.agent = null;
    this.session = null;
    this.fifoPath = null;
    this.fd = null;
    this.stream = null;
    this.onEvent = null;
    this._debounce = null;
    this._failedAt = 0;
  }

  live() { return !!this.stream; }

  async arm(agent, sessionName) {
    if (this.agent === agent && this.session === sessionName && this.stream) return true;
    if (Date.now() - this._failedAt < 30000) return false;
    await this.disarm();
    const fifo = path.join(privateRuntimeDir(), `tmux-agents-${process.pid}-${agent}-${crypto.randomBytes(4).toString('hex')}.fifo`);
    const abort = () => {
      this._failedAt = Date.now();
      try { fs.unlinkSync(fifo); } catch { /* not created */ }
      return false;
    };
    try { fs.unlinkSync(fifo); } catch { /* not there */ }
    const made = await runFile('mkfifo', ['-m', '600', fifo]);
    if (!made.ok) return abort();
    // Respect a user's own pipe-pane: only (re)claim panes we marked ourselves.
    const piped = await tmux(['display-message', '-p', '-t', tmuxPaneTarget(sessionName), '#{pane_pipe}\t#{@tmux_agents_pipe}']);
    if (!piped.ok) return abort();
    const [pipeFlag, ours] = piped.out.trim().split('\t');
    if (pipeFlag === '1' && ours !== '1') return abort();
    try {
      this.fd = fs.openSync(fifo, 'r+'); // r+ so open never blocks waiting for a writer
    } catch {
      return abort();
    }
    const armed = await tmux(['pipe-pane', '-O', '-t', tmuxPaneTarget(sessionName), `cat > ${shellQuote(fifo)}`]);
    if (!armed.ok) {
      try { fs.closeSync(this.fd); } catch { /* already closed */ }
      this.fd = null;
      return abort();
    }
    tmux(['set-option', '-p', '-t', tmuxPaneTarget(sessionName), '@tmux_agents_pipe', '1']);
    this.agent = agent;
    this.session = sessionName;
    this.fifoPath = fifo;
    this.stream = fs.createReadStream(null, { fd: this.fd, autoClose: false });
    this.stream.on('data', () => {
      if (this._debounce) return;
      this._debounce = setTimeout(() => {
        this._debounce = null;
        if (this.onEvent && this.agent) this.onEvent(this.agent);
      }, 16);
    });
    this.stream.on('error', () => { this.disarm(); });
    return true;
  }

  async disarm() {
    const session = this.session;
    const fifo = this.fifoPath;
    const fd = this.fd;
    const stream = this.stream;
    this.agent = null;
    this.session = null;
    this.fifoPath = null;
    this.fd = null;
    this.stream = null;
    if (this._debounce) { clearTimeout(this._debounce); this._debounce = null; }
    if (stream) { try { stream.destroy(); } catch { /* already gone */ } }
    if (fd != null) { try { fs.closeSync(fd); } catch { /* already closed */ } }
    if (session) {
      await tmux(['pipe-pane', '-t', tmuxPaneTarget(session)]); // no command = off
      tmux(['set-option', '-p', '-t', tmuxPaneTarget(session), '@tmux_agents_pipe', '0']);
    }
    if (fifo) { try { fs.unlinkSync(fifo); } catch { /* already gone */ } }
  }
}

module.exports = {
  TMUX_PROBE_TIMEOUT_MS, TMUX_CAPTURE_TIMEOUT_MS, setTmuxTimeouts, TmuxControlClient, controlClient,
  transportMode, tmux, tmuxInput, PipeTap,
};
