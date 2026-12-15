import React, { useState, useEffect, useCallback } from 'react';
import InpaintCanvas from './media/InpaintCanvas.jsx';
import TimelineTab from './media/TimelineTab.jsx';

// Media tools: the low-level engines (Sharp, ffmpeg, speech, listening, OCR), the Edit-Rebuild
// pipeline, and the machines the media work runs on. Anything that MAKES a thing from an idea
// (films, looks, music, worlds, games, episodes, chains) lives in the Creation panel, not here.

const TABS = [
  ['images', 'Images', '#a78bfa'],
  ['video', 'Video', '#f59e0b'],
  ['timeline', 'Timeline', '#22d3ee'],
  ['tts', 'Speak', '#10b981'],
  ['stt', 'Listen', '#6366f1'],
  ['ocr', 'Read text', '#ec4899'],
  ['rebuild', 'Edit-Rebuild', '#f97316'],
  ['machines', 'Machines', '#38bdf8'],
];

const inputStyle = { background: '#0a0a0f', border: '1px solid #333', borderRadius: 6, padding: '6px 9px', color: '#ccc', fontSize: 12, minWidth: 0 };
const note = { fontSize: 11, color: '#777', lineHeight: 1.6 };
const JSON_LIMIT_KB = 700; // the server's JSON body limit is 1 MB; base64 adds a third

// /media, /video and /tts are not proxied by the dev client; the shelf route under /api is.
const KIND_BY_EXT = { png: 'image', jpg: 'image', jpeg: 'image', webp: 'image', gif: 'image', svg: 'image', mp4: 'video', webm: 'video', mov: 'video', mp3: 'audio', wav: 'audio', ogg: 'audio', flac: 'audio' };
function fileName(url) { return String(url || '').split('/').pop(); }
function viewUrl(url) {
  const name = fileName(url);
  const kind = KIND_BY_EXT[name.split('.').pop().toLowerCase()];
  const fromTts = String(url).startsWith('/tts/');
  if (!kind || (kind === 'audio' && !fromTts)) return `http://127.0.0.1:8787${url}`; // not on the shelf (e.g. audio cut from a video)
  return `/api/hermes/artifacts/media?kind=${kind}&id=${encodeURIComponent(name)}`;
}

async function getJson(url) {
  const r = await fetch(url);
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
  return d;
}

function useLoad(url, deps = []) {
  const [s, set] = useState({ data: null, error: null, loading: true });
  const load = useCallback(() => {
    if (!url) return;
    set(p => ({ ...p, loading: true }));
    getJson(url).then(data => set({ data, error: null, loading: false }))
      .catch(e => set(p => ({ data: p.data, error: e.message, loading: false })));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [url, ...deps]);
  useEffect(() => { load(); }, [load]);
  return { ...s, reload: load };
}

function Spinner({ text }) {
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, color: '#888' }}>
      <span style={{ width: 12, height: 12, border: '2px solid #333', borderTopColor: '#a78bfa', borderRadius: '50%', display: 'inline-block', animation: 'mpspin 0.8s linear infinite' }} />
      {text}
      <style>{'@keyframes mpspin { to { transform: rotate(360deg); } }'}</style>
    </div>
  );
}

function StatusDot({ ok }) {
  return <span style={{ display: 'inline-block', width: 8, height: 8, borderRadius: '50%', background: ok ? '#22c55e' : '#555', marginRight: 6 }} />;
}

function Card({ title, children, right }) {
  return (
    <div style={{ background: '#111118', borderRadius: 12, padding: 16, border: '1px solid #222', marginBottom: 12 }}>
      {title && (
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 }}>
          <div style={{ fontSize: 13, fontWeight: 600, color: '#e0e0e8' }}>{title}</div>{right}
        </div>
      )}
      {children}
    </div>
  );
}

function Loaded({ s, what, slow }) {
  if (s.loading && !s.data) return <Spinner text={`Checking ${what}…${slow ? ' (about 10 s: the server starts PowerShell to look)' : ''}`} />;
  if (s.error) return <div style={{ color: '#ef4444', fontSize: 12 }}>Could not read {what}: {s.error}</div>;
  return null;
}

function Field({ label, children, hint }) {
  return (
    <label style={{ display: 'flex', flexDirection: 'column', gap: 3, fontSize: 11, color: '#999', minWidth: 90 }}>
      {label}{children}{hint && <span style={{ color: '#555' }}>{hint}</span>}
    </label>
  );
}

// One operation = a list of fields. Each field: [name, label, type, default, extra]
function OpFields({ fields, values, set }) {
  if (!fields.length) return <div style={note}>No options for this operation.</div>;
  return (
    <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'flex-end' }}>
      {fields.map(([name, label, type, , extra = {}]) => {
        const v = values[name] ?? '';
        if (type === 'select') {
          return (
            <Field key={name} label={label} hint={extra.hint}>
              <select value={v} onChange={e => set(name, e.target.value)} style={inputStyle}>
                {extra.options.map(o => <option key={o} value={o}>{o || '(default)'}</option>)}
              </select>
            </Field>
          );
        }
        if (type === 'check') {
          return (
            <label key={name} style={{ fontSize: 12, color: '#bbb', display: 'flex', alignItems: 'center', gap: 4, paddingBottom: 6 }}>
              <input type="checkbox" checked={!!values[name]} onChange={e => set(name, e.target.checked)} /> {label}
            </label>
          );
        }
        return (
          <Field key={name} label={label} hint={extra.hint}>
            <input type={type === 'color' ? 'text' : type} value={v} placeholder={extra.placeholder || ''}
              min={extra.min} max={extra.max} step={extra.step}
              onChange={e => set(name, e.target.value)} style={{ ...inputStyle, width: extra.wide ? 260 : 110 }} />
          </Field>
        );
      })}
    </div>
  );
}

const defaults = fields => Object.fromEntries(fields.map(([n, , , d]) => [n, d]));

function MediaView({ url, kind }) {
  if (!url) return null;
  const src = viewUrl(url);
  const name = fileName(url);
  const ext = name.split('.').pop().toLowerCase();
  const k = kind || KIND_BY_EXT[ext];
  return (
    <div style={{ marginBottom: 8 }}>
      {k === 'image' && <img src={src} alt={name} style={{ maxWidth: '100%', borderRadius: 8 }} />}
      {k === 'video' && <video src={src} controls style={{ maxWidth: '100%', borderRadius: 8 }} />}
      {k === 'audio' && <audio src={src} controls style={{ width: '100%' }} />}
      <div style={{ fontSize: 11, color: '#666', marginTop: 4 }}>
        <a href={src} target="_blank" rel="noreferrer" style={{ color: '#a78bfa' }}>{name}</a>
      </div>
    </div>
  );
}

function ResultCard({ result }) {
  if (!result) return null;
  if (result.error) return <Card title="Result"><div style={{ color: '#ef4444', fontSize: 12 }}>{result.error}</div></Card>;
  const extra = { ...result };
  delete extra.path;
  return (
    <Card title="Result">
      {result.url && <MediaView url={result.url} />}
      {Array.isArray(result.frames) && (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 8 }}>
          {result.frames.map(f => <img key={f.url} src={viewUrl(f.url)} alt={`frame ${f.frame}`} style={{ height: 90, borderRadius: 4 }} />)}
        </div>
      )}
      <pre style={{ fontSize: 11, color: '#888', whiteSpace: 'pre-wrap', margin: 0, maxHeight: 220, overflow: 'auto' }}>{JSON.stringify(extra, null, 2)}</pre>
    </Card>
  );
}

function RecentFiles({ url, color, onEdit, reloadKey }) {
  const s = useLoad(url, [reloadKey]);
  const files = s.data?.files || [];
  return (
    <Card title={`Recent outputs${files.length ? ` (${files.length})` : ''}`} right={<button onClick={s.reload} style={{ ...inputStyle, cursor: 'pointer' }}>Refresh</button>}>
      <Loaded s={s} what="recent outputs" />
      {s.data && files.length === 0 && <div style={note}>Nothing made with this tool yet.</div>}
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
        {files.slice(0, 24).map(f => (
          <span key={f.name} style={{ display: 'inline-flex', gap: 2 }}>
            <a href={f.url ? viewUrl(f.url) : undefined} target="_blank" rel="noreferrer"
              style={{ fontSize: 10, color, background: `${color}15`, padding: '3px 8px', borderRadius: 4, textDecoration: 'none' }}>{f.name}</a>
            {onEdit && /\.(png|jpe?g|webp)$/i.test(f.name) && (
              <button onClick={() => onEdit(f.name)} title="Paint over part of this picture and repaint just that part"
                style={{ fontSize: 10, color, background: `${color}25`, border: 'none', padding: '3px 6px', borderRadius: 4, cursor: 'pointer' }}>Edit region</button>
            )}
          </span>
        ))}
      </div>
    </Card>
  );
}

function RunButton({ busy, disabled, onClick, color, label, busyLabel }) {
  return (
    <button onClick={onClick} disabled={busy || disabled} style={{
      padding: '7px 18px', borderRadius: 6, border: 'none', cursor: 'pointer', fontSize: 12, fontWeight: 600,
      background: color, color: '#fff', opacity: busy || disabled ? 0.4 : 1,
    }}>{busy ? (busyLabel || 'Working…') : label}</button>
  );
}

function OpPicker({ ops, op, setOp, color }) {
  return (
    <div style={{ display: 'flex', gap: 6, marginBottom: 12, flexWrap: 'wrap' }}>
      {Object.entries(ops).map(([k, o]) => (
        <button key={k} onClick={() => setOp(k)} title={o.about} style={{
          padding: '4px 10px', borderRadius: 6, border: '1px solid #333', fontSize: 11, cursor: 'pointer',
          background: op === k ? `${color}30` : '#0a0a0f', color: op === k ? color : '#888',
        }}>{o.label}</button>
      ))}
    </div>
  );
}

const fileToBase64 = file => new Promise((resolve, reject) => {
  const r = new FileReader();
  r.onload = () => resolve(String(r.result).replace(/^data:[^;]+;base64,/, ''));
  r.onerror = () => reject(new Error('could not read the file'));
  r.readAsDataURL(file);
});

async function postForm(url, form) {
  const r = await fetch(url, { method: 'POST', body: form });
  const d = await r.json().catch(() => ({ error: `HTTP ${r.status} (not JSON)` }));
  if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
  return d;
}
async function postJson(url, body) {
  const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const d = await r.json().catch(() => ({ error: r.status === 413 ? 'too large for the server (1 MB JSON limit)' : `HTTP ${r.status}` }));
  if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
  return d;
}

// ── Images (Sharp) ─────────────────────────────────────────────
const IMAGE_OPS = {
  info: { label: 'Info', about: 'Size, format and colour details', fields: [] },
  resize: { label: 'Resize', fields: [['width', 'Width (px)', 'number', '800', { min: 1, max: 8192 }], ['height', 'Height (px)', 'number', '', { min: 1, max: 8192, hint: 'leave empty to keep the shape' }], ['fit', 'Fit', 'select', 'inside', { options: ['inside', 'cover', 'contain', 'fill', 'outside'] }]] },
  crop: { label: 'Crop', fields: [['left', 'Left', 'number', '0', { min: 0 }], ['top', 'Top', 'number', '0', { min: 0 }], ['width', 'Width', 'number', '400', { min: 1 }], ['height', 'Height', 'number', '400', { min: 1 }]] },
  convert: { label: 'Convert', fields: [['format', 'Format', 'select', 'webp', { options: ['png', 'jpeg', 'webp', 'avif', 'tiff'] }], ['quality', 'Quality (1–100)', 'number', '80', { min: 1, max: 100 }]] },
  effects: { label: 'Effects', fields: [['rotate', 'Rotate (°)', 'number', '', { step: 90 }], ['blur', 'Blur', 'number', '', { min: 0.3, step: 0.5 }], ['sharpen', 'Sharpen', 'number', '', { min: 0, step: 0.5 }], ['gamma', 'Gamma (1–3)', 'number', '', { min: 1, max: 3, step: 0.1 }], ['tint', 'Tint', 'color', '', { placeholder: '#ff8800' }], ['grayscale', 'Greyscale', 'check', false], ['negate', 'Negative', 'check', false], ['flip', 'Flip up-down', 'check', false], ['flop', 'Mirror', 'check', false], ['normalize', 'Normalise contrast', 'check', false]] },
  watermark: { label: 'Watermark', fields: [['text', 'Text', 'text', 'CHANDRA', { wide: true }], ['fontSize', 'Font size', 'number', '', { min: 8, hint: 'empty = 1/20 of the width' }], ['color', 'Colour', 'color', 'rgba(255,255,255,0.35)'], ['position', 'Position', 'select', 'bottom-right', { options: ['bottom-right', 'bottom-left', 'top-left', 'top-right', 'center'] }]] },
  thumbnail: { label: 'Thumbnail', about: 'Square crop', fields: [['size', 'Size (px)', 'number', '256', { min: 16, max: 2048 }]] },
  upscale: { label: 'Upscale', about: 'Lanczos resampling, not an AI upscaler', fields: [['scale', 'Scale (1–4)', 'number', '2', { min: 1, max: 4, step: 0.5 }]] },
  create: { label: 'Blank canvas', noFile: true, fields: [['width', 'Width', 'number', '1024', { min: 1, max: 4096 }], ['height', 'Height', 'number', '1024', { min: 1, max: 4096 }], ['color', 'Colour', 'color', '#000000']] },
  composite: { label: 'Composite', about: 'Lay one picture on another', two: true, fields: [['top', 'Overlay top (px)', 'number', '0', { min: 0 }], ['left', 'Overlay left (px)', 'number', '0', { min: 0 }]] },
};

function ImagesTab() {
  const [op, setOp] = useState('resize');
  const [editFile, setEditFile] = useState(null);   // a picture open in the inpaint canvas
  const [edited, setEdited] = useState(0);
  const [vals, setVals] = useState(() => defaults(IMAGE_OPS.resize.fields));
  const [file, setFile] = useState(null);
  const [file2, setFile2] = useState(null);
  const [result, setResult] = useState(null);
  const [busy, setBusy] = useState(false);
  const spec = IMAGE_OPS[op];

  const pick = k => { setOp(k); setVals(defaults(IMAGE_OPS[k].fields)); setResult(null); };
  const set = (k, v) => setVals(p => ({ ...p, [k]: v }));

  const run = async () => {
    setBusy(true); setResult(null);
    try {
      let d;
      if (spec.noFile) {
        d = await postJson('/api/media/create', { width: Number(vals.width), height: Number(vals.height), color: vals.color });
      } else if (spec.two) {
        if (file.size / 1024 + file2.size / 1024 > JSON_LIMIT_KB) throw new Error(`The two pictures together must be under ${JSON_LIMIT_KB} KB (they travel as text in one request).`);
        d = await postJson('/api/media/composite', {
          base: await fileToBase64(file),
          overlays: [{ input: await fileToBase64(file2), top: Number(vals.top) || 0, left: Number(vals.left) || 0 }],
        });
      } else {
        const fd = new FormData();
        fd.append('image', file); // the routes read the upload from the field named "image"
        for (const [k, v] of Object.entries(vals)) {
          if (v === '' || v === false || v == null) continue;
          fd.append(k, v === true ? 'true' : String(v));
        }
        d = await postForm(`/api/media/${op}`, fd);
      }
      setResult(d);
    } catch (e) { setResult({ error: e.message }); }
    setBusy(false);
  };

  const ready = spec.noFile || (file && (!spec.two || file2));
  return (
    <>
      <Card title="Image tools (Sharp, on this PC)">
        <OpPicker ops={IMAGE_OPS} op={op} setOp={pick} color="#a78bfa" />
        {spec.about && <div style={{ ...note, marginBottom: 8 }}>{spec.about}.</div>}
        {!spec.noFile && (
          <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', marginBottom: 10 }}>
            <Field label={spec.two ? 'Base picture' : 'Picture'}><input type="file" accept="image/*" onChange={e => setFile(e.target.files[0] || null)} style={{ fontSize: 11, color: '#888' }} /></Field>
            {spec.two && <Field label="Picture to lay on top"><input type="file" accept="image/*" onChange={e => setFile2(e.target.files[0] || null)} style={{ fontSize: 11, color: '#888' }} /></Field>}
          </div>
        )}
        <OpFields fields={spec.fields} values={vals} set={set} />
        <div style={{ marginTop: 12 }}><RunButton busy={busy} disabled={!ready} onClick={run} color="#a78bfa" label="Run" /></div>
        <div style={{ ...note, marginTop: 8 }}>Results are saved to the media folder and appear in the Library shelf.</div>
      </Card>
      <ResultCard result={result} />
      <RecentFiles url="/api/media/outputs?limit=24" color="#a78bfa" onEdit={setEditFile} reloadKey={edited} />
      {editFile && <InpaintCanvas key={editFile} file={editFile} onClose={() => setEditFile(null)} onResult={() => setEdited(n => n + 1)} />}
    </>
  );
}

// ── Video (ffmpeg) ─────────────────────────────────────────────
const VIDEO_FORMATS = ['mp4', 'webm', 'mov', 'mkv'];
const VIDEO_OPS = {
  info: { label: 'Info', fields: [] },
  thumbnail: { label: 'Thumbnail', fields: [['time', 'At time', 'text', '00:00:01', { hint: 'hh:mm:ss or seconds' }]] },
  trim: { label: 'Trim', fields: [['start', 'Start', 'text', '0', { hint: 'seconds or hh:mm:ss' }], ['end', 'End', 'text', ''], ['duration', 'or length', 'text', ''], ['format', 'Format', 'select', 'mp4', { options: VIDEO_FORMATS }]] },
  resize: { label: 'Resize', fields: [['width', 'Width', 'number', '1280', { min: 16, max: 7680 }], ['height', 'Height', 'number', '', { hint: 'empty = keep shape' }], ['format', 'Format', 'select', 'mp4', { options: VIDEO_FORMATS }]] },
  convert: { label: 'Convert', fields: [['format', 'Format', 'select', 'webm', { options: VIDEO_FORMATS }]] },
  'extract-audio': { label: 'Extract audio', fields: [['format', 'Format', 'select', 'mp3', { options: ['mp3', 'wav', 'aac', 'ogg', 'flac'] }]] },
  gif: { label: 'GIF', fields: [['width', 'Width', 'number', '480', { min: 16 }], ['fps', 'Frames/s', 'number', '10', { min: 1, max: 30 }], ['start', 'Start', 'text', ''], ['duration', 'Length (s)', 'text', '5']] },
  frames: { label: 'Frames', about: 'Still pictures spread evenly through the clip', fields: [['count', 'How many (≤ 30)', 'number', '5', { min: 1, max: 30 }]] },
  'overlay-text': { label: 'Text on video', fields: [['text', 'Text', 'text', 'Hello', { wide: true }], ['fontSize', 'Font size', 'number', '48', { min: 8 }], ['color', 'Colour', 'color', 'white'], ['x', 'x', 'text', '', { placeholder: '(w-text_w)/2' }], ['y', 'y', 'text', '', { placeholder: 'h-th-40' }], ['format', 'Format', 'select', 'mp4', { options: VIDEO_FORMATS }]] },
  concat: { label: 'Join clips', about: 'Join 2–10 clips end to end, in the order picked', many: true, fields: [['format', 'Format', 'select', 'mp4', { options: VIDEO_FORMATS }]] },
};

function VideoTab() {
  const [op, setOp] = useState('info');
  const [vals, setVals] = useState({});
  const [files, setFiles] = useState([]);
  const [result, setResult] = useState(null);
  const [busy, setBusy] = useState(false);
  const spec = VIDEO_OPS[op];

  const pick = k => { setOp(k); setVals(defaults(VIDEO_OPS[k].fields)); setResult(null); };
  const set = (k, v) => setVals(p => ({ ...p, [k]: v }));

  const run = async () => {
    setBusy(true); setResult(null);
    try {
      const fd = new FormData();
      if (spec.many) files.forEach(f => fd.append('files', f));
      else fd.append('file', files[0]);
      for (const [k, v] of Object.entries(vals)) if (v !== '' && v != null) fd.append(k, String(v));
      setResult(await postForm(`/api/video/${op}`, fd));
    } catch (e) { setResult({ error: e.message }); }
    setBusy(false);
  };

  const ready = spec.many ? files.length >= 2 && files.length <= 10 : files.length >= 1;
  return (
    <>
      <Card title="Video tools (ffmpeg, on this PC)">
        <OpPicker ops={VIDEO_OPS} op={op} setOp={pick} color="#f59e0b" />
        {spec.about && <div style={{ ...note, marginBottom: 8 }}>{spec.about}.</div>}
        <div style={{ marginBottom: 10 }}>
          <Field label={spec.many ? 'Clips (choose 2–10)' : 'Clip'}>
            <input type="file" accept="video/*,audio/*" multiple={!!spec.many} onChange={e => setFiles([...e.target.files])} style={{ fontSize: 11, color: '#888' }} />
          </Field>
          {spec.many && files.length > 0 && <div style={note}>{files.length} picked{files.length > 10 ? ' — at most 10' : ''}: {files.map(f => f.name).join(', ')}</div>}
        </div>
        <OpFields fields={spec.fields} values={vals} set={set} />
        <div style={{ marginTop: 12 }}><RunButton busy={busy} disabled={!ready} onClick={run} color="#f59e0b" label="Run" busyLabel="ffmpeg is working…" /></div>
        <div style={{ ...note, marginTop: 8 }}>Uploads up to 100 MB. Long clips can take minutes; the button stays busy until ffmpeg finishes.</div>
      </Card>
      <ResultCard result={result} />
      <RecentFiles url="/api/video/outputs?limit=24" color="#f59e0b" />
    </>
  );
}

// ── Speak (TTS) ────────────────────────────────────────────────
const ENGINE_KEY = { piper: 'piper', edgeTts: 'edge-tts', sapi: 'sapi' };

function TTSTab() {
  const status = useLoad('/api/tts/status');
  const [engine, setEngine] = useState('');
  const voices = useLoad(`/api/tts/voices${engine ? `?engine=${encodeURIComponent(engine)}` : ''}`, [engine]);
  const [text, setText] = useState('Hello from Chandra. Testing speech.');
  const [voice, setVoice] = useState('');
  const [rate, setRate] = useState('');
  const [result, setResult] = useState(null);
  const [busy, setBusy] = useState(false);

  const engines = status.data?.engines || {};
  const list = voices.data?.voices || [];
  const which = voices.data?.engine || engine || status.data?.primary;

  const speak = async () => {
    setBusy(true); setResult(null);
    try {
      const body = { text };
      if (engine) body.engine = engine;
      if (voice.trim()) body.voice = voice.trim();
      if (rate.trim()) body.rate = rate.trim();
      setResult(await postJson('/api/tts/speak', body));
    } catch (e) { setResult({ error: e.message }); }
    setBusy(false);
  };

  let whyEmpty = null;
  if (voices.data && list.length === 0) {
    whyEmpty = voices.data.error
      ? `The ${which} voice list failed: ${voices.data.error}.`
      : which === 'edge-tts'
        ? 'edge-tts reported 0 voices: the edge-tts program now prints its voice list as a table, and the server still reads the older "Name:" format, so nothing is picked up (a server fix is needed). Voices still work: type a name such as en-US-GuyNeural or en-GB-SoniaNeural below. edge-tts is an online Microsoft service.'
        : `The ${which} engine listed no voices.`;
  }

  return (
    <>
      <Card title="Speech engines on this PC">
        <Loaded s={status} what="the speech engines" slow />
        {status.data && (
          <>
            <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap' }}>
              {Object.entries(engines).map(([name, info]) => (
                <div key={name} style={{ fontSize: 12, color: info.available ? '#10b981' : '#555' }}>
                  <StatusDot ok={info.available} />{ENGINE_KEY[name] || name}
                  <span style={{ color: '#666' }}>{info.available ? ` · ${info.quality || ''}${info.offline === false ? ' · online' : info.offline ? ' · offline' : ''}` : ' · not installed'}</span>
                </div>
              ))}
            </div>
            <div style={{ ...note, marginTop: 8 }}>
              Used first: {status.data.primary || 'none'}. Films, the narrator and the home screen speak in Vaughn's cloned voices through
              VoiceStudio instead; this tool has no route to VoiceStudio, so those voices are not listed here.
            </div>
          </>
        )}
      </Card>
      <Card title="Speak">
        <textarea value={text} onChange={e => setText(e.target.value)} rows={3}
          style={{ ...inputStyle, width: '100%', resize: 'vertical', boxSizing: 'border-box' }} />
        <div style={{ display: 'flex', gap: 10, marginTop: 10, flexWrap: 'wrap', alignItems: 'flex-end' }}>
          <Field label="Engine">
            <select value={engine} onChange={e => { setEngine(e.target.value); setVoice(''); }} style={inputStyle}>
              <option value="">Automatic</option>
              {Object.entries(engines).filter(([, i]) => i.available).map(([n]) => <option key={n} value={ENGINE_KEY[n] || n}>{ENGINE_KEY[n] || n}</option>)}
            </select>
          </Field>
          <Field label={`Voice${list.length ? ` (${list.length})` : ''}`}>
            {list.length > 0 ? (
              <select value={voice} onChange={e => setVoice(e.target.value)} style={{ ...inputStyle, maxWidth: 260 }}>
                <option value="">Default voice</option>
                {list.map(v => <option key={v.id || v.name} value={v.id || v.name}>{v.name || v.id}{v.locale ? ` · ${v.locale}` : ''}{v.gender ? ` · ${v.gender}` : ''}</option>)}
              </select>
            ) : (
              <input value={voice} onChange={e => setVoice(e.target.value)} placeholder="default (or type a voice name)" style={{ ...inputStyle, width: 220 }} />
            )}
          </Field>
          <Field label="Rate" hint="edge-tts, e.g. +10%"><input value={rate} onChange={e => setRate(e.target.value)} style={{ ...inputStyle, width: 80 }} /></Field>
          <RunButton busy={busy} disabled={!text.trim()} onClick={speak} color="#10b981" label="Speak" busyLabel="Speaking…" />
        </div>
        {voices.loading && !voices.data && <div style={{ marginTop: 8 }}><Spinner text="Reading the voice list…" /></div>}
        {voices.error && <div style={{ color: '#ef4444', fontSize: 12, marginTop: 8 }}>Could not read voices: {voices.error}</div>}
        {whyEmpty && <div style={{ ...note, marginTop: 8, color: '#f59e0b' }}>{whyEmpty}</div>}
      </Card>
      <ResultCard result={result} />
      <RecentFiles url="/api/tts/outputs?limit=24" color="#10b981" />
    </>
  );
}

// ── Listen (STT) ───────────────────────────────────────────────
function STTTab() {
  const status = useLoad('/api/stt/status');
  const outputs = useLoad('/api/stt/outputs?limit=10');
  const [file, setFile] = useState(null);
  const [result, setResult] = useState(null);
  const [busy, setBusy] = useState(false);

  const transcribe = async () => {
    setBusy(true); setResult(null);
    try {
      const fd = new FormData();
      fd.append('audio', file);
      setResult(await postForm('/api/stt/transcribe', fd));
      outputs.reload();
    } catch (e) { setResult({ error: e.message }); }
    setBusy(false);
  };

  const engines = status.data?.engines || {};
  const primary = status.data?.primary;
  return (
    <>
      <Card title="Listening engines on this PC">
        <Loaded s={status} what="the listening engines" slow />
        {status.data && (
          <>
            <div style={{ display: 'flex', gap: 16 }}>
              {Object.entries(engines).map(([name, info]) => (
                <div key={name} style={{ fontSize: 12, color: info.available ? '#6366f1' : '#555' }}>
                  <StatusDot ok={info.available} />{name}{info.available ? '' : ' · not installed'}
                </div>
              ))}
            </div>
            {primary === 'sapi' && (
              <div style={{ ...note, marginTop: 8, color: '#f59e0b' }}>
                faster-whisper is not installed on this PC, so this tool uses Windows speech recognition, which reads normal speech
                badly (a clear narration came back as nonsense at 6 % confidence). Files attached on the home screen are
                transcribed on fraymus-home with Whisper instead.
              </div>
            )}
          </>
        )}
      </Card>
      <Card title="Transcribe a recording">
        <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
          <input type="file" accept="audio/*,.wav,.mp3,.ogg,.flac,.m4a,.webm" onChange={e => setFile(e.target.files[0] || null)} style={{ fontSize: 11, color: '#888', flex: 1 }} />
          <RunButton busy={busy} disabled={!file} onClick={transcribe} color="#6366f1" label="Transcribe" busyLabel="Listening…" />
        </div>
      </Card>
      {result && (
        <Card title="Transcript">
          {result.error && <div style={{ color: '#ef4444', fontSize: 12 }}>{result.error}</div>}
          {!result.error && (
            <>
              <div style={{ fontSize: 14, color: '#e0e0e8', lineHeight: 1.6, marginBottom: 8 }}>{result.transcript || '(nothing heard)'}</div>
              <div style={{ fontSize: 11, color: '#666' }}>
                Engine: {result.engine || '—'} · Confidence: {typeof result.confidence === 'number' ? `${(result.confidence * 100).toFixed(1)} %` : '—'}
                {typeof result.confidence === 'number' && result.confidence < 0.5 ? ' · low: treat this transcript as unreliable' : ''}
              </div>
            </>
          )}
        </Card>
      )}
      <Card title="Recent transcriptions">
        <Loaded s={outputs} what="recent transcriptions" />
        {outputs.data && (outputs.data.files || []).length === 0 && <div style={note}>None yet.</div>}
        {(outputs.data?.files || []).map(f => (
          <div key={f.name} style={{ fontSize: 12, padding: '4px 0', borderBottom: '1px solid #1a1a22', color: '#bbb' }}>
            “{f.transcript || '…'}” <span style={{ color: '#666' }}>· {f.engine} · {typeof f.confidence === 'number' ? `${Math.round(f.confidence * 100)} %` : ''}</span>
          </div>
        ))}
      </Card>
    </>
  );
}

// ── Read text (OCR) ────────────────────────────────────────────
function OCRTab() {
  const status = useLoad('/api/ocr/status');
  const outputs = useLoad('/api/ocr/outputs?limit=12');
  const [file, setFile] = useState(null);
  const [result, setResult] = useState(null);
  const [busy, setBusy] = useState(false);
  const [opened, setOpened] = useState(null);

  const recognize = async () => {
    setBusy(true); setResult(null);
    try {
      const fd = new FormData();
      fd.append('image', file);
      setResult(await postForm('/api/ocr/recognize', fd));
      outputs.reload();
    } catch (e) { setResult({ error: e.message }); }
    setBusy(false);
  };
  const open = name => getJson(`/api/ocr/result/${encodeURIComponent(name)}`).then(d => setOpened({ name, d })).catch(e => setOpened({ name, d: { error: e.message } }));

  const s = status.data;
  return (
    <>
      <Card title="Windows OCR">
        <Loaded s={status} what="OCR" />
        {s && (
          <div style={{ fontSize: 12, color: s.available ? '#ec4899' : '#555' }}>
            <StatusDot ok={s.available} />{s.available ? 'Ready' : 'Unavailable'}
            {Array.isArray(s.languages) && <span style={{ color: '#666' }}> · languages: {s.languages.join(', ')}</span>}
            {s.maxImageDimension && <span style={{ color: '#666' }}> · pictures up to {s.maxImageDimension} px</span>}
          </div>
        )}
      </Card>
      <Card title="Read the text in a picture">
        <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
          <input type="file" accept="image/png,image/jpeg,.png,.jpg,.jpeg" onChange={e => setFile(e.target.files[0] || null)} style={{ fontSize: 11, color: '#888', flex: 1 }} />
          <RunButton busy={busy} disabled={!file} onClick={recognize} color="#ec4899" label="Read text" busyLabel="Reading…" />
        </div>
        <div style={{ ...note, marginTop: 6 }}>PNG or JPEG only.</div>
      </Card>
      {result && (
        <Card title="Text found">
          {result.error && <div style={{ color: '#ef4444', fontSize: 12 }}>{result.error}</div>}
          {!result.error && (
            <>
              <div style={{ fontSize: 13, color: '#e0e0e8', lineHeight: 1.6, whiteSpace: 'pre-wrap', background: '#0a0a0f', padding: 12, borderRadius: 6, marginBottom: 8 }}>{result.text || '(no text found)'}</div>
              <div style={{ fontSize: 11, color: '#666' }}>Words: {result.wordCount ?? '—'} · Lines: {Array.isArray(result.lines) ? result.lines.length : '—'}{result.width ? ` · ${result.width}×${result.height}` : ''}</div>
            </>
          )}
        </Card>
      )}
      <Card title="Earlier results">
        <Loaded s={outputs} what="earlier results" />
        {outputs.data && (outputs.data.files || []).length === 0 && <div style={note}>None yet.</div>}
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
          {(outputs.data?.files || []).map(f => {
            const name = typeof f === 'string' ? f : f.name;
            return <button key={name} onClick={() => open(name)} style={{ fontSize: 10, color: '#ec4899', background: '#ec489915', padding: '3px 8px', borderRadius: 4, border: 'none', cursor: 'pointer' }}>{name}</button>;
          })}
        </div>
        {opened && (
          <div style={{ marginTop: 10 }}>
            {opened.d.error ? <div style={{ color: '#ef4444', fontSize: 12 }}>{opened.d.error}</div>
              : <div style={{ fontSize: 12, color: '#ccc', whiteSpace: 'pre-wrap', background: '#0a0a0f', padding: 10, borderRadius: 6 }}>{opened.d.text || JSON.stringify(opened.d, null, 2)}</div>}
          </div>
        )}
      </Card>
    </>
  );
}

// ── Edit-Rebuild pipeline ──────────────────────────────────────
function RebuildTab() {
  const status = useLoad('/api/media/edit-rebuild/status');
  const list = useLoad('/api/media/edit-rebuild/list?limit=20');
  const [file, setFile] = useState(null);
  const [product, setProduct] = useState('');
  const [instruction, setInstruction] = useState('');
  const [threshold, setThreshold] = useState('0.3');
  const [result, setResult] = useState(null);
  const [busy, setBusy] = useState(null);

  const tooBig = file && file.size / 1024 > JSON_LIMIT_KB;
  const go = async (mode) => {
    setBusy(mode); setResult(null);
    try {
      const video = await fileToBase64(file);
      const d = mode === 'detect'
        ? await postJson('/api/media/edit-rebuild/detect', { video, threshold })
        : await postJson('/api/media/edit-rebuild', { video, productDescription: product, instruction, threshold });
      setResult(d);
      list.reload();
    } catch (e) { setResult({ error: e.message }); }
    setBusy(null);
  };

  const stages = status.data?.stages || {};
  return (
    <>
      <Card title="Edit-Rebuild: rebuild a video edit around your own product">
        <div style={{ ...note, marginBottom: 10 }}>
          Five steps: find the cuts (ffmpeg) → plan each shot (local model) → place the product (ComfyUI) → animate
          (image-to-video, else a Ken Burns pan) → join (ffmpeg). A step that is not ready falls back as shown.
        </div>
        <Loaded s={status} what="the pipeline" />
        {Object.entries(stages).map(([k, st]) => (
          <div key={k} style={{ fontSize: 12, color: '#bbb', padding: '2px 0' }}>
            <StatusDot ok={st.ready} />{k.replace('_', ' ')} <span style={{ color: '#666' }}>· {st.engine} · {st.note}</span>
          </div>
        ))}
      </Card>
      <Card title="Run">
        <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'flex-end' }}>
          <Field label="Source video"><input type="file" accept="video/*" onChange={e => setFile(e.target.files[0] || null)} style={{ fontSize: 11, color: '#888' }} /></Field>
          <Field label="Product" hint="what to put in the shots"><input value={product} onChange={e => setProduct(e.target.value)} style={{ ...inputStyle, width: 220 }} /></Field>
          <Field label="Instruction" hint="optional"><input value={instruction} onChange={e => setInstruction(e.target.value)} style={{ ...inputStyle, width: 220 }} /></Field>
          <Field label="Cut sensitivity" hint="0.1–0.9, lower finds more cuts"><input type="number" min={0.05} max={0.95} step={0.05} value={threshold} onChange={e => setThreshold(e.target.value)} style={{ ...inputStyle, width: 80 }} /></Field>
        </div>
        {tooBig && <div style={{ color: '#ef4444', fontSize: 12, marginTop: 8 }}>This video is {Math.round(file.size / 1024)} KB. The pipeline takes the video as text inside one request, and the server accepts at most 1 MB of it, so the file must be under {JSON_LIMIT_KB} KB.</div>}
        <div style={{ display: 'flex', gap: 8, marginTop: 12 }}>
          <RunButton busy={busy === 'detect'} disabled={!file || tooBig || !!busy} onClick={() => go('detect')} color="#374151" label="Find cuts only" busyLabel="Finding cuts…" />
          <RunButton busy={busy === 'full'} disabled={!file || tooBig || !product.trim() || !!busy} onClick={() => go('full')} color="#f97316" label="Rebuild" busyLabel="Rebuilding (minutes)…" />
        </div>
      </Card>
      <ResultCard result={result} />
      <Card title="Finished rebuilds">
        <Loaded s={list} what="finished rebuilds" />
        {list.data && (list.data.rebuilds || []).length === 0 && <div style={note}>None yet.</div>}
        {(list.data?.rebuilds || []).map((r, i) => (
          <div key={r.id || i} style={{ fontSize: 12, color: '#bbb', padding: '4px 0' }}>
            {r.url ? <MediaView url={r.url} /> : <pre style={{ fontSize: 11, color: '#888', margin: 0 }}>{JSON.stringify(r, null, 2)}</pre>}
          </div>
        ))}
      </Card>
    </>
  );
}

// ── Machines ───────────────────────────────────────────────────
const ago = ms => {
  if (!ms) return '—';
  const s = Math.round((Date.now() - ms) / 1000);
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} d ago`;
};
const mb = (v, total) => (v == null ? '—' : total && v > total * 4 ? 'bad reading' : `${Math.round(v).toLocaleString()} MB`);
const hours = s => (s >= 3600 ? `${(s / 3600).toFixed(1)} h` : `${Math.round(s / 60)} min`);

function MachinesTab() {
  const gpu = useLoad('/api/media/gpu');
  const studio = useLoad('/api/studio');
  const comfy = useLoad('/api/media/comfyui/status');
  const workers = useLoad('/api/studio/workers');
  const ledger = useLoad('/api/card-ledger?by=machine&days=1');
  const refresh = () => [gpu, studio, comfy, workers, ledger].forEach(s => s.reload());

  const g = gpu.data;
  const st = studio.data;
  return (
    <>
      <div style={{ display: 'flex', justifyContent: 'flex-end', marginBottom: 8 }}>
        <button onClick={refresh} style={{ ...inputStyle, cursor: 'pointer' }}>Refresh all</button>
      </div>

      <Card title="This PC's graphics card (GPU lease)">
        <Loaded s={gpu} what="the GPU lease" />
        {g && (
          <>
            <div style={{ fontSize: 13, color: '#e0e0e8' }}>
              {g.holder ? <>Held by <b>{g.holder.owner || g.holder}</b>{g.holder.purpose ? ` for ${g.holder.purpose}` : ''}</> : <>Not leased — {g.owner === 'ollama' ? 'the language models have it' : `owner: ${g.owner}`}</>}
            </div>
            {g.vram && <div style={{ fontSize: 12, color: '#aaa', marginTop: 4 }}>Memory {mb(g.vram.usedMB, g.vram.totalMB)} of {mb(g.vram.totalMB)} used{g.vram.temperatureC != null ? ` · ${g.vram.temperatureC} °C` : ''}</div>}
            {Array.isArray(g.ollamaLoaded) && <div style={{ fontSize: 12, color: '#888', marginTop: 2 }}>Models loaded: {g.ollamaLoaded.join(', ') || 'none'}</div>}
            <div style={{ ...note, marginTop: 8 }}>Recent leases (painting on this PC):</div>
            {(g.recent || []).slice(0, 6).map(l => (
              <div key={l.id} style={{ fontSize: 11, color: '#999', padding: '2px 0' }}>
                {l.owner} · {l.status} · {ago(l.acquired_at)} · {l.released_at && l.acquired_at ? `${Math.round((l.released_at - l.acquired_at) / 1000)} s` : 'open'} · memory freed to {mb(l.vram_after_mb, g.vram?.totalMB)}
                <div style={{ color: '#666' }}>{String(l.purpose || '').slice(0, 110)}</div>
              </div>
            ))}
          </>
        )}
      </Card>

      <Card title="Studio on this PC (ComfyUI + SDXL)">
        <Loaded s={studio} what="the studio" />
        {st && (
          <>
            <div style={{ fontSize: 12, color: '#bbb' }}>
              <StatusDot ok={st.comfyui?.running} />ComfyUI {st.comfyui?.running ? `running${st.comfyui.upForMs ? ` for ${Math.round(st.comfyui.upForMs / 60000)} min` : ''}` : 'not running (it is started when a picture is painted here)'}
              <span style={{ color: '#666' }}> · {st.comfyui?.url}</span>
            </div>
            <div style={{ fontSize: 12, color: '#888', marginTop: 4 }}>
              Installed in {st.installed?.studioDir}: {['comfyui', 'python', 'checkpoint', 'vae'].map(k => `${k} ${st.installed?.[k] ? '✓' : '✗'}`).join(' · ')}
            </div>
            <div style={{ fontSize: 12, color: '#888', marginTop: 2 }}>
              Models: {[...(st.models?.checkpoints || []), ...(st.models?.vae || []), ...(st.models?.upscalers || [])].map(m => `${m.file} (${m.gb} GB)`).join(', ') || 'none'}
            </div>
            {st.stills?.n > 0 && <div style={{ fontSize: 12, color: '#888', marginTop: 2 }}>{st.stills.n} stills painted here · typical {Math.round(st.stills.avgSeconds)} s (fastest {Math.round(st.stills.fastest)} s, slowest {Math.round(st.stills.slowest)} s)</div>}
            {(st.jobs || []).slice(0, 5).map(j => (
              <div key={j.id} style={{ fontSize: 11, color: j.status === 'error' ? '#ef4444' : '#999', padding: '2px 0' }}>
                {j.status} · {ago(j.created_at)} · {j.seconds ? `${Math.round(j.seconds)} s` : ''} · {String(j.prompt || '').slice(0, 80)}
                {j.error && <div style={{ color: '#a55' }}>{String(j.error).replace(/\u001b\[[0-9;]*m/g, '').slice(0, 160)}</div>}
              </div>
            ))}
          </>
        )}
        <div style={{ marginTop: 8, fontSize: 12, color: '#bbb' }}>
          <Loaded s={comfy} what="the ComfyUI bridge" />
          {comfy.data && <><StatusDot ok={comfy.data.available} />Image-engine ComfyUI bridge: {comfy.data.available ? 'answering' : `not answering${comfy.data.error ? ` (${comfy.data.error})` : ''}`}</>}
        </div>
      </Card>

      <Card title="Workers on other machines">
        <Loaded s={workers} what="the workers" />
        {workers.data && (workers.data.status || []).length === 0 && <div style={note}>No workers configured (CHANDRA_WORKERS is empty), so painting and rendering use this PC.</div>}
        {(workers.data?.status || []).map(w => (
          <div key={w.name} style={{ padding: '6px 0', borderBottom: '1px solid #1a1a22' }}>
            <div style={{ fontSize: 13, color: '#e0e0e8' }}>
              <StatusDot ok={w.reachable && w.ok} />{w.name} <span style={{ color: '#666', fontSize: 11 }}>· {w.host} · {w.reachable ? `worker ${w.version || ''} on ${w.platform || '?'}` : 'not reachable'}</span>
            </div>
            {(w.gpus || []).map(gp => <div key={gp.name} style={{ fontSize: 12, color: '#aaa' }}>{gp.name}: {mb(gp.usedMB, gp.totalMB)} of {mb(gp.totalMB)} used</div>)}
            {w.capabilities && (
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 4 }}>
                {Object.entries(w.capabilities).map(([k, c]) => (
                  <span key={k} title={(c.problems || []).join('; ') || c.engine || ''} style={{ fontSize: 10, padding: '2px 7px', borderRadius: 4, background: c.ready ? '#22c55e18' : '#ef444418', color: c.ready ? '#22c55e' : '#ef4444' }}>{k}</span>
                ))}
              </div>
            )}
            {w.error && <div style={{ fontSize: 11, color: '#ef4444' }}>{w.error}</div>}
          </div>
        ))}
        {(workers.data?.refused || []).length > 0 && <div style={{ ...note, color: '#f59e0b' }}>Refused addresses: {workers.data.refused.map(r => r.name || JSON.stringify(r)).join(', ')}</div>}
      </Card>

      <Card title="Card time in the last 24 h, by machine">
        <Loaded s={ledger} what="the card ledger" />
        {ledger.data && (
          <>
            <div style={{ fontSize: 12, color: '#aaa', marginBottom: 6 }}>
              {hours(ledger.data.total?.gpuSeconds || 0)} of graphics-card time and {hours(ledger.data.total?.cpuSeconds || 0)} of CPU time over {ledger.data.total?.uses || 0} uses.
            </div>
            {(ledger.data.rows || []).map(r => (
              <div key={r.key} style={{ marginBottom: 6 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12, color: '#bbb' }}>
                  <span>{r.key}</span>
                  <span style={{ color: '#888' }}>{r.gpuSeconds ? `card ${hours(r.gpuSeconds)}` : ''}{r.cpuSeconds ? ` · CPU ${hours(r.cpuSeconds)}` : ''} · {r.uses} uses{r.failed ? ` · ${r.failed} failed` : ''}</span>
                </div>
                <div style={{ background: '#1a1a22', borderRadius: 3, height: 5 }}>
                  <div style={{ background: '#38bdf8', height: 5, borderRadius: 3, width: `${Math.round((r.share || 0) * 100)}%` }} />
                </div>
              </div>
            ))}
            <div style={note}>Model calls, painting, video, voice and renders are all counted. The bar is each machine's share of card time.</div>
          </>
        )}
      </Card>
    </>
  );
}

const TAB_COMPONENTS = { images: ImagesTab, video: VideoTab, timeline: TimelineTab, tts: TTSTab, stt: STTTab, ocr: OCRTab, rebuild: RebuildTab, machines: MachinesTab };

export default function MediaPanel() {
  const [tab, setTab] = useState('images');
  const TabContent = TAB_COMPONENTS[tab];

  return (
    <div style={{ padding: 20 }}>
      <div style={{ marginBottom: 14 }}>
        <h2 style={{ fontSize: 20, fontWeight: 700, color: '#a78bfa', margin: 0 }}>Media tools</h2>
        <p style={{ fontSize: 12, color: '#888', marginTop: 6, lineHeight: 1.6 }}>
          Hands-on tools for one file at a time (pictures, video, speech, listening, reading text) and the machines media work runs on.
          To make something from an idea — films, commercials, looks, music, worlds, games, episodes, chains — open <b>Creation Studio</b> in the top nav;
          everything finished is in the <b>Library</b> shelf (studio jobs, looks, music, sites, app builds, media files).
        </p>
      </div>

      <div style={{ display: 'flex', gap: 4, marginBottom: 16, borderBottom: '1px solid #222', paddingBottom: 8, flexWrap: 'wrap' }}>
        {TABS.map(([t, label, color]) => (
          <button key={t} onClick={() => setTab(t)} style={{
            padding: '6px 14px', borderRadius: '8px 8px 0 0', border: 'none', cursor: 'pointer', fontSize: 12, fontWeight: 600,
            background: tab === t ? `${color}20` : 'transparent',
            color: tab === t ? color : '#666',
            borderBottom: tab === t ? `2px solid ${color}` : '2px solid transparent',
          }}>{label}</button>
        ))}
      </div>

      <TabContent key={tab} />
    </div>
  );
}
