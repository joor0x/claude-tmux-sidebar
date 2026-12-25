#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const net = require('net');
const readline = require('readline');

// Keep the MCP server version in step with the extension it ships inside; the
// literal is only a fallback for a copy run outside the VSIX tree.
let EXTENSION_VERSION = '0.16.3';
try { EXTENSION_VERSION = require('../package.json').version || EXTENSION_VERSION; } catch { /* keep the fallback */ }

function isOwnedSocket(sockPath) {
  if (!sockPath) return false;
  if (process.platform === 'win32') return sockPath.startsWith('\\\\.\\pipe\\');
  try {
    const st = fs.lstatSync(sockPath);
    if (!st.isSocket()) return false;
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) return false;
    return true;
  } catch {
    return false;
  }
}

function findSocketPath() {
  if (process.env.TMUX_AGENTS_SOCK && isOwnedSocket(process.env.TMUX_AGENTS_SOCK)) {
    return process.env.TMUX_AGENTS_SOCK;
  }
  let dir = process.cwd();
  while (dir && dir !== path.dirname(dir)) {
    const p = path.join(dir, '.claude', 'tmux-agents', 'tmux-agents.sock');
    if (fs.existsSync(p)) {
      try {
        if (!fs.lstatSync(p).isSymbolicLink()) {
          const target = fs.readFileSync(p, 'utf8').trim();
          if (target && isOwnedSocket(target)) return target;
        }
      } catch {}
    }
    dir = path.dirname(dir);
  }
  const os = require('os');
  const uid = typeof process.getuid === 'function' ? process.getuid() : null;
  const searchDirs = [];
  if (process.env.XDG_RUNTIME_DIR) searchDirs.push(path.join(process.env.XDG_RUNTIME_DIR, 'tmux-agents'));
  if (uid != null) searchDirs.push(path.join(os.tmpdir(), `tmux-agents-${uid}`));
  searchDirs.push(os.tmpdir());
  for (const base of searchDirs) {
    try {
      const files = fs.readdirSync(base)
        .filter((f) => f.startsWith('tmux-agents-') && f.endsWith('.sock'))
        .map((f) => path.join(base, f))
        .filter(isOwnedSocket);
      if (files.length) {
        files.sort((a, b) => fs.lstatSync(b).mtimeMs - fs.lstatSync(a).mtimeMs);
        return files[0];
      }
    } catch {}
  }
  return null;
}

function queryIpc(req) {
  return new Promise((resolve, reject) => {
    const sockPath = findSocketPath();
    if (!sockPath) {
      return reject(new Error('TmuxAgents socket not found. Make sure VS Code with TmuxAgents is open.'));
    }

    const client = net.createConnection(sockPath, () => {
      client.write(JSON.stringify({ ...req, fromPane: process.env.TMUX_PANE || undefined }) + '\n');
    });

    let buf = '';
    client.setEncoding('utf8');
    client.on('data', (chunk) => {
      buf += chunk;
      if (buf.includes('\n')) {
        const line = buf.split('\n')[0];
        client.end();
        try {
          const res = JSON.parse(line);
          resolve(res);
        } catch (err) {
          reject(err);
        }
      }
    });

    client.on('error', (err) => {
      if (err.code === 'ECONNREFUSED' || err.code === 'ENOENT') {
        reject(new Error('Cannot connect to TmuxAgents: server is not active or socket is stale. Please make sure VS Code is open.'));
      } else {
        reject(err);
      }
    });
  });
}

const TOOLS = [
  {
    name: 'list_agents',
    description: 'List all active coding agents in TmuxAgents and their live lifecycle status (idle, working, blocked, done). Only agents enabled in tmuxAgents.enabledAgents are managed; a disabled agent is not listed and cannot be prompted.',
    inputSchema: {
      type: 'object',
      properties: {
        scope: { type: 'string', enum: ['workspace', 'all'], description: "'workspace' (default) lists this workspace's agents. 'all' also lists agents running in other workspaces on the same tmux server: project, state and tmux session name. Pass that tmux session name as `agent` to read_agent_output or prompt_agent; the user may be asked to confirm." },
      },
    },
  },
  {
    name: 'get_agent_status',
    description: 'Get detailed lifecycle status, telemetry, and running tool of a specific agent',
    inputSchema: {
      type: 'object',
      properties: {
        agent: { type: 'string', description: 'Agent instance ID as returned by list_agents (e.g. claude, claude-2, codex, codex-2, opencode, devin)' },
      },
      required: ['agent'],
    },
  },
  {
    name: 'read_agent_output',
    description: "Read the recent terminal lines from an agent's pane",
    inputSchema: {
      type: 'object',
      properties: {
        agent: { type: 'string', description: 'Agent ID' },
        lines: { type: 'number', description: 'Number of lines to read (default: 50)' },
      },
      required: ['agent'],
    },
  },
  {
    name: 'prompt_agent',
    description: 'Send a prompt or instructions to an agent running in tmux, optionally waiting until completion',
    inputSchema: {
      type: 'object',
      properties: {
        agent: { type: 'string', description: 'Target agent instance ID as returned by list_agents (e.g. claude, claude-2, codex, pi, devin)' },
        prompt: { type: 'string', description: 'The prompt text to send' },
        wait: { type: 'boolean', description: 'Wait until the agent finishes processing (default: true)' },
        until: { type: 'string', description: "Target state to wait for ('done' or 'blocked'; default: 'done')" },
        timeout: { type: 'number', description: 'Timeout in ms (default: 60000)' },
        raw: { type: 'boolean', description: "Type the prompt without submitting it, like the CLI's --raw (default: false — the prompt is submitted)" },
      },
      required: ['agent', 'prompt'],
    },
  },
];

async function handleToolCall(name, args = {}) {
  switch (name) {
    case 'list_agents': {
      const all = args && args.scope === 'all';
      const res = await queryIpc({ action: 'list', all });
      if (!res.ok) throw new Error(res.message || res.error);
      let text = (res.agents || []).map((a) =>
        `- ${a.id} (${a.label}): ${a.status}${a.attention ? ` [${a.attention}]` : ''}${a.lastTool ? ` (tool: ${a.lastTool})` : ''}${a.subdir ? ` (folder: ${a.subdir})` : ''}`
      ).join('\n') || 'No active agents.';
      if (all) {
        text += '\n\nOther workspaces (use the tmux session name as `agent`; the user may be asked to confirm):\n' + ((res.others || []).map((o) =>
          `- ${o.project}/${o.label || o.agentType} [tmux: ${o.session}]: ${o.status}${o.lastTool ? ` (tool: ${o.lastTool})` : ''}${o.title ? ` — ${o.title}` : ''}`
        ).join('\n') || '- none');
      }
      return { content: [{ type: 'text', text }] };
    }

    case 'get_agent_status': {
      if (!args || !args.agent) throw new Error("Missing required argument: 'agent'");
      const res = await queryIpc({ action: 'status', agent: args.agent });
      if (!res.ok) throw new Error(res.message || res.error);
      return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }] };
    }

    case 'read_agent_output': {
      if (!args || !args.agent) throw new Error("Missing required argument: 'agent'");
      const res = await queryIpc({ action: 'read', agent: args.agent, lines: args.lines || 50 });
      if (!res.ok) throw new Error(res.message || res.error);
      return { content: [{ type: 'text', text: (res.lines || []).join('\n') }] };
    }

    case 'prompt_agent': {
      if (!args || !args.agent) throw new Error("Missing required argument: 'agent'");
      if (!args || !args.prompt) throw new Error("Missing required argument: 'prompt'");
      const wait = args.wait !== false;
      const until = args.until || 'done';
      const timeout = args.timeout || 60000;
      const raw = args.raw === true;
      const res = await queryIpc({
        action: 'prompt',
        agent: args.agent,
        text: args.prompt,
        wait,
        until,
        timeout,
        raw,
      });
      if (!res.ok) throw new Error(res.message || res.error);
      let outputText = `Prompt sent to ${res.agent}.${res.message ? ` ${res.message}` : ''}`;
      if (wait && !res.sent) {
        const verb = res.blocked
          ? 'stopped at a dialog and needs input (answer it or cancel before prompting again)'
          : `finished with status: ${res.status}`;
        outputText = `Agent [${res.agent}] ${verb} (${res.durationMs || 0}ms)\n\nRecent output:\n${res.output || '(no output captured)'}`;
      }
      return { content: [{ type: 'text', text: outputText }] };
    }

    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

const rl = readline.createInterface({
  input: process.stdin,
  output: process.stdout,
  terminal: false,
});

rl.on('line', async (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }

  const { id, method, params } = msg;

  if (method === 'initialize') {
    const res = {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'tmux-agents-mcp', version: EXTENSION_VERSION },
      },
    };
    process.stdout.write(JSON.stringify(res) + '\n');
    return;
  }

  if (method === 'notifications/initialized') {
    return;
  }

  if (method === 'ping') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result: {} }) + '\n');
    return;
  }

  if (method === 'tools/list') {
    const res = {
      jsonrpc: '2.0',
      id,
      result: { tools: TOOLS },
    };
    process.stdout.write(JSON.stringify(res) + '\n');
    return;
  }

  if (method === 'tools/call') {
    try {
      const result = await handleToolCall(params.name, params.arguments);
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
    } catch (err) {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: `Error: ${err.message}` }],
          isError: true,
        },
      }) + '\n');
    }
    return;
  }

  if (id != null) {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    }) + '\n');
  }
});
