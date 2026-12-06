import { useState, useEffect, useCallback, useRef } from 'react';

// Content Repurposing: one source (pasted, a shelf item or a home-screen attachment) becomes platform text
// (checked against each platform's real limits) and/or is handed to a real maker (film, audio, picture, music, chain).

const parseList = (v) => {
  if (Array.isArray(v)) return v;
  if (typeof v !== 'string' || !v.trim()) return [];
  try { const x = JSON.parse(v); return Array.isArray(x) ? x : []; } catch (e) { console.warn('[repurpose] unreadable list:', e.message); return []; }
};

const SHELF_KINDS = [
  { id: 'draft', label: 'Drafts' }, { id: 'wiki', label: 'Wiki pages' }, { id: 'report', label: 'Reports' },
  { id: 'document', label: 'Documents' }, { id: 'audio', label: 'Audio (narration / transcribed)' },
  { id: 'video', label: 'Films (transcribed)' }, { id: 'image', label: 'Pictures (recorded prompt)' },
];
const TERMINAL = new Set(['completed', 'done', 'error', 'failed', 'cancelled', 'canceled', 'interrupted']);
const FILE_RE = /^\d{13}-[\w.-]+\.(mp4|webm|mov|png|jpe?g|gif|webp|svg|mp3|wav|flac|ogg)$/i;
const kindOfFile = (f) => (/\.(mp4|webm|mov)$/i.test(f) ? 'video' : /\.(mp3|wav|flac|ogg)$/i.test(f) ? 'audio' : 'image');
function findFiles(obj, out = new Set(), depth = 0) {
  if (depth > 6 || obj == null) return out;
  if (typeof obj === 'string') { const b = obj.split(/[\\/]/).pop(); if (FILE_RE.test(b)) out.add(b); return out; }
  if (typeof obj === 'object') for (const v of Object.values(obj)) findFiles(v, out, depth + 1);
  return out;
}

export default function RepurposePanel({ wsEvent }) {
  const [jobs, setJobs] = useState([]);
  const [stats, setStats] = useState(null);
  const [formats, setFormats] = useState([]);
  const [makers, setMakers] = useState([]);
  const [recipes, setRecipes] = useState([]);
  const [tab, setTab] = useState('repurpose');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [content, setContent] = useState('');
  const [sourceLabel, setSourceLabel] = useState('');
  const [sourceNote, setSourceNote] = useState('');
  const [sourceFormat, setSourceFormat] = useState('article');
  const [targetFormats, setTargetFormats] = useState([]);
  const [suggestions, setSuggestions] = useState(null);
  const [selectedJob, setSelectedJob] = useState(null);
  // source picker
  const [sourceMode, setSourceMode] = useState('paste');
  const [shelfKind, setShelfKind] = useState('draft');
  const [shelfQ, setShelfQ] = useState('');
  const [shelfItems, setShelfItems] = useState([]);
  const [attachments, setAttachments] = useState([]);
  const [reading, setReading] = useState('');
  // makers
  const [film, setFilm] = useState({ style: 'flat', seconds: 45, format: '16:9' });
  const [pictureLook, setPictureLook] = useState('editorial-diagram');
  const [musicSeconds, setMusicSeconds] = useState(30);
  const [chainId, setChainId] = useState('topic-to-explainer-pack');
  const [handoffs, setHandoffs] = useState([]);
  const [copied, setCopied] = useState('');
  const pollRef = useRef(null);

  const formatLabel = (id) => formats.find(f => f.id === id)?.label || String(id || '').replace(/_/g, ' ');

  const load = useCallback(async () => {
    try {
      setError('');
      const [jRes, sRes, fRes] = await Promise.all([
        fetch('/api/repurpose/jobs?limit=20'), fetch('/api/repurpose/stats'), fetch('/api/repurpose/formats'),
      ]);
      if (!jRes.ok || !sRes.ok || !fRes.ok) throw new Error('the repurpose API answered with an error');
      setJobs((await jRes.json()).jobs || []);
      setStats(await sRes.json());
      const f = await fRes.json();
      setFormats(f.formats || []);
      setMakers(f.makers || []);
    } catch (e) { setError(e.message); }
  }, []);

  useEffect(() => { load(); }, [load]);
  useEffect(() => {
    if (wsEvent?.type === 'job_completed' || wsEvent?.type === 'job_started') load();
  }, [wsEvent, load]);
  useEffect(() => {
    fetch('/api/looks').then(r => (r.ok ? r.json() : null)).then(d => setRecipes(d?.recipes || []))
      .catch(e => setError(`Could not read the picture styles: ${e.message}`));
  }, []);

  // ── source picker ──
  const loadShelf = useCallback(async () => {
    try {
      const q = shelfQ.trim() ? `&q=${encodeURIComponent(shelfQ.trim())}` : '';
      const r = await fetch(`/api/hermes/artifacts?kind=${shelfKind}&limit=30${q}`);
      if (!r.ok) throw new Error((await r.json()).error || r.statusText);
      setShelfItems((await r.json()).artifacts || []);
    } catch (e) { setError(`Shelf: ${e.message}`); }
  }, [shelfKind, shelfQ]);
  useEffect(() => { if (sourceMode === 'shelf') loadShelf(); }, [sourceMode, shelfKind, loadShelf]);
  useEffect(() => {
    if (sourceMode !== 'attachment') return;
    fetch('/api/repurpose/attachments').then(async r => { if (!r.ok) throw new Error((await r.json()).error || r.statusText); return r.json(); })
      .then(d => setAttachments(d.attachments || [])).catch(e => setError(`Attachments: ${e.message}`));
  }, [sourceMode]);

  const pickSource = async (type, kind, id, label) => {
    try {
      setReading(label); setError('');
      const qs = new URLSearchParams({ type, id, ...(kind ? { kind } : {}) });
      const r = await fetch(`/api/repurpose/source?${qs}`);
      const d = await r.json();
      if (!r.ok) throw new Error(d.error || r.statusText);
      setContent(d.text);
      setSourceLabel(d.title || label);
      const notes = [`Read by: ${d.method}`, `${d.chars.toLocaleString()} characters${d.truncated ? ' (cut to the first 20,000)' : ''}`, ...(d.warnings || [])];
      setSourceNote(notes.join(' · '));
      setSourceMode('paste');
    } catch (e) { setError(`Could not read "${label}": ${e.message}`); } finally { setReading(''); }
  };

  const toggleFormat = (f) => setTargetFormats(prev => (prev.includes(f) ? prev.filter(x => x !== f) : [...prev, f]));

  const runRepurpose = async () => {
    if (!content.trim()) return;
    try {
      setLoading(true); setError('');
      const body = { content, sourceFormat };
      if (targetFormats.length > 0) body.targetFormats = targetFormats;
      const res = await fetch('/api/repurpose/run', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || res.statusText);
      setSelectedJob(data);
      setTab('results');
      await load();
    } catch (e) { setError(e.message); } finally { setLoading(false); }
  };

  const suggestTargets = async () => {
    if (!content.trim()) return;
    try {
      setLoading(true); setError('');
      const res = await fetch('/api/repurpose/suggest', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ content }) });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || res.statusText);
      setSuggestions(data);
    } catch (e) { setError(e.message); } finally { setLoading(false); }
  };

  const loadJob = async (id) => {
    try {
      const res = await fetch(`/api/repurpose/jobs/${encodeURIComponent(id)}`);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || res.statusText);
      setSelectedJob({ ...data, variants: parseList(data.variants) });
      setTab('results');
    } catch (e) { setError(e.message); }
  };

  // ── hand-offs to real makers ──
  const subject = () => (sourceLabel || content.trim().split(/(?<=[.!?])\s|\n/)[0] || '').slice(0, 120);
  const launch = async (makerId, opts = {}) => {
    const text = (opts.text || content).trim();
    if (!text) { setError('Add or pick a source first.'); return; }
    const maker = makers.find(m => m.id === makerId);
    let route, body;
    if (makerId === 'film') { route = '/api/repurpose/film'; body = { text, title: opts.title || sourceLabel, style: film.style, seconds: film.seconds, format: film.format, sourceLabel: sourceLabel || 'pasted text' }; }
    else if (makerId === 'narration') { route = '/api/tts/speak'; body = { text: text.slice(0, 5000) }; }
    else if (makerId === 'picture') { route = '/api/looks/generate'; body = { prompt: subject() || text.slice(0, 200), look: pictureLook, format: '16:9' }; }
    else if (makerId === 'music') { route = '/api/music'; body = { request: `background music for: ${subject() || text.slice(0, 200)}`, seconds: musicSeconds, instrumental: true }; }
    else if (makerId === 'chain') { route = '/api/make-chains/run'; body = { chainId, input: text.slice(0, 4000) }; }
    else return;
    const entry = { key: `${makerId}-${Date.now()}`, maker: makerId, label: maker?.label || makerId, status: 'starting', startedAt: Date.now() };
    setHandoffs(h => [entry, ...h].slice(0, 12));
    const update = (patch) => setHandoffs(h => h.map(x => (x.key === entry.key ? { ...x, ...patch } : x)));
    try {
      const r = await fetch(route, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || d.accepted === false) throw new Error(d.error || d.message || d.reason || r.statusText);
      const id = d.id || d.jobId || d.job?.id || null;
      const files = [...findFiles(d)];
      if (makerId === 'narration') update({ status: 'done', files, detail: d.engine ? `voice engine: ${d.engine}` : '' });
      else update({ id, status: d.status || 'queued', statusUrl: maker?.status && id ? maker.status.replace(':id', encodeURIComponent(id)) : null, files });
    } catch (e) { update({ status: 'error', error: e.message }); }
  };

  useEffect(() => {
    const live = handoffs.filter(h => h.statusUrl && !TERMINAL.has(h.status));
    if (!live.length) return undefined;
    pollRef.current = setTimeout(async () => {
      for (const h of live) {
        try {
          const r = await fetch(h.statusUrl);
          const d = await r.json();
          if (!r.ok) throw new Error(d.error || r.statusText);
          setHandoffs(list => list.map(x => (x.key === h.key ? { ...x, status: d.status || x.status, stage: d.stage || d.currentStage || '', progress: d.progress, error: d.error || null, files: [...findFiles(d)] } : x)));
        } catch (e) { setHandoffs(list => list.map(x => (x.key === h.key ? { ...x, pollError: e.message } : x))); }
      }
    }, 4000);
    return () => clearTimeout(pollRef.current);
  }, [handoffs]);

  const copy = async (text, key) => {
    try { await navigator.clipboard.writeText(text); setCopied(key); setTimeout(() => setCopied(''), 1500); }
    catch (e) { setError(`Copy failed: ${e.message}`); }
  };

  const st = { panel: { color: '#e2e8f0', fontFamily: 'system-ui, sans-serif', padding: '1rem', height: '100%', overflowY: 'auto', background: '#0a0a1a' },
    tabs: { display: 'flex', gap: '0.5rem', marginBottom: '1rem', flexWrap: 'wrap' },
    tab: (a) => ({ padding: '0.4rem 0.9rem', borderRadius: '6px', border: 'none', cursor: 'pointer', fontSize: '0.85rem', fontWeight: 600, background: a ? '#ec4899' : '#1e1e3a', color: a ? '#fff' : '#a0a0c0' }),
    card: { background: '#12122a', borderRadius: '8px', padding: '0.8rem', marginBottom: '0.6rem', border: '1px solid #2a2a4a' },
    stat: { background: '#12122a', borderRadius: '8px', padding: '0.6rem 0.8rem', flex: 1, textAlign: 'center', border: '1px solid #2a2a4a' },
    statNum: { fontSize: '1.4rem', fontWeight: 700, color: '#f472b6' },
    statLabel: { fontSize: '0.7rem', color: '#888', textTransform: 'uppercase' },
    btn: (c = '#ec4899') => ({ padding: '0.4rem 0.9rem', borderRadius: '6px', border: 'none', cursor: 'pointer', fontSize: '0.8rem', fontWeight: 600, background: c, color: '#fff' }),
    small: (c = '#334155') => ({ padding: '0.2rem 0.55rem', borderRadius: '5px', border: 'none', cursor: 'pointer', fontSize: '0.72rem', fontWeight: 600, background: c, color: '#fff' }),
    badge: (c) => ({ display: 'inline-block', padding: '0.15rem 0.5rem', borderRadius: '4px', fontSize: '0.7rem', fontWeight: 600, background: c + '22', color: c }),
    textarea: { width: '100%', minHeight: '120px', padding: '0.6rem', borderRadius: '6px', border: '1px solid #2a2a4a', background: '#1e1e3a', color: '#e2e8f0', fontSize: '0.85rem', resize: 'vertical', fontFamily: 'inherit', boxSizing: 'border-box' },
    select: { padding: '0.35rem 0.5rem', borderRadius: '6px', border: '1px solid #2a2a4a', background: '#1e1e3a', color: '#e2e8f0', fontSize: '0.8rem' },
    input: { padding: '0.35rem 0.5rem', borderRadius: '6px', border: '1px solid #2a2a4a', background: '#1e1e3a', color: '#e2e8f0', fontSize: '0.8rem' },
    formatBtn: (on) => ({ padding: '0.3rem 0.6rem', borderRadius: '4px', border: `1px solid ${on ? '#ec4899' : '#2a2a4a'}`, cursor: 'pointer', fontSize: '0.75rem', fontWeight: 600, background: on ? '#ec489922' : '#1e1e3a', color: on ? '#f472b6' : '#888' }),
    h3: { margin: '0 0 0.3rem', fontSize: '1rem', fontWeight: 700 },
    sub: { color: '#888', fontSize: '0.75rem' },
    error: { color: '#f87171', fontSize: '0.8rem', marginBottom: '0.5rem' },
    variantCard: { background: '#1a1a35', borderRadius: '6px', padding: '0.7rem', marginBottom: '0.5rem', border: '1px solid #2a2a4a' },
    row: { display: 'flex', gap: '0.5rem', alignItems: 'center', flexWrap: 'wrap', margin: '0.35rem 0' },
  };

  const statusColor = (s) => ({ completed: '#22c55e', done: '#22c55e', running: '#f59e0b', queued: '#f59e0b', starting: '#f59e0b', failed: '#ef4444', error: '#ef4444', partial_failure: '#fb923c', pending: '#94a3b8' }[s] || '#94a3b8');
  const variants = selectedJob ? parseList(selectedJob.variants) : [];

  const makerControls = (m) => {
    if (m.id === 'film') return (
      <div style={st.row}>
        <select style={st.select} value={film.style} onChange={e => setFilm({ ...film, style: e.target.value })}><option value="flat">Flat look</option><option value="stick">Stick figures</option></select>
        <select style={st.select} value={film.format} onChange={e => setFilm({ ...film, format: e.target.value })}><option value="16:9">16:9</option><option value="9:16">9:16 (vertical)</option><option value="1:1">1:1</option></select>
        <label style={st.sub}>seconds <input style={{ ...st.input, width: '4rem' }} type="number" min="15" max="90" value={film.seconds} onChange={e => setFilm({ ...film, seconds: e.target.value })} /></label>
      </div>);
    if (m.id === 'picture') return (
      <div style={st.row}>
        <select style={st.select} value={pictureLook} onChange={e => setPictureLook(e.target.value)}>
          {(recipes.length ? recipes : [{ id: 'editorial-diagram', label: 'editorial diagram' }]).map(r => <option key={r.id} value={r.id}>{r.label || r.id}</option>)}
        </select>
        <span style={st.sub}>subject: {subject() || '—'}</span>
      </div>);
    if (m.id === 'music') return (
      <div style={st.row}><label style={st.sub}>seconds <input style={{ ...st.input, width: '4rem' }} type="number" min="10" max="240" value={musicSeconds} onChange={e => setMusicSeconds(e.target.value)} /></label><span style={st.sub}>instrumental</span></div>);
    if (m.id === 'chain') return (
      <div style={st.row}><select style={st.select} value={chainId} onChange={e => setChainId(e.target.value)}>{(m.chains || []).map(c => <option key={c.id} value={c.id}>{c.name}</option>)}</select></div>);
    return null;
  };

  return (
    <div style={st.panel}>
      <div style={st.tabs}>
        {['repurpose', 'history', 'results', 'stats'].map(t => (
          <button key={t} style={st.tab(tab === t)} onClick={() => setTab(t)}>
            {t === 'repurpose' ? 'New' : t.charAt(0).toUpperCase() + t.slice(1)}
          </button>
        ))}
      </div>

      {error && <p style={st.error}>{error}</p>}

      {tab === 'repurpose' && (
        <div>
          <h3 style={st.h3}>Repurpose content</h3>
          <p style={st.sub}>Pick a source, then either write platform text from it (one local model call per format, checked against each platform's limits) or hand it to a maker that makes a real film, audio, picture or song.</p>

          <div style={st.row}>
            <span style={st.sub}>Source:</span>
            {[['paste', 'Paste / edit'], ['shelf', 'From the shelf'], ['attachment', 'Home-screen attachment']].map(([id, l]) => (
              <button key={id} style={st.formatBtn(sourceMode === id)} onClick={() => setSourceMode(id)}>{l}</button>
            ))}
          </div>

          {sourceMode === 'shelf' && (
            <div style={st.card}>
              <div style={st.row}>
                <select style={st.select} value={shelfKind} onChange={e => setShelfKind(e.target.value)}>{SHELF_KINDS.map(k => <option key={k.id} value={k.id}>{k.label}</option>)}</select>
                <input style={st.input} value={shelfQ} onChange={e => setShelfQ(e.target.value)} placeholder="search" onKeyDown={e => { if (e.key === 'Enter') loadShelf(); }} />
                <button style={st.small()} onClick={loadShelf}>Search</button>
              </div>
              {shelfItems.length === 0 && <p style={st.sub}>Nothing of this kind on the shelf{shelfQ ? ' matches' : ''}.</p>}
              <div style={{ maxHeight: '220px', overflowY: 'auto' }}>
                {shelfItems.map(a => (
                  <div key={`${a.kind}:${a.id}`} style={{ display: 'flex', justifyContent: 'space-between', gap: '0.5rem', padding: '0.3rem 0', borderBottom: '1px solid #1e1e3a', fontSize: '0.8rem' }}>
                    <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{a.title}<span style={st.sub}> · {a.detail}</span></span>
                    <button style={st.small('#6366f1')} disabled={!!reading} onClick={() => pickSource('shelf', a.kind, a.id, a.title)}>{reading === a.title ? 'Reading…' : 'Use'}</button>
                  </div>
                ))}
              </div>
              <p style={st.sub}>Audio uses the stored narration text or is transcribed; films are transcribed (Whisper on a worker, else this machine); pictures give the prompt recorded when they were made.</p>
            </div>
          )}

          {sourceMode === 'attachment' && (
            <div style={st.card}>
              {attachments.length === 0 && <p style={st.sub}>No text, document, audio or picture files have been attached on the home screen yet.</p>}
              {attachments.map(a => (
                <div key={a.id} style={{ display: 'flex', justifyContent: 'space-between', padding: '0.3rem 0', borderBottom: '1px solid #1e1e3a', fontSize: '0.8rem' }}>
                  <span>{a.name}<span style={st.sub}> · {a.kind} · {new Date(a.createdAt).toLocaleDateString()}</span></span>
                  <button style={st.small('#6366f1')} disabled={!!reading} onClick={() => pickSource('attachment', null, a.id, a.name)}>{reading === a.name ? 'Reading…' : 'Use'}</button>
                </div>
              ))}
              <p style={st.sub}>Documents are parsed (scanned PDF pages by OCR), audio is transcribed, pictures are read by OCR.</p>
            </div>
          )}

          {sourceLabel && <p style={{ ...st.sub, color: '#a5b4fc' }}>Source: {sourceLabel}{sourceNote ? ` — ${sourceNote}` : ''} <button style={st.small()} onClick={() => { setSourceLabel(''); setSourceNote(''); }}>clear label</button></p>}
          <textarea style={st.textarea} value={content} onChange={e => setContent(e.target.value)} placeholder="Paste article, script or other text here, or pick one from the shelf or attachments." />
          <p style={st.sub}>{content.length.toLocaleString()} characters; the text writers read the first 5,000, a film the first 6,000.</p>

          <div style={{ ...st.card, marginTop: '0.6rem' }}>
            <h3 style={{ ...st.h3, fontSize: '0.9rem' }}>Platform text</h3>
            <div style={st.row}>
              <span style={st.sub}>Source type:</span>
              <select style={st.select} value={sourceFormat} onChange={e => setSourceFormat(e.target.value)}>
                <option value="article">Article</option>
                <option value="blog_post">Blog post</option>
                <option value="short_video_script">Video script</option>
                <option value="newsletter">Newsletter</option>
                <option value="podcast_transcript">Podcast transcript</option>
              </select>
            </div>
            <span style={{ ...st.sub, display: 'block', margin: '0.3rem 0' }}>Formats (none chosen = X thread, short video script, LinkedIn, Instagram):</span>
            <div style={{ display: 'flex', gap: '0.4rem', flexWrap: 'wrap' }}>
              {formats.map(f => (
                <button key={f.id} style={st.formatBtn(targetFormats.includes(f.id))} onClick={() => toggleFormat(f.id)} title={`${f.platform} · up to ${f.maxChars.toLocaleString()} characters${f.partMax ? `, ${f.partMax} a part` : ''}`}>
                  {f.label}
                </button>
              ))}
            </div>
            <div style={{ display: 'flex', gap: '0.5rem', marginTop: '0.6rem' }}>
              <button style={st.btn()} onClick={runRepurpose} disabled={loading || !content.trim()}>{loading ? 'Writing… (one model call per format)' : 'Write platform text'}</button>
              <button style={st.btn('#6366f1')} onClick={suggestTargets} disabled={loading || !content.trim()}>Suggest formats</button>
            </div>
            {suggestions?.suggestions?.recommendations && (
              <div style={{ marginTop: '0.6rem' }}>
                <p style={st.sub}>A model's suggestions (not measured performance):</p>
                {suggestions.suggestions.recommendations.map((r, i) => (
                  <div key={i} style={{ padding: '0.3rem 0', borderBottom: '1px solid #1e1e3a', fontSize: '0.8rem' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                      <strong>{formatLabel(r.format)} → {r.platform}</strong>
                      <span style={st.badge(r.priority === 'high' ? '#22c55e' : r.priority === 'medium' ? '#f59e0b' : '#94a3b8')}>{r.priority}</span>
                    </div>
                    <p style={{ ...st.sub, margin: '0.1rem 0' }}>{r.reasoning}</p>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div style={st.card}>
            <h3 style={{ ...st.h3, fontSize: '0.9rem' }}>Make from this source</h3>
            <p style={st.sub}>Each button starts the real maker and follows its job here. Nothing is posted anywhere.</p>
            {makers.map(m => (
              <div key={m.id} style={{ borderTop: '1px solid #1e1e3a', padding: '0.45rem 0' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.5rem' }}>
                  <strong style={{ fontSize: '0.85rem' }}>{m.label}</strong>
                  <button style={st.small('#0ea5e9')} disabled={!content.trim()} onClick={() => launch(m.id)}>Start</button>
                </div>
                <p style={{ ...st.sub, margin: '0.15rem 0' }}>{m.about}</p>
                {makerControls(m)}
              </div>
            ))}
          </div>

          {handoffs.length > 0 && (
            <div style={st.card}>
              <h3 style={{ ...st.h3, fontSize: '0.9rem' }}>Started from here</h3>
              {handoffs.map(h => (
                <div key={h.key} style={{ padding: '0.35rem 0', borderBottom: '1px solid #1e1e3a', fontSize: '0.8rem' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', gap: '0.5rem' }}>
                    <span>{h.label}{h.id ? <span style={st.sub}> · job {h.id}</span> : null}</span>
                    <span style={st.badge(statusColor(h.status))}>{h.status}{h.stage ? ` · ${h.stage}` : ''}{typeof h.progress === 'number' ? ` · ${Math.round(h.progress <= 1 ? h.progress * 100 : h.progress)}%` : ''}</span>
                  </div>
                  {h.error && <div style={st.error}>{h.error}</div>}
                  {h.pollError && <div style={{ ...st.sub, color: '#fbbf24' }}>Could not check the job: {h.pollError}</div>}
                  {(h.files || []).map(f => (
                    <div key={f}><a style={{ color: '#7dd3fc', fontSize: '0.75rem' }} href={`/api/hermes/artifacts/media?kind=${kindOfFile(f)}&id=${encodeURIComponent(f)}`} target="_blank" rel="noreferrer">{f}</a></div>
                  ))}
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {tab === 'history' && (
        <div>
          <h3 style={st.h3}>Job history ({jobs.length})</h3>
          {jobs.length === 0 && <p style={st.sub}>No repurposing jobs yet.</p>}
          {jobs.map(j => (
            <div key={j.id} style={{ ...st.card, cursor: 'pointer' }} onClick={() => loadJob(j.id)} role="button" tabIndex={0}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <strong style={{ fontSize: '0.85rem' }}>{j.source_format} → {parseList(j.target_formats).map(formatLabel).join(', ') || `${j.variant_count} variants`}</strong>
                <span style={st.badge(statusColor(j.status))}>{j.status}</span>
              </div>
              <div style={{ display: 'flex', gap: '1rem', marginTop: '0.3rem' }}>
                {j.checkedVariants > 0 && <span style={st.sub}>{j.withinLimits} of {j.checkedVariants} within platform limits</span>}
                <span style={st.sub}>{j.duration_ms ? (j.duration_ms / 1000).toFixed(1) + 's' : ''}</span>
                <span style={st.sub}>{new Date(j.created_at).toLocaleString()}</span>
              </div>
            </div>
          ))}
        </div>
      )}

      {tab === 'results' && !selectedJob && <p style={st.sub}>Write platform text or open a job from History to see its variants here.</p>}
      {tab === 'results' && selectedJob && (
        <div>
          <h3 style={st.h3}>Variants</h3>
          <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap', marginBottom: '0.6rem' }}>
            <span style={st.badge('#22c55e')}>{variants.filter(v => v && !v.error).length} written</span>
            {variants.some(v => v?.error) && <span style={st.badge('#ef4444')}>{variants.filter(v => v?.error).length} failed</span>}
            {selectedJob.checkedVariants > 0 && <span style={st.badge('#f472b6')}>{selectedJob.withinLimits} of {selectedJob.checkedVariants} within platform limits</span>}
            {selectedJob.duration != null && <span style={st.badge('#94a3b8')}>{(selectedJob.duration / 1000).toFixed(1)}s</span>}
          </div>
          {variants.map((v, i) => (
            <div key={i} style={st.variantCard}>
              {!v || v.error ? (
                <div style={{ color: '#f87171', fontSize: '0.8rem' }}>Error for {formatLabel(v?.format)}: {v?.error || 'no variant'}</div>
              ) : (
                <>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.3rem', gap: '0.4rem' }}>
                    <strong style={{ fontSize: '0.85rem' }}>{v.title || formatLabel(v.format)}</strong>
                    <div style={{ display: 'flex', gap: '0.3rem' }}>
                      <span style={st.badge('#ec4899')}>{formatLabel(v.format)}</span>
                      <span style={st.badge('#6366f1')}>{v.platform}</span>
                    </div>
                  </div>
                  <pre style={{ whiteSpace: 'pre-wrap', fontSize: '0.8rem', color: '#c4b5fd', margin: '0.3rem 0', lineHeight: 1.5, maxHeight: '220px', overflow: 'auto' }}>
                    {typeof v.content === 'string' ? v.content : JSON.stringify(v.content, null, 2)}
                  </pre>
                  {v.checks && (
                    <div style={{ fontSize: '0.75rem', margin: '0.2rem 0', color: v.checks.withinLimit ? '#86efac' : '#fca5a5' }}>
                      {v.checks.chars.toLocaleString()}{v.checks.limit ? ` / ${v.checks.limit.toLocaleString()}` : ''} characters · {v.checks.hashtags} hashtags
                      {v.checks.parts ? ` · ${v.checks.parts} parts` : ''}
                      {v.checks.withinLimit ? ' · within the platform limits' : ` · ${v.checks.issues.join('; ')}`}
                    </div>
                  )}
                  <div style={{ display: 'flex', gap: '0.8rem', flexWrap: 'wrap', alignItems: 'center' }}>
                    {v.cta && <span style={st.sub}>CTA: {v.cta}</span>}
                    {Array.isArray(v.hashtags) && v.hashtags.length > 0 && <span style={st.sub}>{v.hashtags.join(' ')}</span>}
                    <button style={st.small()} onClick={() => copy([v.title, v.content, Array.isArray(v.hashtags) ? v.hashtags.join(' ') : ''].filter(Boolean).join('\n\n'), `${selectedJob.id}-${i}`)}>{copied === `${selectedJob.id}-${i}` ? 'Copied' : 'Copy'}</button>
                    {v.format === 'short_video_script' && (
                      <button style={st.small('#0ea5e9')} title="Make starts a flat film; the job's source text is its fact base" onClick={() => { setTab('repurpose'); launch('film', { text: selectedJob.source_content || content, title: v.title }); }}>Make the film</button>
                    )}
                  </div>
                </>
              )}
            </div>
          ))}
          {variants.some(v => v?.format === 'short_video_script') && <p style={st.sub}>"Short video script" is text only. "Make the film" hands the source to Make, which writes and draws its own film from it.</p>}
        </div>
      )}

      {tab === 'stats' && stats && (
        <div>
          <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap', marginBottom: '0.8rem' }}>
            <div style={st.stat}><div style={st.statNum}>{stats.totalJobs || 0}</div><div style={st.statLabel}>Jobs</div></div>
            <div style={st.stat}><div style={st.statNum}>{stats.totalVariants || 0}</div><div style={st.statLabel}>Variants</div></div>
            <div style={st.stat}><div style={st.statNum}>{stats.checkedVariants ? `${stats.withinLimits}/${stats.checkedVariants}` : '—'}</div><div style={st.statLabel}>Within platform limits</div></div>
            <div style={st.stat}><div style={st.statNum}>{stats.avgDuration ? (stats.avgDuration / 1000).toFixed(1) + 's' : '—'}</div><div style={st.statLabel}>Avg duration</div></div>
          </div>
          <p style={st.sub}>"Within platform limits" counts the last 200 jobs' variants that fit their platform's length, thread-part and hashtag limits. It says nothing about whether the writing is good.</p>
          {stats.topTemplates?.length > 0 && (
            <div style={st.card}>
              <h3 style={st.h3}>Most used templates</h3>
              {stats.topTemplates.map((t, i) => (
                <div key={i} style={{ display: 'flex', justifyContent: 'space-between', padding: '0.3rem 0', borderBottom: '1px solid #1e1e3a', fontSize: '0.8rem' }}>
                  <span>{t.name}</span>
                  <span style={{ color: '#f472b6' }}>{t.uses} uses</span>
                </div>
              ))}
            </div>
          )}
          {stats.byFormat?.length > 0 && (
            <div style={st.card}>
              <h3 style={st.h3}>By source type</h3>
              {stats.byFormat.map((f, i) => (
                <div key={i} style={{ display: 'flex', justifyContent: 'space-between', padding: '0.3rem 0', borderBottom: '1px solid #1e1e3a', fontSize: '0.8rem' }}>
                  <span>{f.source_format}</span>
                  <span>{f.jobs} jobs / {f.variants || 0} variants</span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
