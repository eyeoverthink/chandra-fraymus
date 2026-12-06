import React, { useState, useEffect, useCallback } from 'react';

const C = {
  bg: '#0a0a0f', card: '#111118', border: '#1e1e2a',
  text: '#e0e0e0', dim: '#666', accent: '#16a34a',
  green: '#10b981', red: '#ef4444', amber: '#f59e0b',
  purple: '#a78bfa', blue: '#3b82f6', teal: '#14b8a6',
};

const PRIORITY_COLORS = { high: C.red, medium: C.amber, low: C.teal };
const STATUS_COLORS = { proposed: C.blue, active: C.accent, executing: C.amber, completed: C.green, rejected: C.red, failed: C.red, blocked: C.amber, shelved: '#6b7280', expired: '#6b7280' };

function PriorityBadge({ priority }) {
  const color = PRIORITY_COLORS[priority] || C.dim;
  return (
    <span style={{ background: color + '20', color, padding: '1px 6px', borderRadius: 4, fontSize: 10, fontWeight: 600, textTransform: 'uppercase' }}>
      {priority || 'medium'}
    </span>
  );
}

function StatusBadge({ status }) {
  const color = STATUS_COLORS[status] || C.dim;
  return (
    <span style={{ background: color + '20', color, padding: '1px 6px', borderRadius: 4, fontSize: 10, fontWeight: 600, textTransform: 'uppercase' }}>
      {status || 'proposed'}
    </span>
  );
}

function StatCard({ label, value, color }) {
  return (
    <div style={{ background: C.card, border: `1px solid ${C.border}`, borderRadius: 8, padding: '10px 14px', textAlign: 'center', flex: 1 }}>
      <div style={{ fontSize: 22, fontWeight: 700, color }}>{value}</div>
      <div style={{ fontSize: 10, color: C.dim, marginTop: 2 }}>{label}</div>
    </div>
  );
}

export default function GoalsPanel({ wsEvent }) {
  const [proposals, setProposals] = useState([]);
  const [selected, setSelected] = useState(null);
  const [detail, setDetail] = useState(null);
  const [generating, setGenerating] = useState(false);
  const [statusFilter, setStatusFilter] = useState(null);
  const [error, setError] = useState('');
  const [exec, setExec] = useState(null);       // /api/goal-executor: totals across ALL goals, in-flight run
  const [runs, setRuns] = useState([]);         // executions of the selected goal
  const [note, setNote] = useState('');

  const loadExec = useCallback(async () => {
    try { const r = await fetch('/api/goal-executor'); if (r.ok) setExec(await r.json()); } catch (e) { setError(e.message); }
  }, []);

  const loadList = useCallback(async () => {
    try {
      const url = statusFilter ? `/api/goals?limit=50&status=${statusFilter}` : '/api/goals?limit=50';
      const res = await fetch(url);
      const data = await res.json();
      setProposals(data.proposals || []);
    } catch (e) { setError(e.message); }
  }, [statusFilter]);

  const loadDetail = useCallback(async (id) => {
    try {
      const res = await fetch(`/api/goals/${id}`);
      const data = await res.json();
      setDetail(data);
      setSelected(id);
      const h = await fetch('/api/goal-executor/history?limit=200').then(r => r.json()).catch(() => ({}));
      setRuns((h.executions || []).filter(x => x.goal_id === id));
    } catch (e) { setError(e.message); }
  }, []);

  useEffect(() => { loadList(); loadExec(); }, [loadList, loadExec]);
  useEffect(() => {
    const t = setInterval(() => { loadList(); loadExec(); }, 15000);
    return () => clearInterval(t);
  }, [loadList, loadExec]);
  useEffect(() => {
    if (wsEvent?.type === 'system.goal' || wsEvent?.topic === 'system.goals') { loadList(); loadExec(); }
  }, [wsEvent, loadList, loadExec]);

  const runNow = async (id) => {
    setNote('Started: an agent is working on this goal (up to 10 minutes). The list updates by itself.');
    try {
      const r = await fetch('/api/goal-executor/run', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ goalId: id, force: true }) });
      const d = await r.json();
      setNote(d.executed ? `Finished: ${d.status || 'done'}${d.quality != null ? ` · quality ${Number(d.quality).toFixed(2)}` : ''}` : `Not run: ${d.reason || d.error || 'unknown reason'}`);
      loadList(); loadExec(); if (selected === id) loadDetail(id);
    } catch (e) { setNote(''); setError(e.message); }
  };

  const generateGoals = async () => {
    setGenerating(true);
    setError('');
    try {
      const res = await fetch('/api/goals/generate', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      const data = await res.json();
      if (data.error) throw new Error(data.error);
      loadList();
    } catch (e) { setError(e.message); }
    setGenerating(false);
  };

  const updateStatus = async (id, status) => {
    try {
      const r = await fetch(`/api/goals/${id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ status }) });
      if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || `HTTP ${r.status}`);
      loadList(); loadExec();
      if (selected === id) loadDetail(id);
    } catch (e) { setError(e.message); }
  };

  const deleteGoal = async (id) => {
    try {
      await fetch(`/api/goals/${id}`, { method: 'DELETE' });
      if (selected === id) { setSelected(null); setDetail(null); }
      loadList();
    } catch (e) { setError(e.message); }
  };

  // Totals come from the executor (every goal ever), not from the 50 rows shown
  const t = exec?.proposals || {};
  const total = Object.values(t).reduce((a, b) => a + b, 0);

  const FILTERS = [null, 'proposed', 'executing', 'completed', 'failed', 'blocked', 'shelved', 'expired', 'rejected'];
  const doneWhen = (o) => { const m = /\(Done when:\s*([^)]*)\)\s*$/.exec(o || ''); return m ? m[1] : null; };
  const plain = (o) => String(o || '').replace(/\s*\(Done when:[^)]*\)\s*$/, '');

  return (
    <div style={{ padding: '16px 20px', fontFamily: 'system-ui, -apple-system, sans-serif', color: C.text, maxHeight: '100%', overflowY: 'auto' }}>
      <h2 style={{ margin: '0 0 4px', fontSize: 18, fontWeight: 700 }}>Goals</h2>
      <p style={{ fontSize: 11, color: C.dim, margin: '0 0 16px' }}>Goals come from measured problems (self-audit findings, run errors, weak capability scores, failed jobs) and your projects (data/projects.json). Each names how it is checked ("done when"). An agent picks one up every few minutes and its result is scored.</p>

      {error && <div style={{ color: C.red, fontSize: 12, marginBottom: 8 }}>{error}</div>}

      <div style={{ display: 'flex', gap: 8, marginBottom: 16 }}>
        <StatCard label="All goals" value={total} color={C.text} />
        <StatCard label="Waiting" value={t.proposed || 0} color={C.blue} />
        <StatCard label="Completed" value={t.completed || 0} color={C.green} />
        <StatCard label="Failed / blocked" value={(t.failed || 0) + (t.blocked || 0)} color={C.red} />
        <StatCard label="Last 24 h run" value={exec?.last24h ? `${exec.last24h.completed}/${exec.last24h.executed}` : '—'} color={C.amber} />
      </div>
      {exec?.inFlight && (
        <div style={{ fontSize: 11, color: C.amber, marginBottom: 10 }}>
          Working now: agent <b>{exec.inFlight.agentId}</b> on goal {exec.inFlight.goalId} since {new Date(exec.inFlight.startedAt).toLocaleTimeString()}
        </div>
      )}
      {exec && !exec.inFlight && exec.lastCycle && (
        <div style={{ fontSize: 11, color: C.dim, marginBottom: 10 }}>
          Executor {exec.running ? 'on' : 'off'} · last check {new Date(exec.lastCycle.at).toLocaleTimeString()}: {exec.lastCycle.executed ? 'ran a goal' : (exec.lastCycle.reason || 'nothing run').replace(/_/g, ' ')}
        </div>
      )}
      {note && <div style={{ fontSize: 11, color: C.teal, marginBottom: 10 }}>{note}</div>}

      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 }}>
        <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
          {FILTERS.map(f => (
            <button key={f || 'all'} onClick={() => setStatusFilter(f)} style={{
              background: statusFilter === f ? C.accent + '30' : 'transparent', border: `1px solid ${statusFilter === f ? C.accent : C.border}`,
              borderRadius: 4, padding: '3px 8px', fontSize: 10, color: statusFilter === f ? C.accent : C.dim, cursor: 'pointer',
            }}>{f || 'All'}</button>
          ))}
        </div>
        <button onClick={generateGoals} disabled={generating} style={{
          background: generating ? C.dim : C.accent, color: '#fff', border: 'none', borderRadius: 6,
          padding: '5px 14px', fontSize: 11, cursor: generating ? 'default' : 'pointer', fontWeight: 600,
        }}>{generating ? 'Generating...' : 'Generate Goals'}</button>
      </div>

      <div style={{ display: 'flex', gap: 12 }}>
        <div style={{ flex: '0 0 280px', maxHeight: 520, overflowY: 'auto' }}>
          {proposals.map(p => (
            <div key={p.id} onClick={() => loadDetail(p.id)} style={{
              background: selected === p.id ? C.accent + '12' : C.card, border: `1px solid ${selected === p.id ? C.accent + '40' : C.border}`,
              borderRadius: 8, padding: '10px 12px', marginBottom: 6, cursor: 'pointer', transition: 'all 0.15s',
            }}>
              <div style={{ fontSize: 12, color: C.text, fontWeight: 500, marginBottom: 4, lineHeight: 1.4, display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden' }}>
                {plain(p.objective)}
              </div>
              <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                <StatusBadge status={p.status} />
                <PriorityBadge priority={p.priority} />
                <span style={{ fontSize: 10, color: C.dim, marginLeft: 'auto' }}>{p.complexity || 'moderate'}</span>
              </div>
            </div>
          ))}
          {proposals.length === 0 && <div style={{ color: C.dim, fontSize: 11, textAlign: 'center', padding: 20 }}>No goal proposals yet</div>}
        </div>

        <div style={{ flex: 1, minWidth: 0 }}>
          {detail ? (
            <div style={{ background: C.card, border: `1px solid ${C.border}`, borderRadius: 10, padding: 16 }}>
              <div style={{ fontSize: 14, fontWeight: 600, color: C.text, marginBottom: 6, lineHeight: 1.4 }}>{plain(detail.objective)}</div>
              {doneWhen(detail.objective) && (
                <div style={{ fontSize: 11, color: C.teal, marginBottom: 8 }}>Done when: {doneWhen(detail.objective)}</div>
              )}
              <div style={{ display: 'flex', gap: 6, marginBottom: 12 }}>
                <StatusBadge status={detail.status} />
                <PriorityBadge priority={detail.priority} />
                <span style={{ fontSize: 10, color: C.dim }}>{detail.complexity}</span>
                <span style={{ fontSize: 10, color: C.dim, marginLeft: 'auto' }}>Source: {detail.source}</span>
              </div>

              {detail.rationale && (
                <div style={{ marginBottom: 12 }}>
                  <div style={{ fontSize: 11, fontWeight: 600, color: C.purple, marginBottom: 4 }}>Rationale</div>
                  <div style={{ fontSize: 12, color: C.dim, lineHeight: 1.5 }}>{detail.rationale}</div>
                </div>
              )}

              {detail.builds_on && (
                <div style={{ fontSize: 11, color: C.dim, marginBottom: 8 }}>
                  Grounded in: <span style={{ color: C.teal, fontFamily: 'monospace' }}>{detail.builds_on}</span>
                </div>
              )}

              {detail.landscape_summary && (
                <div style={{ marginBottom: 12 }}>
                  <div style={{ fontSize: 11, fontWeight: 600, color: C.amber, marginBottom: 4 }}>Landscape Summary</div>
                  <div style={{ fontSize: 11, color: C.dim, lineHeight: 1.5, fontStyle: 'italic' }}>{detail.landscape_summary}</div>
                </div>
              )}

              {detail.chain_run_id && (
                <div style={{ fontSize: 11, color: C.dim, marginBottom: 12 }}>
                  Chain run: <span style={{ color: C.blue, fontFamily: 'monospace' }}>{detail.chain_run_id}</span>
                </div>
              )}

              {runs.length > 0 && (
                <div style={{ marginBottom: 12 }}>
                  <div style={{ fontSize: 11, fontWeight: 600, color: C.blue, marginBottom: 4 }}>Runs</div>
                  {runs.map(r => (
                    <div key={r.id} style={{ fontSize: 11, color: C.dim, borderTop: `1px solid ${C.border}`, padding: '5px 0' }}>
                      <span style={{ color: STATUS_COLORS[r.status] || C.dim }}>{r.status}</span> · {r.agent_id}
                      {r.quality != null && <> · quality <b style={{ color: C.text }}>{Number(r.quality).toFixed(2)}</b></>}
                      {r.duration_ms != null && <> · {Math.round(r.duration_ms / 1000)} s</>}
                      {' · '}{new Date(r.started_at).toLocaleString()}
                      {r.error && <div style={{ color: C.red }}>{r.error}</div>}
                      {r.reply_excerpt && <div style={{ color: C.text, marginTop: 2, lineHeight: 1.4 }}>{r.reply_excerpt}</div>}
                    </div>
                  ))}
                </div>
              )}

              <div style={{ display: 'flex', gap: 6, marginTop: 12, borderTop: `1px solid ${C.border}`, paddingTop: 10 }}>
                {['proposed', 'failed'].includes(detail.status) && (
                  <button onClick={() => runNow(detail.id)} style={{ background: C.accent, color: '#fff', border: 'none', borderRadius: 5, padding: '4px 12px', fontSize: 11, cursor: 'pointer', fontWeight: 600 }}>Run now</button>
                )}
                {['blocked', 'shelved', 'expired', 'rejected'].includes(detail.status) && (
                  <button onClick={() => updateStatus(detail.id, 'proposed')} style={{ background: C.blue, color: '#fff', border: 'none', borderRadius: 5, padding: '4px 12px', fontSize: 11, cursor: 'pointer', fontWeight: 600 }}>Put back in the queue</button>
                )}
                {detail.status === 'proposed' && (
                  <button onClick={() => updateStatus(detail.id, 'rejected')} style={{ background: C.red + '30', color: C.red, border: `1px solid ${C.red}40`, borderRadius: 5, padding: '4px 12px', fontSize: 11, cursor: 'pointer' }}>Reject</button>
                )}
                <button onClick={() => deleteGoal(detail.id)} style={{ background: '#1a1a2e', color: C.dim, border: `1px solid ${C.border}`, borderRadius: 5, padding: '4px 12px', fontSize: 11, cursor: 'pointer', marginLeft: 'auto' }}>Delete</button>
              </div>
            </div>
          ) : (
            <div style={{ color: C.dim, fontSize: 12, textAlign: 'center', padding: 40 }}>Select a goal to view details</div>
          )}
        </div>
      </div>
    </div>
  );
}
