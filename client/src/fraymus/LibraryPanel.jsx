import { useEffect, useState } from 'react';
import { api, formatBytes } from './api.js';

// Everything Chandra has made on this machine: browse it all, open it, download it, take a bundle of how it was made,
// or export a kind (or everything) as one ZIP with an index. Server: server/hermes/free-tools.js (listing),
// server/library/export.js (download, bundle, export).
export const LIBRARY_KINDS = [
  { id: 'video', label: 'Films & video' }, { id: 'image', label: 'Pictures' }, { id: 'audio', label: 'Audio & music' },
  { id: 'model', label: '3-D models' }, { id: 'site', label: 'Sites, worlds & games' }, { id: 'take', label: 'Camera takes' },
  { id: 'document', label: 'Documents' }, { id: 'draft', label: 'Drafts' }, { id: 'wiki', label: 'Wikis' },
  { id: 'report', label: 'Reports' }, { id: 'skill', label: 'Skills' }, { id: 'client', label: 'API clients' },
];
const PAGE = 48;
const q = obj => Object.entries(obj).filter(([, v]) => v !== '' && v != null).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&');

export default function LibraryPanel({ onClose, onOpen }) {
  const [kind, setKind] = useState('');
  const [query, setQuery] = useState('');
  const [search, setSearch] = useState('');
  const [list, setList] = useState({ total: 0, counts: {}, matched: 0, artifacts: [], hasMore: false });
  const [loading, setLoading] = useState(false);
  const [estimate, setEstimate] = useState(null);
  const [error, setError] = useState('');

  useEffect(() => { const t = setTimeout(() => setSearch(query.trim()), 300); return () => clearTimeout(t); }, [query]);
  useEffect(() => {
    let stop = false;
    setLoading(true); setError(''); setEstimate(null);
    api(`/api/hermes/artifacts?${q({ limit: PAGE, kind, q: search })}`)
      .then(body => { if (!stop) setList(body); })
      .catch(e => { if (!stop) setError(e.message); })
      .finally(() => { if (!stop) setLoading(false); });
    api(`/api/library/export/estimate?${q({ kind, q: search })}`).then(e => { if (!stop) setEstimate(e); }).catch(() => {});
    return () => { stop = true; };
  }, [kind, search]);

  async function more() {
    setLoading(true);
    try {
      const body = await api(`/api/hermes/artifacts?${q({ limit: PAGE, offset: list.artifacts.length, kind, q: search })}`);
      setList(prev => ({ ...body, artifacts: prev.artifacts.concat(body.artifacts) }));
    } catch (e) { setError(e.message); } finally { setLoading(false); }
  }

  const exportHref = `/api/library/export?${q({ kind, q: search })}`;
  const scope = kind ? LIBRARY_KINDS.find(k => k.id === kind)?.label.toLowerCase() : search ? 'everything that matches' : 'the whole library';

  return (
    <div className="viewer-backdrop library-backdrop" onClick={onClose}>
      <div className="viewer library" role="dialog" aria-label="Library" onClick={event => event.stopPropagation()}>
        <div className="viewer-head">
          <div><strong>Library</strong> <span className="muted">{list.total} things made on this machine{list.counts?.audio > 40 ? ' (most of them the narrator’s voice clips, kept under Audio)' : ''}</span></div>
          <div className="viewer-actions"><button type="button" onClick={onClose}>Close</button></div>
        </div>
        <div className="library-tools">
          <input className="shelf-search" type="search" value={query} onChange={e => setQuery(e.target.value)} placeholder="Search titles, prompts and spoken lines…" aria-label="Search the library" />
          <div className="library-kinds">
            <button type="button" className={!kind ? 'on' : ''} onClick={() => setKind('')} title="Everything except the narrator's voice clips, which are under Audio">All {!kind && !search ? list.matched : ''}</button>
            {LIBRARY_KINDS.filter(k => list.counts?.[k.id]).map(k => (
              <button type="button" key={k.id} className={kind === k.id ? 'on' : ''} onClick={() => setKind(kind === k.id ? '' : k.id)}>{k.label} {list.counts[k.id]}</button>
            ))}
          </div>
          <div className="library-export">
            {estimate ? (estimate.fits
              ? <a className="viewer-link" href={exportHref} download>Export {scope} · {estimate.items} item{estimate.items === 1 ? '' : 's'} · {formatBytes(estimate.bytes)} (.zip with index)</a>
              : <span className="muted">Export of {scope} would be {formatBytes(estimate.bytes)}, more than one ZIP holds — pick a kind to export it in parts.</span>)
              : <span className="muted">Measuring the export…</span>}
            {!kind && !search && <a className="viewer-link" href="/api/library/export?kind=audio">Export every audio clip, narration included</a>}
          </div>
        </div>
        {error && <p className="muted">Could not read the library: {error}</p>}
        <div className="library-grid">
          {list.artifacts.map(item => (
            <div key={item.kind + item.id} className={`shelf-card kind-${item.kind}`}>
              <button type="button" className="library-open" onClick={() => onOpen(item)} title={item.kind === 'site' ? 'Opens in a new tab' : 'Opens here'}>
                {item.kind === 'image' && <img className="shelf-thumb" src={item.media} alt="" loading="lazy" />}
                {item.kind === 'video' && <video className="shelf-thumb" src={`${item.media}#t=0.5`} preload="metadata" muted playsInline />}
                <span className="shelf-kind">{item.siteType || item.kind}</span>
                <strong>{item.title}</strong>
                <span className="shelf-meta">{item.detail}</span>
              </button>
              <div className="library-actions">
                <a href={item.download} download>Download</a>
                <a href={`/api/library/bundle?${q({ kind: item.kind, id: item.id })}`} download title="The file, how it was made, and the folder it was made in">Bundle</a>
              </div>
            </div>
          ))}
        </div>
        <div className="library-foot">
          <span className="muted">{list.artifacts.length} of {list.matched ?? list.total} shown</span>
          {list.hasMore && <button type="button" onClick={more} disabled={loading}>{loading ? 'Loading…' : 'Show more'}</button>}
        </div>
      </div>
    </div>
  );
}
