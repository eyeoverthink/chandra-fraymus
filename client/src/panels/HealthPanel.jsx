import React, { useState, useEffect, useCallback } from 'react';

const C = '#ef4444';
const BG = '#1a0a0a';
const BORDER = '#331111';

function StatCard({ label, value, sub, color }) {
  return (
    <div style={{ background: BG, border: `1px solid ${BORDER}`, borderRadius: 10, padding: '14px 16px', flex: 1, minWidth: 120 }}>
      <div style={{ fontSize: 11, color: '#888', marginBottom: 4 }}>{label}</div>
      <div style={{ fontSize: 22, fontWeight: 700, color: color || C }}>{value}</div>
      {sub && <div style={{ fontSize: 11, color: '#666', marginTop: 2 }}>{sub}</div>}
    </div>
  );
}

function AlertRow({ alert, onResolve, busy }) {
  const sevColor = alert.severity === 'critical' ? '#ef4444' : '#f59e0b';
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '8px 12px', borderBottom: `1px solid ${BORDER}` }}>
      <span style={{ width: 8, height: 8, borderRadius: '50%', background: sevColor, flexShrink: 0 }} />
      <div style={{ flex: 1 }}>
        <div style={{ fontSize: 13, color: '#e0e0e8' }}>{alert.message}</div>
        <div style={{ fontSize: 11, color: '#666' }}>{alert.rule} · {new Date(alert.created_at).toLocaleTimeString()}</div>
      </div>
      <button disabled={busy} onClick={() => onResolve(alert.id)} style={{
        background: '#222', border: '1px solid #333', borderRadius: 6, padding: '3px 10px', color: '#888', cursor: 'pointer', fontSize: 11,
      }}>Resolve</button>
    </div>
  );
}

function MetricBar({ label, value, max, unit }) {
  const pct = Math.min(100, (value / (max || 1)) * 100);
  const barColor = pct > 80 ? '#ef4444' : pct > 50 ? '#f59e0b' : '#22c55e';
  return (
    <div style={{ marginBottom: 10 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12, color: '#aaa', marginBottom: 3 }}>
        <span>{label}</span>
        <span>{value}{unit}</span>
      </div>
      <div style={{ background: '#111', borderRadius: 4, height: 6 }}>
        <div style={{ background: barColor, borderRadius: 4, height: 6, width: `${pct}%`, transition: 'width 0.5s' }} />
      </div>
    </div>
  );
}

const SHOWN = 20;
const box = { background: BG, border: `1px solid ${BORDER}`, borderRadius: 10, padding: 16, marginBottom: 18 };
const title = { fontSize: 13, color: '#aaa', marginBottom: 10, fontWeight: 600 };
const note = { fontSize: 11, color: '#666', marginTop: 6, lineHeight: 1.5 };
const ago = ms => {
  if (!ms) return 'never';
  const s = Math.round((Date.now() - ms) / 1000);
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  return `${Math.round(s / 3600)} h ago`;
};

async function getJson(url) {
  const r = await fetch(url);
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
  return d;
}

// One extra source (resource envelope, model pool, self-audit): loads on its own so a slow
// or failing one never blanks the rest of the panel.
function useSource(url, everyMs) {
  const [state, setState] = useState({ data: null, error: null, loading: true });
  const load = useCallback(() => {
    getJson(url)
      .then(data => setState({ data, error: null, loading: false }))
      .catch(e => setState(s => ({ data: s.data, error: e.message, loading: false })));
  }, [url]);
  useEffect(() => { load(); const t = setInterval(load, everyMs); return () => clearInterval(t); }, [load, everyMs]);
  return state;
}

function SourceState({ s, what }) {
  if (s.loading && !s.data) return <div style={{ fontSize: 12, color: '#888' }}>Loading {what}…</div>;
  if (s.error) return <div style={{ fontSize: 12, color: '#ef4444' }}>Could not read {what}: {s.error}</div>;
  return null;
}

function ResourceEnvelope() {
  const s = useSource('/api/intelligence/resource-envelope', 30000);
  const d = s.data;
  const r = d?.lastResources || {};
  const b = d?.budgets || {};
  const lvlColor = { LOW: '#22c55e', MODERATE: '#f59e0b', HIGH: '#f97316', CRITICAL: '#ef4444' }[d?.pressureLevel] || '#888';
  return (
    <div style={box}>
      <div style={title}>Resource envelope (how much capacity is left)</div>
      <SourceState s={s} what="the resource envelope" />
      {d && (
        <>
          <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', marginBottom: 12 }}>
            <StatCard label="Pressure" value={d.lastPressure != null ? `${Math.round(d.lastPressure * 100)}%` : '—'} color={lvlColor} sub={d.pressureLevel || (d.running ? '' : 'sensor not running')} />
            <StatCard label="Fatigue" value={d.fatigueLevel != null ? `${Math.round(d.fatigueLevel * 100)}%` : '—'} color="#a78bfa" sub="sustained pressure (slow average)" />
            <StatCard label="Ollama queue" value={`${r.ollamaRunning ?? 0} / ${r.ollamaQueued ?? 0}`} color="#38bdf8" sub={`running / queued · ${r.ollamaDropped ?? 0} dropped`} />
          </div>
          {r.heapMB != null && <MetricBar label="Heap" value={r.heapMB} max={b.heapMB?.ceiling} unit="MB" />}
          {r.dbSizeMB != null && <MetricBar label="Database file" value={r.dbSizeMB} max={b.dbSizeMB?.ceiling} unit="MB" />}
          {r.concurrentRuns != null && <MetricBar label="Agent runs in flight" value={r.concurrentRuns} max={b.concurrentRuns?.ceiling} unit="" />}
          {r.ollamaLatencyMs != null && <MetricBar label="Ollama answer time" value={r.ollamaLatencyMs} max={b.ollamaLatencyMs?.ceiling} unit=" ms" />}
          {r.busMessagesPerMin != null && <MetricBar label="Bus messages / min" value={r.busMessagesPerMin} max={b.busBacklog?.ceiling} unit="" />}
          <div style={note}>Bars are measured against the envelope's own ceilings. Last reading {ago(d.lastReadAt)}; source GET /api/intelligence/resource-envelope.</div>
        </>
      )}
    </div>
  );
}

function ModelPool() {
  const s = useSource('/api/intelligence/model-pool', 30000);
  const d = s.data;
  return (
    <div style={box}>
      <div style={title}>Model pool (machines that answer model calls)</div>
      <SourceState s={s} what="the model pool" />
      {d && (
        <>
          {(d.hosts || []).map(h => (
            <div key={h.name} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '6px 0', borderBottom: `1px solid ${BORDER}`, fontSize: 12 }}>
              <span style={{ width: 8, height: 8, borderRadius: '50%', background: h.healthy ? '#22c55e' : '#ef4444', flexShrink: 0 }} />
              <div style={{ flex: 1 }}>
                <div style={{ color: '#e0e0e8' }}>{h.name} <span style={{ color: '#666' }}>· {h.address} · {h.defaultModel}</span></div>
                <div style={{ color: '#777' }}>
                  {h.calls ?? 0} calls · {h.failures ?? 0} failed · typical {h.meanSeconds ?? '—'} s · {h.inFlight ?? 0} in flight · last answer {ago(h.lastOkAt)}
                  {!h.healthy && h.why ? ` · ${h.why}` : ''}
                </div>
              </div>
            </div>
          ))}
          <div style={note}>
            {d.calls ?? 0} calls since the server started, {d.fallbacks ?? 0} moved to another machine, {d.noHost ?? 0} with no machine free.
            {d.lastFallback ? ` Last move ${ago(d.lastFallback.at)}: ${d.lastFallback.reason}.` : ''}
          </div>
        </>
      )}
    </div>
  );
}

function SelfAudit() {
  const s = useSource('/api/intelligence/self-audit', 60000);
  const run = s.data?.lastRun;
  const findings = (run?.findings || []).filter(f => f.severity === 'BLOCKING' || f.severity === 'REAL');
  const counts = run?.counts || {};
  return (
    <div style={box}>
      <div style={title}>Self-audit (the system checking itself for recurring defects)</div>
      <SourceState s={s} what="the self-audit" />
      {s.data && !run && <div style={{ fontSize: 12, color: '#888' }}>No audit has run since the server started (first run is about a minute after boot).</div>}
      {run && (
        <>
          <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', marginBottom: 10 }}>
            <StatCard label="Blocking" value={counts.blocking ?? 0} color={counts.blocking ? '#ef4444' : '#22c55e'} />
            <StatCard label="Real" value={counts.real ?? 0} color={counts.real ? '#f59e0b' : '#22c55e'} />
            <StatCard label="Cosmetic" value={counts.cosmetic ?? 0} color="#888" />
          </div>
          {findings.length === 0
            ? <div style={{ fontSize: 12, color: '#22c55e' }}>No blocking or real findings open.</div>
            : findings.map(f => (
              <div key={`${f.check}:${f.subject}`} style={{ fontSize: 12, padding: '6px 0', borderBottom: `1px solid ${BORDER}` }}>
                <span style={{ color: f.severity === 'BLOCKING' ? '#ef4444' : '#f59e0b', fontWeight: 600 }}>{f.severity}</span>
                <span style={{ color: '#666' }}> · {f.check} · {f.subject}</span>
                <div style={{ color: '#ccc', marginTop: 2 }}>{f.summary}</div>
              </div>
            ))}
          <div style={note}>Last audit {ago(run.at)} ({run.trigger}). Cosmetic findings are not listed here. Source GET /api/intelligence/self-audit.</div>
        </>
      )}
    </div>
  );
}

export default function HealthPanel({ wsEvent }) {
  const [metrics, setMetrics] = useState(null);
  const [alerts, setAlerts] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const [ask, setAsk] = useState(null);      // rule waiting for an in-panel "yes, resolve all"
  const [notice, setNotice] = useState(null);

  const load = useCallback(() => {
    Promise.all([
      getJson('/api/health/stats'),
      getJson('/api/health/alerts?limit=200'),
    ]).then(([m, a]) => {
      setMetrics(m);
      setAlerts(a.alerts || []);
      setError(null);
      setLoading(false);
    }).catch(e => { setError(e.message); setLoading(false); });
  }, []);

  useEffect(() => { load(); const t = setInterval(load, 30000); return () => clearInterval(t); }, [load]);

  useEffect(() => {
    if (wsEvent?.type === 'health') load();
  }, [wsEvent, load]);

  const resolve = (id) => {
    fetch(`/api/health/alerts/${id}/resolve`, { method: 'POST' })
      .then(r => { if (!r.ok) throw new Error(`HTTP ${r.status}`); })
      .catch(e => setNotice(`Could not resolve alert ${id}: ${e.message}`))
      .finally(load);
  };

  // There is no bulk route: resolve each open alert of this rule, re-reading until none are left.
  const resolveRule = async (rule) => {
    setAsk(null); setBusy(true); setNotice(null);
    let done = 0;
    try {
      for (let pass = 0; pass < 10; pass++) {
        const { alerts: open = [] } = await getJson('/api/health/alerts?limit=200');
        const mine = open.filter(a => a.rule === rule);
        if (!mine.length) break;
        for (const a of mine) {
          const r = await fetch(`/api/health/alerts/${a.id}/resolve`, { method: 'POST' });
          if (!r.ok) throw new Error(`alert ${a.id}: HTTP ${r.status}`);
          done++;
        }
      }
      setNotice(`Resolved ${done} "${rule}" alert(s).`);
    } catch (e) {
      setNotice(`Stopped after ${done}: ${e.message}`);
    }
    setBusy(false);
    load();
  };

  const collectNow = () => {
    fetch('/api/health/collect', { method: 'POST' })
      .then(r => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json(); })
      .then(() => load())
      .catch(e => setNotice(`Collect failed: ${e.message}`));
  };

  if (loading) return <div style={{ padding: 20, color: '#888' }}>Loading health data...</div>;

  const m = metrics || {};
  const total = m.activeAlerts ?? alerts.length;
  const byRule = {};
  for (const a of alerts) (byRule[a.rule] ||= { rule: a.rule, count: 0, severity: a.severity, newest: a.created_at }).count++;
  const groups = Object.values(byRule).sort((a, b) => b.count - a.count);
  const shown = alerts.slice(0, SHOWN);

  return (
    <div style={{ padding: 20 }}>
      {/* Header */}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
        <h3 style={{ fontSize: 16, color: '#e0e0e8', margin: 0 }}>System Health Monitor</h3>
        <button onClick={collectNow} style={{
          background: C + '22', border: `1px solid ${C}44`, borderRadius: 8, padding: '5px 14px', color: C, cursor: 'pointer', fontSize: 12,
        }}>Collect Now</button>
      </div>
      <div style={{ ...note, marginTop: 0, marginBottom: 14 }}>
        The monitor checks Ollama, the database, the bus, the Needle queue and memory every minute. Below it: the resource envelope,
        the model pool and the self-audit, read from their own endpoints.
      </div>
      {error && <div style={{ fontSize: 12, color: '#ef4444', marginBottom: 12 }}>Could not read health data: {error}</div>}
      {notice && <div style={{ fontSize: 12, color: '#f59e0b', marginBottom: 12 }}>{notice}</div>}

      {/* Stats Row */}
      <div style={{ display: 'flex', gap: 10, marginBottom: 18, flexWrap: 'wrap' }}>
        <StatCard label="Ollama (this PC)" value={m.ollama_up ? 'UP' : 'DOWN'} color={m.ollama_up ? '#22c55e' : '#ef4444'} sub={`${m.ollama_models || 0} models`} />
        <StatCard label="Heap" value={`${m.heap_mb || 0}MB`} sub={`RSS: ${m.rss_mb || 0}MB`} />
        <StatCard label="Open alerts" value={total} color={total > 0 ? '#ef4444' : '#22c55e'} />
        <StatCard label="Bus (24h)" value={m.db_bus_today || 0} sub={`${m.db_bus_messages || 0} total`} />
      </div>

      {/* Resource Bars */}
      <div style={box}>
        <div style={{ ...title, marginBottom: 12 }}>Monitor readings</div>
        <MetricBar label="Heap Memory" value={m.heap_mb || 0} max={512} unit="MB" />
        <MetricBar label="Agent Runs (1h)" value={m.agent_runs_1h || 0} max={50} unit="" />
        <MetricBar label="Agent Errors (1h)" value={m.agent_errors_1h || 0} max={10} unit="" />
        <MetricBar label="Needle Pending" value={m.needle_pending || 0} max={20} unit=" jobs" />
        <MetricBar label="Bus Subscriptions" value={m.bus_subscriptions || 0} max={50} unit="" />
        <MetricBar label="Bus Triggers" value={m.bus_triggers || 0} max={20} unit="" />
        <div style={note}>Agent errors above 10 in an hour raise an "error_spike" alert; it resolves itself once the hour's errors are back at 10 or fewer.</div>
      </div>

      {/* Infrastructure */}
      <div style={box}>
        <div style={title}>Counts</div>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
          {[
            ['Workflows', m.db_workflows],
            ['Conversation threads', m.db_agents],
            ['Commerce Runs (24h)', m.commerce_runs_24h],
            ['Needle Running', m.needle_running],
          ].map(([label, val]) => (
            <div key={label} style={{ fontSize: 12, color: '#aaa' }}>
              <span style={{ color: '#666' }}>{label}:</span> <span style={{ color: '#e0e0e8' }}>{val || 0}</span>
            </div>
          ))}
        </div>
      </div>

      {/* Alerts */}
      <div style={{ background: BG, border: `1px solid ${BORDER}`, borderRadius: 10, overflow: 'hidden', marginBottom: 18 }}>
        <div style={{ fontSize: 13, color: '#aaa', padding: '12px 16px', fontWeight: 600, borderBottom: `1px solid ${BORDER}` }}>
          Open alerts ({total}){total > shown.length ? ` — showing ${shown.length} of ${total}` : ''}
        </div>
        {groups.length > 0 && (
          <div style={{ padding: '10px 16px', borderBottom: `1px solid ${BORDER}` }}>
            {groups.map(g => (
              <div key={g.rule} style={{ display: 'flex', alignItems: 'center', gap: 10, fontSize: 12, padding: '3px 0' }}>
                <span style={{ color: g.severity === 'critical' ? '#ef4444' : '#f59e0b', fontWeight: 600 }}>{g.rule}</span>
                <span style={{ color: '#888' }}>×{g.count}{g.count >= 200 ? '+' : ''} · newest {ago(g.newest)}</span>
                <span style={{ flex: 1 }} />
                {ask === g.rule ? (
                  <>
                    <span style={{ color: '#f59e0b' }}>Resolve all {g.rule} alerts?</span>
                    <button disabled={busy} onClick={() => resolveRule(g.rule)} style={{ background: '#7f1d1d', border: 'none', borderRadius: 6, padding: '3px 10px', color: '#fff', cursor: 'pointer', fontSize: 11 }}>Yes</button>
                    <button onClick={() => setAsk(null)} style={{ background: '#222', border: '1px solid #333', borderRadius: 6, padding: '3px 10px', color: '#888', cursor: 'pointer', fontSize: 11 }}>No</button>
                  </>
                ) : (
                  <button disabled={busy} onClick={() => setAsk(g.rule)} style={{ background: '#222', border: '1px solid #333', borderRadius: 6, padding: '3px 10px', color: '#ccc', cursor: 'pointer', fontSize: 11 }}>
                    {busy ? 'Working…' : 'Resolve all of this kind'}
                  </button>
                )}
              </div>
            ))}
          </div>
        )}
        {shown.length === 0 ? (
          <div style={{ padding: 16, color: '#555', fontSize: 12, textAlign: 'center' }}>No open alerts</div>
        ) : (
          shown.map(a => <AlertRow key={a.id} alert={a} onResolve={resolve} busy={busy} />)
        )}
      </div>

      <ResourceEnvelope />
      <ModelPool />
      <SelfAudit />

      {m._collectedAt > 0 && (
        <div style={{ fontSize: 11, color: '#444', marginTop: 12, textAlign: 'right' }}>
          Last collected: {new Date(m._collectedAt).toLocaleTimeString()}
        </div>
      )}
    </div>
  );
}
