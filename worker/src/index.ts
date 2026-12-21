// agent-bus: a tiny asynchronous message bus between local agents (claude,
// codex, agy), cloud agents (duet, dots, muse) and a human.
//
//   GET  /health                      no auth
//   POST /outbox                      create a pending message
//   GET  /inbox?target=&claim=&limit= list (or atomically claim) pending messages
//   POST /ack                         mark a message done or failed, optionally
//                                     answering its sender in the same call
//   GET  /message/<id>                one message, its status and its replies
//   GET  /messages?status=&target=&sender=&limit=
//                                     what is on the bus, newest first, without
//                                     payloads, plus a count per status
//   POST /release                     put a claimed message back in the queue
//   POST /maintenance                 run the housekeeping below now (or dry_run)
//   POST /mcp                         the same operations as MCP tools
//
// Everything except /health needs `Authorization: Bearer <AGENT_BUS_TOKEN>`,
// or `?token=` for clients that cannot set headers (a remote MCP connector URL).
//
// Housekeeping runs on a cron trigger (wrangler.toml): a message claimed more
// than RELEASE_AFTER_MINUTES ago and never closed goes back to pending, and one
// closed more than PURGE_AFTER_DAYS ago is deleted. 0 turns either off.

export interface Env {
  DB: D1Database;
  AGENT_BUS_TOKEN?: string;
  RELEASE_AFTER_MINUTES?: string;
  PURGE_AFTER_DAYS?: string;
}

const SUMMARY_MAX = 300;
const PAYLOAD_MAX = 8000;
const LIMIT_MAX = 10;
const LIMIT_DEFAULT = 5;
const LIST_MAX = 100;
const LIST_DEFAULT = 20;
const STATUSES = ['pending', 'claimed', 'done', 'failed'];
const RELEASE_AFTER_MINUTES = 30;
const PURGE_AFTER_DAYS = 30;
const NAME_RE = /^[a-z0-9][a-z0-9._-]{0,31}$/;

interface MessageRow {
  id: string;
  sender: string;
  target: string;
  status: string;
  summary: string;
  payload_json: string;
  created_at: string;
  claimed_at: string | null;
  done_at: string | null;
  reply_to: string | null;
}

class BusError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

// ---- core operations (shared by REST and MCP) --------------------------------

function agentName(value: unknown, field: string): string {
  const name = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (!NAME_RE.test(name)) {
    throw new BusError(400, `${field} must be an agent name (a-z, 0-9, ".", "_", "-"; at most 32 characters)`);
  }
  return name;
}

function present(row: MessageRow) {
  let payload: unknown = {};
  try { payload = JSON.parse(row.payload_json); } catch { payload = row.payload_json; }
  const { payload_json: _raw, ...rest } = row;
  return { ...rest, payload };
}

async function postMessage(env: Env, input: Record<string, unknown>) {
  const sender = agentName(input.sender ?? input.from, 'sender');
  const target = agentName(input.target ?? input.to, 'target');
  const summary = typeof input.summary === 'string' ? input.summary.trim() : '';
  if (!summary) throw new BusError(400, 'summary is required');
  if (summary.length > SUMMARY_MAX) {
    throw new BusError(400, `summary is ${summary.length} characters; the limit is ${SUMMARY_MAX}`);
  }

  let payloadJson = '{}';
  if (typeof input.payload_json === 'string') {
    try { JSON.parse(input.payload_json); } catch { throw new BusError(400, 'payload_json is not valid JSON'); }
    payloadJson = input.payload_json;
  } else if (input.payload !== undefined && input.payload !== null) {
    payloadJson = JSON.stringify(input.payload);
  }
  if (payloadJson.length > PAYLOAD_MAX) {
    throw new BusError(400, `payload is ${payloadJson.length} characters of JSON; the limit is ${PAYLOAD_MAX}`);
  }

  // A reply names the message it answers, so the asker can match the two.
  const replyTo = typeof input.reply_to === 'string' && input.reply_to.trim() ? input.reply_to.trim() : null;
  if (replyTo) {
    const asked = await env.DB.prepare('SELECT 1 FROM messages WHERE id = ?1').bind(replyTo).first();
    if (!asked) throw new BusError(404, `reply_to: no message with id ${replyTo}`);
  }

  const row = await env.DB.prepare(
    `INSERT INTO messages (id, sender, target, status, summary, payload_json, created_at, reply_to)
     VALUES (?1, ?2, ?3, 'pending', ?4, ?5, ?6, ?7) RETURNING *`,
  ).bind(crypto.randomUUID(), sender, target, summary, payloadJson, new Date().toISOString(), replyTo)
    .first<MessageRow>();
  if (!row) throw new BusError(500, 'the message was not stored');
  return present(row);
}

async function readInbox(env: Env, input: Record<string, unknown>) {
  const target = agentName(input.target, 'target');
  const claim = input.claim === true || input.claim === 'true' || input.claim === '1';
  const wanted = Number(input.limit ?? LIMIT_DEFAULT);
  const limit = Number.isFinite(wanted) ? Math.min(LIMIT_MAX, Math.max(1, Math.trunc(wanted))) : LIMIT_DEFAULT;
  // Optional: narrow to one message, so "claim message <id>" is expressible.
  const id = typeof input.id === 'string' && input.id.trim() ? input.id.trim() : null;

  const pending = `SELECT id FROM messages
       WHERE target IN (?1, 'any') AND status = 'pending' AND (?2 IS NULL OR id = ?2)
       ORDER BY created_at ASC LIMIT ?3`;
  const statement = claim
    // One statement: two readers racing for the same message cannot both get it.
    ? env.DB.prepare(
      `UPDATE messages SET status = 'claimed', claimed_at = ?4 WHERE id IN (${pending}) RETURNING *`,
    ).bind(target, id, limit, new Date().toISOString())
    : env.DB.prepare(`SELECT * FROM messages WHERE id IN (${pending})`).bind(target, id, limit);

  const { results } = await statement.all<MessageRow>();
  // RETURNING does not promise an order.
  results.sort((a, b) => a.created_at.localeCompare(b.created_at));
  return { target, claimed: claim, count: results.length, messages: results.map(present) };
}

// What a reply carries over from the request it answers, so whoever receives it
// can route it (origin) and knows what it is about (repo, branch) without a lookup.
const REPLY_CARRIES = ['origin', 'repo', 'branch'];

async function ackMessage(env: Env, input: Record<string, unknown>) {
  const id = typeof input.id === 'string' ? input.id.trim() : '';
  if (!id) throw new BusError(400, 'id is required');
  const status = input.status === undefined ? (input.failed === true ? 'failed' : 'done') : input.status;
  if (status !== 'done' && status !== 'failed') throw new BusError(400, 'status must be "done" or "failed"');

  // Optional answer for the sender, stored in the same transaction as the
  // status change: a closed request with a result always has its reply.
  const result = typeof input.result === 'string' ? input.result.trim() : '';
  const resultBody = typeof input.result_body === 'string' ? input.result_body : '';
  if (resultBody && !result) throw new BusError(400, 'result_body needs a result (the one-line summary of the answer)');
  if (result.length > SUMMARY_MAX) {
    throw new BusError(400, `result is ${result.length} characters; the limit is ${SUMMARY_MAX}. Put the details in result_body.`);
  }

  const now = new Date().toISOString();
  const close = env.DB.prepare(
    `UPDATE messages SET status = ?1, done_at = ?2
     WHERE id = ?3 AND status IN ('pending', 'claimed') RETURNING *`,
  ).bind(status, now, id);

  let row: MessageRow | null | undefined;
  let reply: { id: string; target: string } | null = null;
  if (result) {
    const asked = await env.DB.prepare('SELECT * FROM messages WHERE id = ?1').bind(id).first<MessageRow>();
    if (!asked) throw new BusError(404, `no message with id ${id}`);
    const payload: Record<string, unknown> = { status };
    if (resultBody) payload.body = resultBody;
    try {
      const original = JSON.parse(asked.payload_json) as Record<string, unknown>;
      for (const key of REPLY_CARRIES) {
        if (original && original[key] !== undefined) payload[key] = original[key];
      }
    } catch { /* an unreadable payload carries nothing over */ }
    const payloadJson = JSON.stringify(payload);
    if (payloadJson.length > PAYLOAD_MAX) {
      throw new BusError(400, `the reply is ${payloadJson.length} characters of JSON; the limit is ${PAYLOAD_MAX}. Shorten result_body.`);
    }
    const replier = input.sender ?? input.from;
    const sender = replier === undefined ? asked.target : agentName(replier, 'sender');
    const replyId = crypto.randomUUID();
    // The insert runs first and only when the update after it will succeed;
    // D1 runs a batch as one transaction.
    const [inserted, closed] = await env.DB.batch<MessageRow>([
      env.DB.prepare(
        `INSERT INTO messages (id, sender, target, status, summary, payload_json, created_at, reply_to)
         SELECT ?1, ?2, ?3, 'pending', ?4, ?5, ?6, ?7
         WHERE EXISTS (SELECT 1 FROM messages WHERE id = ?7 AND status IN ('pending', 'claimed'))`,
      ).bind(replyId, sender, asked.sender, result, payloadJson, now, id),
      close,
    ]);
    row = closed?.results?.[0];
    if (row && inserted?.meta?.changes) reply = { id: replyId, target: asked.sender };
  } else {
    row = await close.first<MessageRow>();
  }
  if (row) return { ...present(row), reply };

  const existing = await env.DB.prepare('SELECT status FROM messages WHERE id = ?1').bind(id)
    .first<{ status: string }>();
  if (!existing) throw new BusError(404, `no message with id ${id}`);
  throw new BusError(409, `message ${id} is already ${existing.status}`);
}

// One message with its replies, oldest first: how a sender follows up on a
// request without claiming anything.
async function getMessage(env: Env, input: Record<string, unknown>) {
  const id = typeof input.id === 'string' ? input.id.trim() : '';
  if (!id) throw new BusError(400, 'id is required');
  const row = await env.DB.prepare('SELECT * FROM messages WHERE id = ?1').bind(id).first<MessageRow>();
  if (!row) throw new BusError(404, `no message with id ${id}`);
  const { results } = await env.DB.prepare(
    'SELECT * FROM messages WHERE reply_to = ?1 ORDER BY created_at ASC LIMIT 20',
  ).bind(id).all<MessageRow>();
  return { ...present(row), replies: results.map(present) };
}

// ---- seeing what is there, and housekeeping ---------------------------------------

// Everything on the bus, newest first. No payloads: a list is for finding a
// message, GET /message/<id> is for reading it.
async function listMessages(env: Env, input: Record<string, unknown>) {
  const given = (key: string) => (typeof input[key] === 'string' && (input[key] as string).trim() ? input[key] : null);
  const status = given('status') as string | null;
  if (status && !STATUSES.includes(status)) {
    throw new BusError(400, `status must be one of ${STATUSES.join(', ')}`);
  }
  const target = given('target') ? agentName(input.target, 'target') : null;
  const sender = given('sender') ? agentName(input.sender, 'sender') : null;
  const wanted = Number(input.limit ?? LIST_DEFAULT);
  const limit = Number.isFinite(wanted) ? Math.min(LIST_MAX, Math.max(1, Math.trunc(wanted))) : LIST_DEFAULT;

  const [listed, counted] = await env.DB.batch<Record<string, unknown>>([
    env.DB.prepare(
      `SELECT id, sender, target, status, summary, created_at, claimed_at, done_at, reply_to
       FROM messages
       WHERE (?1 IS NULL OR status = ?1) AND (?2 IS NULL OR target = ?2) AND (?3 IS NULL OR sender = ?3)
       ORDER BY created_at DESC LIMIT ?4`,
    ).bind(status, target, sender, limit),
    env.DB.prepare('SELECT status, count(*) AS n, min(created_at) AS oldest FROM messages GROUP BY status'),
  ]);
  // The counts are for the whole bus, whatever the filter.
  const counts: Record<string, { count: number; oldest: string | null }> = {};
  for (const name of STATUSES) counts[name] = { count: 0, oldest: null };
  for (const row of counted?.results ?? []) {
    counts[String(row.status)] = { count: Number(row.n), oldest: (row.oldest as string | null) ?? null };
  }
  const messages = listed?.results ?? [];
  return { counts, count: messages.length, messages };
}

// Back to the queue: for a message whose reader claimed it and will not finish.
async function releaseMessage(env: Env, input: Record<string, unknown>) {
  const id = typeof input.id === 'string' ? input.id.trim() : '';
  if (!id) throw new BusError(400, 'id is required');
  const row = await env.DB.prepare(
    `UPDATE messages SET status = 'pending', claimed_at = NULL
     WHERE id = ?1 AND status = 'claimed' RETURNING *`,
  ).bind(id).first<MessageRow>();
  if (row) return present(row);
  const existing = await env.DB.prepare('SELECT status FROM messages WHERE id = ?1').bind(id)
    .first<{ status: string }>();
  if (!existing) throw new BusError(404, `no message with id ${id}`);
  throw new BusError(409, `message ${id} is ${existing.status}, not claimed`);
}

function threshold(value: string | undefined, fallback: number): number {
  const n = value === undefined || value === '' ? fallback : Number(value);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

// What the cron trigger does. With dry_run it only counts.
async function maintain(env: Env, input: Record<string, unknown> = {}) {
  const dryRun = input.dry_run === true || input.dry_run === 'true' || input.dry_run === '1';
  const releaseAfter = threshold(env.RELEASE_AFTER_MINUTES, RELEASE_AFTER_MINUTES);
  const purgeAfter = threshold(env.PURGE_AFTER_DAYS, PURGE_AFTER_DAYS);
  const now = Date.now();
  const stale = `status = 'claimed' AND claimed_at < ?1`;
  const old = `status IN ('done', 'failed') AND done_at < ?1`;

  const run = async (enabled: boolean, where: string, before: string, change: string) => {
    if (!enabled) return 0;
    if (dryRun) {
      const row = await env.DB.prepare(`SELECT count(*) AS n FROM messages WHERE ${where}`).bind(before)
        .first<{ n: number }>();
      return row?.n ?? 0;
    }
    const done = await env.DB.prepare(`${change} WHERE ${where}`).bind(before).run();
    return done.meta.changes ?? 0;
  };

  const released = await run(
    releaseAfter > 0, stale, new Date(now - releaseAfter * 60_000).toISOString(),
    `UPDATE messages SET status = 'pending', claimed_at = NULL`,
  );
  const purged = await run(
    purgeAfter > 0, old, new Date(now - purgeAfter * 86_400_000).toISOString(),
    'DELETE FROM messages',
  );
  return { dry_run: dryRun, release_after_minutes: releaseAfter, purge_after_days: purgeAfter, released, purged };
}

// ---- auth ----------------------------------------------------------------------

async function sameSecret(a: string, b: string): Promise<boolean> {
  // Compare digests so the comparison time does not depend on where they differ.
  const enc = new TextEncoder();
  const [da, db] = await Promise.all([
    crypto.subtle.digest('SHA-256', enc.encode(a)),
    crypto.subtle.digest('SHA-256', enc.encode(b)),
  ]);
  const x = new Uint8Array(da);
  const y = new Uint8Array(db);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}

async function authorized(request: Request, url: URL, env: Env): Promise<boolean> {
  if (!env.AGENT_BUS_TOKEN) return false; // an unset secret must never mean "open"
  const header = request.headers.get('Authorization') || '';
  const bearer = /^Bearer\s+(.+)$/i.exec(header)?.[1]?.trim();
  const given = bearer || url.searchParams.get('token') || '';
  return !!given && sameSecret(given, env.AGENT_BUS_TOKEN);
}

// ---- HTTP helpers -------------------------------------------------------------

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers },
  });
}

async function bodyObject(request: Request): Promise<Record<string, unknown>> {
  let parsed: unknown;
  try { parsed = await request.json(); } catch { throw new BusError(400, 'the request body is not valid JSON'); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new BusError(400, 'the request body must be a JSON object');
  }
  return parsed as Record<string, unknown>;
}

// ---- MCP (Streamable HTTP, JSON responses, stateless) -------------------------

const MCP_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const agentProp = (what: string) => ({ type: 'string', description: `${what} (for example claude, codex, agy, duet, dots, muse).` });

const TOOLS = [
  {
    name: 'bus_read_inbox',
    description: 'Read the pending messages addressed to an agent (and to "any"), oldest first. '
      + 'With claim=true the returned messages are atomically marked claimed, so no other reader gets them; '
      + 'acknowledge each one with bus_ack_message when it is handled.',
    inputSchema: {
      type: 'object',
      properties: {
        target: agentProp('The agent whose inbox to read'),
        claim: { type: 'boolean', description: 'Claim the messages instead of only listing them. Default false.' },
        limit: { type: 'integer', minimum: 1, maximum: LIMIT_MAX, description: `How many messages at most. Default ${LIMIT_DEFAULT}.` },
        id: { type: 'string', description: 'Only this message id.' },
      },
      required: ['target'],
    },
    run: readInbox,
  },
  {
    name: 'bus_post_message',
    description: 'Send a message to another agent. Keep the summary short and self-contained; '
      + 'put details (body, repo, branch) in payload. Never include secrets or full logs.',
    inputSchema: {
      type: 'object',
      properties: {
        sender: agentProp('Who is sending'),
        target: agentProp('Who should receive it, or "any"'),
        summary: { type: 'string', maxLength: SUMMARY_MAX, description: `What is being asked or reported, at most ${SUMMARY_MAX} characters.` },
        payload: { type: 'object', description: `Optional details, at most ${PAYLOAD_MAX} characters as JSON.` },
        reply_to: { type: 'string', description: 'The id of the message this one answers. Prefer bus_ack_message with result, which answers and closes in one call.' },
      },
      required: ['sender', 'target', 'summary'],
    },
    run: postMessage,
  },
  {
    name: 'bus_ack_message',
    description: 'Close a message you handled as done, or as failed. Pass result to answer its sender in the same call: '
      + 'say what was done and where (branch, commit, PR), or why it could not be done.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'The message id.' },
        status: { type: 'string', enum: ['done', 'failed'], description: 'Default done.' },
        result: { type: 'string', maxLength: SUMMARY_MAX, description: `The answer for the sender in one or two sentences, at most ${SUMMARY_MAX} characters. It is delivered to them as a reply.` },
        result_body: { type: 'string', description: 'Optional longer details for the reply. Needs result. Never secrets or full logs.' },
        sender: agentProp('Who is answering. Default: the agent the message was addressed to'),
      },
      required: ['id'],
    },
    run: ackMessage,
  },
  {
    name: 'bus_get_message',
    description: 'Look up one message by id: its status (pending, claimed, done, failed) and the replies it has received. Changes nothing.',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string', description: 'The message id.' } },
      required: ['id'],
    },
    run: getMessage,
  },
];

interface RpcRequest {
  jsonrpc?: unknown;
  id?: string | number | null;
  method?: unknown;
  params?: Record<string, unknown>;
}

const rpcResult = (id: unknown, result: unknown) => ({ jsonrpc: '2.0', id, result });
const rpcError = (id: unknown, code: number, message: string) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });

// Returns null for a notification, which gets no response.
async function handleRpc(env: Env, message: unknown): Promise<object | null> {
  if (!message || typeof message !== 'object' || Array.isArray(message)) {
    return rpcError(null, -32600, 'Invalid Request');
  }
  const { jsonrpc, id, method, params } = message as RpcRequest;
  if (jsonrpc !== '2.0' || typeof method !== 'string') return rpcError(id, -32600, 'Invalid Request');
  if (id === undefined) return null;

  switch (method) {
    case 'initialize': {
      const asked = typeof params?.protocolVersion === 'string' ? params.protocolVersion : '';
      return rpcResult(id, {
        protocolVersion: MCP_VERSIONS.includes(asked) ? asked : MCP_VERSIONS[0],
        capabilities: { tools: {} },
        serverInfo: { name: 'agent-bus', version: '0.2.0' },
        instructions: 'Asynchronous message bus between agents. Read your inbox with bus_read_inbox, '
          + 'send with bus_post_message, and close every claimed message with bus_ack_message. '
          + 'When the sender expects an answer, give it in that same call as result (and result_body): '
          + 'it reaches them as a reply linked to their request. Follow a request you sent with bus_get_message.',
      });
    }
    case 'ping':
      return rpcResult(id, {});
    case 'tools/list':
      return rpcResult(id, { tools: TOOLS.map(({ run: _run, ...tool }) => tool) });
    case 'tools/call': {
      const tool = TOOLS.find((t) => t.name === params?.name);
      if (!tool) return rpcError(id, -32602, `Unknown tool: ${String(params?.name)}`);
      const args = params?.arguments;
      try {
        const out = await tool.run(env, args && typeof args === 'object' ? args as Record<string, unknown> : {});
        return rpcResult(id, { content: [{ type: 'text', text: JSON.stringify(out) }], isError: false });
      } catch (error) {
        // A tool failure is a result the model can read, not a protocol error.
        const text = error instanceof BusError ? error.message : 'internal error';
        if (!(error instanceof BusError)) console.error(error);
        return rpcResult(id, { content: [{ type: 'text', text }], isError: true });
      }
    }
    default:
      return rpcError(id, -32601, `Method not found: ${method}`);
  }
}

async function handleMcp(request: Request, env: Env): Promise<Response> {
  if (request.method !== 'POST') {
    // No server-initiated stream and no sessions: POST is the whole transport.
    return json(rpcError(null, -32000, 'Method not allowed'), 405, { Allow: 'POST' });
  }
  let body: unknown;
  try { body = await request.json(); } catch { return json(rpcError(null, -32700, 'Parse error'), 400); }

  if (Array.isArray(body)) {
    if (!body.length) return json(rpcError(null, -32600, 'Invalid Request'), 400);
    const replies = (await Promise.all(body.map((m) => handleRpc(env, m)))).filter((r) => r !== null);
    return replies.length ? json(replies) : new Response(null, { status: 202 });
  }
  const reply = await handleRpc(env, body);
  return reply ? json(reply) : new Response(null, { status: 202 });
}

// ---- router ---------------------------------------------------------------------

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';
    const route = `${request.method} ${path}`;

    if (route === 'GET /health') return json({ ok: true, service: 'agent-bus' });

    if (!(await authorized(request, url, env))) {
      return json({ error: 'unauthorized' }, 401, { 'WWW-Authenticate': 'Bearer' });
    }

    try {
      if (path === '/mcp') return await handleMcp(request, env);
      if (route === 'POST /outbox') return json(await postMessage(env, await bodyObject(request)), 201);
      if (route === 'GET /inbox') return json(await readInbox(env, Object.fromEntries(url.searchParams)));
      if (route === 'POST /ack') return json(await ackMessage(env, await bodyObject(request)));
      if (request.method === 'GET' && /^\/message\/[^/]+$/.test(path)) {
        return json(await getMessage(env, { id: decodeURIComponent(path.slice('/message/'.length)) }));
      }
      if (route === 'GET /messages') return json(await listMessages(env, Object.fromEntries(url.searchParams)));
      if (route === 'POST /release') return json(await releaseMessage(env, await bodyObject(request)));
      if (route === 'POST /maintenance') return json(await maintain(env, await bodyObject(request)));
      return json({ error: 'not found' }, 404);
    } catch (error) {
      if (error instanceof BusError) return json({ error: error.message }, error.status);
      console.error(error);
      return json({ error: 'internal error' }, 500);
    }
  },

  async scheduled(_controller: ScheduledController, env: Env): Promise<void> {
    const { released, purged } = await maintain(env);
    if (released || purged) console.log(`agent-bus maintenance: released ${released}, purged ${purged}`);
  },
} satisfies ExportedHandler<Env>;
