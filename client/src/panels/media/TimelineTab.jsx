import React, { useState, useEffect, useCallback, useRef } from 'react';
import { moveItem, clipLength, totalLength, formatTime, cardWidth, activeJobIds } from './timeline.js';

// Clip timeline for animated agent projects: put clips in order, trim them, generate missing ones on any provider,
// and render the sequence to one video.

const box = { background: '#0a0a0f', border: '1px solid #333', borderRadius: 6, padding: '6px 9px', color: '#ccc', fontSize: 12, minWidth: 0 };
const btn = (on, color = '#22d3ee') => ({ ...box, cursor: 'pointer', background: on ? `${color}30` : '#0a0a0f', color: on ? color : '#aaa' });
const STATE_COLOUR = { ready: '#10b981', queued: '#f59e0b', running: '#22d3ee', failed: '#ef4444', 'needs-generate': '#888' };
const shelf = (kind, name) => `/api/hermes/artifacts/media?kind=${kind}&id=${encodeURIComponent(name)}`;

async function api(url, method = 'GET', body) {
  const r = await fetch(url, { method, headers: body ? { 'Content-Type': 'application/json' } : undefined, body: body ? JSON.stringify(body) : undefined });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(d.error || `HTTP ${r.status}`), { data: d });
  return d;
}

function ClipCard({ clip, width, selected, onSelect, onDragStart, onDrop, index }) {
  const st = clip.status || {};
  return (
    <div draggable onDragStart={e => { e.dataTransfer.effectAllowed = 'move'; onDragStart(index); }} onDragOver={e => e.preventDefault()} onDrop={() => onDrop(index)}
      onClick={() => onSelect(clip.id)}
      style={{ width, minWidth: width, height: 104, borderRadius: 6, cursor: 'grab', overflow: 'hidden', position: 'relative', background: '#111',
        border: `2px solid ${selected ? '#22d3ee' : '#262626'}` }}>
      {clip.file && <img src={`/api/timeline-clips/${clip.id}/thumb?f=${encodeURIComponent(clip.file)}`} alt="" draggable={false} style={{ width: '100%', height: 62, objectFit: 'cover', display: 'block', opacity: 0.85 }} />}
      {!clip.file && <div style={{ height: 62, display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 10, color: '#666', padding: 4, textAlign: 'center' }}>{clip.spec?.prompt?.slice(0, 60) || 'no video yet'}</div>}
      <div style={{ padding: '3px 6px', fontSize: 10, color: '#bbb', display: 'flex', justifyContent: 'space-between' }}>
        <span>{index + 1}. {formatTime(clipLength(clip))}</span>
        <span style={{ color: STATE_COLOUR[st.state] || '#888' }}>{st.state === 'needs-generate' ? 'to generate' : st.state}</span>
      </div>
      {['queued', 'running'].includes(st.state) && (
        <div style={{ position: 'absolute', left: 0, bottom: 0, height: 3, width: `${Math.round((st.progress || 0) * 100)}%`, background: '#22d3ee' }} />
      )}
    </div>
  );
}

function ClipEditor({ clip, providers, images, videos, onSave, onGenerate, onDelete, setSourceSeconds }) {
  const [draft, setDraft] = useState({});
  useEffect(() => { setDraft({}); }, [clip.id]);
  const v = { ...clip, ...draft, spec: { ...(clip.spec || {}), ...(draft.spec || {}) } };
  const set = (k, val) => setDraft(d => ({ ...d, [k]: val }));
  const setSpec = (k, val) => setDraft(d => ({ ...d, spec: { ...(clip.spec || {}), ...(d.spec || {}), [k]: val } }));
  const videoRef = useRef(null);
  const capProviders = providers[v.spec.capability || 't2v'] || [];
  const num = s => (s === '' || s == null ? null : Number(s));

  const save = () => {
    const patch = {};
    for (const k of ['trimIn', 'trimOut', 'duration', 'fit', 'file']) if (k in draft) patch[k] = ['trimIn', 'trimOut', 'duration'].includes(k) ? num(draft[k]) : draft[k];
    if (draft.spec) patch.spec = { ...v.spec, seconds: Number(v.spec.seconds || 4) };
    return onSave(clip.id, patch).then(() => setDraft({}));
  };

  // the preview plays only the trimmed part
  const onTime = () => { const el = videoRef.current; if (!el) return; const out = num(v.trimOut); if (out != null && el.currentTime >= out) { el.pause(); el.currentTime = Number(v.trimIn || 0); } };

  return (
    <div style={{ display: 'flex', gap: 14, flexWrap: 'wrap', background: '#0d0d14', border: '1px solid #222', borderRadius: 8, padding: 12, marginTop: 10 }}>
      <div style={{ flex: '1 1 280px', display: 'flex', flexDirection: 'column', gap: 8 }}>
        {clip.file && <video ref={videoRef} src={shelf('video', clip.file)} controls style={{ width: '100%', borderRadius: 6, background: '#000' }}
          onLoadedMetadata={e => { setSourceSeconds(clip.id, e.currentTarget.duration); e.currentTarget.currentTime = Number(v.trimIn || 0); }} onTimeUpdate={onTime} />}
        <label style={{ fontSize: 11, color: '#888' }}>Video
          <select value={v.file || ''} onChange={e => set('file', e.target.value || null)} style={{ ...box, width: '100%' }}>
            <option value="">{clip.file ? clip.file : 'none yet'}</option>
            {videos.filter(f => f !== clip.file).map(f => <option key={f} value={f}>{f}</option>)}
          </select>
        </label>
      </div>
      <div style={{ flex: '2 1 360px', display: 'flex', flexDirection: 'column', gap: 8 }}>
        <div style={{ fontSize: 11, color: '#888' }}>Generate this clip</div>
        <textarea rows={2} value={v.spec.prompt || ''} onChange={e => setSpec('prompt', e.target.value)} placeholder="What happens in this clip" style={{ ...box, resize: 'vertical' }} />
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', fontSize: 12, color: '#aaa' }}>
          <select value={v.spec.capability || 't2v'} onChange={e => setSpec('capability', e.target.value)} style={box}>
            <option value="t2v">from text</option><option value="i2v">from a start picture</option>
          </select>
          {(v.spec.capability === 'i2v') && (
            <select value={v.spec.image || ''} onChange={e => setSpec('image', e.target.value)} style={box}>
              <option value="">start picture…</option>{images.map(f => <option key={f} value={f}>{f}</option>)}
            </select>
          )}
          <select value={v.spec.providerId || ''} onChange={e => setSpec('providerId', e.target.value)} style={box}>
            <option value="">{capProviders.length ? 'first ready provider' : 'no provider set up'}</option>
            {capProviders.map(p => <option key={p.id} value={p.id} disabled={!p.ready}>{p.id} ({p.type}){p.ready ? '' : ` — ${p.why}`}</option>)}
          </select>
          <label>seconds <input type="number" min={1} max={30} value={v.spec.seconds ?? 4} onChange={e => setSpec('seconds', e.target.value)} style={{ ...box, width: 60 }} /></label>
        </div>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', fontSize: 12, color: '#aaa' }}>
          <label>trim in <input type="number" min={0} step={0.1} value={v.trimIn ?? 0} onChange={e => set('trimIn', e.target.value)} style={{ ...box, width: 64 }} /></label>
          <label>out <input type="number" min={0} step={0.1} value={v.trimOut ?? ''} placeholder="end" onChange={e => set('trimOut', e.target.value)} style={{ ...box, width: 64 }} /></label>
          <label>length <input type="number" min={0.1} step={0.1} value={v.duration ?? ''} placeholder="as cut" onChange={e => set('duration', e.target.value)} style={{ ...box, width: 70 }} /></label>
          <select value={v.fit || 'trim'} onChange={e => set('fit', e.target.value)} style={box} title="When the length differs from the cut: trim cuts, pad holds the last frame, speed changes the speed">
            <option value="trim">trim</option><option value="pad">hold last frame</option><option value="speed">change speed</option>
          </select>
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          <button style={btn(Object.keys(draft).length > 0)} disabled={!Object.keys(draft).length} onClick={save}>Save</button>
          <button style={btn(true, '#a78bfa')} disabled={['queued', 'running'].includes(clip.status?.state) || !(v.spec.prompt || '').trim()}
            onClick={async () => { if (Object.keys(draft).length) await save(); onGenerate(clip.id); }}>{clip.file ? 'Generate again' : 'Generate'}</button>
          <span style={{ flex: 1 }} />
          <button style={btn(false)} onClick={() => onDelete(clip.id)}>Remove</button>
        </div>
        {clip.status?.error && <div style={{ color: '#ef4444', fontSize: 12 }}>{clip.status.error}</div>}
      </div>
    </div>
  );
}

export default function TimelineTab() {
  const [list, setList] = useState([]);
  const [tid, setTid] = useState('');
  const [tl, setTl] = useState(null);
  const [selected, setSelected] = useState(null);
  const [providers, setProviders] = useState({ t2v: [], i2v: [] });
  const [videos, setVideos] = useState([]);
  const [images, setImages] = useState([]);
  const [sourceSeconds, setSourceSecondsMap] = useState({});
  const [render, setRender] = useState(null);
  const [renders, setRenders] = useState([]);
  const [error, setError] = useState(null);
  const drag = useRef(null);
  const trackRef = useRef(null);

  const loadList = useCallback(() => api('/api/timelines').then(d => { setList(d.timelines); if (!tid && d.timelines[0]) setTid(d.timelines[0].id); }).catch(e => setError(e.message)), [tid]);
  const loadTl = useCallback(() => (tid ? api(`/api/timelines/${tid}`).then(d => setTl(d.timeline)).catch(e => setError(e.message)) : Promise.resolve()), [tid]);
  useEffect(() => { loadList(); }, [loadList]);
  useEffect(() => { setTl(null); setSelected(null); loadTl(); }, [tid, loadTl]);
  useEffect(() => {
    Promise.all(['t2v', 'i2v'].map(c => api(`/api/media/providers?capability=${c}`).then(d => [c, d.providers]).catch(() => [c, []])))
      .then(r => setProviders(Object.fromEntries(r)));
    api('/api/video/outputs?limit=60').then(d => setVideos((d.files || []).map(f => f.name))).catch(() => {});
    api('/api/media/outputs?limit=60').then(d => setImages((d.files || []).map(f => f.name).filter(n => /\.(png|jpe?g|webp)$/i.test(n)))).catch(() => {});
  }, []);

  const clips = (tl?.clips || []).map(c => ({ ...c, sourceSeconds: sourceSeconds[c.id] }));
  const active = activeJobIds(clips);
  useEffect(() => {
    if (!active.length && !(render && ['queued', 'running'].includes(render.status))) return undefined;
    const t = setInterval(async () => {
      if (active.length) loadTl();
      if (render && ['queued', 'running'].includes(render.status)) {
        const { job } = await api(`/api/media/jobs/${render.id}`).catch(() => ({}));
        if (job) { setRender(job); if (job.status === 'done') setRenders(r => [job.output, ...r]); if (job.status === 'failed') setError(job.error); }
      }
    }, 2000);
    return () => clearInterval(t);
  }, [active.join(','), render, loadTl]);   // eslint-disable-line react-hooks/exhaustive-deps

  const act = fn => async (...a) => { setError(null); try { await fn(...a); } catch (e) { setError(e.message); } };
  const newTimeline = act(async () => {
    const title = window.prompt('Name of the new timeline', 'Untitled project');
    if (!title) return;
    const { timeline } = await api('/api/timelines', 'POST', { title });
    await loadList(); setTid(timeline.id);
  });
  const addFile = act(async name => { if (!name) return; await api(`/api/timelines/${tid}/clips`, 'POST', { source: 'file', file: name }); await loadTl(); });
  const addGen = act(async () => {
    const { clip } = await api(`/api/timelines/${tid}/clips`, 'POST', { source: 'job', spec: { capability: 't2v', prompt: 'describe this clip', seconds: 4 } });
    await loadTl(); setSelected(clip.id);
  });
  const saveClip = act(async (id, patch) => { await api(`/api/timeline-clips/${id}`, 'PATCH', patch); await loadTl(); });
  const generate = act(async id => { await api(`/api/timeline-clips/${id}/generate`, 'POST', {}); await loadTl(); });
  const removeClip = act(async id => { await api(`/api/timeline-clips/${id}`, 'DELETE'); setSelected(null); await loadTl(); });
  const dropAt = act(async to => {
    const from = drag.current; drag.current = null;
    if (from == null || from === to) return;
    const order = moveItem(clips.map(c => c.id), from, to);
    setTl(t => ({ ...t, clips: moveItem(t.clips, from, to) }));
    await api(`/api/timelines/${tid}/clips/reorder`, 'POST', { order });
    await loadTl();
  });
  const startRender = act(async () => {
    try { const { jobId } = await api(`/api/timelines/${tid}/render`, 'POST', {}); setRender({ id: jobId, status: 'queued', progress: 0 }); }
    catch (e) { if (e.data?.clips) setSelected(e.data.clips[0]); throw e; }
  });

  const total = totalLength(clips);
  const trackPx = Math.max(400, (trackRef.current?.clientWidth || 900) - 110);
  const sel = clips.find(c => c.id === selected);

  return (
    <div>
      <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', marginBottom: 10 }}>
        <select value={tid} onChange={e => setTid(e.target.value)} style={box}>
          {!list.length && <option value="">no timelines yet</option>}
          {list.map(t => <option key={t.id} value={t.id}>{t.title}</option>)}
        </select>
        <button style={btn(false)} onClick={newTimeline}>+ New</button>
        <span style={{ flex: 1 }} />
        {tl && <span style={{ fontSize: 12, color: '#888' }}>{tl.width}×{tl.height} · {tl.fps} fps · total {formatTime(total)}</span>}
        {tl && <button style={{ ...btn(true), fontWeight: 600 }} disabled={!clips.length || (render && ['queued', 'running'].includes(render.status))} onClick={startRender}>
          {render && ['queued', 'running'].includes(render.status) ? `Rendering ${Math.round((render.progress || 0) * 100)}%` : 'Render'}</button>}
      </div>

      {tl && (
        <div ref={trackRef} style={{ display: 'flex', gap: 6, overflowX: 'auto', paddingBottom: 6, alignItems: 'stretch' }}>
          {clips.map((c, i) => (
            <ClipCard key={c.id} clip={c} index={i} selected={c.id === selected} width={cardWidth(clipLength(c), total, 90, trackPx)}
              onSelect={setSelected} onDragStart={n => { drag.current = n; }} onDrop={dropAt} />
          ))}
          <div style={{ minWidth: 100, display: 'flex', flexDirection: 'column', gap: 6 }}>
            <select value="" onChange={e => addFile(e.target.value)} style={{ ...box, width: 100 }} title="Add a clip that is already made">
              <option value="">+ Add clip…</option>{videos.map(f => <option key={f} value={f}>{f}</option>)}
            </select>
            <button style={btn(false, '#a78bfa')} onClick={addGen}>+ Generate</button>
          </div>
        </div>
      )}
      {tl && !clips.length && <div style={{ fontSize: 12, color: '#777', marginTop: 6 }}>Add clips that are already made, or a clip to generate on any provider. Drag the cards to change the order.</div>}
      {!tl && list.length === 0 && <div style={{ fontSize: 12, color: '#777' }}>Make a timeline for an animated project with + New.</div>}

      {sel && <ClipEditor clip={sel} providers={providers} images={images} videos={videos} onSave={saveClip} onGenerate={generate} onDelete={removeClip}
        setSourceSeconds={(id, s) => setSourceSecondsMap(m => (m[id] === s ? m : { ...m, [id]: s }))} />}

      {error && <div style={{ color: '#ef4444', fontSize: 12, marginTop: 8 }}>{error}</div>}
      {renders.length > 0 && (
        <div style={{ marginTop: 12 }}>
          <div style={{ fontSize: 11, color: '#888', marginBottom: 4 }}>Rendered</div>
          {renders.map(r => (
            <div key={r.file} style={{ marginBottom: 8 }}>
              <video src={shelf('video', r.file)} controls style={{ maxWidth: '100%', borderRadius: 6 }} />
              <div style={{ fontSize: 11 }}><a href={shelf('video', r.file)} target="_blank" rel="noreferrer" style={{ color: '#22d3ee' }}>{r.file}</a> · {r.seconds} s · {r.width}×{r.height}</div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
