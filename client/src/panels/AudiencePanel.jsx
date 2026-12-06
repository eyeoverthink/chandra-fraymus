import { useState, useEffect, useCallback } from 'react';

// Audience Intelligence. Honest about what it knows: measured signals (none are recorded yet), the real sources this
// machine already reads (watched YouTube channels, posts Chandra published), and segments a model drafted as guesses.

const readJson = async (res) => { const d = await res.json().catch(() => ({})); if (!res.ok) throw new Error(d.error || res.statusText); return d; };
const listOf = (v) => {
  if (Array.isArray(v)) return v;
  try { const x = JSON.parse(v || '[]'); return Array.isArray(x) ? x : []; } catch (e) { console.warn('[audience] unreadable list:', e.message); return []; }
};
const fmtNum = (n) => (n == null ? '—' : Number(n).toLocaleString());
const when = (ms) => (ms ? new Date(ms).toLocaleString() : '—');
const ORIGIN = { 'llm-discovery': 'model-drafted guess', manual: 'added by hand' };

export default function AudiencePanel({ wsEvent }) {
  const [segments, setSegments] = useState([]);
  const [stats, setStats] = useState(null);
  const [sources, setSources] = useState(null);
  const [tab, setTab] = useState('sources');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [note, setNote] = useState('');
  const [selected, setSelected] = useState(null);
  const [persona, setPersona] = useState(null);
  const [prediction, setPrediction] = useState(null);
  const [predictTopic, setPredictTopic] = useState('');
  const [askForce, setAskForce] = useState(false);

  const load = useCallback(async () => {
    try {
      setError('');
      const [segRes, statRes, srcRes] = await Promise.all([
        fetch('/api/audience/segments'), fetch('/api/audience/stats'), fetch('/api/audience/sources'),
      ]);
      setSegments((await readJson(segRes)).segments || []);
      setStats(await readJson(statRes));
      setSources(await readJson(srcRes));
    } catch (e) { setError(e.message); }
  }, []);

  useEffect(() => { load(); }, [load]);
  useEffect(() => {
    if (wsEvent?.type === 'segment_created' || wsEvent?.type === 'segments_discovered' || wsEvent?.type === 'persona_generated') load();
  }, [wsEvent, load]);

  const discover = async (force = false) => {
    try {
      setLoading(true); setError(''); setNote(''); setAskForce(false);
      const d = await readJson(await fetch('/api/audience/discover', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ force }) }));
      if (d.refused === 'no_data') { setNote(d.message); setAskForce(true); return; }
      setNote(`The model drafted ${d.segments?.length || 0} new segment${d.segments?.length === 1 ? '' : 's'}. They are guesses until signals exist.`);
      await load();
    } catch (e) { setError(e.message); } finally { setLoading(false); }
  };

  const loadDetail = async (id) => {
    try {
      setSelected(await readJson(await fetch(`/api/audience/segments/${encodeURIComponent(id)}`)));
      setPersona(null); setPrediction(null);
    } catch (e) { setError(e.message); }
  };

  const generatePersona = async (id) => {
    try {
      setLoading(true); setError('');
      setPersona(await readJson(await fetch(`/api/audience/segments/${encodeURIComponent(id)}/persona`, { method: 'POST' })));
    } catch (e) { setError(e.message); } finally { setLoading(false); }
  };

  const predict = async (id) => {
    if (!predictTopic.trim()) return;
    try {
      setLoading(true); setError('');
      const d = await readJson(await fetch(`/api/audience/segments/${encodeURIComponent(id)}/predict`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ contentTopic: predictTopic }),
      }));
      setPrediction(d.prediction || null);
      if (!d.prediction) setError('The model did not return a readable prediction.');
    } catch (e) { setError(e.message); } finally { setLoading(false); }
  };

  const st = { panel: { color: '#e2e8f0', fontFamily: 'system-ui, sans-serif', padding: '1rem', height: '100%', overflowY: 'auto', background: '#0a0a1a' },
    tabs: { display: 'flex', gap: '0.5rem', marginBottom: '1rem', flexWrap: 'wrap' },
    tab: (a) => ({ padding: '0.4rem 0.9rem', borderRadius: '6px', border: 'none', cursor: 'pointer', fontSize: '0.85rem', fontWeight: 600, background: a ? '#7c3aed' : '#1e1e3a', color: a ? '#fff' : '#a0a0c0' }),
    card: { background: '#12122a', borderRadius: '8px', padding: '0.8rem', marginBottom: '0.6rem', border: '1px solid #2a2a4a' },
    banner: { background: '#1e1b2e', borderRadius: '8px', padding: '0.7rem 0.8rem', marginBottom: '0.8rem', border: '1px solid #4c1d95', fontSize: '0.8rem', color: '#ddd6fe', lineHeight: 1.45 },
    stat: { background: '#12122a', borderRadius: '8px', padding: '0.6rem 0.8rem', flex: 1, textAlign: 'center', border: '1px solid #2a2a4a' },
    statNum: { fontSize: '1.4rem', fontWeight: 700, color: '#a78bfa' },
    statLabel: { fontSize: '0.7rem', color: '#888', textTransform: 'uppercase' },
    btn: (c = '#7c3aed') => ({ padding: '0.4rem 0.9rem', borderRadius: '6px', border: 'none', cursor: 'pointer', fontSize: '0.8rem', fontWeight: 600, background: c, color: '#fff' }),
    badge: (c) => ({ display: 'inline-block', padding: '0.15rem 0.5rem', borderRadius: '4px', fontSize: '0.7rem', fontWeight: 600, background: c + '22', color: c }),
    input: { padding: '0.4rem 0.6rem', borderRadius: '6px', border: '1px solid #2a2a4a', background: '#1e1e3a', color: '#e2e8f0', fontSize: '0.85rem', flex: 1 },
    h3: { margin: '0 0 0.3rem', fontSize: '1rem', fontWeight: 700 },
    sub: { color: '#888', fontSize: '0.75rem' },
    row: { display: 'flex', justifyContent: 'space-between', gap: '0.5rem', padding: '0.3rem 0', borderBottom: '1px solid #1e1e3a', fontSize: '0.8rem' },
    error: { color: '#f87171', fontSize: '0.8rem', marginBottom: '0.5rem' },
    back: { background: 'none', border: 'none', color: '#a78bfa', cursor: 'pointer', fontSize: '0.85rem', marginBottom: '0.5rem', padding: 0 },
  };

  const ev = sources?.evidence || { signals: stats?.signals || 0, revenueRows: 0 };
  const measured = (ev.signals || 0) > 0;

  if (selected) {
    const seg = selected.segment;
    const formats = listOf(seg.preferred_formats), platforms = listOf(seg.preferred_platforms);
    const guessed = seg.source === 'llm-discovery';
    return (
      <div style={st.panel}>
        <button style={st.back} onClick={() => setSelected(null)}>← Back</button>
        {error && <p style={st.error}>{error}</p>}
        <div style={st.card}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.4rem' }}>
            <h3 style={st.h3}>{seg.name}</h3>
            <span style={st.badge(guessed ? '#f59e0b' : '#22c55e')}>{ORIGIN[seg.source] || seg.source}</span>
          </div>
          <p style={{ ...st.sub, margin: '0.3rem 0' }}>{seg.description}</p>
          {guessed && <p style={{ ...st.sub, color: '#fcd34d' }}>A model wrote this segment from trend titles. Its preferences are not measured.</p>}
          <div style={{ display: 'flex', gap: '1rem', marginTop: '0.5rem', flexWrap: 'wrap', fontSize: '0.8rem' }}>
            <div><span style={st.sub}>Signals recorded: </span><strong>{selected.signals?.length || 0}</strong></div>
            {measured && <div><span style={st.sub}>Measured engagement: </span><strong>{((seg.engagement_avg || 0) * 100).toFixed(1)}%</strong></div>}
          </div>
          {formats.length > 0 && <div style={{ marginTop: '0.4rem' }}><span style={st.sub}>{guessed ? 'Guessed formats: ' : 'Formats: '}</span>{formats.map(f => <span key={f} style={{ ...st.badge('#6366f1'), marginRight: '0.3rem' }}>{f}</span>)}</div>}
          {platforms.length > 0 && <div style={{ marginTop: '0.3rem' }}><span style={st.sub}>{guessed ? 'Guessed platforms: ' : 'Platforms: '}</span>{platforms.map(p => <span key={p} style={{ ...st.badge('#f59e0b'), marginRight: '0.3rem' }}>{p}</span>)}</div>}
        </div>

        <div style={{ display: 'flex', gap: '0.5rem', marginBottom: '0.8rem' }}>
          <button style={st.btn('#7c3aed')} onClick={() => generatePersona(seg.id)} disabled={loading}>{loading ? 'Working…' : 'Write a persona (model)'}</button>
        </div>

        {persona && (
          <div style={{ ...st.card, borderColor: '#7c3aed44' }}>
            <h3 style={{ ...st.h3, color: '#a78bfa' }}>Persona (written by a model)</h3>
            <pre style={{ whiteSpace: 'pre-wrap', fontSize: '0.8rem', color: '#c4b5fd', margin: 0, lineHeight: 1.5 }}>
              {typeof persona.persona === 'string' ? persona.persona : JSON.stringify(persona.persona, null, 2)}
            </pre>
          </div>
        )}

        <div style={{ ...st.card, borderColor: '#6366f144' }}>
          <h3 style={{ ...st.h3, color: '#818cf8' }}>Ask the model for an engagement guess</h3>
          <p style={st.sub}>{measured ? 'The model sees the signals recorded for this segment.' : 'No signals are recorded, so this is a guess that can never be checked against a result.'}</p>
          <div style={{ display: 'flex', gap: '0.5rem', marginTop: '0.4rem' }}>
            <input style={st.input} value={predictTopic} onChange={e => setPredictTopic(e.target.value)} placeholder="Content topic…" />
            <button style={st.btn('#6366f1')} onClick={() => predict(seg.id)} disabled={loading || !predictTopic.trim()}>Ask</button>
          </div>
          {prediction && (
            <div style={{ marginTop: '0.6rem', fontSize: '0.8rem' }}>
              <div style={{ display: 'flex', gap: '1rem', flexWrap: 'wrap' }}>
                <div><span style={st.sub}>Guessed engagement: </span><strong>{((prediction.predicted_engagement || 0) * 100).toFixed(1)}%</strong></div>
                <div><span style={st.sub}>Guessed conversion: </span><strong>{((prediction.predicted_conversion || 0) * 100).toFixed(1)}%</strong></div>
              </div>
              {prediction.reasoning && <p style={{ ...st.sub, marginTop: '0.4rem' }}>{prediction.reasoning}</p>}
              {prediction.optimization_tips && (
                <p style={{ ...st.sub, marginTop: '0.2rem' }}>Tips: {Array.isArray(prediction.optimization_tips) ? prediction.optimization_tips.join(' · ') : String(prediction.optimization_tips)}</p>
              )}
            </div>
          )}
        </div>

        {selected.signals?.length > 0 && (
          <div style={st.card}>
            <h3 style={st.h3}>Recorded signals ({selected.signals.length})</h3>
            {selected.signals.slice(0, 10).map((s, i) => (
              <div key={i} style={st.row}>
                <span>{s.signal_type} — {s.platform || 'any'}</span>
                <span style={{ color: '#22c55e' }}>{((s.engagement_rate || 0) * 100).toFixed(1)}% eng</span>
              </div>
            ))}
          </div>
        )}
      </div>
    );
  }

  const yt = sources?.youtube?.channels || [];
  const dist = sources?.distribution || { publishedCount: 0, published: [] };

  return (
    <div style={st.panel}>
      <div style={st.banner}>
        <strong>What this panel knows.</strong> Measured audience signals recorded: <strong>{fmtNum(ev.signals)}</strong>; attributed revenue rows: <strong>{fmtNum(ev.revenueRows)}</strong>.
        {!measured && <> Nothing records signals yet, so there are no audience measurements of your own. What would feed it: engagement read back from posts Chandra publishes (Distribution), stream events (donations, emotes), store orders, and your own ratings. Until then, segments below are model-drafted guesses.</>}
      </div>

      <div style={st.tabs}>
        {[['sources', 'Real sources'], ['segments', `Segments (${segments.length})`], ['stats', 'Counts']].map(([t, l]) => (
          <button key={t} style={st.tab(tab === t)} onClick={() => setTab(t)}>{l}</button>
        ))}
      </div>

      {error && <p style={st.error}>{error}</p>}
      {note && <p style={{ ...st.sub, color: '#fcd34d' }}>{note}</p>}

      {tab === 'sources' && (
        <>
          <div style={st.card}>
            <h3 style={st.h3}>Your published posts ({fmtNum(dist.publishedCount)})</h3>
            <p style={st.sub}>{dist.note}</p>
            {dist.published.map(p => (
              <div key={p.id} style={st.row}>
                <span>{p.platform} · {when(p.publishedAt)}</span>
                <span>
                  {p.url ? <a href={p.url} target="_blank" rel="noreferrer" style={{ color: '#7dd3fc' }}>open</a> : <span style={st.sub}>no link recorded</span>}
                  {p.engagement ? <span style={{ ...st.sub, marginLeft: '0.5rem' }}>{typeof p.engagement === 'string' ? p.engagement : JSON.stringify(p.engagement).slice(0, 120)}</span> : <span style={{ ...st.sub, marginLeft: '0.5rem' }}>no engagement checked</span>}
                </span>
              </div>
            ))}
          </div>

          <div style={st.card}>
            <h3 style={st.h3}>Watched YouTube channels ({yt.length})</h3>
            <p style={st.sub}>{sources?.youtube?.note}</p>
            {yt.length === 0 && <p style={st.sub}>No channels are watched. Add some in the Outlier Board panel, Channels tab.</p>}
            {yt.map(c => (
              <div key={c.id} style={st.row}>
                <span>{c.url ? <a href={c.url} target="_blank" rel="noreferrer" style={{ color: '#7dd3fc' }}>{c.title || c.handle || c.id}</a> : (c.title || c.handle || c.id)}</span>
                <span style={st.sub}>
                  {c.subscribers != null ? `${fmtNum(c.subscribers)} subscribers` : (c.subscribers_text || 'subscribers unknown')}
                  {c.median_views != null ? ` · median ${fmtNum(c.median_views)} views` : ''}
                  {c.videos_seen ? ` · ${c.videos_seen} videos read` : ''}
                  {c.added_to_board ? ` · ${c.added_to_board} on the board` : ''}
                  {c.checked_at ? ` · checked ${when(c.checked_at)}` : ''}
                  {c.last_error ? ` · last error: ${c.last_error}` : ''}
                </span>
              </div>
            ))}
          </div>
        </>
      )}

      {tab === 'segments' && (
        <>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.6rem', gap: '0.5rem' }}>
            <h3 style={st.h3}>Segments</h3>
            <button style={st.btn()} onClick={() => discover(false)} disabled={loading}>{loading ? 'Working…' : 'Draft segments'}</button>
          </div>
          {askForce && (
            <div style={{ ...st.card, borderColor: '#f59e0b55' }}>
              <p style={{ ...st.sub, color: '#fcd34d', margin: '0 0 0.4rem' }}>Draft them anyway? They will be labelled as guesses.</p>
              <div style={{ display: 'flex', gap: '0.5rem' }}>
                <button style={st.btn('#b45309')} onClick={() => discover(true)} disabled={loading}>Draft guesses</button>
                <button style={st.btn('#334155')} onClick={() => setAskForce(false)}>Not now</button>
              </div>
            </div>
          )}
          {segments.length === 0 && !loading && <p style={st.sub}>No segments. With no measured signals, any segment would be a model's guess.</p>}
          {segments.map(seg => (
            <div key={seg.id} style={{ ...st.card, cursor: 'pointer' }} onClick={() => loadDetail(seg.id)} role="button" tabIndex={0}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.4rem' }}>
                <strong style={{ fontSize: '0.9rem' }}>{seg.name}</strong>
                <span style={st.badge(seg.source === 'llm-discovery' ? '#f59e0b' : '#22c55e')}>{ORIGIN[seg.source] || seg.source}</span>
              </div>
              <p style={{ ...st.sub, margin: '0.2rem 0' }}>{seg.description?.slice(0, 140)}</p>
              <span style={st.sub}>{seg.size_estimate ? `${seg.size_estimate} signals recorded` : 'no signals recorded'}</span>
            </div>
          ))}
        </>
      )}

      {tab === 'stats' && stats && (
        <div>
          <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap', marginBottom: '0.8rem' }}>
            <div style={st.stat}><div style={st.statNum}>{stats.total || 0}</div><div style={st.statLabel}>Segments</div></div>
            <div style={st.stat}><div style={st.statNum}>{ev.modelDrafted ?? '—'}</div><div style={st.statLabel}>of them guesses</div></div>
            <div style={st.stat}><div style={st.statNum}>{stats.signals || 0}</div><div style={st.statLabel}>Signals</div></div>
            <div style={st.stat}><div style={st.statNum}>{stats.predictions || 0}</div><div style={st.statLabel}>Model guesses asked</div></div>
            <div style={st.stat}><div style={st.statNum}>{stats.avgAccuracy != null ? (stats.avgAccuracy * 100).toFixed(0) + '%' : '—'}</div><div style={st.statLabel}>Guesses checked</div></div>
          </div>
          <p style={st.sub}>A guess can only be checked once a real result is recorded for its topic. {stats.avgAccuracy == null ? 'None has been checked.' : ''}</p>
        </div>
      )}
    </div>
  );
}
