import React, { useState, useEffect, useCallback } from 'react';

// Reads a reply and returns the server's own error text when the call was refused.
async function call(url, opts) {
  const res = await fetch(url, opts);
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.error) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}
const json = (method, body) => ({ method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const when = t => (t ? new Date(t).toLocaleString() : '—');
const EMPTY = { name: '', cron: '0 8 * * *', kind: 'agent', agentId: 'concierge', prompt: '', tool: '', args: '{}' };

export default function AutomationsPanel({ wsEvent }) {
  const [automations, setAutomations] = useState([]);
  const [form, setForm] = useState(EMPTY);
  const [agents, setAgents] = useState([]);
  const [tools, setTools] = useState([]);
  const [error, setError] = useState(null);
  const [note, setNote] = useState(null);
  const [open, setOpen] = useState(null);
  const [runs, setRuns] = useState({});
  const [confirmDel, setConfirmDel] = useState(null);

  const load = useCallback(() => {
    call('/api/automations').then(d => setAutomations(d.automations || [])).catch(e => setError(`Could not load automations: ${e.message}`));
    call('/api/fleet/agents').then(d => setAgents(d.agents || [])).catch(e => setError(`Could not load agents: ${e.message}`));
  }, []);
  const loadRuns = useCallback((id) => {
    call(`/api/automations/${id}/runs`).then(d => setRuns(r => ({ ...r, [id]: d.runs || [] }))).catch(e => setError(`Could not load run history: ${e.message}`));
  }, []);

  useEffect(() => { load(); }, [load]);
  // The tool list is large (hundreds); only fetch it when the tool form is chosen.
  useEffect(() => {
    if (form.kind === 'tool' && tools.length === 0) {
      call('/api/fleet/tools').then(d => setTools((d.tools || []).map(t => t.name).sort())).catch(e => setError(`Could not load tools: ${e.message}`));
    }
  }, [form.kind, tools.length]);
  useEffect(() => {
    if (wsEvent?.type === 'event' || wsEvent?.type === 'automation') { load(); if (open) loadRuns(open); }
  }, [wsEvent, load, open, loadRuns]);

  const create = async () => {
    setError(null); setNote(null);
    if (!form.name || !form.cron) { setError('Give the automation a name and a cron schedule.'); return; }
    let body = { name: form.name, cron: form.cron, kind: form.kind };
    if (form.kind === 'tool') {
      if (!form.tool) { setError('Pick a tool to run.'); return; }
      let args;
      try { args = JSON.parse(form.args || '{}'); } catch (e) { setError(`Arguments must be valid JSON (${e.message}).`); return; }
      body = { ...body, tool: form.tool, args };
    } else {
      body = { ...body, agentId: form.agentId, payload: { prompt: form.prompt } };
    }
    try {
      await call('/api/automations', json('POST', body));
      setForm(EMPTY); setNote('Automation created.'); load();
    } catch (e) { setError(`Create failed: ${e.message}`); }
  };

  const runNow = async (id) => {
    setError(null); setNote(null);
    try {
      await call(`/api/automations/${id}/run`, { method: 'POST' });
      setNote('Run finished.'); load(); loadRuns(id);
    } catch (e) { setError(`Run failed: ${e.message}`); load(); loadRuns(id); }
  };

  const toggle = async (a) => {
    setError(null); setNote(null);
    try {
      await call('/api/automations', json('POST', {
        id: a.id, name: a.name, cron: a.cron, kind: a.kind, agentId: a.agent_id, tool: a.tool,
        payload: a.payload || {}, enabled: !a.enabled,
      }));
      load();
    } catch (e) { setError(`Could not ${a.enabled ? 'disable' : 'enable'} it: ${e.message}`); }
  };

  const del = async (id) => {
    setError(null); setNote(null); setConfirmDel(null);
    try { await call(`/api/automations/${id}`, { method: 'DELETE' }); load(); }
    catch (e) { setError(`Delete failed: ${e.message}`); }
  };

  const showRuns = (id) => {
    if (open === id) { setOpen(null); return; }
    setOpen(id); loadRuns(id);
  };

  const inputStyle = { background: '#1a1a2e', border: '1px solid #333', borderRadius: 6, padding: '8px 12px', color: '#e0e0e8', fontSize: 13, width: '100%', boxSizing: 'border-box' };
  const small = (bg) => ({ background: bg, border: 'none', borderRadius: 6, padding: '4px 12px', color: '#fff', fontSize: 11, cursor: 'pointer' });

  return (
    <div style={{ padding: 24 }}>
      <h2 style={{ fontSize: 20, fontWeight: 700, color: '#a78bfa', marginBottom: 6 }}>Automations — Cron Scheduler</h2>
      <p style={{ color: '#666', fontSize: 12, marginBottom: 16 }}>Runs an agent with a prompt, or one tool, on a 5-field cron schedule (UTC). Checked every 15 seconds; data comes from /api/automations.</p>
      {error && <div style={{ background: '#2d1b1b', border: '1px solid #5b2b2b', borderRadius: 8, padding: '8px 12px', marginBottom: 16, color: '#f87171', fontSize: 13 }}>{error}</div>}
      {note && <div style={{ background: '#12261c', border: '1px solid #1f5a3a', borderRadius: 8, padding: '8px 12px', marginBottom: 16, color: '#86efac', fontSize: 13 }}>{note}</div>}

      <div style={{ background: '#111118', borderRadius: 12, padding: 20, marginBottom: 24 }}>
        <div style={{ fontSize: 14, fontWeight: 600, color: '#e0e0e8', marginBottom: 12 }}>New Automation</div>
        <div style={{ display: 'flex', gap: 8, marginBottom: 12 }}>
          {['agent', 'tool'].map(k => (
            <button key={k} onClick={() => setForm(f => ({ ...f, kind: k }))} style={{
              ...small(form.kind === k ? '#6366f1' : '#1a1a2e'), border: '1px solid #333', padding: '6px 14px', fontSize: 12,
            }}>{k === 'agent' ? 'Ask an agent' : 'Run a tool'}</button>
          ))}
        </div>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
          <input placeholder="Name" value={form.name} onChange={e => setForm(f => ({ ...f, name: e.target.value }))} style={inputStyle} />
          <input placeholder="Cron (5-field UTC, e.g. 0 8 * * *)" value={form.cron} onChange={e => setForm(f => ({ ...f, cron: e.target.value }))} style={inputStyle} />
          {form.kind === 'agent' ? (
            <>
              <select value={form.agentId} onChange={e => setForm(f => ({ ...f, agentId: e.target.value }))} style={inputStyle}>
                {agents.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}
              </select>
              <input placeholder="Prompt for agent" value={form.prompt} onChange={e => setForm(f => ({ ...f, prompt: e.target.value }))} style={inputStyle} />
            </>
          ) : (
            <>
              <select value={form.tool} onChange={e => setForm(f => ({ ...f, tool: e.target.value }))} style={inputStyle}>
                <option value="">{tools.length ? 'Choose a tool...' : 'Loading tools...'}</option>
                {tools.map(t => <option key={t} value={t}>{t}</option>)}
              </select>
              <input placeholder='Arguments as JSON, e.g. {"mode":"status"}' value={form.args} onChange={e => setForm(f => ({ ...f, args: e.target.value }))} style={inputStyle} />
            </>
          )}
        </div>
        <button onClick={create} style={{ marginTop: 12, background: '#6366f1', border: 'none', borderRadius: 8, padding: '8px 20px', color: '#fff', fontSize: 13, fontWeight: 600, cursor: 'pointer' }}>Create Automation</button>
      </div>

      <div>
        {automations.length === 0 && <div style={{ color: '#555', fontSize: 13 }}>No automations yet.</div>}
        {automations.map(a => (
          <div key={a.id} style={{ background: '#111118', borderRadius: 8, padding: '14px 16px', marginBottom: 8, border: '1px solid #222', opacity: a.enabled ? 1 : 0.65 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12 }}>
              <div style={{ minWidth: 0 }}>
                <div style={{ fontSize: 14, fontWeight: 600, color: '#e0e0e8' }}>{a.name}</div>
                <div style={{ fontSize: 11, color: '#888', marginTop: 4 }}>
                  {a.cron} · {a.kind} → {a.agent_id || a.tool || '—'} · {a.enabled ? 'enabled' : 'paused'}
                </div>
                {a.lastRun && <div style={{ fontSize: 10, color: a.lastRun.status === 'error' ? '#f87171' : '#555', marginTop: 2 }}>Last: {a.lastRun.status} at {when(a.lastRun.started_at)}{a.lastRun.error ? ` — ${a.lastRun.error}` : ''}</div>}
              </div>
              <div style={{ display: 'flex', gap: 8, flexShrink: 0 }}>
                <button onClick={() => toggle(a)} style={small(a.enabled ? '#92400e' : '#2563eb')}>{a.enabled ? 'Pause' : 'Enable'}</button>
                <button onClick={() => showRuns(a.id)} style={small('#374151')}>{open === a.id ? 'Hide history' : 'History'}</button>
                <button onClick={() => runNow(a.id)} style={small('#10b981')}>Run Now</button>
                {confirmDel === a.id ? (
                  <>
                    <button onClick={() => del(a.id)} style={small('#dc2626')}>Really delete?</button>
                    <button onClick={() => setConfirmDel(null)} style={small('#374151')}>Keep</button>
                  </>
                ) : <button onClick={() => setConfirmDel(a.id)} style={small('#dc2626')}>Delete</button>}
              </div>
            </div>
            {open === a.id && (
              <div style={{ marginTop: 10, borderTop: '1px solid #222', paddingTop: 8 }}>
                {!runs[a.id] ? <div style={{ color: '#555', fontSize: 12 }}>Loading...</div>
                  : runs[a.id].length === 0 ? <div style={{ color: '#555', fontSize: 12 }}>It has not run yet.</div>
                  : runs[a.id].map(r => (
                    <div key={r.id} style={{ fontSize: 11, color: '#aaa', padding: '4px 0', borderBottom: '1px solid #1a1a2e' }}>
                      <span style={{ color: r.status === 'error' ? '#f87171' : r.status === 'done' ? '#86efac' : '#fbbf24', fontWeight: 600 }}>{r.status}</span>
                      {' · '}{r.trigger_type} · {when(r.started_at)}
                      {r.finished_at ? ` · ${Math.round((r.finished_at - r.started_at) / 1000)} s` : ''}
                      {r.thread_id ? ` · thread ${String(r.thread_id).slice(0, 8)}` : ''}
                      {(r.error || r.output) && <div style={{ color: r.error ? '#fca5a5' : '#888', whiteSpace: 'pre-wrap', wordBreak: 'break-word', marginTop: 2 }}>{String(r.error || r.output).slice(0, 400)}</div>}
                    </div>
                  ))}
              </div>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}
