import React, { useState, useEffect, useCallback } from 'react';

/**
 * Chandra Nexus — Sovereign Bridge dock (`☯ Yin ↔ Yang Sovereign Bridge`)
 * Advanced R&D bridge (not the media Creation Studio). Connects Chandra (Yang) cleanly to FRAYMUS OS (Yin):
 *  - Live Yin loopback probe & Studio Film Crew 4-instrument blueprint
 *  - Dissolving Walkie-Talkie (PTT-MCP) ephemeral key generator + red DISSOLVE switch
 *  - Sovereign `.wasm` Cartridge v2 verifier & Multi-Studio Relay counter-signer
 *  - Tier-W Zero-Import `FRYM-SKILL/1` formula compiler (<1ms WASM + Tier T5 verification)
 *  - Claim-Compiled NOMAD Epistemic Grounder, Living Lesson `.wasm` Capsule & Bell-202 Acoustic Modem
 */
export default function YinStudioDock() {
  const [identity, setIdentity] = useState(null);
  const [studioProbe, setStudioProbe] = useState(null);
  const [filmCrew, setFilmCrew] = useState(null);
  const [sessions, setSessions] = useState({ active: [], dissolved: [] });
  const [statusLog, setStatusLog] = useState('Ready — Yin ↔ Yang Sovereign Bridge standing by.');
  const [busy, setBusy] = useState(false);

  // Form states
  const [formulaName, setFormulaName] = useState('dipole_meters');
  const [formulaExpr, setFormulaExpr] = useState('142.65 / freq_mhz');
  const [formulaParams, setFormulaParams] = useState('freq_mhz');
  const [compiledSkillWasm, setCompiledSkillWasm] = useState('');
  const [acousticText, setAcousticText] = useState('NOMAD:8_drops_bleach_per_gallon|wait_30m');
  const [acousticWavUrl, setAcousticWavUrl] = useState('');
  const [lessonTitle, setLessonTitle] = useState('Emergency Water Disinfection');
  const [lessonText, setLessonText] = useState(
    '1. Filter cloudy water through clean cloth.\n2. Bring clear water to a rolling boil for 1 full minute.\n3. Or add 8 drops of unscented 6% bleach per gallon and wait 30 minutes.'
  );

  const api = useCallback(async (path, opts = {}) => {
    const res = await fetch(path, {
      headers: { 'content-type': 'application/json', ...(opts.headers || {}) },
      ...opts,
    });
    const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
  }, []);

  const refreshAll = useCallback(async () => {
    try {
      const [id, probe, crew, sess] = await Promise.all([
        api('/api/yang/identity'),
        api('/api/yang/studio/probe'),
        api('/api/yang/studio/film-crew'),
        api('/api/yang/walkie/sessions'),
      ]);
      setIdentity(id);
      setStudioProbe(probe);
      setFilmCrew(crew.preset);
      setSessions(sess);
    } catch (e) {
      setStatusLog(`Refresh error: ${e.message}`);
    }
  }, [api]);

  useEffect(() => { refreshAll(); }, [refreshAll]);

  const runAction = async (label, fn) => {
    setBusy(true);
    try {
      const out = await fn();
      setStatusLog(`[${label}]\n${JSON.stringify(out, null, 2)}`);
      return out;
    } catch (e) {
      setStatusLog(`[${label} ERROR] ${e.message}`);
      return null;
    } finally {
      setBusy(false);
    }
  };

  const handleCompileSkill = () =>
    runAction('FRYM-SKILL/1 Compile', async () => {
      const params = formulaParams.split(',').map((s) => s.trim()).filter(Boolean);
      const out = await api('/api/yang/skills/compile-wasm', {
        method: 'POST',
        body: JSON.stringify({
          name: formulaName,
          formula: formulaExpr,
          params,
          examples: [
            { args: [14.2], expect: Number((142.65 / 14.2).toFixed(4)) },
            { args: [7.1], expect: Number((142.65 / 7.1).toFixed(4)) },
          ],
        }),
      });
      if (out?.wasm_base64) setCompiledSkillWasm(out.wasm_base64);
      return out;
    });

  const handleVerifySkill = () =>
    runAction('Tier-W Independent Verify', () =>
      api('/api/yang/skills/import-wasm', {
        method: 'POST',
        body: JSON.stringify({ wasm_base64: compiledSkillWasm }),
      })
    );

  const handleAcousticEncode = () =>
    runAction('Bell-202 Acoustic Modem', async () => {
      const out = await api('/api/yang/acoustic/encode', {
        method: 'POST',
        body: JSON.stringify({ text: acousticText }),
      });
      if (out?.wav_base64) {
        setAcousticWavUrl(`data:audio/wav;base64,${out.wav_base64}`);
      }
      return { ok: out.ok, payload_bytes: out.payload_bytes, duration_sec: out.duration_sec, crc16_hex: out.crc16_hex };
    });

  const handleCompileLesson = () =>
    runAction('Living Lesson .wasm Capsule', () =>
      api('/api/yang/lessons/compile', {
        method: 'POST',
        body: JSON.stringify({
          title: lessonTitle,
          cite: 'Project NOMAD Offline',
          markdown_text: lessonText,
          bpm: 120,
        }),
      })
    );

  const cardStyle = {
    background: 'linear-gradient(180deg, #111622 0%, #0c1018 100%)',
    border: '1px solid #222c40',
    borderRadius: 12,
    padding: 16,
  };
  const btnStyle = (primary) => ({
    background: primary ? 'linear-gradient(135deg, #f59e0b, #f97316)' : '#182032',
    color: primary ? '#090b10' : '#dbeafe',
    border: primary ? 'none' : '1px solid #2b3854',
    borderRadius: 8,
    padding: '7px 12px',
    fontSize: 12,
    fontWeight: 700,
    cursor: busy ? 'wait' : 'pointer',
  });

  return (
    <div style={{ padding: 20, maxWidth: 1320, margin: '0 auto', color: '#e2e8f0', fontFamily: 'system-ui, sans-serif' }}>
      {/* Magnetic Yin-Yang Header */}
      <div style={{
        ...cardStyle,
        display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 12,
        borderColor: studioProbe?.online ? 'rgba(6, 182, 212, 0.55)' : 'rgba(245, 158, 11, 0.35)',
        boxShadow: studioProbe?.online ? '0 0 28px rgba(6, 182, 212, 0.14)' : 'none',
        marginBottom: 16,
      }}>
        <div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <span style={{ fontSize: 22 }}>☯</span>
            <h2 style={{ margin: 0, fontSize: 18, letterSpacing: '0.03em' }}>Yin ↔ Yang Sovereign Bridge</h2>
            <span style={{
              fontFamily: 'monospace', fontSize: 11, padding: '3px 9px', borderRadius: 999,
              background: studioProbe?.online ? 'rgba(16,185,129,0.16)' : 'rgba(245,158,11,0.14)',
              color: studioProbe?.online ? '#6ee7b7' : '#fcd34d',
              border: `1px solid ${studioProbe?.online ? 'rgba(16,185,129,0.5)' : 'rgba(245,158,11,0.4)'}`,
            }}>
              {studioProbe?.online ? `PAIRED · FRAYMUS OS (${studioProbe.tool_count || 42} MCP Tools)` : 'STANDALONE YANG · Yin Offline'}
            </span>
          </div>
          <div style={{ marginTop: 6, fontSize: 12, color: '#94a3b8', fontFamily: 'monospace' }}>
            Yang Identity: {identity?.fx_id || 'loading...'} · Yin Endpoint: {studioProbe?.url || 'http://127.0.0.1:4040'}
          </div>
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          <button style={btnStyle(false)} onClick={refreshAll} disabled={busy}>↻ Probe Yin</button>
          <button style={btnStyle(true)} onClick={() => runAction('Walkie Ephemeral Keys', () => api('/api/yang/walkie/ephemeral-keys', { method: 'POST' }))} disabled={busy}>
            📻 Mint Yang PTT Keys
          </button>
        </div>
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(360px, 1fr))', gap: 14 }}>
        {/* Card 1: Studio Film Crew Band */}
        <div style={cardStyle}>
          <h3 style={{ margin: '0 0 8px', fontSize: 14, color: '#67e8f9' }}>🎬 Studio Film Crew Band (`studio-film-crew`)</h3>
          <p style={{ margin: '0 0 10px', fontSize: 12, color: '#94a3b8' }}>
            {filmCrew?.lesson || 'NOMAD Researcher → Yin 3D Director → Cut Editor → Ed25519 Proof Auditor.'}
          </p>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
            {(filmCrew?.instruments || ['researcher', 'director', 'editor', 'auditor']).map((inst) => (
              <div key={inst} style={{ background: '#090d16', border: '1px solid #1e293b', borderRadius: 8, padding: 8, fontFamily: 'monospace', fontSize: 11.5 }}>
                <div style={{ color: '#f59e0b', fontWeight: 700, textTransform: 'uppercase' }}>{inst}</div>
                <div style={{ color: '#94a3b8', fontSize: 10.5, marginTop: 3 }}>
                  {(filmCrew?.tool_bindings?.[inst] || []).slice(0, 2).join(', ')}
                </div>
              </div>
            ))}
          </div>
          <div style={{ marginTop: 10, fontSize: 11.5, color: '#94a3b8', fontFamily: 'monospace' }}>
            Walkie-Talkie Active: {sessions.active?.length || 0} · Dissolved Tombstones: {sessions.dissolved?.length || 0}
          </div>
        </div>

        {/* Card 2: Tier-W FRYM-SKILL/1 Compiler */}
        <div style={cardStyle}>
          <h3 style={{ margin: '0 0 8px', fontSize: 14, color: '#fcd34d' }}>🧪 Tier-W Zero-Import `FRYM-SKILL/1` Compiler</h3>
          <div style={{ display: 'flex', gap: 6, marginBottom: 8 }}>
            <input value={formulaName} onChange={(e) => setFormulaName(e.target.value)} placeholder="Skill name" style={{ flex: 1, background: '#080b12', border: '1px solid #263248', color: '#f1f5f9', borderRadius: 6, padding: '6px 8px', fontSize: 12 }} />
            <input value={formulaParams} onChange={(e) => setFormulaParams(e.target.value)} placeholder="params" style={{ width: 110, background: '#080b12', border: '1px solid #263248', color: '#f1f5f9', borderRadius: 6, padding: '6px 8px', fontSize: 12 }} />
          </div>
          <input value={formulaExpr} onChange={(e) => setFormulaExpr(e.target.value)} placeholder="Formula (e.g. 142.65 / freq_mhz)" style={{ width: '100%', boxSizing: 'border-box', background: '#080b12', border: '1px solid #263248', color: '#f1f5f9', borderRadius: 6, padding: '6px 8px', fontSize: 12, fontFamily: 'monospace', marginBottom: 10 }} />
          <div style={{ display: 'flex', gap: 8 }}>
            <button style={btnStyle(true)} onClick={handleCompileSkill} disabled={busy}>Compile to .wasm (T4)</button>
            <button style={btnStyle(false)} onClick={handleVerifySkill} disabled={busy || !compiledSkillWasm}>Verify &amp; Run (&lt;1ms)</button>
          </div>
        </div>

        {/* Card 3: Living Lesson Capsule Compiler */}
        <div style={cardStyle}>
          <h3 style={{ margin: '0 0 8px', fontSize: 14, color: '#6ee7b7' }}>📚 Air-Gapped Living Lesson `.wasm` Capsule</h3>
          <input value={lessonTitle} onChange={(e) => setLessonTitle(e.target.value)} style={{ width: '100%', boxSizing: 'border-box', background: '#080b12', border: '1px solid #263248', color: '#f1f5f9', borderRadius: 6, padding: '6px 8px', fontSize: 12, marginBottom: 6 }} />
          <textarea value={lessonText} onChange={(e) => setLessonText(e.target.value)} rows={3} style={{ width: '100%', boxSizing: 'border-box', background: '#080b12', border: '1px solid #263248', color: '#cbd5e1', borderRadius: 6, padding: 8, fontSize: 11.5, marginBottom: 8 }} />
          <button style={btnStyle(true)} onClick={handleCompileLesson} disabled={busy}>Mint 9-Square Living Lesson .wasm + FMP/1</button>
        </div>

        {/* Card 4: Bell-202 Acoustic Modem */}
        <div style={cardStyle}>
          <h3 style={{ margin: '0 0 8px', fontSize: 14, color: '#f97316' }}>📡 FRAY-TAPE Bell-202 Acoustic Modem (1200/2200 Hz)</h3>
          <input value={acousticText} onChange={(e) => setAcousticText(e.target.value)} style={{ width: '100%', boxSizing: 'border-box', background: '#080b12', border: '1px solid #263248', color: '#f1f5f9', borderRadius: 6, padding: '6px 8px', fontSize: 12, fontFamily: 'monospace', marginBottom: 10 }} />
          <button style={btnStyle(true)} onClick={handleAcousticEncode} disabled={busy}>Modulate 48kHz WAV Burst</button>
          {acousticWavUrl && (
            <audio controls src={acousticWavUrl} style={{ width: '100%', marginTop: 10, height: 32 }} />
          )}
        </div>
      </div>

      {/* Telemetry & Cryptographic Output Console */}
      <div style={{ ...cardStyle, marginTop: 14 }}>
        <div style={{ fontSize: 11.5, fontFamily: 'monospace', color: '#94a3b8', marginBottom: 6 }}>SOVEREIGN BRIDGE TELEMETRY</div>
        <pre style={{ margin: 0, maxHeight: 240, overflow: 'auto', fontSize: 11.5, fontFamily: 'monospace', color: '#a5f3fc', whiteSpace: 'pre-wrap' }}>
          {statusLog}
        </pre>
      </div>
    </div>
  );
}
