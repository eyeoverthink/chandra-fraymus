import { useState, useEffect, useCallback, useRef } from 'react';
import { severityMeta, statusMeta, hipaaStatusMeta, needsReason, saveCheck, filterFindings, whoLabel, relTime, SEVERITY_ORDER, STATUS_ORDER, LIKELY_SAFE_META, isLikelySafe, reviewLabel, skippedLines, coverageLines, MIN_REASON, inventoryGroups, confirmationLine, reasonOk, ADVISORY_META, confirmBody, publicDataLine, partialScanLine, loadInventory, canConfirm, inventoryLoadLine, INVENTORY_PAGE_SIZE, declarationLine, entryLabel, googleSignInLine, googleSignOffBody, GSI_SCRIPT } from './securityFindings.js';
// DAST hook (2026-12-12): dynamic verdicts beside the static state, and the owner's run action
import { dynamicEntryLine, dynamicVerdictMeta } from './securityDynamic.js';
import SecurityDynamicBlock from './SecurityDynamicBlock.jsx';

// Security findings dashboard (gauntlet r11 D6): what security.scan found, in plain words, with a status a person sets
// (open / accepted risk / fixed / false positive), who set it, and the history. Changes are admin writes: they need
// Chandra's paired page or an admin token, and each one leaves a signed receipt. The HIPAA tab shows the 164.312 map.

const box = { background: '#1e1b2e', borderRadius: 8, padding: 12 };
const muted = { color: '#a0a0b8', fontSize: 12 };
const btn = (active, color = '#6366f1') => ({ background: active ? color : '#2a2740', color: active ? '#fff' : '#c4c4d8', border: 'none', borderRadius: 6, padding: '6px 10px', fontSize: 12, cursor: 'pointer' });

function Badge({ meta, small }) {
  return <span style={{ background: meta.color + '33', color: meta.color, border: `1px solid ${meta.color}66`, borderRadius: 10, padding: small ? '1px 6px' : '2px 8px', fontSize: small ? 10 : 11, fontWeight: 600, whiteSpace: 'nowrap' }}>{meta.label}</span>;
}

async function api(path, opts = {}) {
  const r = await fetch(path, { ...opts, headers: { 'content-type': 'application/json', ...(opts.headers || {}) } });
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(body.error || `${r.status} ${r.statusText}`);
  return body;
}

// Round 28 (ruling 1): an independent sign-off through Google. Google Identity Services is loaded only by this panel,
// only when a person presses the button (the app shell CSP allows https://accounts.google.com/gsi/ for this). The
// server issues a single-use nonce for exactly this sign-off; Google's ID token carries it back; the server verifies
// both before the sign-off counts as that Google account's.
let gsiLoading = null;
function loadGsi() {
  if (window.google?.accounts?.id) return Promise.resolve(window.google);
  if (!gsiLoading) gsiLoading = new Promise((resolve, reject) => { const el = document.createElement('script'); el.src = GSI_SCRIPT; el.async = true; el.onload = () => resolve(window.google); el.onerror = () => { gsiLoading = null; reject(new Error('Google sign-in could not be loaded')); }; document.head.appendChild(el); });
  return gsiLoading;
}
function GoogleSignOff({ nonceBody, path, body, disabled, onDone }) {
  const [cfg, setCfg] = useState(null);
  const [msg, setMsg] = useState(null);
  const slot = useRef(null);
  useEffect(() => { api('/api/security/findings/google/config').then(setCfg).catch(() => setCfg({ available: false })); }, []);
  const start = async () => {
    setMsg(null);
    try {
      const { nonce, clientId } = await api('/api/security/findings/google/nonce', { method: 'POST', body: JSON.stringify(nonceBody) });
      const g = await loadGsi();
      g.accounts.id.initialize({ client_id: clientId, nonce, auto_select: false, callback: async (resp) => {
        try { await api(path, { method: 'POST', body: JSON.stringify(googleSignOffBody(body, resp.credential, nonce)) }); setMsg({ ok: true, text: 'Signed with your Google account. A signed receipt records the Google account.' }); onDone?.(); }
        catch (e) { setMsg({ ok: false, text: e.message }); }
      } });
      if (slot.current) { slot.current.innerHTML = ''; g.accounts.id.renderButton(slot.current, { type: 'standard', text: 'signin_with', size: 'small' }); }
      g.accounts.id.prompt();
    } catch (e) { setMsg({ ok: false, text: e.message }); }
  };
  return (
    <div style={{ marginTop: 6 }} data-testid="google-signoff">
      <div style={{ ...muted, marginBottom: 4 }}>{googleSignInLine(cfg)}</div>
      {cfg?.available && <button onClick={start} disabled={disabled} style={{ ...btn(!disabled, '#4285f4'), opacity: disabled ? 0.5 : 1 }}>Sign in with Google to approve</button>}
      <div ref={slot} style={{ marginTop: 4 }} />
      {msg && <span style={{ fontSize: 12, color: msg.ok ? '#86efac' : '#fca5a5' }}>{msg.text}</span>}
    </div>
  );
}

function Summary({ summary, onShowLikely }) {
  if (!summary?.lastRun) return <div style={{ ...box, ...muted }}>No scan yet. Pick a folder below and press <b>Scan this folder</b>.</div>;
  const r = summary.lastRun;
  return (
    <div style={{ ...box, display: 'flex', flexWrap: 'wrap', gap: 16, alignItems: 'center' }} data-testid="findings-summary">
      <div><div style={muted}>Open</div><div style={{ fontSize: 22, fontWeight: 700, color: '#f59e0b' }}>{summary.byStatus.open}</div></div>
      {SEVERITY_ORDER.map(s => (
        <div key={s}><div style={muted}>{severityMeta(s).label}</div><div style={{ fontSize: 18, fontWeight: 700, color: severityMeta(s).color }}>{summary.openBySeverity[s] || 0}</div></div>
      ))}
      <div style={{ borderLeft: '1px solid #2a2740', paddingLeft: 16 }}>
        <div style={muted}>Accepted risk {summary.byStatus.accepted_risk} · Fixed {summary.byStatus.fixed} · False positive {summary.byStatus.false_positive}</div>
        <div style={muted}>Last scan {relTime(r.at)} of <code>{r.root}</code> · {r.files} files · {r.ms} ms · by {whoLabel(r.by, r.via)}</div>
        {r.coverage?.codeTotal > 0 && r.coverage.codeAnalysed < r.coverage.codeTotal && <div style={{ fontSize: 12, color: '#fbbf24' }} data-testid="coverage-warning">{coverageLines(r.coverage)[0]}</div>}
        {summary.pendingReview > 0 && <div style={{ fontSize: 12, color: '#fbbf24' }} data-testid="pending-review">{summary.pendingReview} critical/high finding(s) someone asked to close are pending second review or signed by one administrator lineage (not independently verified): still counted above until someone independent confirms.</div>}
        {r.skippedCount > 0 && (
          <details style={{ marginTop: 4 }} data-testid="skipped-files">
            <summary style={{ ...muted, cursor: 'pointer' }}>{r.skippedCount} file(s) or folder(s) were not scanned: {Object.entries(r.skippedByReason || {}).map(([k, v]) => `${k} ${v}`).join(' · ')}</summary>
            <ul style={{ margin: '4px 0 0 18px', padding: 0, maxHeight: 220, overflow: 'auto' }}>{skippedLines(r).map((l, i) => <li key={i} style={{ fontSize: 11, color: '#c4c4d8' }}>{l}</li>)}</ul>
          </details>
        )}
        {summary.openLikelySafe > 0 && (
          <button style={{ ...btn(false), marginTop: 4 }} onClick={onShowLikely}>{summary.openLikelySafe} more open finding(s) the scanner thinks are likely safe: listed last, at low severity, each with its reason</button>
        )}
      </div>
    </div>
  );
}

function Detail({ fp, onChanged }) {
  const [f, setF] = useState(null);
  const [next, setNext] = useState(null);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [saved, setSaved] = useState(null);
  const load = useCallback(() => api(`/api/security/findings/${fp}`).then(x => { setF(x); setNext(x.status); setNote(''); }).catch(e => setError(e.message)), [fp]);
  useEffect(() => { setSaved(null); setError(null); load(); }, [load]);
  if (!f) return <div style={{ ...box, ...muted }}>{error || 'Loading…'}</div>;
  const check = saveCheck({ current: f.status, next, note, severity: f.originalSeverity || f.severity });
  const likely = isLikelySafe(f);
  const save = async () => {
    setBusy(true); setError(null);
    try {
      const out = await api(`/api/security/findings/${fp}/status`, { method: 'POST', body: JSON.stringify({ status: next, note }) });
      setSaved(`Saved as "${statusMeta(out.status).label}". A signed receipt records the change.`);
      await load(); onChanged?.();
    } catch (e) { setError(e.message); }
    setBusy(false);
  };
  const sev = severityMeta(f.severity);
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }} data-testid="finding-detail">
      <div style={box}>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 6 }}>
          <Badge meta={sev} /> <Badge meta={statusMeta(f.status)} /> {likely && <Badge meta={LIKELY_SAFE_META} />} {!f.present && <span style={muted}>(not found in the latest scan)</span>}
        </div>
        <div style={{ fontSize: 15, fontWeight: 600, color: '#e0e0f0', marginBottom: 8 }}>{f.plain.what}</div>
        <div style={{ ...muted, marginBottom: 4 }}><b style={{ color: '#fca5a5' }}>What could happen:</b> {f.plain.risk}</div>
        <div style={{ ...muted, marginBottom: 4 }}><b style={{ color: '#86efac' }}>What to do:</b> {f.plain.fix}</div>
        <div style={{ ...muted, fontStyle: 'italic' }}>{sev.hint}</div>
        {likely && <div style={{ marginTop: 8, fontSize: 12, color: '#7dd3fc' }} data-testid="likely-safe-reason"><b>Likely safe, the scanner thinks, because:</b> {f.likelySafeBecause}. It was {severityMeta(f.originalSeverity).label.toLowerCase()} before that check. Check this reason against the code before you decide.</div>}
      </div>
      <div style={box}>
        <div style={muted}>Where</div>
        <div><code style={{ color: '#c4b5fd' }}>{f.file}:{f.line}</code></div>
        {f.snippet && <pre style={{ background: '#13111f', padding: 8, borderRadius: 6, fontSize: 12, whiteSpace: 'pre-wrap', margin: '6px 0 0' }}>{f.snippet}</pre>}
        <details style={{ marginTop: 6 }}>
          <summary style={{ ...muted, cursor: 'pointer' }}>Technical details (for a developer)</summary>
          <div style={{ fontSize: 12, color: '#c4c4d8', marginTop: 4 }}>Rule <code>{f.ruleId}</code> ({f.ruleName}{f.cwe ? `, ${f.cwe}` : ''}). Scanner said: {f.message}</div>
          {f.help && <div style={{ fontSize: 12, color: '#c4c4d8', marginTop: 4 }}>Fix guidance: {f.help}</div>}
        </details>
      </div>
      <div style={box}>
        <div style={{ ...muted, marginBottom: 6 }}>
          Status: <b style={{ color: statusMeta(f.status).color }}>{statusMeta(f.status).label}</b>
          {f.statusAt ? <> — set by {whoLabel(f.statusBy, f.statusVia)} {relTime(f.statusAt)}{f.statusNote ? <>: “{f.statusNote}”</> : null}</> : null}
        </div>
        {reviewLabel(f) && <div style={{ fontSize: 12, color: f.reviewState === 'pending' || f.ciApplies === false ? '#fbbf24' : '#86efac', marginBottom: 6 }} data-testid="review-state">{reviewLabel(f)}</div>}
        <div style={{ ...muted, marginBottom: 6 }}>What is this finding?</div>
        <div role="radiogroup" aria-label="Finding status" style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6 }}>
          {STATUS_ORDER.map(s => (
            <button key={s} role="radio" aria-checked={next === s} data-status={s} onClick={() => setNext(s)}
              style={{ ...btn(next === s, statusMeta(s).color), textAlign: 'left', padding: 8 }}>
              <div style={{ fontWeight: 600 }}>{statusMeta(s).label}</div>
              <div style={{ fontSize: 11, opacity: 0.85 }}>{statusMeta(s).help}</div>
            </button>
          ))}
        </div>
        <label style={{ display: 'block', ...muted, margin: '8px 0 4px' }} htmlFor="finding-note">
          Reason {needsReason(next) ? `(required, at least ${MIN_REASON} characters${['critical', 'high'].includes(f.originalSeverity || f.severity) ? '; a second, different admin must confirm before it leaves the open count' : ''})` : '(optional)'}
        </label>
        <textarea id="finding-note" value={note} onChange={e => setNote(e.target.value)} rows={2} placeholder="e.g. this page is internal only; the value comes from our own list"
          style={{ width: '100%', boxSizing: 'border-box', background: '#13111f', color: '#e0e0f0', border: '1px solid #2a2740', borderRadius: 6, padding: 6, fontSize: 12 }} />
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 6 }}>
          <button onClick={save} disabled={!check.ok || busy} style={{ ...btn(check.ok && !busy, '#16a34a'), opacity: check.ok && !busy ? 1 : 0.5 }}>{busy ? 'Saving…' : 'Save'}</button>
          {!check.ok && <span style={muted}>{check.why}</span>}
          {saved && <span style={{ fontSize: 12, color: '#86efac' }}>{saved}</span>}
          {error && <span style={{ fontSize: 12, color: '#fca5a5' }}>{error}</span>}
        </div>
        {['critical', 'high'].includes(f.originalSeverity || f.severity) && ['accepted_risk', 'false_positive', 'fixed'].includes(next) && check.ok &&
          <GoogleSignOff nonceBody={{ kind: 'status', fingerprint: fp, status: next }} path={`/api/security/findings/${fp}/status`} body={{ status: next, note }} disabled={busy} onDone={() => { load(); onChanged?.(); }} />}
      </div>
      <div style={box}>
        <div style={{ ...muted, marginBottom: 4 }}>History</div>
        {f.events.map((e, i) => (
          <div key={i} style={{ fontSize: 12, color: '#c4c4d8', padding: '2px 0' }}>
            {new Date(e.at).toLocaleString()} — {e.from ? `${statusMeta(e.from).label} → ` : ''}<b>{statusMeta(e.to).label}</b> by {whoLabel(e.by, e.via)}{e.note ? `: “${e.note}”` : ''}
          </div>
        ))}
      </div>
    </div>
  );
}

// Round 21 (ruling 1): the inventory of entry points by state, and an admin's confirmation that it is complete. The
// confirmation is tied to the scan's code hash: a scan of changed code resets it. It is an admin write with a receipt.
// Round 22: it is tied to the inventory and options hashes too; a partial scan (an exclude list) cannot be confirmed,
// and the public-data allow-list the scan used is shown.
// Round 23 (ruling 3): the block loads EVERY page of the inventory from /api/security/findings/inventory, shows every
// entry, and enables the confirm button only once all of them arrived; the confirm request carries the hash the panel
// computed over the entries it received, which the server accepts only when it is the scan's inventory hash.
function InventoryBlock({ s, root, onConfirmed }) {
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState(null);
  const [view, setView] = useState(null);
  const [progress, setProgress] = useState(null);
  useEffect(() => {
    let live = true; setView(null); setProgress(null);
    const fetchPage = (page, pageSize) => api(`/api/security/findings/inventory?root=${encodeURIComponent(root)}&page=${page}&pageSize=${pageSize}`);
    loadInventory(fetchPage, { pageSize: INVENTORY_PAGE_SIZE, onPage: (got, total) => { if (live) setProgress({ entries: { length: got }, total, complete: false }); } })
      .then(v => { if (live) setView(v); });
    return () => { live = false; };
  }, [root, s.scanId]);
  const groups = inventoryGroups(view ? view.entries : []);
  const partial = partialScanLine(s.partialScan);
  const ready = canConfirm(view) && view.meta?.scanId === s.scanId;
  const confirm = async () => {
    setBusy(true); setMsg(null);
    try { await api('/api/security/findings/inventory/confirm', { method: 'POST', body: JSON.stringify(confirmBody(root, note, s, view)) }); setNote(''); setMsg({ ok: true, text: 'Confirmed. A signed receipt records who confirmed it and the code it was for.' }); onConfirmed?.(); }
    catch (e) { setMsg({ ok: false, text: e.message }); }
    setBusy(false);
  };
  return (
    <div style={{ marginTop: 6 }} data-testid="entry-inventory">
      <div style={{ fontSize: 12, color: view?.complete ? '#c4c4d8' : '#fbbf24', marginBottom: 4 }} data-testid="inventory-load">{inventoryLoadLine(view || progress)}</div>
      <div style={{ fontSize: 12, color: '#c4c4d8', marginBottom: 4 }}>Entry points the scan found: {groups.map(g => <span key={g.id} style={{ color: g.color, marginRight: 8 }}>{g.label} {g.entries.length}</span>)}{view?.complete && groups.length === 0 && <b style={{ color: '#fbbf24' }}>none. That is not good news: if this application serves requests, the scanner did not recognise how.</b>}</div>
      <div style={{ fontSize: 12, color: s.confirmation?.valid ? '#86efac' : '#fbbf24', marginBottom: 4 }} data-testid="inventory-confirmation">{confirmationLine(s.confirmation)}</div>
      {partial && <div style={{ fontSize: 12, color: '#fbbf24', marginBottom: 4 }} data-testid="inventory-partial">{partial}</div>}
      <div style={{ fontSize: 12, color: '#c4c4d8', marginBottom: 4 }} data-testid="inventory-public-data">{publicDataLine(s.publicData)}</div>
      {s.id === '164.312(a)(1)' && <Declarations list={view?.meta?.publicEntries || []} root={root} onApproved={onConfirmed} />}
      {groups.map(g => (
        <details key={g.id} open={g.id === 'gap' || g.id === 'unknown' || g.id === 'unmodelled'}>
          <summary style={{ fontSize: 12, color: g.color, cursor: 'pointer' }}>{g.label} ({g.entries.length}): {g.help}</summary>
          <ul style={{ margin: '4px 0 0 18px', padding: 0 }}>{g.entries.map((e, i) => <li key={i} style={{ fontSize: 12, color: '#c4c4d8' }}><code>{e.file}:{e.line}</code> {entryLabel(e)}: {e.why}{e.declared ? <em style={{ color: '#7dd3fc' }}> (declared public by design: {e.declared.reason}; see the declarations above)</em> : null}{e.dynamic ? <div style={{ color: dynamicVerdictMeta(e.dynamic.verdict).color }} data-testid="entry-dynamic">{dynamicEntryLine(e.dynamic)}</div> : null}</li>)}</ul>
        </details>
      ))}
      {s.id === '164.312(a)(1)' && groups.length > 0 && !s.confirmation?.valid && !partial && (
        <div style={{ marginTop: 6 }}>
          <label htmlFor="inventory-note" style={{ ...muted, display: 'block', marginBottom: 4 }}>Confirm this inventory is complete (a named admin; at least {MIN_REASON} characters on what you checked). You are confirming scan <code>{s.scanId || '?'}</code>, code <code>{String(s.codeHash || '').slice(0, 12)}</code>, options <code>{String(s.optionsHash || '').slice(0, 12)}</code>, covering the {view?.entries.length ?? 0} entries shown above, every page of which this page fetched as you (hash computed here <code>{String(view?.hash || '').slice(0, 12)}</code>): if a newer scan lands first, the confirmation is refused and you check the new list.</label>
          <textarea id="inventory-note" value={note} onChange={e => setNote(e.target.value)} rows={2} placeholder="e.g. compared every route with the gateway config and the deployed functions"
            style={{ width: '100%', boxSizing: 'border-box', background: '#13111f', color: '#e0e0f0', border: '1px solid #2a2740', borderRadius: 6, padding: 6, fontSize: 12 }} />
          <button onClick={confirm} disabled={busy || !ready || !reasonOk(note)} style={{ ...btn(!busy && ready && reasonOk(note), '#16a34a'), opacity: !busy && ready && reasonOk(note) ? 1 : 0.5, marginTop: 4 }}>{busy ? 'Confirming…' : ready ? 'Confirm the inventory is complete' : 'Load every entry to confirm'}</button>
          {msg && <span style={{ fontSize: 12, marginLeft: 8, color: msg.ok ? '#86efac' : '#fca5a5' }}>{msg.text}</span>}
        </div>
      )}
    </div>
  );
}

// Round 25 (ruling 3): entries the scan root declares public by design (.chandra-security.json publicEntries). Each
// counts as public only once two different named admins approved it here (an admin write with a receipt).
function Declarations({ list, root, onApproved }) {
  const [notes, setNotes] = useState({});
  const [msg, setMsg] = useState(null);
  if (!list.length) return null;
  const approve = async (d) => {
    setMsg(null);
    try { await api('/api/security/findings/public-entries/approve', { method: 'POST', body: JSON.stringify({ root, id: d.id, note: notes[d.id] || '' }) }); setMsg({ ok: true, text: `Approval recorded for ${d.method} ${d.path}.` }); onApproved?.(); }
    catch (e) { setMsg({ ok: false, text: e.message }); }
  };
  return (
    <div style={{ fontSize: 12, color: '#c4c4d8', marginBottom: 4 }} data-testid="inventory-declarations">
      {list.map(d => (
        <div key={d.id} style={{ marginBottom: 4 }}>
          <div style={{ color: d.approved ? '#7dd3fc' : '#fbbf24' }}>{declarationLine(d)}</div>
          {!d.approved && <div style={{ display: 'flex', gap: 6, marginTop: 2 }}>
            <input aria-label={`why ${d.method} ${d.path} may be public`} value={notes[d.id] || ''} onChange={e => setNotes({ ...notes, [d.id]: e.target.value })} placeholder="what you checked (at least 20 characters)"
              style={{ flex: 1, background: '#13111f', color: '#e0e0f0', border: '1px solid #2a2740', borderRadius: 6, padding: 4, fontSize: 12 }} />
            <button onClick={() => approve(d)} disabled={!reasonOk(notes[d.id] || '')} style={{ ...btn(reasonOk(notes[d.id] || ''), '#0284c7'), opacity: reasonOk(notes[d.id] || '') ? 1 : 0.5 }}>Approve as public</button>
          </div>}
          {!d.approved && reasonOk(notes[d.id] || '') && <GoogleSignOff nonceBody={{ kind: 'public-entry', root, id: d.id }} path="/api/security/findings/public-entries/approve" body={{ root, id: d.id, note: notes[d.id] || '' }} onDone={onApproved} />}
        </div>
      ))}
      {msg && <span style={{ color: msg.ok ? '#86efac' : '#fca5a5' }}>{msg.text}</span>}
    </div>
  );
}

function HipaaTab({ root }) {
  const [h, setH] = useState(null);
  const [error, setError] = useState(null);
  const [which, setWhich] = useState('install');
  const [tick, setTick] = useState(0);
  useEffect(() => { setH(null); api(which === 'app' && root ? `/api/security/hipaa?root=${encodeURIComponent(root)}` : '/api/security/hipaa').then(setH).catch(e => setError(e.message)); }, [which, root, tick]);
  if (!h) return <div style={{ ...box, ...muted }}>{error || 'Loading…'}</div>;
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
      <div style={{ display: 'flex', gap: 6 }}>
        <button style={btn(which === 'install')} onClick={() => setWhich('install')}>This Chandra install</button>
        <button style={btn(which === 'app')} disabled={!root} onClick={() => setWhich('app')}>The scanned app{root ? `: ${root}` : ' (scan a folder first)'}</button>
      </div>
      <div style={{ ...box, color: '#e0e0f0', fontSize: 13 }} data-testid="hipaa-target">This map describes: <b>{h.target?.label || 'this Chandra install'}</b></div>
      <div style={{ ...box, ...muted }}>{h.disclaimer} Observed {new Date(h.observedAt).toLocaleString()}.{h.target?.kind === 'chandra-install' ? ' The same map is signed into every evidence pack.' : ''}</div>
      {h.target?.kind === 'scanned-app' && (
        <div style={{ ...box, fontSize: 12, color: '#c4c4d8' }} data-testid="hipaa-coverage">
          {coverageLines(h.coverage).map((l, i) => <div key={i}>{l}</div>)}
        </div>
      )}
      {h.safeguards.map(s => (
        <div key={s.id} style={box}>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 6 }}>
            <Badge meta={hipaaStatusMeta(s.status)} /> <b style={{ color: '#e0e0f0' }}>{s.id} {s.name}</b>
            <span style={muted}>{s.implementationSpecs.map(x => `${x.name} (${x.kind})`).join(' · ')}</span>
          </div>
          {s.control && <div style={{ fontSize: 12, color: '#c4c4d8', marginBottom: 6 }}>{s.control}</div>}
          {s.evidence && <div style={{ ...muted, marginBottom: 4 }}>Evidence on this computer: {s.evidence.map(e => `${e.what}: ${String(e.observed)}`).join(' · ')}</div>}
          {s.where && <div style={{ ...muted, marginBottom: 4 }}>Where: {s.where.map(w => <code key={w} style={{ marginRight: 6 }}>{w}</code>)}</div>}
          {s.findings && <div style={{ ...muted, marginBottom: 4 }}>{s.summary}</div>}
          {s.findings?.length > 0 && <ul style={{ margin: '4px 0 0 18px', padding: 0 }}>{s.findings.slice(0, 50).map((x, i) => <li key={i} style={{ fontSize: 12, color: '#c4c4d8' }}><code>{x.file}:{x.line}</code> {x.ruleId} ({x.severity}{x.tier === 'likely-safe' ? ', likely safe' : ''}{x.advisory ? `, ${ADVISORY_META.label.toLowerCase()}: information only` : ''}{x.status && x.status !== 'open' ? `, ${statusMeta(x.status).label.toLowerCase()}` : ''})</li>)}</ul>}
          {s.gaps?.length > 0 && <ul style={{ margin: '4px 0 0 18px', padding: 0 }}>{s.gaps.map((g, i) => <li key={i} style={{ fontSize: 12, color: '#fca5a5' }}>{g}</li>)}</ul>}
          {Array.isArray(s.inventory) && <InventoryBlock s={s} root={root} onConfirmed={() => setTick(t => t + 1)} />}
          {h.target?.kind === 'scanned-app' && (s.id === '164.312(a)(1)' || s.id === '164.312(d)') && <SecurityDynamicBlock s={s} root={root} onRan={() => setTick(t => t + 1)} />}
        </div>
      ))}
    </div>
  );
}

export default function SecurityFindingsPanel() {
  const [tab, setTab] = useState('findings');
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [status, setStatus] = useState('open');
  const [severity, setSeverity] = useState('all');
  const [tier, setTier] = useState('all');
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState(null);
  const [path, setPath] = useState('');
  const [scanning, setScanning] = useState(false);
  const [scanMsg, setScanMsg] = useState(null);

  const load = useCallback(() => api('/api/security/findings').then(d => { setData(d); setPath(p => p || d.summary?.lastRun?.root || d.defaultRoot || ''); setError(null); }).catch(e => setError(e.message)), []);
  useEffect(() => { load(); }, [load]);

  const scan = async () => {
    setScanning(true); setScanMsg(null);
    try {
      const r = await api('/api/security/findings/scan', { method: 'POST', body: JSON.stringify({ path }) });
      setScanMsg(`Scanned: ${r.findings} finding(s), ${r.likelySafe} of them likely safe (listed last), ${r.ms} ms.`);
      await load();
    } catch (e) { setScanMsg(`Scan failed: ${e.message}`); }
    setScanning(false);
  };

  const list = filterFindings(data?.findings || [], { status, severity, query, tier });
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10, color: '#e0e0f0' }}>
      <div style={{ display: 'flex', gap: 6 }}>
        <button style={btn(tab === 'findings')} onClick={() => setTab('findings')}>Findings</button>
        <button style={btn(tab === 'hipaa')} onClick={() => setTab('hipaa')}>HIPAA 164.312 map</button>
      </div>
      {tab === 'hipaa' ? <HipaaTab root={data?.summary?.lastRun?.root || null} /> : (
        <>
          <div style={{ ...muted }}>Security problems the scanner found in code, explained in plain words. Open one, decide what it is, and save: every change records who made it and leaves a signed receipt.</div>
          {error && <div style={{ ...box, color: '#fca5a5', fontSize: 12 }}>{error}</div>}
          <Summary summary={data?.summary} onShowLikely={() => { setStatus('open'); setTier('likely-safe'); setSelected(null); }} />
          <div style={{ ...box, display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
            <label htmlFor="scan-path" style={muted}>Folder</label>
            <input id="scan-path" value={path} onChange={e => setPath(e.target.value)} style={{ flex: 1, minWidth: 220, background: '#13111f', color: '#e0e0f0', border: '1px solid #2a2740', borderRadius: 6, padding: 6, fontSize: 12 }} />
            <button onClick={scan} disabled={scanning || !path} style={btn(!scanning, '#2563eb')}>{scanning ? 'Scanning…' : 'Scan this folder'}</button>
            {scanMsg && <span style={{ fontSize: 12, color: /failed/.test(scanMsg) ? '#fca5a5' : '#86efac' }}>{scanMsg}</span>}
          </div>
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
            {[...STATUS_ORDER, 'all'].map(s => (
              <button key={s} style={btn(status === s)} onClick={() => setStatus(s)}>
                {s === 'all' ? 'All' : statusMeta(s).label} ({s === 'all' ? (data?.findings || []).length : (data?.summary?.byStatus?.[s] ?? 0)})
              </button>
            ))}
            <select aria-label="Tier" value={tier} onChange={e => setTier(e.target.value)} style={{ background: '#2a2740', color: '#e0e0f0', border: 'none', borderRadius: 6, padding: 6, fontSize: 12 }}>
              <option value="all">All findings</option>
              <option value="primary">Not likely safe</option>
              <option value="likely-safe">Likely safe only</option>
            </select>
            <select aria-label="Severity" value={severity} onChange={e => setSeverity(e.target.value)} style={{ background: '#2a2740', color: '#e0e0f0', border: 'none', borderRadius: 6, padding: 6, fontSize: 12 }}>
              <option value="all">Any severity</option>
              {SEVERITY_ORDER.map(s => <option key={s} value={s}>{severityMeta(s).label}</option>)}
            </select>
            <input aria-label="Search findings" placeholder="Search file or words" value={query} onChange={e => setQuery(e.target.value)} style={{ background: '#13111f', color: '#e0e0f0', border: '1px solid #2a2740', borderRadius: 6, padding: 6, fontSize: 12 }} />
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: selected ? 'minmax(260px, 1fr) minmax(320px, 1.3fr)' : '1fr', gap: 10 }}>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }} data-testid="findings-list">
              {list.length === 0 && <div style={{ ...box, ...muted }}>{data ? 'Nothing here with these filters.' : 'Loading…'}</div>}
              {list.map(f => (
                <button key={f.fingerprint} onClick={() => setSelected(f.fingerprint)} data-fingerprint={f.fingerprint}
                  style={{ ...box, padding: 10, textAlign: 'left', border: selected === f.fingerprint ? '1px solid #6366f1' : '1px solid transparent', cursor: 'pointer', color: '#e0e0f0', opacity: f.present ? 1 : 0.55 }}>
                  <div style={{ display: 'flex', gap: 6, alignItems: 'center', marginBottom: 4 }}>
                    <Badge meta={severityMeta(f.severity)} small /> <Badge meta={statusMeta(f.status)} small /> {isLikelySafe(f) && <Badge meta={LIKELY_SAFE_META} small />} {f.advisory && <Badge meta={ADVISORY_META} small />}
                    <code style={{ fontSize: 11, color: '#c4b5fd' }}>{f.file}:{f.line}</code>
                  </div>
                  <div style={{ fontSize: 13 }}>{f.plain?.what}</div>
                  {isLikelySafe(f) && <div style={{ fontSize: 11, marginTop: 2, color: '#7dd3fc' }}>Likely safe: {f.likelySafeBecause}</div>}
                  {f.statusAt && f.status !== 'open' && <div style={{ ...muted, fontSize: 11, marginTop: 2 }}>{statusMeta(f.status).label} by {whoLabel(f.statusBy, f.statusVia)} {relTime(f.statusAt)}</div>}
                </button>
              ))}
            </div>
            {selected && <Detail fp={selected} onChanged={load} />}
          </div>
        </>
      )}
    </div>
  );
}
