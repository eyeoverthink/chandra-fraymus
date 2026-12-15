/**
 * One text/voice command loop.
 * Routine tools run immediately. Publishing and skill installation stop for a person,
 * and the MVP still refuses to execute them after approval.
 */

import { randomUUID } from 'node:crypto';
import { isAbort } from './http-error.js';
import { systemFacts, renderSystemReport } from './system-report.js';
import { agiProgress, renderAgiProgress } from '../intelligence/agi-progress.js';
import { mayRecoverAtBoot } from '../config.js';
import { ATTACHMENT_LIMITS, isTakeFile } from './attachments.js';

export const MAX_COMMAND_CHARS = 8000;
const PASTE_PREVIEW_CHARS = 1200;
import { appendFileSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

export const SUGGESTED_PROMPTS = [
  { id: 'health', label: 'System health', text: 'How is the system holding up?' },
  { id: 'recall', label: 'Recall notes', text: 'Recall notes about creation' },
  { id: 'brief', label: 'Research brief', text: 'Draft a research brief about local-first agents' },
  { id: 'script', label: 'Short script', text: 'Draft a 60-second script about F.R.A.Y.M.U.S.' },
  { id: 'memory', label: 'What I know', text: 'What do you remember?' },
];

const RISKY = [
  { tool: 'external_publish', risk: 'approval', test: /\b(publish|shopify|deploy|post this|send (an )?email|purchase|buy|delete the file)\b/i },
  { tool: 'enable_generated_skill', risk: 'approval', test: /\b(enable|install)\b.+\b(skill|plugin)\b/i },
];

function classify(text) {
  for (const risky of RISKY) {
    if (risky.test.test(text)) return { type: 'risky', ...risky };
  }
  if (/\bpropose (a )?skill\b/i.test(text)) return { type: 'propose_skill', tool: 'propose_skill' };
  // a question about the system's own distance from AGI (not "make an explainer about AGI")
  if (/\b(agi|general intelligence|super-?intelligen\w*)\b/i.test(text)
      && /\b(how (far|close|near)|progress|distance|where (are|is)|are you|is (the|this) system|status|measure|close to)\b/i.test(text)
      && !/\b(make|create|draft|write|explainer|video|script|brief)\b/i.test(text)) return { type: 'agi', tool: 'agi_progress' };
  if (/\b(health|holding up|what models|system status|status of (the |your )?system|how is the system)\b/i.test(text)) return { type: 'health', tool: 'inspect_health' };
  if (/\b(recall|remember|notes about|what do you know)\b/i.test(text)) return { type: 'recall', tool: 'recall_notes' };
  if (/\b(brief|script|draft)\b/i.test(text)) return { type: 'draft', tool: 'draft_creation' };
  return { type: 'chat', tool: null };
}

function topicFrom(text) {
  const match = text.match(/\b(?:about|on|for)\s+(.+)$/i);
  return (match ? match[1] : text).replace(/^draft\s+/i, '').trim().slice(0, 500);
}

function throwIfAborted(signal) {
  if (signal?.aborted) {
    const error = new Error('cancelled');
    error.name = 'AbortError';
    throw error;
  }
}

// A long message that only pastes material (an article, a paper's abstract) asks nothing. Left alone, the agent invents a
// task from it — a pasted paper about 3-D worlds became a refused film request. Such a message gets a note: say what it
// is and how it relates to Chandra, ask what is wanted, make nothing.
export const PASTE_MIN_CHARS = 600;
const W = (s) => `(?<![a-z])(?:${s})(?![a-z])`;
const REQUEST_CUE = new RegExp(["(can|could|would|will) you", "please", "i (want|need|would like)", "help me", "make|build|create|summari[sz]e|explain|analy[sz]e|tell me|implement", "what do you think", "thoughts", "how (do|does|can|would|should)"].map(W).join("|"), "i");
export function framePastedMaterial(text) {
  const t = String(text || '');
  if (t.length < PASTE_MIN_CHARS) return t;
  const ends = t.slice(0, 160) + " … " + t.slice(-160);
  if (REQUEST_CUE.test(ends)) return t;
  return `${t}

[Note from the home screen: this message is pasted material with no request in it. Read it, say in a few sentences what it is and how it relates to Chandra (what already exists here and what does not), then ask what the person wants done with it. Do not start making, building or running anything.]`;
}

export function createCommandService({ db, registry, graph, recipes, voice, broadcast, fleet = null, attachments = null }) {
  const controllers = new Map();

  // ── the brain: fleet-agent bridge ─────────────────────────────────────────
  // Home commands that are not instant lookups run as a real fleet agent (default fraymus_prime,
  // which holds every registered tool). Its tool calls are mirrored into fraymus_os_tool_steps so the
  // "Transcript and tools" panel shows what actually ran; approval-labelled tools pause for a person
  // and Approve executes the exact call that was shown.
  const AGENT_ID = process.env.FRAYMUS_HOME_AGENT || 'fraymus_prime';
  const AGENT_TIMEOUT_MS = Math.max(60_000, parseInt(process.env.FRAYMUS_HOME_AGENT_TIMEOUT_MS, 10) || 600_000);
  const RECORD_FILE = join(resolve(process.env.CHANDRA_DATA_DIR || 'data'), 'record.jsonl');
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS fraymus_os_agent_threads (session_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS fraymus_os_agent_approvals (step_id TEXT PRIMARY KEY, approval_id TEXT NOT NULL, run_id TEXT, created_at INTEGER NOT NULL);
    `);
  } catch (error) { console.error('fraymus-os bridge tables:', error.message); }
  // the files a person attached to a turn (ids into fraymus_os_attachments), shown back in the transcript
  try { if (!db.prepare('PRAGMA table_info(fraymus_os_turns)').all().some(c => c.name === 'attachments')) db.exec('ALTER TABLE fraymus_os_turns ADD COLUMN attachments TEXT'); }
  catch (error) { console.error('fraymus-os turn attachments column:', error.message); }

  // A turn's watcher lives in this process's memory, so a turn still 'thinking' when the service is created belongs
  // to a process that is gone: it would show a spinner forever. Close it and say why.
  // (mayRecoverAtBoot: never from a test process that is on the real store — it would close a live server's turns)
  if (mayRecoverAtBoot()) try {
    const closed = db.prepare(`UPDATE fraymus_os_turns SET state = 'error', error = ?, updated_at = ?
      WHERE role = 'assistant' AND state = 'thinking'`).run('Interrupted: the server restarted before this answer finished. Ask again.', Date.now()).changes;
    if (closed) console.log(`fraymus-os: closed ${closed} turn(s) left thinking by a restart`);
  } catch (error) { console.error('fraymus-os orphan turns:', error.message); }

  const CAPABILITY_DECK = [
    { id: 'create', label: 'Create', items: [
      { id: 'brief', label: 'Research brief', text: 'Draft a research brief about local-first agents' },
      { id: 'script', label: 'Short script', text: 'Draft a 60-second script about F.R.A.Y.M.U.S.' },
      { id: 'page', label: 'Landing page', text: 'Build a scroll landing page with hermes.scrollpage: slug "fraymus-intro", title "F.R.A.Y.M.U.S.", a one-sentence tagline, and four sections about what this system can do. Then give me the local URL.', fill: true },
      { id: 'image', label: 'Image', text: 'Generate an image of ', fill: true },
      { id: 'webpage', label: 'Web page', text: 'Use studio.create to build a single page web app: ', fill: true },
      { id: 'pixelshort', label: '8-bit short', text: 'Use studio.create to make a 30 second 8-bit short about ', fill: true },
      { id: 'pixelstill', label: '2-bit still', text: 'Use studio.create to make a 2-bit still of ', fill: true },
      { id: 'cartoon', label: 'Cartoon', text: 'Use studio.create to make a 30 second cartoon about ', fill: true },
      { id: 'comic', label: 'Comic strip', text: 'Use studio.create to make a comic about ', fill: true },
      { id: 'explainer', label: 'Explainer', text: 'Use studio.create to make a 45 second explainer video about ', fill: true },
      { id: 'flat', label: 'Flat animation', text: 'Use studio.create to make a 45 second vertical flat vector story short about ', fill: true },
    ] },
    { id: 'research', label: 'Research', items: [
      { id: 'hn', label: 'Read the news', text: 'Use hermes.rss_read on https://hnrss.org/frontpage and tell me the three most relevant stories for someone building local AI agents.' },
      { id: 'papers', label: 'New papers', text: 'Use hermes.rss_read on https://rss.arxiv.org/rss/cs.AI with limit 8 and summarise what is new in one paragraph.' },
      { id: 'handle', label: 'Is a name free?', text: 'Use hermes.username_check to see where the handle "" is taken.', fill: true },
      { id: 'contracts', label: 'Public records', text: 'Use hermes.osint with source "usaspending" to find federal contracts mentioning ""', fill: true },
    ] },
    { id: 'build', label: 'Build', items: [
      { id: 'wiki', label: 'Code wiki', text: 'Use hermes.code_wiki on F:/Fraymus-Skill-Lab/chandra-fraymus/server/fleet and tell me the three most depended-on modules.' },
      { id: 'review', label: 'Review my changes', text: 'Use hermes.pr_lens on F:/Fraymus-Skill-Lab/chandra-fraymus (base HEAD~1, head HEAD) and tell me the blast radius and the risk notes.' },
      { id: 'pkg', label: 'Vet a package', text: 'Use hermes.pkg_audit to check the npm package "" before I install it.', fill: true },
      { id: 'grill', label: 'Grill my plan', text: 'Use hermes.grill_me on this plan: ', fill: true },
    ] },
    { id: 'reason', label: 'Reason', items: [
      { id: 'math', label: 'Exact answer', text: 'Use the reason tool with kind "number": compute 58 x 73 + 1204 - 17 x 29' },
      { id: 'audit', label: 'What is broken?', text: 'Use self_audit_status and tell me the open REAL findings and what each means.' },
    ] },
    { id: 'operate', label: 'Operate', items: [
      { id: 'health', label: 'System health', text: 'How is the system holding up?' },
      { id: 'brief2', label: 'Morning brief', text: 'Use hermes.morning_brief and read it back to me.' },
      { id: 'recall', label: 'What I know', text: 'What do you remember?' },
    ] },
  ];

  function appendRecord(line) {
    // External continuity (Vaughn's FRAYMUS/DOC-SEAL/1 note): one appended line per finished command.
    try { mkdirSync(resolve(RECORD_FILE, '..'), { recursive: true }); appendFileSync(RECORD_FILE, JSON.stringify(line) + '\n'); }
    catch (error) { console.error('fraymus-os record.jsonl:', error.message); }
  }

  function brain() {
    const count = (sql, ...params) => { try { return db.prepare(sql).get(...params)?.c ?? 0; } catch { return null; } };
    const names = fleet?.toolNames ? fleet.toolNames() : [];
    const groups = {};
    for (const name of names) { const key = name.includes('.') ? name.split('.')[0] : name.split('_')[0]; groups[key] = (groups[key] || 0) + 1; }
    let g = null;
    try { g = db.prepare(`SELECT g_score FROM capability_runs WHERE status = 'completed' AND strategy_mode = 'auto' ORDER BY created_at DESC LIMIT 1`).get()?.g_score ?? null; } catch { /* benchmark table not created yet */ }
    return {
      connected: !!fleet,
      agentId: AGENT_ID,
      tools: names.length,
      toolGroups: Object.entries(groups).sort((a, b) => b[1] - a[1]).slice(0, 14).map(([group, n]) => ({ group, n })),
      hermesTools: names.filter(name => name.startsWith('hermes.') || name === 'spore.read').length,
      agents: fleet?.listAgents ? fleet.listAgents('local').length : null,
      skills: count(`SELECT COUNT(*) c FROM forged_skills WHERE status = 'active'`),
      // what the three small numbers count, for the strip's hover text (Vaughn read them as "resets on restart")
      skillsByStatus: (() => { try { return Object.fromEntries(db.prepare(`SELECT status, COUNT(*) n FROM forged_skills GROUP BY status`).all().map(r => [r.status, r.n])); } catch { return {}; } })(),
      forgedAgents: count(`SELECT COUNT(*) c FROM forged_agents`),
      retiredAgents: count(`SELECT COUNT(*) c FROM agent_retirements WHERE restored_at IS NULL`),
      pendingApprovals: count(`SELECT COUNT(*) c FROM approvals WHERE status = 'pending'`),
      agentRuns24h: count(`SELECT COUNT(*) c FROM runs WHERE created_at > ?`, Date.now() - 86_400_000),
      // the approvals the counter counts, so "waiting on you" can say what is waiting and be answered from here
      // a request re-asked after its approval expired carries the first request's time (fleet/runtime.js approvalAge)
      approvals: (() => { try { const reask = db.prepare('PRAGMA table_info(approvals)').all().some(c => c.name === 'original_created_at');
        return db.prepare(`SELECT a.id, a.tool, substr(a.args, 1, 300) AS args, a.created_at AS createdAt, r.model AS runModel, a.run_id AS runId${reask ? ', a.original_created_at AS originalCreatedAt, a.reasked_from AS reaskedFrom' : ''}
        FROM approvals a LEFT JOIN runs r ON r.id = a.run_id WHERE a.status = 'pending' ORDER BY a.created_at LIMIT 20`).all()
        .map(a => ({ ...a, agentId: String(a.runModel || '').split(':')[0] || null,
          // the real recipient and body for staff (the model saw placeholders); fleet/runtime.js approvalDisplayArgs
          ...(fleet?.approvalCard ? { card: (() => { try { const full = db.prepare('SELECT thread_id, tool, args FROM approvals WHERE id = ?').get(a.id); return fleet.approvalCard({ ...full, id: a.id }, JSON.parse(full?.args || '{}')); } catch { return null; } })() } : {}),
          ...(fleet?.approvalDisplayArgs ? { displayArgs: (() => { try { const full = db.prepare('SELECT args FROM approvals WHERE id = ?').get(a.id)?.args; return JSON.stringify(fleet.approvalDisplayArgs(a.id, full)).slice(0, 300); } catch { return null; } })() } : {}) })); } catch (e) { console.error('fraymus-os approvals:', e.message); return []; } })(),
      lastModel: fleet?.lastModelCall ? fleet.lastModelCall() : null,
      pool: fleet?.poolStatus ? fleet.poolStatus().hosts.map(h => ({ name: h.name, local: h.local, model: h.defaultModel, healthy: h.healthy, inFlight: h.inFlight, calls: h.calls, meanSeconds: h.meanSeconds })) : [],
      gScore: g,
    };
  }

  // What really answered a run: the model pool sends each agent call to whichever machine can take it, so the
  // configured local model is not what thought. Read from fleet_model_calls (fleet/runtime.js).
  function answeredBy(runId, note = '') {
    const used = fleet?.modelCallsForRun ? fleet.modelCallsForRun(runId) : [];
    const tail = note ? ` · ${note}` : '';
    if (!used.length) return { model: `${AGENT_ID}${tail}`, endpoint: registry.ollama.url, routeClass: registry.ollama.routeClass };
    const parts = used.map(u => `${u.model} on ${u.host === 'local' ? 'this PC' : u.host} (${u.calls} call${u.calls === 1 ? '' : 's'})`);
    const allLocal = used.every(u => u.host === 'local');
    return { model: `${AGENT_ID} · ${parts.join(', ')}${tail}`, endpoint: used.map(u => u.host).join(', '), routeClass: allLocal ? 'local' : 'private' };
  }

  function parseToolContent(content) {
    const text = String(content || '');
    const at = text.indexOf('{');
    if (at < 0) return { parsed: null, preview: text.slice(0, 700) };
    try { const parsed = JSON.parse(text.slice(at)); return { parsed, preview: JSON.stringify(parsed.result ?? parsed).slice(0, 700) }; }
    catch { return { parsed: null, preview: text.slice(0, 700) }; }
  }

  async function runAgent(turnId, sessionId, text, signal, sources, model = null, pinTools = []) {
    const existing = db.prepare('SELECT thread_id FROM fraymus_os_agent_threads WHERE session_id = ?').get(sessionId);
    const started = await fleet.startRun('local', AGENT_ID, text, existing?.thread_id, { model, interactive: true, ...(pinTools.length ? { pinTools } : {}) });
    if (!existing) db.prepare('INSERT OR REPLACE INTO fraymus_os_agent_threads (session_id, thread_id, created_at) VALUES (?, ?, ?)').run(sessionId, started.threadId, Date.now());
    const callSteps = new Map();      // model tool-call key → step id
    const openByTool = new Map();     // tool name → [step ids still running]
    const handled = new Set();        // message ids already mirrored
    const began = Date.now();
    let run = null;
    for (;;) {
      if (signal?.aborted) {
        db.prepare(`UPDATE fraymus_os_tool_steps SET status = 'cancelled', updated_at = ? WHERE turn_id = ? AND status = 'running'`).run(Date.now(), turnId);
        finish(turnId, { state: 'cancelled', sources, answer: null, error: `Stopped watching. Agent run ${started.runId} may still finish in the background.`, ...answeredBy(started.runId, 'stopped') });
        return;
      }
      run = db.prepare('SELECT status, error, steps FROM runs WHERE id = ?').get(started.runId);
      const messages = db.prepare('SELECT id, role, name, content, tool_calls FROM messages WHERE run_id = ? ORDER BY id').all(started.runId);
      for (const message of messages) {
        if (handled.has(message.id)) continue;
        handled.add(message.id);
        if (message.role === 'assistant' && message.tool_calls) {
          let calls = [];
          try { calls = JSON.parse(message.tool_calls) || []; } catch (error) { console.error('fraymus-os bridge tool_calls:', error.message); }
          calls.forEach((call, index) => {
            const name = call.function?.name || 'tool';
            const stepId = randomUUID();
            const now = Date.now();
            insertTool.run(stepId, sessionId, turnId, name, JSON.stringify(call.function?.arguments ?? {}).slice(0, 4000), 'running', null, 'routine', now, now);
            callSteps.set(`${message.id}:${index}`, stepId);
            if (!openByTool.has(name)) openByTool.set(name, []);
            openByTool.get(name).push(stepId);
            emit({ type: 'tool', sessionId, turnId, stepId, tool: name, status: 'running' });
          });
        } else if (message.role === 'tool') {
          const stepId = (openByTool.get(message.name) || []).shift();
          if (!stepId) continue;
          const { parsed, preview } = parseToolContent(message.content);
          const failed = !!(parsed?.result?.error || parsed?.error || parsed?.evidence?.refused);
          updateTool.run(failed ? 'error' : 'ok', JSON.stringify({ preview, executed: parsed?.evidence?.executed !== false, approvedByHuman: parsed?.evidence?.approved_by_human === true, reason: failed ? String(parsed?.result?.error || parsed?.error || parsed?.result?.reason || 'refused').slice(0, 300) : undefined }), Date.now(), stepId);
          emit({ type: 'tool', sessionId, turnId, stepId, tool: message.name, status: failed ? 'error' : 'ok' });
        }
      }
      // a tool that needs approval writes no tool message: the run parks and an approvals row appears
      mapPendingApprovals(started.runId, sessionId, turnId, openByTool);
      if (!run || !['running', 'queued'].includes(run.status)) break;
      if (Date.now() - began > AGENT_TIMEOUT_MS) {
        finish(turnId, { state: 'error', sources, answer: null, error: `The agent did not finish within ${Math.round(AGENT_TIMEOUT_MS / 60000)} minutes. Run ${started.runId} is still in the fleet.`, ...answeredBy(started.runId, 'still running') });
        return;
      }
      await new Promise(done => setTimeout(done, 700));
    }
    const all = db.prepare('SELECT role, content, tool_calls FROM messages WHERE run_id = ? ORDER BY id').all(started.runId);
    const last = [...all].reverse().find(message => message.role === 'assistant' && !message.tool_calls && String(message.content || '').trim());
    const unverified = all.some(message => message.role === 'system' && /^\[harness\] The reply above describes output/.test(message.content || ''));
    const toolCount = callSteps.size;
    let answer = last ? String(last.content).trim() : '';
    if (run?.status === 'awaiting_approval') answer = `${answer ? `${answer}\n\n` : ''}I need your approval for the step marked below before I can continue.`;
    if (unverified) answer += '\n\n⚠ The agent described a tool result without calling the tool. Treat that part as unverified.';
    if (run?.status === 'incomplete') answer = `${answer ? `${answer}\n\n` : ''}${/^tool error not recovered/.test(run.error || '') ? `⚠ A tool the agent used failed (${String(run.error).replace(/^tool error not recovered: /, '').slice(0, 200)}), so this answer may be incomplete.` : '⚠ The agent ran out of steps before finishing, so this answer may be partial.'}`;
    const failed = !run || run.status === 'error';
    finish(turnId, {
      state: failed ? 'error' : 'idle', sources,
      answer: answer || null,
      error: failed ? (run?.error || 'The agent run failed.') : (!answer ? 'The agent finished without a reply.' : null),
      ...answeredBy(started.runId, `${toolCount} tool call${toolCount === 1 ? '' : 's'}`),
    });
    appendRecord({ ts: new Date().toISOString(), model: AGENT_ID, slot: sessionId, kind: 'home_command', artifact: started.runId, tools: toolCount, self_verified: toolCount > 0 && !unverified, status: run?.status || 'unknown' });
  }

  // The agent resumes after a decision (it sees the tool result, or that the action was declined).
  // Its closing reply becomes a new assistant turn in the same session, up to 5 minutes later.
  async function followUpAfterDecision(stepId, runId) {
    const step = db.prepare('SELECT session_id AS sessionId FROM fraymus_os_tool_steps WHERE id = ?').get(stepId);
    if (!step || !runId) return;
    const before = db.prepare('SELECT COALESCE(MAX(id), 0) AS id FROM messages WHERE run_id = ?').get(runId).id;
    const turn = randomUUID();
    const now = Date.now();
    insertTurn.run(turn, step.sessionId, 'assistant', '', 'thinking', null, null, null, '[]', null, null, now, now);
    emit({ type: 'state', sessionId: step.sessionId, turnId: turn, state: 'thinking' });
    const deadline = Date.now() + 300_000;
    let run = null;
    for (;;) {
      await new Promise(done => setTimeout(done, 1000));
      run = db.prepare('SELECT status, error FROM runs WHERE id = ?').get(runId);
      if (!run || !['running', 'queued'].includes(run.status) || Date.now() > deadline) break;
    }
    const reply = db.prepare(`SELECT content FROM messages WHERE run_id = ? AND id > ? AND role = 'assistant' AND tool_calls IS NULL AND TRIM(COALESCE(content, '')) != '' ORDER BY id DESC LIMIT 1`).get(runId, before);
    const by = answeredBy(runId, 'after your decision');
    // a call asked for again after the decision (an expired approval re-asked, or the next step) gets its own card
    if (run?.status === 'awaiting_approval') { try { mapPendingApprovals(runId, step.sessionId, turn); } catch (error) { console.error('fraymus-os follow-up approvals:', error.message); } }
    if (run?.status === 'awaiting_approval') finish(turn, { state: 'idle', sources: [], answer: `${reply ? `${String(reply.content).trim()}\n\n` : ''}Another step is waiting for your approval.`, ...by });
    else if (reply) finish(turn, { state: 'idle', sources: [], answer: String(reply.content).trim(), ...by });
    else finish(turn, { state: run?.status === 'error' ? 'error' : 'idle', sources: [], answer: run?.status === 'error' ? null : 'The step is done. The agent added nothing further.', error: run?.status === 'error' ? (run.error || 'The agent run failed after the decision.') : null, ...by });
  }

  const agentApprovalFor = stepId => { try { return db.prepare('SELECT approval_id AS approvalId, run_id AS runId FROM fraymus_os_agent_approvals WHERE step_id = ?').get(stepId) || null; } catch { return null; } };

  // fraymus-os runs belong to 'local' and fleet.decideApproval finds the approval by its owner, so the owner stays
  // 'local'; the token that decided goes into the signed receipt (auth) and the person is recorded as decidedBy.
  async function decideAgentApproval(stepId, approval, decision, { by = 'local', auth = null, confirmAmount = null, confirmCurrency = null } = {}) {
    if (!['approve', 'deny'].includes(decision)) { const error = new Error('decision must be approve or deny'); error.status = 400; throw error; }
    const outcome = await fleet.decideApproval('local', approval.approvalId, decision === 'approve', auth, { confirmAmount, confirmCurrency });
    // round-19 review: a money call the customer withdrew, or did not state exactly, is not approved by a plain yes — the step stays
    // waiting and the reply says why (the bulk approve counts it as not done)
    if (outcome && outcome.ok === false && (outcome.needsConfirmAmount || outcome.withdrawn)) {
      const error = new Error(outcome.error || 'held for a person'); error.status = 409; error.card = outcome.card; throw error;
    }
    followUpAfterDecision(stepId, approval.runId).catch(error => console.error('fraymus-os follow-up:', error.message));
    if (decision === 'deny') {
      updateTool.run('denied', JSON.stringify({ executed: false, reason: 'You declined. Nothing ran.', decidedBy: by }), Date.now(), stepId);
      return { id: stepId, status: 'denied', executed: false, decidedBy: by };
    }
    // an approval that expired before the yes (fleet/runtime.js approval TTL) ran nothing and was not approved; the agent
    // asks again and followUpAfterDecision turns that request into a new step (pre-merge review I4)
    if (outcome?.expired || outcome?.status === 'expired') {
      const reason = String(outcome.error || 'This approval expired before it was approved; nothing was done.').slice(0, 300);
      updateTool.run('error', JSON.stringify({ executed: false, approvedByHuman: false, expired: true, decidedBy: by, reason }), Date.now(), stepId);
      return { id: stepId, status: 'expired', executed: false, expired: true, decidedBy: by, reason };
    }
    const failed = !!outcome.error;
    const executed = outcome?.executed !== false;
    updateTool.run(failed ? 'error' : 'ok', JSON.stringify({ executed, approvedByHuman: true, decidedBy: by, reason: failed ? String(outcome.error).slice(0, 300) : undefined, preview: JSON.stringify(outcome.result ?? null).slice(0, 700) }), Date.now(), stepId);
    return { id: stepId, status: failed ? 'error' : 'ok', executed, decidedBy: by, result: outcome.result ?? null };
  }

  // a tool that needs approval writes no tool message: the run parks and an approvals row appears; each pending row of the
  // run becomes a step (a card) once
  function mapPendingApprovals(runId, sessionId, turnId, openByTool = new Map()) {
    const pending = db.prepare(`SELECT id, tool, args FROM approvals WHERE run_id = ? AND status = 'pending'`).all(runId);
    for (const approval of pending) {
      if (db.prepare('SELECT 1 FROM fraymus_os_agent_approvals WHERE approval_id = ?').get(approval.id)) continue;
      const stepId = (openByTool.get(approval.tool) || []).shift() || randomUUID();
      const exists = db.prepare('SELECT id FROM fraymus_os_tool_steps WHERE id = ?').get(stepId);
      if (exists) db.prepare(`UPDATE fraymus_os_tool_steps SET status = 'awaiting_approval', risk = 'approval', result = ?, updated_at = ? WHERE id = ?`).run(JSON.stringify({ reason: 'This tool changes something outside the agent. It runs only if you approve.' }), Date.now(), stepId);
      else insertTool.run(stepId, sessionId, turnId, approval.tool, String(approval.args || '{}').slice(0, 4000), 'awaiting_approval', JSON.stringify({ reason: 'This tool changes something outside the agent. It runs only if you approve.' }), 'approval', Date.now(), Date.now());
      db.prepare('INSERT OR REPLACE INTO fraymus_os_agent_approvals (step_id, approval_id, run_id, created_at) VALUES (?, ?, ?, ?)').run(stepId, approval.id, runId, Date.now());
      emit({ type: 'approval_required', sessionId, turnId, stepId, tool: approval.tool });
    }
  }


  const insertSession = db.prepare('INSERT INTO fraymus_os_sessions (id, created_at, updated_at) VALUES (?, ?, ?)');
  const touchSession = db.prepare('UPDATE fraymus_os_sessions SET updated_at = ? WHERE id = ?');
  const insertTurn = db.prepare(`INSERT INTO fraymus_os_turns
    (id, session_id, role, text, state, model, endpoint, route_class, sources, answer, error, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const updateTurn = db.prepare(`UPDATE fraymus_os_turns
    SET state = ?, model = ?, endpoint = ?, route_class = ?, sources = ?, answer = ?, error = ?, updated_at = ?
    WHERE id = ?`);
  const insertTool = db.prepare(`INSERT INTO fraymus_os_tool_steps
    (id, session_id, turn_id, tool, args, status, result, risk, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const updateTool = db.prepare('UPDATE fraymus_os_tool_steps SET status = ?, result = ?, updated_at = ? WHERE id = ?');

  function emit(payload) {
    try { broadcast?.('fraymus-os', payload); } catch (error) { console.error('fraymus-os broadcast:', error.message); }
  }

  function session(id) {
    const row = db.prepare('SELECT id, created_at AS createdAt, updated_at AS updatedAt FROM fraymus_os_sessions WHERE id = ?').get(id);
    if (!row) return null;
    const turns = db.prepare(`SELECT id, session_id AS sessionId, role, text, state, model, endpoint,
      route_class AS routeClass, sources, answer, error, attachments, created_at AS createdAt, updated_at AS updatedAt
      FROM fraymus_os_turns WHERE session_id = ? ORDER BY created_at ASC`).all(id).map(turn => ({
      ...turn,
      sources: turn.sources ? JSON.parse(turn.sources) : [],
      attachments: turn.attachments ? JSON.parse(turn.attachments) : [],
    }));
    const tools = db.prepare(`SELECT id, session_id AS sessionId, turn_id AS turnId, tool, args, status, result, risk,
      created_at AS createdAt, updated_at AS updatedAt
      FROM fraymus_os_tool_steps WHERE session_id = ? ORDER BY created_at ASC`).all(id).map(step => ({
      ...step,
      args: step.args ? JSON.parse(step.args) : {},
      result: step.result ? JSON.parse(step.result) : null,
    }));
    const latest = [...turns].reverse().find(turn => turn.role === 'assistant');
    return { ...row, state: latest?.state || 'idle', turns, tools };
  }

  function sourcesFor(text) {
    return graph.search(text, 4);
  }

  async function proposeSkill(goal) {
    const id = randomUUID();
    const manifest = {
      id: `skill-${id.slice(0, 8)}`,
      name: goal.slice(0, 80),
      goal,
      inputs: ['text'],
      steps: ['Review this description.', 'Decide whether a person should write the skill later.'],
      implementation: null,
      tests: null,
      execution: 'blocked',
      install: 'blocked',
      note: 'MVP stores a reviewable spec only. No code is generated, executed, or installed.',
    };
    db.prepare('INSERT INTO fraymus_os_skill_proposals (id, goal, manifest, status, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(id, goal, JSON.stringify(manifest), 'review', Date.now());
    return { id, manifest, status: 'review' };
  }

  async function execute(turnId, sessionId, text, signal, mode = 'auto', agentModel = null, files = []) {
    const intent = classify(text);
    let sources = [];
    try {
      throwIfAborted(signal);
      sources = await sourcesFor(text);
      throwIfAborted(signal);
      // Attached files always go to the agent: only it holds the tools that read, absorb, restyle or animate them.
      // It is told each file's name, type, id and shelf name (never its bytes), and the reading tools are pinned.
      if (files.length) {
        if (!fleet) {
          finish(turnId, { state: 'error', sources, answer: null, error: 'Attached files need the agent runtime, which is not connected here. The files are saved; ask again once it is.', model: null, endpoint: registry.ollama.url, routeClass: registry.ollama.routeClass });
          return;
        }
        const pins = ['attachment.read', 'attachment.absorb'];
        if (files.some(f => f.kind === 'image' || f.kind === 'video')) pins.push('looks.convert', 'looks.list');
        if (files.some(isTakeFile)) pins.unshift('world.film_take');
        await runAgent(turnId, sessionId, `${text}

${attachments.describe(files)}`, signal, sources, agentModel, pins);
        return;
      }
      // The brain: anything that is not an instant lookup goes to a tool-holding fleet agent. Its real
      // tool calls are mirrored into this session, and approval-labelled tools pause for a person.
      if (fleet && mode !== 'quick' && (mode === 'agent' || ['chat', 'risky', 'propose_skill'].includes(intent.type))) {
        await runAgent(turnId, sessionId, framePastedMaterial(text), signal, sources, agentModel);
        return;
      }
      // Status and AGI questions are answered by the agent in its own words, with the measuring tool pinned into its
      // offer so it reads real numbers instead of guessing (or picking an unrelated chart). The direct readout below is
      // only for Quick mode or when no agent runtime is connected.
      const MEASURED = { health: 'system_status', agi: 'agi_progress' };
      if (fleet && mode !== 'quick' && MEASURED[intent.type] && !/\bmodels?\b/i.test(text)) {
        await runAgent(turnId, sessionId, text, signal, sources, agentModel, [MEASURED[intent.type]]);
        return;
      }
      if (intent.type === 'risky') {
        const stepId = randomUUID();
        const now = Date.now();
        insertTool.run(stepId, sessionId, turnId, intent.tool, JSON.stringify({ text }), 'awaiting_approval', null, 'approval', now, now);
        const answer = intent.tool === 'external_publish'
          ? 'That would publish, send, or spend outside this machine. I paused it for approval. Approving still will not run it: publishing is outside the F.R.A.Y.M.U.S. MVP permissions.'
          : 'Enabling a generated skill needs approval. The MVP does not execute or install generated code, so approval records the decision and leaves the skill blocked.';
        finish(turnId, { state: 'idle', sources, answer, model: null, endpoint: registry.ollama.url, routeClass: registry.ollama.routeClass });
        emit({ type: 'approval_required', sessionId, turnId, stepId, tool: intent.tool });
        return;
      }
      if (intent.type === 'health') {
        const stepId = randomUUID();
        const now = Date.now();
        insertTool.run(stepId, sessionId, turnId, 'inspect_health', '{}', 'running', null, 'routine', now, now);
        const snap = await registry.snapshot();
        throwIfAborted(signal);
        const voiceStatus = voice ? await voice.status() : null;
        // the system first; the model registry in full only when the question is about models
        const aboutModels = /\bmodels?\b/i.test(text);
        const answer = aboutModels
          ? renderHealth(snap, voiceStatus)
          : renderSystemReport(systemFacts(db, { fleet }), { models: `This PC's Ollama: ${snap.ollama.models.length} models installed, ${snap.ollama.routeClass} at ${snap.ollama.url || 'unset'}.` });
        updateTool.run('ok', JSON.stringify({ routeClass: snap.ollama.routeClass, models: snap.ollama.models.map(model => model.name) }), Date.now(), stepId);
        // no model wrote this answer: it is read from the database, and the caption should say so
        finish(turnId, { state: 'idle', sources, answer, model: aboutModels ? 'model registry (no model call)' : 'live system tables (no model call)', endpoint: snap.ollama.url, routeClass: snap.ollama.routeClass });
        return;
      }
      if (intent.type === 'agi') {
        const stepId = randomUUID();
        const now = Date.now();
        insertTool.run(stepId, sessionId, turnId, 'agi_progress', '{}', 'running', null, 'routine', now, now);
        const report = agiProgress(db);
        updateTool.run('ok', JSON.stringify({ met: report.summary.met, metOnProxy: report.summary.metOnProxy, unmet: report.summary.unmet, source: report.source }), Date.now(), stepId);
        finish(turnId, { state: 'idle', sources, answer: renderAgiProgress(report), model: 'AGI blueprint measurements (no model call)', endpoint: registry.ollama.url, routeClass: registry.ollama.routeClass });
        return;
      }
      if (intent.type === 'recall') {
        const stepId = randomUUID();
        const now = Date.now();
        insertTool.run(stepId, sessionId, turnId, 'recall_notes', JSON.stringify({ q: text }), 'running', null, 'routine', now, now);
        const found = await graph.query({ q: text.replace(/recall|remember|notes about|what do you know/ig, '').trim() || text, limit: 8 });
        throwIfAborted(signal);
        updateTool.run('ok', JSON.stringify({ count: found.matched }), Date.now(), stepId);
        const answer = found.nodes.length
          ? `I found ${found.matched} matching record${found.matched === 1 ? '' : 's'}:\n${found.nodes.map(node => `• ${node.title} (${node.kind}, ${node.sourceId})`).join('\n')}`
          : 'I looked through notes, memories, agents, workflows, and artifacts, and nothing matched that request.';
        finish(turnId, { state: 'idle', sources: found.nodes.slice(0, 4), answer, model: null, endpoint: registry.ollama.url, routeClass: registry.ollama.routeClass });
        return;
      }
      if (intent.type === 'propose_skill') {
        const stepId = randomUUID();
        const now = Date.now();
        const goal = text.replace(/.*propose (a )?skill( for| to|:)?/i, '').trim() || text;
        insertTool.run(stepId, sessionId, turnId, 'propose_skill', JSON.stringify({ goal }), 'running', null, 'routine', now, now);
        const proposal = await proposeSkill(goal);
        throwIfAborted(signal);
        updateTool.run('ok', JSON.stringify({ id: proposal.id, execution: 'blocked' }), Date.now(), stepId);
        finish(turnId, {
          state: 'idle',
          sources,
          answer: `I saved a reviewable skill spec (${proposal.id}). It has no implementation. Execution and installation stay blocked.`,
          model: null,
          endpoint: registry.ollama.url,
          routeClass: registry.ollama.routeClass,
        });
        return;
      }
      if (intent.type === 'draft') {
        const stepId = randomUUID();
        const now = Date.now();
        const topic = topicFrom(text);
        const preset = /\bscript\b/i.test(text) ? 'short-video-script' : 'research-brief';
        insertTool.run(stepId, sessionId, turnId, 'draft_creation', JSON.stringify({ preset, topic }), 'running', null, 'routine', now, now);
        throwIfAborted(signal);
        const artifact = await recipes.run(preset, { topic }, { signal });
        throwIfAborted(signal);
        updateTool.run('ok', JSON.stringify({ artifactId: artifact.id, creationRunId: artifact.creationRunId, status: artifact.status }), Date.now(), stepId);
        const title = artifact.payload?.brief?.title || artifact.topic;
        finish(turnId, {
          state: 'idle',
          sources,
          answer: `Saved ${preset.replaceAll('-', ' ')} “${title}”. Artifact ${artifact.id}. Nothing was published.`,
          model: artifact.provenance?.model || null,
          endpoint: registry.ollama.url,
          routeClass: registry.ollama.routeClass,
        });
        return;
      }

      const models = await registry.listModels();
      const model = registry.selectInstalledModel(models.models, 'reasoning');
      if (!model) {
        finish(turnId, {
          state: 'error',
          sources,
          answer: null,
          error: `No installed model is available at ${models.url || 'the configured Ollama endpoint'} (${models.routeClass}). ${models.error || 'Pull a model, or install fraynix-gpt for reasoning.'} You can still browse the second brain and save a note.`,
          model: null,
          endpoint: models.url,
          routeClass: models.routeClass,
        });
        return;
      }
      throwIfAborted(signal);
      const recalled = sources.slice(0, 3).map(source => `- ${source.id}: ${source.title} — ${source.summary}`).join('\n');
      const reply = await registry.chat({
        model,
        signal,
        messages: [
          { role: 'system', content: 'You are F.R.A.Y.M.U.S., the local command surface for Chandra. Do not claim to be any other assistant. Use the recalled sources when they apply and mention their ids. If you do not know, say so. Do not claim that a tool ran.' },
          { role: 'user', content: recalled ? `Recalled sources:\n${recalled}\n\nRequest: ${text}` : text },
        ],
      });
      throwIfAborted(signal);
      const answer = String(reply.text || '').trim();
      if (!answer) {
        finish(turnId, {
          state: 'error', sources, answer: null, model, endpoint: reply.endpoint, routeClass: reply.routeClass,
          error: `${model} returned an empty response.`,
        });
        return;
      }
      finish(turnId, { state: 'idle', sources, answer, model, endpoint: reply.endpoint, routeClass: reply.routeClass });
    } catch (error) {
      if (isAbort(error, signal)) {
        db.prepare(`UPDATE fraymus_os_tool_steps SET status = 'cancelled', updated_at = ? WHERE turn_id = ? AND status = 'running'`).run(Date.now(), turnId);
        finish(turnId, { state: 'cancelled', sources, answer: null, error: 'Cancelled. No further action was run.', model: null, endpoint: registry.ollama.url, routeClass: registry.ollama.routeClass });
        return;
      }
      console.error('fraymus-os command:', error.message);
      db.prepare(`UPDATE fraymus_os_tool_steps SET status = 'error', result = ?, updated_at = ? WHERE turn_id = ? AND status = 'running'`)
        .run(JSON.stringify({ error: error.message }), Date.now(), turnId);
      const artifact = error.artifact || null;
      finish(turnId, {
        state: 'error',
        sources,
        answer: artifact ? `The creation stage failed and the attempt was saved as ${artifact.id}.` : null,
        error: error.message,
        model: null,
        endpoint: registry.ollama.url,
        routeClass: registry.ollama.routeClass,
      });
    } finally {
      controllers.delete(turnId);
    }
  }

  function finish(turnId, fields) {
    updateTurn.run(
      fields.state,
      fields.model || null,
      fields.endpoint || null,
      fields.routeClass || null,
      JSON.stringify(fields.sources || []),
      fields.answer || null,
      fields.error || null,
      Date.now(),
      turnId,
    );
    const turn = db.prepare('SELECT session_id FROM fraymus_os_turns WHERE id = ?').get(turnId);
    if (turn) touchSession.run(Date.now(), turn.session_id);
    emit({ type: 'turn', turnId, state: fields.state });
  }

  function start({ text, sessionId, mode, model, attachments: attachmentIds }) {
    let files = attachments && attachmentIds?.length ? attachments.resolve(attachmentIds) : [];
    if (attachmentIds?.length && !attachments) { const error = new Error('attachments are not available on this server'); error.status = 400; throw error; }
    let clean = String(text || '').trim() || (files.length ? 'Look at the attached file(s) and tell me what they are.' : '');
    // A long paste is not refused: it becomes a text attachment the agent reads with attachment.read,
    // and the command keeps the opening so the person (and the agent) can see what it is.
    if (clean.length > MAX_COMMAND_CHARS && attachments && files.length < ATTACHMENT_LIMITS.maxFiles) {
      const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
      const row = attachments.save({ buffer: Buffer.from(clean, 'utf8'), name: `pasted-text-${stamp}.txt` });
      files = files.concat(row);
      clean = `${clean.slice(0, PASTE_PREVIEW_CHARS).trimEnd()}…

[The full text I pasted, ${clean.length.toLocaleString('en-US')} characters, is attached as ${row.name}. Read all of it before answering.]`;
    }
    if (!clean) {
      const error = new Error('text is required');
      error.status = 400;
      throw error;
    }
    if (clean.length > MAX_COMMAND_CHARS) {
      const error = new Error(`text is too long (max ${MAX_COMMAND_CHARS} characters, and no place to attach the rest)`);
      error.status = 400;
      throw error;
    }
    const now = Date.now();
    let sid = sessionId;
    if (sid) {
      const existing = db.prepare('SELECT id FROM fraymus_os_sessions WHERE id = ?').get(sid);
      if (!existing) {
        const error = new Error('session not found');
        error.status = 404;
        throw error;
      }
      touchSession.run(now, sid);
    } else {
      sid = randomUUID();
      insertSession.run(sid, now, now);
    }
    const userTurn = randomUUID();
    const assistantTurn = randomUUID();
    insertTurn.run(userTurn, sid, 'user', clean, 'idle', null, null, null, null, null, null, now, now);
    if (files.length) db.prepare('UPDATE fraymus_os_turns SET attachments = ? WHERE id = ?')
      .run(JSON.stringify(files.map(f => ({ id: f.id, name: f.name, kind: f.kind, bytes: f.bytes, shelfFile: f.shelfFile || null }))), userTurn);
    insertTurn.run(assistantTurn, sid, 'assistant', '', 'thinking', null, null, null, '[]', null, null, now + 1, now + 1);
    const controller = new AbortController();
    controllers.set(assistantTurn, controller);
    emit({ type: 'state', sessionId: sid, turnId: assistantTurn, state: 'thinking' });
    execute(assistantTurn, sid, clean, controller.signal, ['agent', 'quick'].includes(mode) ? mode : 'auto', model, files).catch(error => {
      console.error('fraymus-os command escaped:', error.message);
    });
    return { sessionId: sid, turnId: assistantTurn, state: 'thinking' };
  }

  function cancel(turnId) {
    const controller = controllers.get(turnId);
    if (!controller) {
      const turn = db.prepare('SELECT state FROM fraymus_os_turns WHERE id = ?').get(turnId);
      if (!turn) {
        const error = new Error('run not found');
        error.status = 404;
        throw error;
      }
      return { cancelled: false, state: turn.state, reason: 'not_running' };
    }
    controller.abort();
    return { cancelled: true, turnId };
  }

  function decide(stepId, decision, { by = 'local', auth = null, confirmAmount = null, confirmCurrency = null } = {}) {
    const step = db.prepare('SELECT id, tool, status FROM fraymus_os_tool_steps WHERE id = ?').get(stepId);
    if (!step) {
      const error = new Error('approval not found');
      error.status = 404;
      throw error;
    }
    if (step.status !== 'awaiting_approval') {
      const error = new Error(`This step is already ${step.status}`);
      error.status = 409;
      throw error;
    }
    const agentApproval = agentApprovalFor(stepId);
    if (agentApproval) return decideAgentApproval(stepId, agentApproval, decision, { by, auth, confirmAmount, confirmCurrency });
    if (decision === 'deny') {
      updateTool.run('denied', JSON.stringify({ executed: false, decidedBy: by }), Date.now(), stepId);
      return { id: stepId, status: 'denied', executed: false, decidedBy: by };
    }
    if (decision !== 'approve') {
      const error = new Error('decision must be approve or deny');
      error.status = 400;
      throw error;
    }
    const reason = step.tool === 'enable_generated_skill'
      ? 'Execution and installation of generated skills are blocked in this MVP. Nothing was installed.'
      : 'Publishing, sending, and spending are outside the F.R.A.Y.M.U.S. MVP permission set. Nothing was sent.';
    updateTool.run('blocked', JSON.stringify({ executed: false, reason, decidedBy: by }), Date.now(), stepId);
    return { id: stepId, status: 'blocked', executed: false, reason, decidedBy: by };
  }

  return { start, cancel, decide, session, suggest: SUGGESTED_PROMPTS, classify, proposeSkill, brain, deck: CAPABILITY_DECK, agentId: AGENT_ID };
}

function renderHealth(snap, voice) {
  const names = snap.ollama.models.map(model => model.name);
  const lines = [
    `Ollama endpoint ${snap.ollama.url || 'unset'} is ${snap.ollama.routeClass}.`,
    names.length ? `Installed models: ${names.join(', ')}.` : 'No models are installed at that endpoint.',
    snap.ollama.reasoningInstalled
      ? `Reasoning will use ${snap.ollama.selectedReasoning}.`
      : 'Preferred reasoning model fraynix-gpt is not installed. A chat will use another installed model if one exists.',
    voice?.voiceStudio?.configured
      ? `VoiceStudio is configured at ${voice.voiceStudio.url} (${voice.voiceStudio.routeClass}) with voice ${voice.voiceId}.`
      : 'VoiceStudio is not configured. Set FRAYMUS_VOICESTUDIO_URL to enable vaughn-one or overlord.',
    voice?.piper?.available ? 'Piper is available as the local speech fallback.' : 'Piper is not available on this machine.',
    snap.policy.label + '.',
  ];
  if (snap.ollama.error) lines.push(snap.ollama.error);
  return lines.join('\n');
}
