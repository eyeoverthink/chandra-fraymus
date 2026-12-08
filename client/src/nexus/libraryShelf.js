/**
 * Normalize studio shelf payloads for LibraryView so Media Hub's "finished work is in Library" promise is honest.
 * Pure: no fetch — unit-tested.
 */

const KIND_OF = ext => /png|jpe?g|gif|webp|svg/.test(ext) ? 'image' : /mp4|webm|mov/.test(ext) ? 'video' : /mp3|wav|flac|ogg|m4a/.test(ext) ? 'audio' : ext === 'glb' ? 'model' : 'document';

function ts(v) {
  if (v == null) return 0;
  if (typeof v === 'number') return v < 1e12 ? v * 1000 : v;
  const n = Date.parse(v);
  return Number.isFinite(n) ? n : 0;
}

/** Prefer a playable media URL; hermes sets `media` to the artifact stream and `download` to the library export zip. */
export function artifactHref(a) {
  if (!a) return null;
  if (typeof a.media === 'string' && a.media.startsWith('/')) return a.media;
  if (typeof a.download === 'string' && a.download.startsWith('/')) return a.download;
  if (a.kind && a.id) return `/api/hermes/artifacts/media?kind=${encodeURIComponent(a.kind)}&id=${encodeURIComponent(a.id)}`;
  return null;
}

/** Studio creation jobs → library rows. */
export function fromStudioJobs(jobs = []) {
  return (jobs || []).map(j => ({
    id: j.id,
    _source: 'studio',
    _label: j.title || j.request || j.id,
    status: j.status,
    kind: j.kind,
    style: j.style,
    package: j.output?.package || j.package || null,
    created_at: j.createdAt || j.created_at,
    _at: ts(j.createdAt || j.created_at),
  }));
}

/** Looks jobs (from GET /api/looks → jobs). */
export function fromLooksJobs(jobs = []) {
  return (jobs || []).map(j => ({
    id: j.id,
    _source: 'looks',
    _label: j.request || j.prompt || j.title || j.id,
    status: j.status,
    kind: j.kind || j.type || 'look',
    created_at: j.createdAt || j.created_at,
    _at: ts(j.createdAt || j.created_at),
  }));
}

/** Music jobs. */
export function fromMusic(songs = []) {
  return (songs || []).map(s => ({
    id: s.id,
    _source: 'music',
    _label: s.plan?.title || s.request || s.id,
    status: s.status,
    kind: 'audio',
    media: s.media || (s.file ? `/api/hermes/artifacts/media?kind=audio&id=${encodeURIComponent(s.file)}` : null),
    created_at: s.createdAt || s.created_at,
    _at: ts(s.createdAt || s.created_at),
  }));
}

/** Hermes shelf artifacts (images, video, audio, sites…). */
export function fromArtifacts(artifacts = []) {
  return (artifacts || []).map(a => ({
    id: a.id,
    _source: a.kind === 'site' ? 'site' : 'shelf',
    _label: a.title || a.id,
    status: 'ready',
    kind: a.kind || KIND_OF(String(a.id || '').split('.').pop()?.toLowerCase() || ''),
    media: artifactHref(a),
    created_at: a.at ? new Date(a.at).toISOString() : null,
    _at: ts(a.at),
  }));
}

/** Site CMS rows — public href only when the site is live/published. */
export function fromSites(sites = []) {
  return (sites || []).map(s => {
    const live = !!(s.live || s.published || s.status === 'published' || s.status === 'deployed');
    return {
      id: s.slug || s.id,
      _source: 'site',
      _label: s.brand?.name || s.name || s.slug || s.id,
      status: live ? 'published' : (s.status || 'draft'),
      kind: 'site',
      href: live && s.slug ? `/sites/${s.slug}/` : null,
      created_at: s.updatedAt || s.createdAt || s.updated_at || s.created_at,
      _at: ts(s.updatedAt || s.createdAt || s.updated_at || s.created_at),
    };
  });
}

/** App builder builds. */
export function fromAppBuilds(builds = []) {
  return (builds || []).map(b => ({
    id: b.id,
    _source: 'app',
    _label: b.plan?.name || b.name || b.request || b.id,
    status: b.status,
    kind: 'app',
    created_at: b.createdAt || b.created_at,
    _at: ts(b.createdAt || b.created_at),
  }));
}

/** Merge + newest-first sort for the Library shelf tabs. */
export function mergeShelf(...lists) {
  return lists.flat().filter(Boolean).sort((a, b) => (b._at || 0) - (a._at || 0));
}
