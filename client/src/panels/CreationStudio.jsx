import React, { useState, useEffect, useCallback, useRef } from 'react';
import CreationPanel from './CreationPanel.jsx';
import PackageReview from './PackageReview.jsx';
import MenderExport from './MenderExport.jsx';
import InpaintCanvas from './media/InpaintCanvas.jsx';
import { reviewableJobs } from './packageReview.js';
import { buildMakerBody, musicOptions, voiceOptions, brandKitImages } from './creationStudio.js';

/**
 * Creation Studio: every maker Chandra has, in one panel. Choices (looks, recipes, camera moves, chains, series) are
 * read from the server, so the panel always offers what the system can actually make. Each launch returns a job;
 * the job is polled until it ends, and whatever it made (shelf files, pages) is shown and linked.
 * Commercials and song releases open the package director bay (review → approve → zip). Brand kit fields (logo,
 * product, music, voice) are controllable inputs on the commercial maker.
 * The old script-only planner (brief → script → shot plan, no file made) stays as the last tab.
 */

const SERVER = `${window.location.protocol}//${window.location.hostname}:8787`;
const FILE_RE = /\b\d{13}-[\w-]+\.(png|jpe?g|gif|webp|svg|mp4|webm|mov|mp3|wav|flac|ogg|glb|pdf)\b/gi;
const KIND_OF = ext => /png|jpe?g|gif|webp|svg/.test(ext) ? 'image' : /mp4|webm|mov/.test(ext) ? 'video' : /mp3|wav|flac|ogg/.test(ext) ? 'audio' : ext === 'glb' ? 'model' : 'document';
const mediaUrl = (kind, id) => `/api/hermes/artifacts/media?kind=${kind}&id=${encodeURIComponent(id)}`;

/** Every shelf file and page a finished job names, wherever in its record it sits — except the files it was given. */
function outputsOf(job, inputs = []) {
  const text = JSON.stringify(job || {}), files = [...new Set((text.match(FILE_RE) || []))].filter(f => !inputs.includes(f));
  const sites = [...new Set([...(text.match(/\/sites\/[a-z0-9][a-z0-9-]*\//g) || []), ...(job?.slug ? [`/sites/${job.slug}/`] : [])])];
  return { files: files.map(f => ({ id: f, kind: KIND_OF(f.split('.').pop().toLowerCase()) })), sites };
}

// field kinds: text | area | number | select (options: list or key into the loaded choices) | bool | shelf (kinds)
const MAKERS = [
  { id: 'make', group: 'Films & stills', label: 'Film, still or page', about: 'Type it; Make writes, draws, voices and checks it. Looks: pixel 8-bit/2-bit, cartoon, comic, explainer, flat (Kurzgesagt-style), stick figures. A web page or browser game if you ask for one.',
    endpoint: '/api/studio/create', status: id => `/api/studio/create/${id}`,
    fields: [{ key: 'request', label: 'What to make', type: 'area', required: true, placeholder: 'a 30 second 8-bit short about a robot who finds a lighthouse' },
      { key: 'kind', label: 'Kind', type: 'select', options: ['', 'video', 'still', 'page'], labels: { '': 'from my words' } },
      { key: 'style', label: 'Look', type: 'select', options: 'makeStyles', blank: 'from my words' },
      { key: 'seconds', label: 'Seconds', type: 'number', min: 5, max: 180 },
      { key: 'format', label: 'Shape', type: 'select', options: ['', '16:9', '9:16', '1:1'], labels: { '': 'default' } },
      { key: 'series', label: 'Series look', type: 'select', options: 'series', blank: 'none' }] },
  { id: 'short-film', group: 'Films & stills', label: 'Realistic short film', about: 'Storyboard stills painted as photographs, then each shot brought to life (Wan 2.2 on fraymus-home), joined, graded and given sound.',
    endpoint: '/api/looks/short-film', status: id => `/api/looks/jobs/${id}`,
    fields: [{ key: 'request', label: 'The film', type: 'area', required: true, placeholder: 'a woman waits for the last tram on a rainy night street' },
      { key: 'seconds', label: 'Seconds', type: 'number', min: 4, max: 60, value: 12 },
      { key: 'format', label: 'Shape', type: 'select', options: ['16:9', '9:16', '1:1'] },
      { key: 'series', label: 'Series look', type: 'select', options: 'series', blank: 'none' },
      { key: 'storyboardOnly', label: 'Storyboard only (no motion)', type: 'bool' }] },
  { id: 'episode', group: 'Films & stills', label: 'Episode (several acts)', about: 'A premise becomes 3–8 acts, each a checked flat or stick-figure film, joined with title cards.',
    endpoint: '/api/episodes', status: id => `/api/episodes/${id}`,
    fields: [{ key: 'premise', label: 'Premise', type: 'area', required: true, placeholder: 'Nilo, a young lighthouse keeper, must guide a fishing boat home through a storm' },
      { key: 'style', label: 'Look', type: 'select', options: 'episodeLooks' },
      { key: 'acts', label: 'Acts', type: 'number', min: 3, max: 8, value: 3 },
      { key: 'secondsPerAct', label: 'Seconds per act', type: 'number', min: 15, max: 60, value: 20 }] },
  { id: 'generate', group: 'Pictures & looks', label: 'Picture in a style', about: 'Painted on the graphics card, then finished in the style (anime, woodblock, pop silkscreen, stencil, 16-bit…). Franchise names only pick the style; they never reach the picture.',
    endpoint: '/api/looks/generate', status: id => `/api/looks/jobs/${id}`,
    fields: [{ key: 'prompt', label: 'The picture', type: 'area', required: true, placeholder: 'a girl and her cat on a hill at sunset' },
      { key: 'look', label: 'Style', type: 'select', options: 'recipes', blank: 'plain' },
      { key: 'count', label: 'How many', type: 'number', min: 1, max: 4, value: 1 },
      { key: 'format', label: 'Shape', type: 'select', options: ['16:9', '9:16', '1:1'] },
      { key: 'series', label: 'Series look', type: 'select', options: 'series', blank: 'none' }] },
  { id: 'convert', group: 'Pictures & looks', label: 'Restyle a picture or clip', about: 'Any picture or video on the shelf in another look: ASCII, toy bricks, 8-bit, woodblock, charcoal, rotoscope…',
    endpoint: '/api/looks/convert', status: id => `/api/looks/jobs/${id}`, consent: true,
    fields: [{ key: 'file', label: 'From the shelf', type: 'shelf', kinds: ['image', 'video'], required: true },
      { key: 'look', label: 'Look', type: 'select', options: 'looks', required: true }] },
  { id: 'vector', group: 'Pictures & looks', label: 'Trace into vector art', about: 'A picture or clip traced into scalable SVG drawings (ink, cutout, comic, neon); a clip is drawn on threes.',
    endpoint: '/api/looks/vector', status: id => `/api/looks/jobs/${id}`, consent: true,
    fields: [{ key: 'file', label: 'From the shelf', type: 'shelf', kinds: ['image', 'video'], required: true },
      { key: 'style', label: 'Style', type: 'select', options: 'vectorStyles' }] },
  { id: 'animate', group: 'Camera & motion', label: 'Camera move on a still', about: 'Push-in, orbit, crash-zoom, whip-pan… a still filmed with a named camera move, optionally in a look.',
    endpoint: '/api/looks/animate', status: id => `/api/looks/jobs/${id}`, consent: true,
    fields: [{ key: 'file', label: 'Picture', type: 'shelf', kinds: ['image'], required: true },
      { key: 'move', label: 'Move', type: 'select', options: 'cameraMoves' },
      { key: 'seconds', label: 'Seconds', type: 'number', min: 2, max: 20, value: 5 },
      { key: 'look', label: 'Look', type: 'select', options: 'looks', blank: 'none' },
      { key: 'format', label: 'Shape', type: 'select', options: ['16:9', '9:16', '1:1'] }] },
  { id: 'rig', group: 'Camera & motion', label: 'Camera rig (two depths)', about: 'The subject cut out and the background behind it move differently: bullet-time orbit, FPV dive, crane-up.',
    endpoint: '/api/looks/rig', status: id => `/api/looks/jobs/${id}`, consent: true,
    fields: [{ key: 'file', label: 'Picture', type: 'shelf', kinds: ['image'], required: true },
      { key: 'rig', label: 'Rig', type: 'select', options: 'cameraRigs' },
      { key: 'seconds', label: 'Seconds', type: 'number', min: 2, max: 20, value: 5 }] },
  { id: 'motion', group: 'Camera & motion', label: 'Bring a still to life', about: 'Wan 2.2 on fraymus-home moves what is in the picture (hair, water, clouds) for a few seconds.',
    endpoint: '/api/looks/motion', status: id => `/api/looks/jobs/${id}`, consent: true,
    fields: [{ key: 'file', label: 'Picture', type: 'shelf', kinds: ['image'], required: true },
      { key: 'prompt', label: 'What moves', type: 'area', required: true, placeholder: 'a gentle breeze: grass sways, her hair moves, clouds drift' },
      { key: 'seconds', label: 'Seconds', type: 'number', min: 1, max: 5, value: 3 },
      { key: 'format', label: 'Shape', type: 'select', options: ['16:9', '9:16', '1:1'] }] },
  { id: 'edit', group: 'Camera & motion', label: 'Edit a clip in words', about: 'Trim, cut, speed up, slow down, reverse, loop, fade, mute or crop a clip by saying it.',
    endpoint: '/api/looks/edit-clip', status: id => `/api/looks/jobs/${id}`,
    fields: [{ key: 'file', label: 'Clip', type: 'shelf', kinds: ['video'], required: true },
      { key: 'edit', label: 'The edit', type: 'area', required: true, placeholder: 'cut the first 2 seconds, slow the end down and fade out' }] },
  { id: 'sound', group: 'Camera & motion', label: 'Add a sound bed', about: 'Rain, city, wind, sea, forest, night or room tone under a clip, chosen from your words; a voice already there stays on top.',
    endpoint: '/api/looks/sound', status: id => `/api/looks/jobs/${id}`,
    fields: [{ key: 'file', label: 'Clip', type: 'shelf', kinds: ['video'], required: true },
      { key: 'prompt', label: 'Where it is', type: 'text', placeholder: 'a rainy night street' }] },
  { id: 'music', group: 'Sound', label: 'Song or instrumental', about: 'ACE-Step on fraymus-home; a song is heard back and its words checked against the lyrics.',
    endpoint: '/api/music', status: id => `/api/music/${id}`,
    fields: [{ key: 'request', label: 'The music', type: 'area', required: true, placeholder: 'a 60 second warm indie folk song about a lighthouse keeper' },
      { key: 'seconds', label: 'Seconds', type: 'number', min: 10, max: 240, value: 60 },
      { key: 'instrumental', label: 'Instrumental (no singing)', type: 'bool' }] },
  { id: 'commercial', group: 'Packages', label: 'Commercial package', about: 'One brief → voiced spot with music bed, three shapes (16:9 / 9:16 / 1:1), 15 s cut-downs, captions, measured loudness. Brand kit: logo, product picture, music bed, voice. Review → approve → zip when done.',
    endpoint: '/api/studio/create', status: id => `/api/studio/create/${id}`,
    fields: [{ key: 'request', label: 'Brief', type: 'area', required: true, placeholder: 'a 30 second spot for Northlight bikes: ride farther on one charge' },
      { key: 'seconds', label: 'Seconds', type: 'number', min: 10, max: 120, value: 30 },
      { key: 'brand', label: 'Brand name', type: 'text', placeholder: 'Northlight' },
      { key: 'logo', label: 'Logo (shelf PNG/JPEG/WebP)', type: 'shelf', kinds: ['brandImage'] },
      { key: 'product', label: 'Product picture (shelf PNG/JPEG/WebP)', type: 'shelf', kinds: ['brandImage'] },
      { key: 'music', label: 'Music bed (finished song)', type: 'select', options: 'musicJobs', blank: 'synth bed on this PC' },
      { key: 'voice', label: 'Voice', type: 'select', options: 'voices' }] },
  { id: 'release', group: 'Packages', label: 'Song release package', about: 'A finished song → master, lossless original, 15/30 s cut-downs (audio + 9:16), lyric video, signed clearance. Review → approve → zip when done.',
    endpoint: '/api/studio/create', status: id => `/api/studio/create/${id}`,
    fields: [{ key: 'song', label: 'Finished song', type: 'select', options: 'musicJobs', required: true },
      { key: 'request', label: 'Release note (optional)', type: 'area', placeholder: 'release of this song with lyric video' }] },
  { id: 'avatar', group: '3-D', label: '3-D character', about: 'A character painted (or a shelf picture) rebuilt as a 3-D model on fraymus-home, filmed turning in any look.',
    endpoint: '/api/looks/avatar', status: id => `/api/looks/jobs/${id}`, consent: true,
    fields: [{ key: 'prompt', label: 'The character', type: 'area', placeholder: 'a small friendly robot explorer with a red scarf and a backpack' },
      { key: 'file', label: '…or a picture', type: 'shelf', kinds: ['image'] },
      { key: 'look', label: 'Look of the turntable', type: 'select', options: 'looks', blank: 'none' }] },
  { id: 'world', group: 'Places & games', label: 'Walkable world or city', about: 'A real place (offline maps, real ground), a street address as a city you can walk, or an imagined world.',
    endpoint: '/api/worlds', status: id => `/api/worlds/${id}`,
    fields: [{ key: 'request', label: 'The place', type: 'area', required: true, placeholder: 'a walkable world of the Isle of Skye  ·  100 Grand Ave, Oakland, California' }] },
  { id: 'game', group: 'Places & games', label: 'Platform game', about: 'A winnable browser platformer from words (or from a picture: its subject becomes the hero).',
    endpoint: '/api/games', status: id => `/api/games/${id}`,
    fields: [{ key: 'request', label: 'The game', type: 'area', required: true, placeholder: 'a candy world at night with glowing lollipops' },
      { key: 'file', label: '…from a picture', type: 'shelf', kinds: ['image'] }] },
  { id: 'chain', group: 'Chains', label: 'Run a chain', about: 'Several makers in a row, each handed the one before (story → film, topic → art + camera + voice…).',
    endpoint: '/api/make-chains/run', status: id => `/api/make-chains/runs/${id}`,
    fields: [{ key: 'chainId', label: 'Chain', type: 'select', options: 'chains', required: true },
      { key: 'input', label: 'Your idea', type: 'area', required: true, placeholder: 'a seed that grows into a tree that feeds birds' }] },
];
const GROUPS = [...new Set(MAKERS.map(m => m.group))];

const box = { width: '100%', background: '#111', border: '1px solid #333', borderRadius: 6, padding: '8px 10px', color: '#e0e0e8', fontSize: 13, boxSizing: 'border-box' };
const lab = { fontSize: 12, color: '#888', display: 'block', marginBottom: 4 };

export default function CreationStudio() {
  const [makerId, setMakerId] = useState('make');
  const [choices, setChoices] = useState({});
  const [shelf, setShelf] = useState({});
  const [forms, setForms] = useState({});
  const [jobs, setJobs] = useState([]);   // [{ maker, id, request, status, stage, progress, record, error }]
  const [err, setErr] = useState(null);
  const [legacy, setLegacy] = useState(false);
  const [reviewId, setReviewId] = useState(null);   // the package open in the review screen
  const [editFile, setEditFile] = useState(null);   // a picture open in the inpaint canvas
  const [recent, setRecent] = useState([]);         // recent commercials and song releases, from the server
  const [typedId, setTypedId] = useState('');
  const [launching, setLaunching] = useState(false);
  const maker = MAKERS.find(m => m.id === makerId);
  const timer = useRef(null);

  // what the system can make, read from the system; while the server is restarting the reads fail, so they are
  // tried again every 4 s (up to a minute) instead of leaving the lists empty
  const [loadNote, setLoadNote] = useState(null);
  useEffect(() => {
    let tries = 0, stop = false, t = null;
    const get = u => fetch(u).then(r => r.ok ? r.json() : null).catch(() => null);
    const load = () => Promise.all([get('/api/studio/create'), get('/api/looks'), get('/api/episodes'), get('/api/make-chains'), get('/api/series'), get('/api/music?limit=40'), get('/api/studio/create/jobs?limit=40')]).then(([make, looks, ep, ch, se, music, jobList]) => {
      if (stop) return;
      if (!make || !looks) { tries++; setLoadNote(tries < 15 ? 'Waiting for Chandra to answer…' : 'Chandra is not answering: the lists below are empty until it does.'); if (tries < 15) t = setTimeout(load, 4000); return; }
      setLoadNote(null);
      setRecent(reviewableJobs(jobList?.jobs || make?.jobs));
      setChoices({
      makeStyles: make?.wired?.styles || [],
      looks: (looks?.looks || []).map(l => ({ value: l.id, label: l.label })),
      recipes: (looks?.recipes || []).map(r => ({ value: r.id, label: r.label })),
      cameraMoves: looks?.cameraMoves || [],
      cameraRigs: (looks?.cameraRigs || []).map(r => ({ value: r.id, label: r.label })),
      vectorStyles: (looks?.vectorStyles || []).map(v => ({ value: v.id, label: v.label })),
      episodeLooks: ep?.looks || ['flat', 'stick'],
      chains: (ch?.chains || []).map(c => ({ value: c.id, label: c.name })),
      series: (se?.series || []).map(s => ({ value: s.id, label: s.name })),
      musicJobs: musicOptions(music?.songs),
      voices: voiceOptions({ voiceStudio: make?.voiceStudio, voices: make?.voices }),
      });
      get(`/api/hermes/artifacts?kind=image&limit=60`).then(d => {
        const all = (d?.artifacts || []).map(i => ({ value: i.id, id: i.id, title: i.title, label: `${(i.title || i.id).slice(0, 60)} — ${i.id}` }));
        setShelf(p => ({ ...p, image: all, brandImage: brandKitImages(all) }));
      });
      get(`/api/hermes/artifacts?kind=video&limit=60`).then(d => setShelf(p => ({ ...p, video: (d?.artifacts || []).map(i => ({ value: i.id, label: `${(i.title || i.id).slice(0, 60)} — ${i.id}` })) })));
    });
    load();
    return () => { stop = true; clearTimeout(t); };
  }, []);

  const form = forms[makerId] || Object.fromEntries(maker.fields.filter(f => f.value !== undefined).map(f => [f.key, f.value]));
  const setField = (k, v) => setForms(p => ({ ...p, [makerId]: { ...form, [k]: v } }));

  const optionsFor = f => {
    const raw = Array.isArray(f.options) ? f.options : (choices[f.options] || []);
    const list = raw.map(o => typeof o === 'string' ? { value: o, label: f.labels?.[o] ?? (o || 'default') } : o);
    return f.blank !== undefined ? [{ value: '', label: f.blank }, ...list] : list;
  };

  const launch = async () => {
    if (launching) return;
    setErr(null);
    const missing = maker.fields.filter(f => f.required && !String(form[f.key] ?? '').trim());
    if (missing.length) { setErr(`Fill in: ${missing.map(f => f.label).join(', ')}`); return; }
    const body = buildMakerBody(maker, form);
    setLaunching(true);
    try {
      const res = await fetch(maker.endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      const text = await res.text(); let data; try { data = JSON.parse(text); } catch { data = { error: `HTTP ${res.status}: ${text.slice(0, 160)}` }; }
      if (!res.ok || data.error || data.accepted === false) { setErr(data.error || data.message || `HTTP ${res.status}`); return; }
      const id = data.id || data.job?.id || data.runId;
      setJobs(j => [{ maker: maker.id, label: maker.label, id, request: body.request || body.prompt || body.premise || body.input || body.edit || body.file || body.song, status: data.status || 'queued', stage: data.stage || '', record: data, inputs: [body.file, form.logo, form.product].filter(Boolean) }, ...j].slice(0, 30));
      if (maker.id === 'commercial' || maker.id === 'release') setReviewId(null);
    } catch (e) { setErr(`Could not reach Chandra (${e.message})`); }
    finally { setLaunching(false); }
  };

  // poll every job still going
  const poll = useCallback(async () => {
    const live = jobs.filter(j => j.id && !['completed', 'done', 'error', 'failed', 'cancelled'].includes(j.status));
    if (!live.length) return;
    const updates = await Promise.all(live.map(async j => {
      const m = MAKERS.find(x => x.id === j.maker);
      try { const r = await fetch(m.status(j.id)); if (!r.ok) return null; const d = await r.json(); const rec = d.job || d.run || d; return { id: j.id, status: rec.status, stage: rec.stage || (rec.currentStep !== undefined ? `step ${rec.currentStep + 1}` : ''), progress: rec.progress, error: rec.error, record: rec }; } catch { return null; }
    }));
    setJobs(js => js.map(j => { const u = updates.find(x => x && x.id === j.id); return u ? { ...j, ...u } : j; }));
  }, [jobs]);
  useEffect(() => { clearInterval(timer.current); timer.current = setInterval(poll, 4000); return () => clearInterval(timer.current); }, [poll]);

  const color = s => ['completed', 'done'].includes(s) ? '#22c55e' : ['error', 'failed'].includes(s) ? '#ef4444' : '#f59e0b';

  if (legacy) return (
    <div>
      <div style={{ padding: '12px 20px 0' }}><button onClick={() => setLegacy(false)} style={{ ...box, width: 'auto', cursor: 'pointer' }}>← Back to the Creation Studio</button>
        <p style={{ fontSize: 12, color: '#f59e0b', margin: '10px 0 0' }}>The older script planner: brief → script → shot plan. It writes plans; it does not make a video or a file. Use the Studio's makers for that.</p></div>
      <CreationPanel />
    </div>
  );

  return (
    <div style={{ padding: 20, color: '#e0e0e8' }}>
      <h2 style={{ fontSize: 19, fontWeight: 700, color: '#a78bfa', margin: '0 0 4px' }}>Creation Studio</h2>
      <p style={{ fontSize: 12, color: '#777', margin: '0 0 14px' }}>Primary Make path. Each run is a job; finished work lands on the Library shelf. Commercials and song releases open the package bay below for review → approve → zip.</p>
      {loadNote && <p style={{ fontSize: 12, color: '#f59e0b', margin: '0 0 10px' }}>{loadNote}</p>}

      {GROUPS.map(g => (
        <div key={g} style={{ marginBottom: 8 }}>
          <div style={{ fontSize: 11, color: '#666', textTransform: 'uppercase', letterSpacing: 0.6, marginBottom: 4 }}>{g}</div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
            {MAKERS.filter(m => m.group === g).map(m => (
              <button key={m.id} data-maker={m.id} onClick={() => { setMakerId(m.id); setErr(null); }} style={{
                background: makerId === m.id ? '#7c3aed22' : 'transparent', border: `1px solid ${makerId === m.id ? '#7c3aed' : '#333'}`,
                borderRadius: 6, padding: '5px 11px', cursor: 'pointer', color: makerId === m.id ? '#c4b5fd' : '#999', fontSize: 12.5 }}>{m.label}</button>
            ))}
          </div>
        </div>
      ))}
      <button onClick={() => setLegacy(true)} style={{ background: 'none', border: 'none', color: '#666', fontSize: 11.5, cursor: 'pointer', padding: '2px 0 10px', textDecoration: 'underline' }}>Older script planner (plans only, no file)</button>

      <div style={{ background: '#0e0e16', border: '1px solid #262636', borderRadius: 10, padding: 14 }}>
        <div style={{ fontWeight: 600, color: '#c4b5fd', marginBottom: 2 }}>{maker.label}</div>
        <div style={{ fontSize: 12, color: '#888', marginBottom: 12 }}>{maker.about}</div>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(170px, 1fr))', gap: 10 }}>
          {maker.fields.map(f => (
            <div key={f.key} style={{ gridColumn: f.type === 'area' || f.type === 'shelf' ? '1 / -1' : undefined }}>
              {f.type !== 'bool' && <label style={lab}>{f.label}{f.required ? ' *' : ''}</label>}
              {f.type === 'area' && <textarea name={f.key} rows={2} value={form[f.key] || ''} placeholder={f.placeholder} onChange={e => setField(f.key, e.target.value)} style={{ ...box, resize: 'vertical' }} />}
              {f.type === 'text' && <input name={f.key} value={form[f.key] || ''} placeholder={f.placeholder} onChange={e => setField(f.key, e.target.value)} style={box} />}
              {f.type === 'number' && <input name={f.key} type="number" min={f.min} max={f.max} value={form[f.key] ?? ''} placeholder={f.min !== undefined ? `${f.min}–${f.max}` : ''} onChange={e => setField(f.key, e.target.value)} style={box} />}
              {f.type === 'select' && <select name={f.key} value={form[f.key] ?? ''} onChange={e => setField(f.key, e.target.value)} style={box}>
                {optionsFor(f).map(o => <option key={o.value} value={o.value}>{o.label}</option>)}</select>}
              {f.type === 'bool' && <label style={{ fontSize: 13, color: '#bbb', display: 'flex', gap: 6, alignItems: 'center', marginTop: 18 }}>
                <input name={f.key} type="checkbox" checked={!!form[f.key]} onChange={e => setField(f.key, e.target.checked)} />{f.label}</label>}
              {f.type === 'shelf' && <select name={f.key} value={form[f.key] || ''} onChange={e => setField(f.key, e.target.value)} style={box}>
                <option value="">{f.required ? 'choose a file…' : 'none'}</option>
                {f.kinds.flatMap(k => (shelf[k] || []).map(o => <option key={k + o.value} value={o.value}>{k === 'brandImage' ? 'image' : k}: {o.label}</option>))}</select>}
            </div>
          ))}
        </div>
        {maker.consent && (
          <div style={{ display: 'flex', gap: 16, marginTop: 10, fontSize: 12, color: '#aaa' }}>
            <label><input type="checkbox" checked={!!form.realFace} onChange={e => setField('realFace', e.target.checked)} /> It shows a real person</label>
            {form.realFace && <label><input type="checkbox" checked={!!form.consent} onChange={e => setField('consent', e.target.checked)} /> That person agreed</label>}
          </div>
        )}
        {err && <div style={{ marginTop: 10, color: '#fca5a5', fontSize: 13 }}>{err}</div>}
        <button data-launch onClick={launch} disabled={launching} style={{ marginTop: 12, width: '100%', border: 'none', borderRadius: 8, padding: '10px 0', fontWeight: 600, fontSize: 14, color: '#fff', cursor: launching ? 'wait' : 'pointer', opacity: launching ? 0.7 : 1, background: 'linear-gradient(135deg, #7c3aed, #a78bfa)' }}>{launching ? 'Starting…' : '▶ Make it'}</button>
      </div>

      <MenderExport />
      <h3 style={{ fontSize: 14, color: '#bbb', margin: '18px 0 8px' }}>Review &amp; approve a package</h3>
      <p style={{ fontSize: 12, color: '#777', margin: '0 0 8px' }}>Commercials and song releases make a package: every shape, its numbers and captions. Approve signs it; the zip holds every file.</p>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 6 }}>
        {recent.map(r => (
          <button key={r.id} type="button" data-review={r.id} onClick={() => setReviewId(r.id)} aria-pressed={reviewId === r.id} style={{ ...box, width: 'auto', cursor: 'pointer', fontSize: 12.5, borderColor: reviewId === r.id ? '#7c3aed' : '#333' }}>
            {r.label} <span style={{ color: '#777' }}>({r.status})</span></button>
        ))}
        {!recent.length && <span style={{ fontSize: 12, color: '#555' }}>No recent commercial or release jobs.</span>}
      </div>
      <form onSubmit={e => { e.preventDefault(); const id = typedId.trim(); if (id) setReviewId(id); }} style={{ display: 'flex', gap: 6, maxWidth: 420 }}>
        <label htmlFor="review-job-id" style={{ position: 'absolute', left: -9999 }}>Job id</label>
        <input id="review-job-id" value={typedId} onChange={e => setTypedId(e.target.value)} placeholder="or a job id: make-…" style={box} />
        <button type="submit" style={{ ...box, width: 'auto', cursor: 'pointer' }}>Open</button>
      </form>
      {reviewId && <PackageReview key={reviewId} jobId={reviewId} onClose={() => setReviewId(null)} />}
      {editFile && <InpaintCanvas key={editFile} file={editFile} onClose={() => setEditFile(null)} />}

      <h3 style={{ fontSize: 14, color: '#bbb', margin: '18px 0 8px' }}>Jobs started here ({jobs.length})</h3>
      {!jobs.length && <div style={{ color: '#555', fontSize: 13 }}>Nothing started yet. Finished work is also in the Library view.</div>}
      {jobs.map(j => {
        const out = outputsOf(j.record, j.inputs);
        return (
          <div key={j.maker + j.id} style={{ background: '#111', border: '1px solid #222', borderRadius: 8, padding: 12, marginBottom: 8 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', gap: 10 }}>
              <div style={{ fontSize: 13 }}><span style={{ color: '#a78bfa', fontWeight: 600 }}>{j.label}</span> <span style={{ color: '#777' }}>{String(j.request || '').slice(0, 90)}</span></div>
              <span style={{ color: color(j.status), fontSize: 12, whiteSpace: 'nowrap' }}>{j.status}{j.progress ? ` ${Math.round(j.progress * 100)}%` : ''}</span>
            </div>
            {j.stage && !['done', 'completed'].includes(j.stage) && <div style={{ fontSize: 12, color: '#888', marginTop: 4 }}>{j.stage}</div>}
            {j.error && <div style={{ fontSize: 12, color: '#fca5a5', marginTop: 4 }}>{String(j.error).slice(0, 300)}</div>}
            {['completed', 'done'].includes(j.status) && (
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 8 }}>
                {out.files.slice(0, 8).map(f => f.kind === 'image'
                  ? <span key={f.id} style={{ display: 'inline-flex', flexDirection: 'column', gap: 4 }}><a href={mediaUrl('image', f.id)} target="_blank" rel="noopener noreferrer"><img src={mediaUrl('image', f.id)} alt={f.id} style={{ height: 90, borderRadius: 6, border: '1px solid #333' }} /></a>{/\.(png|jpe?g|webp)$/i.test(f.id) && <button type="button" onClick={() => setEditFile(f.id)} style={{ ...box, width: 'auto', cursor: 'pointer', fontSize: 11, padding: '2px 8px' }}>Edit region</button>}</span>
                  : f.kind === 'video' ? <video key={f.id} src={mediaUrl('video', f.id)} controls style={{ height: 120, borderRadius: 6 }} />
                  : f.kind === 'audio' ? <audio key={f.id} src={mediaUrl('audio', f.id)} controls />
                  : <a key={f.id} href={mediaUrl(f.kind, f.id)} target="_blank" rel="noopener noreferrer" style={{ color: '#93c5fd', fontSize: 12 }}>{f.kind}: {f.id}</a>)}
                {out.sites.map(s => <a key={s} href={SERVER + s} target="_blank" rel="noopener noreferrer" style={{ color: '#93c5fd', fontSize: 13 }}>Open {s}</a>)}
                {!out.files.length && !out.sites.length && <span style={{ fontSize: 12, color: '#888' }}>Finished; see the Library for what it made.</span>}
              </div>
            )}
            {/^make-/.test(String(j.id || '')) && ['completed', 'done', 'error', 'failed'].includes(j.status) && (
              <button type="button" data-review={j.id} onClick={() => setReviewId(j.id)} style={{ ...box, width: 'auto', cursor: 'pointer', marginTop: 8, fontSize: 12.5 }}>Review &amp; approve the package</button>
            )}
          </div>
        );
      })}
    </div>
  );
}
