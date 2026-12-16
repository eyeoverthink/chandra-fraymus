// Routes and fleet tools for security engagements, evidence packs and media rights dossiers (2026-12-07, R1-07).
//
// Authorising or revoking an engagement is a person's act: with a token it needs the 'admin' scope (403 otherwise) and
// the authoriser is the token's user; without one (the loopback operator) it is recorded as 'local-operator',
// unauthenticated. Agents cannot create engagements: the tools read scope, record findings inside it and export packs.
import { readFileSync, existsSync, statSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { can, adminActor, pageVia } from '../mcp/auth.js';
import { OPERATOR_HEADER, operatorSecretMatches } from '../local-operator.js';
import { recordScan, listScanFindings, getScanFinding, setFindingStatus, findingsSummary, scanInWorker, FINDING_STATUSES, inventoryPage, confirmInventory, hipaaAppFor, servedCoverage, approvePublicEntry, exportApprovals, issueSignoffNonce, statusBinding, publicEntryBinding } from './findings.js';
import { googleOidcConfig, googleJwks, verifyGoogleIdToken, googleSignerName, NO_SIGNERS_WHY } from './google-oidc.js';
import { hipaaSection } from './hipaa.js';
import { createEngagement, getEngagement, listEngagements, revokeEngagement, checkTarget, scopeEvents } from './scope.js';
import { addFinding, listFindings, linkRun, addEngagementFile, buildEvidencePack, exportEvidencePack, verifyEvidencePack, verifyEvidencePackDir, packDirFor, CRITERIA } from './evidence.js';
import { buildRightsDossier, signRightsDossier, verifyRightsDossier } from '../media/rights-dossier.js';
// DAST hook (2026-12-12): sandboxed dynamic verification, the owner's explicit choice per run
import { runDynamic } from './dast/index.js';
import { dynamicBrief } from './dast/store.js';
import { annotateEntries } from './dast/evidence.js';

const route = fn => (req, res, next) => Promise.resolve().then(() => fn(req, res)).catch(e => (e.status ? res.status(e.status).json({ error: e.message }) : next(e)));
const needAdmin = (req, res) => {
  if (req.principal && !can(req.principal, 'admin')) { res.status(403).json({ error: 'authorising a security scope needs a token with the "admin" scope' }); return false; }
  return true;
};
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
/**
 * Review 2026-12-11: scan findings carry file paths, code and (masked) secret locations, so unlike most GET routes
 * they are not open to every tokenless loopback caller. A read needs a token (any scope, checked by
 * requireScopedApiAuth), the local operator secret, or Chandra's own page (page cookie + X-Chandra-UI + same-origin).
 * With UI pairing off, a local process can still fetch the page credentials; pairing on closes that.
 * The global loopback GET policy is unchanged (the owner's decision); this gate is only for these routes.
 */
export function findingsReadProblem(req) {
  if (req.principal) return null;
  const op = req.headers?.[OPERATOR_HEADER];
  if (op != null && operatorSecretMatches(String(op))) return null;
  const via = pageVia(req);
  if (via === 'browser-page' || via === 'browser-page-unpaired') return null;
  return via === 'cookie-only' ? "the page cookie alone is not enough: Chandra's page also sends X-Chandra-UI from the same origin" : 'no token, operator secret or page credentials';
}
const findingsRead = (req, res, next) => {
  const why = findingsReadProblem(req);
  if (why) return res.status(403).json({ error: `Security findings need a Bearer token, the local operator secret, or Chandra's own page (${why}).` });
  next();
};
/**
 * Round 28 (ruling 1): a sign-off that carries { googleIdToken, googleNonce } is made by the verified Google account,
 * not by the token that carried the request (server/security/google-oidc.js). Returns null without one; a token that
 * does not verify is a 401. The nonce itself is spent with the sign-off (findings.js), so a replay is refused there.
 */
async function googleSignerOf(req) {
  const b = req.body || {};
  if (b.googleIdToken == null && b.googleNonce == null) return null;
  const cfg = googleOidcConfig();
  if (!cfg.available) throw Object.assign(new Error(cfg.why), { status: 409 });
  // round 29 (ruling 1): no Google sign-off counts until the owner binds accounts to named people
  if (!cfg.signers.size) throw Object.assign(new Error(NO_SIGNERS_WHY), { status: 409 });
  let jwks;
  try { jwks = await googleJwks(); } catch (e) { throw Object.assign(new Error(`Google's signing keys could not be read (${e.message}): try again`), { status: 503 }); }
  const v = verifyGoogleIdToken(String(b.googleIdToken || ''), { clientId: cfg.clientId, nonce: String(b.googleNonce || ''), jwks, allowedDomains: cfg.allowedDomains, allowedEmails: cfg.allowedEmails });
  if (!v.ok) throw Object.assign(new Error(`Google sign-off refused: ${v.why}`), { status: 401 });
  const person = cfg.signers.get(v.claims.sub) || null;
  if (!person) throw Object.assign(new Error(`Google sign-off refused: the Google account ${v.claims.email || v.claims.sub} is not bound to a named person on this install (the owner binds accounts in GOOGLE_OIDC_SIGNERS="<sub>=<Name>")`), { status: 409 });
  return { ...v.claims, person, nonce: String(b.googleNonce) };
}
// round 29 (ruling 1): a Google sign-off also records who carried it in (the token that relayed the request)
const signerArgs = (actor, g) => (g ? { by: googleSignerName(g), via: 'google', mintChain: [], google: { sub: g.sub, email: g.email, name: g.name }, googleNonce: g.nonce, carrier: { by: actor.principal, chain: actor.mintChain || [] } } : { by: actor.principal, via: actor.via, mintChain: actor.mintChain || [] });
let hipaaCache = null; // { at, body }: verifyChain walks the whole receipt chain, so the read is cached for a minute
const HIPAA_TTL_MS = 60_000;
const listParam = v => (Array.isArray(v) ? v : String(v || '').split(',')).map(s => s.trim()).filter(Boolean).slice(0, 100);

export function installSecurityRoutes(app, { dast = {} } = {}) {
  // literal paths first: /api/security/engagements/:id would swallow them otherwise
  // ── findings dashboard (r11 D6): scan findings with status, history and plain-language text. Writes are admin
  //    (ADMIN_API_ROUTES in server/mcp/auth.js), so each leaves a chained signed admin_audit receipt naming who.
  app.get('/api/security/findings', findingsRead, route((req, res) => {
    const root = req.query.root ? String(req.query.root) : null;
    const summary = findingsSummary({ root });
    if (summary?.lastRun) summary.lastRun = { ...summary.lastRun, coverage: servedCoverage(summary.lastRun.coverage) };   // round 24: never the inventory hash
    const dynRoot = root || summary?.lastRun?.root || null;   // DAST hook (2026-12-12): the current dynamic run, if any
    res.json({ findings: listScanFindings({ root, status: req.query.status || null, severity: req.query.severity || null }), summary, statuses: FINDING_STATUSES, defaultRoot: REPO_ROOT, dynamic: dynRoot ? dynamicBrief(dynRoot) : null });
  }));
  app.post('/api/security/findings/scan', route(async (req, res) => {
    const path = resolve(String(req.body?.path || REPO_ROOT));
    if (!existsSync(path) || !statSync(path).isDirectory()) return res.status(400).json({ error: `not a folder on this computer: ${path}` });
    const actor = adminActor(req);
    const result = await scanInWorker(path, { exclude: Array.isArray(req.body?.exclude) ? req.body.exclude.map(String).slice(0, 50) : [] });
    const run = recordScan(path, result, { by: actor.principal, via: actor.via });
    res.locals.auditDetail = { scan: run.id, root: run.root, findings: run.findings, likelySafe: run.likelySafe };
    res.status(201).json({ ...run, counts: result.counts, notes: result.notes });
  }));
  // round 21 (ruling 1): the inventory of entry points of the last scan, and an admin's confirmation that it is complete.
  // Literal paths, before /:fp. The POST is an admin write (ADMIN_API_ROUTES), so it leaves a signed admin_audit receipt
  // naming who confirmed, with the scan's code hash in its detail.
  // round 23 (ruling 3): every entry, paged (?page=1&pageSize=500, at most 500 a page), with the total.
  // round 24 (ruling 2): the inventory hash is not served; each page served is recorded for the principal who fetched it
  // (the same identity a confirm is made by), and a confirm needs that principal to have fetched every entry
  app.get('/api/security/findings/inventory', findingsRead, route((req, res) => {
    if (!req.query.root) return res.status(400).json({ error: 'send ?root=<scanned folder>[&page=1&pageSize=500]' });
    const page = inventoryPage(String(req.query.root), { page: req.query.page ?? 1, pageSize: req.query.pageSize ?? undefined }, { by: adminActor(req).principal });
    // DAST hook (2026-12-12): each entry's dynamic verdict beside its scanned state (the state itself is left as scanned)
    const brief = dynamicBrief(String(req.query.root));
    res.json(brief ? { ...page, inventory: annotateEntries(page.inventory, brief), dynamic: { runId: brief.runId, valid: brief.valid, reset: brief.reset, counts: brief.counts, allVerified: brief.allVerified } } : page);
  }));
  // ── DAST (2026-12-12): sandboxed dynamic verification. Running a client's code is the owner's explicit choice each
  //    time: a Bearer token with the admin scope (never a tokenless caller, not even the page or the operator secret),
  //    a reason, and the scan the person viewed ({ root, reason, scanId, codeHash }). An admin write (ADMIN_API_ROUTES),
  //    so it leaves a signed admin_audit receipt naming the repo, code hash, image id and fixture hash.
  app.get('/api/security/findings/dynamic', findingsRead, route((req, res) => {
    if (!req.query.root) return res.status(400).json({ error: 'send ?root=<scanned folder>' });
    res.json(dynamicBrief(String(req.query.root)) || { runId: null, valid: false, reset: null, findings: [], verdicts: [] });
  }));
  app.post('/api/security/findings/dynamic', route(async (req, res) => {
    const audit = { action: 'dynamic.run', root: req.body?.root ? String(req.body.root).slice(0, 400) : null, reason: req.body?.reason ? String(req.body.reason).slice(0, 300) : null };
    res.locals.auditDetail = audit;
    if (!req.principal) return res.status(401).json({ error: 'Running the app for dynamic probes needs a Bearer token with the admin scope: it runs the client’s code, so it is never started by a caller without a token (not the page, not the operator secret).' });
    if (!can(req.principal, 'admin')) return res.status(403).json({ error: 'Running the app for dynamic probes needs a token with the "admin" scope' });
    if (!req.body?.root) return res.status(400).json({ error: 'send { root, reason, scanId, codeHash }' });
    const actor = adminActor(req);
    try {
      const run = await runDynamic(resolve(String(req.body.root)), { reason: req.body?.reason, scanId: req.body?.scanId ?? null, codeHash: req.body?.codeHash ?? null },
        { by: actor.principal, via: actor.via, audit, ...(dast.runner !== undefined ? { runner: dast.runner } : {}), ...(dast.codeHashNow ? { codeHashNow: dast.codeHashNow } : {}) });
      res.status(201).json(run);
    } catch (e) {
      audit.error = String(e.message || e).slice(0, 300);
      if (e.status) return res.status(e.status).json({ error: e.message, ...(e.run ? { run: e.run } : {}) });
      throw e;
    }
  }));
  // round 21b (ruling 2): the body names the scan and code hash the person viewed ({ root, note, scanId, codeHash }); a
  // newer scan is a 409 "the inventory changed since you viewed it". The shared local identity is refused (403) unless
  // the install sets CHANDRA_SINGLE_OPERATOR=1, and then the receipt says so.
  app.post('/api/security/findings/inventory/confirm', route((req, res) => {
    if (!req.body?.root) return res.status(400).json({ error: 'send { root, note, scanId, codeHash, inventoryHash, optionsHash }' });
    const actor = adminActor(req);
    const c = confirmInventory(String(req.body.root), { note: req.body?.note, scanId: req.body?.scanId ?? null, codeHash: req.body?.codeHash ?? null, inventoryHash: req.body?.inventoryHash ?? null, optionsHash: req.body?.optionsHash ?? null }, { by: actor.principal, via: actor.via });
    res.locals.auditDetail = { action: 'inventory.confirm', root: c.root, scan: c.scanId, codeHash: c.codeHash, optionsHash: c.optionsHash, entryCount: c.entryCount, confirmation: c.id, ...(c.singleOperator ? { singleOperator: true, status: 'confirmed on a single-operator install' } : {}) };
    res.status(201).json(c);
  }));
  // round 25 (ruling 3): an admin approves an entry the scan root declares public by design ({ root, id, note }). It
  // counts once two different named admins approved it; an admin write (ADMIN_API_ROUTES), so it leaves a receipt.
  // round 28 (ruling 1): Google sign-in for independent sign-offs: whether it is set up, and a nonce for one sign-off
  app.get('/api/security/findings/google/config', findingsRead, route((req, res) => {
    const c = googleOidcConfig();
    res.json({ available: c.available, signOffs: !!c.signOffs, boundAccounts: c.signers.size, clientId: c.clientId, why: c.why, issuers: c.issuers || [], restrictedTo: { domains: c.allowedDomains, emails: c.allowedEmails.length } });
  }));
  app.post('/api/security/findings/google/nonce', route((req, res) => {
    const c = googleOidcConfig();
    if (!c.available) return res.status(409).json({ error: c.why });
    const b = req.body || {};
    let binding;
    if (b.kind === 'status' && b.fingerprint && b.status) binding = statusBinding(String(b.fingerprint), String(b.status));
    else if (b.kind === 'public-entry' && b.root && b.id) binding = publicEntryBinding(String(b.root), String(b.id));
    else return res.status(400).json({ error: "send { kind: 'status', fingerprint, status } or { kind: 'public-entry', root, id }" });
    const out = issueSignoffNonce(binding, { by: adminActor(req).principal });
    res.locals.auditDetail = { action: 'google.nonce', kind: b.kind, ...(b.fingerprint ? { fingerprint: String(b.fingerprint) } : { root: String(b.root), entry: String(b.id) }) };   // never the nonce
    res.status(201).json({ ...out, clientId: c.clientId });
  }));
  app.post('/api/security/findings/public-entries/approve', route(async (req, res) => {
    if (!req.body?.root || !req.body?.id) return res.status(400).json({ error: 'send { root, id, note }' });
    const actor = adminActor(req);
    const g = await googleSignerOf(req);
    const d = approvePublicEntry(String(req.body.root), { id: String(req.body.id), note: req.body?.note }, signerArgs(actor, g));
    res.locals.auditDetail = { action: 'public-entry.approve', root: String(req.body.root), entry: d.id, method: d.method, path: d.path, approvedBy: d.approvedBy, approved: d.approved, ...(d.oneLineage ? { lineage: d.lineageWhy } : {}), ...(g ? { google: { sub: g.sub, email: g.email } } : {}) };
    res.status(201).json(d);
  }));
  // round 27 (ruling 3): the signed approvals file CI reads with --approvals (an admin write: it leaves a receipt)
  app.post('/api/security/findings/approvals/export', route((req, res) => {
    if (!req.body?.root) return res.status(400).json({ error: 'send { root }' });
    const actor = adminActor(req);
    const doc = exportApprovals(String(req.body.root), { by: actor.principal });
    res.locals.auditDetail = { action: 'approvals.export', root: doc.body.root, scan: doc.body.scanId, entries: doc.body.entries.length };
    res.status(201).json(doc);
  }));
  app.get('/api/security/findings/:fp', findingsRead, route((req, res) => {
    const f = getScanFinding(req.params.fp);
    return f ? res.json(f) : res.status(404).json({ error: 'no such finding' });
  }));
  app.post('/api/security/findings/:fp/status', route(async (req, res) => {
    const actor = adminActor(req);
    const g = await googleSignerOf(req);
    const f = setFindingStatus(req.params.fp, { status: req.body?.status, note: req.body?.note }, signerArgs(actor, g));
    res.locals.auditDetail = { fingerprint: f.fingerprint, rule: f.ruleId, file: f.file, line: f.line, from: f.previous, to: f.status, review: f.reviewState, ...(f.reviewState === 'one-lineage' ? { lineage: f.lineageWhy } : {}), ...(g ? { google: { sub: g.sub, email: g.email }, carriedBy: actor.principal } : {}) };
    res.json(f);
  }));
  app.get('/api/security/hipaa', findingsRead, route((req, res) => {
    // round 18: ?root=<scanned folder> maps that app's stored findings; without it, this Chandra install
    if (req.query.root) return res.json(hipaaAppFor(String(req.query.root)));   // round 21: with the inventory confirmation
    if (!hipaaCache || Date.now() - hipaaCache.at > HIPAA_TTL_MS) hipaaCache = { at: Date.now(), body: hipaaSection() };
    res.json({ ...hipaaCache.body, cachedAt: new Date(hipaaCache.at).toISOString() });
  }));
  app.get('/api/security/criteria', route((req, res) => res.json({ criteria: Object.fromEntries(Object.entries(CRITERIA).map(([k, v]) => [k, v.name])) })));
  app.post('/api/security/evidence/verify', route((req, res) => {
    const { pack, receipt, deliverable } = req.body || {};
    if (!pack || !receipt || typeof deliverable !== 'string') return res.status(400).json({ error: 'send { pack, receipt, deliverable }' });
    res.json(verifyEvidencePack({ pack, receipt, deliverable }));
  }));
  app.get('/api/security/engagements', route((req, res) => res.json({ engagements: listEngagements({ limit: req.query.limit }) })));
  app.post('/api/security/engagements', route((req, res) => {
    if (!needAdmin(req, res)) return;
    res.status(201).json(createEngagement(req.body || {}, { principal: req.principal || null }));
  }));
  app.get('/api/security/engagements/:id', route((req, res) => {
    const e = getEngagement(req.params.id, { full: true });
    if (!e) return res.status(404).json({ error: 'no such engagement' });
    res.json({ ...e, findings: listFindings(e.id), scopeEvents: scopeEvents(e.id, { limit: 200 }) });
  }));
  app.post('/api/security/engagements/:id/revoke', route((req, res) => {
    if (!needAdmin(req, res)) return;
    res.json(revokeEngagement(req.params.id, { principal: req.principal || null }));
  }));
  app.post('/api/security/engagements/:id/check', route((req, res) => {
    if (!getEngagement(req.params.id)) return res.status(404).json({ error: 'no such engagement' });
    res.json(checkTarget(req.params.id, String(req.body?.target ?? ''), { purpose: 'check' }));
  }));
  app.post('/api/security/engagements/:id/findings', route((req, res) => res.status(201).json(addFinding(req.params.id, req.body || {}, { recordedBy: req.principal?.userId || 'local-operator' }))));
  app.post('/api/security/engagements/:id/runs', route((req, res) => {
    const runIds = listParam(req.body?.runIds);
    for (const r of runIds) linkRun(req.params.id, r);
    res.json({ linked: runIds.length });
  }));
  app.post('/api/security/engagements/:id/files', route((req, res) => {
    const { name, dataBase64 } = req.body || {};
    if (typeof dataBase64 !== 'string') return res.status(400).json({ error: 'send { name, dataBase64 }' });
    res.status(201).json(addEngagementFile(req.params.id, { name, data: Buffer.from(dataBase64, 'base64') }));
  }));
  app.get('/api/security/engagements/:id/evidence-pack/preview', route((req, res) => res.json(buildEvidencePack(req.params.id))));
  app.post('/api/security/engagements/:id/evidence-pack', route((req, res) => res.status(201).json(exportEvidencePack(req.params.id, { scanRoot: req.body?.scanRoot ? String(req.body.scanRoot) : null }))));
  app.get('/api/security/engagements/:id/evidence-pack/:packId', route(async (req, res) => {
    const dir = packDirFor(req.params.id, req.params.packId);
    if (!dir) return res.status(404).json({ error: 'no such pack' });
    if (req.query.zip !== '1') return res.json({ dir, verification: verifyEvidencePackDir(dir) });
    const { ZipWriter } = await import('../library/export.js');     // lazy: the library pulls in the whole shelf
    const pack = JSON.parse(readFileSync(join(dir, 'pack.json'), 'utf8'));
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="${req.params.packId}.zip"`);
    const zip = new ZipWriter(res);
    for (const f of ['pack.json', 'receipt.json', 'deliverable.txt', 'public-key.txt', 'VERIFY.md']) await zip.addFile(f, join(dir, f));
    for (const f of pack.files || []) await zip.addFile(`files/${f.name}`, join(dir, 'files', f.name));
    await zip.finish();
    res.end();
  }));

  app.get('/api/media/rights-dossier', route((req, res) => {
    const files = listParam(req.query.files), jobId = req.query.job ? String(req.query.job) : null;
    const signed = signRightsDossier(buildRightsDossier({ jobId, files }));
    res.json({ ...signed, check: verifyRightsDossier(signed) });
  }));
  app.post('/api/media/rights-dossier/verify', route((req, res) => {
    const { dossier, receipt, deliverable } = req.body || {};
    if (!dossier || !receipt || typeof deliverable !== 'string') return res.status(400).json({ error: 'send { dossier, receipt, deliverable }' });
    res.json(verifyRightsDossier({ dossier, receipt, deliverable }));
  }));
}

export function createSecurityTools() {
  return [
    {
      name: 'security.engagement', group: 'security', risk: 'safe',
      description: 'Security testing scope: list the client engagements a person authorised (targets, window, who authorised), show one with its findings, or check whether a host, IP or URL is in scope right now. Always check before testing anything; agents cannot authorise a scope.',
      parameters: { type: 'object', properties: {
        mode: { type: 'string', enum: ['list', 'show', 'check'], description: 'list | show | check' },
        id: { type: 'string', description: 'engagement id (eng-…)' },
        target: { type: 'string', description: 'host, IPv4 or http(s) URL to check (mode check)' },
      } },
      execute: async ({ args = {} } = {}) => {
        if (args.mode === 'check') return checkTarget(String(args.id || ''), String(args.target || ''), { purpose: 'agent check' });
        if (args.mode === 'show') { const e = getEngagement(String(args.id || '')); return e ? { ...e, findings: listFindings(e.id) } : { error: 'no such engagement' }; }
        return { engagements: listEngagements({ limit: 20 }) };
      },
    },
    {
      name: 'security.finding', group: 'security', risk: 'safe',
      description: 'Record a security finding in an authorised engagement (title, severity critical|high|medium|low|info, target, what was seen). The target must be in scope or the finding is refused. The finding is mapped to SOC 2 criteria and this run\'s tool receipts join the evidence pack.',
      parameters: { type: 'object', properties: {
        id: { type: 'string', description: 'engagement id' }, title: { type: 'string', description: 'short title' },
        severity: { type: 'string', enum: ['critical', 'high', 'medium', 'low', 'info'], description: 'severity' },
        target: { type: 'string', description: 'the host or URL the finding is about' },
        category: { type: 'string', description: 'e.g. authentication, headers, logging' },
        description: { type: 'string', description: 'what was found' }, evidence: { type: 'string', description: 'what shows it (request, response, output)' },
      }, required: ['id', 'title', 'severity', 'target'] },
      execute: async ({ args = {} } = {}, context = {}) => {
        try { return addFinding(String(args.id || ''), { ...args, runId: context.runId || null }, { recordedBy: context.agentId || 'agent' }); }
        catch (e) { return { error: e.message }; }
      },
    },
    {
      name: 'security.evidence_pack', group: 'security', risk: 'safe',
      description: 'Export the signed evidence pack of an engagement: findings mapped to SOC 2 criteria, the tool receipts of linked runs, the hash of every evidence file, signed with Chandra\'s receipt key and checkable offline with npx @eyeoverthink/ai-receipt. Written to Chandra\'s data folder only.',
      parameters: { type: 'object', properties: { id: { type: 'string', description: 'engagement id' }, scanRoot: { type: 'string', description: 'optional: a folder scanned into the findings store; its findings are mapped to HIPAA 164.312 in the pack (hipaaApp)' } }, required: ['id'] },
      execute: async ({ args = {} } = {}) => {
        try { const r = exportEvidencePack(String(args.id || ''), { scanRoot: args.scanRoot ? String(args.scanRoot) : null }); return { id: r.id, folder: r.dir, findings: r.findings, receipts: r.receipts, files: r.files, verified: r.verification.ok }; }
        catch (e) { return { error: e.message }; }
      },
    },
    {
      name: 'rights.dossier', group: 'media', risk: 'safe',
      description: 'Rights dossier for a film, picture, song or model Chandra made: every input file with its provenance, every model used with its licence and restrictions, the voices used and the consent on record, and what to check before delivering it to a client. Signed with Chandra\'s receipt key.',
      parameters: { type: 'object', properties: {
        job: { type: 'string', description: 'the job id that made it' },
        files: { type: 'array', items: { type: 'string' }, description: 'shelf file names delivered' },
      } },
      execute: async ({ args = {} } = {}) => {
        try { const s = signRightsDossier(buildRightsDossier({ jobId: args.job || null, files: args.files || [] })); return { ...s.dossier, signed: verifyRightsDossier(s).ok }; }
        catch (e) { return { error: e.message }; }
      },
    },
  ];
}
