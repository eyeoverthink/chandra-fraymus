import React, { useState, useEffect, useRef, useCallback } from 'react';
import { createStrokeHistory, strokeToSegments, fitScale, maskBlobSize, splitClip, toImageCoords } from './inpaintCanvas.js';

// Paint a mask over part of a picture, say what it should become, and repaint only that part on any provider.
// Everything outside the paint stays pixel-identical (the server pastes the result back through the mask).

const shelfUrl = name => `/api/hermes/artifacts/media?kind=image&id=${encodeURIComponent(name)}`;
const box = { background: '#0a0a0f', border: '1px solid #333', borderRadius: 6, padding: '6px 9px', color: '#ccc', fontSize: 12 };
const btn = (on, color = '#a78bfa') => ({ ...box, cursor: 'pointer', background: on ? `${color}30` : '#0a0a0f', color: on ? color : '#aaa' });

async function json(url, init) {
  const r = await fetch(url, init);
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
  return d;
}

function useImage(name) {
  const [img, setImg] = useState(null);
  useEffect(() => {
    if (!name) { setImg(null); return undefined; }
    let live = true;
    const i = new Image();
    i.onload = () => { if (live) setImg(i); };
    i.src = shelfUrl(name);
    return () => { live = false; };
  }, [name]);
  return img;
}

function drawStrokes(ctx, strokes, scale, colour) {
  for (const s of strokes) {
    ctx.globalCompositeOperation = s.erase ? 'destination-out' : 'source-over';
    ctx.strokeStyle = colour; ctx.fillStyle = colour;
    ctx.lineWidth = s.size * scale; ctx.lineCap = 'round'; ctx.lineJoin = 'round';
    for (const [x1, y1, x2, y2] of strokeToSegments(s.points)) {
      ctx.beginPath(); ctx.moveTo(x1 * scale, y1 * scale); ctx.lineTo(x2 * scale, y2 * scale); ctx.stroke();
    }
  }
  ctx.globalCompositeOperation = 'source-over';
}

export default function InpaintCanvas({ file, onClose, onResult }) {
  const [current, setCurrent] = useState(file);
  const [versions, setVersions] = useState({ chain: [], children: [] });
  const [providers, setProviders] = useState([]);
  const [providerId, setProviderId] = useState('');
  const [prompt, setPrompt] = useState('');
  const [negative, setNegative] = useState('');
  const [strength, setStrength] = useState(0.85);
  const [brush, setBrush] = useState(40);
  const [erase, setErase] = useState(false);
  const [mode, setMode] = useState('paint');   // paint | compare
  const [split, setSplit] = useState(0.5);
  const [peek, setPeek] = useState(false);
  const [job, setJob] = useState(null);
  const [error, setError] = useState(null);
  const [, bump] = useState(0);
  const history = useRef(createStrokeHistory());
  const drawing = useRef(null);
  const maskRef = useRef(null);
  const wrapRef = useRef(null);
  const img = useImage(current);
  const parent = versions.chain.length > 1 ? versions.chain[versions.chain.length - 2].file : null;
  const parentImg = useImage(parent);
  const [boxSize, setBoxSize] = useState({ w: 900, h: 600 });

  useEffect(() => {
    json('/api/media/providers?capability=inpaint').then(d => {
      setProviders(d.providers || []);
      const first = (d.providers || []).find(p => p.ready);
      if (first) setProviderId(first.id);
    }).catch(e => setError(e.message));
  }, []);

  const loadVersions = useCallback(name => json(`/api/media/versions/${encodeURIComponent(name)}`).then(setVersions).catch(() => {}), []);
  useEffect(() => { loadVersions(current); }, [current, loadVersions]);

  useEffect(() => {
    const measure = () => { const r = wrapRef.current?.getBoundingClientRect(); if (r) setBoxSize({ w: r.width, h: Math.max(300, window.innerHeight - 260) }); };
    measure(); window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, []);

  const scale = img ? fitScale(img.naturalWidth, img.naturalHeight, boxSize.w, boxSize.h) : 1;
  const shownW = img ? Math.round(img.naturalWidth * scale) : 0;
  const shownH = img ? Math.round(img.naturalHeight * scale) : 0;

  const redraw = useCallback(() => {
    const c = maskRef.current; if (!c || !img) return;
    const ctx = c.getContext('2d');
    ctx.clearRect(0, 0, c.width, c.height);
    const strokes = [...history.current.strokes(), ...(drawing.current ? [drawing.current] : [])];
    drawStrokes(ctx, strokes, scale, '#ff2a2a');
  }, [img, scale]);
  useEffect(() => { redraw(); }, [redraw, shownW, shownH, mode]);

  const pointer = ev => toImageCoords(ev, maskRef.current.getBoundingClientRect(), img.naturalWidth, img.naturalHeight);
  const down = ev => { if (mode !== 'paint' || !img || job) return; ev.currentTarget.setPointerCapture(ev.pointerId); drawing.current = { points: [pointer(ev)], size: brush / scale, erase }; redraw(); };
  const move = ev => { if (!drawing.current) return; drawing.current.points.push(pointer(ev)); redraw(); };
  const up = () => { if (!drawing.current) return; history.current.push(drawing.current); drawing.current = null; bump(n => n + 1); redraw(); };

  const undo = useCallback(() => { history.current.undo(); bump(n => n + 1); redraw(); }, [redraw]);
  const redo = useCallback(() => { history.current.redo(); bump(n => n + 1); redraw(); }, [redraw]);
  const clear = () => { history.current.clear(); bump(n => n + 1); redraw(); };

  useEffect(() => {
    const key = e => {
      if (e.target.tagName === 'TEXTAREA' || e.target.tagName === 'INPUT') return;
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') { e.preventDefault(); if (e.shiftKey) redo(); else undo(); }
      else if (e.key === ' ' && e.type === 'keydown') { e.preventDefault(); setPeek(true); }
      else if (e.key === 'Escape') onClose?.();
    };
    const keyUp = e => { if (e.key === ' ') setPeek(false); };
    window.addEventListener('keydown', key); window.addEventListener('keyup', keyUp);
    return () => { window.removeEventListener('keydown', key); window.removeEventListener('keyup', keyUp); };
  }, [undo, redo, onClose]);

  async function exportMask() {
    const { w, h } = maskBlobSize(img.naturalWidth, img.naturalHeight);
    const c = document.createElement('canvas'); c.width = w; c.height = h;
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#000'; ctx.fillRect(0, 0, w, h);
    const s = w / img.naturalWidth;
    for (const st of history.current.strokes()) drawStrokes(ctx, [{ ...st, erase: false }], s, st.erase ? '#000' : '#fff');
    return new Promise(r => c.toBlob(r, 'image/png'));
  }

  async function run() {
    setError(null);
    if (!history.current.strokes().length) { setError('Paint over the part to change first.'); return; }
    if (!prompt.trim()) { setError('Say what the painted part should become.'); return; }
    try {
      const form = new FormData();
      form.append('mask', await exportMask(), 'mask.png');
      form.append('file', current);
      form.append('prompt', prompt.trim());
      if (negative.trim()) form.append('negative', negative.trim());
      form.append('strength', String(strength));
      if (providerId) form.append('providerId', providerId);
      const { jobId } = await json('/api/media/inpaint', { method: 'POST', body: form });
      setJob({ id: jobId, status: 'queued', progress: 0, stage: 'queued' });
    } catch (e) { setError(e.message); }
  }

  useEffect(() => {
    if (!job || ['done', 'failed', 'cancelled'].includes(job.status)) return undefined;
    const t = setInterval(async () => {
      try {
        const { job: j } = await json(`/api/media/jobs/${job.id}`);
        setJob(j);
        if (j.status === 'done') {
          history.current = createStrokeHistory(); bump(n => n + 1);
          setCurrent(j.output.file); setMode('compare'); onResult?.(j.output.file);
        } else if (j.status === 'failed' || j.status === 'cancelled') setError(j.error || j.status);
      } catch (e) { setError(e.message); }
    }, 2000);
    return () => clearInterval(t);
  }, [job, onResult]);

  const busy = job && !['done', 'failed', 'cancelled'].includes(job.status);
  const showBefore = mode === 'compare' && parentImg;

  return (
    <div style={{ position: 'fixed', inset: 0, background: 'rgba(5,5,10,0.94)', zIndex: 1000, display: 'flex', flexDirection: 'column', padding: 16, gap: 10 }}>
      <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
        <strong style={{ color: '#ddd', fontSize: 13 }}>Edit region: {current}</strong>
        <span style={{ flex: 1 }} />
        <button style={btn(mode === 'paint')} onClick={() => setMode('paint')}>Paint mask</button>
        <button style={btn(mode === 'compare')} disabled={!parent} onClick={() => setMode('compare')} title={parent ? 'Drag across to compare; hold Space to see the previous version' : 'No earlier version yet'}>Before / after</button>
        <button style={box} onClick={onClose}>Close</button>
      </div>

      {mode === 'paint' && (
        <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', fontSize: 12, color: '#aaa' }}>
          <button style={btn(!erase)} onClick={() => setErase(false)}>Brush</button>
          <button style={btn(erase)} onClick={() => setErase(true)}>Eraser</button>
          <label>Size <input type="range" min={4} max={200} value={brush} onChange={e => setBrush(Number(e.target.value))} /> {brush}px</label>
          <button style={box} onClick={undo} disabled={!history.current.canUndo()} title="Ctrl+Z">Undo</button>
          <button style={box} onClick={redo} disabled={!history.current.canRedo()} title="Ctrl+Shift+Z">Redo</button>
          <button style={box} onClick={clear}>Clear</button>
        </div>
      )}

      <div ref={wrapRef} style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', minHeight: 0 }}>
        {!img && <div style={{ color: '#777', fontSize: 12 }}>Loading the picture…</div>}
        {img && (
          <div style={{ position: 'relative', width: shownW, height: shownH, cursor: mode === 'paint' ? 'crosshair' : 'ew-resize', touchAction: 'none' }}
            onPointerMove={mode === 'compare' ? e => setSplit(splitClip(e.clientX - e.currentTarget.getBoundingClientRect().left, shownW)) : undefined}>
            <img src={img.src} alt="" draggable={false} style={{ position: 'absolute', inset: 0, width: '100%', height: '100%' }} />
            {showBefore && (
              <img src={parentImg.src} alt="before" draggable={false} style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', clipPath: peek ? 'none' : `inset(0 ${(1 - split) * 100}% 0 0)` }} />
            )}
            {showBefore && !peek && <div style={{ position: 'absolute', top: 0, bottom: 0, left: `${split * 100}%`, width: 2, background: '#fff', opacity: 0.8, pointerEvents: 'none' }} />}
            {showBefore && <div style={{ position: 'absolute', top: 6, left: 8, fontSize: 11, color: '#fff', textShadow: '0 0 3px #000' }}>before</div>}
            {showBefore && <div style={{ position: 'absolute', top: 6, right: 8, fontSize: 11, color: '#fff', textShadow: '0 0 3px #000' }}>after</div>}
            <canvas ref={maskRef} width={shownW} height={shownH} onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerLeave={up}
              style={{ position: 'absolute', inset: 0, opacity: mode === 'paint' ? 0.45 : 0, pointerEvents: mode === 'paint' ? 'auto' : 'none' }} />
          </div>
        )}
      </div>

      {versions.chain.length > 1 && (
        <div style={{ display: 'flex', gap: 6, alignItems: 'center', overflowX: 'auto', fontSize: 11, color: '#888' }}>
          Versions:
          {versions.chain.map((v, i) => (
            <button key={v.file} style={btn(v.file === current)} onClick={() => setCurrent(v.file)} title={v.prompt || 'original'}>{i === 0 ? 'original' : `pass ${i}`}</button>
          ))}
          {parent && <button style={box} onClick={() => setCurrent(parent)} title="Go back to the previous version (nothing is deleted)">Undo pass</button>}
        </div>
      )}

      {mode === 'paint' && (
        <div style={{ display: 'flex', gap: 8, alignItems: 'flex-start', flexWrap: 'wrap' }}>
          <textarea value={prompt} onChange={e => setPrompt(e.target.value)} placeholder="What should the painted part become?" rows={2} style={{ ...box, flex: '2 1 320px', resize: 'vertical' }} />
          <textarea value={negative} onChange={e => setNegative(e.target.value)} placeholder="Avoid (optional)" rows={2} style={{ ...box, flex: '1 1 180px', resize: 'vertical' }} />
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6, fontSize: 12, color: '#aaa' }}>
            <select value={providerId} onChange={e => setProviderId(e.target.value)} style={box}>
              {providers.length === 0 && <option value="">No inpaint provider is set up</option>}
              {providers.map(p => <option key={p.id} value={p.id} disabled={!p.ready}>{p.id} ({p.type}){p.ready ? '' : ` — ${p.why}`}</option>)}
            </select>
            <label>Strength <input type="range" min={0.3} max={1} step={0.05} value={strength} onChange={e => setStrength(Number(e.target.value))} /> {strength.toFixed(2)}</label>
          </div>
          <button onClick={run} disabled={busy || !providerId} style={{ ...btn(true), padding: '10px 22px', fontWeight: 600, opacity: busy || !providerId ? 0.5 : 1 }}>{busy ? 'Repainting…' : 'Run'}</button>
        </div>
      )}

      {busy && (
        <div style={{ fontSize: 12, color: '#aaa' }}>
          {job.stage || job.status} <div style={{ height: 4, background: '#222', borderRadius: 2, marginTop: 4 }}><div style={{ width: `${Math.round((job.progress || 0) * 100)}%`, height: '100%', background: '#a78bfa', borderRadius: 2 }} /></div>
        </div>
      )}
      {error && <div style={{ color: '#ef4444', fontSize: 12 }}>{error}</div>}
    </div>
  );
}
