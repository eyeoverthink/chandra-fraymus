import React, { useState, useEffect, useCallback } from 'react';

// System Settings — what the server really runs with, and the controls that really act.
// Every number here comes from an API; every button reports what the server answered (or why it failed).
// The old "Active Model" picker wrote a value nothing in the server read and was removed (2026-12-06):
// model calls go through the model pool (MODEL_HOSTS), shown read-only in the Models tab.

function fmt(bytes) {
  if (!bytes) return '—';
  if (bytes > 1e9) return (bytes / 1e9).toFixed(1) + ' GB';
  if (bytes > 1e6) return (bytes / 1e6).toFixed(1) + ' MB';
  return (bytes / 1e3).toFixed(0) + ' KB';
}

function uptime(secs) {
  if (!secs) return '—';
  const h = Math.floor(secs / 3600);
  const m = Math.floor((secs % 3600) / 60);
  const s = Math.floor(secs % 60);
  return h > 0 ? `${h}h ${m}m` : m > 0 ? `${m}m ${s}s` : `${s}s`;
}

const minutes = (ms) => (ms == null ? '—' : `${(ms / 60000).toFixed(ms < 600000 ? 1 : 0)} min`);
const when = (ms) => (ms ? new Date(ms).toLocaleString() : '—');

function tunableValue(t) {
  if (t.value == null) return '—';
  if (t.unit === 'ms') return minutes(t.value);
  return `${t.value}${t.unit ? ' ' + t.unit : ''}`;
}

// What switching to each mode does (server/awareness/protocol-engine.js; same wording as the status strip).
const PROTOCOL_EFFECTS = {
  sentinel: 'Default. Daemon cycles at their normal pace, normal reflection depth, narrator every ~45 s.',
  deep_work: 'Cycles 1.2× as often, reflection 1.5× deeper; narrator quiet except audits, retirements and your own lines.',
  creative: 'Cycles 1.3× as often, reflection 1.2× deeper; narrator skips routine digests.',
  research: 'Cycles at 0.8× pace, reflection 1.4× deeper; narrator a little less often.',
  lockdown: 'Autonomous work paused: no goals, motor actions, autonomous reflection or self-modification. You stay in control.',
};

async function getJson(url) {
  const r = await fetch(url);
  const d = await r.json().catch(e => ({ error: `unreadable reply: ${e.message}` }));
  if (!r.ok || d?.error) throw new Error(d?.error || `${url}: HTTP ${r.status}`);
  return d;
}

const Card = ({ children, style }) => (
  <div style={{ background: '#111118', borderRadius: 12, padding: 16, border: '1px solid #222', marginBottom: 16, ...style }}>{children}</div>
);

const Stat = ({ label, value, color }) => (
  <div style={{ background: '#111118', borderRadius: 8, padding: '10px 14px', border: '1px solid #222' }}>
    <div style={{ fontSize: 10, color: '#666', marginBottom: 2 }}>{label}</div>
    <div style={{ fontSize: 14, fontWeight: 600, color: color || '#e0e0e8' }}>{value}</div>
  </div>
);

const Btn = ({ onClick, color, children, disabled }) => (
  <button onClick={onClick} disabled={disabled} style={{
    background: `${color}20`, border: `1px solid ${color}40`, borderRadius: 6,
    padding: '6px 16px', color, cursor: disabled ? 'wait' : 'pointer', fontSize: 12, fontWeight: 500,
  }}>{children}</button>
);

const Toggle = ({ label, active, onToggle, offLabel, onLabel, busy }) => (
  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '12px 0', borderBottom: '1px solid #1a1a2e' }}>
    <div>
      <div style={{ fontSize: 13, fontWeight: 500, color: '#e0e0e8' }}>{label}</div>
      <div style={{ fontSize: 11, color: active ? '#22c55e' : '#666', marginTop: 2 }}>{active ? onLabel : offLabel}</div>
    </div>
    <Btn onClick={onToggle} color={active ? '#ef4444' : '#22c55e'} disabled={busy}>{busy ? '…' : active ? 'Stop' : 'Start'}</Btn>
  </div>
);

export default function SettingsPanel({ wsEvent, onOpenPanel }) {
  const [settings, setSettings] = useState(null);
  const [diag, setDiag] = useState(null);
  const [autonomy, setAutonomy] = useState(null);
  const [daemon, setDaemon] = useState(null);
  const [protocols, setProtocols] = useState(null);
  const [pool, setPool] = useState(null);
  const [tunables, setTunables] = useState(null);
  const [loadErrors, setLoadErrors] = useState({});
  const [busy, setBusy] = useState('');
  const [note, setNote] = useState(null); // { ok, text }
  const [tab, setTab] = useState('general');

  const load = useCallback(() => {
    const sources = [
      ['settings', '/api/settings', setSettings],
      ['diagnostics', '/api/settings/diagnostics', setDiag],
      ['autonomy', '/api/fraymus/autonomy/status', setAutonomy],
      ['daemon', '/api/daemon/status', setDaemon],
      ['protocol', '/api/awareness/protocol/list', d => setProtocols(d.protocols || [])],
      ['model pool', '/api/intelligence/model-pool', setPool],
      ['tunables', '/api/intelligence/tunables', d => setTunables(d.tunables || [])],
    ];
    for (const [name, url, set] of sources) {
      getJson(url)
        .then(d => { set(d); setLoadErrors(e => { const n = { ...e }; delete n[name]; return n; }); })
        .catch(e => setLoadErrors(prev => ({ ...prev, [name]: e.message })));
    }
  }, []);

  useEffect(() => { load(); }, [load]);
  useEffect(() => {
    if (wsEvent?.type && ['health', 'daemon', 'autonomy'].includes(wsEvent.type)) load();
  }, [wsEvent, load]);

  // Every control goes through here: the button shows it is working, and the panel says what came back.
  const act = async (key, url, body, describe) => {
    setBusy(key); setNote(null);
    try {
      const r = await fetch(url, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body || {}),
      });
      const d = await r.json().catch(e => ({ error: `unreadable reply: ${e.message}` }));
      if (!r.ok || d?.error) throw new Error(d?.error || `HTTP ${r.status}`);
      if (d?.activated === false) throw new Error(d.error || 'not activated');
      setNote({ ok: true, text: describe ? describe(d) : 'Done.' });
    } catch (e) {
      setNote({ ok: false, text: `${key}: ${e.message}` });
    } finally {
      setBusy('');
      load();
    }
  };

  const TABS = [
    { id: 'general', label: 'General', icon: '⚙' },
    { id: 'controls', label: 'Controls', icon: '⟳' },
    { id: 'protocol', label: 'Protocol', icon: '◎' },
    { id: 'models', label: 'Models', icon: '◈' },
    { id: 'tunables', label: 'Tunables', icon: '≡' },
    { id: 'diagnostics', label: 'Diagnostics', icon: '♦' },
  ];

  const activeProtocol = protocols?.find(p => p.active);
  const gate = daemon?.consciousnessGate;
  const errs = Object.entries(loadErrors);

  const openLink = (key, label) => onOpenPanel
    ? <button onClick={() => onOpenPanel(key)} style={{ background: 'none', border: 'none', color: '#22c55e', cursor: 'pointer', padding: 0, fontSize: 'inherit', textDecoration: 'underline' }}>{label}</button>
    : <b style={{ color: '#e0e0e8' }}>{label}</b>;

  return (
    <div style={{ padding: 24 }}>
      <h2 style={{ fontSize: 20, fontWeight: 700, color: '#22c55e', marginBottom: 4 }}>System Settings</h2>
      <p style={{ fontSize: 12, color: '#666', marginBottom: 20 }}>
        What this server is running with, and the switches that really change it: autonomy, the evolution daemon, the
        protocol mode. Models and tunables are shown read-only here; they are changed in their own panels.
      </p>

      <div style={{ display: 'flex', gap: 4, marginBottom: 16, flexWrap: 'wrap' }}>
        {TABS.map(t => (
          <button key={t.id} onClick={() => setTab(t.id)} style={{
            padding: '8px 14px', border: 'none', borderRadius: 8, cursor: 'pointer',
            fontSize: 12, fontWeight: tab === t.id ? 600 : 400,
            background: tab === t.id ? '#22c55e22' : '#111118',
            color: tab === t.id ? '#22c55e' : '#888',
          }}>
            {t.icon} {t.label}
          </button>
        ))}
      </div>

      {note && (
        <div style={{ fontSize: 12, padding: '8px 12px', borderRadius: 6, marginBottom: 12, background: note.ok ? '#0f1f17' : '#1a0a0a', color: note.ok ? '#86efac' : '#fca5a5' }}>
          {note.text}
        </div>
      )}
      {errs.length > 0 && (
        <div style={{ fontSize: 12, padding: '8px 12px', borderRadius: 6, marginBottom: 12, background: '#1a0a0a', color: '#fca5a5' }}>
          {errs.map(([k, m]) => <div key={k}>Could not load {k}: {m}</div>)}
        </div>
      )}

      {tab === 'general' && settings && (
        <div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 8, marginBottom: 20 }}>
            <Stat label="Server" value={`${settings.server?.host}:${settings.server?.port}`} color="#22c55e" />
            <Stat label="Uptime" value={uptime(settings.server?.uptime)} color="#6366f1" />
            <Stat label="PID" value={settings.server?.pid} />
            <Stat label="Heap Used" value={fmt(settings.memory?.heapUsed)} color="#f59e0b" />
            <Stat label="Heap Total" value={fmt(settings.memory?.heapTotal)} />
            <Stat label="RSS" value={fmt(settings.memory?.rss)} color="#ec4899" />
          </div>
          <Card>
            <div style={{ fontSize: 13, fontWeight: 600, color: '#6366f1', marginBottom: 8 }}>Running with</div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6, fontSize: 12 }}>
              <Row k="Protocol mode" v={activeProtocol ? activeProtocol.label : '—'} />
              <Row k="Autonomy engine" v={autonomy ? (autonomy.running ? `running · generation ${autonomy.generation ?? '?'}` : 'stopped') : '—'} />
              <Row k="Evolution daemon" v={daemon ? (daemon.running ? `running · ${daemon.cyclesRun ?? 0} cycles · every ${minutes(daemon.effectiveCycleMs ?? daemon.cycleMs)}` : 'stopped') : '—'} />
              <Row k="First model machine" v={pool?.hosts?.[0] ? `${pool.hosts[0].name} · ${pool.hosts[0].defaultModel}` : '—'} />
              <Row k="This PC's Ollama" v={settings.server?.ollamaUrl} />
            </div>
          </Card>
        </div>
      )}

      {tab === 'controls' && (
        <div>
          <Card>
            <div style={{ fontSize: 14, fontWeight: 600, color: '#a78bfa', marginBottom: 8 }}>Autonomy Engine</div>
            <Toggle
              label="Kuramoto Sync + Intelligence Loop"
              active={!!autonomy?.running}
              busy={busy === 'autonomy'}
              onToggle={() => act('autonomy', `/api/fraymus/autonomy/${autonomy?.running ? 'stop' : 'start'}`, null,
                d => (d.stopped ? 'Autonomy engine stopped.' : `Autonomy engine started (generation ${d.generation ?? '?'}).`))}
              onLabel={`Generation ${autonomy?.generation ?? '?'} · fitness ${autonomy?.fitness != null ? autonomy.fitness.toFixed(2) : '?'} · phase sync R ${autonomy?.phaseSync?.R != null ? autonomy.phaseSync.R.toFixed(3) : '?'}`}
              offLabel="Autonomy stopped"
            />
            <div style={{ marginTop: 12 }}>
              <Btn color="#6366f1" disabled={busy === 'sync'} onClick={() => act('sync', '/api/fraymus/autonomy/sync', null,
                d => `Phase sync run: R = ${d.R != null ? Number(d.R).toFixed(3) : '?'}.`)}>Force Sync</Btn>
            </div>
          </Card>

          <Card>
            <div style={{ fontSize: 14, fontWeight: 600, color: '#f59e0b', marginBottom: 8 }}>Evolution Daemon</div>
            <Toggle
              label="Background dream, prompt evolution, reflection, goals"
              active={!!daemon?.running}
              busy={busy === 'daemon'}
              onToggle={() => act('daemon', `/api/daemon/${daemon?.running ? 'stop' : 'start'}`, null,
                () => (daemon?.running ? 'Daemon stopped.' : 'Daemon started.'))}
              onLabel={`${daemon?.cyclesRun ?? 0} cycles since start · every ${minutes(daemon?.effectiveCycleMs ?? daemon?.cycleMs)} (base ${minutes(daemon?.baseCycleMs ?? daemon?.cycleMs)})`}
              offLabel="Daemon stopped"
            />
            {daemon?.running && (
              <div style={{ fontSize: 11, color: '#888', marginTop: 8, lineHeight: 1.6 }}>
                Last cycle {when(daemon.lastCycleAt)} · next {when(daemon.nextCycleAt)}
                {gate && <> · consciousness gate {gate.tier} (cycle ×{gate.cycleMultiplier}{gate.stale ? ', stale' : ''})</>}
                <div>The interval is the base × the consciousness gate × the adaptive strategy × the protocol mode, so it is rarely the base.</div>
              </div>
            )}
            <div style={{ marginTop: 12 }}>
              <Btn color="#f59e0b" disabled={busy === 'cycle'} onClick={() => act('cycle', '/api/daemon/cycle', null,
                () => 'Daemon cycle finished.')}>{busy === 'cycle' ? 'Running a cycle… (can take minutes)' : 'Run one cycle now'}</Btn>
            </div>
          </Card>

          <Card>
            <div style={{ fontSize: 14, fontWeight: 600, color: '#ec4899', marginBottom: 8 }}>Reflection</div>
            <div style={{ fontSize: 11, color: '#888', marginBottom: 10 }}>
              Runs one reflection now (calls the model; may take a few minutes). Automatic reflections are spaced by the
              tunable <code>reflection.min_interval_ms</code> (see Tunables).
            </div>
            <Btn color="#ec4899" disabled={busy === 'reflect'} onClick={() => act('reflect', '/api/intelligence/reflect', null,
              d => (d?.skipped ? `Reflection skipped: ${d.reason || 'no reason given'}.` : `Reflection done: ${Array.isArray(d?.actions) ? d.actions.length : (d?.actionsTaken ?? 0)} actions.`))}>
              {busy === 'reflect' ? 'Reflecting…' : 'Trigger Reflection'}
            </Btn>
          </Card>
        </div>
      )}

      {tab === 'protocol' && (
        <div>
          <p style={{ fontSize: 12, color: '#888', marginBottom: 12, lineHeight: 1.6 }}>
            The protocol mode changes how often the daemon cycles, whether autonomous work runs at all, how deep reflection
            goes and how often the narrator speaks. It is kept across restarts. The same switch is in the status strip.
          </p>
          {!protocols && !loadErrors.protocol && <div style={{ fontSize: 12, color: '#666' }}>Loading…</div>}
          {(protocols || []).map(p => (
            <Card key={p.name} style={{ border: `1px solid ${p.active ? '#22c55e60' : '#222'}`, padding: 12, marginBottom: 8 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12 }}>
                <div>
                  <div style={{ fontSize: 13, fontWeight: 600, color: p.active ? '#22c55e' : '#e0e0e8' }}>
                    {p.label}{p.active && <span style={{ fontSize: 10, marginLeft: 8 }}>ACTIVE</span>}
                  </div>
                  <div style={{ fontSize: 11, color: '#aaa', marginTop: 2 }}>{PROTOCOL_EFFECTS[p.name] || p.description}</div>
                  <div style={{ fontSize: 10, color: '#666', marginTop: 4 }}>
                    autonomy ×{p.modifiers?.autonomyScale} · reflection depth ×{p.modifiers?.intelligenceDepth} · narrator ×{p.modifiers?.nudgeFrequency} · interruptions {p.modifiers?.interruptionLevel}
                  </div>
                </div>
                {!p.active && (
                  <Btn color={p.name === 'lockdown' ? '#ef4444' : '#22c55e'} disabled={!!busy}
                    onClick={() => act(`protocol ${p.name}`, '/api/awareness/protocol/activate', { protocol: p.name, reason: 'operator (settings panel)' },
                      d => `Protocol switched to ${d.protocol}${d.previous ? ` (was ${d.previous})` : ''}.`)}>
                    {busy === `protocol ${p.name}` ? '…' : 'Switch'}
                  </Btn>
                )}
              </div>
            </Card>
          ))}
        </div>
      )}

      {tab === 'models' && (
        <div>
          <p style={{ fontSize: 12, color: '#888', marginBottom: 12, lineHeight: 1.6 }}>
            Model calls go through the model pool: machines are tried in this order, and a call goes to the first one that
            can finish it in time. The order and machines come from <code>MODEL_HOSTS</code> in <code>.env</code>; there is
            no per-app model switch. Calls, speeds and failures are in the {openLink('model-router', 'Model Pool')} panel.
          </p>
          {!pool && !loadErrors['model pool'] && <div style={{ fontSize: 12, color: '#666' }}>Loading…</div>}
          {(pool?.hosts || []).map((h, i) => (
            <Card key={h.name} style={{ padding: 12, marginBottom: 8 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <div>
                  <div style={{ fontSize: 13, fontWeight: 600, color: '#e0e0e8' }}>{i + 1}. {h.name} <span style={{ fontSize: 11, color: '#888', fontWeight: 400 }}>({h.address})</span></div>
                  <div style={{ fontSize: 11, color: '#aaa', marginTop: 2 }}>
                    default model {h.defaultModel} · slots {String(h.slots)}{h.slow > 1 ? ` · CPU-slow ×${h.slow}` : ''} · context {h.ctx ?? '—'}
                  </div>
                  {!h.healthy && <div style={{ fontSize: 11, color: '#fca5a5', marginTop: 2 }}>Not used now: {h.why || 'no reason given'}</div>}
                </div>
                <span title={h.healthy ? 'healthy' : 'not healthy'} style={{ width: 10, height: 10, borderRadius: '50%', background: h.healthy ? '#22c55e' : '#ef4444', flexShrink: 0 }} />
              </div>
            </Card>
          ))}
          {pool?.refused?.length > 0 && (
            <div style={{ fontSize: 11, color: '#fcd34d', marginTop: 8 }}>
              Refused entries in MODEL_HOSTS: {pool.refused.map(r => (typeof r === 'string' ? r : `${r.name || r.entry} (${r.why || r.reason || '?'})`)).join(', ')}
            </div>
          )}
        </div>
      )}

      {tab === 'tunables' && (
        <div>
          <p style={{ fontSize: 12, color: '#888', marginBottom: 12, lineHeight: 1.6 }}>
            Live knobs the self-modification kernel experiments with (and you may set). Shown read-only here; to change
            one or start an experiment use the {openLink('selfmod', 'Self-Modification')} panel. "source" says who set the value last.
          </p>
          {!tunables && !loadErrors.tunables && <div style={{ fontSize: 12, color: '#666' }}>Loading…</div>}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            {(tunables || []).map(t => {
              const moved = t.value !== t.default;
              return (
                <div key={t.name} style={{ background: '#111118', borderRadius: 8, padding: '10px 14px', border: `1px solid ${moved ? '#f59e0b40' : '#222'}` }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, fontSize: 12 }}>
                    <code style={{ color: '#e0e0e8' }}>{t.name}</code>
                    <span style={{ color: moved ? '#f59e0b' : '#22c55e', fontWeight: 600 }}>{tunableValue(t)}</span>
                  </div>
                  <div style={{ fontSize: 10, color: '#888', marginTop: 4 }}>
                    default {tunableValue({ ...t, value: t.default })} · range {tunableValue({ ...t, value: t.min })}–{tunableValue({ ...t, value: t.max })} · source {t.source}
                  </div>
                  {t.effect && <div style={{ fontSize: 11, color: '#aaa', marginTop: 2 }}>{t.effect}</div>}
                </div>
              );
            })}
          </div>
        </div>
      )}

      {tab === 'diagnostics' && diag && (
        <div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, 1fr)', gap: 8, marginBottom: 20 }}>
            <Stat label="Node.js" value={diag.nodeVersion} color="#22c55e" />
            <Stat label="Platform" value={`${diag.platform} / ${diag.arch}`} />
            <Stat label="Uptime" value={uptime(diag.uptime)} color="#6366f1" />
            <Stat label="DB Mode" value={diag.dbMode || '—'} color="#f59e0b" />
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <DiagRow name="This PC's Ollama" ok={diag.ollama}
              detail={diag.ollama ? `${diag.ollamaInstalled ?? 0} models installed (not loaded; the pool may use other machines)` : `not answering${diag.ollamaError ? `: ${diag.ollamaError}` : ''}`} />
            <DiagRow name="SQLite" ok={diag.db} detail={diag.db ? `journal: ${diag.dbMode || 'unknown'}` : `error: ${diag.dbError || 'unknown'}`} />
          </div>
          <div style={{ marginTop: 16 }}><Btn color="#22c55e" onClick={load}>Refresh</Btn></div>
        </div>
      )}
    </div>
  );
}

function Row({ k, v }) {
  return (
    <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12 }}>
      <span style={{ color: '#888' }}>{k}</span>
      <span style={{ color: '#e0e0e8', textAlign: 'right' }}>{v}</span>
    </div>
  );
}

function DiagRow({ name, ok, detail }) {
  return (
    <div style={{ background: '#111118', borderRadius: 8, padding: '12px 16px', border: '1px solid #222', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
      <div>
        <div style={{ fontSize: 13, fontWeight: 500, color: '#e0e0e8' }}>{name}</div>
        <div style={{ fontSize: 11, color: '#666' }}>{detail}</div>
      </div>
      <span style={{ width: 10, height: 10, borderRadius: '50%', background: ok ? '#22c55e' : '#ef4444' }} />
    </div>
  );
}
