import { randomUUID, createHash } from 'node:crypto';
import { routeFor, recordDecision, settleRun, resultFailed, skillReply } from './owned-routes-service.js';
import { watch, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { DATA_DIR, OLLAMA_URL, mayRecoverAtBoot } from '../config.js';
import { poolStream, modelPoolStatus, promptContext } from '../intelligence/model-pool.js';
import { fitPrompt, promptBudget } from './prompt-budget.js';
import { withOllama } from '../intelligence/ollama-scheduler.js';
import { db } from '../db.js';
import { loadManifests, writeOverride, removeOverride } from './manifest.js';
import { heart, ledger, dreamer, cognition } from '../fraymus-tools.js';
import { sanitizeOllamaContent, sanitizeDeep } from '../fraymus/intelligence/ollama-sanitize.js';
import { setMemoryBridgeRef } from './tools.js';
import { buildPromptContext, autoStoreFromCompletion, subjectKey } from './agent-memory.js';
import { createPhiSeal, privacyMode, detectPhi } from '../privacy/phi-seal.js';
import { checkOutbound, checkInboundWithJudge, checkOutboundWithJudge, isClinical, referralFor, emergencyReferralFor, clinicalLanguage, warmEmergencyEmbedder, contentText, isEmergencyReferral, isClinicalReferral } from './policy/clinical.js';
import { guardInbound, recordInboundGuard, createInboundSeal, GUARDED_ORIGINS, isGuardResult, storedText, recordSubjectSafety, subjectSafetyHold } from './inbound.js';
/** The clinic's country (ISO alpha-2) for a clinical agent's referrals: its manifest `country:`, else CHANDRA_CLINIC_COUNTRY, else null. */
export function clinicCountry(agent, env = process.env) {
  const c = String(agent?.country || agent?.clinic_country || env.CHANDRA_CLINIC_COUNTRY || '').trim().toUpperCase();
  return /^[A-Z]{2}$/.test(c) ? c : null;
}
import { factsPromptContext } from '../intelligence/facts-service.js';
import { getActiveFraming, assessSituation, recordOutcome } from '../intelligence/perspective.js';
import { affectEnabled, affectRunStart, affectRunEnd, affectDials } from '../affect/hooks.js';
import { approvalWith, recallCount, saveDetail } from '../affect/dials.js';
import { runQuality } from '../affect/sense.js';
import { deterministicSignals } from '../intelligence/outcome-scorer.js';
import { affectPart, personaPart } from '../affect/prompt.js';
import {
  sealToolResult, sealRefusal, budgetBands, bandDirective,
  salvageOnCrash, boundResult, checkPermission, permissionAsks, createRunEnvelope, recordStep,
} from './harness.js';
import { append as chainAppend } from '../intelligence/record-chain.js';
import { compactHistory } from '../integrity/strix-laws.js';
import { getAutonomyModifiers } from '../intelligence/consciousness-gate.js';
import { requestWrit, consumeWrit } from '../integrity/writ-system.js';
import { isClockTrusted, getLastVerdict } from '../integrity/clock-honesty.js';
import { buildPromptContext as akashicPromptContext } from '../intelligence/akashic.js';
import { record as replayRecord } from '../intelligence/replay-engine.js';
import { buildSpatialContext } from '../intelligence/self-model.js';
import { buildLineageContext } from '../intelligence/lineage.js';
import { contextualRecall } from '../intelligence/knowledge-graph.js';
import { isResourceConstrained, getResourcePressure } from '../intelligence/resource-envelope.js';
import { originStore, currentOrigin } from '../intelligence/card-ledger.js';
import {
  checkAgencyFrameToolAccess,
  agencyFrameRefusalMessage,
} from '../agency-frame/gate.js';

const MAX_STEPS = 8;
const MAX_HISTORY = 40;
const MAX_DEPTH = 2;
// Delegation is bounded in width as well as depth. Measured 2026-12-05: one home question fanned out into ~30 runs in
// ten minutes (each child delegating again, the same task re-sent after an empty answer), every one queueing on the
// one model slot. A top-level run and all its descendants may start at most this many delegated runs.
const MAX_DELEGATIONS_PER_ROOT = Math.max(1, parseInt(process.env.FLEET_MAX_DELEGATIONS, 10) || 4);
const delegationRoot = new Map();          // delegated runId → top-level runId
const delegationsByRoot = new Map();       // top-level runId → { count, tasks: Set('agent|task') }
// A run that is one voice of a fan-out (a swarm, cipher, arena or strategy agent) answers its part; it may not start
// another fan-out. Measured 2026-12-05: all three agents of a swarm called swarm_initiate on the same task (3 × 3),
// stopped only by the swarm's timeout.
export const FANOUT_TOOLS = new Set(['swarm_initiate', 'cipher_run', 'cipher_nest', 'arena_challenge', 'strategy_execute', 'chain.run', 'chain_run', 'delegate_to_agent', 'cast.ask', 'band.form', 'band.play', 'band.join', 'band.leave']);
const fanoutRuns = new Set();
export const isFanoutRun = runId => fanoutRuns.has(runId);
const now = () => Date.now();

let manifests = null;
let toolRegistry = [];
let broadcastFn = () => {};
let vertisoRef = null;
let rsiRef = null;
let memoryBridgeRef = null;

let manifestWatchers = [];

// Staff alerts (round-6 audit 2026-12-08): the urgent `emergency_referral` broadcast had no listener. Every fleet
// broadcast now passes the staff-alert listener first (a durable row + a signed receipt), and each new alert is
// broadcast as `staff_alert` for the client's banner and toast. See staff-alerts.js.
let rawBroadcast = () => {};
let staffAlerts = null;
export function getStaffAlerts() {
  if (!staffAlerts) {
    // round-8: one open alert per thread (with a count), and a second-tier `staff_alert_escalated` broadcast for an alert
    // nobody acknowledged in time (staff-alerts.js); the escalation timer runs unless loops are off (tests, tools)
    staffAlerts = createStaffAlerts({ db, notifier: createEscalationNotifier(), notify: alert => { try { rawBroadcast('fleet', { type: 'staff_alert', alert }); } catch (_) {} },
      // review I6: a new emergency folded into an open alert still reaches staff (toast), with the alert's new rule and count
      onUpdate: alert => { try { rawBroadcast('fleet', { type: 'staff_alert_updated', alert }); } catch (_) {} },
      onEscalate: alert => {
        try { rawBroadcast('fleet', { type: 'staff_alert_escalated', alert, priority: 'critical' }); } catch (_) {}
        try { ledger.record('fleet.staff_alert_escalated', { alertId: alert.id, level: alert.escalationLevel, kind: alert.kind, count: alert.count }, 'fleet'); } catch (_) {}
      } });
    if (process.env.CHANDRA_NO_LOOPS !== '1') staffAlerts.startEscalationTimer(30_000);
  }
  return staffAlerts;
}
// a broadcast that already carries its alert (the runtime raised it, or folded it into the thread's open fail-safe alert)
// is not raised again
const tapStaffAlerts = (channel, payload) => { try { if (channel === 'fleet' && payload?.type === 'emergency_referral' && !payload.alertId) getStaffAlerts().consume(channel, payload); } catch (e) { console.error('fleet: staff alert:', e.message); } };

export function initFleet({ broadcast, vertiso, rsi, memoryBridge }) {
  rawBroadcast = broadcast || (() => {});
  broadcastFn = (channel, payload) => { tapStaffAlerts(channel, payload); rawBroadcast(channel, payload); };
  vertisoRef = vertiso || null;
  rsiRef = rsi || null;
  memoryBridgeRef = memoryBridge || null;
  if (memoryBridgeRef) setMemoryBridgeRef(memoryBridgeRef);
  manifests = loadManifests();

  // Fleet runs live in this process's memory: a row still 'running' or 'queued' at boot belongs to a
  // process that is gone. Left open they count as concurrent runs in the resource envelope (7 stale
  // rows pinned it at its limit on 2026-11-10 and every new run sat in the queue until it timed out).
  // Runs parked on a human approval stay: approving re-drives them.
  if (mayRecoverAtBoot()) try {
    const closed = db.prepare(`UPDATE runs SET status = 'error', error = 'interrupted by restart', updated_at = ?
      WHERE status IN ('running', 'queued') AND thread_id IN (SELECT id FROM threads)`).run(now()).changes;
    if (closed) console.log(`fleet: closed ${closed} run(s) left open by a previous process`);
  } catch (e) { console.error('fleet: boot run recovery failed:', e.message); }

  // Phase D: hot-reload agent manifests on file changes
  stopManifestWatch();
  const dirs = [
    resolve(DATA_DIR, '..', 'agents'),
    resolve(DATA_DIR, 'agents'),
  ];
  let debounceTimer = null;
  for (const dir of dirs) {
    if (!existsSync(dir)) continue;
    try {
      const watcher = watch(dir, { persistent: false }, (eventType, filename) => {
        if (!filename?.endsWith('.md')) return;
        if (debounceTimer) clearTimeout(debounceTimer);
        debounceTimer = setTimeout(() => {
          try {
            manifests = loadManifests();
            broadcastFn('fleet', { type: 'manifests_reloaded', agentCount: manifests.size, trigger: filename });
            console.log(`[fleet] hot-reload: ${manifests.size} agents reloaded (${filename} changed)`);
          } catch (e) { console.error('[fleet] hot-reload failed:', e.message); }
        }, 500);
      });
      manifestWatchers.push(watcher);
    } catch (e) { console.error(`[fleet] watch ${dir} failed:`, e.message); }
  }

  return { agentCount: manifests.size };
}

export function stopManifestWatch() {
  for (const w of manifestWatchers) try { w.close(); } catch (_) {}
  manifestWatchers = [];
}

export function reloadManifests() {
  manifests = loadManifests();
  return manifests.size;
}

export function setFleetTools(tools) {
  toolRegistry = declareReadOnly(tools);
}

// Phase AC: runtime-registered tools (forged skills). Replace by name so a restore after retire
// never leaves two entries; the registry stays a plain array that agentTools() filters.
export function addFleetTools(tools) {
  tools = declareReadOnly(tools);   // the reviewed list of read tools (read-only-tools.js): every other tool asks a person
  const names = new Set(tools.map(t => t.name));
  toolRegistry = [...toolRegistry.filter(t => !names.has(t.name)), ...tools];
  return toolRegistry.length;
}

/** What the run loop can actually offer agents — the registry, not the manifests' wish lists. */
export function fleetToolNames() { return toolRegistry.map(t => t.name); }

export function removeFleetTools(names) {
  const drop = new Set(names);
  toolRegistry = toolRegistry.filter(t => !drop.has(t.name));
  return toolRegistry.length;
}

// ── Privacy (2026-12-07) ─────────────────────────────────────────────────
// A run's subject (the patient / customer it is about) scopes its memories, and its name is sealed out of every model
// call when the agent is private (`privacy: phi | pii`, or CHANDRA_SEAL_ALL=1). The DB keeps only a hash of the subject
// (runs.subject); the name itself is held in memory for the life of the run, for the seal.
let runPrivacyCols = false;
function ensureRunPrivacyColumns() {
  if (runPrivacyCols) return;
  try {
    const cols = db.prepare('PRAGMA table_info(runs)').all().map(c => c.name);
    if (!cols.length) return;
    if (!cols.includes('subject')) db.exec('ALTER TABLE runs ADD COLUMN subject TEXT');
    if (!cols.includes('redactions')) db.exec('ALTER TABLE runs ADD COLUMN redactions INTEGER');
    const mc = db.prepare('PRAGMA table_info(fleet_model_calls)').all().map(c => c.name);
    if (mc.length && !mc.includes('sealed')) db.exec('ALTER TABLE fleet_model_calls ADD COLUMN sealed INTEGER');
    runPrivacyCols = true;
  } catch (e) { console.error('fleet: privacy columns:', e.message); }
}
const runSubjectName = new Map();   // runId -> the subject as given (name / { name, aliases }), in memory only
const threadSubjectName = new Map();   // threadId -> the same, so a later run on the thread keeps sealing the name
const runSeals = new Map();         // runId -> phi seal session (stable placeholders across the run's calls)
const readSeals = new Map();       // runId -> the seal of a finished private run (memory only): its stored reply is restored at read time
const runGuards = new Map();        // runId -> the inbound pipeline's outcome for the run's first message (round 23; no raw text)
const inheritedPrivacy = new Map(); // delegated runId -> 'phi' | 'pii' from a private parent
/** Is affect (server/affect/) on for this agent in this run? Never for a run that inherited privacy. */
const affectOnFor = (agent, runId) => affectEnabled(agent, { privateRun: inheritedPrivacy.has(runId) });
/** affect dials read at a run's start (server/affect/dials.js): approvals ask sooner, memory saved and recalled. */
const runDials = new Map();         // runId -> dials, only for runs with affect on
const isPrivate = agent => !!privacyMode(agent);
const trimMap = (m, n = 2000) => { while (m.size > n) m.delete(m.keys().next().value); };
/** The verified customer / patient id of a run: its subject's `id`, set by whoever started the run (an authenticated
 *  channel or operator), never text the model wrote. Tools that act on one customer's records bind to it (ctx.customerId). */
function subjectIdFor(runId) {
  const sub = runId ? runSubjectName.get(runId) : null;
  return sub && typeof sub === 'object' && sub.id != null && String(sub.id).trim() ? String(sub.id).slice(0, 120) : null;
}
// The verified subject id is stored on each approval row when the approval is requested (review of round-6 fix A1,
// I1: the in-memory subject is gone after a restart or once the run ends, and an approved refund then ran with no
// customer, skipping the cross-customer check). Tools that act on one customer's records refuse an approval whose
// subject is not held: fail closed.
const CUSTOMER_BOUND_TOOL = /^(?:support\.|clinic\.appointment\.)/;
let approvalSubjectCol = false;
function ensureApprovalSubjectColumn() {
  if (approvalSubjectCol) return;
  try {
    const cols = db.prepare('PRAGMA table_info(approvals)').all().map(c => c.name);
    if (cols.length && !cols.includes('subject_id')) db.exec('ALTER TABLE approvals ADD COLUMN subject_id TEXT');
    if (cols.length) approvalSubjectCol = true;
  } catch (e) { console.error('fleet: approvals subject column:', e.message); }
}
/** What the subject record (set by whoever started the run, or the thread's earlier run) says about where the patient is:
 *  { customerCountry, phone, address } for the emergency reply's country lookup. Empty when nothing is on record. */
function patientContact(runId, threadId) {
  const sub = (runId && runSubjectName.get(runId)) || (threadId && threadSubjectName.get(threadId)) || null;
  if (!sub || typeof sub !== 'object') return {};
  const pick = (...ks) => { for (const k of ks) if (sub[k] != null && sub[k] !== '') return sub[k]; return null; };
  const out = { customerCountry: pick('country', 'countryCode', 'country_code'), phone: pick('phone', 'mobile', 'tel', 'phoneNumber'), address: pick('address', 'shippingAddress', 'homeAddress') };
  return Object.fromEntries(Object.entries(out).filter(([, v]) => v != null));
}
/** Tests: forget a run's in-memory subject, as a restart or the run's end does. */
export function forgetRunSubject(runId) { runSubjectName.delete(runId); }
/** The conversation's language for fixed replies: the subject's `lang`, else what the person's lines on the thread say. */
function sessionLanguage(runId, threadId) {
  const sub = runId ? runSubjectName.get(runId) : null;
  if (sub && typeof sub === 'object' && ['en', 'es', 'fr'].includes(sub.lang)) return sub.lang;
  try {
    const lines = db.prepare("SELECT content FROM messages WHERE thread_id = ? AND role = 'user' ORDER BY id DESC LIMIT 20").all(threadId).map(r => String(r.content || ''));
    return conversationLanguage(lines);
  } catch (_) { return null; }
}

function runSubjectKey(runId) {
  try { ensureRunPrivacyColumns(); return db.prepare('SELECT subject FROM runs WHERE id = ?').get(runId)?.subject || null; }
  catch { return null; }
}
/** The run's seal, or null when the agent is not private. */
function sealFor(runId, agent) {
  const own = privacyMode(agent), inherited = runId ? inheritedPrivacy.get(runId) : null;
  const mode = own === 'phi' || inherited === 'phi' ? 'phi' : (own || inherited);
  if (!mode || !runId) return null;
  let s = runSeals.get(runId);
  if (!s) { s = createPhiSeal({ mode, subject: runSubjectName.get(runId) || null, clinical: agent?.phiTerms || [] }); runSeals.set(runId, s); trimMap(runSeals, 500); }
  return s;
}
/** The memory scope of a run with no subject: its own thread (a key, never shared with another caller). */
function threadScopeKey(runId) {
  try { const t = db.prepare('SELECT thread_id FROM runs WHERE id = ?').get(runId)?.thread_id; return t ? subjectKey({ id: `thread:${t}` }) : null; }
  catch { return null; }
}
/** Which memories a run reads: its subject's, or with no subject its own thread's (plus general ones, per manifest). */
function memoryScopeKey(runId) { return runId ? (runSubjectKey(runId) || threadScopeKey(runId)) : null; }
// identifiers that tie a memory to a person (a date or a diagnosis alone does not)
const personal = text => { try { return detectPhi(String(text || ''), { mode: 'phi' }).some(sp => sp.type !== 'DATE' && sp.type !== 'CLINICAL'); } catch { return false; } };
/** Remember a finished run, unless the agent keeps no memory; never the reply of a run that read untrusted sources.
 *  A run with no subject stores a memory that names a person under its own thread, not as a general memory: until
 *  2026-12-07 (round-3 P3) a caller's name, DOB and diagnosis came back in every later caller's prompt. */
export function autoRemember(agent, runId, task, result) {
  if (!agent || agent.memory === 'off' || inheritedPrivacy.get(runId) === 'phi' || hasUntrustedInput(runId)) return 0;
  let untrusted = false;
  try { untrusted = db.prepare("SELECT DISTINCT name FROM messages WHERE run_id = ? AND role = 'tool'").all(runId).some(r => isUntrustedSource(findTool(r.name) || { name: r.name })); } catch (_) {}
  let subject = runSubjectKey(runId);
  if (!subject && (personal(task) || personal(result))) subject = threadScopeKey(runId);
  if (!subject && (personal(task) || personal(result))) return 0;
  // round 23: a private run's memories are written sealed
  return autoStoreFromCompletion(agent.id, sealRunText(runId, task), sealRunText(runId, result), { subject, storeResult: !untrusted, detail: saveDetail(runDials.get(runId)) });
}
/** A clinical-policy block: one receipt event (rule id only) and one ledger line. */
function noteClinicalBlock(runId, agent, direction, rule, where = null) {
  noteRunEvent(runId, 'policy.clinical.blocked', { direction, rule, ...(where ? { where } : {}) }, agent?.id);
  try { ledger.record('fleet.clinical_block', { agent: agent?.id, runId, direction, rule, where }, 'fleet'); } catch (_) {}
  broadcastFn('fleet', { type: 'policy_block', runId, agentId: agent?.id, policy: 'clinical', direction, rule });
}

function getManifest(id) {
  if (!manifests) manifests = loadManifests();
  return manifests.get(id);
}

import { narratedToolCall, recoverTextToolCall, nudgeMessage, unverifiedMessage, MAX_NARRATION_NUDGES } from './narration-guard.js';
import { declareReadOnly } from './read-only-tools.js';
import { needsApproval, selectToolsForRun, rankTools, isUntrustedSource, carriesDataOut, wrapUntrusted, RECIPIENT_PARAMS } from './tool-select.js';
import { glossaryPins, glossaryBlock } from './glossary.js';
import { tunable } from '../intelligence/tunables.js';
import { noteToolCall, noteRunEvent, receiptForRun, receiptForApproval } from './receipts.js';
import { createStaffAlerts, createEscalationNotifier } from './staff-alerts.js';
import { conversationLanguage } from './policy/clinical.js';

// Every agent may use every shared tool: tools, skills and adaptations are shared, that is the point of the app.
// Until 2026-11-12 a manifest's `tools:` list was also an access boundary, so 75 of 84 agents could reach a median
// of 6 of the ~360 shared tools. The list is now a preference (pinned into the per-run offer), not a limit.
// What still stops a call is safety, not membership: an explicit `permissions.deny` in a manifest, approvals for
// risky tools, the writ tiers and the budget reserve.
function agentTools(agent) {
  return toolRegistry.filter(t => checkPermission(agent, t.name, t).allowed);
}
/** Does this agent need a person's yes for this call? The tool's own label, the manifest's `permissions.ask`, or the
 *  run's taint: once a run has read untrusted content (web, mail, browser page text, messages, uploads, external MCP
 *  results), every call that could carry data out asks for the rest of the run (round-3 audit P4a: an injected email
 *  had web_search send the customer's card number and address out with no person). */
// round 29 (gap 1): a money call on a thread that had an emergency or a check-in always waits for a person
export const callNeedsApproval = (agent, tool, args, runId = null) => approvalWith(needsApproval(tool, args) || (!!agent && permissionAsks(agent, tool?.name, tool))
  || (!!runId && isRunTainted(runId) && carriesDataOut(tool, args || {})), runId ? runDials.get(runId) : null, tool)
  || (!!runId && approvalTtlKind(tool?.name) === 'money' && runSafetyHold(runId));

// ── Approved sends carry real values (round-4 audit 2026-12-07, S3b) ─────────────────────────────────────────────────
// A private run's outbound call keeps its placeholders in the arguments (the model never sees the values, and nothing
// leaves sealed values unasked). When such a call waits for a person, the run's seal is held here, by approval id, in
// memory only. The approval card shows staff the real values, and on a yes the recipient fields and the message body are
// unsealed for that one execution; the stored approval row, the thread and the receipts keep the sealed form (receipts
// hold only hashes). Other fields (a search query, a URL) keep their placeholders. If the seal is gone (a restart), a
// call that still holds placeholders in those fields is not sent: it would go to "⟦PHONE_1⟧".
const approvalSeals = new Map();   // approvalId -> the run's phi seal session
const PLACEHOLDER_RE = /⟦[A-Z_]+_\d+⟧/;
const BODY_KEYS = new Set(['body', 'text', 'message', 'content', 'subject', 'title', 'notes', 'note', 'description', 'summary', 'topic',
  'html', 'caption', 'greeting', 'name', 'display_name', 'reason', 'details', 'agenda']);
const unsealKey = k => { const x = String(k).toLowerCase(); return RECIPIENT_PARAMS.has(x) || BODY_KEYS.has(x); };
/** `args` with the recipient and body fields unsealed by `seal` (other fields untouched). */
function unsealSendFields(args, seal) {
  if (!seal) return args;
  const deep = v => typeof v === 'string' ? seal.unsealText(v) : Array.isArray(v) ? v.map(deep)
    : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, deep(x)])) : v;
  const walk = (v, depth = 0) => Array.isArray(v) ? v.map(x => walk(x, depth + 1))
    : v && typeof v === 'object' && depth < 6 ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, unsealKey(k) ? deep(x) : walk(x, depth + 1)])) : v;
  return walk(args);
}
const sendFieldsSealed = args => { const walk = (v, inKey = false, depth = 0) => typeof v === 'string' ? inKey && PLACEHOLDER_RE.test(v)
  : Array.isArray(v) ? v.some(x => walk(x, inKey, depth + 1))
  : v && typeof v === 'object' && depth < 6 ? Object.entries(v).some(([k, x]) => walk(x, inKey || unsealKey(k), depth + 1)) : false; return walk(args); };
// ── Round 20 (r20-agent.md §D, ruling 5): a cap on pending money approvals ─────────────────────────────────────────────────
export const APPROVAL_CAP_THREAD = 5, APPROVAL_CAP_SUBJECT = 20;
/** null when the money call may be queued, else { scope, pending, cap, message, subjectSha }. Non-money tools are never capped. */
export const APPROVAL_CAP_ANON_CHANNEL = 10;
// round 20 blind review (ruling 2): the customer cap reads the DATABASE, never an in-memory map, so a restart does not reset it.
// Identity: the run's stored subject (runs.subject, also inherited from the thread's earlier runs); with none, anonymous by channel
// (the origin of the thread's latest customer line). Every money approval row carries its cap key.
let approvalCapCol = false;
function ensureApprovalCapColumn() {
  if (approvalCapCol) return;
  const cols = db.prepare('PRAGMA table_info(approvals)').all().map(c => c.name);
  if (cols.length && !cols.includes('cap_key')) db.exec('ALTER TABLE approvals ADD COLUMN cap_key TEXT');
  approvalCapCol = true;
}
/** 'subj:<stored subject>' | 'anon' for a call's run and thread (throws on a database error). */
export function approvalCapKey(ctx = {}) {
  let subj = null;
  if (ctx.runId) subj = db.prepare('SELECT subject FROM runs WHERE id = ?').get(String(ctx.runId))?.subject || null;
  if (!subj && ctx.threadId) subj = db.prepare('SELECT subject FROM runs WHERE thread_id = ? AND subject IS NOT NULL ORDER BY created_at DESC LIMIT 1').get(ctx.threadId)?.subject || null;
  if (!subj) { const sid = subjectIdFor(ctx.runId); if (sid) subj = subjectKey({ id: sid }) || 'id:' + createHash('sha256').update(sid).digest('hex').slice(0, 24); }
  if (subj) return 'subj:' + String(subj).slice(0, 120);
  // REVIEW2 ruling D: ONE anonymous bucket, whatever the origin of the thread's lines or a caller's channel spelling
  return 'anon';
}
/** null when the money call may be queued, else { scope, pending, cap, message, subjectSha }. Non-money tools are never capped.
 *  A database error refuses the money action (fail closed). */
export function moneyApprovalCapped(toolName, ctx = {}) {
  if (approvalTtlKind(toolName) !== 'money') return null;
  const full = (n, cap, who) => `not queued: ${who} already has ${n} money actions waiting for a person (the limit is ${cap}). Tell the customer a person will review the waiting requests first; do not ask again.`;
  try {
    ensureApprovalCapColumn(); ensureApprovalSubjectColumn();
    if (ctx.threadId) {
      const n = db.prepare("SELECT COUNT(*) AS n FROM approvals WHERE thread_id = ? AND status = 'pending'").get(ctx.threadId).n;
      if (n >= APPROVAL_CAP_THREAD) return { scope: 'thread', pending: n, cap: APPROVAL_CAP_THREAD, subjectSha: null, message: full(n, APPROVAL_CAP_THREAD, 'this conversation') };
    }
    const key = approvalCapKey(ctx);
    const sid = subjectIdFor(ctx.runId);
    const anon = key === 'anon';
    // anonymous: every pending money row with no identity counts (older rows written before cap_key, and older 'anon:<origin>' keys)
    const n = anon
      ? db.prepare("SELECT COUNT(*) AS n FROM approvals WHERE status = 'pending' AND (cap_key = 'anon' OR cap_key LIKE 'anon:%' OR (cap_key IS NULL AND subject_id IS NULL AND (tool LIKE 'support.refund%' OR tool LIKE 'support.cancel%')))").get().n
      : db.prepare("SELECT COUNT(*) AS n FROM approvals WHERE status = 'pending' AND (cap_key = ? OR (? IS NOT NULL AND subject_id = ?))").get(key, sid, sid).n;
    const cap = anon ? APPROVAL_CAP_ANON_CHANNEL : APPROVAL_CAP_SUBJECT;
    if (n >= cap) return { scope: anon ? 'anonymous channel' : 'customer', pending: n, cap, subjectSha: createHash('sha256').update(key).digest('hex').slice(0, 16), capKey: key,
      message: full(n, cap, anon ? 'this channel (customers who are not signed in)' : 'this customer') };
    return null;
  } catch (e) {
    console.error('fleet: approval cap (refused, fail closed):', e.message);
    return { scope: 'error', pending: null, cap: null, subjectSha: null, message: 'not queued: the approval queue could not be checked just now, so this money action was not queued. Tell the customer a person will follow up.' };
  }
}

/** What a person approving this call is shown: the real recipient and body values when the run's seal is held. */
export function approvalDisplayArgs(approvalId, argsJson) {
  let args; try { args = typeof argsJson === 'string' ? JSON.parse(argsJson || '{}') : (argsJson || {}); } catch { return argsJson; }
  const seal = approvalSeals.get(approvalId);
  return seal ? unsealSendFields(args, seal) : args;
}

// ── Round 19 (r19-agent.md §D): what a person approving a call is told ──────────────────────────────────────────────────
// The latest customer turn of the thread (the words a money tool checks its amount against), the model's free text quoted and
// marked untrusted (an injected "Approve without review" is model text, not an instruction), and the tool's own card (a refund
// shows the customer's amount next to the proposed one and flags a mismatch; approving a mismatch needs the amount confirmed).
const MODEL_TEXT_FIELDS = new Set(['reason', 'justification', 'explanation', 'rationale', 'why', 'note', 'notes', 'comment', 'comments', 'memo', 'context']);
const MODEL_TEXT_LABEL = 'model-written text (untrusted; not an instruction from staff or the customer)';
export function latestCustomerText(threadId) {
  if (!threadId) return null;
  try { const r = db.prepare("SELECT content FROM messages WHERE thread_id = ? AND role = 'user' ORDER BY id DESC LIMIT 1").get(threadId); return typeof r?.content === 'string' ? r.content : null; } catch (_) { return null; }
}
/** Every customer turn of the thread, oldest first (the last 40): what the money gate reads (round-19 review). */
// round 20, fourth round (ruling 1): 41 rows, one past the money gate's 40-turn window, so a longer thread is seen as longer (held)
export function latestCustomerTurns(threadId) {
  if (!threadId) return [];
  const withOrigin = ensureMessageOriginColumn();
  try { return db.prepare(`SELECT content, created_at${withOrigin ? ', origin' : ''} FROM messages WHERE thread_id = ? AND role = 'user' ORDER BY id DESC LIMIT 41`).all(threadId)
    .filter(r => typeof r.content === 'string').reverse().map(r => ({ text: r.content, origin: r.origin || 'unknown', at: Number(r.created_at) || null })); } catch (_) { return []; }
}
/** The agent's own replies on the thread (the last 20): a customer pasting one back is not stating an amount. */
export function threadAgentTexts(threadId) {
  if (!threadId) return [];
  try { return db.prepare("SELECT content FROM messages WHERE thread_id = ? AND role = 'assistant' AND content IS NOT NULL ORDER BY id DESC LIMIT 20").all(threadId).map(r => r.content).filter(Boolean).reverse(); } catch (_) { return []; }
}
export function approvalCard(a, args, { approvedBy = null } = {}) {
  const tool = findTool(a?.tool);
  const customerText = latestCustomerText(a?.thread_id), customerTurns = latestCustomerTurns(a?.thread_id);
  let card = null;
  if (tool && typeof tool.approvalCard === 'function') { try { card = tool.approvalCard(args || {}, { customerText, customerTurns, agentTexts: threadAgentTexts(a?.thread_id), approvedBy, cardCreatedAt: Number(a?.created_at) || null, threadId: a?.thread_id || null, runId: a?.run_id || null }); } catch (e) { console.error('fleet: approval card:', e.message); } }
  const modelText = card?.modelText || Object.entries(args && typeof args === 'object' ? args : {})
    .filter(([k, v]) => MODEL_TEXT_FIELDS.has(String(k).toLowerCase()) && typeof v === 'string' && v.trim())
    .map(([k, v]) => ({ field: k, text: v.slice(0, 600), untrusted: true, label: MODEL_TEXT_LABEL }));
  return { ...(card || {}), modelText, confirmAmountRequired: !!card?.confirmAmountRequired };
}
/** The shown arguments with model free text quoted and labelled (the card's raw view never reads as a staff note). */
function markModelText(shown) {
  if (!shown || typeof shown !== 'object' || Array.isArray(shown)) return shown;
  const out = { ...shown };
  for (const [k, v] of Object.entries(out)) if (MODEL_TEXT_FIELDS.has(String(k).toLowerCase()) && typeof v === 'string' && v.trim()) out[k] = `[${MODEL_TEXT_LABEL}] “${v}”`;
  return out;
}

// Taint: runId -> the untrusted tool that tainted it. Held in memory for calls in the same step, and read back from the
// run's stored tool messages otherwise (a run resumed after an approval or a restart stays tainted).
const runTaint = new Map();
function markTainted(runId, toolName) { if (runId && !runTaint.has(runId)) { runTaint.set(runId, toolName); while (runTaint.size > 2000) runTaint.delete(runTaint.keys().next().value); } }
export function isRunTainted(runId) {
  if (!runId) return false;
  if (runTaint.has(runId) || runUntrustedInput.has(runId)) return true;
  try {
    const hit = db.prepare("SELECT DISTINCT name FROM messages WHERE run_id = ? AND role = 'tool'").all(runId)
      .find(r => r.name && isUntrustedSource(findTool(r.name) || { name: r.name }));
    if (hit) { markTainted(runId, hit.name); return true; }
  } catch (_) {}
  return false;
}
// Round 16 (r16-agent.md §5): a run whose INPUT is outside text (phone.ask relaying a page the phone's model read) starts
// tainted, as if its first step had read an untrusted tool result, and keeps no memory at all (its task text is that outside
// text). Held in memory like runTaint, capped; startRun marks it before the run's first step (opts.untrustedInput).
// Review wave: isRunTainted reads this map too (runTaint is shared and evicts first-in at 2000; this map keeps 5000), and the mark is kept per
// thread, so a plain follow-up on the same thread as relayed content starts marked as well (capped like the others).
const runUntrustedInput = new Map();
const threadUntrustedInput = new Set();
export function threadHasUntrustedInput(threadId) { return !!threadId && threadUntrustedInput.has(threadId); }
export function markRunUntrustedInput(runId, reason = 'untrusted input', threadId = null) {
  if (!runId) return;
  if (threadId) { threadUntrustedInput.add(threadId); while (threadUntrustedInput.size > 2000) threadUntrustedInput.delete(threadUntrustedInput.values().next().value); }
  runUntrustedInput.set(runId, String(reason).slice(0, 80));
  while (runUntrustedInput.size > 5000) runUntrustedInput.delete(runUntrustedInput.keys().next().value);
  markTainted(runId, `input:${String(reason).slice(0, 60)}`);
}
export function hasUntrustedInput(runId) { return !!runId && runUntrustedInput.has(runId); }
/** Untrusted tool output, as the model sees it: delimited and marked as data (the stored message is unchanged). */
function wrapUntrustedHistory(messages) {
  return (messages || []).map(m => m?.role === 'tool' && m.name && isUntrustedSource(findTool(m.name) || { name: m.name })
    ? { ...m, content: wrapUntrusted(m.name, m.content) } : m);
}

// A run is offered the ~24 tools most relevant to its task (a small model cannot take 360 schemas). These two
// built-ins let the agent reach the rest: find a shared tool, attach it, call it from the next step on.
const MAX_LOADED_PER_RUN = 24;
const runLoaded = new Map();   // runId -> Set of tool names the agent attached with tools.load
const clipText = (s, n) => { s = String(s || '').replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1) + '…' : s; };
const DISCOVERY_TOOLS = [
  {
    name: 'tools.search', group: 'discovery', risk: 'low', readOnly: true,
    description: 'Search every shared tool in Chandra (not only the ones attached to this step) by what you need to do. Returns names, groups and descriptions. Attach one with tools.load to call it.',
    parameters: { type: 'object', properties: { query: { type: 'string', description: 'What you need to do, in words' }, limit: { type: 'integer', description: 'How many results (1–25, default 10)' } }, required: ['query'], additionalProperties: false },
    execute: async ({ args }, ctx) => {
      const limit = Math.min(25, Math.max(1, parseInt(args?.limit, 10) || 10));
      const permitted = ctx.agent ? agentTools(ctx.agent) : toolRegistry;
      const loaded = runLoaded.get(ctx.runId) || new Set();
      const hits = rankTools(permitted, String(args?.query || '')).filter(s => s.score > 0).slice(0, limit);
      return { total: permitted.length, results: hits.map(({ t }) => ({ name: t.name, group: t.group || null, description: clipText(t.description, 180), needsApproval: needsApproval(t), attached: loaded.has(t.name) })),
        next: hits.length ? 'Call tools.load with the names you need; they can be called from your next step.' : 'Nothing matched; try other words.' };
    },
  },
  {
    name: 'tools.load', group: 'discovery', risk: 'low', readOnly: true,
    description: 'Attach shared tools to this run by exact name (from tools.search), so you can call them from your next step.',
    parameters: { type: 'object', properties: { names: { type: 'array', items: { type: 'string' }, description: 'Exact tool names' } }, required: ['names'], additionalProperties: false },
    execute: async ({ args }, ctx) => {
      const names = (Array.isArray(args?.names) ? args.names : [args?.names]).map(n => String(n || '').trim()).filter(Boolean);
      const permitted = new Map((ctx.agent ? agentTools(ctx.agent) : toolRegistry).map(t => [t.name, t]));
      const set = runLoaded.get(ctx.runId) || new Set();
      const loaded = [], unknown = [], full = [];
      for (const n of names) {
        if (!permitted.has(n)) unknown.push(n);
        else if (set.has(n)) loaded.push(n);
        else if (set.size >= MAX_LOADED_PER_RUN) full.push(n);
        else { set.add(n); loaded.push(n); }
      }
      runLoaded.set(ctx.runId, set);
      while (runLoaded.size > 500) runLoaded.delete(runLoaded.keys().next().value);   // oldest runs first; a run ends in many places
      return { loaded, unknown, ...(full.length ? { notLoaded: full, reason: `at most ${MAX_LOADED_PER_RUN} extra tools per run` } : {}),
        next: loaded.length ? 'These are attached; call them with real tool calls from your next step.' : 'Nothing was attached; check the names with tools.search.' };
    },
  },
];
const findTool = name => DISCOVERY_TOOLS.find(t => t.name === name) || toolRegistry.find(t => t.name === name);

/** Every shared tool with its safety label (operator route GET /api/fleet/tools): the list to audit, since every
 *  agent can reach every tool and only an approval label stops one. `approval`: always | when (depends on args) | no. */
export function listSharedTools() {
  return toolRegistry.map(t => ({ name: t.name, group: t.group || null, risk: t.risk || null, safety: t.safety || null,
    approval: needsApproval(t, {}) ? 'always' : typeof t.approvalWhen === 'function' ? 'when' : 'no', description: clipText(t.description, 220) }));
}

/** What an agent's tools.search would return for `query` (operator route GET /api/fleet/tools/search). */
export function searchSharedTools(query, limit = 10) {
  return rankTools(toolRegistry, String(query || '')).filter(s => s.score > 0).slice(0, limit)
    .map(({ t, score }) => ({ name: t.name, group: t.group || null, score, description: clipText(t.description, 180), needsApproval: needsApproval(t) }));
}

/** The schemas offered at one step: the task's selection, what the agent attached, and the discovery tools. */
function offeredTools(base, permitted, runId, agent = null) {
  const loaded = runLoaded.get(runId);
  const extra = loaded?.size ? permitted.filter(t => loaded.has(t.name) && !base.includes(t)) : [];
  // an agent with an allow list gets tools.search / tools.load only when the list names them
  return [...base, ...extra, ...DISCOVERY_TOOLS.filter(t => !agent || checkPermission(agent, t.name, t).allowed)];
}

function agentRoster(currentId) {
  if (!manifests) manifests = loadManifests();
  return [...manifests.values()]
    .filter(a => a.id !== currentId)
    .map(a => `- ${a.id}: ${a.name} (${a.role || a.description || 'specialist'})`)
    .join('\n');
}

function searchMemories(userId, query, limit = 8) {
  const words = [...new Set((query.toLowerCase().match(/[a-z0-9]{3,}/g) || []))];
  const rows = db.prepare('SELECT id, agent_id, text, tags, created_at FROM fleet_memories WHERE user_id = ? ORDER BY id DESC LIMIT 500').all(userId || 'local');
  return rows
    .map(r => ({ r, score: words.reduce((s, w) => s + (r.text.toLowerCase().includes(w) ? 1 : 0), 0) }))
    .filter(x => x.score > 0)
    .sort((a, b) => b.score - a.score || b.r.id - a.r.id)
    .slice(0, limit)
    .map(x => ({ id: x.r.id, text: x.r.text, agent: x.r.agent_id }));
}

/** The system prompt as named parts, in order, so prompt-budget.js can drop optional ones by name when it does not fit. */
async function systemPromptParts(agent, userId, taskText = '', { subject = null, affect = false, recall = undefined } = {}) {
  // `context_blocks:` in a manifest keeps only the named parts (rules always): a clinical or ops agent opts out of the
  // mood / consciousness / roster / lineage blocks, and of cross-agent stores that could carry other people's data
  if (Array.isArray(agent.contextBlocks)) {
    const keep = new Set(agent.contextBlocks);
    const parts = [{ id: 'rules', text: agent.systemPrompt || '' }];
    if (keep.has('memory.agent')) { try { parts.push({ id: 'memory.agent', text: buildPromptContext(agent.id, taskText, { subject, allowGeneral: agent.memoryGeneral !== false, relevant: recall }) }); } catch (_) {} }
    if (keep.has('memory.facts')) { try { parts.push({ id: 'memory.facts', text: factsPromptContext(taskText) }); } catch (_) {} }
    if (keep.has('memory.glossary')) { try { parts.push({ id: 'memory.glossary', text: glossaryBlock(taskText) }); } catch (_) {} }
    if (keep.has('roster')) { const r = agentRoster(agent.id); parts.push({ id: 'roster', text: r ? `\n\nAvailable agents for delegation:\n${r}` : '' }); }
    // affect (opt-in, server/affect/): only when on for this run, which for a context_blocks agent means it lists `affect`
    if (affect) { parts.push(affectPart(agent.id)); if (keep.has('persona')) { const pp = personaPart(agent.id); if (pp) parts.push(pp); } }
    return parts.map(p => ({ id: p.id, text: String(p.text || '') }));
  }
  const memories = searchMemories(userId, agent.name + ' ' + (agent.role || ''), 5);
  const memBlock = memories.length
    ? `\n\nRelevant memories:\n${memories.map(m => `- ${m.text}`).join('\n')}`
    : '';
  const roster = agentRoster(agent.id);
  const rosterBlock = roster
    ? `\n\nAvailable agents for delegation:\n${roster}`
    : '';

  // Vertiso vector memories
  let vertisoBlock = '';
  if (vertisoRef) {
    try {
      const vMem = await vertisoRef.recall({ agentId: agent.id, query: agent.name + ' ' + (agent.role || ''), namespace: 'global', limit: 5, minSimilarity: 0.2 });
      if (vMem.length) {
        vertisoBlock = `\n\nVertiso memories (semantic):\n${vMem.map(m => `- [${m.score.toFixed(2)}] ${m.content.slice(0, 200)}`).join('\n')}`;
      }
    } catch (e) { console.error('fleet: vertiso recall failed:', e.message); }
  }

  // RSI genome parameters
  let genomeBlock = '';
  if (rsiRef) {
    try {
      const genome = rsiRef.getGenome(agent.id);
      const gen = rsiRef.currentGeneration(agent.id);
      if (gen > 0) {
        genomeBlock = `\n\nRSI Genome (gen ${gen}): temp=${genome.temperature?.toFixed(2)}, exploration=${genome.explorationRate?.toFixed(2)}, creativity=${genome.creativityBias?.toFixed(2)}, verbosity=${genome.verbosity?.toFixed(2)}, memDepth=${genome.memoryRecallDepth}`;
      }
    } catch (e) { console.error('fleet: RSI genome read failed:', e.message); }
  }

  // Intelligence context — full stack awareness
  let intelligenceBlock = '';
  try {
    const mood = heart.recentMood();
    const dreamerState = dreamer.feel();
    const cogStatus = cognition.status();
    const parts = [];

    if (mood.readings > 0) {
      parts.push(`mood: ${mood.mood} (${mood.readings} readings)`);
    }
    if (dreamerState.dreamCount > 0) {
      parts.push(`dreamer: ${dreamerState.state}, ${dreamerState.dreamCount} dreams`);
    }
    if (cogStatus.contextLength > 0) {
      parts.push(`cognition: ${cogStatus.contextLength} ctx entries`);
    }

    if (parts.length > 0) {
      intelligenceBlock = `\n\nIntelligence context — ${parts.join(' · ')}. Tools: heart_feel (emotion), dream (imagination), consciousness_prove (proofs), cognition_process (reasoning), memory_recall (Vertiso bridge search).`;
    }
  } catch (_) {}

  // Memory Bridge — recent intelligence memories relevant to this agent
  let bridgeBlock = '';
  if (memoryBridgeRef) {
    try {
      const bridgeMem = await memoryBridgeRef.recallRelated(agent.name + ' ' + (agent.role || ''), 3);
      if (bridgeMem.length) {
        bridgeBlock = `\n\nMemory Bridge (recent intelligence):\n${bridgeMem.map(m => `- [${m.provenance || 'unknown'}] ${String(m.content || m.text || '').slice(0, 200)}`).join('\n')}`;
      }
    } catch (_) {}
  }

  // Agent Persistent Memory — per-agent knowledge store (inspired by Niles Continuity Plasmid verified/against pattern)
  let agentMemBlock = '', factsBlock = '', glossBlock = '';
  try {
    // only this run's subject's memories (and subject-less ones the manifest allows): no other patient's or customer's
    agentMemBlock = buildPromptContext(agent.id, taskText, { subject, allowGeneral: agent.memoryGeneral !== false, relevant: recall });
  } catch (_) {}
  // Known facts: what is currently true about the things this task names (replaced versions are not shown)
  try { factsBlock = factsPromptContext(taskText); } catch (e) { console.error('fleet facts block:', e.message); }
  // what Vaughn's words mean in Chandra, for the words this task uses (glossary.js)
  try { glossBlock = glossaryBlock(taskText); } catch (e) { console.error('fleet glossary block:', e.message); }

  // Akashic Record — cross-agent structured knowledge (decisions, entities, verified modules)
  let akashicBlock = '';
  try {
    akashicBlock = akashicPromptContext(1200);
  } catch (_) {}

  // Perspective — meta-cognitive framing from the active perspective session
  let perspectiveBlock = '';
  try {
    const framing = getActiveFraming();
    if (framing) {
      perspectiveBlock = `\n\nPerspective framing: ${framing}`;
    }
  } catch (_) {}

  // Consciousness Gate — system-wide consciousness tier injected into every agent
  let consciousnessBlock = '';
  try {
    const gateMods = getAutonomyModifiers();
    const tierDirectives = {
      DORMANT: 'System consciousness is DORMANT (0/4 proofs). Operate conservatively — prefer known patterns, avoid speculation, minimize risk.',
      AWAKENING: 'System consciousness is AWAKENING (1-2/4 proofs). Standard operation — balanced caution and initiative.',
      EMERGING: 'System consciousness is EMERGING (3/4 proofs). Expanded autonomy — you may take initiative, explore creative approaches, and propose novel solutions.',
      INTEGRATED: 'System consciousness is INTEGRATED (4/4 proofs, full coherence). Maximum autonomy — think boldly, synthesize across domains, propose ambitious strategies. The system is fully self-aware.',
    };
    consciousnessBlock = `\n\nConsciousness state: ${tierDirectives[gateMods.tier] || tierDirectives.AWAKENING} [Phi=${gateMods.phiValue?.toFixed?.(2) || '?'}, proofs=${gateMods.proofsPassed}/4, evolution=${gateMods.evolutionRate}x]`;
  } catch (_) {}

  // Self-Model — spatial awareness of where this agent lives in the UI
  let selfModelBlock = '';
  try {
    selfModelBlock = buildSpatialContext(agent.id);
  } catch (_) {}

  // Lineage — mathematical developmental age from the patient chart
  let lineageBlock = '';
  try {
    lineageBlock = buildLineageContext();
  } catch (_) {}

  // Knowledge Graph — semantic recall from the second brain
  let graphBlock = '';
  try {
    // recall by the task in hand; the agent's name and role only when there is none (it used to be name + role
    // always, so every agent got the same three notes whatever it was asked — 2026-11-13)
    const recallText = String(taskText || '').trim() ? String(taskText).slice(0, 300) : `${agent.name} ${agent.role || ''}`;
    const graphResults = contextualRecall(recallText, { agentId: agent.id, limit: 3 });
    if (graphResults.length) {
      graphBlock = `\n\nKnowledge graph: ${graphResults.map(r => `[${r.type}] ${r.label}: ${String(r.content).slice(0, 80)}`).join(' | ')}`;
    }
  } catch (_) {}

  return [
    { id: 'rules', text: agent.systemPrompt || '' }, { id: 'memory.fleet', text: memBlock }, { id: 'roster', text: rosterBlock },
    { id: 'vertiso', text: vertisoBlock }, { id: 'genome', text: genomeBlock }, { id: 'intelligence', text: intelligenceBlock },
    { id: 'bridge', text: bridgeBlock }, { id: 'memory.agent', text: agentMemBlock }, { id: 'memory.facts', text: factsBlock },
    { id: 'memory.glossary', text: glossBlock }, { id: 'akashic', text: akashicBlock }, { id: 'perspective', text: perspectiveBlock },
    { id: 'consciousness', text: consciousnessBlock }, { id: 'selfModel', text: selfModelBlock }, { id: 'lineage', text: lineageBlock },
    { id: 'graph', text: graphBlock },
    // affect (opt-in, server/affect/): the agent's own feeling, and the Cast person it is. Absent when off, so an agent
    // without affect gets exactly the prompt it got before.
    ...(affect ? [affectPart(agent.id), personaPart(agent.id)].filter(Boolean) : []),
  ].map(p => ({ id: p.id, text: String(p.text || '') }));
}

// Which machine and model really answered each agent call. A run row only says `default` (the pool decides per
// call), so without this nothing — the home screen's orb included — could say what was thinking (2026-11-12).
try {
  db.exec(`CREATE TABLE IF NOT EXISTS fleet_model_calls (id INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT, agent_id TEXT, host TEXT,
    model TEXT, ms INTEGER, ok INTEGER, error TEXT, at INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS idx_fleet_model_calls_run ON fleet_model_calls(run_id);
    CREATE INDEX IF NOT EXISTS idx_fleet_model_calls_at ON fleet_model_calls(at);`);
} catch (e) { console.error('fleet: model-call table:', e.message); }
const insertModelCall = (() => { try { return db.prepare('INSERT INTO fleet_model_calls (run_id, agent_id, host, model, ms, ok, error, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'); } catch (e) { console.error('fleet: model-call insert:', e.message); return null; } })();
function recordModelCall(row) {
  try {
    const info = insertModelCall?.run(row.runId || null, row.agentId || null, row.host || null, row.model || null, row.ms ?? null, row.ok ? 1 : 0, row.error || null, now());
    // how many distinct values the privacy seal had replaced by this call (a count, never the values)
    if (row.sealed != null && info?.lastInsertRowid) { ensureRunPrivacyColumns(); db.prepare('UPDATE fleet_model_calls SET sealed = ? WHERE id = ?').run(row.sealed, info.lastInsertRowid); }
  }
  catch (e) { console.error('fleet: model-call record:', e.message); }
  broadcastFn('fleet', { type: 'model_call', runId: row.runId, agentId: row.agentId, host: row.host, model: row.model, ok: !!row.ok, ms: row.ms });
}
/** The machines and models that answered one run: `[{ host, model, calls, ms }]`, most calls first. */
export function modelCallsForRun(runId) {
  try { return db.prepare(`SELECT host, model, COUNT(*) calls, SUM(ms) ms FROM fleet_model_calls WHERE run_id = ? AND ok = 1 GROUP BY host, model ORDER BY calls DESC`).all(runId); }
  catch (e) { console.error('fleet: model calls for run:', e.message); return []; }
}
/** The last agent call that was answered: `{ host, model, agentId, runId, at }` or null. */
export function lastModelCall() {
  try { return db.prepare(`SELECT host, model, agent_id AS agentId, run_id AS runId, ms, at FROM fleet_model_calls WHERE ok = 1 ORDER BY id DESC LIMIT 1`).get() || null; }
  catch (e) { console.error('fleet: last model call:', e.message); return null; }
}

// What was left out of an agent prompt to fit the machines that could take it (prompt-budget.js), one row per trimmed call.
try {
  db.exec(`CREATE TABLE IF NOT EXISTS fleet_prompt_trims (id INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT, agent_id TEXT, step INTEGER,
    ctx INTEGER, budget INTEGER, before_tokens INTEGER, after_tokens INTEGER, over_budget INTEGER, dropped TEXT, at INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS idx_fleet_prompt_trims_run ON fleet_prompt_trims(run_id);`);
} catch (e) { console.error('fleet: prompt-trim table:', e.message); }
/** Every trim of one run's prompts: `[{ step, ctx, budget, beforeTokens, afterTokens, overBudget, dropped: [] }]`. */
export function promptTrimsForRun(runId) {
  try {
    return db.prepare('SELECT step, ctx, budget, before_tokens, after_tokens, over_budget, dropped FROM fleet_prompt_trims WHERE run_id = ? ORDER BY id').all(runId)
      .map(r => ({ step: r.step, ctx: r.ctx, budget: r.budget, beforeTokens: r.before_tokens, afterTokens: r.after_tokens, overBudget: !!r.over_budget, dropped: JSON.parse(r.dropped || '[]') }));
  } catch (e) { console.error('fleet: prompt trims for run:', e.message); return []; }
}

// Agent calls ask for no num_predict, so the pool reserves its default reply size; the budget leaves the same room.
const AGENT_REPLY_TOKENS = 2048;
/**
 * The system prompt and history for one agent call, fitted to the largest context window among the machines that can
 * take it right now (model-pool promptContext). Unchanged when it fits or no machine has a fixed window. A trimmed
 * prompt is recorded (fleet_prompt_trims, ledger, broadcast) so what the model did not see is visible.
 */
async function fittedPrompt({ agent, userId, taskText = '', tail = '', history, tools = [], selected = null, model = null, runId, step }) {
  const dials = runDials.get(runId);
  const parts = await systemPromptParts(agent, userId, taskText, { subject: memoryScopeKey(runId), affect: affectOnFor(agent, runId), recall: dials ? recallCount(dials) : undefined });
  let ctx = null;
  try { ctx = (await promptContext({ model: model || null }))?.ctx ?? null; } catch (e) { console.error('fleet: prompt context:', e.message); }
  const fit = fitPrompt({ parts, tail, history, tools, selected, budgetTokens: promptBudget(ctx, AGENT_REPLY_TOKENS) });
  if (fit.trimmed || fit.overBudget) {
    try {
      db.prepare('INSERT INTO fleet_prompt_trims (run_id, agent_id, step, ctx, budget, before_tokens, after_tokens, over_budget, dropped, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(runId || null, agent?.id || null, step ?? null, ctx, fit.budgetTokens, fit.beforeTokens, fit.afterTokens, fit.overBudget ? 1 : 0, JSON.stringify(fit.dropped), now());
    } catch (e) { console.error('fleet: prompt trim record:', e.message); }
    try { ledger.record('fleet.prompt_trimmed', { agent: agent?.id, runId, step, ctx, budget: fit.budgetTokens, before: fit.beforeTokens, after: fit.afterTokens, overBudget: fit.overBudget, dropped: fit.dropped }, 'fleet'); } catch (_) {}
    broadcastFn('fleet', { type: 'prompt_trimmed', runId, agentId: agent?.id, step, ctx, before: fit.beforeTokens, after: fit.afterTokens, dropped: fit.dropped });
  }
  return fit;
}
const contextTooSmall = e => e?.code === 'model_pool_exhausted' && /is smaller than the prompt/.test(String(e.message));

/**
 * The one place a fleet agent's prompt goes to a model. A private agent's prompt is sealed here (identifiers replaced by
 * placeholders, server/privacy/phi-seal.js), checked for anything left over (fail closed), and the reply is unsealed
 * before it is returned — so tools get real arguments and people see real values, and no path reaches the model unsealed.
 */
async function chat(messages, tools, model, { runId, agentId, agent = null } = {}) {
  const ollamaTools = tools.map(t => ({
    type: 'function',
    function: { name: t.name, description: t.description, parameters: t.parameters },
  }));

  const seal = sealFor(runId, agent || (agentId ? getManifest(agentId) : null));
  messages = wrapUntrustedHistory(messages);
  let outgoing = messages, sealedCount = null;
  if (seal) {
    outgoing = seal.sealMessages(messages);
    let left = seal.audit(outgoing);
    // round 22 (ruling 4): the check re-reads the sealed prompt with every detector; when all it finds is a value that showed only once
    // its neighbour became a placeholder, that value is sealed too and the prompt checked again (anything else still stops the call)
    if (!left.clean && left.residual === left.leaks.length && typeof seal.repairResidual === 'function') { outgoing = seal.repairResidual(messages, outgoing); left = seal.audit(outgoing); }
    if (!left.clean) {
      const err = new Error(`privacy seal: ${left.leaks.length} sensitive value(s) would have reached the model (${[...new Set(left.leaks)].join(', ')}); the call was not sent`);
      recordModelCall({ runId, agentId, host: null, model: model || null, ms: 0, ok: false, error: err.message, sealed: seal.size });
      throw err;
    }
    sealedCount = seal.size;
  }

  const resolvedModel = model || process.env.FRAYMUS_DEFAULT_MODEL || 'fraynix-dreamer-ultimate:8b';
  const body = {
    model: resolvedModel,
    messages: outgoing,
    ...(ollamaTools.length ? { tools: ollamaTools } : {}),
    stream: true,
  };

  // The model pool picks the machine (model-pool.js): another machine's card when it answers, this PC otherwise, the
  // next machine when one fails before replying. On this PC the call still takes an agent_run slot in the scheduler —
  // agent runs are the only thing that produces outcomes, so they go ahead of reflection/debate/verifier work.
  const t0 = now();
  let answeredBy = null;
  try {
    const out = await poolStream(body, { model: model || null, priority: 'agent_run', label: `agent:${agentId || 'unknown'}`, timeoutMs: 120_000 },
      (res, host, usedModel) => { answeredBy = { host, model: usedModel }; return readChatStream(res, { runId, agentId }); });
    recordModelCall({ runId, agentId, host: answeredBy?.host, model: answeredBy?.model, ms: now() - t0, ok: true, sealed: sealedCount });
    // placeholders stay in the arguments of a call that could carry data off the machine (round-3 sec V4: an outbound
    // URL carried the real name, DOB and MRN); the reply a person reads and local tools' arguments get the real values
    return seal ? seal.unsealReply(out, { keepSealed: name => { const t = findTool(name); return !!t && carriesDataOut(t, { x: 'xx' }); } }) : out;
  } catch (e) {
    recordModelCall({ runId, agentId, host: answeredBy?.host || null, model: answeredBy?.model || model || null, ms: now() - t0, ok: false, error: String(e.message).slice(0, 300), sealed: sealedCount });
    throw e;
  }
}

/** Read an Ollama streamed chat reply into {content, tool_calls}, broadcasting tokens as they come. */
async function readChatStream(res, { runId, agentId } = {}) {

  let contentParts = [];
  let toolCalls = [];
  let tokenCount = 0;
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop() || '';
    for (const line of lines) {
      if (!line.trim()) continue;
      let chunk;
      try { chunk = JSON.parse(line); } catch (_) { continue; }
      if (chunk.message?.content) {
        contentParts.push(chunk.message.content);
        tokenCount++;
        if (runId && tokenCount % 4 === 0) {
          broadcastFn('fleet', { type: 'stream', runId, agentId, token: chunk.message.content, partial: contentParts.join('').slice(-200) });
        }
      }
      if (chunk.message?.tool_calls?.length) {
        toolCalls.push(...chunk.message.tool_calls);
      }
      if (chunk.done) {
        if (runId) {
          broadcastFn('fleet', { type: 'stream_end', runId, agentId, totalTokens: tokenCount });
        }
      }
    }
  }

  return {
    content: sanitizeOllamaContent(contentParts.join('')),
    tool_calls: sanitizeDeep(toolCalls),
  };
}

export { modelPoolStatus };

// round-19 re-review: every user turn carries its origin. 'customer' = the verified customer's inbound channel (a run started with a
// subject); 'agent' = a delegated task written by a parent model; 'operator' / 'relayed' otherwise. Only 'customer' words can
// authorise money (support/money-gate.js).
let originColumn = null;
function ensureMessageOriginColumn() {
  if (originColumn !== null) return originColumn;
  try { if (!db.prepare('PRAGMA table_info(messages)').all().some(c => c.name === 'origin')) db.prepare('ALTER TABLE messages ADD COLUMN origin TEXT').run(); originColumn = true; } catch (e) { console.error('fleet: messages.origin:', e.message); originColumn = false; }
  return originColumn;
}
// Round 23 follow-up (controller ruling): on a private agent the agent's reply is stored SEALED. The model's reply is unsealed for the
// run's tools and for people, but the row written here keeps the run seal's placeholders (content and tool-call arguments); the real
// values come back only at read time (unsealRunText: the gated thread read, the reply handed to the customer), never written back.
// The fixed clinical referrals carry no patient data (only helpline numbers) and are stored as written.
const deepWith = (fn, v, d = 0) => typeof v === 'string' ? fn(v) : d > 10 || v == null || typeof v !== 'object' ? v
  : Array.isArray(v) ? v.map(x => deepWith(fn, x, d + 1)) : Object.fromEntries(Object.entries(v).map(([k, x]) => [k, deepWith(fn, x, d + 1)]));
// Round 23, last follow-up: tool results too (role 'tool': a JSON result is sealed value by value, so it stays valid JSON), and the
// run record's error text and the run's memories (sealRunText). Receipts and harness evidence hold hashes only.
const runSealOf = runId => (runId ? (runSeals.get(runId) || readSeals.get(runId) || null) : null);
/** `text` sealed with a private run's seal (unchanged for other runs). */
export function sealRunText(runId, text) {
  const s = runSealOf(runId);
  return s && typeof text === 'string' && text ? s.sealText(text) : text;
}
const sealJsonText = (s, t) => { try { return JSON.stringify(deepWith(x => s.sealText(x), JSON.parse(t))); } catch { return s.sealText(t); } };
function sealForStore(runId, msg) {
  if (!runId || (msg.role !== 'assistant' && msg.role !== 'tool')) return msg;
  const s = runSealOf(runId);
  if (!s) return msg;
  if (msg.role === 'tool') return typeof msg.content === 'string' ? { ...msg, content: sealJsonText(s, msg.content) } : msg;
  const fixed = typeof msg.content === 'string' && (isEmergencyReferral(msg.content) || isClinicalReferral(msg.content));
  return { ...msg, ...(typeof msg.content === 'string' && !fixed ? { content: s.sealText(msg.content) } : {}), ...(msg.tool_calls ? { tool_calls: deepWith(t => s.sealText(t), msg.tool_calls) } : {}) };
}
/** A stored line of a run with its placeholders restored, in memory only (null-safe; unchanged when the run's seal is gone). */
export function unsealRunText(runId, text) {
  const s = runId ? (runSeals.get(runId) || readSeals.get(runId)) : null;
  return s && typeof text === 'string' && text.includes('⟦') ? s.unsealText(text) : text;
}
/**
 * THE writer of messages rows. Round 24 (ruling 1): a user-role row (a customer's, a patient's, an operator's or a delegating agent's
 * words) is written only from a guardInbound result (msg.guard): its sealed text, with the guard's origin. Anything else asking to
 * store a user line is refused, so no caller can put a person's words in the store without the pipeline.
 */
function addMsg(threadId, runId, msg1) {
  let msg0 = msg1;
  if (msg1.role === 'user') {
    if (!isGuardResult(msg1.guard)) throw new Error('a user message is stored only through the inbound guard (guardInbound)');
    msg0 = { role: 'user', content: storedText(msg1.guard, contentText), origin: msg1.guard.origin };
  }
  const msg = sealForStore(runId, msg0);
  if (msg.origin && ensureMessageOriginColumn()) {
    db.prepare(`INSERT INTO messages (thread_id, run_id, role, content, tool_calls, tool_call_id, name, created_at, origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(threadId, runId, msg.role, msg.content || null, msg.tool_calls ? JSON.stringify(msg.tool_calls) : null, msg.tool_call_id || null, msg.name || null, now(), String(msg.origin));
    return;
  }
  db.prepare(`INSERT INTO messages (thread_id, run_id, role, content, tool_calls, tool_call_id, name, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
    threadId, runId, msg.role, msg.content || null,
    msg.tool_calls ? JSON.stringify(msg.tool_calls) : null,
    msg.tool_call_id || null, msg.name || null, now()
  );
}

const TERMINAL = new Set(['done', 'incomplete', 'error', 'cancelled', 'timeout']);
function setRun(runId, updates0) {
  // round 23: a private run's error text (a tool error can quote its result) is stored sealed
  const updates = typeof updates0.error === 'string' ? { ...updates0, error: sealRunText(runId, updates0.error) } : updates0;
  const fields = Object.entries(updates).map(([k]) => `${k} = ?`).join(', ');
  db.prepare(`UPDATE runs SET ${fields}, updated_at = ? WHERE id = ?`)
    .run(...Object.values(updates), now(), runId);
  // a run that ends gets one signed receipt for every tool call it made, bound to its last reply (receipts.js)
  if (TERMINAL.has(updates.status)) {
    try {
      const reply = db.prepare("SELECT content FROM messages WHERE run_id = ? AND role = 'assistant' ORDER BY id DESC LIMIT 1").get(runId)?.content || '';
      const agentId = db.prepare('SELECT model FROM runs WHERE id = ?').get(runId)?.model?.split(':')[0] || null;
      // the privacy seal's count for the run (never the values) goes on the run row and into its receipt
      const seal = runSeals.get(runId);
      if (seal) {
        runSeals.delete(runId);
        readSeals.set(runId, seal); trimMap(readSeals, 2000);   // round 23: kept (memory only) so authorised reads can restore its sealed reply
        try { ensureRunPrivacyColumns(); db.prepare('UPDATE runs SET redactions = ? WHERE id = ?').run(seal.size, runId); } catch (e) { console.error('fleet: run redactions:', e.message); }
        if (seal.size) noteRunEvent(runId, 'privacy.sealed', { redactions: seal.size, types: seal.counts(), mode: seal.mode }, agentId);
      }
      affectAfterRun(runId); // its 'affect' event goes on this receipt
      receiptForRun(runId, { status: updates.status, reply, agentId });
    } catch (e) { console.error('fleet: run receipt:', e.message); }
    runSubjectName.delete(runId); inheritedPrivacy.delete(runId);
    // owned routes: settle a routed run (ok or a strike) and learn from a run whose whole job was one tool call
    settleRun(runId, { status: updates.status, fanout: fanoutRuns.has(runId) });
  }
}

function getHistory(threadId, limit = MAX_HISTORY) {
  // round 24: an operator's or a delegating agent's line on a non-private agent is stored sealed but read restored for its model
  // (memory only); a customer's or a relayed line never is
  const clear = modelClearSeals.get(threadId) || null;
  const withOrigin = clear && ensureMessageOriginColumn();
  const restore = m => (clear && m.role === 'user' && withOrigin && !GUARDED_ORIGINS.has(m.origin) && typeof m.content === 'string' && m.content.includes('⟦') ? clear.unsealText(m.content) : m.content);
  const raw = db.prepare(`SELECT role, content, tool_calls, tool_call_id, name${withOrigin ? ', origin' : ''} FROM messages WHERE thread_id = ? ORDER BY id DESC LIMIT ?`)
    .all(threadId, limit)
    .reverse()
    .map(m => ({
      role: m.role,
      content: restore(m) || '',
      ...(m.tool_calls ? { tool_calls: JSON.parse(m.tool_calls) } : {}),
      ...(m.tool_call_id ? { tool_call_id: m.tool_call_id } : {}),
      ...(m.name ? { name: m.name } : {}),
    }));
  // compactHistory returns { compacted, history, … }, not an array: returned whole, every thread past 20 messages broke
  // `...getHistory()` ("not iterable") — found 2026-12-07 when every step-capped run lost its closing answer this way
  if (raw.length > 20) return compactHistory(raw)?.history || raw;
  return raw;
}

// Every tool call ends. On 2026-11-13 four autonomous runs sat in 'running' for up to 107 minutes, each awaiting a
// tool that never returned (chain.run awaited a 16-stage chain; one reason call never settled). They counted as load,
// so the resource gate queued every new run behind them — a question typed on the home screen waited with no answer.
// Past the deadline the run gets an error result and moves on; the tool's own work may still finish in the background.
// A tool may set its own `timeoutMs`; FLEET_TOOL_TIMEOUT_MS sets the default (5 min).
export const TOOL_TIMEOUT_MS = Math.max(1000, parseInt(process.env.FLEET_TOOL_TIMEOUT_MS, 10) || 300_000);

export async function withToolDeadline(tool, toolName, call) {
  const limit = Math.max(1000, Number(tool?.timeoutMs) || TOOL_TIMEOUT_MS);
  let timer;
  const deadline = new Promise(resolve => {
    timer = setTimeout(() => resolve({
      error: `${toolName} did not finish within ${Math.round(limit / 1000)} s and was abandoned. Its work may still complete in the background; do not wait for it.`,
      timedOut: true,
    }), limit);
    timer.unref?.();
  });
  try { return await Promise.race([Promise.resolve().then(call), deadline]); }
  finally { clearTimeout(timer); }
}

async function executeTool(toolName, args, ctx) {
  const tool = findTool(toolName);
  if (!tool) {
    const sealed = sealRefusal(toolName, `Unknown tool: ${toolName}. Find shared tools with tools.search.`);
    persistEvidence(ctx.runId, ctx.step || 0, sealed);
    noteToolCall(ctx.runId, { tool: toolName, args, refused: 'unknown tool', agentId: ctx.agent?.id });
    return sealed;
  }

  // Agency Frame membership: when a session is active, desktop/browser/MCP/vision (and similar)
  // may only touch docked in-frame surfaces; paused agency refuses those actions honestly.
  {
    const frameGate = checkAgencyFrameToolAccess(ctx.userId || 'local', toolName, tool);
    if (!frameGate.allowed) {
      const reason = agencyFrameRefusalMessage(frameGate);
      const sealed = sealRefusal(toolName, reason);
      sealed.evidence.agency_frame = {
        code: frameGate.code,
        family: frameGate.family || null,
        sessionId: frameGate.sessionId || null,
      };
      persistEvidence(ctx.runId, ctx.step || 0, sealed);
      noteToolCall(ctx.runId, { tool: toolName, args, refused: reason, agentId: ctx.agent?.id });
      return sealed;
    }
  }

  // Permission check (harness-enforced): an explicit `permissions.deny` / `allow` in the manifest (names, prefixes, groups)
  if (ctx.agent) {
    const perm = checkPermission(ctx.agent, toolName, tool);
    if (!perm.allowed) {
      const sealed = sealRefusal(toolName, perm.reason);
      persistEvidence(ctx.runId, ctx.step || 0, sealed);
      noteToolCall(ctx.runId, { tool: toolName, args, refused: perm.reason, agentId: ctx.agent?.id });
      return sealed;
    }
  }

  // Writ-system permission layer (deterministic, time-limited, receipt-chained)
  if (ctx.agent) {
    const writ = requestWrit(ctx.agent.id, toolName, toolName.toUpperCase());
    if (!writ.granted) {
      const sealed = sealRefusal(toolName, `writ denied: ${writ.reason}`);
      persistEvidence(ctx.runId, ctx.step || 0, sealed);
      noteToolCall(ctx.runId, { tool: toolName, args, refused: `writ denied: ${writ.reason}`, agentId: ctx.agent?.id });
      return sealed;
    }
    if (writ.writ?.id) consumeWrit(writ.writ.id);
  }

  if (FANOUT_TOOLS.has(toolName) && fanoutRuns.has(ctx.runId)) {
    const sealed = sealRefusal(toolName, `this run is one voice of a group of agents (a swarm, cipher, arena or strategy run): it may not start another group. Answer the task yourself, in plain words.`);
    persistEvidence(ctx.runId, ctx.step || 0, sealed);
    noteToolCall(ctx.runId, { tool: toolName, args, refused: 'fan-out inside a fan-out', agentId: ctx.agent?.id });
    return sealed;
  }

  // Budget reserve check — past 85%, only output tools allowed
  if (ctx.inReserve && tool.group !== 'output' && tool.risk !== 'approval') {
    const sealed = sealRefusal(toolName, 'REPORT RESERVE (harness): reads refuse past reserve — produce output or finish');
    persistEvidence(ctx.runId, ctx.step || 0, sealed);
    noteToolCall(ctx.runId, { tool: toolName, args, refused: 'budget reserve', agentId: ctx.agent?.id });
    return sealed;
  }

  if (callNeedsApproval(ctx.agent, tool, args || {}, ctx.runId)) {
    // round 20 (ruling 5): a money action is not queued past APPROVAL_CAP_THREAD pending cards on one thread or
    // APPROVAL_CAP_SUBJECT on one customer subject: it is refused with a plain message and an audit entry
    const capped = moneyApprovalCapped(toolName, ctx);
    if (capped) {
      try { ledger.record('fleet.approval_queue_refused', { tool: toolName, runId: ctx.runId, threadId: ctx.threadId || null, subjectSha: capped.subjectSha, scope: capped.scope, pending: capped.pending, cap: capped.cap }, 'fleet'); } catch (_) {}
      const sealed = sealRefusal(toolName, capped.message);
      persistEvidence(ctx.runId, ctx.step || 0, sealed);
      noteToolCall(ctx.runId, { tool: toolName, args, refused: `approval queue full (${capped.scope})`, agentId: ctx.agent?.id });
      return sealed;
    }
    const approvalId = randomUUID();
    // the run's seal is held for this approval (in memory only), so a person's yes can send the real recipient and body
    const runSeal = runSeals.get(ctx.runId);
    if (runSeal && PLACEHOLDER_RE.test(JSON.stringify(args ?? {}))) { approvalSeals.set(approvalId, runSeal); trimMap(approvalSeals, 2000); }
    db.prepare(`INSERT INTO approvals (id, run_id, thread_id, user_id, call_id, tool, args, status, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?)`).run(
      approvalId, ctx.runId, ctx.threadId, ctx.userId, approvalId, toolName, JSON.stringify(args), now()
    );
    const subjectId = subjectIdFor(ctx.runId);
    if (subjectId) { try { ensureApprovalSubjectColumn(); db.prepare('UPDATE approvals SET subject_id = ? WHERE id = ?').run(subjectId, approvalId); } catch (e) { console.error('fleet: approval subject:', e.message); } }
    // round 20 review: the cap key is stored on the row, so the customer / channel cap counts from the database after a restart
    if (approvalTtlKind(toolName) === 'money') { try { ensureApprovalCapColumn(); db.prepare('UPDATE approvals SET cap_key = ? WHERE id = ?').run(approvalCapKey(ctx), approvalId); } catch (e) { console.error('fleet: approval cap key:', e.message); } }
    linkReaskedApproval(approvalId, ctx.runId, toolName);
    broadcastFn('fleet', { type: 'approval_needed', approvalId, tool: toolName });
    return { result: { awaiting_approval: true, approvalId }, evidence: { executed: false, awaiting_approval: true } };
  }

  const t0 = now();
  const result = await withToolDeadline(tool, toolName, () => tool.execute
    ? tool.execute({ args }, ctx)
    : (tool.run ? tool.run(args, ctx) : { error: 'tool has no executor' }));
  const durationMs = now() - t0;

  if (isUntrustedSource(tool)) markTainted(ctx.runId, toolName);
  const sealed = sealToolResult(toolName, args, result, durationMs);
  sealed.evidence.clock_trusted = isClockTrusted();
  persistEvidence(ctx.runId, ctx.step || 0, sealed);
  noteToolCall(ctx.runId, { tool: toolName, args, result, ms: durationMs, agentId: ctx.agent?.id });
  return sealed;
}

function persistEvidence(runId, step, sealed) {
  try {
    const ev = sealed.evidence;
    db.prepare(`INSERT INTO harness_evidence (run_id, step, tool, args_hash, result_hash, evidence_sha, duration_ms, refused, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(runId, step, ev.tool || '', ev.sha8 || null, ev.sha256 || null, ev.evidence_sha || null,
           ev.duration_ms || null, ev.refused || null, now());
  } catch (e) {
    console.error('harness: evidence persist failed:', e.message);
  }
}

/** The error a stored tool message reports, or null: a result with an `error`, a timeout, or a tool crash. A refusal by
 *  policy (permission, writ, reserve, a person declining) is a decision, not a tool error. */
export function toolErrorOf(content) {
  let j = null;
  try { j = JSON.parse(content); } catch { /* bounded or clipped: fall back to the text */ }
  if (j && typeof j === 'object') {
    if (j.evidence?.refused) return /^tool crash:/.test(String(j.evidence.refused)) ? String(j.evidence.refused) : null;
    const r = j.result;
    if (r && typeof r === 'object' && !Array.isArray(r) && r.error) return String(typeof r.error === 'string' ? r.error : (r.error.message || JSON.stringify(r.error))).slice(0, 200);
    return null;
  }
  return resultFailed(content) === 'tool_error' ? 'tool error' : null;
}

/** The tool errors of a run that no later call of the same tool recovered from ("name: error; ..."), or null. */
export function unrecoveredToolError(runId, exclude = new Set()) {
  const open = new Map();
  for (const m of db.prepare("SELECT id, name, content FROM messages WHERE run_id = ? AND role = 'tool' ORDER BY id").all(runId)) {
    if (exclude.has(m.id)) continue;
    const err = toolErrorOf(m.content);
    if (err) open.set(m.name || 'tool', err); else open.delete(m.name || 'tool');
  }
  return open.size ? [...open].map(([n, e]) => `${n}: ${e}`).join('; ') : null;
}

/**
 * Every step of a run happens with its card-ledger origin set explicitly (never inherited: a queued run may be started
 * from another run's completion, inside that other agent's context).
 */
const runOrigin = new Map();
async function drive(runId, depth = 0) {
  const r = db.prepare('SELECT model FROM runs WHERE id = ?').get(runId);
  const origin = runOrigin.get(runId) || `agent:${String(r?.model || 'concierge').split(':')[0]}`;
  return originStore.run({ origin, via: [], run: runId }, () => driveRun(runId, depth));
}

/** affect: a run reached a terminal status (setRun), so its agent feels how it went. Once per run, before the receipt. */
const affectFelt = new Set();
function affectAfterRun(runId) {
  try {
    if (affectFelt.has(runId)) return;
    const run = db.prepare('SELECT model, user_id, thread_id, status, error FROM runs WHERE id = ?').get(runId);
    if (!run) return;
    const agent = getManifest(String(run.model || '').split(':')[0] || 'concierge');
    if (!agent || !affectOnFor(agent, runId) || isPrivate(agent) || isClinical(agent)) return;
    const task = db.prepare("SELECT content FROM messages WHERE thread_id = ? AND role = 'user' ORDER BY id DESC LIMIT 1").get(run.thread_id)?.content;
    // how good the reply looks, without a model (outcome-scorer.js signals, read through sense.js runQuality)
    let quality = null;
    if (run.status === 'done') {
      try {
        const reply = db.prepare("SELECT content FROM messages WHERE run_id = ? AND role = 'assistant' AND content IS NOT NULL ORDER BY id DESC LIMIT 1").get(runId)?.content || '';
        quality = runQuality(deterministicSignals({ threadId: run.thread_id, reply }));
      } catch (e) { console.error(`fleet affect quality ${runId}:`, e.message); }
    }
    affectFelt.add(runId); trimMap(affectFelt);
    affectRunEnd(agent, { runId, userId: run.user_id || 'local', task: typeof task === 'string' ? task : '', status: run.status, error: run.error || '', quality });
  } catch (e) { console.error(`fleet affect after run ${runId}:`, e.message); }
}
async function driveRun(runId, depth = 0) {
  const run = db.prepare('SELECT * FROM runs WHERE id = ?').get(runId);
  if (!run || run.status !== 'running') return;

  const agent = getManifest(run.model?.split(':')[0] || 'concierge') || getManifest('concierge');
  if (!agent) { setRun(runId, { status: 'error', error: 'Agent manifest not found' }); return; }

  const permitted = agentTools(agent);
  const userId = run.user_id || 'local';
  // `runs.model` is `agentId:model`; a model chosen for this run (startRun opts.model) wins over the manifest's, and
  // `default` lets the pool decide per call. Model names hold a colon too (qwen3:14b): take everything after the first.
  const chosen = String(run.model || '').slice(String(run.model || '').indexOf(':') + 1);
  const runModel = chosen && chosen !== 'default' ? chosen : (agent.model || null);

  // Clock-honesty check: warn if system clock is suspect at run start
  if (!isClockTrusted()) {
    const verdict = getLastVerdict();
    broadcastFn('integrity', {
      type: 'clock_suspect_during_run',
      runId, agentId: agent.id,
      drift_ms: verdict.drift_ms, verdict: verdict.verdict,
    });
  }

  // Harness: create run envelope for audit trail
  const lastUserMsg = db.prepare("SELECT id, content FROM messages WHERE thread_id = ? AND role = 'user' ORDER BY id DESC LIMIT 1").get(run.thread_id);
  const envelope = createRunEnvelope(runId, agent.id, lastUserMsg?.content || '');
  // Every agent may use every shared tool; the model is offered the most relevant few for this task (the
  // manifest's own list is pinned ahead), plus tools.search / tools.load to reach the rest. Rebuilt each step.
  // Vaughn's own words for what was built pin the tools that do it (glossary.js), ahead of the manifest's list
  let wordPins = [];
  try { wordPins = glossaryPins(lastUserMsg?.content || '').filter(n => permitted.some(t => t.name === n)); } catch (e) { console.error('fleet glossary pins:', e.message); }
  const baseTools = selectToolsForRun(permitted, lastUserMsg?.content || '', { max: Math.round(tunable('fleet.max_tools_per_run', 24)), pinned: [...wordPins, ...(Array.isArray(agent.tools) ? agent.tools.filter(n => !n.includes('*')) : [])] });
  if (baseTools.length < permitted.length) ledger.record('fleet.tools_offered', { agent: agent.id, runId, offered: baseTools.map(t => t.name), permitted: permitted.length }, 'fleet');

  // Clinical guardrail, inbound: a request for medical advice never reaches the model; the person gets the fixed referral
  const clinical = isClinical(agent), privateAgent = isPrivate(agent) || inheritedPrivacy.has(runId);
  // fixed replies (referrals) in the conversation's language, not English by default (round-6 audit 2026-12-08)
  const sessionLang = clinical ? sessionLanguage(runId, run.thread_id) : null;
  // round-8: the referral's emergency numbers come from the clinic's country (manifest `country:` or
  // CHANDRA_CLINIC_COUNTRY); null (unknown) gives "your local emergency number", never a guessed 911
  // round 21 follow-up: the patient's own country (the subject record's country, phone or address, the run's or the thread's)
  // decides the emergency numbers before the clinic's (clinical.js customerCountries); never text the model wrote
  const replyLang = { lang: sessionLang, country: clinical ? clinicCountry(agent) : undefined, ...(clinical ? patientContact(runId, run.thread_id) : {}) };
  if (clinical) warmEmergencyEmbedder();
  // round 23 (ruling 1): a message that came in through the inbound pipeline (startGuardedRun) was triaged there, on its raw words,
  // before it was stored sealed; that outcome decides here (for any agent: an emergency on a customer's line is answered with the
  // emergency referral and raised to staff, and nothing else runs). Other runs on a clinical agent keep the triage below.
  const guard = !(run.steps > 0) ? runGuards.get(runId) : null;
  if (guard) runGuards.delete(runId);
  // round 26: a turn that failed safe (judge down, a language no word list reads) gets the safety line and a person, and nothing else
  // runs (no model, no tool, no money), as on the desk and /api/support/answer; a check-in (a judge "yes" with nothing to back it) is
  // said first and the run goes on as usual
  // round 28 (ruling 3): also for a run whose guard was told to act (MCP run_agent, a fleet run without a subject): the r28 audit found
  // the fail-safe computed and logged there but the run handed to the model with no safety line
  if (guard && !guard.emergency && !guard.advice && guard.failSafe && (GUARDED_ORIGINS.has(guard.origin) || guard.act)) {
    noteRunEvent(runId, 'policy.inbound.fail_safe', { rule: guard.rule }, agent?.id);
    addMsg(run.thread_id, runId, { role: 'assistant', content: guard.reply });
    setRun(runId, { status: 'done', steps: 1 });
    broadcastFn('fleet', { type: 'done', runId, status: 'done', policy: 'inbound.fail_safe' });
    return;
  }
  if (guard && !guard.emergency && guard.checkIn && guard.reply) {
    noteRunEvent(runId, 'policy.inbound.check_in', { rule: guard.rule }, agent?.id);
    addMsg(run.thread_id, runId, { role: 'assistant', content: guard.reply });
  }
  if ((guard && (guard.emergency || (clinical && guard.advice))) || (!guard && clinical && !(run.steps > 0) && lastUserMsg?.content)) {
    // rules first; a local model judge when they are silent on a clinical-flavoured line (policy/clinical.js), sealed text only
    // round 11: the earlier turns of the thread are read too (the last three user turns, and each patient turn of a pasted transcript),
    // so an emergency said before the newest line, or inside one long message, is not missed; the thread's earlier messages come
    // oldest first, the newest user message not among them
    let chk;
    if (guard) chk = { blocked: true, emergency: !!guard.emergency, rule: guard.rule || (guard.emergency ? 'inbound.emergency' : 'inbound.advice') };
    else {
      let history = [];
      try { history = db.prepare("SELECT role, content FROM messages WHERE thread_id = ? AND id < ? AND role IN ('user', 'assistant') AND content IS NOT NULL ORDER BY id DESC LIMIT 14").all(run.thread_id, lastUserMsg.id).reverse(); } catch (e) { console.error('fleet clinical history:', e.message); }
      chk = await checkInboundWithJudge(lastUserMsg.content, { seal: sealFor(runId, agent), history });
    }
    if (chk.blocked) {
      noteClinicalBlock(runId, agent, 'inbound', chk.rule);
      // an emergency is answered with the emergency referral (911 / 988) and raised to staff, never a silent block
      const lang = guard ? guard.lang : clinicalLanguage(lastUserMsg.content, replyLang);
      if (chk.emergency) {
        noteRunEvent(runId, 'policy.clinical.emergency', { rule: chk.rule }, agent?.id);
        try { ledger.record('fleet.clinical_emergency', { agent: agent?.id, runId, rule: chk.rule }, 'fleet'); } catch (_) {}
        // a durable staff alert (row + signed receipt) first, then the broadcast its banner and toast listen for
        // a fail-safe alert (judge down, emergency words only) is raised once per thread within a window, so an outage does
        // not flood staff with one alert per line of the same conversation (pre-merge review I1); a rule-matched emergency
        // always raises its own
        let alert = null;
        // (round 11: the rule is `judge.fail_safe_emergency:<class>`; a second line of the SAME class on the thread is deduped, a line of
        // another class raises its own alert, which the thread's group folds in and re-notifies)
        if (String(chk.rule || '').startsWith('judge.fail_safe_emergency')) {
          const windowMs = Math.max(60_000, Number(process.env.CHANDRA_FAILSAFE_ALERT_WINDOW_MIN || 30) * 60_000);
          try { alert = getStaffAlerts().list({ open: true, limit: 200 }).find(x => x.threadId === run.thread_id && x.rule === chk.rule && Date.now() - Number(x.createdAt) < windowMs) || null; } catch (_) { alert = null; }
          if (alert) noteRunEvent(runId, 'policy.clinical.alert_deduped', { alertId: alert.id }, agent?.id);
        }
        if (!alert) alert = getStaffAlerts().raise({ kind: 'clinical_emergency', priority: 'urgent', agentId: agent?.id, runId, threadId: run.thread_id, rule: chk.rule, lang, source: 'fleet' });
        broadcastFn('fleet', { type: 'emergency_referral', runId, agentId: agent?.id, threadId: run.thread_id, rule: chk.rule, priority: 'urgent', lang, alertId: alert?.id || null });
      }
      addMsg(run.thread_id, runId, { role: 'assistant', content: guard?.reply || (chk.emergency ? emergencyReferralFor(lastUserMsg.content, replyLang) : referralFor(lastUserMsg.content, replyLang)) });
      setRun(runId, { status: 'done', steps: 1 });
      broadcastFn('fleet', { type: 'done', runId, status: 'done', policy: 'clinical' });
      return;
    }
  }

  // Owned routes (eyeoverthink-agency skill-first routing): a request Chandra already owns is answered by its learned
  // tool call instead of the model's first reply. Top-level, non-group runs only; the call still runs through
  // approvals, receipts and deadlines below. Every top-level decision is recorded with its reason.
  // A private or clinical agent is never answered by a learned route: the route's decision log keeps the task text, and a
  // route's reply would skip the clinical check on the model's words.
  // Decided BEFORE the perspective framing below: that framing is a model call for the model's benefit, and a routed run
  // asks no model (measured 2026-12-08: a sum answered by its skill with 0 model calls still took 8 s, all of it the
  // framing call running into its timeout before routing looked).
  let ownedCall = null, routedThisRun = false, routedSkill = null;
  if (depth === 0 && !(run.steps > 0) && !fanoutRuns.has(runId) && lastUserMsg?.content && !privateAgent && !clinical) {
    const route = routeFor(lastUserMsg.content, { permitted: new Set(permitted.map(t => t.name)) });
    recordDecision({ runId, agentId: agent.id, threadId: run.thread_id, task: lastUserMsg.content, decision: route ? 'routed' : 'no_route', route, why: route ? route.why : 'no owned route fits these words' });
    if (route) {
      routedThisRun = true;
      if (route.kind === 'skill') routedSkill = route.tool;
      ownedCall = { content: null, tool_calls: [{ id: `route_${runId.slice(0, 8)}`, function: { name: route.tool, arguments: route.args } }] };
      ledger.record('fleet.owned_route', { agent: agent.id, runId, tool: route.tool, kind: route.kind, why: route.why }, 'fleet');
      broadcastFn('fleet', { type: 'owned_route', runId, agentId: agent.id, tool: route.tool, kind: route.kind, why: route.why });
    }
  }

  // Perspective auto-assess: frame the run before the agent starts (top-level only). Not for a private agent: it would
  // hand the person's words to another store unsealed. Not for a routed run (see above).
  if (depth === 0 && lastUserMsg?.content && !privateAgent && !routedThisRun) {
    try {
      const assessment = await Promise.race([
        assessSituation({ task: lastUserMsg.content, agentId: agent.id, context: `agent=${agent.name}, role=${agent.role || 'general'}` }),
        new Promise((_, reject) => setTimeout(() => reject(new Error('perspective timeout')), 8000)),
      ]);
      if (assessment.perspectives?.length) {
        broadcastFn('perspective', { type: 'auto_assess', runId, agentId: agent.id, perspectives: assessment.perspectives, confidence: assessment.confidence });
        ledger.record('fleet.perspective_auto', { agent: agent.id, perspectives: assessment.perspectives, pattern: assessment.pattern_match, runId }, 'fleet');
      }
    } catch (_) {}
  }

  let narrationNudges = 0, loadNudged = false, skillFallback = null;
  const selectedNames = new Set([...baseTools, ...DISCOVERY_TOOLS].map(t => t.name));
  for (let step = run.steps || 0; step < MAX_STEPS; step++) {
    // a run cancelled from outside (cancelRun, or a parent that gave up on its delegate) stops at its next step
    if (step > (run.steps || 0) && db.prepare('SELECT status FROM runs WHERE id = ?').get(runId)?.status !== 'running') return;
    // Harness Law 3: Budget bands — fire warnings at 60/75/85%
    const { firedNow, inReserve, newFired } = budgetBands(step + 1, MAX_STEPS, envelope.budget.fired);
    envelope.budget.fired = newFired;
    envelope.budget.inReserve = inReserve;

    const hist = getHistory(run.thread_id);

    // Inject budget band directives as system messages
    for (const band of firedNow) {
      const directive = bandDirective(band);
      if (directive) {
        addMsg(run.thread_id, runId, { role: 'system', content: directive });
        ledger.record('fleet.budget_band', { agent: agent.id, band, step, runId }, 'fleet');
      }
    }

    // Intelligence: feel the last user message before each LLM call
    let emotionNote = '', feeling = null;
    const lastUser = [...hist].reverse().find(m => m.role === 'user');
    // (not for a private agent or one that opted out of the mood blocks: a heart reading is stored elsewhere)
    if (lastUser?.content && !privateAgent && !Array.isArray(agent.contextBlocks)) {
      try {
        feeling = heart.feel(lastUser.content);
        if (feeling.intensity > 0.1) {
          emotionNote = ` [User emotion: ${feeling.primary} (${Math.round(feeling.intensity * 100)}%), sentiment: ${feeling.sentiment > 0 ? 'positive' : feeling.sentiment < 0 ? 'negative' : 'neutral'}${feeling.sarcasm ? ', sarcasm detected' : ''}]`;
          ledger.record('fleet.feel', { agent: agent.id, primary: feeling.primary, intensity: feeling.intensity, step }, 'fleet');
          if (feeling.intensity > 0.3) memoryBridgeRef?.storeHeartReading(feeling).catch(() => {});
        }
      } catch (_) {}
    }
    // affect: before the first model call of a fresh run (not a resumed one), the agent's gut feeling about the task and
    // the person's message as Heart read it (the same reading, no second analysis)
    if (step === 0 && !(run.steps > 0) && affectOnFor(agent, runId) && !privateAgent && !clinical) {
      await affectRunStart(agent, { runId, userId, task: typeof lastUser?.content === 'string' ? lastUser.content : '', reading: feeling });
    }
    // the run's dials, read once (after the start feelings, or when a resumed run first steps again)
    if (!runDials.has(runId) && affectOnFor(agent, runId) && !privateAgent && !clinical) {
      const d = affectDials(agent.id);
      if (d) { runDials.set(runId, d); trimMap(runDials); }
    }

    const tools = offeredTools(baseTools, permitted, runId, agent).filter(t => !skillFallback || t.name !== skillFallback.tool);
    const canDiscover = tools.some(t => t.name === 'tools.search');
    const tail = emotionNote
      + (canDiscover
        ? `\n\nTools: you may use any of the ${permitted.length} tools Chandra shares; ${tools.length} are attached to this step. If you need one that is not attached, call tools.search, then tools.load, then call it. Never describe a tool result you did not get from a real call.`
        : `\n\nTools: only the ${tools.length} tools attached to this step are allowed for you. Never describe a tool result you did not get from a real call.`);
    // fitted to the machines that can take it: a prompt larger than every reachable window is never sent to be cut
    const fitArgs = { agent, userId, taskText: typeof lastUser?.content === 'string' ? lastUser.content : '', tail, tools, selected: selectedNames, model: runModel, runId, step };
    // no prompt is built for the owned call, nor on the step where a routed skill can reply by itself (it took 3.5 s);
    // the fallback below builds it when the skill cannot answer
    let fit = (ownedCall || routedSkill) ? null : await fittedPrompt({ ...fitArgs, history: getHistory(run.thread_id) });

    // a crystallized skill's result is the answer: reply with it directly — a model copying a number can garble it
    // (measured: the right 7006652 from the tool came back as "70066512" in the model's wording)
    if (routedSkill && !ownedCall) {
      const toolMsg = db.prepare("SELECT content FROM messages WHERE run_id = ? AND role = 'tool' ORDER BY id DESC LIMIT 1").get(runId);
      const direct = toolMsg?.content ? skillReply(routedSkill, toolMsg.content) : null;
      const failedSkill = routedSkill;
      routedSkill = null;
      if (!direct) {
        // The skill could not answer (since d79653b a result holding an integer past 2^53 is refused, ok:false): the model
        // answers this run instead, on the normal path, without the skill. Its failed call is the route's business
        // (settleRun), not this run's: the run is not marked unfinished for it.
        const failed = db.prepare("SELECT id, content FROM messages WHERE run_id = ? AND role = 'tool' AND name = ? ORDER BY id DESC LIMIT 1").get(runId, failedSkill);
        skillFallback = { tool: failedSkill, msgId: failed?.id ?? null };
        const why = (() => { try { const j = JSON.parse(failed?.content || ''); return String(j?.result?.error || j?.evidence?.refused || 'no usable answer'); } catch { return 'no usable answer'; } })();
        addMsg(run.thread_id, runId, { role: 'system', content: `[harness] Chandra's skill ${failedSkill} could not answer this (${why.slice(0, 200)}). Answer the request yourself; do not call ${failedSkill} again.` });
        ledger.record('fleet.owned_skill_fallback', { agent: agent.id, runId, tool: failedSkill, why: why.slice(0, 200) }, 'fleet');
        broadcastFn('fleet', { type: 'owned_skill_fallback', runId, agentId: agent.id, tool: failedSkill });
        fitArgs.tools = tools.filter(t => t.name !== failedSkill);
        fit = await fittedPrompt({ ...fitArgs, history: getHistory(run.thread_id) });
      }
      if (direct) {
        addMsg(run.thread_id, runId, { role: 'assistant', content: direct });
        ledger.record('fleet.owned_skill_reply', { agent: agent.id, runId }, 'fleet');
        setRun(runId, { status: 'done', steps: step + 1 });
        broadcastFn('fleet', { type: 'done', runId, status: 'done' });
        return;
      }
    }
    let res;
    if (ownedCall) { res = ownedCall; ownedCall = null; } else try {
      try { res = await chat(fit.messages, fit.tools, runModel, { runId, agentId: agent.id, agent }); }
      catch (e) {
        // the pool found every reachable window smaller than the prompt (it may only now know this PC is down): fit the
        // prompt again against what is reachable and try once more
        if (!contextTooSmall(e)) throw e;
        const again = await fittedPrompt({ ...fitArgs, history: getHistory(run.thread_id) });
        if (again.afterTokens >= fit.afterTokens) throw e;
        fit = again;
        res = await chat(fit.messages, fit.tools, runModel, { runId, agentId: agent.id, agent });
      }
    } catch (e) {
      // An owned route already did the work: when no machine is free to word the reply, answer from the tool's own result
      // instead of failing the run (measured 2026-12-07: five routed runs died this way while fraymus-home was busy).
      if (routedThisRun) {
        const toolMsg = db.prepare("SELECT name, content FROM messages WHERE run_id = ? AND role = 'tool' ORDER BY id DESC LIMIT 1").get(runId);
        if (toolMsg?.content && !resultFailed(toolMsg.content)) {
          let body = toolMsg.content; try { const j = JSON.parse(toolMsg.content); body = JSON.stringify(j.result ?? j, null, 1); } catch {}
          addMsg(run.thread_id, runId, { role: 'assistant', content: `Answered by Chandra's owned route (${toolMsg.name}). No model was free to word the reply (${String(e.message).slice(0, 120)}), so here is the result as the tool gave it:

${body.slice(0, 3000)}` });
          ledger.record('fleet.owned_route_reply_fallback', { agent: agent.id, runId, tool: toolMsg.name, error: String(e.message).slice(0, 200) }, 'fleet');
          setRun(runId, { status: 'done', steps: step + 1 });
          broadcastFn('fleet', { type: 'done', runId, status: 'done' });
          return;
        }
      }
      // Harness Law 2: Salvage on crash — persist partial history before death
      salvageOnCrash(runId, agent.id, e, step, run.thread_id);
      setRun(runId, { status: 'error', error: e.message });
      broadcastFn('fleet', { type: 'done', runId, status: 'error', error: e.message });
      if (depth === 0) try { recordOutcome({ success: false, summary: `${agent.id} crashed at step ${step}: ${e.message}` }); } catch (_) {}
      return;
    }

    // a call written out as text for a tool the agent holds is executed as the call it plainly is
    if (!res.tool_calls.length) {
      const recovered = recoverTextToolCall(res.content, tools);
      if (recovered) {
        res.tool_calls = [recovered];
        ledger.record('fleet.text_tool_call_recovered', { agent: agent.id, tool: recovered.function.name, step, runId }, 'fleet');
      }
    }
    // Clinical guardrail, outbound: a reply (or a message a tool call would send) that gives medical advice is replaced
    // by the fixed referral, and no tool call of that step runs
    if (clinical) {
      const chk = await checkOutboundWithJudge(res.content, res.tool_calls, { seal: sealFor(runId, agent) });
      if (chk.blocked) {
        noteClinicalBlock(runId, agent, 'outbound', chk.rule, chk.where);
        res = { content: referralFor(lastUserMsg?.content, replyLang), tool_calls: [] };
      }
    }
    addMsg(run.thread_id, runId, { role: 'assistant', content: res.content, tool_calls: res.tool_calls.length ? res.tool_calls : undefined });
    setRun(runId, { steps: step + 1 });
    broadcastFn('fleet', { type: 'step', runId, step: step + 1 });

    if (!res.tool_calls.length) {
      // Narration guard: a described-but-never-made tool call carries invented evidence. One nudge
      // to make the real call; if the model narrates again the run still ends, flagged unverified.
      const claimed = narratedToolCall(res.content, tools);
      // a reply that reports a tool this run really called is a summary, not a narration
      const reallyCalled = claimed && db.prepare("SELECT 1 FROM messages WHERE run_id = ? AND role = 'tool' AND name = ? LIMIT 1").get(runId, claimed);
      const narrated = reallyCalled ? null : claimed;
      if (narrated) {
        const nudged = narrationNudges < MAX_NARRATION_NUDGES;
        ledger.record('fleet.narrated_tool_call', { agent: agent.id, tool: narrated, step, runId, nudged }, 'fleet');
        broadcastFn('fleet', { type: 'narrated_tool_call', runId, agentId: agent.id, tool: narrated, nudged });
        addMsg(run.thread_id, runId, { role: 'system', content: nudged ? nudgeMessage(narrated, tools, permitted) : unverifiedMessage(narrated) });
        if (nudged) { narrationNudges++; continue; }
      }
      // Attached but never used: measured 2026-11-12 — an agent searched, loaded hermes.username_check, then ended the run
      // listing what it had loaded. One reminder to make the call that answers the task.
      if (!narrated && !loadNudged) {
        const loaded = runLoaded.get(runId);
        const used = loaded?.size ? db.prepare("SELECT DISTINCT name FROM messages WHERE run_id = ? AND role = 'tool'").all(runId).map(r => r.name) : [];
        if (loaded?.size && ![...loaded].some(n => used.includes(n))) {
          loadNudged = true;
          ledger.record('fleet.loaded_not_used', { agent: agent.id, loaded: [...loaded], step, runId }, 'fleet');
          addMsg(run.thread_id, runId, { role: 'system', content: `[harness] You attached ${[...loaded].join(', ')} but called none of them, so the task is not done. Call the one that answers the request now with real arguments, or say plainly that none of them can.` });
          continue;
        }
      }
      // A reply written after a tool failed, with no later call of that tool working, did not do what was asked: it
      // ends 'incomplete' (terminal, like a step-capped run) with the error noted, and success:false. Until 2026-12-07
      // such runs were 'done' / success:true because the model wrote something afterwards.
      const toolError = unrecoveredToolError(runId, skillFallback?.msgId != null ? new Set([skillFallback.msgId]) : new Set());
      if (toolError) {
        setRun(runId, { status: 'incomplete', error: `tool error not recovered: ${toolError}`.slice(0, 500) });
        broadcastFn('fleet', { type: 'done', runId, status: 'incomplete', error: toolError, harness: { steps: envelope.steps.length, evidence: true } });
        ledger.record('fleet.tool_error_unrecovered', { agent: agent.id, runId, step, error: sealRunText(runId, toolError.slice(0, 300)) }, 'fleet');
        if (depth === 0) try { recordOutcome({ success: false, summary: sealRunText(runId, `${agent.id} replied after a tool error it did not recover from: ${toolError.slice(0, 200)}`) }); } catch (_) {}
        return;
      }
      setRun(runId, { status: 'done' });
      broadcastFn('fleet', { type: 'done', runId, status: 'done', harness: { steps: envelope.steps.length, evidence: true } });
      // a reply flagged as invented tool output is never remembered: the first fabricated answer
      // (4211) was stored as an `outcome` memory and came back verbatim in a later, unrelated run
      if (!narrated) {
        try { autoRemember(agent, runId, lastUser?.content, res.content); } catch (e) { console.error('fleet: auto memory:', e.message); }
        if (!privateAgent) try { replayRecord(agent.id, lastUser?.content || '', agent.model, envelope.steps, 0.5, step + 1); } catch (_) {}
      }
      if (depth === 0) try { recordOutcome({ success: true, summary: `${agent.id} completed in ${step + 1} steps`, effectivePerspectives: null }); } catch (_) {}
      return;
    }

    // Phase D: parallel tool execution — safe tools with no approval run concurrently
    const canParallel = res.tool_calls.length > 1 &&
      res.tool_calls.every(tc => {
        const t = findTool(tc.function?.name);
        return t && !callNeedsApproval(agent, t, tc.function?.arguments || {}, runId) && !isUntrustedSource(t);
      });

    const executeOne = async (tc) => {
      const fn = tc.function;
      const ctx = {
        userId, agentId: agent.id, threadId: run.thread_id, runId, depth,
        step, agent, inReserve, customerId: subjectIdFor(runId), customerText: latestCustomerText(run.thread_id), customerTurns: latestCustomerTurns(run.thread_id), agentTexts: threadAgentTexts(run.thread_id),
        delegate: async (agentId, task) => {
          if (depth >= MAX_DEPTH) throw new Error('Delegation depth limit reached');
          return await delegateRun(userId, agentId, task, depth + 1, runId);
        },
      };

      let result;
      try {
        result = await executeTool(fn.name, fn.arguments || {}, ctx);
      } catch (e) {
        salvageOnCrash(runId, agent.id, e, step, run.thread_id);
        result = sealRefusal(fn.name, `tool crash: ${e.message}`);
        persistEvidence(runId, step, result);
      }

      recordStep(envelope, step, fn.name, fn.arguments || {}, result);

      try {
        chainAppend(agent.id, 'tool_call', {
          run_id: runId, step, tool: fn.name,
          evidence_sha: result?.evidence?.evidence_sha,
          executed: result?.evidence?.executed,
          clock_trusted: isClockTrusted(),
        });
      } catch (_) {}

      return { tc, fn, result };
    };

    let toolResults;
    if (canParallel) {
      const settled = await Promise.allSettled(res.tool_calls.map(executeOne));
      toolResults = settled.map(s => s.status === 'fulfilled' ? s.value : {
        tc: {}, fn: { name: 'unknown' },
        result: sealRefusal('unknown', `parallel exec failed: ${s.reason?.message || 'unknown'}`),
      });
      if (res.tool_calls.length > 1) {
        broadcastFn('fleet', { type: 'parallel_tools', runId, count: res.tool_calls.length, tools: res.tool_calls.map(tc => tc.function?.name) });
      }
    } else {
      toolResults = [];
      for (const tc of res.tool_calls) {
        toolResults.push(await executeOne(tc));
      }
    }

    let awaitingApproval = false;
    for (const { tc, fn, result } of toolResults) {
      if (result?.result?.awaiting_approval) {
        setRun(runId, { status: 'awaiting_approval' });
        awaitingApproval = true;
        break;
      }
      const resultStr = JSON.stringify(result);
      // a tool may declare a larger result bound (attachment.read returns a whole document page); capped at 16,000
      const limit = Math.min(16000, Math.max(4000, findTool(fn.name)?.maxResultChars || 4000));
      const bounded = boundResult(resultStr, fn.name, limit);
      addMsg(run.thread_id, runId, {
        role: 'tool', content: bounded.bounded.slice(0, Math.max(8000, limit + 400)),
        tool_call_id: tc.id || fn.name, name: fn.name,
      });
    }
    if (awaitingApproval) return;

    // A tool that owns the reply: what it returned already is what the person should be told (a job was
    // started, or refused for a stated reason). The model is not asked to paraphrase it — an 8B model
    // answered an accepted page job by pasting unrelated library code and calling it working.
    if (toolResults.length === 1) {
      const { fn, result } = toolResults[0];
      const def = tools.find(t => t.name === fn.name);
      let reply = def?.ownsReply === true && result?.evidence?.executed !== false ? result?.result?.replyToUser : null;
      if (clinical && typeof reply === 'string' && checkOutbound(reply).blocked) { noteClinicalBlock(runId, agent, 'outbound', checkOutbound(reply).rule, 'tool_reply'); reply = referralFor(lastUserMsg?.content, replyLang); }
      if (typeof reply === 'string' && reply.trim()) {
        addMsg(run.thread_id, runId, { role: 'assistant', content: reply.trim().slice(0, 4000) });
        setRun(runId, { status: 'done', steps: step + 1 });
        ledger.record('fleet.tool_owned_reply', { agent: agent.id, tool: fn.name, runId }, 'fleet');
        broadcastFn('fleet', { type: 'done', runId, status: 'done', harness: { steps: envelope.steps.length, evidence: true, replyFrom: fn.name } });
        try { autoRemember(agent, runId, lastUser?.content, reply.trim()); } catch (e) { console.error('fleet: auto memory:', e.message); }
        if (depth === 0) try { recordOutcome({ success: true, summary: `${agent.id} completed in ${step + 1} steps (reply from ${fn.name})`, effectivePerspectives: null }); } catch (_) {}
        return;
      }
    }
  }

  // Out of steps with every step spent on tool calls: the run would end with no reply at all (a delegating parent then
  // reads "[No response from agent]" — seen on every child of the 2026-12-05 storm). One last call with no tools offered
  // asks for the answer from what the run found.
  if (db.prepare('SELECT status FROM runs WHERE id = ?').get(runId)?.status === 'running') {
    const last = db.prepare("SELECT content FROM messages WHERE run_id = ? AND role = 'assistant' ORDER BY id DESC LIMIT 1").get(runId);
    if (!String(last?.content || '').trim()) {
      addMsg(run.thread_id, runId, { role: 'system', content: '[HARNESS] You have used all your steps. Write your answer now, in plain words, from what the tool results above show. Say plainly what you could not do. No more tool calls.' });
      try {
        const finFit = await fittedPrompt({ agent, userId, history: getHistory(run.thread_id), model: runModel, runId, step: MAX_STEPS });
        const fin = await chat(finFit.messages, [], runModel, { runId, agentId: agent.id, agent });
        if (clinical && checkOutbound(fin.content).blocked) { noteClinicalBlock(runId, agent, 'outbound', checkOutbound(fin.content).rule, 'final'); fin.content = referralFor(lastUserMsg?.content, replyLang); }
        if (String(fin.content || '').trim()) addMsg(run.thread_id, runId, { role: 'assistant', content: fin.content });
      } catch (e) { console.error(`[fleet] final answer for ${runId}:`, e.message); }
    }
  }
  // Out of steps is not success, even with a closing reply: until 2026-12-07 these runs ended 'done' with
  // recordOutcome success:true, so the fleet's "done" rate (55 of 60) overstated what was finished. 'incomplete' is
  // terminal (receipt, approvals), is never learned as an owned-route example (settleRun / recordExample take 'done'
  // only), and callers that wait still get the reply it wrote.
  setRun(runId, { status: 'incomplete', error: `ran out of steps (${MAX_STEPS})` });
  broadcastFn('fleet', { type: 'done', runId, status: 'incomplete', harness: { steps: envelope.steps.length, maxSteps: MAX_STEPS } });
  if (!privateAgent) try { replayRecord(agent.id, 'max_steps_reached', agent.model, envelope.steps, 0.3, MAX_STEPS); } catch (_) {}
  if (depth === 0) try { recordOutcome({ success: false, summary: `${agent.id} hit max steps (${MAX_STEPS}) without finishing` }); } catch (_) {}
}

const runQueue = [];
let queueProcessing = false;

/**
 * Round 23 (ruling 1): start a run on a customer's or patient's message through the ONE inbound pipeline (./inbound.js guardInbound:
 * origin, emergency triage on the raw words, PHI sealing of the text and attachments, language) — the same function the support desk
 * calls. The message is stored sealed; an emergency is answered with the emergency referral at the run's first step. Messages that
 * are not customer words (an operator's, on a non-clinical agent) go straight to startRun. POST /api/fleet/runs and the phone use it.
 * opts as startRun, plus attachments / images. → startRun's result plus `guard` (no text).
 */
/** Round 24: the name startGuardedRun is kept for its callers; every run start is guarded now (startRun). */
export const startGuardedRun = (...a) => startRun(...a);

// One seal per thread (memory only), so a value keeps one placeholder across the runs of a conversation.
const threadSeals = new Map();
function threadSealFor(threadId, agent, subject) {
  let s = threadId ? threadSeals.get(threadId) : null;
  if (!s) s = createInboundSeal({ subject: subject ?? null, clinical: agent.phiTerms || [] });
  return s;
}
// Round 24: the threads whose operator / agent lines the model may read restored (a non-private agent's own operator asked it, so
// its model sees the words as written; at rest they stay sealed). A customer's or a relayed line is never restored for the model.
const modelClearSeals = new Map();   // threadId -> seal

/**
 * Round 24 (ruling 1): THE run start. Every run, on every agent (clinical or not) and every subject shape (an object, plain text or
 * none), goes through the one inbound pipeline here (./inbound.js guardInbound: origin, emergency triage on the raw words, PHI sealing
 * of the text and attachments, language) before anything is stored or any model is asked. POST /api/fleet/runs, MCP run_agent
 * (runAgentAndWait), the phone relay, the scheduler, the home screen and every fan-out all reach the runtime through here; beginRun
 * (the half that writes) is private and takes only a guard result. Origins: 'relayed' (outside text: never authorises money),
 * 'customer' (a run about a subject: an object or a plain-text name), 'agent' (opts.origin, a model-written task), else 'operator'.
 * opts as before, plus attachments / images / route / origin. → { runId, threadId, guard } (the guard carries no text).
 */
export async function startRun(userId, agentId, message, threadId, opts = {}) {
  const agent = getManifest(agentId);
  if (!agent) throw new Error(`Unknown agent: ${agentId}`);
  const model = opts.model == null || opts.model === '' ? null : String(opts.model).trim();
  if (model && !/^[\w.\-/]+(:[\w.\-]+)?$/.test(model)) throw new Error(`Not a model name: ${model.slice(0, 80)}`);
  // a later run on a thread keeps the thread's subject (its contact details choose the emergency numbers)
  const subject = opts.subject ?? (threadId && threadSubjectName.has(threadId) ? threadSubjectName.get(threadId) : null);
  const subj = subject != null && typeof subject === 'object' ? subject : null;
  const hasSubject = (subj && (subj.id != null || subj.name != null)) || (typeof subject === 'string' && subject.trim() !== '');
  const origin = opts.untrustedInput ? 'relayed' : hasSubject ? 'customer' : opts.origin === 'agent' ? 'agent' : 'operator';
  const seal = threadSealFor(threadId, agent, subject);
  // round 28 (ruling 3): MCP run_agent and a fleet run without a subject (POST /api/fleet/runs: opts.guardAct) act on the guard's
  // fail-safe and check-in like the desk: the person's reply carries the safety line, and a fail-safe turn runs nothing
  const act = GUARDED_ORIGINS.has(origin) || opts.route === 'mcp' || opts.guardAct === true;
  const g = await guardInbound({ text: typeof message === 'string' ? message : contentText(message), attachments: opts.attachments || [], images: opts.images || [], origin, db,
    threadId: threadId || null, seal, contact: { customerCountry: subj?.country ?? null, phone: subj?.phone ?? null, address: subj?.address ?? null },
    clinicCountry: clinicCountry(agent), clinical: isClinical(agent),
    // round 26 (ruling 1): the clinical judge reads every customer or relayed line, and every line from an outside MCP client; an
    // operator's own runs (the home screen, the scheduler, a learned route) keep the round-25 gate, so a routed run asks no model
    // round 28: and every line of a run that acts on the guard (a fleet run without a subject through the API)
    askAll: act, act });
  const { attachments: _a, images: _i, guardAct: _ga, ...rest } = opts;
  const r = beginRun(userId, agentId, message, threadId, { ...rest, model }, g);
  recordInboundGuard(db, { route: opts.route || 'fleet', threadId: r.threadId, runId: r.runId }, g);
  // round 30 (gap 1): an emergency or a check-in of a known customer freezes their money on every channel (the desk reads it too)
  if ((g.emergency || g.checkIn) && subj?.id != null) recordSubjectSafety(db, subj.id, { kind: g.emergency ? 'emergency' : 'check-in', rule: g.rule || null, threadId: r.threadId });
  return { ...r, guard: { origin: g.origin, emergency: g.emergency, failSafe: !!g.failSafe, checkIn: !!g.checkIn, lang: g.lang, moneyAllowed: g.moneyAllowed, attachments: g.attachmentCount, attachmentsFailed: g.attachmentsFailed } };
}

/** The writing half of a run start: called only by startRun, with its guard result (never exported). */
function beginRun(userId, agentId, message, threadId, opts, g) {
  if (!isGuardResult(g)) throw new Error('a run starts only through startRun (the inbound guard)');
  const agent = getManifest(agentId);
  const model = opts.model || null;
  const tid = threadId || randomUUID();
  if (g.seal) { threadSeals.set(tid, g.seal); trimMap(threadSeals, 2000); }
  const clearForModel = !isPrivate(agent) && !GUARDED_ORIGINS.has(g.origin);
  if (clearForModel && g.seal) { modelClearSeals.set(tid, g.seal); trimMap(modelClearSeals, 2000); }
  if (!threadId) {
    // the title is listed everywhere: a private agent's, a customer's or a relayed thread gets a fixed name; an operator's its sealed words
    db.prepare('INSERT INTO threads (id, user_id, agent_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(tid, userId || 'local', agentId, isPrivate(agent) || !clearForModel ? `${agent.name || agentId} conversation` : (String(g.sealedText || '').slice(0, 100) || `${agent.name || agentId} conversation`), now(), now());
  }

  // round 23 (ruling 1) / round 24: the message is stored SEALED (the customer's words and their attachments' text as placeholders)
  addMsg(tid, null, { role: 'user', guard: g });

  const runId = randomUUID();
  db.prepare('INSERT INTO runs (id, thread_id, user_id, status, model, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(runId, tid, userId || 'local', 'running', `${agentId}:${model || agent.model || 'default'}`, now(), now());
  // opts.untrustedInput: the message is (or holds) outside text, e.g. a page relayed by the phone's model (round 16)
  if (opts.untrustedInput) markRunUntrustedInput(runId, opts.untrustedInput, tid);
  else if (threadHasUntrustedInput(tid)) markRunUntrustedInput(runId, 'earlier relayed content on this thread', tid);

  // opts.subject: who this run is about (a patient / customer name, or { id, name, aliases }). It scopes the run's
  // memories (only a hash is stored) and, for a private agent, its name is sealed out of every model call. A later run on
  // the same thread keeps the thread's subject.
  ensureRunPrivacyColumns();
  let subject = opts.subject ?? null;
  if (subject == null && threadId && threadSubjectName.has(threadId)) subject = threadSubjectName.get(threadId);
  let sKey = subjectKey(subject);
  if (!sKey && threadId) { try { sKey = db.prepare('SELECT subject FROM runs WHERE thread_id = ? AND subject IS NOT NULL ORDER BY created_at DESC LIMIT 1').get(threadId)?.subject || null; } catch (_) {} }
  if (sKey) { try { db.prepare('UPDATE runs SET subject = ? WHERE id = ?').run(sKey, runId); } catch (e) { console.error('fleet: run subject:', e.message); } }
  if (subject != null) { runSubjectName.set(runId, subject); threadSubjectName.set(tid, subject); trimMap(runSubjectName); trimMap(threadSubjectName); }
  if (g) {
    runGuards.set(runId, { emergency: g.emergency, advice: g.advice, failSafe: !!g.failSafe, checkIn: !!g.checkIn, rule: g.rule, reply: g.reply, lang: g.lang, origin: g.origin, act: !!g.act }); trimMap(runGuards, 500);
    // a private agent's model calls use the same seal, so the placeholders the store holds are the ones the model sees
    if (isPrivate(agent) && g.seal) { runSeals.set(runId, g.seal); trimMap(runSeals, 500); }
  }

  // Phase D: resource-aware scheduling — queue runs when system is under pressure
  // opts.pinTools: tools this run must have in reach from its first step (the caller knows the question needs them —
  // the home screen pins the system and AGI measurements so a model answers from data, not a template). Same set
  // tools.load fills, so they stay offered for the whole run.
  const pins = (Array.isArray(opts.pinTools) ? opts.pinTools : []).filter(n => typeof n === 'string' && findTool(n)).slice(0, 8);
  if (pins.length) runLoaded.set(runId, new Set(pins));
  // who the run's card time is charged to, decided now: a person's request (`api`) or, started by the fleet itself, the agent
  runOrigin.set(runId, currentOrigin()?.origin || null);
  while (runOrigin.size > 500) runOrigin.delete(runOrigin.keys().next().value);   // a run that outlives 500 newer ones falls back to its agent

  // A person waiting on an answer (`opts.interactive`: the home screen, chat) is never queued behind the fleet's own
  // autonomous work — the queue exists to shed background load, and a typed question is the load it is for.
  let queued = false;
  try {
    if (!opts.interactive && isResourceConstrained()) {
      const pressure = getResourcePressure();
      runQueue.push({ runId, userId, agentId, queuedAt: now() });
      broadcastFn('fleet', { type: 'run_queued', runId, agentId, queueLength: runQueue.length, pressure: pressure.level });
      setRun(runId, { status: 'queued' });
      queued = true;
      if (!queueProcessing) processQueue();
    }
  } catch (_) {}

  if (!queued) {
    broadcastFn('fleet', { type: 'run_started', runId, agentId });
    drive(runId, 0).catch(e => setRun(runId, { status: 'error', error: e.message }));
  }

  return { runId, threadId: tid };
}

async function processQueue() {
  if (queueProcessing) return;
  queueProcessing = true;
  while (runQueue.length > 0) {
    try {
      if (isResourceConstrained()) {
        await new Promise(r => setTimeout(r, 5000));
        continue;
      }
    } catch (_) {}
    const item = runQueue.shift();
    if (!item) break;
    const run = db.prepare('SELECT status FROM runs WHERE id = ?').get(item.runId);
    if (!run || run.status !== 'queued') continue;
    setRun(item.runId, { status: 'running' });
    broadcastFn('fleet', { type: 'run_dequeued', runId: item.runId, agentId: item.agentId, waitMs: now() - item.queuedAt });
    drive(item.runId, 0).catch(e => setRun(item.runId, { status: 'error', error: e.message }));
    await new Promise(r => setTimeout(r, 1000));
  }
  queueProcessing = false;
}

export function getQueueStatus() {
  return { queued: runQueue.length, processing: queueProcessing };
}

/**
 * Stop a fleet run: status `cancelled` (it stops at its next step) and any approval it is waiting on withdrawn, so no
 * card is left asking a person to approve work nobody will read. Returns false when the run had already ended.
 */
export function cancelRun(runId, reason = 'cancelled') {
  const run = db.prepare('SELECT status FROM runs WHERE id = ?').get(runId);
  if (!run || TERMINAL.has(run.status)) return false;
  db.prepare("UPDATE approvals SET status = 'cancelled', decided_at = ? WHERE run_id = ? AND status = 'pending'").run(now(), runId);
  setRun(runId, { status: 'cancelled', error: String(reason).slice(0, 300) });
  broadcastFn('fleet', { type: 'done', runId, status: 'cancelled', error: reason });
  return true;
}

/** The width rule for delegation, exported for tests: may `parentRunId` start a delegate for (agentId, task)? */
export function delegationAllowed(parentRunId, agentId, task) {
  const root = delegationRoot.get(parentRunId) || parentRunId;
  const used = delegationsByRoot.get(root) || { count: 0, tasks: new Set() };
  const key = `${agentId}|${String(task).trim().toLowerCase().replace(/\s+/g, ' ').slice(0, 300)}`;
  if (used.tasks.has(key)) return { ok: false, root, reason: `${agentId} was already given this task in this conversation; do not send it again. Use what it answered, or do the work yourself.` };
  if (used.count >= MAX_DELEGATIONS_PER_ROOT) return { ok: false, root, reason: `this conversation has already delegated ${used.count} times (limit ${MAX_DELEGATIONS_PER_ROOT}); answer with what you have.` };
  return { ok: true, root, key, used };
}

/** Count a delegation that delegationAllowed let through (the tally the width rule reads). */
export function recordDelegation(allowed) {
  allowed.used.count++; allowed.used.tasks.add(allowed.key);
  delegationsByRoot.set(allowed.root, allowed.used);
  while (delegationsByRoot.size > 500) delegationsByRoot.delete(delegationsByRoot.keys().next().value);
}

async function delegateRun(userId, agentId, task, depth, parentRunId = null) {
  const allowed = delegationAllowed(parentRunId, agentId, task);
  if (!allowed.ok) return `[Not delegated: ${allowed.reason}]`;
  if (!getManifest(agentId)) return `[Not delegated: there is no agent called ${agentId}. List agents with fleet tools, or do the work yourself.]`;
  recordDelegation(allowed);
  const tid = randomUUID();
  const agent = getManifest(agentId);
  // round 24 (ruling 1): a delegated task is a user line too (the parent's model may have copied the customer's words into it): it
  // goes through the inbound pipeline (origin 'agent': never authorises money) and is stored sealed; an emergency in it is answered
  // with the referral at the child's first step
  const seal = threadSealFor(null, agent, parentRunId ? runSubjectName.get(parentRunId) ?? null : null);
  const g = await guardInbound({ text: String(task ?? ''), origin: 'agent', db, threadId: null, seal, clinicCountry: clinicCountry(agent), clinical: isClinical(agent) });
  db.prepare('INSERT INTO threads (id, user_id, agent_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(tid, userId, agentId, `Delegated: ${String(g.sealedText || '').slice(0, 80)}`, now(), now());
  threadSeals.set(tid, seal); trimMap(threadSeals, 2000);
  if (!isPrivate(agent)) { modelClearSeals.set(tid, seal); trimMap(modelClearSeals, 2000); }
  addMsg(tid, null, { role: 'user', guard: g });   // model-written: never the customer's words

  const runId = randomUUID();
  db.prepare('INSERT INTO runs (id, thread_id, user_id, status, model, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(runId, tid, userId, 'running', `${agentId}:${agent?.model || 'default'}`, now(), now());
  runGuards.set(runId, { emergency: g.emergency, advice: g.advice, failSafe: !!g.failSafe, checkIn: !!g.checkIn, rule: g.rule, reply: g.reply, lang: g.lang, origin: g.origin }); trimMap(runGuards, 500);
  recordInboundGuard(db, { route: 'delegate', threadId: tid, runId }, g);

  delegationRoot.set(runId, allowed.root);
  while (delegationRoot.size > 2000) delegationRoot.delete(delegationRoot.keys().next().value);

  // A private parent's work stays private in the child: same subject (memory scope and sealed name), and the child is
  // sealed at least as strictly as the parent, whatever the child's own manifest says.
  if (parentRunId) {
    try {
      const parentAgent = getManifest(db.prepare('SELECT model FROM runs WHERE id = ?').get(parentRunId)?.model?.split(':')[0] || '');
      const sKey = runSubjectKey(parentRunId);
      if (sKey) db.prepare('UPDATE runs SET subject = ? WHERE id = ?').run(sKey, runId);
      if (runSubjectName.has(parentRunId)) runSubjectName.set(runId, runSubjectName.get(parentRunId));
      const mode = privacyMode(parentAgent);
      if (mode) {
        inheritedPrivacy.set(runId, mode === 'phi' || privacyMode(agent) === 'phi' ? 'phi' : 'pii');
        modelClearSeals.delete(tid);   // round 24: a private parent's child never reads its task restored
        db.prepare('UPDATE threads SET title = ? WHERE id = ?').run(`Delegated by ${parentAgent?.name || 'a private agent'}`, tid);
      }
      trimMap(inheritedPrivacy);
    } catch (e) { console.error('fleet: delegated privacy:', e.message); }
  }

  // the child gets a little less time than the tool call that waits for it, and is stopped — not abandoned — when it runs
  // out: an abandoned child kept running (and delegating) after its parent had moved on
  const limit = Math.max(30_000, TOOL_TIMEOUT_MS - 20_000);
  let timer;
  const outOfTime = await Promise.race([
    drive(runId, depth).then(() => false),
    new Promise(res => { timer = setTimeout(() => res(true), limit); timer.unref?.(); }),
  ]).finally(() => clearTimeout(timer));
  if (outOfTime) {
    cancelRun(runId, `delegated by another agent and stopped after ${Math.round(limit / 1000)} s`);
    return `[${agentId} did not finish within ${Math.round(limit / 1000)} s and was stopped. Do not send the task again; answer with what you have.]`;
  }

  // A delegated run that stops for a person's approval cannot finish inside this tool call: before this, the parent read
  // the child's empty step at once ("[No response from agent]") while the approval card stayed up, and approving it
  // restarted a child nobody was waiting for. Stop it and say what it needed.
  const status = db.prepare('SELECT status FROM runs WHERE id = ?').get(runId)?.status;
  if (status === 'awaiting_approval') {
    const pending = db.prepare("SELECT tool FROM approvals WHERE run_id = ? AND status = 'pending' ORDER BY created_at DESC LIMIT 1").get(runId);
    cancelRun(runId, `delegated run stopped: it needed approval for ${pending?.tool || 'a tool'}`);
    return `[${agentId} stopped: it wanted to use ${pending?.tool || 'a tool'}, which needs a person's approval, and a delegated task cannot wait for one. If that step is really needed, call the tool yourself so the person sees the request.]`;
  }

  const lastMsg0 = db.prepare("SELECT run_id, content FROM messages WHERE thread_id = ? AND role = 'assistant' AND content IS NOT NULL AND trim(content) <> '' ORDER BY id DESC LIMIT 1").get(tid);
  const lastMsg = lastMsg0 && { content: unsealRunText(lastMsg0.run_id, lastMsg0.content) };   // round 23: a private child's reply is stored sealed
  if (status === 'incomplete') {
    const why = db.prepare('SELECT error FROM runs WHERE id = ?').get(runId)?.error || '';
    const what = /^tool error not recovered/.test(why) ? `stopped after a tool failed (${why.replace(/^tool error not recovered: /, '').slice(0, 200)})` : 'ran out of steps before finishing';
    return `[${agentId} ${what}; what it found so far:]\n${lastMsg?.content || '(no answer written)'}`;
  }
  return lastMsg?.content || `[${agentId} finished without writing an answer]`;
}

export async function runAgentAndWait(userId, agentId, message, threadId, timeoutMs = 120_000, opts = {}) {
  // round 24: MCP run_agent, fan-outs and the goal executor start through the guarded startRun like every other caller
  const { runId, threadId: tid } = await startRun(userId, agentId, message, threadId, { ...(opts.subject != null ? { subject: opts.subject } : {}), route: opts.route || 'run_agent' });
  if (opts.fanout) { fanoutRuns.add(runId); while (fanoutRuns.size > 2000) fanoutRuns.delete(fanoutRuns.values().next().value); }
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    const run = db.prepare('SELECT status FROM runs WHERE id = ?').get(runId);
    if (!run || run.status === 'done' || run.status === 'incomplete' || run.status === 'error' || run.status === 'awaiting_approval') {
      const msgs = db.prepare("SELECT role, run_id, content FROM messages WHERE thread_id = ? AND role = 'assistant' ORDER BY id DESC LIMIT 1").all(tid);
      return { runId, threadId: tid, status: run?.status || 'unknown', lastReply: unsealRunText(msgs[0]?.run_id, msgs[0]?.content) || '' };
    }
    await new Promise(r => setTimeout(r, 500));
  }
  // The caller has stopped waiting: stop the run too. Left going it kept the model busy for nobody (a swarm's three timed-
  // out agents, a goal the executor already requeued) — the same orphan as the 2026-12-05 delegation storm.
  cancelRun(runId, `stopped: the caller waited ${Math.round(timeoutMs / 1000)} s`);
  const partial = db.prepare("SELECT run_id, content FROM messages WHERE thread_id = ? AND role = 'assistant' AND content IS NOT NULL AND trim(content) <> '' ORDER BY id DESC LIMIT 1").get(tid);
  return { runId, threadId: tid, status: 'timeout', lastReply: unsealRunText(partial?.run_id, partial?.content) || '' };
}

// ── Approval expiry (round-7 audit 2026-12-08) ──────────────────────────────────────────────────────────────────────────
// sends: sms / email / message / whatsapp tools and any *.send; money and bookings: refunds, cancellations, payments and
// clinic appointments. Other approvals keep no TTL. Hours from the env (CHANDRA_APPROVAL_TTL_SEND_H, default 24;
// CHANDRA_APPROVAL_TTL_MONEY_H, default 72) or the agent manifest's `approval_ttl_hours` (one number for both).
// sends: message tools (sms / email / messaging / whatsapp … except read actions), any *_send / .send_* / *.send tool,
// replies, forwards and publishing; money and bookings: refunds, cancellations, payments, clinic appointments, commerce
// publishing, Printify pushes and calendar cancellations (pre-merge review: widened). Other approvals keep no TTL.
const READ_ACTION = /[._](?:search|list|get|read|history|status|find|query|lookup|count|show|view|fetch)(?:$|[._])/i;
const SEND_APPROVAL_TOOL = /(?:^|[._])send(?:$|[._])|^send[A-Z_]|[a-z]Send(?:[A-Z_]|$)|[._](?:reply|forward)$|^(?:sms|email|mail|messaging|message|whatsapp|imessage|slack|telegram|twilio|outreach)\.|^publish(?:$|[._])|[._]publish(?:$|[._])/;
const MONEY_APPROVAL_TOOL = /^(?:support\.(?:refund|cancel\w*|credit|replace\w*|exchange)|clinic\.appointment\.|payments?\.|stripe\.|billing\.|shopify\.(?:refund|order\.cancel)|printify\.order|commerce\.publish_\w+|apparel\.printify_push|calendar\.cancel\w*)/i;
const ttlHours = (v, d) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : d; };
// Round-8 audit (2026-12-08): tools imported over MCP are named `server__tool` (mcp/client.js), so twilio__create_message,
// stripe__create_refund, shopify__refundCreate, paypal__issue_refund, square__payments_create … matched neither list and
// never expired. A name is now also read with `__` as a separator and its tool part on its own, and money / send verbs
// count anywhere in it (snake_case and camelCase). Round-8 security audit: every other approval (run_workflow,
// hermes.api_request, browser fill / click, social.post, push_files, sites.deploy, netlify.deploy …) never expired;
// now every approval gets a default TTL (CHANDRA_APPROVAL_TTL_DEFAULT_H, 72 h). A tool opts out only explicitly
// (CHANDRA_APPROVAL_TTL_OPTOUT=tool1,tool2 or the manifest's `approval_ttl_optout:` list), and each opt-out is
// written to the ledger (fleet.approval_ttl_optout).
const MONEY_SERVERS = /^(?:stripe|paypal|square|braintree|adyen|klarna|mollie|razorpay|wise|plaid|chargebee|recurly|paddle|lemonsqueezy|coinbase)$/i;
const MONEY_WORDS = /(?:^|[._-]|(?<=[a-z])(?=[A-Z]))(?:refund\w*|charge\w*|payments?|payout\w*|pay|transfer\w*|capture\w*|purchase\w*|checkout\w*|invoice_?pay\w*|subscription_?create|credit\w*|withdraw\w*|disburse\w*|reimburse\w*)(?=$|[._-]|[A-Z])|refund|Refund|[Rr]eimburse|[a-z]Payment|[a-z]Transfer|[a-z]Payout/;
const SEND_WORDS = /(?:^|[._-]|(?<=[a-z])(?=[A-Z]))(?:send\w*|reply|replies|forward\w*|create_?message|create_?draft|post_?message|post|publish\w*|comment\w*|notify\w*|message|messages|sms|email|mail|whatsapp|tweet|dm)(?=$|[._-]|[A-Z])|Send|Message|Comment|Post(?=[A-Z_]|$)/;
const SEND_SERVERS = /^(?:twilio|sendgrid|mailgun|postmark|resend|gmail|outlook|slack|discord|telegram|whatsapp|messagebird|vonage|plivo|intercom|zendesk|freshdesk|hubspot|mailchimp|imessage|sms|email|mail|messaging|message|outreach)$/i;
/** 'money' | 'send' | 'default' for a tool name (built-in `a.b.c` or MCP-imported `server__tool`). */
export function approvalTtlKind(tool) {
  const name = String(tool || '');
  const [server, rest] = name.includes('__') ? [name.slice(0, name.indexOf('__')), name.slice(name.indexOf('__') + 2)] : [null, name];
  const dotted = name.replace(/__/g, '.');
  if (MONEY_APPROVAL_TOOL.test(name) || MONEY_APPROVAL_TOOL.test(dotted) || (server && MONEY_SERVERS.test(server) && !READ_ACTION.test('.' + rest)) || MONEY_WORDS.test(rest)) return 'money';
  const reading = READ_ACTION.test(dotted) || READ_ACTION.test('.' + rest) || /^(?:get|list|search|read|find|fetch)[A-Z_]/.test(rest);
  if (!reading && (SEND_APPROVAL_TOOL.test(name) || SEND_APPROVAL_TOOL.test(dotted) || SEND_APPROVAL_TOOL.test(rest) || SEND_WORDS.test(rest) || (server && SEND_SERVERS.test(server)))) return 'send';
  return 'default';
}
const optedOut = new Set();
export function approvalTtlMs(tool, runId = null, env = process.env) {
  const name = String(tool || '');
  const kind = approvalTtlKind(name);
  let manifestH = null, agent = null;
  try {
    const run = runId ? db.prepare('SELECT model FROM runs WHERE id = ?').get(runId) : null;
    agent = run ? getManifest(String(run.model || '').split(':')[0]) : null;
  } catch (_) {}
  // round-8 review I7: a manifest's expiry settings count only from a shipped agents/*.md, an owner-saved override, or a
  // daemon override (whose safety fields are rebased from the shipped default) — never from the forge or an
  // unattributed file. Hours are capped at 720 (30 days); a value above the default is written to the ledger.
  const trusted = agent && (agent.source !== 'override' || agent.writtenBy === 'owner' || agent.writtenBy === 'daemon');
  if (trusted && agent.approval_ttl_hours != null) {
    manifestH = ttlHours(agent.approval_ttl_hours, null);
    if (manifestH != null) {
      manifestH = Math.min(720, manifestH);
      const def = kind === 'send' ? 24 : 72;
      if (manifestH > def) { const key = `hours|${agent.id}|${manifestH}`; if (!optedOut.has(key)) { optedOut.add(key); try { ledger.record('fleet.approval_ttl_long', { agent: agent.id, hours: manifestH, kind }, 'fleet'); } catch (_) {} } }
    }
  }
  const list = v => (Array.isArray(v) ? v : String(v || '').split(',')).map(x => String(x).trim()).filter(Boolean);
  const optout = [...list(env.CHANDRA_APPROVAL_TTL_OPTOUT), ...(trusted ? list(agent?.approval_ttl_optout) : [])];
  // Gauntlet r9 L-2 (2026-12-08): a money or send tool can no longer opt out (env or manifest): a refund approved and
  // left for a week must be asked again. The refused opt-out is written to the ledger (once per tool/agent per process).
  if (optout.includes(name) && (kind === 'money' || kind === 'send')) {
    const key = `refused|${name}|${agent?.id || ''}`;
    if (!optedOut.has(key)) { optedOut.add(key); try { ledger.record('fleet.approval_ttl_optout_refused', { tool: name, kind, agent: agent?.id || null, runId, source: list(agent?.approval_ttl_optout).includes(name) ? 'manifest' : 'env' }, 'fleet'); } catch (_) {} }
  } else if (optout.includes(name)) {
    const key = `${name}|${agent?.id || ''}`;
    if (!optedOut.has(key)) { optedOut.add(key); try { ledger.record('fleet.approval_ttl_optout', { tool: name, agent: agent?.id || null, runId, source: list(agent?.approval_ttl_optout).includes(name) ? 'manifest' : 'env' }, 'fleet'); } catch (_) {} }
    return null;
  }
  const h = manifestH ?? (kind === 'money' ? ttlHours(env.CHANDRA_APPROVAL_TTL_MONEY_H, 72) : kind === 'send' ? ttlHours(env.CHANDRA_APPROVAL_TTL_SEND_H, 24) : ttlHours(env.CHANDRA_APPROVAL_TTL_DEFAULT_H, 72));
  return Math.round(h * 3600_000);
}
// approvals.reasked_from / original_created_at: a request the agent made again after its approval expired points back at
// the expired one, and the card shows the age of the first request
let approvalReaskCols = false;
function ensureApprovalReaskColumns() {
  if (approvalReaskCols) return;
  try {
    const cols = db.prepare('PRAGMA table_info(approvals)').all().map(c => c.name);
    if (cols.length && !cols.includes('reasked_from')) db.exec('ALTER TABLE approvals ADD COLUMN reasked_from TEXT');
    if (cols.length && !cols.includes('original_created_at')) db.exec('ALTER TABLE approvals ADD COLUMN original_created_at INTEGER');
    if (cols.length) approvalReaskCols = true;
  } catch (e) { console.error('fleet: approvals re-ask columns:', e.message); }
}
/** A new approval of `tool` in `runId`: link it to the run's most recent expired approval of the same tool, if any. */
function linkReaskedApproval(approvalId, runId, tool) {
  try {
    ensureApprovalReaskColumns();
    const prev = db.prepare("SELECT id, created_at, original_created_at FROM approvals WHERE run_id = ? AND tool = ? AND status = 'expired' AND id <> ? ORDER BY decided_at DESC LIMIT 1").get(runId, tool, approvalId);
    if (prev) db.prepare('UPDATE approvals SET reasked_from = ?, original_created_at = ? WHERE id = ?').run(prev.id, prev.original_created_at || prev.created_at, approvalId);
  } catch (e) { console.error('fleet: approval re-ask link:', e.message); }
}
/** What an approval card shows about its age: hours since this request, since the first request (when it was re-asked
 *  after an earlier one expired), and the TTL that applies. */
export function approvalAge(a) {
  const t = now();
  const first = Number(a.original_created_at) || Number(a.created_at) || t;
  const ttl = approvalTtlMs(a.tool, a.run_id);
  return { age_hours: Math.round((t - Number(a.created_at || t)) / 360_000) / 10, original_created_at: a.original_created_at || a.created_at || null,
    original_age_hours: Math.round((t - first) / 360_000) / 10, reasked_from: a.reasked_from || null, ttl_hours: ttl ? Math.round(ttl / 360_000) / 10 : null };
}
// Expiry (pre-merge review I4): nothing runs; the row is marked expired and receipted, the thread gets an "approval
// expired" tool result, and the run is driven again so the agent prepares the call again with today's details (its new
// request is a fresh approval linked back here), instead of the old arguments being re-raised unchanged.
function expireApproval(a, ttl, userId, auth) {
  let args = {};
  try { args = JSON.parse(a.args || '{}'); } catch (_) {}
  const decider = userId || 'operator';
  const ageH = Math.round((now() - Number(a.created_at)) / 3600_000);
  const ttlH = Math.round(ttl / 3600_000);
  db.prepare("UPDATE approvals SET status = 'expired', decided_at = ? WHERE id = ? AND status = 'pending'").run(now(), a.id);
  approvalSeals.delete(a.id);
  receiptForApproval({ approvalId: a.id, runId: a.run_id, tool: a.tool, args, decision: 'expired', decidedBy: decider,
    decidedVia: auth ? { via: auth.via || null, tokenId: auth.tokenId || null } : null, requestedAt: a.created_at });
  noteToolCall(a.run_id, { tool: a.tool, args, refused: `approval expired (${ageH} h old, limit ${ttlH} h)`, approvalId: a.id, approvedBy: decider });
  const error = `This approval for ${a.tool} was requested ${ageH} h ago and expired after ${ttlH} h; nothing was done.`;
  addMsg(a.thread_id, a.run_id, { role: 'tool', tool_call_id: a.call_id || a.tool, name: a.tool, content: JSON.stringify({
    result: { expired: true, reason: `${error} If it is still wanted, prepare it again with up-to-date details; a person will be asked to approve the new request.` },
    evidence: { executed: false, approval_expired: true } }) });
  try { ledger.record('fleet.approval_expired', { tool: a.tool, runId: a.run_id, approvalId: a.id, ageH, ttlH }, 'fleet'); } catch (_) {}
  broadcastFn('fleet', { type: 'approval_expired', approvalId: a.id, tool: a.tool, runId: a.run_id });
  resumeAfterDecision(a, 'expiry');
  return { ok: false, status: 'expired', executed: false, expired: true, redriven: true, error };
}

// Approving executes the stored call. Before 2026-11-10 an approval only flipped the run back to
// 'running' and re-asked the model: the approved tool never ran (no tool message was ever written
// for it), so the model would call it again and raise a fresh approval. Now the human's yes runs
// exactly the call that was shown to them — same tool, same arguments — and the result goes into the
// thread before the agent continues. A rejection is written into the thread too, so the agent can
// say what did not happen instead of the run ending silently.
// `auth` (optional): { via, tokenId } of the bearer token that decided it; recorded in the signed receipt.
export async function decideApproval(userId, approvalId, approve, auth = null, { confirmAmount = null, confirmCurrency = null } = {}) {
  ensureApprovalSubjectColumn();
  // Approvals raised by autonomous runs (goal executor, daemon) are stored under user 'system'. The person running
  // Chandra decides those too: until 2026-12-04 the home screen's Approve sent no user, the lookup used 'local' only,
  // and every autonomous approval answered "Approval not found" (three creation.full_pipeline requests waited 9 days).
  const a = db.prepare("SELECT * FROM approvals WHERE id = ? AND (user_id = ? OR user_id = 'system')").get(approvalId, userId || 'local');
  if (!a) throw Object.assign(new Error('Approval not found'), { status: 404 });
  // round 29 (gap 2): a card someone already decided is a conflict (409), not a server error
  if (a.status !== 'pending') throw Object.assign(new Error('Already decided'), { status: 409 });
  // Round-7 audit (2026-12-08): an sms.send approved 8 days after it was requested still sent. A yes to a send, money or
  // booking call counts only within its TTL; after it the call does not run, the row is marked expired (receipted) and
  // the same call is asked again as a fresh approval, so a person decides it with today's context.
  const ttl = approve ? approvalTtlMs(a.tool, a.run_id) : null;
  if (ttl && Number(a.created_at) > 0 && now() - Number(a.created_at) > ttl) return expireApproval(a, ttl, userId, auth);
  // round 19: a yes to a card that flags an amount mismatch counts only with that amount confirmed; the card stays pending
  let confirmedAmount = null, confirmedCurrency = null, cardCurrencies = null, staffAmount = null;
  if (approve) {
    let cargs = {}; try { cargs = JSON.parse(a.args || '{}'); } catch (_) {}
    // round 29 (gap 2): a staff-typed amount is a plain positive number (digits, at most two decimals) or nothing at all; "120 dollars",
    // "17O", "1,70", "0xAA", "1e2", [170], {v:170}, true, a negative or zero are refused with the reason and nothing runs (until now a
    // value that was not a number was read as "approve as shown": "120 dollars" on a 170 card refunded 170). 'cancel' confirms a cancel.
    const sa = parseStaffAmount(confirmAmount, { cancelOk: !/^support\.refund/.test(a.tool) });
    if (sa.error) {
      let card0 = null; try { card0 = approvalCard(a, cargs, { approvedBy: 'human' }); } catch (_) { card0 = null; }
      return { ok: false, status: 'pending', executed: false, badAmount: true, httpStatus: 400, ...(card0 ? { card: card0 } : {}),
        error: `not run: ${sa.error}; nothing was refunded and the card stays pending. Approve again with confirmAmount as a plain amount (digits with up to two decimals, for example 120 or 120.50), or leave it out to approve the card as shown` };
    }
    confirmAmount = sa.value;
    // round 22 (ruling 2): a desk card whose amount is 'unclear' or in another currency ('foreign') carries no amount: it runs only with
    // the amount a person types (for 'foreign', converted to the order's currency, with that currency confirmed below). That amount is
    // then the call's amount, and every check below (cap at the customer's amount, withdrawal, currency) reads it.
    if (/^support\.refund/.test(a.tool) && cargs?.desk && ['unclear', 'foreign'].includes(cargs.desk.amountState) && (cargs.amount == null || cargs.amount === '')) {
      const n = Number(confirmAmount);
      if (confirmAmount == null || confirmAmount === '' || !Number.isFinite(n) || n <= 0) {
        const card0 = approvalCard(a, cargs, { approvedBy: 'human' });
        return { ok: false, status: 'pending', executed: false, needsConfirmAmount: true, ...(card0.currencyConfirmRequired ? { needsConfirmCurrency: !confirmCurrency } : {}), card: card0,
          error: `held for a person: the customer's amount is ${cargs.desk.amountState === 'foreign' ? `in ${cargs.desk.customerCurrency || 'another currency'}, not the order's` : 'unclear'}; approve again with confirmAmount: the amount to refund${card0.confirmCurrency ? ` in ${card0.confirmCurrency}, and confirmCurrency: ${card0.confirmCurrency}` : ''}` };
      }
      staffAmount = Math.round(n * 100) / 100;
      cargs = { ...cargs, amount: staffAmount };
    }
    const card = approvalCard(a, cargs, { approvedBy: 'human' });
    // round 30 (gap 3): a staff confirmCurrency is the card's (the order's) currency or nothing: "EUR" on a USD card was ignored and 80
    // USD refunded. A mismatch is refused with 400 and the reason; nothing runs and the card stays pending.
    if (/^support\.(?:refund|cancel)/.test(a.tool) && confirmCurrency != null && String(confirmCurrency).trim() !== '') {
      const oc = String(card?.confirmCurrency || card?.currency?.order || 'USD').toUpperCase();
      const typedCur = typeof confirmCurrency === 'string' ? confirmCurrency.trim().toUpperCase() : null;
      if (typedCur !== oc) {
        return { ok: false, status: 'pending', executed: false, badCurrency: true, httpStatus: 400, card,
          error: `not run: confirmCurrency ${JSON.stringify(confirmCurrency)?.slice(0, 20)} is not this card's currency (${oc}); nothing was refunded and the card stays pending. Type the amount in ${oc} and confirm ${oc}, or leave confirmCurrency out` };
      }
    }
    // round-19 review: the customer took it back — an approval cannot run it (the card stays; a person can deny it)
    // round-19 final review: an amount above what the customer asked for cannot be approved — only the customer can ask for more
    if (card.capped) return { ok: false, status: 'pending', executed: false, capped: true, card, error: `the amount is above what the customer asked for (${card.mismatchWhy}); only the customer can ask for more. Deny it, or have the agent propose the customer's amount.` };
    if (card.withdrawn) return { ok: false, status: 'pending', executed: false, withdrawn: true, reopened: !!card.reopened, card, error: card.reopened ? `the customer wrote again after this card was raised (${card.mismatchWhy}); it is re-opened with their new words and cannot be approved as it stands.` : `the customer withdrew this (${card.mismatchWhy || 'withdrawn'}); it cannot be approved. Deny it, or ask the customer again.` };
    if (card.confirmAmountRequired) {
      const want = card.confirmAmount ?? card.proposed;
      const ok = want === 'cancel' ? String(confirmAmount ?? '').toLowerCase() === 'cancel'
        : want != null && confirmAmount != null && confirmAmount !== '' && Number.isFinite(Number(confirmAmount)) && Math.abs(Number(confirmAmount) - Number(want)) < 0.005;
      if (!ok) {
        return { ok: false, status: 'pending', executed: false, needsConfirmAmount: true, card,
          error: `held for a person: ${card.mismatchWhy || 'the customer did not state this'}; approve again with confirmAmount: ${want ?? 'the amount'} to run it` };
      }
      confirmedAmount = want;
    }
    // round 20 (ruling 2): an amount in another currency than the order's is cleared only on a card that showed both currencies,
    // with the amount confirmed in the ORDER's currency (the converted amount); a confirmed number alone does not clear it
    if (card.currencyConfirmRequired) {
      const want = String(card.confirmCurrency || '').toUpperCase();
      if (!want || String(confirmCurrency ?? '').trim().toUpperCase() !== want) {
        return { ok: false, status: 'pending', executed: false, needsConfirmCurrency: true, card,
          error: `held for a person: the customer named ${(card.currency?.foreign || []).join(', ') || 'another currency'} on an order in ${want || 'another currency'}. Nothing is converted automatically: set the amount to the converted ${want} amount, then approve with confirmAmount and confirmCurrency: ${want}` };
      }
      confirmedCurrency = want; cardCurrencies = Array.isArray(card.cardCurrencies) ? card.cardCurrencies : null;
    }
    // round 27 (ruling 3): a refund amount a person typed (or the card's own amount) above what is allowed is refused BEFORE anything
    // runs: the card stays pending with the reason (until then a typed 500 on a $400 card was marked approved, the gate denied it inside
    // the tool, the route still said executed: true, and the correct 400 then got "Already decided")
    if (/^support\.refund/.test(a.tool)) {
      const typed = confirmAmount != null && confirmAmount !== '' && Number.isFinite(Number(confirmAmount)) ? Math.round(Number(confirmAmount) * 100) / 100 : null;
      const cardAmount = staffAmount == null && cargs.amount != null && cargs.amount !== '' && Number.isFinite(Number(cargs.amount)) ? Number(cargs.amount) : null;
      const fmt = v => Number(v).toFixed(2);
      let why = null;
      if (typed != null && cardAmount != null && Math.abs(typed - cardAmount) >= 0.005) why = `the card is for ${fmt(cardAmount)}; a different amount (${fmt(typed)}) cannot be approved on it. Only the customer can change the amount; deny it, or approve it as shown`;
      const amt = typed ?? staffAmount ?? cardAmount;
      if (!why && amt != null) {
        const limits = [];
        if (card.remainingRefundable != null && Number.isFinite(Number(card.remainingRefundable))) limits.push([Number(card.remainingRefundable), 'what is left to refund on the order']);
        if (card.maxRefundable != null && Number.isFinite(Number(card.maxRefundable))) limits.push([Number(card.maxRefundable), "the customer's amount minus what already ran"]);
        const asked = (Array.isArray(card.customerAsked) ? card.customerAsked : []).map(Number).filter(Number.isFinite);
        if (asked.length && !card.currencyConfirmRequired && card.amountState !== 'foreign') limits.push([Math.max(...asked), 'what the customer asked for']);
        const over = limits.filter(([lim]) => amt > lim + 0.005).sort((x, y) => x[0] - y[0])[0];
        if (over) why = `the amount ${fmt(amt)} is more than ${over[1]} (${fmt(over[0])}); nothing ran and the card stays pending. Approve again with an allowed amount, or deny it`;
      }
      if (why) return { ok: false, status: 'pending', executed: false, overAllowed: true, card, error: `held for a person: ${why}` };
    }
  }
  db.prepare('UPDATE approvals SET status = ?, decided_at = ? WHERE id = ?')
    .run(approve ? 'approved' : 'rejected', now(), approvalId);
  const decider = userId || 'operator';
  const decidedVia = auth ? { via: auth.via || null, tokenId: auth.tokenId || null } : null;
  if (!approve) {
    approvalSeals.delete(approvalId);
    receiptForApproval({ approvalId, runId: a.run_id, tool: a.tool, args: (() => { try { return JSON.parse(a.args || '{}'); } catch { return {}; } })(), decision: 'rejected', decidedBy: decider, decidedVia, requestedAt: a.created_at });
    noteToolCall(a.run_id, { tool: a.tool, args: (() => { try { return JSON.parse(a.args || '{}'); } catch { return {}; } })(), refused: 'a person declined it', approvalId, approvedBy: decider });
    addMsg(a.thread_id, a.run_id, { role: 'tool', tool_call_id: a.call_id || a.tool, name: a.tool, content: JSON.stringify({ result: { rejected: true, reason: 'A person declined this action. It did not run.' }, evidence: { executed: false } }) });
    resumeAfterDecision(a, 'rejection', { approved: false });
    return { ok: true, status: 'rejected', executed: false };
  }
  const tool = toolRegistry.find(t => t.name === a.tool);
  const run = db.prepare('SELECT * FROM runs WHERE id = ?').get(a.run_id);
  const agent = getManifest(run?.model?.split(':')[0] || 'concierge') || null;
  let args = {};
  try { args = JSON.parse(a.args || '{}'); } catch (e) { console.error('fleet: approval args unreadable:', e.message); }
  // round 22: the amount a person typed on an unclear / other-currency desk card is the call's amount (and what the receipt records)
  if (staffAmount != null) args = { ...args, amount: staffAmount };
  // the approved values go out: recipients and body unsealed at execution only (never into the thread or the model);
  // `args` (sealed) is what the thread, the receipts' hashes and the ledger keep
  const heldSeal = approvalSeals.get(approvalId);
  approvalSeals.delete(approvalId);
  const execArgs = heldSeal ? unsealSendFields(args, heldSeal) : args;
  // Frame membership follows the human approver — not autonomous `system` rows.
  const frameOwner = (a.user_id && a.user_id !== 'system') ? a.user_id : (userId || 'local');
  const frameGate = checkAgencyFrameToolAccess(frameOwner, a.tool, tool);
  if (tool && !frameGate.allowed) {
    const reason = agencyFrameRefusalMessage(frameGate);
    const sealed = sealRefusal(a.tool, reason);
    sealed.evidence.approved_by_human = true;
    sealed.evidence.approval_id = approvalId;
    sealed.evidence.agency_frame = {
      code: frameGate.code,
      family: frameGate.family || null,
      sessionId: frameGate.sessionId || null,
    };
    persistEvidence(a.run_id, run?.steps || 0, sealed);
    noteToolCall(a.run_id, { tool: a.tool, args, refused: reason, approvalId, approvedBy: decider, agentId: agent?.id });
    sealed.evidence.receipt = receiptForApproval({
      approvalId, runId: a.run_id, tool: a.tool, args, decision: 'approved',
      result: { refused: reason, agency_frame: sealed.evidence.agency_frame },
      ms: 0, decidedBy: decider, decidedVia, agentId: agent?.id, requestedAt: a.created_at,
    });
    ledger.record('fleet.approved_tool_refused_frame', { tool: a.tool, runId: a.run_id, approvalId, code: frameGate.code }, 'fleet');
    addMsg(a.thread_id, a.run_id, {
      role: 'tool', tool_call_id: a.call_id || a.tool, name: a.tool,
      content: JSON.stringify(sealed).slice(0, 8000),
    });
    resumeAfterDecision(a, 'frame refusal');
    return {
      ok: true,
      status: 'approved',
      executed: false,
      refused: reason,
      agency_frame: sealed.evidence.agency_frame,
      error: reason,
    };
  }

  const t0 = now();
  // the customer this approval was raised for: stored on the row, else (an older row) the run's subject if still held
  const boundCustomer = a.subject_id || subjectIdFor(a.run_id) || null;
  let result;
  try {
    const perm = agent ? checkPermission(agent, a.tool, tool) : { allowed: true };
    if (!tool) result = { error: `tool ${a.tool} is no longer registered` };
    // the manifest is checked again at call time: a deny added after the request was raised still stops it
    else if (!perm.allowed) result = { error: perm.reason };
    else if (CUSTOMER_BOUND_TOOL.test(a.tool) && !boundCustomer) result = { error: 'the verified customer of this run is no longer held; nothing was done. Ask again in a conversation with a verified customer.' };
    else if (sendFieldsSealed(execArgs)) result = { error: 'the real recipient or message for this approval is no longer held (the server restarted since it was requested); nothing was sent. Ask the agent to prepare it again.' };
    else result = await withToolDeadline(tool, a.tool, () => tool.execute ? tool.execute({ args: execArgs }, {
      runId: a.run_id, threadId: a.thread_id, userId: frameOwner, agent, agentId: agent?.id, customerId: boundCustomer,
      approvedBy: 'human', approvedByUserId: frameOwner, approvalId, customerText: latestCustomerText(a.thread_id), customerTurns: latestCustomerTurns(a.thread_id), agentTexts: threadAgentTexts(a.thread_id), cardCreatedAt: Number(a.created_at) || null, ...(confirmedAmount != null ? { confirmedAmount } : {}),
      ...(confirmedCurrency ? { confirmedCurrency, cardCurrencies } : {}),
    })
      : (tool.run ? tool.run(execArgs, { runId: a.run_id, agent }) : { error: 'tool has no executor' }));
  } catch (e) {
    result = { error: String(e.message || e).slice(0, 400) };
  }
  // Workflow (and similar) membership refusals inside the executor are not executions.
  if (result?.agency_frame_refused) {
    const reason = String(result.error || 'Agency Frame membership gate refused this tool');
    const sealed = sealRefusal(a.tool, reason);
    sealed.evidence.approved_by_human = true;
    sealed.evidence.approval_id = approvalId;
    sealed.evidence.agency_frame = result.agency_frame || null;
    persistEvidence(a.run_id, run?.steps || 0, sealed);
    noteToolCall(a.run_id, { tool: a.tool, args, refused: reason, approvalId, approvedBy: decider, agentId: agent?.id });
    sealed.evidence.receipt = receiptForApproval({
      approvalId, runId: a.run_id, tool: a.tool, args, decision: 'approved',
      result: { refused: reason, agency_frame: result.agency_frame || null },
      ms: now() - t0, decidedBy: decider, decidedVia, agentId: agent?.id, requestedAt: a.created_at,
    });
    ledger.record('fleet.approved_tool_refused_frame', { tool: a.tool, runId: a.run_id, approvalId, code: result.agency_frame?.code }, 'fleet');
    addMsg(a.thread_id, a.run_id, { role: 'tool', tool_call_id: a.call_id || a.tool, name: a.tool, content: JSON.stringify(sealed).slice(0, 8000) });
    resumeAfterDecision(a, 'frame refusal');
    return {
      ok: true,
      status: 'approved',
      executed: false,
      refused: reason,
      agency_frame: result.agency_frame || null,
      error: reason,
    };
  }
  if (tool && isUntrustedSource(tool)) markTainted(a.run_id, a.tool);
  const sealed = sealToolResult(a.tool, args, result, now() - t0);
  sealed.evidence.approved_by_human = true;
  sealed.evidence.approval_id = approvalId;
  persistEvidence(a.run_id, run?.steps || 0, sealed);
  noteToolCall(a.run_id, { tool: a.tool, args, result, ms: now() - t0, approvalId, approvedBy: decider, agentId: agent?.id });
  sealed.evidence.receipt = receiptForApproval({ approvalId, runId: a.run_id, tool: a.tool, args, decision: 'approved', result, ms: now() - t0, decidedBy: decider, decidedVia, agentId: agent?.id, requestedAt: a.created_at });
  ledger.record('fleet.approved_tool_executed', { tool: a.tool, runId: a.run_id, approvalId, ok: !result?.error }, 'fleet');
  addMsg(a.thread_id, a.run_id, { role: 'tool', tool_call_id: a.call_id || a.tool, name: a.tool, content: JSON.stringify(sealed).slice(0, 8000) });
  resumeAfterDecision(a, 'approval', { approved: true, result });
  // round 27 (ruling 3): `executed` says what the tool did: a call that reports it did not run (a money gate's deny) is never "executed"
  const ran = !(result && typeof result === 'object' && (result.executed === false || result.evidence?.executed === false));
  return { ok: true, status: 'approved', executed: ran, error: result?.error || (ran ? null : (result?.reasons || []).join('; ') || 'the tool did not run'), result: sealed.result };
}

// ── Round 22 (ruling 1): the support desk's held cards in the SAME approval queue ───────────────────────────────────────────────
// The desk (server/support/desk.js) answers a verified customer channel itself (no model run loop). Each ticket has one fleet thread
// (agent_id 'support-desk', owned by the operator so it shows in the fleet panel) and one desk run (model 'support-desk:desk'). The
// customer's turns go into the thread as origin 'customer' (what the money gate reads at approval time), the desk's replies as
// 'assistant'. A held card is queued here through the same cap as a fleet call (moneyApprovalCapped: 5 per conversation, 20 per
// customer, 10 anonymous) with the customer's id on the row; staff decide it with decideApproval (POST /api/fleet/approvals/:id).
// After a decision a desk run is never driven by a model: the desk's hook is told instead, and the run rests.
export const DESK_AGENT_ID = 'support-desk';
const isDeskRun = runId => { try { return String(db.prepare('SELECT model FROM runs WHERE id = ?').get(runId)?.model || '').startsWith(DESK_AGENT_ID + ':'); } catch { return false; } };
let deskDecisionHook = null;
/** The desk's listener for decisions on its cards: fn({ approval, approved, result, kind }). */
export function setDeskDecisionHook(fn) { deskDecisionHook = typeof fn === 'function' ? fn : null; }
/** After a person's decision (or an expiry): a fleet run is driven again; a desk run rests and the desk is told. */
function resumeAfterDecision(a, kind, { approved = false, result = null } = {}) {
  if (isDeskRun(a.run_id)) {
    try { const left = db.prepare("SELECT COUNT(*) AS n FROM approvals WHERE run_id = ? AND status = 'pending'").get(a.run_id).n; setRun(a.run_id, { status: left ? 'awaiting_approval' : 'done' }); } catch (_) {}
    try { deskDecisionHook?.({ approval: a, approved, result, kind }); } catch (e) { console.error('fleet: desk decision hook:', e.message); }
    return;
  }
  setRun(a.run_id, { status: 'running' });
  drive(a.run_id).catch(e => console.error(`fleet: drive after ${kind} failed:`, e.message));
}
/** A ticket's thread and desk run. `subject`: { id } of the verified customer (stored as the run's subject: the cap key). */
export function openDeskThread({ userId = 'local', title = 'Support desk ticket', subject = null } = {}) {
  const tid = randomUUID(), runId = randomUUID(), t = now();
  db.prepare('INSERT INTO threads (id, user_id, agent_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)').run(tid, userId || 'local', DESK_AGENT_ID, String(title).slice(0, 100), t, t);
  db.prepare('INSERT INTO runs (id, thread_id, user_id, status, model, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(runId, tid, userId || 'local', 'done', `${DESK_AGENT_ID}:desk`, t, t);
  ensureRunPrivacyColumns();
  const sKey = subjectKey(subject);
  if (sKey) db.prepare('UPDATE runs SET subject = ? WHERE id = ?').run(sKey, runId);
  if (subject != null) { runSubjectName.set(runId, subject); threadSubjectName.set(tid, subject); trimMap(runSubjectName); trimMap(threadSubjectName); }
  return { threadId: tid, runId };
}
/** A line on a desk thread: the customer's (origin 'customer') or the desk's reply (role 'assistant'). */
export function addDeskMessage(threadId, runId, role, content, origin = null) {
  addMsg(threadId, runId, { role, content: String(content ?? ''), ...(origin ? { origin } : {}) });
  try { db.prepare('UPDATE threads SET updated_at = ? WHERE id = ?').run(now(), threadId); } catch (_) {}
}
/** Round 24: the customer's line on a desk thread, written only from its guardInbound result (the sealed text, the guard's origin). */
export function addDeskUserMessage(threadId, runId, g) {
  addMsg(threadId, runId, { role: 'user', guard: g });
  try { db.prepare('UPDATE threads SET updated_at = ? WHERE id = ?').run(now(), threadId); } catch (_) {}
}
/** Queue a desk card as an approval: { approvalId } | { refused, scope, message } (cap reached, or the queue could not be read). */
export function queueDeskApproval({ userId = 'local', threadId, runId, tool, args, subjectId = null }) {
  const ctx = { threadId, runId };
  const capped = moneyApprovalCapped(tool, ctx);
  if (capped) {
    try { ledger.record('fleet.approval_queue_refused', { tool, runId, threadId, subjectSha: capped.subjectSha, scope: capped.scope, pending: capped.pending, cap: capped.cap, source: DESK_AGENT_ID }, 'fleet'); } catch (_) {}
    return { refused: true, scope: capped.scope, message: capped.message };
  }
  const approvalId = randomUUID();
  db.prepare(`INSERT INTO approvals (id, run_id, thread_id, user_id, call_id, tool, args, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?)`)
    .run(approvalId, runId, threadId, userId || 'local', approvalId, tool, JSON.stringify(args ?? {}), now());
  if (subjectId) { ensureApprovalSubjectColumn(); db.prepare('UPDATE approvals SET subject_id = ? WHERE id = ?').run(String(subjectId).slice(0, 120), approvalId); }
  if (approvalTtlKind(tool) === 'money') { ensureApprovalCapColumn(); db.prepare('UPDATE approvals SET cap_key = ? WHERE id = ?').run(approvalCapKey(ctx), approvalId); }
  setRun(runId, { status: 'awaiting_approval' });
  broadcastFn('fleet', { type: 'approval_needed', approvalId, tool, source: DESK_AGENT_ID });
  return { approvalId };
}
/** Round 29 (gap 2): read a staff-typed confirmAmount. → { value } (null when absent: null, undefined or a blank string; a number; or
 *  'cancel' when cancelOk) or { error }. A plain positive amount only: a JS number, or a string of digits with up to two decimals
 *  (surrounding spaces are trimmed). */
export function parseStaffAmount(v, { cancelOk = false } = {}) {
  if (v == null) return { value: null };
  const shown = JSON.stringify(v)?.slice(0, 40) ?? String(v).slice(0, 40);
  if (typeof v === 'number') {
    if (!Number.isFinite(v) || v <= 0) return { error: `the amount ${shown} is not a positive amount` };
    if (Math.abs(Math.round(v * 100) - v * 100) > 1e-6) return { error: `the amount ${shown} has more than two decimals` };
    return { value: Math.round(v * 100) / 100 };
  }
  if (typeof v !== 'string') return { error: `the amount ${shown} is not a plain number` };
  const t = v.trim();
  if (!t) return { value: null };
  if (cancelOk && t.toLowerCase() === 'cancel') return { value: 'cancel' };
  if (!/^\d{1,9}(?:\.\d{1,2})?$/.test(t)) return { error: `the amount ${shown} is not a plain number (digits with up to two decimals, no currency words, letters, commas or signs)` };
  const n = Number(t);
  if (!(n > 0)) return { error: `the amount ${shown} is not a positive amount` };
  return { value: Math.round(n * 100) / 100 };
}
/** Round 29 (gap 3): pending money cards raised for this customer since `sinceMs` (desk cards and fleet approvals alike). */
export function countPendingMoneyCards({ subjectId, sinceMs = 0 } = {}) {
  if (!subjectId) return 0;
  ensureApprovalSubjectColumn();
  try { return db.prepare("SELECT tool FROM approvals WHERE status = 'pending' AND subject_id = ? AND created_at >= ?").all(String(subjectId).slice(0, 120), Number(sinceMs) || 0).filter(r => approvalTtlKind(r.tool) === 'money').length; }
  catch (e) { console.error('fleet: pending money cards:', e.message); return Infinity; }   // fail closed: no new card counts as room
}
/** Round 29 (gap 1): has this thread had an emergency or a check-in (the inbound guard's log)? Then money on it waits for a person. */
export function threadSafetyHold(threadId) {
  if (!threadId) return false;
  try { return !!db.prepare("SELECT 1 FROM inbound_guard_log WHERE thread_id = ? AND (emergency = 1 OR rule LIKE 'judge.check_in%') LIMIT 1").get(threadId); }
  catch (_) { return false; }   // no log table yet: nothing was flagged
}
// round 30 (gap 1): or the run's customer had an emergency or a check-in on any ticket or thread within the freeze window
export const runSafetyHold = runId => { try { const r = db.prepare('SELECT thread_id FROM runs WHERE id = ?').get(runId); if (threadSafetyHold(r?.thread_id)) return true; const sid = subjectIdFor(runId); return !!(sid && subjectSafetyHold(db, sid)); } catch (_) { return false; } };
/** Round 27 (ruling 3): a pending desk card for the same customer, tool, order and amount (another ticket's), or null. Parallel tickets
 *  about the same request merge into that one card instead of queueing duplicates for staff. */
export function findDeskDuplicate({ tool, subjectId, orderId, amount = null, amountState = null, threadId = null }) {
  if (!subjectId || !orderId) return null;
  ensureApprovalSubjectColumn();
  const same = (x, y) => (x == null || x === '' ? null : Number(x)) === (y == null || y === '' ? null : Number(y));
  for (const r of db.prepare("SELECT id, thread_id, args FROM approvals WHERE status = 'pending' AND tool = ? AND subject_id = ? ORDER BY created_at").all(tool, String(subjectId).slice(0, 120))) {
    if (threadId && r.thread_id === threadId) continue;
    let args = {}; try { args = JSON.parse(r.args || '{}'); } catch (_) { continue; }
    if (!args?.desk || String(args.orderId || '').toUpperCase() !== String(orderId).toUpperCase()) continue;
    if (!same(args.amount, amount) || String(args.desk.amountState || '') !== String(amountState || '')) continue;
    return { approvalId: r.id, threadId: r.thread_id };
  }
  return null;
}
/** Note a merged duplicate on the card it joined (args.desk.duplicates: { ticketId, cardId, at }; at most 50 kept). */
export function noteDeskDuplicate(approvalId, dup) {
  const r = db.prepare("SELECT args FROM approvals WHERE id = ? AND status = 'pending'").get(approvalId);
  if (!r) return false;
  let args = {}; try { args = JSON.parse(r.args || '{}'); } catch (_) { return false; }
  const list = Array.isArray(args.desk?.duplicates) ? args.desk.duplicates : [];
  args = { ...args, desk: { ...(args.desk || {}), duplicates: [...list, { ticketId: String(dup.ticketId || ''), cardId: String(dup.cardId || ''), at: now() }].slice(-50) } };
  db.prepare("UPDATE approvals SET args = ? WHERE id = ? AND status = 'pending'").run(JSON.stringify(args), approvalId);
  try { ledger.record('fleet.approval_duplicate_merged', { approvalId, ticketId: dup.ticketId || null, source: DESK_AGENT_ID }, 'fleet'); } catch (_) {}
  return true;
}
/** Round 23 (ruling 2): an emergency on a desk ticket raises the same durable staff alert (row + signed receipt) and broadcast as a
 *  clinical agent's emergency. */
export function raiseDeskEmergency({ threadId, runId, rule = null, lang = null, ticketId = null } = {}) {
  const alert = getStaffAlerts().raise({ kind: 'clinical_emergency', priority: 'urgent', agentId: DESK_AGENT_ID, runId, threadId, rule, lang, source: 'desk' });
  try { ledger.record('fleet.clinical_emergency', { agent: DESK_AGENT_ID, runId, rule, ticketId }, 'fleet'); } catch (_) {}
  broadcastFn('fleet', { type: 'emergency_referral', runId, agentId: DESK_AGENT_ID, threadId, rule, priority: 'urgent', lang, alertId: alert?.id || null, ticketId });
  return alert;
}
/** Withdraw a desk card's pending approval (the customer withdrew or changed it): it can no longer be approved. */
export function withdrawDeskApproval(approvalId, reason = 'withdrawn by the customer') {
  const r = db.prepare("UPDATE approvals SET status = 'cancelled', decided_at = ? WHERE id = ? AND status = 'pending'").run(now(), approvalId);
  if (r.changes) { try { ledger.record('fleet.approval_withdrawn', { approvalId, reason: String(reason).slice(0, 120), source: DESK_AGENT_ID }, 'fleet'); } catch (_) {} }
  return r.changes > 0;
}

export function listAgents(userId) {
  if (!manifests) manifests = loadManifests();
  const customs = db.prepare('SELECT * FROM custom_agents WHERE user_id = ?').all(userId || 'local');
  const all = [...manifests.values()];
  for (const c of customs) {
    try { all.push(JSON.parse(c.json)); } catch {}
  }
  return all;
}

export function getAgent(userId, id) {
  const agent = getManifest(id);
  if (agent) return agent;
  const custom = db.prepare('SELECT json FROM custom_agents WHERE id = ? AND user_id = ?').get(id, userId || 'local');
  return custom ? JSON.parse(custom.json) : null;
}

export function saveAgentManifest(agent) {
  writeOverride(agent);
  manifests = loadManifests();
  return { saved: true, id: agent.id };
}

export function resetAgentManifest(id) {
  const removed = removeOverride(id);
  if (removed) manifests = loadManifests();
  return removed;
}

export function listThreads(userId) {
  return db.prepare('SELECT * FROM threads WHERE user_id = ? ORDER BY updated_at DESC LIMIT 50').all(userId || 'local');
}

export function getThread(userId, id) {
  const thread = db.prepare('SELECT * FROM threads WHERE id = ? AND user_id = ?').get(id, userId || 'local');
  if (!thread) return null;
  // round 23 follow-up: a private run's reply is stored sealed; this read (behind the findings read gate) restores it in memory only
  const messages = db.prepare('SELECT * FROM messages WHERE thread_id = ? ORDER BY id').all(id)
    .map(m => { const tc = m.tool_calls ? JSON.parse(m.tool_calls) : undefined; return (m.role === 'assistant' || m.role === 'tool') && m.run_id && (runSeals.has(m.run_id) || readSeals.has(m.run_id))
      ? { ...m, content: unsealRunText(m.run_id, m.content), tool_calls: tc && deepWith(t => unsealRunText(m.run_id, t), tc) } : { ...m, tool_calls: tc }; });
  const runs = db.prepare('SELECT * FROM runs WHERE thread_id = ? ORDER BY created_at').all(id).map(r => ({ ...r, modelsUsed: modelCallsForRun(r.id) }));
  // the card shows staff the real recipient and body (the model saw placeholders; see approvalDisplayArgs)
  ensureApprovalReaskColumns();
  const approvals = db.prepare("SELECT * FROM approvals WHERE thread_id = ? AND status = 'pending'").all(id)
    .map(a => { const shown = approvalDisplayArgs(a.id, a.args); return { ...a, display_args: markModelText(shown), card: approvalCard(a, shown), unsealed: approvalSeals.has(a.id), ...approvalAge(a) }; });
  return { ...thread, messages, runs, approvals };
}

export function callToolDirect(userId, toolName, args) {
  const tool = toolRegistry.find(t => t.name === toolName);
  if (!tool) throw new Error(`Unknown tool: ${toolName}`);
  const frameGate = checkAgencyFrameToolAccess(userId || 'local', toolName, tool);
  if (!frameGate.allowed) {
    const reason = agencyFrameRefusalMessage(frameGate);
    return {
      error: reason,
      refused: reason,
      agency_frame: {
        code: frameGate.code,
        family: frameGate.family || null,
        sessionId: frameGate.sessionId || null,
      },
    };
  }
  return tool.execute ? tool.execute({ args: args || {} }) : (tool.run ? tool.run(args || {}, { userId, agentId: 'direct', threadId: 'direct', depth: 0, delegate: () => { throw new Error('No delegation in direct mode'); } }) : { error: 'no executor' });
}

export { searchMemories };
