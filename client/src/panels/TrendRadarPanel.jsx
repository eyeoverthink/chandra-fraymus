import { useState, useEffect, useCallback, useRef } from 'react';

// Trend Radar: topics a local model names when it reads recent signals (dream notes, content topics, earlier trends).
// Relevance and velocity are the model's own estimates, not measured popularity.

const PAGE = 25;
const readJson = async (res) => { const d = await res.json().catch(() => ({})); if (!res.ok) throw new Error(d.error || res.statusText); return d; };
const keywordsOf = (v) => {
  if (Array.isArray(v)) return v;
  try { const x = JSON.parse(v || '[]'); return Array.isArray(x) ? x : []; } catch (e) { console.warn('[trend-radar] unreadable keywords:', e.message); return []; }
};
const ago = (ms) => {
  if (!ms) return '—';
  const d = Math.floor((Date.now() - ms) / 86400000);
  return d <= 0 ? 'today' : d === 1 ? '1 day ago' : `${d} days ago`;
};

export default function TrendRadarPanel({ wsEvent }) {
  const [trends, setTrends] = useState([]);
  const [total, setTotal] = useState(0);
  const [offset, setOffset] = useState(0);
  const [stats, setStats] = useState(null);
  const [scan, setScan] = useState(null);
  const [tab, setTab] = useState('active');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [note, setNote] = useState('');
  const [assessment, setAssessment] = useState(null);
  const [filter, setFilter] = useState({ status: '', category: '', stale: 'hide' });
  const pollRef = useRef(null);

  const load = useCallback(async () => {
    try {
      setError('');
      const params = new URLSearchParams({ limit: String(PAGE), offset: String(offset) });
      if (filter.status) params.set('status', filter.status);
      if (filter.category) params.set('category', filter.category);
      if (filter.stale) params.set('stale', filter.stale);
      const [tRes, sRes] = await Promise.all([fetch(`/api/trends?${params}`), fetch('/api/trends/stats')]);
      const tData = await readJson(tRes);
      setTrends(tData.trends || []);
      setTotal(tData.total ?? (tData.trends || []).length);
      const sData = await readJson(sRes);
      setStats(sData);
      setScan(sData.scan || null);
    } catch (e) { setError(e.message); }
  }, [filter, offset]);

  useEffect(() => { load(); }, [load]);
  useEffect(() => { setOffset(0); }, [filter]);
  useEffect(() => {
    if (wsEvent?.type === 'scan_complete' || wsEvent?.type === 'trend_dismissed') load();
  }, [wsEvent, load]);

  // While a scan runs, check on it every 5 s; reload the list when it ends.
  useEffect(() => {
    if (!scan?.running) return undefined;
    pollRef.current = setTimeout(async () => {
      try {
        const s = await readJson(await fetch('/api/trends/scan'));
        setScan(s);
        if (!s.running) {
          setNote(s.error ? '' : `Scan finished: ${s.result?.found ?? 0} topics named, ${s.result?.newTrends ?? 0} new.`);
          if (s.error) setError(`Scan failed: ${s.error}`);
          await load();
        }
      } catch (e) { setError(e.message); }
    }, 5000);
    return () => clearTimeout(pollRef.current);
  }, [scan, load]);

  const startScan = async () => {
    try {
      setError(''); setNote('');
      const res = await fetch('/api/trends/scan', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({}) });
      const d = await readJson(res);
      setScan(d);
      setNote(d.started ? 'Scan started in the background. It is one local-model call and can take several minutes.' : 'A scan is already running.');
    } catch (e) { setError(e.message); }
  };

  const assessTrend = async (id) => {
    try {
      setBusy(true); setError('');
      const data = await readJson(await fetch(`/api/trends/${encodeURIComponent(id)}/assess`, { method: 'POST' }));
      setAssessment(data);
      setTab('assessment');
    } catch (e) { setError(e.message); } finally { setBusy(false); }
  };

  const dismissTrend = async (id) => {
    try {
      await readJson(await fetch(`/api/trends/${encodeURIComponent(id)}/dismiss`, { method: 'POST' }));
      await load();
    } catch (e) { setError(e.message); }
  };

  const toCalendar = async (t) => {
    try {
      await readJson(await fetch('/api/calendar/schedule', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ topic: t.topic, format: 'short_video', source: 'trend_radar', sourceId: t.id, reasoning: 'added from Trend Radar' }) }));
      setNote(`"${t.topic}" added to the Content Calendar as a reminder for tomorrow.`);
    } catch (e) { setError(e.message); }
  };

  const statuses = ['emerging', 'trending', 'peaked', 'faded', 'dismissed'];
  const categories = ['tech', 'culture', 'platform', 'format', 'audience', 'commerce'];
  const s = { panel: { padding: '1rem', fontFamily: 'system-ui, sans-serif', color: '#e0e0e0' },
    tabs: { display: 'flex', gap: '0.5rem', marginBottom: '1rem', alignItems: 'center', flexWrap: 'wrap' },
    tab: (a) => ({ padding: '0.4rem 0.8rem', borderRadius: '6px', border: 'none', cursor: 'pointer',
      background: a ? '#f59e0b' : '#1e1e2e', color: a ? '#000' : '#aaa', fontSize: '0.85rem' }),
    card: { background: '#1a1a2e', borderRadius: '8px', padding: '0.8rem', marginBottom: '0.6rem', border: '1px solid #333' },
    btn: { padding: '0.5rem 1rem', borderRadius: '6px', border: 'none', cursor: 'pointer', background: '#f59e0b', color: '#000', fontSize: '0.85rem', fontWeight: 600 },
    btnSmall: { padding: '0.3rem 0.6rem', borderRadius: '4px', border: 'none', cursor: 'pointer', fontSize: '0.75rem' },
    stat: (c) => ({ display: 'inline-block', padding: '0.2rem 0.5rem', borderRadius: '4px', background: c || '#333', fontSize: '0.75rem', marginRight: '0.4rem' }),
    label: { fontSize: '0.75rem', color: '#888', marginBottom: '0.25rem', display: 'block' },
    sub: { fontSize: '0.75rem', color: '#888' },
    select: { padding: '0.35rem', borderRadius: '4px', border: '1px solid #444', background: '#0d0d1a', color: '#e0e0e0', fontSize: '0.8rem' },
    meter: { height: '6px', borderRadius: '3px', background: '#1e1e2e', overflow: 'hidden', flex: 1 },
    meterFill: (pct, c) => ({ height: '100%', width: `${Math.min(100, pct)}%`, background: c, borderRadius: '3px', transition: 'width 0.3s' }),
  };

  const statusColor = (st) => ({ emerging: '#22c55e', trending: '#f59e0b', peaked: '#ef4444', faded: '#666', dismissed: '#444' })[st] || '#888';
  const catColor = (c) => ({ tech: '#3b82f6', culture: '#ec4899', platform: '#8b5cf6', format: '#06b6d4', audience: '#22c55e', commerce: '#f59e0b' })[c] || '#888';
  const verdictColor = (v) => ({ create: '#22c55e', monitor: '#f59e0b', skip: '#ef4444' })[v] || '#888';
  const scanning = !!scan?.running;

  return (
    <div style={s.panel}>
      <h3 style={{ margin: '0 0 0.3rem' }}>Trend Radar</h3>
      <p style={{ ...s.sub, margin: '0 0 0.6rem' }}>
        Topics a local model names when it reads recent signals (dream notes, content topics, earlier trends). Relevance and velocity are the model's
        own estimates, not measured popularity; no outside trend feed is read. A scan also runs by itself every 6 hours.
        Topics no scan has named for {stats?.staleDays ?? 14} days are marked stale (nothing is deleted).
      </p>
      {error && <div style={{ color: '#ef4444', marginBottom: '0.5rem', fontSize: '0.85rem' }}>{error}</div>}
      {note && <div style={{ color: '#fcd34d', marginBottom: '0.5rem', fontSize: '0.8rem' }}>{note}</div>}

      <div style={s.tabs}>
        {['active', 'stats', 'assessment'].map(t => (
          <button key={t} style={s.tab(tab === t)} onClick={() => setTab(t)}>
            {t === 'active' ? 'Signals' : t === 'stats' ? 'Stats' : 'Assessment'}
          </button>
        ))}
        <span style={{ marginLeft: 'auto', ...s.sub }}>{scanning ? `Scanning… ${Math.round((scan.elapsedMs || 0) / 1000)} s` : ''}</span>
        <button style={s.btn} onClick={startScan} disabled={scanning}>{scanning ? 'Scan running' : 'Scan now'}</button>
      </div>

      {tab === 'active' && (
        <div>
          <div style={{ display: 'flex', gap: '0.5rem', marginBottom: '0.8rem', flexWrap: 'wrap', alignItems: 'center' }}>
            <select style={s.select} value={filter.status} onChange={e => setFilter(f => ({ ...f, status: e.target.value }))}>
              <option value="">All statuses</option>
              {statuses.map(st => <option key={st} value={st}>{st}</option>)}
            </select>
            <select style={s.select} value={filter.category} onChange={e => setFilter(f => ({ ...f, category: e.target.value }))}>
              <option value="">All categories</option>
              {categories.map(c => <option key={c} value={c}>{c}</option>)}
            </select>
            <select style={s.select} value={filter.stale} onChange={e => setFilter(f => ({ ...f, stale: e.target.value }))}>
              <option value="hide">Hide stale</option>
              <option value="">Include stale</option>
              <option value="only">Only stale</option>
            </select>
            <span style={s.sub}>{total.toLocaleString()} match{total === 1 ? '' : 'es'}</span>
          </div>

          {trends.length === 0 && <div style={{ color: '#888', padding: '2rem', textAlign: 'center' }}>No trends match. {total === 0 && !filter.status && !filter.category ? 'Press "Scan now" to have the model name some.' : 'Try another filter.'}</div>}
          {trends.map(t => {
            const keywords = keywordsOf(t.keywords);
            return (
              <div key={t.id} style={{ ...s.card, opacity: t.stale ? 0.7 : 1 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: '0.3rem', gap: '0.4rem' }}>
                  <strong style={{ fontSize: '0.95rem' }}>{t.topic}</strong>
                  <span>
                    {t.stale && <span style={s.stat('#475569')}>stale · {t.ageDays} d</span>}
                    <span style={s.stat(statusColor(t.status))}>{t.status}</span>
                  </span>
                </div>
                <div style={{ display: 'flex', gap: '0.4rem', flexWrap: 'wrap', marginBottom: '0.4rem', alignItems: 'center' }}>
                  <span style={s.stat(catColor(t.category))} title={t.rawCategory !== t.category ? `stored as "${t.rawCategory}"` : undefined}>{t.category}</span>
                  {keywords.slice(0, 4).map((kw, i) => <span key={i} style={{ fontSize: '0.7rem', color: '#888' }}>#{kw}</span>)}
                </div>
                <div style={{ ...s.sub, marginBottom: '0.4rem' }}>
                  from: {t.source === 'llm' ? 'a local model' : t.source} · first named {ago(t.first_seen_at)} · last named {ago(t.last_seen_at)} · named in {t.volume || 1} scan{(t.volume || 1) === 1 ? '' : 's'}
                </div>
                <div style={{ display: 'flex', gap: '1rem', alignItems: 'center', fontSize: '0.8rem', marginBottom: '0.4rem' }}>
                  <div style={{ flex: 1 }}>
                    <span style={s.label}>Relevance (model's estimate)</span>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem' }}>
                      <div style={s.meter}><div style={s.meterFill((t.relevance_score || 0) * 100, '#3b82f6')} /></div>
                      <span>{((t.relevance_score || 0) * 100).toFixed(0)}%</span>
                    </div>
                  </div>
                  <div style={{ flex: 1 }}>
                    <span style={s.label}>Velocity (model's estimate)</span>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem' }}>
                      <div style={s.meter}><div style={s.meterFill((t.velocity || 0) * 100, '#f59e0b')} /></div>
                      <span>{((t.velocity || 0) * 100).toFixed(0)}%</span>
                    </div>
                  </div>
                </div>
                <div style={{ display: 'flex', gap: '0.5rem' }}>
                  <button style={{ ...s.btnSmall, background: '#3b82f6', color: '#fff' }} disabled={busy} onClick={() => assessTrend(t.id)}>{busy ? '…' : 'Assess'}</button>
                  <button style={{ ...s.btnSmall, background: '#a16207', color: '#fff' }} onClick={() => toCalendar(t)}>Add to calendar</button>
                  {t.status !== 'dismissed' && <button style={{ ...s.btnSmall, background: '#333', color: '#aaa' }} onClick={() => dismissTrend(t.id)}>Dismiss</button>}
                </div>
              </div>
            );
          })}

          {total > PAGE && (
            <div style={{ display: 'flex', gap: '0.5rem', alignItems: 'center', justifyContent: 'center', marginTop: '0.5rem' }}>
              <button style={{ ...s.btnSmall, background: '#333', color: '#ddd' }} disabled={offset === 0} onClick={() => setOffset(o => Math.max(0, o - PAGE))}>Previous</button>
              <span style={s.sub}>{offset + 1}–{Math.min(total, offset + PAGE)} of {total.toLocaleString()}</span>
              <button style={{ ...s.btnSmall, background: '#333', color: '#ddd' }} disabled={offset + PAGE >= total} onClick={() => setOffset(o => o + PAGE)}>Next</button>
            </div>
          )}
        </div>
      )}

      {tab === 'stats' && stats && (
        <div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(100px, 1fr))', gap: '0.5rem', marginBottom: '1rem' }}>
            {[
              { label: 'Total', val: stats.total, c: '#6366f1' },
              { label: 'Emerging', val: stats.emerging, c: '#22c55e' },
              { label: 'Trending', val: stats.trending, c: '#f59e0b' },
              { label: 'Peaked', val: stats.peaked, c: '#ef4444' },
              { label: `Stale (${stats.staleDays} d+)`, val: stats.stale, c: '#64748b' },
            ].map(({ label, val, c }) => (
              <div key={label} style={{ ...s.card, textAlign: 'center', borderTop: `3px solid ${c}` }}>
                <div style={{ fontSize: '1.4rem', fontWeight: 700, color: c }}>{val ?? 0}</div>
                <div style={{ fontSize: '0.75rem', color: '#888' }}>{label}</div>
              </div>
            ))}
          </div>

          {stats.bySource?.length > 0 && (
            <div style={s.card}>
              <strong>Where they come from</strong>
              {stats.bySource.map(b => (
                <div key={b.source} style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.85rem', padding: '0.2rem 0' }}>
                  <span>{b.source === 'llm' ? 'a local model (no outside feed)' : b.source}</span><span>{b.c}</span>
                </div>
              ))}
            </div>
          )}

          {stats.byCategory?.length > 0 && (
            <div style={s.card}>
              <strong>By category</strong>
              {stats.byCategory.map(bc => (
                <div key={bc.category} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '0.3rem 0', fontSize: '0.85rem' }}>
                  <span style={s.stat(catColor(bc.category))}>{bc.category}</span>
                  <span>{bc.c} topics, model relevance avg {((bc.avg_rel || 0) * 100).toFixed(0)}%</span>
                </div>
              ))}
            </div>
          )}

          {stats.recentScans?.length > 0 && (
            <div style={s.card}>
              <strong>Recent scans</strong>
              {stats.recentScans.map(sc => (
                <div key={sc.id} style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.8rem', padding: '0.2rem 0', color: '#aaa' }}>
                  <span>{new Date(sc.created_at).toLocaleString()}</span>
                  <span>{sc.trends_found} named, {sc.new_trends} new ({(sc.duration_ms / 1000).toFixed(0)} s)</span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {tab === 'assessment' && assessment && (
        <div>
          <div style={s.card}>
            <h4 style={{ margin: '0 0 0.3rem' }}>{assessment.trend?.topic}</h4>
            <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap', marginBottom: '0.3rem' }}>
              <span style={s.stat(catColor(assessment.trend?.category))}>{assessment.trend?.category}</span>
              <span style={s.stat(statusColor(assessment.trend?.status))}>{assessment.trend?.status}</span>
            </div>
            <div style={s.sub}>This assessment is another model's opinion, not a measurement.</div>
          </div>

          {!assessment.assessment && <div style={{ ...s.card, color: '#fca5a5', fontSize: '0.85rem' }}>The model did not return a readable assessment.</div>}
          {assessment.assessment && (
            <div style={s.card}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.5rem' }}>
                <strong>Content assessment</strong>
                <span style={{ ...s.stat(verdictColor(assessment.assessment.verdict)), fontSize: '0.85rem', fontWeight: 700 }}>
                  {String(assessment.assessment.verdict || '').toUpperCase()}
                </span>
              </div>
              {assessment.assessment.timing && <div style={{ fontSize: '0.85rem', marginBottom: '0.3rem' }}>Timing: <strong>{assessment.assessment.timing}</strong></div>}
              {assessment.assessment.suggestedAngle && <div style={{ fontSize: '0.85rem', marginBottom: '0.3rem' }}>Angle: <em>{assessment.assessment.suggestedAngle}</em></div>}
              {Array.isArray(assessment.assessment.suggestedFormats) && assessment.assessment.suggestedFormats.length > 0 && (
                <div style={{ display: 'flex', gap: '0.3rem', flexWrap: 'wrap', marginBottom: '0.3rem' }}>
                  {assessment.assessment.suggestedFormats.map((f, i) => <span key={i} style={s.stat('#1e3a5f')}>{f}</span>)}
                </div>
              )}
              {assessment.assessment.reasoning && <div style={{ fontSize: '0.8rem', color: '#aaa', marginTop: '0.3rem' }}>{assessment.assessment.reasoning}</div>}
            </div>
          )}
        </div>
      )}
      {tab === 'assessment' && !assessment && <div style={{ color: '#888', padding: '2rem', textAlign: 'center' }}>Press "Assess" on a trend to ask the model whether it is worth making something about.</div>}
    </div>
  );
}
