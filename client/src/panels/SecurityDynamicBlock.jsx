import { useState } from 'react';
import { dynamicRowLine, dynamicRunBody, dynamicRunHeaders, canRunDynamic, MIN_DYNAMIC_REASON } from './securityDynamic.js';

// Sandboxed dynamic verification (DAST, 2026-12-12) in a HIPAA row of the scanned app: what the last dynamic run showed,
// and the owner's explicit action to run the app in the sandbox and probe every route. The run needs an admin Bearer
// token typed here each time (sent with this one request, never stored): the server refuses a run from the page's own
// credentials, because it executes the client's code.
const muted = { color: '#a0a0b8', fontSize: 12 };
const input = { background: '#13111f', color: '#e0e0f0', border: '1px solid #2a2740', borderRadius: 6, padding: 4, fontSize: 12 };

export default function SecurityDynamicBlock({ s, root, onRan }) {
  const [token, setToken] = useState('');
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState(null);
  const ready = canRunDynamic({ token, reason, scanId: s.scanId });
  const run = async () => {
    setBusy(true); setMsg(null);
    try {
      const r = await fetch('/api/security/findings/dynamic', { method: 'POST', headers: { 'content-type': 'application/json', ...dynamicRunHeaders(token) }, body: JSON.stringify(dynamicRunBody(root, reason, s)) });
      const body = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(body.error || `${r.status} ${r.statusText}`);
      setMsg({ ok: true, text: `Run ${body.id}: ${body.status}. A signed receipt records who ran it, the code, the image and the fixtures.` });
      setReason(''); onRan?.();
    } catch (e) { setMsg({ ok: false, text: e.message }); }
    setToken(''); setBusy(false);
  };
  return (
    <div style={{ marginTop: 6 }} data-testid="dynamic-block">
      <div style={{ fontSize: 12, color: s.dynamic?.valid ? (s.dynamic.counts?.['verified-open'] ? '#fca5a5' : '#86efac') : '#fbbf24', marginBottom: 4 }} data-testid="dynamic-row">{dynamicRowLine(s.dynamic)}</div>
      {s.id === '164.312(a)(1)' && (
        <details>
          <summary style={{ ...muted, cursor: 'pointer' }}>Run the app in the sandbox and probe every route (runs the client's code: your explicit choice each time)</summary>
          <div style={{ ...muted, margin: '4px 0' }}>Docker must be running. The app starts from <code>.chandra-security.json</code> "dynamic" with its own test values, in a container with no network, a read-only copy of the repo, 2 CPUs, 1 GB and 120 s; it is removed at the end. Bodies are never stored.</div>
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
            <input type="password" autoComplete="off" aria-label="admin token" value={token} onChange={e => setToken(e.target.value)} placeholder="admin token (not stored)" style={{ ...input, width: 200 }} />
            <input aria-label="why run the app now" value={reason} onChange={e => setReason(e.target.value)} placeholder={`why (at least ${MIN_DYNAMIC_REASON} characters)`} style={{ ...input, flex: 1, minWidth: 200 }} />
            <button onClick={run} disabled={busy || !ready} style={{ background: ready && !busy ? '#b45309' : '#2a2740', color: '#fff', border: 'none', borderRadius: 6, padding: '6px 10px', fontSize: 12, cursor: 'pointer', opacity: ready && !busy ? 1 : 0.5 }}>{busy ? 'Running… (up to 2 minutes)' : 'Run dynamic probes'}</button>
          </div>
          {msg && <div style={{ fontSize: 12, marginTop: 4, color: msg.ok ? '#86efac' : '#fca5a5' }}>{msg.text}</div>}
        </details>
      )}
    </div>
  );
}
