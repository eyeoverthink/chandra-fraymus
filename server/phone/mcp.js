// Phone MCP handler: the whole surface a phone token reaches. Exactly five tools, hard-coded here and never read from
// server/mcp/server.js, so nothing added to the main /mcp server ever becomes reachable from a phone.
// The phone listener (bridge) reads the body and calls handler(req, res, body) with body already JSON-parsed.
import { db } from '../db.js';
import { verifyPhoneToken } from '../mcp/auth.js';
import { savePhoneItem, listPhoneSaves } from './inbox.js';

const PROTOCOL_VERSION = '2025-03-26';
const ASK_WAIT_MS = 60_000;
const POLL_MS = 500;
// 'cancelled' and 'timeout' are terminal in the runtime too (runtime.js TERMINAL); 'unknown' means the run row is gone
const TERMINAL = new Set(['done', 'incomplete', 'error', 'awaiting_approval', 'cancelled', 'timeout', 'unknown']);

const str = (description, extra = {}) => ({ type: 'string', description, ...extra });

const TOOLS = [
  {
    name: 'phone.save',
    description: 'Save a link, note or file from the phone into Chandra\'s inbox. Idempotent on id: resending the same save returns the original receipt.',
    annotations: { idempotentHint: true },
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: {
        id: str('UUID chosen by the phone for this save; if left out, Chandra derives one from the content, so a resend is still the same save'),
        kind: str('What is saved; if left out: file when a file is given, link when a url is given, else note', { enum: ['link', 'note', 'file'] }),
        url: str('http(s) link (kind=link)', { maxLength: 2048 }),
        title: str('Title', { maxLength: 300 }),
        note: str('Your own note about it', { maxLength: 20000 }),
        text: str('Note text (kind=note)', { maxLength: 20000 }),
        file: {
          type: 'object', additionalProperties: false, required: ['mime', 'base64'], description: 'File (kind=file), at most 10 MB',
          properties: { name: str('File name'), mime: str('MIME type'), base64: str('File bytes, base64') },
        },
        source_app: str('App the save came from', { maxLength: 200 }),
        captured_at: str('When it was captured on the phone (ISO time)', { maxLength: 64 }),
      },
    },
  },
  {
    name: 'phone.saves',
    description: 'List this phone\'s recent saves and how processing went.',
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: { limit: { type: 'integer', minimum: 1, maximum: 50, description: 'How many (default 20, max 50)' } },
    },
  },
  {
    name: 'phone.ask',
    description: 'Ask a Chandra agent something. Waits up to 60 s; a longer run keeps going and comes back as status "running".',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['message'],
      properties: {
        message: str('What to ask', { minLength: 1, maxLength: 8000 }),
        agentId: str('Agent to ask (default concierge)', { maxLength: 100 }),
        threadId: str('Continue this conversation', { maxLength: 100 }),
      },
    },
  },
  {
    name: 'phone.approvals',
    description: 'List tool calls waiting for a person\'s approval (read only; decide them in Chandra).',
    annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
  },
  {
    name: 'phone.results',
    description: 'With runId: the status and reply of a phone.ask run this phone started (for a reply slower than 60 s). '
      + 'Without: the ten most recent things Chandra made, and this phone\'s recent asks with their status.',
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: { runId: str('A runId phone.ask returned', { maxLength: 100 }) },
    },
  },
];
const TOOL_BY_NAME = new Map(TOOLS.map(t => [t.name, t]));

/** Small JSON Schema check for the shapes above (types, enum, lengths, integer bounds, required, no extra keys). */
function checkArgs(args, schema, path = 'arguments') {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return `${path} must be a JSON object`;
  for (const k of schema.required || []) if (args[k] === undefined || args[k] === null) return `Missing required argument "${k}"`;
  for (const k of Object.keys(args)) if (!Object.hasOwn(schema.properties, k)) return `Unknown argument "${k}"`;
  for (const [k, p] of Object.entries(schema.properties)) {
    const v = args[k];
    if (v === undefined || v === null) continue;   // null is absent for an optional argument (required ones are checked above)
    if (p.type === 'string') {
      if (typeof v !== 'string') return `Argument "${k}" must be a string`;
      if (p.minLength != null && v.length < p.minLength) return `Argument "${k}" is too short`;
      if (p.maxLength != null && v.length > p.maxLength) return `Argument "${k}" is too long (max ${p.maxLength})`;
      if (p.enum && !p.enum.includes(v)) return `Argument "${k}" must be one of ${p.enum.join(', ')}`;
    } else if (p.type === 'integer') {
      if (!Number.isInteger(v)) return `Argument "${k}" must be an integer`;
      if (p.minimum != null && v < p.minimum) return `Argument "${k}" must be at least ${p.minimum}`;
      if (p.maximum != null && v > p.maximum) return `Argument "${k}" must be at most ${p.maximum}`;
    } else if (p.type === 'object') {
      const e = checkArgs(v, p, `Argument "${k}"`);
      if (e) return e;
    }
  }
  return null;
}

// which runs each phone token started, so phone.results can hand back a reply that took longer than phone.ask waits
db.exec(`
CREATE TABLE IF NOT EXISTS phone_asks (
  run_id TEXT PRIMARY KEY,
  token_id TEXT NOT NULL,
  thread_id TEXT,
  at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_phone_asks_token ON phone_asks(token_id, at);
`);

// errors whose message is written for the phone; anything else is logged here and shown as "Tool failed"
const PHONE_ERROR_CODES = new Set(['phone_save_invalid', 'phone_save_conflict', 'phone_ask_invalid', 'phone_results_invalid']);
function phoneError(code, message) { const e = new Error(message); e.code = code; return e; }

const ok = (result) => ({ content: [{ type: 'text', text: JSON.stringify(result) }] });
const toolError = (message) => ({ isError: true, content: [{ type: 'text', text: String(message || 'Tool failed').slice(0, 500) }] });
const sleep = (ms) => new Promise(r => { const t = setTimeout(r, ms); t.unref?.(); });

// ── default dependencies (runtime and the tool registries are loaded only when first used) ─────────────────────────
// round 23 (ruling 1): a relayed line (or a clinical agent's) goes through the one inbound pipeline, like the desk's and the fleet route's
async function defaultStartRun(...a) { return (await import('../fleet/runtime.js')).startGuardedRun(...a); }
// the card ledger's origin (server/intelligence/card-ledger.js, as server/runtime.js uses it for API requests)
async function defaultWithOrigin(o, fn) { return (await import('../intelligence/card-ledger.js')).withOrigin(o, fn); }

export async function defaultReadRun(runId) {
  const run = db.prepare('SELECT status FROM runs WHERE id = ?').get(runId);
  if (!run) return { status: 'unknown', reply: '' };
  if (!TERMINAL.has(run.status)) return { status: run.status, reply: '' };
  // this run's own reply only (messages carry run_id), never an earlier turn's in the same thread
  const msg = db.prepare(`SELECT content FROM messages WHERE run_id = ? AND role = 'assistant'
    AND content IS NOT NULL AND trim(content) <> '' ORDER BY id DESC LIMIT 1`).get(runId);
  // round 23 follow-up: a private run's reply is stored sealed; the person on their own channel gets it restored (in memory only)
  const { unsealRunText } = await import('../fleet/runtime.js');
  return { status: run.status, reply: unsealRunText(runId, msg?.content || '') };
}

/** The caller's own thread, or null. */
function findOwnThread(threadId, userId) {
  return db.prepare('SELECT agent_id FROM threads WHERE id = ? AND user_id = ?').get(threadId, userId || 'local') || null;
}

async function defaultListArtifacts(o) { return (await import('../hermes/free-tools.js')).listArtifacts(o); }

async function defaultRecordLedger(kind, data, source) { return (await import('../fraymus-tools.js')).ledger.record(kind, data, source); }

function defaultListApprovals({ userId } = {}) {
  // approvals for this phone's user; rows with no user set are shown too (Chandra is single-user)
  const rows = db.prepare(`SELECT id, tool, args, created_at, run_id FROM approvals
    WHERE status = 'pending' AND (user_id IS NULL OR user_id = '' OR user_id = ?) ORDER BY created_at DESC LIMIT 20`).all(userId || 'local');
  return rows.map(r => {
    const s = typeof r.args === 'string' ? r.args : JSON.stringify(r.args ?? null);
    return { id: r.id, tool: r.tool, createdAt: r.created_at, runId: r.run_id, summary: String(s ?? '').slice(0, 200) };
  });
}

// Round 16 (r16-agent.md §5): phone.ask runs as the person, but the phone's own model may have written the message after
// reading a page. A message that carries a link, a quoted passage of 200+ characters, three or more "> " quoted lines, or is
// over 1200 characters is treated as page-like content: its run starts with untrusted input (tainted; no memory).
const RELAY_URL = /\b(?:https?:\/\/|www\.)[^\s]{3,}/i;
const RELAY_QUOTE = /["“«„][^"”»“\n]{200,}["”»“]/;   // double quotes and guillemets only: apostrophes are ordinary text
export function looksRelayed(message) {
  const m = String(message ?? '');
  if (m.length > 1200) return true;
  if (RELAY_URL.test(m) || RELAY_QUOTE.test(m.slice(0, 4000))) return true;
  return (m.slice(0, 4000).match(/^[ \t]*>[ \t]?\S/gm) || []).length >= 3;
}

// Review wave: a plain follow-up ("ok, go ahead") on a thread whose earlier user turns carried relayed content is marked too.
// Read from the thread's stored user messages (the last 50), so it holds across restarts; never throws.
function threadCarriedRelay(threadId) {
  if (!threadId) return false;
  try {
    return db.prepare("SELECT content FROM messages WHERE thread_id = ? AND role = 'user' ORDER BY rowid DESC LIMIT 50").all(threadId).some(r => looksRelayed(r.content));
  } catch { return false; }
}

export function createPhoneMcpHandler({ verify = verifyPhoneToken, deps = {} } = {}) {
  const d = {
    startRun: deps.startRun || defaultStartRun,
    withOrigin: deps.withOrigin || defaultWithOrigin,
    readRun: deps.readRun || defaultReadRun,
    listArtifacts: deps.listArtifacts || defaultListArtifacts,
    listApprovals: deps.listApprovals || defaultListApprovals,
    recordLedger: deps.recordLedger || defaultRecordLedger,
    waitMs: Number.isFinite(deps.waitMs) ? deps.waitMs : ASK_WAIT_MS,
    pollMs: Number.isFinite(deps.pollMs) ? deps.pollMs : POLL_MS,
  };

  const handlers = {
    'phone.save': (args, p) => savePhoneItem(p.tokenId, args),
    'phone.saves': (args, p) => ({ saves: listPhoneSaves({ tokenId: p.tokenId, limit: args.limit ?? 20 }) }),
    'phone.ask': async (args, p) => {
      let agentId = args.agentId || 'concierge';
      if (args.threadId) {
        // startRun appends to any thread id it is given: only the caller's own threads, with their own agent
        const thread = findOwnThread(args.threadId, p.userId);
        if (!thread) throw phoneError('phone_ask_invalid', 'Unknown thread');
        if (args.agentId && args.agentId !== thread.agent_id) throw phoneError('phone_ask_invalid', 'This thread belongs to another agent');
        agentId = thread.agent_id;
      }
      // a person asked from the phone: charged to that origin (not the agent) and never queued behind background work
      let started;
      try {
        started = await d.withOrigin({ origin: 'phone', via: 'phone.ask' },
          () => d.startRun(p.userId, agentId, args.message, args.threadId || undefined,
            looksRelayed(args.message) || threadCarriedRelay(args.threadId) ? { interactive: true, untrustedInput: 'phone.ask relayed content' } : { interactive: true }));
      } catch (e) {
        if (/^Unknown agent\b/.test(String(e?.message))) throw phoneError('phone_ask_invalid', 'Unknown agent');
        throw e;
      }
      const { runId, threadId } = started;
      db.prepare('INSERT OR REPLACE INTO phone_asks (run_id, token_id, thread_id, at) VALUES (?, ?, ?, ?)').run(runId, p.tokenId, threadId || null, Date.now());
      try { await d.recordLedger('phone.ask', { runId, tokenId: p.tokenId }, 'phone'); }
      catch (e) { console.error('[phone] ledger record failed:', e?.message); }
      const deadline = Date.now() + d.waitMs;
      for (;;) {
        const run = (await d.readRun(runId, threadId)) || { status: 'unknown', reply: '' };   // a missing run row stops the wait
        if (TERMINAL.has(run.status)) return { runId, threadId, status: run.status, reply: run.reply || '' };
        if (Date.now() >= deadline) break;
        await sleep(Math.min(d.pollMs, Math.max(1, deadline - Date.now())));
      }
      // still going: the phone stops waiting, the run does not (never cancelled here)
      return { runId, threadId, status: 'running' };
    },
    'phone.approvals': async (_args, p) => ({ approvals: await d.listApprovals({ userId: p.userId }) }),
    'phone.results': async (args, p) => {
      if (args.runId) {
        // only a run this token started through phone.ask; its own reply, read by run id as phone.ask reads it
        const mine = db.prepare('SELECT run_id FROM phone_asks WHERE run_id = ? AND token_id = ?').get(args.runId, p.tokenId);
        if (!mine) throw phoneError('phone_results_invalid', 'Unknown run');
        const run = (await d.readRun(mine.run_id)) || { status: 'unknown', reply: '' };
        return { runId: mine.run_id, status: run.status, reply: run.reply || '' };
      }
      const out = await d.listArtifacts({ limit: 10 });
      const items = Array.isArray(out) ? out : (out?.artifacts || []);
      const asks = db.prepare('SELECT run_id, thread_id, at FROM phone_asks WHERE token_id = ? ORDER BY at DESC, rowid DESC LIMIT 10').all(p.tokenId);
      return {
        results: items.slice(0, 10).map(a => ({
          kind: a.kind, title: a.title, status: a.status || (a.ungated ? 'draft' : 'ready'), createdAt: a.at ?? a.createdAt ?? null,
        })),
        asks: await Promise.all(asks.map(async a => ({
          runId: a.run_id, threadId: a.thread_id, at: a.at, status: ((await d.readRun(a.run_id)) || { status: 'unknown' }).status,
        }))),
      };
    },
  };

  return async function phoneMcp(req, res, body) {
    let principal = null;
    try { principal = verify(req?.headers?.authorization); } catch { principal = null; }
    if (!principal || !principal.tokenId) return res.status(401).json({ error: 'unauthorized' });

    if (Array.isArray(body)) {
      return res.status(400).json({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Batch requests are not supported' } });
    }
    if (!body || typeof body !== 'object' || body.jsonrpc !== '2.0' || typeof body.method !== 'string') {
      const id = body && typeof body === 'object' && (typeof body.id === 'string' || typeof body.id === 'number') ? body.id : null;
      return res.status(400).json({ jsonrpc: '2.0', id, error: { code: -32600, message: 'Invalid JSON-RPC' } });
    }
    // a notification (no id) gets no JSON-RPC answer
    if (body.id === undefined || body.id === null) return res.status(202).end();
    const id = body.id;
    const reply = (payload) => res.status(200).json({ jsonrpc: '2.0', id, ...payload });

    try {
      if (body.method === 'initialize') {
        return reply({ result: {
          protocolVersion: PROTOCOL_VERSION,
          serverInfo: { name: 'chandra-phone', version: '1.0.0' },
          capabilities: { tools: { listChanged: false } },
        } });
      }
      if (body.method === 'ping') return reply({ result: {} });
      if (body.method === 'tools/list') return reply({ result: { tools: TOOLS } });
      if (body.method === 'tools/call') {
        const params = body.params && typeof body.params === 'object' ? body.params : {};
        const name = typeof params.name === 'string' ? params.name : '';
        const tool = TOOL_BY_NAME.get(name);
        if (!tool) return reply({ error: { code: -32602, message: `Unknown tool: ${name.slice(0, 100)}` } });
        const args = params.arguments ?? {};
        const bad = checkArgs(args, tool.inputSchema);
        if (bad) return reply({ error: { code: -32602, message: bad } });
        let result;
        try { result = ok(await handlers[name](args, principal)); }
        catch (e) {
          if (PHONE_ERROR_CODES.has(e?.code)) result = toolError(e.message);
          else { console.error(`[phone] ${name} failed:`, String(e?.message || e).slice(0, 300)); result = toolError('Tool failed'); }
        }
        return reply({ result });
      }
      return reply({ error: { code: -32601, message: `Method not found: ${body.method.slice(0, 100)}` } });
    } catch (e) {
      console.error('[phone] mcp error:', e?.message);
      return reply({ error: { code: -32603, message: 'Internal error' } });
    }
  };
}

export const PHONE_TOOL_NAMES = TOOLS.map(t => t.name);
