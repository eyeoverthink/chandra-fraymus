/**
 * The review screen's data mapping: a creation package as GET /api/studio/create/:id/package returns it
 * (server/media/creation-package.js) becomes what the screen shows — the files grouped by shape with a player each,
 * the measured numbers per file and whether they meet the delivery target, the captions previews, the brand and
 * product assets used, the end-card check, and the approval state. Pure: no fetch, no React, so it is unit-tested.
 */

/** The delivery target the numbers are judged against (creation-package files are made for web: −14 LUFS ±1, TP ≤ −1). */
export const TARGET = Object.freeze({ lufs: -14, lufsTolerance: 1, truePeakMax: -1 });
const SHAPE_ORDER = ['16:9', '9:16', '1:1'];
const SHAPE_LABEL = { '16:9': '16:9 (landscape)', '9:16': '9:16 (vertical)', '1:1': '1:1 (square)' };
const minus = s => String(s).replace('-', '−');
const num = (v, d = 1) => (Number.isFinite(v) ? minus(v.toFixed(d)) : null);

/** How a file plays in the browser, from its kind and extension. */
export function playerOf(f) {
  const ext = String(f?.name || '').split('.').pop().toLowerCase();
  if (f?.kind === 'video' || ['mp4', 'webm', 'mov'].includes(ext)) return 'video';
  if (f?.kind === 'audio' || ['wav', 'mp3', 'm4a', 'aac', 'flac', 'ogg'].includes(ext)) return 'audio';
  return 'link';
}

/** One file's measured numbers, formatted, and whether each meets TARGET (null when not measured). */
export function measuredOf(m) {
  const I = Number.isFinite(m?.integrated) ? m.integrated : null, tp = Number.isFinite(m?.truePeak) ? m.truePeak : null, lra = Number.isFinite(m?.lra) ? m.lra : null;
  return {
    lufs: I === null ? null : `${num(I)} LUFS`, truePeak: tp === null ? null : `${num(tp)} dBTP`, lra: lra === null ? null : `${num(lra)} LU`,
    lufsOk: I === null ? null : Math.abs(I - TARGET.lufs) <= TARGET.lufsTolerance + 1e-9,
    peakOk: tp === null ? null : tp <= TARGET.truePeakMax + 1e-9,
  };
}

/**
 * The approval state the screen shows.
 * @returns {{ state: 'none'|'approved'|'changed'|'error', title, detail, changed: string[], signed: boolean|null }}
 */
export function approvalState(a) {
  if (!a) return { state: 'none', title: 'Not approved', detail: 'Nobody has approved this package yet.', changed: [], signed: null };
  if (a.error || a.approved === false) return { state: 'error', title: 'Approval unreadable', detail: `The approval record could not be read${a.error ? `: ${a.error}` : ''}. Approve again to replace it.`, changed: [], signed: null };
  const when = a.approvedAt ? String(a.approvedAt).replace('T', ' ').replace(/\.\d+Z$|Z$/, ' UTC') : 'an unknown time';
  const by = a.approvedBy || 'someone';
  const sig = a.signed ? 'The signature checks out.' : 'The signature does NOT check out.';
  if (a.intact === false || (a.changed || []).length) {
    const changed = a.changed || [];
    return { state: 'changed', title: 'Files changed since approval', detail: `Approved by ${by} at ${when}, but ${changed.length} file${changed.length === 1 ? '' : 's'} changed or went missing since: ${changed.join(', ')}. Review and approve again.`, changed, signed: !!a.signed };
  }
  return { state: 'approved', title: `Approved by ${by}`, detail: `Approved by ${by} at ${when}${a.note ? ` — "${a.note}"` : ''}. ${a.files ?? 0} files hashed. ${sig}`, changed: [], signed: !!a.signed };
}

/**
 * The whole screen's model.
 * @param pkg  the package route's JSON
 * @param id   the job id (when the manifest does not carry it)
 */
export function reviewModel(pkg, id = null) {
  const job = pkg?.job || id || null, base = pkg?.fileUrl || (job ? `/api/studio/create/${job}/files/` : '');
  const url = name => `${base}${encodeURIComponent(name)}`;
  const files = (pkg?.files || []).map(f => {
    const m = measuredOf(f.measured);
    // a stem (stems.js) is a part of the master, not a delivery: its loudness is shown but not judged against −14 LUFS,
    // and its true peak only has to stay at or under 0 dBTP (a float WAV; over 0 it clips when imported as fixed point)
    if (f.stem) { const tp = Number.isFinite(f.measured?.truePeak) ? f.measured.truePeak : null; m.lufsOk = null; m.peakOk = tp === null ? null : tp <= 0 + 1e-9; }
    return { name: f.name, url: url(f.name), role: f.role || f.name, kind: f.kind || 'file', shape: f.shape || null, cutdown: !!f.cutdown, stem: f.stem || null, player: playerOf(f),
      seconds: Number.isFinite(f.seconds) ? `${f.seconds.toFixed(3)} s` : null, ...m, ok: f.ok !== false && m.lufsOk !== false && m.peakOk !== false, bytes: f.bytes ?? null };
  });
  // groups: each picture shape (full spot first, then its cut-down), then sound, then anything else (captions are listed apart)
  const groups = [], used = new Set();
  // a trend pack's files (release-pack.js, `pack: <seconds>`) are shown in the Packs section, not in the groups
  for (const f of pkg?.files || []) if (f.pack) used.add(f.name);
  const shapes = [...SHAPE_ORDER, ...[...new Set(files.map(f => f.shape).filter(Boolean))].filter(s => !SHAPE_ORDER.includes(s))];
  for (const s of shapes) {
    const list = files.filter(f => f.shape === s && f.player !== 'link').sort((a, b) => Number(a.cutdown) - Number(b.cutdown));
    if (list.length) { groups.push({ key: s, label: SHAPE_LABEL[s] || s, files: list }); list.forEach(f => used.add(f.name)); }
  }
  // stems (vocals, drums, bass, other, then the instrumental) in a group of their own, each downloadable
  const stems = files.filter(f => !used.has(f.name) && f.stem);
  const stemsInfo = stemsOf(pkg?.stems, stems);
  // R9 (Vanta gap 2): four stems, or six with htdemucs_6s (guitar and piano) — the label names the ones delivered
  const parts = stems.map(f => f.stem).filter(n => n && n !== 'instrumental');
  if (stems.length) { groups.push({ key: 'stems', label: `Stems (Demucs${stemsInfo?.model ? ` ${stemsInfo.model}` : ''}: ${parts.length ? parts.join(', ') : 'vocals, drums, bass, other'}${stems.some(f => f.stem === 'instrumental') ? '; the instrumental' : ''})`, stems: true, count: parts.length, stemsInfo, files: stems }); stems.forEach(f => used.add(f.name)); }
  const audio = files.filter(f => !used.has(f.name) && f.player === 'audio');
  if (audio.length) { groups.push({ key: 'audio', label: 'Sound', files: audio }); audio.forEach(f => used.add(f.name)); }
  const captionFiles = files.filter(f => f.kind === 'captions');
  const other = files.filter(f => !used.has(f.name) && f.kind !== 'captions');
  if (other.length) groups.push({ key: 'other', label: 'Other files', files: other });
  const previews = pkg?.captionsPreview || {};
  const captions = captionFiles.map(f => ({ name: f.name, url: f.url, role: f.role, format: f.name.split('.').pop().toUpperCase(), cues: previews[f.name] || null }));
  // assets used: the brand kit (logo, product picture), the product prop, the music
  const assets = [];
  if (pkg?.brand?.name) assets.push({ label: 'Brand', value: pkg.brand.name });
  if (pkg?.brand?.logo) assets.push({ label: 'Logo', value: pkg.brand.logo });
  if (pkg?.brand?.product) assets.push({ label: 'Product picture', value: pkg.brand.product });
  if (pkg?.product?.method) assets.push({ label: 'Product shown', value: `${pkg.product.method}${pkg.product.shots?.length ? ` (shots ${pkg.product.shots.join(', ')})` : ''}` });
  if (pkg?.music?.source) assets.push({ label: 'Music', value: `${pkg.music.source}${pkg.music.bpm ? `, ${pkg.music.bpm} BPM` : ''}` });
  for (const n of pkg?.notes || []) if (/^Product picture:/.test(n) && !assets.some(a => a.label === 'Product shown')) assets.push({ label: 'Product shown', value: n.replace(/^Product picture:\s*/, '') });
  const endCard = pkg?.endCard ? { ok: !!pkg.endCard.ok, shapes: Object.entries(pkg.endCard.shapes || {}).map(([shape, s]) => ({ shape, ok: !!s.ok, arrangement: s.arrangement || null, problems: s.problems || [] })) } : null;
  const measured = files.filter(f => f.lufs || f.truePeak);
  return {
    job, title: pkg?.title || job || 'Package', kind: pkg?.kind || 'package', kindLabel: pkg?.kind === 'release' ? 'Song release' : pkg?.kind === 'commercial' ? 'Commercial' : 'Package',
    ok: pkg?.ok !== false, problems: pkg?.problems || [], notes: (pkg?.notes || []).filter(n => !/^Product picture:/.test(n)),
    groups, captions, assets, endCard, approval: approvalState(pkg?.approval), stems: stemsInfo, packs: packsOf(pkg?.packs, url),
    summary: { files: files.length, measured: measured.filter(f => !f.stem).length, stems: stems.length, offTarget: measured.filter(f => f.lufsOk === false || f.peakOk === false).map(f => f.name) },
    zipUrl: pkg?.zip || (job ? `/api/studio/create/${job}/package.zip` : null), approveUrl: job ? `/api/studio/create/${job}/approve` : null,
  };
}

/**
 * What the screen says about the stems' separation (R7, Vanta gap 2): Demucs's OWN four stems summed against the master
 * (the raw residual, gated at −30 dB), and whether 'other' is the labelled fallback (mix − vocals − drums − bass).
 * null without stems. Pure.
 */
const NUMBER_WORD = { 4: 'four', 5: 'five', 6: 'six' };
export function stemsOf(s, files = []) {
  const sep = s?.separation;
  if (!sep && !files.length) return null;
  const raw = Number.isFinite(sep?.rawResidualDb) ? sep.rawResidualDb : null, gate = Number.isFinite(sep?.rawLimitDb) ? sep.rawLimitDb : -30;
  const rawOk = raw === null ? null : sep.rawOk ?? raw <= gate;
  const fallback = files.some(f => f.role && /FALLBACK/i.test(f.role)) || rawOk === false;
  const fromFiles = files.map(f => f.stem).filter(n => n && n !== 'instrumental');
  const names = Array.isArray(sep?.stems) && sep.stems.length ? sep.stems : fromFiles.length ? fromFiles : ['vocals', 'drums', 'bass', 'other'];
  return { model: sep?.model || null, shifts: sep?.shifts ?? null, raw: raw === null ? null : `${num(raw)} dB`, gate: `${num(gate, 0)} dB`, rawOk, fallback,
    text: raw === null ? 'The separation\'s own residual was not recorded for these stems.'
      : `Demucs${sep.model ? ` ${sep.model}` : ''}'s own ${NUMBER_WORD[names.length] || names.length} stems sum back to the master with ${num(raw)} dB of residual (gate ${num(gate, 0)} dB): ${rawOk ? 'passed — the stems are as Demucs made them.' : `missed — the 'other' stem is the fallback mix − ${names.filter(n => n !== 'other').join(' − ')}, so it also carries what the separation missed.`}`, stems: names };
}

/**
 * The Packs section (R7, Vanta gap 3): each trend pack made on this release (release-pack.js) with its 9:16 video, its
 * checks (hard ones that failed first), the music window (and the 15 s hook it contains), whether the bed is the full
 * mix, and the release card frame and its check. Pure.
 */
export function packsOf(list, url = n => n) {
  return (Array.isArray(list) ? list : []).map(p => {
    const checks = (p.checks || []).map(c => ({ name: c.name, ok: !!c.ok, hard: !!c.hard, detail: c.detail || '' })).sort((a, b) => Number(a.ok) - Number(b.ok) || Number(b.hard) - Number(a.hard));
    const w = p.music?.window, span = x => (x && Number.isFinite(x.start) && Number.isFinite(x.end) ? `${x.start.toFixed(1)}–${x.end.toFixed(1)} s` : null);
    return { seconds: p.seconds, label: `${p.seconds} s trend pack (9:16)`, video: p.video ? url(p.video) : null, ok: !!p.ok, hook: p.hook || null, problems: p.problems || [],
      checks, passed: checks.filter(c => c.ok).length, failedHard: checks.filter(c => c.hard && !c.ok).map(c => c.name),
      music: p.music ? { window: span(w), hook: span(w?.core), fullMix: !p.music.fromInstrumental, on: p.music.judged?.ok !== false, detail: p.music.judged?.detail || null } : null,
      releaseCard: p.releaseCard ? { frame: p.releaseCard.frame ? url(p.releaseCard.frame) : null, tagline: p.releaseCard.tagline || null, ok: !!p.releaseCard.ok, problems: p.releaseCard.problems || [] } : null,
      captions: p.captions || {} };
  }).sort((a, b) => a.seconds - b.seconds);
}

/** Which jobs can have a package to review: commercials and song releases (the make-* jobs). Pure. */
export function reviewableJobs(list = []) {
  return (list || []).filter(j => j && /^make-[\w-]{4,40}$/.test(String(j.id || '')) && (/commercial|release/i.test(`${j.style || ''} ${j.kind || ''} ${j.request || ''}`) || j.package))
    .map(j => ({ id: j.id, label: `${String(j.title || j.request || j.id).slice(0, 70)}`, status: j.status || '' }));
}
