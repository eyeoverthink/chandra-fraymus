import React, { useCallback, useEffect, useState } from 'react';
import {
  FRAME_PHASE,
  PRESET_LAYOUTS,
  formatFrameClock,
  membershipBadge,
  slotPanelModel,
  layoutCells,
  outsideScopeCopy,
  HONEST_TONE,
} from './agencyFrameModel.js';

const json = async (url, opts) => {
  const r = await fetch(url, { signal: AbortSignal.timeout(15_000), ...opts });
  const d = await r.json().catch(() => ({}));
  if (!r.ok || d.error) throw new Error(d.error || `HTTP ${r.status}`);
  return d;
};

const post = (url, body) => json(url, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body || {}),
});

const rim = {
  outer: '2px solid #3a3a48',
  inner: '1px solid #5a5a6a',
  glow: '0 0 0 1px rgba(148,163,184,0.12)',
};

function HonestChip({ honest }) {
  const tone = HONEST_TONE[honest] || HONEST_TONE.unknown;
  return (
    <span style={{
      fontSize: 10, letterSpacing: 0.4, textTransform: 'uppercase',
      color: tone.color, border: `1px solid ${tone.color}55`,
      padding: '1px 6px', borderRadius: 3, background: `${tone.color}12`,
    }}>
      {tone.label}
    </span>
  );
}

function SlotPane({ model, onUndock }) {
  if (!model) return null;
  return (
    <div style={{
      height: '100%', minHeight: 0, display: 'flex', flexDirection: 'column',
      background: '#0e0e14', border: '1px solid #2a2a36', borderRadius: 2,
      overflow: 'hidden',
    }}>
      <div style={{
        display: 'flex', alignItems: 'center', gap: 8, padding: '6px 10px',
        borderBottom: '1px solid #22222c', background: '#12121a',
      }}>
        <span style={{ fontSize: 11, fontWeight: 700, color: '#c8c8d4', letterSpacing: 0.6 }}>{model.label}</span>
        <HonestChip honest={model.honest} />
        <span style={{ marginLeft: 'auto', fontSize: 10, color: '#555' }}>{model.surface || 'empty'}</span>
        {model.docked && (
          <button
            type="button"
            onClick={() => onUndock?.(model.id)}
            style={{
              fontSize: 10, color: '#888', background: 'transparent',
              border: '1px solid #333', borderRadius: 3, padding: '1px 6px', cursor: 'pointer',
            }}
          >
            undock
          </button>
        )}
      </div>
      <div style={{ flex: 1, padding: 10, overflow: 'auto', fontSize: 12, color: '#9a9aaa', lineHeight: 1.45 }}>
        <div style={{ color: '#d0d0dc', marginBottom: 8 }}>{model.body}</div>

        {model.id === 'code' && (
          <pre style={{
            margin: 0, padding: 8, background: '#0a0a10', border: '1px solid #1e1e28',
            color: '#7dd3c0', fontSize: 11, whiteSpace: 'pre-wrap', fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
          }}>
{`// frame-scoped code surface
// owned-routes / app-builder bind here when pinned
public static void main(String[] args) {
  // …agency sees only what is docked…
}`}
          </pre>
        )}

        {model.id === 'methods' && (
          <div style={{ fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', color: '#a5b4fc' }}>
            <div>Run(x, y) · frame tools</div>
            <div style={{ color: '#666', marginTop: 4 }}>MCP tool count: {model.extras.toolCount ?? 0}</div>
          </div>
        )}

        {model.id === 'terminal' && (
          <pre style={{
            margin: 0, padding: 8, background: '#050508', border: '1px solid #1a1a22',
            color: '#86efac', fontSize: 11, fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
          }}>
{`> SHA — receipt strip
> EO — Fx ———
# ${model.extras.receiptHint || 'bind runs for verified transcript'}`}
          </pre>
        )}

        {model.id === 'ecs' && (
          <div>
            <div style={{ marginBottom: 8, color: '#c4b5fd' }}>chars / props → rigid body</div>
            <div style={{ display: 'flex', gap: 8 }}>
              {(model.extras.rigid || []).map((cell) => (
                <div key={cell.letter} style={{
                  flex: 1, minHeight: 64, border: `1px solid ${cell.empty ? '#333' : '#7c3aed88'}`,
                  borderRadius: 4, padding: 8, background: cell.empty ? '#111118' : '#1a1228',
                  textAlign: 'center',
                }}>
                  <div style={{ fontSize: 16, fontWeight: 700, color: cell.empty ? '#555' : '#c4b5fd' }}>{cell.letter}</div>
                  <div style={{ fontSize: 11, color: cell.empty ? '#444' : '#ddd', marginTop: 4 }}>
                    {cell.empty ? '—' : cell.name}
                  </div>
                  {!cell.empty && <div style={{ fontSize: 10, color: '#888' }}>{cell.status}</div>}
                </div>
              ))}
            </div>
            <div style={{ marginTop: 8, fontSize: 11, color: '#666' }}>[A|B|C] composited for frame address</div>
          </div>
        )}

        {model.id === 'dna' && (
          <div style={{ display: 'flex', gap: 12, alignItems: 'center' }}>
            <div style={{
              width: 56, height: 56, borderRadius: '50%', border: '1px solid #444',
              background: 'radial-gradient(circle at 40% 35%, #2a2a38, #0c0c12)',
              display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#777', fontSize: 10,
            }}>
              user
            </div>
            <div>
              <div style={{ color: '#67e8f9', fontWeight: 600 }}>DNA</div>
              <div style={{ fontSize: 11 }}>
                {model.extras.pubkeyPreview || 'identity unbound'}
              </div>
              {model.extras.carbonVersion && (
                <div style={{ fontSize: 10, color: '#666' }}>Carbon {model.extras.carbonVersion}</div>
              )}
            </div>
          </div>
        )}

        {model.id === 'camera' && (
          <div style={{
            border: '1px dashed #333', borderRadius: 4, padding: 16, textAlign: 'center',
            background: '#0a0a10',
          }}>
            <div style={{
              width: 14, height: 14, borderRadius: '50%', background: '#333',
              margin: '0 auto 8px', border: '2px solid #555',
            }} />
            <div style={{ color: '#888' }}>camera</div>
            <div style={{ fontSize: 11, color: '#555', marginTop: 6 }}>{model.extras.visionNote}</div>
          </div>
        )}

        {model.id === 'preview' && (
          <div style={{
            border: '1px solid #222', borderRadius: 4, padding: 12, minHeight: 80,
            background: 'repeating-linear-gradient(0deg, #0c0c12, #0c0c12 8px, #101018 8px, #101018 16px)',
          }}>
            Browser / preview pane — dock opens frame-scoped screenshots only (not full desktop).
          </div>
        )}
      </div>
    </div>
  );
}

function StatusBar({ session, surfaces, clock, onToggleAgency }) {
  const badge = membershipBadge(session);
  const modelName = surfaces?.model?.name || 'model unknown';
  return (
    <div style={{
      display: 'flex', alignItems: 'center', gap: 16, padding: '8px 14px',
      background: '#0c0c12', borderTop: '1px solid #222', fontSize: 12, color: '#9a9aaa',
      flexShrink: 0,
    }}>
      <button
        type="button"
        onClick={onToggleAgency}
        style={{
          border: `1px solid ${badge.agencyActive ? '#34d39966' : '#f8717166'}`,
          background: badge.agencyActive ? '#34d39918' : '#f8717118',
          color: badge.agencyActive ? '#34d399' : '#f87171',
          borderRadius: 4, padding: '3px 10px', cursor: 'pointer', fontSize: 11, fontWeight: 600,
        }}
      >
        {badge.agencyActive ? 'Agency active' : 'Agency paused'}
      </button>
      <span style={{ color: '#c4b5fd' }}>{modelName}</span>
      <span style={{ color: '#666' }}>·</span>
      <span>{badge.label}</span>
      <span style={{ marginLeft: 'auto', fontVariantNumeric: 'tabular-nums', color: '#d4d4de', letterSpacing: 0.3 }}>
        {clock}
      </span>
      <span style={{ fontSize: 10, color: '#555' }}>{FRAME_PHASE}</span>
    </div>
  );
}

function SurfaceRail({ surfaces, onOpenDrawer }) {
  if (!surfaces) return null;
  const items = ['desktop', 'mcp', 'browser', 'vision', 'cast', 'carbon', 'dna']
    .map((k) => surfaces[k])
    .filter(Boolean);
  return (
    <div style={{
      display: 'flex', flexDirection: 'column', gap: 6, width: 52, flexShrink: 0,
      paddingTop: 4,
    }} title="Frame-scoped tool sources">
      {items.map((s) => {
        const tone = HONEST_TONE[s.honest] || HONEST_TONE.unknown;
        const open = s.id === 'cast' ? 'cast'
          : s.id === 'mcp' ? 'mcp'
            : s.id === 'browser' ? 'browser'
              : s.id === 'desktop' ? 'settings'
                : null;
        return (
          <button
            key={s.id}
            type="button"
            title={`${s.label}: ${s.note || s.honest}`}
            onClick={() => open && onOpenDrawer?.(open, s.label)}
            style={{
              width: 44, height: 44, borderRadius: 8,
              border: `1px solid ${tone.color}44`, background: '#12121a',
              color: tone.color, fontSize: 9, cursor: open ? 'pointer' : 'default',
              display: 'flex', alignItems: 'center', justifyContent: 'center',
              textTransform: 'uppercase', letterSpacing: 0.3,
            }}
          >
            {s.id.slice(0, 3)}
          </button>
        );
      })}
    </div>
  );
}

export default function AgencyFrame({ wsEvent, onOpenDrawer }) {
  const [session, setSession] = useState(null);
  const [surfaces, setSurfaces] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [clock, setClock] = useState(() => formatFrameClock(new Date()));
  const [preset, setPreset] = useState('ecs');

  const applyPayload = useCallback((data) => {
    if (data?.session) {
      setSession(data.session);
      if (data.session.preset) setPreset(data.session.preset);
    }
    if (data?.surfaces) setSurfaces(data.surfaces);
  }, []);

  const load = useCallback(async () => {
    try {
      const data = await json('/api/agency-frame/session?auto=1');
      applyPayload(data);
      setError('');
    } catch (e) {
      setError(e.message);
    }
  }, [applyPayload]);

  useEffect(() => { load(); }, [load]);

  useEffect(() => {
    const t = setInterval(() => setClock(formatFrameClock(new Date())), 1000);
    return () => clearInterval(t);
  }, []);

  useEffect(() => {
    if (!wsEvent?.type) return;
    if (['agents', 'agent', 'cast', 'streaming', 'health'].includes(wsEvent.type)) load();
  }, [wsEvent, load]);

  const switchPreset = async (id) => {
    setBusy(true);
    try {
      const data = await post('/api/agency-frame/session/preset', { preset: id, auto: true });
      applyPayload(data);
      setPreset(id);
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  };

  const toggleAgency = async () => {
    if (!session) return;
    setBusy(true);
    try {
      const data = await post('/api/agency-frame/session/agency', { active: !session.agencyActive });
      if (data.session) setSession(data.session);
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  };

  const undock = async (slotId) => {
    setBusy(true);
    try {
      const data = await post('/api/agency-frame/session/undock', { slotId });
      if (data.session) setSession(data.session);
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  };

  const outside = outsideScopeCopy();
  const { cells } = layoutCells(preset, session?.slots);
  const colCount = (PRESET_LAYOUTS[preset] || PRESET_LAYOUTS.ecs).grid[0].length;

  return (
    <div style={{
      height: '100%', display: 'flex', flexDirection: 'column',
      background: 'radial-gradient(ellipse at top, #12121c 0%, #08080c 55%, #060609 100%)',
      color: '#e0e0e8', minHeight: 0,
    }}>
      <div style={{
        display: 'flex', alignItems: 'center', gap: 12, padding: '10px 16px 6px', flexShrink: 0,
      }}>
        <div>
          <div style={{ fontSize: 18, fontWeight: 700, letterSpacing: 1.2, color: '#e8e8f0' }}>Agency Frame</div>
          <div style={{ fontSize: 11, color: '#6b6b7a' }}>
            Hollow rim = AI scope · exterior = private · {FRAME_PHASE} in-app (no OS overlay)
          </div>
        </div>
        <div style={{ marginLeft: 'auto', display: 'flex', gap: 6 }}>
          {Object.values(PRESET_LAYOUTS).map((p) => (
            <button
              key={p.id}
              type="button"
              disabled={busy}
              onClick={() => switchPreset(p.id)}
              style={{
                fontSize: 11, padding: '4px 10px', borderRadius: 4, cursor: 'pointer',
                border: `1px solid ${preset === p.id ? '#94a3b888' : '#333'}`,
                background: preset === p.id ? '#1a1a24' : 'transparent',
                color: preset === p.id ? '#e2e8f0' : '#888',
              }}
            >
              {p.label}
            </button>
          ))}
        </div>
      </div>

      {error && (
        <div style={{ margin: '0 16px 8px', padding: '6px 10px', background: '#3f1d1d', color: '#fca5a5', fontSize: 12, borderRadius: 4 }}>
          {error}
        </div>
      )}

      <div style={{
        flex: 1, minHeight: 0, display: 'flex', gap: 12, padding: '4px 16px 0',
      }}>
        <SurfaceRail surfaces={surfaces} onOpenDrawer={onOpenDrawer} />

        <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', minHeight: 0 }}>
          {/* Double-rim hollow frame */}
          <div style={{
            flex: 1, minHeight: 0, padding: 5, border: rim.outer, borderRadius: 4,
            boxShadow: rim.glow, background: '#0a0a10',
          }}>
            <div style={{
              height: '100%', border: rim.inner, borderRadius: 2, padding: 8,
              display: 'grid',
              gridTemplateColumns: `repeat(${colCount}, minmax(0, 1fr))`,
              gridTemplateRows: 'repeat(3, minmax(0, 1fr))',
              gap: 8, background: '#07070c',
            }}>
              {!session && (
                <div style={{ gridColumn: '1 / -1', gridRow: '1 / -1', display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#555' }}>
                  Loading frame session…
                </div>
              )}
              {session && cells.map((cell) => {
                const slot = session.slots?.[cell.id];
                const model = slotPanelModel(slot, surfaces);
                return (
                  <div
                    key={cell.id}
                    style={{
                      gridColumn: `${cell.col} / span ${cell.colSpan}`,
                      gridRow: `${cell.row} / span ${cell.rowSpan}`,
                      minHeight: 0,
                    }}
                  >
                    <SlotPane model={model} onUndock={undock} />
                  </div>
                );
              })}
            </div>
          </div>

          {/* Explicit outside-scope gutter (Sketch A empty rect) */}
          <div style={{
            marginTop: 10, marginBottom: 4, minHeight: 56, flexShrink: 0,
            border: '1px dashed #333', borderRadius: 4, padding: '10px 14px',
            background: 'transparent',
          }}>
            <div style={{ fontSize: 11, fontWeight: 700, color: '#666', letterSpacing: 0.8, textTransform: 'uppercase' }}>
              {outside.title}
            </div>
            <div style={{ fontSize: 12, color: '#4a4a58', marginTop: 4, maxWidth: 720 }}>
              {outside.body}
            </div>
          </div>
        </div>
      </div>

      <StatusBar
        session={session}
        surfaces={surfaces}
        clock={clock}
        onToggleAgency={toggleAgency}
      />
    </div>
  );
}
