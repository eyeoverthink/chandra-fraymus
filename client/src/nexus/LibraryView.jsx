import React, { useState, useEffect, useCallback, useRef } from 'react';
import {
  fromStudioJobs, fromLooksJobs, fromMusic, fromArtifacts, fromSites, fromAppBuilds, mergeShelf,
} from './libraryShelf.js';

const SOURCES = [
  { id: 'all', label: 'All' },
  { id: 'shelf', label: 'Studio shelf' },
  { id: 'studio', label: 'Studio jobs' },
  { id: 'looks', label: 'Looks' },
  { id: 'music', label: 'Music' },
  { id: 'site', label: 'Sites' },
  { id: 'app', label: 'App builds' },
  { id: 'commerce', label: 'Commerce Runs' },
  { id: 'workflows', label: 'Workflow Runs' },
  { id: 'outlier', label: 'Outlier Saves' },
  { id: 'threads', label: 'Agent Threads' },
];

const SOURCE_COLORS = {
  commerce: '#ec4899', apparel: '#ec4899', shopper: '#f59e0b', fixer: '#10b981',
  workflow: '#8b5cf6', outlier: '#eab308', thread: '#6366f1',
  studio: '#a78bfa', looks: '#c084fc', music: '#8b5cf6', shelf: '#14b8a6', site: '#22d3ee', app: '#f59e0b',
};

const SHELF_SOURCES = new Set(['shelf', 'studio', 'looks', 'music', 'site', 'app']);
const FETCH_MS = 12_000;

function timeAgo(ts) {
  if (!ts) return '';
  const diff = Date.now() - new Date(ts).getTime();
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  return `${Math.floor(hrs / 24)}d ago`;
}

/** Fetch JSON with a timeout; returns { ok, data, error } so empty ≠ failed. */
async function safe(url, label) {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(FETCH_MS) });
    if (!r.ok) return { ok: false, data: null, error: `${label}: HTTP ${r.status}` };
    return { ok: true, data: await r.json(), error: null };
  } catch (e) {
    console.error('library:', e.message);
    const timed = e.name === 'TimeoutError' || /aborted|timeout/i.test(e.message || '');
    return { ok: false, data: null, error: `${label}: ${timed ? 'timed out' : e.message}` };
  }
}

export default function LibraryView({ wsEvent, onOpenDrawer, onNavigate }) {
  const [source, setSource] = useState('all');
  const [items, setItems] = useState([]);
  const [search, setSearch] = useState('');
  const [expanded, setExpanded] = useState(null);
  const [errors, setErrors] = useState([]);
  const [loading, setLoading] = useState(false);
  const loadGen = useRef(0);

  const openStudio = () => {
    if (onNavigate) onNavigate('create');
    else onOpenDrawer?.('creation', 'Creation Studio');
  };

  const load = useCallback(() => {
    const gen = ++loadGen.current;
    setLoading(true);
    const fetches = [];
    const tags = [];
    const wantShelf = source === 'all' || source === 'shelf' || SHELF_SOURCES.has(source);
    const add = (label, p, map) => { tags.push(label); fetches.push(p.then(r => ({ ...r, label, map }))); };

    if (wantShelf && (source === 'all' || source === 'shelf' || source === 'studio')) {
      add('studio', safe('/api/studio/create/jobs?limit=60', 'studio'), d => fromStudioJobs(d?.jobs));
    }
    if (wantShelf && (source === 'all' || source === 'shelf' || source === 'looks')) {
      add('looks', safe('/api/looks', 'looks'), d => fromLooksJobs(d?.jobs));
    }
    if (wantShelf && (source === 'all' || source === 'shelf' || source === 'music')) {
      add('music', safe('/api/music?limit=60', 'music'), d => fromMusic(d?.songs));
    }
    if (wantShelf && (source === 'all' || source === 'shelf')) {
      add('images', safe('/api/hermes/artifacts?kind=image&limit=40', 'images'), d => fromArtifacts(d?.artifacts));
      add('videos', safe('/api/hermes/artifacts?kind=video&limit=40', 'videos'), d => fromArtifacts(d?.artifacts));
      add('audio', safe('/api/hermes/artifacts?kind=audio&limit=40', 'audio'), d => fromArtifacts(d?.artifacts));
    }
    if (wantShelf && (source === 'all' || source === 'shelf' || source === 'site')) {
      add('sites', safe('/api/sites/cms', 'sites'), d => fromSites(d?.sites));
      add('site-artifacts', safe('/api/hermes/artifacts?kind=site&limit=40', 'site-artifacts'), d => fromArtifacts(d?.artifacts));
    }
    if (wantShelf && (source === 'all' || source === 'shelf' || source === 'app')) {
      add('apps', safe('/api/agent/apps', 'apps'), d => fromAppBuilds(d?.builds));
    }

    if (source === 'all' || source === 'commerce') {
      add('commerce', safe('/api/commerce/runs', 'commerce'), d => (d?.runs || []).map(r => ({ ...r, _source: 'commerce', _label: r.topic || 'Content Pipeline', _at: Date.parse(r.created_at || 0) || 0 })));
      add('apparel', safe('/api/apparel/runs', 'apparel'), d => (d?.runs || []).map(r => ({ ...r, _source: 'apparel', _label: r.niche || 'Apparel Pipeline', _at: Date.parse(r.created_at || 0) || 0 })));
      add('shopper', safe('/api/shopper/runs', 'shopper'), d => (d?.runs || []).map(r => ({ ...r, _source: 'shopper', _label: r.store_url || 'Mystery Shopper', _at: Date.parse(r.created_at || 0) || 0 })));
      add('fixer', safe('/api/fixer/runs', 'fixer'), d => (d?.runs || []).map(r => ({ ...r, _source: 'fixer', _label: 'Store Fixer', _at: Date.parse(r.created_at || 0) || 0 })));
    }
    if (source === 'all' || source === 'outlier') {
      add('outlier', safe('/api/youtube/board', 'outlier'), d => (d?.items || []).map(r => ({
        ...r, _source: 'outlier', _label: r.title || 'Outlier Video',
        created_at: r.saved_at || r.created_at, _at: Date.parse(r.saved_at || r.created_at || 0) || 0,
      })));
    }
    if (source === 'all' || source === 'threads') {
      add('threads', safe('/api/fleet/threads', 'threads'), d => (d?.threads || []).map(r => ({
        ...r, _source: 'thread', _label: r.title || `Thread ${r.id?.slice(0, 8)}`,
        _at: Date.parse(r.created_at || 0) || 0,
      })));
    }
    if (source === 'all' || source === 'workflows') {
      add('workflows', safe('/api/workflows', 'workflows'), d => (d?.workflows || []).map(r => ({
        ...r, _source: 'workflow', _label: r.name || `Workflow ${r.id?.slice(0, 8)}`,
        _at: Date.parse(r.created_at || 0) || 0,
      })));
    }

    Promise.all(fetches).then(results => {
      if (gen !== loadGen.current) return;   // superseded by a newer tab/source
      const errs = results.filter(r => !r.ok).map(r => r.error).filter(Boolean);
      const lists = results.filter(r => r.ok).map(r => {
        try { return r.map(r.data) || []; } catch (e) { errs.push(`${r.label}: ${e.message}`); return []; }
      });
      let merged = mergeShelf(...lists);
      if (source !== 'all' && source !== 'shelf') merged = merged.filter(i => i._source === source || (source === 'commerce' && ['commerce', 'apparel', 'shopper', 'fixer'].includes(i._source)));
      if (source === 'shelf') merged = merged.filter(i => SHELF_SOURCES.has(i._source));
      setErrors(errs);
      setItems(merged);
      setLoading(false);
    });
  }, [source]);

  useEffect(() => { load(); }, [load]);
  useEffect(() => { if (wsEvent?.type) load(); }, [wsEvent, load]);

  const filtered = search
    ? items.filter(i => (i._label || '').toLowerCase().includes(search.toLowerCase()) || (i._source || '').includes(search.toLowerCase()) || String(i.id || '').includes(search.toLowerCase()))
    : items;

  const statusColor = (s) => ['done', 'completed', 'ready', 'published'].includes(s) ? '#22c55e' : ['error', 'failed'].includes(s) ? '#ef4444' : s === 'running' || s === 'queued' ? '#f59e0b' : '#666';

  return (
    <div style={{ padding: 32, maxWidth: 1100, margin: '0 auto' }}>
      <div style={{ marginBottom: 24 }}>
        <h2 style={{ fontSize: 24, fontWeight: 700, color: '#e0e0e8', marginBottom: 4 }}>Library</h2>
        <p style={{ fontSize: 13, color: '#666' }}>Studio shelf (jobs, looks, music, sites, app builds, media files) plus commerce, workflows, outliers, and threads</p>
      </div>

      <div style={{ display: 'flex', gap: 8, marginBottom: 16, flexWrap: 'wrap' }}>
        {SOURCES.map(s => (
          <button key={s.id} onClick={() => setSource(s.id)} style={{
            padding: '6px 14px', borderRadius: 8, border: '1px solid',
            borderColor: source === s.id ? '#a78bfa' : '#333',
            background: source === s.id ? '#a78bfa15' : '#111118',
            color: source === s.id ? '#a78bfa' : '#888',
            cursor: 'pointer', fontSize: 12, fontWeight: 500,
          }}>{s.label}</button>
        ))}
      </div>

      <div style={{ marginBottom: 16 }}>
        <input value={search} onChange={e => setSearch(e.target.value)} placeholder="Search library..."
          style={{
            width: '100%', padding: '10px 14px', borderRadius: 8,
            border: '1px solid #333', background: '#111118', color: '#e0e0e8', fontSize: 13,
          }} />
      </div>

      {errors.length > 0 && (
        <div role="status" style={{ fontSize: 12, color: '#f59e0b', marginBottom: 12, background: '#1a1408', border: '1px solid #3f2e0a', borderRadius: 8, padding: '8px 12px' }}>
          Some sources did not load: {errors.join(' · ')}
        </div>
      )}

      <div style={{ fontSize: 12, color: '#666', marginBottom: 12 }}>{loading ? 'Loading… · ' : ''}{filtered.length} items</div>

      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        {filtered.length === 0 && !loading && <div style={{ color: '#555', fontSize: 13, textAlign: 'center', padding: 40 }}>{errors.length ? 'Could not load this shelf.' : 'No items found.'}</div>}
        {filtered.slice(0, 120).map((item, i) => {
          const color = SOURCE_COLORS[item._source] || '#a78bfa';
          const isExpanded = expanded === (item.id || i);
          return (
            <div key={`${item._source}-${item.id || i}`}
              onClick={() => setExpanded(isExpanded ? null : (item.id || i))}
              style={{
                background: '#111118', borderRadius: 10, padding: '14px 16px',
                border: `1px solid ${isExpanded ? color + '40' : '#222'}`,
                cursor: 'pointer', transition: 'border-color 0.15s',
              }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                <span style={{
                  fontSize: 9, padding: '2px 8px', borderRadius: 10,
                  background: color + '20', color, fontWeight: 600, textTransform: 'uppercase',
                  flexShrink: 0,
                }}>{item._source}</span>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontSize: 13, color: '#e0e0e8', fontWeight: 500, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                    {item._label}
                  </div>
                </div>
                {item.status && (
                  <span style={{ fontSize: 10, color: statusColor(item.status), fontWeight: 600, flexShrink: 0 }}>
                    {item.status}
                  </span>
                )}
                <span style={{ fontSize: 10, color: '#555', flexShrink: 0 }}>
                  {timeAgo(item.created_at || item.saved_at || (item._at ? new Date(item._at).toISOString() : null))}
                </span>
              </div>
              {isExpanded && (
                <div style={{ marginTop: 10, paddingTop: 10, borderTop: '1px solid #1a1a2e' }} onClick={e => e.stopPropagation()}>
                  {item.kind && <div style={{ fontSize: 11, color: '#888' }}>Kind: {item.kind}{item.style ? ` · ${item.style}` : ''}</div>}
                  {item.score != null && <div style={{ fontSize: 11, color: '#888' }}>Score: {item.score}/10</div>}
                  {item.grade && <div style={{ fontSize: 11, color: '#888' }}>Grade: {item.grade}</div>}
                  {item.outlier_tier && <div style={{ fontSize: 11, color: '#888' }}>Tier: {item.outlier_tier} ({item.outlier_ratio}x)</div>}
                  {item.view_count && <div style={{ fontSize: 11, color: '#888' }}>Views: {item.view_count?.toLocaleString()}</div>}
                  {item.stages && typeof item.stages === 'object' && (
                    <div style={{ fontSize: 11, color: '#888' }}>Stages: {Object.keys(item.stages).join(' → ')}</div>
                  )}
                  {item.nodes && <div style={{ fontSize: 11, color: '#888' }}>Nodes: {Array.isArray(item.nodes) ? item.nodes.length : '—'}</div>}
                  {item.agent_id && <div style={{ fontSize: 11, color: '#888' }}>Agent: {item.agent_id}</div>}
                  {item.media && <div style={{ marginTop: 6 }}><a href={item.media} target="_blank" rel="noopener noreferrer" style={{ color: '#93c5fd', fontSize: 12 }}>Open media</a></div>}
                  {item.href && <div style={{ marginTop: 6 }}><a href={item.href} target="_blank" rel="noopener noreferrer" style={{ color: '#93c5fd', fontSize: 12 }}>Open site</a></div>}
                  {item.package && <div style={{ marginTop: 6 }}><a href={item.package} target="_blank" rel="noopener noreferrer" style={{ color: '#93c5fd', fontSize: 12 }}>Package manifest</a>
                    <button type="button" onClick={openStudio} style={{ marginLeft: 10, fontSize: 11, background: 'none', border: '1px solid #333', color: '#c4b5fd', borderRadius: 6, padding: '2px 8px', cursor: 'pointer' }}>Open Studio</button>
                  </div>}
                  {item._source === 'studio' && (
                    <button type="button" onClick={openStudio} style={{ marginTop: 8, fontSize: 11, background: 'none', border: '1px solid #333', color: '#c4b5fd', borderRadius: 6, padding: '4px 10px', cursor: 'pointer' }}>Review in Creation Studio</button>
                  )}
                  <pre style={{
                    marginTop: 8, fontSize: 10, color: '#666', whiteSpace: 'pre-wrap',
                    maxHeight: 200, overflow: 'auto', background: '#0a0a14',
                    padding: 8, borderRadius: 6,
                  }}>
                    {JSON.stringify(item, (k, v) => k.startsWith('_') ? undefined : v, 2)}
                  </pre>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
