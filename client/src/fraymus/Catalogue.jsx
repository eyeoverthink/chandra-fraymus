import { useEffect, useMemo, useState } from 'react';

/**
 * Everything Chandra can do, read live from the shared tool registry (GET /api/fleet/tools) — nothing here is written
 * by hand except which group lands in which section. A new tool appears by itself; a group nobody mapped goes to
 * "Everything else". Picking a tool puts a starter sentence naming it in the command box (the agent's tool ranking
 * puts a tool the task names first); tools that stop for your approval are marked.
 */

const SECTIONS = [
  { id: 'make', label: 'Make', about: 'films, pictures, music, 3-D, worlds, games, pages', groups: ['studio', 'looks', 'world', 'creation', 'videostudio', 'video', 'media', 'tts', 'simulation'] },
  { id: 'research', label: 'Research & read', about: 'the web, offline library and maps, files, YouTube, trends', groups: ['hermes', 'nomad', 'kolibri', 'map', 'weather', 'browser', 'youtube', 'trends', 'attachment', 'stt', 'ocr'] },
  { id: 'store', label: 'Store & sell', about: 'Shopify products, apparel, store audits and fixes', groups: ['commerce', 'apparel', 'shopper', 'fixer'] },
  { id: 'email', label: 'Email', about: 'read, search, draft and send mail (sending asks you first)', groups: ['email'] },
  { id: 'publish', label: 'Publish & audience', about: 'distribution, calendar, A/B tests, repurposing, streaming, analytics', groups: ['social', 'distribution', 'audience', 'analytics', 'calendar', 'ab-testing', 'repurpose', 'streaming'] },
  { id: 'think', label: 'Think & decide', about: 'reasoning, logic chains, debates, goals, the intelligence stack', groups: ['intelligence', 'chain', 'fraymus-mind', 'fraymus-dreams', 'fraymus-autonomy', 'fraymus-protocol', 'cross-tab', 'nexus'] },
  { id: 'improve', label: 'Improve itself', about: 'skills it made, self-modification, evolution, verification', groups: ['skill', 'evolution', 'rsi', 'fraymus-ouroboros', 'fraymus-immune', 'replay'] },
  { id: 'remember', label: 'Remember', about: 'memory, facts, knowledge stores, records', groups: ['vertiso-memory', 'akashic', 'fraymus-data', 'fraymus-ledger', 'fraynix', 'carbon', 'fraymus-encoding'] },
  { id: 'agents', label: 'Agents & machines', about: 'the fleet, the bus, the mesh, other machines', groups: ['fleet', 'mesh', 'bridge', 'fraymus-dispatch', 'fraymus-identity', 'fraymus-integrity'] },
];
const OTHER = { id: 'other', label: 'Everything else', about: 'tools in groups not sorted above' };

const pretty = name => name.replace(/^fraymus\./, '').replace(/[._]/g, ' ').replace(/\b\w/, c => c.toUpperCase());
const firstSentence = d => { const s = String(d || '').replace(/\s+/g, ' ').trim(); const m = s.match(/^.{20,}?[.!?](\s|$)/); return (m ? m[0] : s).slice(0, 150).trim(); };

export default function Catalogue({ onPick, disabled }) {
  const [tools, setTools] = useState(null);
  const [error, setError] = useState(null);
  const [open, setOpen] = useState(null);
  const [query, setQuery] = useState('');

  useEffect(() => {
    let stop = false, t = null, tries = 0;
    const load = () => fetch('/api/fleet/tools').then(r => r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`)))
      .then(d => { if (!stop) { setTools(d.tools || []); setError(null); } })
      .catch(e => { if (stop) return; setError(e.message); if (++tries < 15) t = setTimeout(load, 4000); });
    load();
    return () => { stop = true; clearTimeout(t); };
  }, []);

  const bySection = useMemo(() => {
    const out = new Map([...SECTIONS, OTHER].map(s => [s.id, []]));
    for (const tool of tools || []) {
      const group = tool.group || tool.name.split(/[._]/)[0];
      const section = SECTIONS.find(s => s.groups.includes(group)) || OTHER;
      out.get(section.id).push(tool);
    }
    // a section lists its main groups first (the order in SECTIONS), then by name within a group
    const rank = t => { const g = t.group || t.name.split(/[._]/)[0]; const s = SECTIONS.find(x => x.groups.includes(g)); return s ? s.groups.indexOf(g) : 0; };
    // tools that only check on or list things (…status, …list, …history) come after the tools that do something
    const helper = t => /(status|list|stats|history|get|check)$/i.test(t.name) ? 1 : 0;
    for (const list of out.values()) list.sort((a, b) => helper(a) - helper(b) || rank(a) - rank(b) || a.name.localeCompare(b.name));
    return out;
  }, [tools]);

  const q = query.trim().toLowerCase();
  const matches = q ? (tools || []).filter(t => `${t.name} ${t.group} ${t.description}`.toLowerCase().includes(q)).slice(0, 60) : null;
  const shown = matches || (open ? bySection.get(open) : null);

  if (!tools) return <div className="catalogue"><p className="catalogue-note">{error ? `Waiting for Chandra to list what it can do (${error})…` : 'Reading what Chandra can do…'}</p></div>;

  return (
    <div className="catalogue">
      <div className="catalogue-head">
        <b>Everything it can do</b>
        <span>{tools.length} tools, read live from the system — or just ask in your own words</span>
        <input type="search" value={query} onChange={e => setQuery(e.target.value)} placeholder="Find a tool: email, video, store, map…" aria-label="Find a tool" />
      </div>
      {!q && (
        <div className="catalogue-sections" role="tablist">
          {[...SECTIONS, OTHER].filter(s => bySection.get(s.id).length).map(s => (
            <button type="button" role="tab" key={s.id} aria-selected={open === s.id} className={open === s.id ? 'on' : ''} onClick={() => setOpen(open === s.id ? null : s.id)} title={s.about}>
              {s.label} <small>{bySection.get(s.id).length}</small>
            </button>
          ))}
        </div>
      )}
      {q && !matches.length && <p className="catalogue-note">No tool matches "{query}". Ask anyway — the agent can combine tools, and if nothing fits it will say so.</p>}
      {shown && (
        <div className="catalogue-tools">
          {shown.map(tool => (
            <button type="button" key={tool.name} disabled={disabled} onClick={() => onPick(`Use ${tool.name}: `)} title={tool.description}>
              <span className="catalogue-name">{pretty(tool.name)}{tool.approval !== 'no' && <em title={tool.approval === 'when' ? 'asks you first in some cases' : 'asks you first'}>asks first</em>}</span>
              <span className="catalogue-about">{firstSentence(tool.description)}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
