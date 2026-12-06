import React, { useState, useEffect, useCallback } from 'react';

// Model Pool (2026-12-06). This drawer used to read model_routing_log, which only the Needle GPU queue writes, so it
// showed 0 forever while every model call really went through the model pool (server/intelligence/model-pool.js).
// It now shows the pool itself: the machines in MODEL_HOSTS order, whether each can take a call now and why not,
// measured speeds, and what the calls of the last hours were (card_ledger kind='model': one row per pool call).

const C = {
  card: '#111118', border: '#1e1e2a', text: '#e0e0e0', dim: '#777', accent: '#2563eb',
  green: '#10b981', red: '#ef4444', amber: '#f59e0b', teal: '#14b8a6',
};

const Th = ({ children, right }) => <th style={{ textAlign: right ? 'right' : 'left', fontWeight: 500, color: C.dim, padding: '4px 6px', fontSize: 10 }}>{children}</th>;
const Td = ({ children, right, color }) => <td style={{ textAlign: right ? 'right' : 'left', padding: '4px 6px', color: color || C.text, fontSize: 11, verticalAlign: 'top' }}>{children}</td>;
const ago = t => { if (!t) return '—'; const s = Math.round((Date.now() - t) / 1000); return s < 90 ? `${s} s ago` : s < 5400 ? `${Math.round(s / 60)} min ago` : `${Math.round(s / 3600)} h ago`; };
const modelOf = d => { try { return JSON.parse(d || '{}').model || ''; } catch { return ''; } };
const pct = (ok, n) => n ? `${Math.round((ok / n) * 100)}%` : '—';

function Section({ title, note, children }) {
  return (
    <div style={{ background: C.card, border: `1px solid ${C.border}`, borderRadius: 8, padding: 12, marginBottom: 12 }}>
      <div style={{ fontSize: 12, fontWeight: 600, marginBottom: note ? 2 : 8 }}>{title}</div>
      {note && <div style={{ fontSize: 10, color: C.dim, marginBottom: 8 }}>{note}</div>}
      {children}
    </div>
  );
}

export default function ModelRouterPanel() {
  const [pool, setPool] = useState(null);
  const [calls, setCalls] = useState(null);
  const [hours, setHours] = useState(24);
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    try {
      const [p, c] = await Promise.all([
        fetch('/api/intelligence/model-pool').then(r => r.json()),
        fetch(`/api/intelligence/model-pool/calls?hours=${hours}&recent=25`).then(r => r.json()),
      ]);
      setPool(p); setCalls(c); setError('');
    } catch (e) { setError(e.message); }
  }, [hours]);

  useEffect(() => { load(); const t = setInterval(load, 10000); return () => clearInterval(t); }, [load]);

  const checkNow = async () => {
    setChecking(true);
    try { await fetch('/api/intelligence/model-pool/check', { method: 'POST' }); await load(); } catch (e) { setError(e.message); }
    setChecking(false);
  };

  const hosts = pool?.hosts || [];
  return (
    <div style={{ padding: '16px 20px', fontFamily: 'system-ui, -apple-system, sans-serif', color: C.text, maxHeight: '100%', overflowY: 'auto' }}>
      <h2 style={{ margin: '0 0 4px', fontSize: 18, fontWeight: 700 }}>Model Pool</h2>
      <p style={{ fontSize: 11, color: C.dim, margin: '0 0 14px', lineHeight: 1.5 }}>
        Every model call (agents, goals, dreams, debates, the narrator…) goes to the first machine below that can finish it in
        time, in the order set by MODEL_HOSTS. A machine is passed over while it is down, busy rendering on its card, or too
        slow for the call; this page says which and why.
      </p>
      {error && <div style={{ color: C.red, fontSize: 12, marginBottom: 8 }}>{error}</div>}

      <Section title="Machines (in order of preference)">
        <table style={{ width: '100%', borderCollapse: 'collapse' }}>
          <thead><tr><Th>Machine</Th><Th>Default model</Th><Th>State</Th><Th right>Calls</Th><Th right>Failed</Th><Th right>Typical</Th><Th>Last answer</Th></tr></thead>
          <tbody>
            {hosts.map(h => (
              <tr key={h.name} style={{ borderTop: `1px solid ${C.border}` }}>
                <Td><b>{h.name}</b><div style={{ color: C.dim, fontSize: 10 }}>{h.address}{h.slow > 1 ? ` · CPU (×${h.slow} slower)` : ''}</div></Td>
                <Td>{h.defaultModel}<div style={{ color: C.dim, fontSize: 10 }}>window {h.ctx} tokens</div></Td>
                <Td color={h.healthy ? C.green : C.amber}>
                  {h.healthy ? (h.inFlight ? `answering (${h.inFlight})` : 'ready') : 'passed over'}
                  {!h.healthy && h.why && <div style={{ color: C.dim, fontSize: 10, maxWidth: 220 }}>{h.why}</div>}
                </Td>
                <Td right>{h.calls}</Td>
                <Td right color={h.failures ? C.red : C.dim}>{h.failures}</Td>
                <Td right>{h.meanSeconds != null ? `${h.meanSeconds} s` : '—'}</Td>
                <Td color={C.dim}>{ago(h.lastOkAt)}</Td>
              </tr>
            ))}
          </tbody>
        </table>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginTop: 8 }}>
          <button onClick={checkNow} disabled={checking} style={{ background: C.accent, color: '#fff', border: 'none', borderRadius: 5, padding: '4px 12px', fontSize: 11, cursor: 'pointer' }}>
            {checking ? 'Checking…' : 'Check machines now'}
          </button>
          <span style={{ fontSize: 10, color: C.dim }}>Calls/failed/typical count since the server started.{pool?.tooSlow ? ` ${pool.tooSlow} background calls skipped as too slow for every machine.` : ''}</span>
        </div>
        {(pool?.refused || []).length > 0 && <div style={{ fontSize: 10, color: C.red, marginTop: 6 }}>Refused (public address): {pool.refused.join(', ')}</div>}
      </Section>

      <Section title="Measured speed" note="Tokens per second from the machines' own replies. Reading is the prompt; writing is the answer.">
        <table style={{ width: '100%', borderCollapse: 'collapse' }}>
          <thead><tr><Th>Machine</Th><Th>Model</Th><Th right>Reads/s</Th><Th right>Writes/s</Th><Th right>Replies</Th></tr></thead>
          <tbody>
            {(pool?.speeds || []).map((s, i) => (
              <tr key={i} style={{ borderTop: `1px solid ${C.border}` }}>
                <Td>{s.machine}</Td><Td>{s.model}</Td>
                <Td right>{Math.round(s.readTokensPerSecond)}</Td><Td right>{s.writeTokensPerSecond}</Td><Td right color={C.dim}>{s.replies}</Td>
              </tr>
            ))}
          </tbody>
        </table>
      </Section>

      <Section title={`Calls in the last ${hours} h`} note="From the card ledger: one row per model call, whoever made it.">
        <div style={{ display: 'flex', gap: 4, marginBottom: 8 }}>
          {[1, 6, 24, 168].map(n => (
            <button key={n} onClick={() => setHours(n)} style={{ background: hours === n ? C.accent + '30' : 'transparent', border: `1px solid ${hours === n ? C.accent : C.border}`, color: hours === n ? C.text : C.dim, borderRadius: 4, padding: '2px 8px', fontSize: 10, cursor: 'pointer' }}>
              {n < 24 ? `${n} h` : `${n / 24} d`}
            </button>
          ))}
        </div>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
          <table style={{ width: '100%', borderCollapse: 'collapse' }}>
            <thead><tr><Th>Machine</Th><Th right>Calls</Th><Th right>Answered</Th><Th right>Typical</Th></tr></thead>
            <tbody>{(calls?.byMachine || []).map(r => (
              <tr key={r.machine} style={{ borderTop: `1px solid ${C.border}` }}><Td>{r.machine}</Td><Td right>{r.calls}</Td><Td right>{pct(r.ok, r.calls)}</Td><Td right>{r.meanSeconds} s</Td></tr>
            ))}</tbody>
          </table>
          <table style={{ width: '100%', borderCollapse: 'collapse' }}>
            <thead><tr><Th>Who called</Th><Th right>Calls</Th><Th right>Answered</Th></tr></thead>
            <tbody>{(calls?.byCaller || []).map(r => (
              <tr key={r.label} style={{ borderTop: `1px solid ${C.border}` }}><Td>{r.label || '(no label)'}</Td><Td right>{r.calls}</Td><Td right>{pct(r.ok, r.calls)}</Td></tr>
            ))}</tbody>
          </table>
        </div>
      </Section>

      <Section title="Newest calls">
        <table style={{ width: '100%', borderCollapse: 'collapse' }}>
          <thead><tr><Th>When</Th><Th>Machine</Th><Th>Caller</Th><Th>For</Th><Th right>Seconds</Th><Th>Result</Th></tr></thead>
          <tbody>{(calls?.recent || []).map((r, i) => (
            <tr key={i} style={{ borderTop: `1px solid ${C.border}` }}>
              <Td color={C.dim}>{new Date(r.at).toLocaleTimeString()}</Td><Td>{r.machine}<div style={{ color: C.dim, fontSize: 10 }}>{modelOf(r.detail)}</div></Td><Td>{r.label}</Td><Td color={C.dim}>{r.origin}</Td>
              <Td right>{r.seconds}</Td><Td color={r.ok ? C.green : C.red}>{r.ok ? 'answered' : 'failed'}</Td>
            </tr>
          ))}</tbody>
        </table>
        {calls && !calls.recent?.length && <div style={{ fontSize: 11, color: C.dim }}>No model calls in this window.</div>}
      </Section>
    </div>
  );
}
