import React, { useState, useEffect, useCallback, useRef } from 'react';
import { reviewModel } from './packageReview.js';

/**
 * Review & approve a creation package (a commercial or a song release): every file grouped by shape with a player,
 * the measured length, loudness and true peak of each, the captions, the brand and product assets used, the end-card
 * check, and the approval — Approve signs the file hashes (POST …/approve), Download fetches the zip (…/package.zip).
 * The data mapping lives in packageReview.js (unit-tested).
 */

const card = { background: '#111', border: '1px solid #222', borderRadius: 8, padding: 12, marginBottom: 10 };
const btn = { border: '1px solid #333', borderRadius: 6, padding: '7px 14px', cursor: 'pointer', fontSize: 13, background: 'transparent', color: '#e0e0e8' };
const input = { background: '#111', border: '1px solid #333', borderRadius: 6, padding: '7px 10px', color: '#e0e0e8', fontSize: 13 };
const STATE_COLOUR = { none: '#f59e0b', approved: '#22c55e', changed: '#ef4444', error: '#ef4444' };
const ok = v => (v === null ? '#888' : v ? '#86efac' : '#fca5a5');

export default function PackageReview({ jobId, onClose }) {
  const [pkg, setPkg] = useState(null);
  const [err, setErr] = useState(null);
  const [busy, setBusy] = useState(false);
  const [by, setBy] = useState('');
  const [note, setNote] = useState('');
  const [status, setStatus] = useState('');
  const heading = useRef(null);

  const load = useCallback(async () => {
    setErr(null);
    try {
      const r = await fetch(`/api/studio/create/${encodeURIComponent(jobId)}/package`);
      const d = await r.json().catch(() => ({ error: `HTTP ${r.status}` }));
      if (!r.ok || d.error) { setErr(d.error || `HTTP ${r.status}`); setPkg(null); return; }
      setPkg(d);
    } catch (e) { setErr(`Could not reach Chandra (${e.message})`); }
  }, [jobId]);
  useEffect(() => { setPkg(null); load(); }, [load]);
  useEffect(() => { heading.current?.focus(); }, [jobId]);

  const approve = async () => {
    if (!m?.approveUrl) return;
    setBusy(true); setStatus('Approving…');
    try {
      const r = await fetch(m.approveUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ by: by.trim() || undefined, note: note.trim() || undefined }) });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || d.error) { setStatus(`Not approved: ${d.error || `HTTP ${r.status}`}`); return; }
      setStatus('Approved and signed.');
      await load();
    } catch (e) { setStatus(`Not approved: ${e.message}`); } finally { setBusy(false); }
  };

  const m = pkg ? reviewModel(pkg, jobId) : null;
  return (
    <section aria-labelledby="pkg-review-title" style={{ background: '#0e0e16', border: '1px solid #262636', borderRadius: 10, padding: 14, marginTop: 14 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 10, alignItems: 'baseline' }}>
        <h3 id="pkg-review-title" ref={heading} tabIndex={-1} style={{ fontSize: 15, color: '#c4b5fd', margin: 0, outline: 'none' }}>
          Review &amp; approve{m ? `: ${m.kindLabel} — ${m.title}` : ''}</h3>
        {onClose && <button type="button" onClick={onClose} style={btn} aria-label="Close the review">Close</button>}
      </div>
      <div style={{ fontSize: 11.5, color: '#666', margin: '2px 0 10px' }}>Job {jobId}</div>
      {err && <div role="alert" style={{ color: '#fca5a5', fontSize: 13 }}>{err}</div>}
      {!m && !err && <div style={{ color: '#888', fontSize: 13 }}>Loading the package…</div>}
      {m && (<>
        {/* approval state + actions */}
        <div style={{ ...card, borderColor: STATE_COLOUR[m.approval.state] }} data-approval={m.approval.state}>
          <div style={{ fontWeight: 600, color: STATE_COLOUR[m.approval.state], fontSize: 14 }}>{m.approval.title}</div>
          <div style={{ fontSize: 12.5, color: '#bbb', marginTop: 4 }}>{m.approval.detail}</div>
          {!m.ok && <div role="alert" style={{ fontSize: 12.5, color: '#fca5a5', marginTop: 6 }}>This package failed its checks: {m.problems.join('; ')}</div>}
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 10, alignItems: 'flex-end' }}>
            <label style={{ fontSize: 12, color: '#888' }}>Your name<br /><input value={by} onChange={e => setBy(e.target.value)} placeholder="operator" style={input} /></label>
            <label style={{ fontSize: 12, color: '#888', flex: 1, minWidth: 160 }}>Note (optional)<br /><input value={note} onChange={e => setNote(e.target.value)} style={{ ...input, width: '100%', boxSizing: 'border-box' }} /></label>
            <button type="button" data-approve onClick={approve} disabled={busy || !m.approveUrl} style={{ ...btn, background: '#7c3aed', borderColor: '#7c3aed', color: '#fff', fontWeight: 600, opacity: busy ? 0.6 : 1 }}>
              {m.approval.state === 'approved' ? 'Approve again' : 'Approve'}</button>
            {m.zipUrl && <a data-zip href={m.zipUrl} download style={{ ...btn, textDecoration: 'none', display: 'inline-block' }}>Download zip</a>}
          </div>
          <div role="status" aria-live="polite" style={{ fontSize: 12, color: '#aaa', marginTop: 6, minHeight: 16 }}>{status}</div>
        </div>

        {/* outputs grouped by shape */}
        {m.groups.map(g => (
          <div key={g.key} style={card}>
            <h4 style={{ margin: '0 0 8px', fontSize: 13.5, color: '#ddd' }}>{g.label}</h4>
            {g.stems && <p style={{ fontSize: 12, color: '#999', margin: '-4px 0 8px' }}>32-bit float WAVs at the master's rate; together they sum back to the master. Loudness is shown, not judged against −14 LUFS. Each file has its own download link; the zip carries them all.</p>}
            {g.stemsInfo && <p data-stems-raw={g.stemsInfo.rawOk === null ? 'unknown' : g.stemsInfo.rawOk ? 'pass' : 'fallback'} style={{ fontSize: 12, color: g.stemsInfo.rawOk === false ? '#fcd34d' : '#86efac', margin: '-2px 0 8px' }}>
              Separation: {g.stemsInfo.text}</p>}
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(240px, 1fr))', gap: 12 }}>
              {g.files.map(f => (
                <figure key={f.name} style={{ margin: 0 }}>
                  {f.player === 'video' && <video src={f.url} controls preload="metadata" aria-label={f.role} style={{ width: '100%', maxHeight: 260, borderRadius: 6, background: '#000' }} />}
                  {f.player === 'audio' && <audio src={f.url} controls preload="metadata" aria-label={f.role} style={{ width: '100%' }} />}
                  {f.player === 'link' && <a href={f.url} target="_blank" rel="noopener noreferrer" style={{ color: '#93c5fd', fontSize: 12.5 }}>{f.name}</a>}
                  <figcaption style={{ fontSize: 12, color: '#aaa', marginTop: 4 }}>
                    <div style={{ color: f.ok ? '#ddd' : '#fca5a5' }}>{f.role}</div>
                    <dl style={{ display: 'grid', gridTemplateColumns: 'auto 1fr', gap: '1px 8px', margin: '4px 0 0' }}>
                      <dt style={{ color: '#777' }}>Length</dt><dd style={{ margin: 0 }}>{f.seconds || '—'}</dd>
                      <dt style={{ color: '#777' }}>Loudness</dt><dd style={{ margin: 0, color: ok(f.lufsOk) }}>{f.lufs || '—'}{f.lra ? ` (LRA ${f.lra})` : ''}</dd>
                      <dt style={{ color: '#777' }}>True peak</dt><dd style={{ margin: 0, color: ok(f.peakOk) }}>{f.truePeak || '—'}</dd>
                    </dl>
                    <a href={f.url} download data-stem={f.stem || undefined} style={{ color: '#93c5fd', fontSize: 11.5 }}>{f.stem ? `Download ${f.stem}: ` : ''}{f.name}</a>
                  </figcaption>
                </figure>
              ))}
            </div>
          </div>
        ))}
        <div style={{ fontSize: 11.5, color: '#777', margin: '-4px 0 10px' }}>Target −14 LUFS ±1, true peak ≤ −1 dBTP. {m.summary.offTarget.length ? `Off target: ${m.summary.offTarget.join(', ')}.` : `All ${m.summary.measured} measured files are on target.`}{m.summary.stems ? ` ${m.summary.stems} stem files (true peak ≤ 0 dBTP).` : ''}</div>

        {m.packs.length > 0 && (
          <div style={card} data-packs>
            <h4 style={{ margin: '0 0 8px', fontSize: 13.5, color: '#ddd' }}>Trend packs on this song</h4>
            <p style={{ fontSize: 12, color: '#999', margin: '-4px 0 8px' }}>Each pack plays the song's hook (the full mix, ducked under the voice); the 30 s window contains the 15 s hook. Approving this package approves its packs too.</p>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(240px, 1fr))', gap: 12 }}>
              {m.packs.map(p => (
                <figure key={p.seconds} style={{ margin: 0 }} data-pack={p.seconds}>
                  {p.video && <video src={p.video} controls preload="metadata" aria-label={p.label} style={{ width: '100%', maxHeight: 320, borderRadius: 6, background: '#000' }} />}
                  <figcaption style={{ fontSize: 12, color: '#aaa', marginTop: 4 }}>
                    <div style={{ color: p.ok ? '#ddd' : '#fca5a5' }}>{p.label}{p.hook ? ` — "${p.hook}"` : ''}</div>
                    <div style={{ color: p.failedHard.length ? '#fca5a5' : '#86efac' }}>{p.passed} of {p.checks.length} checks pass{p.failedHard.length ? `; failed: ${p.failedHard.join(', ')}` : ''}</div>
                    {p.music && <div>Music: {p.music.fullMix ? 'full mix (vocals kept)' : 'instrumental'}, {p.music.window}{p.music.hook ? ` around the hook ${p.music.hook}` : ''}</div>}
                    {p.releaseCard && <div style={{ color: p.releaseCard.ok ? '#86efac' : '#fca5a5' }}>Release card: {p.releaseCard.tagline || ''} {p.releaseCard.ok ? '(clear of the safe zone)' : `— ${p.releaseCard.problems.join('; ')}`}</div>}
                    {p.releaseCard?.frame && <img src={p.releaseCard.frame} alt={`Release card of the ${p.seconds} s pack`} style={{ width: 90, marginTop: 4, borderRadius: 4 }} />}
                    <details style={{ marginTop: 4 }}><summary style={{ cursor: 'pointer' }}>Checks</summary>
                      <ul style={{ margin: '4px 0', paddingLeft: 18 }}>{p.checks.map(c => <li key={c.name} style={{ color: c.ok ? '#9ca3af' : c.hard ? '#fca5a5' : '#fcd34d' }}>{c.name}: {c.detail}</li>)}</ul>
                    </details>
                  </figcaption>
                </figure>
              ))}
            </div>
          </div>
        )}

        {m.captions.length > 0 && (
          <div style={card}>
            <h4 style={{ margin: '0 0 8px', fontSize: 13.5, color: '#ddd' }}>Captions</h4>
            {m.captions.map(c => (
              <details key={c.name} style={{ marginBottom: 6 }}>
                <summary style={{ cursor: 'pointer', fontSize: 12.5, color: '#ccc' }}>{c.role} — {c.name}{c.cues ? ` (${c.cues.length} cues)` : ''}</summary>
                {c.cues ? (
                  <ol style={{ fontSize: 12, color: '#bbb', maxHeight: 200, overflowY: 'auto', margin: '6px 0', paddingLeft: 22 }}>
                    {c.cues.map((q, i) => <li key={i}><span style={{ color: '#777', fontFamily: 'monospace' }}>{q.at}</span> {q.text}</li>)}
                  </ol>
                ) : <div style={{ fontSize: 12, color: '#888', margin: '6px 0' }}>No preview for {c.format}; <a href={c.url} target="_blank" rel="noopener noreferrer" style={{ color: '#93c5fd' }}>open the file</a>.</div>}
              </details>
            ))}
          </div>
        )}

        {(m.assets.length > 0 || m.endCard) && (
          <div style={card}>
            <h4 style={{ margin: '0 0 8px', fontSize: 13.5, color: '#ddd' }}>Brand, product and end card</h4>
            {m.assets.length > 0 && <dl style={{ display: 'grid', gridTemplateColumns: 'auto 1fr', gap: '2px 10px', margin: 0, fontSize: 12.5 }}>
              {m.assets.map(a => <React.Fragment key={a.label}><dt style={{ color: '#777' }}>{a.label}</dt><dd style={{ margin: 0, color: '#ccc' }}>{a.value}</dd></React.Fragment>)}
            </dl>}
            {m.endCard && <ul style={{ margin: '8px 0 0', paddingLeft: 18, fontSize: 12.5 }}>
              {m.endCard.shapes.map(s => <li key={s.shape} style={{ color: s.ok ? '#86efac' : '#fca5a5' }}>End card {s.shape}: {s.ok ? `logo, product and text clear (${s.arrangement})` : s.problems.join('; ')}</li>)}
            </ul>}
          </div>
        )}
        {m.notes.length > 0 && <ul style={{ fontSize: 12, color: '#999', paddingLeft: 18 }}>{m.notes.map((n, i) => <li key={i}>{n}</li>)}</ul>}
      </>)}
    </section>
  );
}
