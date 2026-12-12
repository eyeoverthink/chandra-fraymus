import { useEffect, useRef, useState } from 'react';
import Orb from './Orb.jsx';
import Catalogue from './Catalogue.jsx';
import MarkdownText from './MarkdownText.jsx';
import BrainGraph from './BrainGraph.jsx';
import { api, formatBytes } from './api.js';
import LibraryPanel from './LibraryPanel.jsx';
import ModelViewer from './ModelViewer.jsx';
import PolicyFacts from '../panels/PolicyFacts.jsx';

const FALLBACK_PROMPTS = [
  { id: 'health', label: 'System health', text: 'How is the system holding up?' },
  { id: 'recall', label: 'Recall notes', text: 'Recall notes about creation' },
  { id: 'brief', label: 'Research brief', text: 'Draft a research brief about local-first agents' },
  { id: 'script', label: 'Short script', text: 'Draft a 60-second script about F.R.A.Y.M.U.S.' },
];

const SHELF_KINDS = [
  { id: 'site', label: 'Sites' }, { id: 'wiki', label: 'Wikis' }, { id: 'draft', label: 'Drafts' },
  { id: 'report', label: 'Reports' }, { id: 'client', label: 'API clients' },
  { id: 'image', label: 'Images' }, { id: 'video', label: 'Video' }, { id: 'audio', label: 'Audio' },
  { id: 'model', label: '3-D models' }, { id: 'take', label: 'Takes' }, { id: 'document', label: 'Documents' }, { id: 'skill', label: 'Skills' },
];
// kinds with nothing to play or read here: the viewer shows what they are and how to take them away
const FILE_KINDS = ['model', 'document'];
const downloadHref = item => `/api/library/download?kind=${encodeURIComponent(item.kind)}&id=${encodeURIComponent(item.id)}`;
// a document the browser can show itself: a PDF in its viewer, a text file as plain text (server: inline=1)
const TEXT_EXT = /\.(txt|md|markdown|csv|tsv|json|log|ya?ml|xml|m?js|ts|py|java|c|cpp|h|cs|go|rs|rb|sh|ps1|sql|ini|toml|html?|css)$/i;
const inlineDoc = v => (v.kind !== 'document' ? null : /\.pdf$/i.test(v.id) || /\.pdf$/i.test(v.title || '') ? 'pdf' : TEXT_EXT.test(v.title || '') ? 'text' : null);
const bundleHref = item => `/api/library/bundle?kind=${encodeURIComponent(item.kind)}&id=${encodeURIComponent(item.id)}`;
const MEDIA_KINDS = ['image', 'video', 'audio'];
// what the command bar takes; the server checks again (server/fraymus-os/attachments.js)
const MAX_ATTACHMENTS = 8;
const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
const ATTACH_ACCEPT = 'image/*,video/*,audio/*,.pdf,.docx,.xlsx,.pptx,.odt,.zip,.txt,.md,.csv,.tsv,.json,.jsonl,.html,.htm,.xml,.yaml,.yml,.log,.js,.mjs,.ts,.tsx,.jsx,.py,.java,.c,.cpp,.cs,.go,.rs,.rb,.php,.sh,.ps1,.sql,.css,.srt,.vtt';
const FILE_ICONS = { image: '🖼', video: '🎞', audio: '🎵', document: '📄', text: '📝' };
function kindOfFile(file) {
  const type = file.type || '';
  if (type.startsWith('image/')) return 'image';
  if (type.startsWith('video/')) return 'video';
  if (type.startsWith('audio/')) return 'audio';
  return /\.(pdf|docx|xlsx|pptx|odt|zip)$/i.test(file.name || '') ? 'document' : 'text';
}

function ago(ms) {
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (s < 90) return 'just now';
  if (s < 5400) return `${Math.round(s / 60)} min ago`;
  if (s < 129600) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} d ago`;
}

function routeLabel(routeClass) {
  if (routeClass === 'local') return 'LOCAL';
  if (routeClass === 'private') return 'PRIVATE NODE';
  if (routeClass === 'public') return 'PUBLIC';
  return 'UNCONFIGURED';
}

export default function CommandView({ wsStatus, onOpenSurface, onInspect }) {
  const [status, setStatus] = useState(null);
  const [statusError, setStatusError] = useState('');
  const [text, setText] = useState('');
  const [session, setSession] = useState(null);
  const [phase, setPhase] = useState('idle');
  const [banner, setBanner] = useState('');
  const [confirmAmounts, setConfirmAmounts] = useState({});   // approval id -> the amount staff typed to confirm a held money call
  const [confirmCurrencies, setConfirmCurrencies] = useState({});   // approval id -> the order currency staff typed (round 20)
  const [clock, setClock] = useState(() => new Date());
  const [mode, setMode] = useState('auto');       // 'auto' = agent with tools, 'quick' = instant lookups + plain chat
  const inputRef = useRef(null);
  const [shelf, setShelf] = useState({ total: 0, counts: {}, artifacts: [] });
  const [shelfKind, setShelfKind] = useState('');
  const [shelfQuery, setShelfQuery] = useState('');
  const [shelfSearch, setShelfSearch] = useState('');   // debounced copy of shelfQuery
  const [viewer, setViewer] = useState(null);
  const [libraryOpen, setLibraryOpen] = useState(false);
  const [pulse, setPulse] = useState(null);             // live process rates for the rings (/api/fraymus-os/pulse)
  const [poolModels, setPoolModels] = useState([]);     // every model the pool can reach, with its machines
  const [agentModel, setAgentModel] = useState(() => { try { return localStorage.getItem('fraymus.agentModel') || ''; } catch { return ''; } });   // '' = the pool decides
  const [showWaiting, setShowWaiting] = useState(false);
  const [picked, setPicked] = useState(() => new Set());      // approval ids ticked in "waiting on you"
  const [decided, setDecided] = useState(() => new Set());    // answered here; hidden until the next status read drops them
  const [deciding, setDeciding] = useState(false);
  const sessionId = useRef(null);
  const turnId = useRef(null);
  const audioRef = useRef(null);
  const speakAbort = useRef(null);
  const recorder = useRef(null);
  const skipUpload = useRef(false);
  // files attached to the next command: uploaded as soon as they are picked, so Send only carries their ids
  const [attached, setAttached] = useState([]);   // { key, name, size, kind, preview, status: uploading|ready|error, id, error }
  const [dragging, setDragging] = useState(false);
  const fileInput = useRef(null);
  const dragDepth = useRef(0);

  useEffect(() => {
    const timer = setInterval(() => setClock(new Date()), 1000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    let stop = false;
    async function pull() {
      try {
        const body = await api('/api/fraymus-os/status');
        if (!stop) { setStatus(body); setStatusError(''); }
      } catch (error) {
        if (!stop) setStatusError(error.message);
      }
    }
    pull();
    const timer = setInterval(pull, 4000);
    return () => { stop = true; clearInterval(timer); };
  }, []);

  // the rings: measured every 2 s, so a ring moves only while its process works
  useEffect(() => {
    let stop = false;
    async function pull() {
      try { const body = await api('/api/fraymus-os/pulse'); if (!stop) setPulse(body); }
      catch (error) { console.warn('pulse unavailable:', error.message); }
    }
    pull();
    const timer = setInterval(pull, 2000);
    return () => { stop = true; clearInterval(timer); };
  }, []);

  useEffect(() => {
    let stop = false;
    async function pull() {
      try { const body = await api('/api/fleet/models'); if (!stop) setPoolModels(body.models || []); }
      catch (error) { console.warn('model list unavailable:', error.message); }
    }
    pull();
    const timer = setInterval(pull, 30000);
    return () => { stop = true; clearInterval(timer); };
  }, []);

  function chooseModel(value) {
    setAgentModel(value);
    try { if (value) localStorage.setItem('fraymus.agentModel', value); else localStorage.removeItem('fraymus.agentModel'); } catch { /* storage unavailable: the choice lasts this visit */ }
  }

  // A refused page (not paired since the last server restart) gets one plain instruction instead of the raw 403 text.
  const decisionError = (error) => /page cookie|X-Chandra-UI|page token/i.test(error.message)
    ? 'this page is not paired with Chandra since its last restart. Run F:\\Claude-Work\\chandra-gauntlet\\pair-chandra.ps1, then reload this page.'
    : error.message;

  // Answer approvals one after another; each answered one disappears at once, then the status is read again.
  async function decideApprovals(list, approve) {
    if (!list.length || deciding) return;
    setDeciding(true);
    setBanner('');
    let done = 0;
    const failed = [];
    for (const approval of list) {
      try {
        const typed = confirmAmounts[approval.id], typedCur = confirmCurrencies[approval.id];
        const result = await api(`/api/fleet/approvals/${approval.id}`, { method: 'POST', body: JSON.stringify({ approve, ...(approve && typed != null && typed !== '' ? { confirmAmount: typed } : {}), ...(approve && typedCur ? { confirmCurrency: typedCur } : {}) }) });
        // round-19 review: a money call the customer withdrew, or did not state exactly, is not approved by a plain yes; the reply
        // says so (HTTP 200, ok: false) — it is not counted as approved and its card stays
        if (result && result.ok === false) throw new Error(result.error || (result.withdrawn ? 'the customer withdrew this' : 'the amount must be confirmed'));
        done += 1;
        setDecided(prev => new Set(prev).add(approval.id));
        setPicked(prev => { const next = new Set(prev); next.delete(approval.id); return next; });
      } catch (error) {
        failed.push({ approval, error });
        if (/page cookie|X-Chandra-UI|page token/i.test(error.message)) break;   // every other one would fail the same way
      }
    }
    try { setStatus(await api('/api/fraymus-os/status')); } catch { /* the next poll refreshes it */ }
    setDeciding(false);
    const verb = approve ? 'approve' : 'deny';
    if (failed.length) {
      const first = failed[0];
      setBanner(`${done ? `${approve ? 'Approved' : 'Denied'} ${done}. ` : ''}Could not ${verb} ${first.approval.tool}${failed.length > 1 ? ` (and ${failed.length - 1} more)` : ''}: ${decisionError(first.error)}`);
    } else if (list.length > 1) {
      setBanner(`${approve ? 'Approved' : 'Denied'} ${done}.`);
    }
  }
  const decideWaiting = (approval, approve) => decideApprovals([approval], approve);

  // the shelf: what the agents have made on this machine; refreshed while idle and after each turn
  useEffect(() => {
    let stop = false;
    async function pull() {
      try {
        const body = await api(`/api/hermes/artifacts?limit=12${shelfKind ? `&kind=${shelfKind}` : ''}${shelfSearch ? `&q=${encodeURIComponent(shelfSearch)}` : ''}`);
        if (!stop) setShelf(body);
      } catch (error) {
        console.warn('artifact shelf unavailable:', error.message);
      }
    }
    pull();
    const timer = setInterval(pull, 10000);
    return () => { stop = true; clearInterval(timer); };
  }, [shelfKind, shelfSearch, phase]);

  useEffect(() => {
    const timer = setTimeout(() => setShelfSearch(shelfQuery.trim()), 300);
    return () => clearTimeout(timer);
  }, [shelfQuery]);

  async function openArtifact(item) {
    if (item.kind === 'site') { window.open(item.url, '_blank', 'noopener'); return; }
    if (MEDIA_KINDS.includes(item.kind)) { setViewer({ kind: item.kind, id: item.id, title: item.title, format: 'media', media: item.media, detail: item.detail, prompt: item.prompt, op: item.op, params: item.params, file: item.id }); return; }
    if (FILE_KINDS.includes(item.kind)) { setViewer({ kind: item.kind, id: item.id, title: item.title, format: 'file', detail: item.detail, prompt: item.prompt, op: item.op, params: item.params }); return; }
    try {
      setViewer({ ...(await api(`/api/hermes/artifacts/read?kind=${encodeURIComponent(item.kind)}&id=${encodeURIComponent(item.id)}`)), kind: item.kind, id: item.id });
    } catch (error) {
      setBanner(`Could not open ${item.title}: ${error.message}`);
    }
  }

  useEffect(() => () => {
    audioRef.current?.pause();
    speakAbort.current?.abort();
    recorder.current?.stream?.getTracks().forEach(track => track.stop());
  }, []);

  async function attachFiles(fileList) {
    const files = [...(fileList || [])];
    if (!files.length) return;
    const room = MAX_ATTACHMENTS - attached.length;
    if (room <= 0) { setBanner(`At most ${MAX_ATTACHMENTS} files per command.`); return; }
    if (files.length > room) setBanner(`Only the first ${room} file${room === 1 ? '' : 's'} were attached (at most ${MAX_ATTACHMENTS} per command).`);
    const items = files.slice(0, room).map(file => ({
      key: `${Date.now()}-${Math.random().toString(36).slice(2)}`, name: file.name || 'pasted.png', size: file.size,
      kind: kindOfFile(file), preview: file.type.startsWith('image/') ? URL.createObjectURL(file) : null, status: 'uploading', file,
    }));
    setAttached(prev => [...prev, ...items]);
    await Promise.all(items.map(async item => {
      let patch;
      if (item.size > MAX_ATTACHMENT_BYTES) patch = { status: 'error', error: `larger than ${MAX_ATTACHMENT_BYTES / 1048576} MB` };
      else {
        try {
          const form = new FormData();
          form.append('files', item.file, item.name);
          const response = await fetch('/api/fraymus-os/attachments', { method: 'POST', body: form });
          const body = await response.json().catch(() => ({}));
          const saved = body.attachments?.[0];
          patch = response.ok && saved ? { status: 'ready', id: saved.id, kind: saved.kind } : { status: 'error', error: body.refused?.[0]?.error || body.error || response.statusText };
        } catch (error) { patch = { status: 'error', error: error.message }; }
      }
      setAttached(prev => prev.map(a => (a.key === item.key ? { ...a, ...patch, file: undefined } : a)));
    }));
  }

  function removeAttached(key) {
    setAttached(prev => {
      const gone = prev.find(a => a.key === key);
      if (gone?.preview) URL.revokeObjectURL(gone.preview);
      return prev.filter(a => a.key !== key);
    });
  }

  const dragHandlers = {
    onDragEnter: event => { if (!event.dataTransfer?.types?.includes('Files')) return; event.preventDefault(); dragDepth.current += 1; setDragging(true); },
    onDragOver: event => { if (event.dataTransfer?.types?.includes('Files')) event.preventDefault(); },
    onDragLeave: () => { dragDepth.current = Math.max(0, dragDepth.current - 1); if (!dragDepth.current) setDragging(false); },
    onDrop: event => { if (!event.dataTransfer?.files?.length) return; event.preventDefault(); dragDepth.current = 0; setDragging(false); attachFiles(event.dataTransfer.files); },
  };

  async function refresh(id) {
    const body = await api(`/api/fraymus-os/sessions/${id}`);
    setSession(body);
    return body;
  }

  async function send(value) {
    const clean = (value ?? text).trim();
    // the deck's buttons send their own text and leave the attachments for the next typed command
    const withFiles = value === undefined ? attached : [];
    if (withFiles.some(a => a.status === 'uploading')) { setBanner('Wait for the files to finish uploading.'); return; }
    const ids = withFiles.filter(a => a.status === 'ready').map(a => a.id);
    if (!clean && !ids.length) return;
    setBanner('');
    setText('');
    if (value === undefined) { attached.forEach(a => a.preview && URL.revokeObjectURL(a.preview)); setAttached([]); }
    setPhase('thinking');
    try {
      const started = await api('/api/fraymus-os/command', {
        method: 'POST',
        body: JSON.stringify({ text: clean, sessionId: sessionId.current, mode, ...(ids.length ? { attachments: ids } : {}), ...(mode !== 'quick' && agentModel ? { model: agentModel } : {}) }),
      });
      sessionId.current = started.sessionId;
      turnId.current = started.turnId;
      let latest = null;
      // an agent run with tools can take minutes on a local model: poll for up to 15 minutes
      for (let i = 0; i < 900; i += 1) {
        latest = await refresh(started.sessionId);
        if (latest.state !== 'thinking') break;
        await new Promise(resolve => setTimeout(resolve, 1000));
      }
      const assistant = [...(latest?.turns || [])].reverse().find(turn => turn.role === 'assistant');
      if (assistant?.state === 'error') {
        setPhase('error');
        setBanner(assistant.error || 'The request failed.');
      } else if (assistant?.state === 'cancelled') {
        setPhase('idle');
        setBanner(assistant.error || 'Cancelled.');
      } else {
        setPhase('idle');
      }
    } catch (error) {
      setPhase('error');
      setBanner(error.message);
    }
  }

  async function cancel() {
    if (phase === 'listening') {
      skipUpload.current = true;
      recorder.current?.stop();
      setPhase('idle');
      return;
    }
    if (phase === 'speaking') {
      audioRef.current?.pause();
      speakAbort.current?.abort();
      api('/api/fraymus-os/speak/cancel', { method: 'POST', body: '{}' }).catch(() => {});
      setPhase('idle');
      return;
    }
    if (turnId.current) {
      try { await api(`/api/fraymus-os/runs/${turnId.current}/cancel`, { method: 'POST', body: '{}' }); } catch (error) { setBanner(error.message); }
      if (sessionId.current) await refresh(sessionId.current);
      setPhase('idle');
    }
  }

  async function toggleMic() {
    if (recorder.current && recorder.current.state === 'recording') {
      recorder.current.stop();
      return;
    }
    if (!navigator.mediaDevices?.getUserMedia) {
      setBanner('This browser has no microphone. Type your request instead.');
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const rec = new MediaRecorder(stream);
      const chunks = [];
      skipUpload.current = false;
      rec.ondataavailable = event => { if (event.data.size) chunks.push(event.data); };
      rec.onstop = async () => {
        stream.getTracks().forEach(track => track.stop());
        recorder.current = null;
        if (skipUpload.current) { setPhase('idle'); return; }
        setPhase('thinking');
        try {
          const blob = new Blob(chunks, { type: rec.mimeType || 'audio/webm' });
          const form = new FormData();
          form.append('audio', blob, 'speech.webm');
          if (sessionId.current) form.append('sessionId', sessionId.current);
          const response = await fetch('/api/fraymus-os/command/voice', { method: 'POST', body: form });
          const started = await response.json().catch(() => ({}));
          if (!response.ok) {
            const error = new Error(started.error || 'Voice input failed');
            error.body = started;
            throw error;
          }
          sessionId.current = started.sessionId;
          turnId.current = started.turnId;
          let latest = null;
          for (let i = 0; i < 1800; i += 1) { // voice commands reach the agent too: allow 15 minutes
            latest = await refresh(started.sessionId);
            if (latest.state !== 'thinking') break;
            await new Promise(resolve => setTimeout(resolve, 500));
          }
          setPhase(latest?.state === 'error' ? 'error' : 'idle');
          const assistant = [...(latest?.turns || [])].reverse().find(turn => turn.role === 'assistant');
          if (assistant?.error) setBanner(assistant.error);
        } catch (error) {
          setPhase('idle');
          setBanner(error.body?.fallback === 'text' ? error.message : error.message);
        }
      };
      recorder.current = rec;
      rec.start();
      setPhase('listening');
      setBanner('');
    } catch {
      setBanner('Microphone permission was denied. Type your request instead.');
      setPhase('idle');
    }
  }

  async function speak(answer) {
    if (!answer) return;
    setBanner('');
    setPhase('speaking');
    const controller = new AbortController();
    speakAbort.current = controller;
    try {
      const result = await api('/api/fraymus-os/speak', {
        method: 'POST',
        body: JSON.stringify({ text: answer, voice: status?.voice?.voiceId || 'vaughn-one' }),
        signal: controller.signal,
      });
      if (!result.url) throw new Error('Speech did not return audio.');
      const audio = new Audio(result.url);
      audioRef.current = audio;
      audio.onended = () => setPhase('idle');
      await audio.play();
    } catch (error) {
      if (error.name === 'AbortError') { setPhase('idle'); return; }
      setPhase('error');
      setBanner(error.body?.fallback === 'text' ? `${error.message} The answer stays on screen.` : error.message);
    }
  }

  async function decide(step, decision) {
    try {
      await api(`/api/fraymus-os/approvals/${step.id}`, { method: 'POST', body: JSON.stringify({ decision }) });
      if (sessionId.current) {
        await refresh(sessionId.current);
        // the agent continues after a decision and posts a follow-up turn: keep the transcript fresh
        const id = sessionId.current;
        for (let i = 0; i < 90 && sessionId.current === id; i += 1) {
          await new Promise(resolve => setTimeout(resolve, 2000));
          const body = await refresh(id);
          if (i > 2 && body.state !== 'thinking') break;
        }
      }
    } catch (error) {
      setBanner(error.message);
    }
  }

  const prompts = status?.suggestedPrompts || FALLBACK_PROMPTS;
  const brain = status?.brain;
  const waitingShown = (brain?.approvals || []).filter(a => !decided.has(a.id));
  const pickedShown = waitingShown.filter(a => picked.has(a.id));
  const waiting = (session?.tools || []).filter(step => step.status === 'awaiting_approval').length;
  const models = status?.ollama?.models || [];
  const telemetry = status?.telemetry;
  const memoryPct = status?.host?.memoryTotalBytes
    ? Math.round((status.host.memoryUsedBytes / status.host.memoryTotalBytes) * 1000) / 10
    : null;
  const assistant = [...(session?.turns || [])].reverse().find(turn => turn.role === 'assistant' && (turn.answer || turn.error));
  const routeClass = assistant?.routeClass || status?.ollama?.routeClass;

  return (
    <section className="command">
      <header className="telemetry-bar">
        <div>
          <strong>F.R.A.Y.M.U.S.</strong>
          <span>Fractal Reasoning, Adaptive Yield — Memory Unified System</span>
        </div>
        <div className="pills">
          <span className={`pill route-${routeClass || 'unconfigured'}`}>{routeLabel(routeClass)}</span>
          <span>WS {wsStatus || '…'}</span>
          <span>Local {telemetry ? telemetry.localCalls : '—'}</span>
          <span>Private {telemetry ? telemetry.privateCalls : '—'}</span>
          <span>Public {telemetry ? telemetry.publicCalls : '—'}</span>
          <span>Tokens {telemetry?.tokensMeasured ? telemetry.tokensOut : '—'}</span>
          <span>Data sent {telemetry ? formatBytes(telemetry.dataSentBytes) : '—'}</span>
          <span>{clock.toLocaleTimeString()}</span>
        </div>
      </header>
      {brain && (
        <div className="brain-strip" aria-label="What the agent can reach">
          <span className={brain.connected ? 'pill route-local' : 'pill'}>{brain.connected ? `Brain: ${brain.agentId}` : 'Brain not connected'}</span>
          <span><b>{brain.tools}</b> tools</span>
          <span title="Hermes skills built into Chandra as tools (hermes.* and spore.read). Hermes's manifest lists 34 skills: 15 built here, 4 already existed, 6 covered by other tools, 8 not built (need a token, paid API or binary), 1 declined. Your Hermes agents' own skills are on their machines."><b>{brain.hermesTools}</b> Hermes tools</span>
          <span title={`Every agent in the fleet: hand-written ones plus ${brain.forgedAgents ?? '?'} forged ones. ${brain.retiredAgents ?? 0} of them are retired from goal work (they scored poorly) but can still be asked directly. A person's forge request is never refused by the 30-agent cap.`}><b>{brain.agents ?? '—'}</b> agents{brain.forgedAgents != null ? ` (${brain.forgedAgents} forged)` : ''}</span>
          <span title={(() => { const b = brain.skillsByStatus || {}; const all = Object.values(b).reduce((x, y) => x + y, 0); return `Skills the forge made from proved programs and that agents can call now. ${all} forged in all: ${Object.entries(b).map(([k, v]) => `${v} ${k}`).join(', ')}. Stored in the database; a restart does not change them.`; })()}><b>{brain.skills ?? '—'}</b> active skills{brain.skillsByStatus ? ` of ${Object.values(brain.skillsByStatus).reduce((x, y) => x + y, 0)}` : ''}</span>
          <span><b>{brain.gScore != null ? brain.gScore.toFixed(2) : '—'}</b> g-score</span>
          <span><b>{brain.agentRuns24h ?? '—'}</b> runs today</span>
          <button type="button" className={`waiting-toggle ${brain.pendingApprovals ? 'needs-you' : ''}`} onClick={() => setShowWaiting(v => !v)}
            disabled={!brain.pendingApprovals} title="Agent steps that wait for your approval before they run">
            <b>{brain.pendingApprovals ?? 0}</b> waiting on you
          </button>
          <span className="mode-switch">
            <button type="button" className={mode === 'auto' ? 'on' : ''} onClick={() => setMode('auto')} title="Requests go to the agent, which can call tools">Agent</button>
            <button type="button" className={mode === 'quick' ? 'on' : ''} onClick={() => setMode('quick')} title="Instant lookups and plain chat, no tools">Quick</button>
          </span>
        </div>
      )}
      {showWaiting && waitingShown.length > 0 && (
        <div className="waiting-bar" role="toolbar" aria-label="Answer several approvals">
          <label>
            <input type="checkbox" checked={pickedShown.length === waitingShown.length}
              ref={el => { if (el) el.indeterminate = pickedShown.length > 0 && pickedShown.length < waitingShown.length; }}
              onChange={e => setPicked(e.target.checked ? new Set(waitingShown.map(a => a.id)) : new Set())} />
            Select all ({waitingShown.length})
          </label>
          <button type="button" onClick={() => setPicked(new Set())} disabled={!pickedShown.length}>Deselect all</button>
          <button type="button" onClick={() => decideApprovals(pickedShown, true)} disabled={!pickedShown.length || deciding}>Approve selected ({pickedShown.length})</button>
          <button type="button" onClick={() => decideApprovals(pickedShown, false)} disabled={!pickedShown.length || deciding}>Deny selected ({pickedShown.length})</button>
          {deciding && <span className="muted">working…</span>}
        </div>
      )}
      {showWaiting && waitingShown.length > 0 && (
        <ul className="waiting-list" aria-label="Steps waiting for your approval">
          {waitingShown.map(a => (
            <li key={a.id} className={picked.has(a.id) ? 'picked' : ''}>
              <input type="checkbox" aria-label={`Select ${a.tool}`} checked={picked.has(a.id)}
                onChange={() => setPicked(prev => { const next = new Set(prev); if (next.has(a.id)) next.delete(a.id); else next.add(a.id); return next; })} />
              <div>
                <b>{a.tool}</b> <span className="muted">from {a.agentId || 'an agent'} · {ago(a.createdAt)}{a.reaskedFrom && a.originalCreatedAt ? ` · asked again; first requested ${ago(a.originalCreatedAt)} (that approval expired)` : ''}</span>
                <code>{a.args}</code>
                {a.card && ((a.card.customerTurns && a.card.customerTurns.length) || a.card.mismatch) && (
                  <div className={a.card.mismatch ? 'warn' : 'muted'}>
                    Customer asked: <b>{a.card.customerAskedText && a.card.customerAskedText.length ? a.card.customerAskedText.join(' / ') : '(no amount in their words)'}</b> · proposed: <b>{a.card.proposedText ?? (a.tool === 'support.cancel_order' ? 'cancel' : 'the whole order')}</b>{a.card.orderCurrency && <> · order currency: <b>{a.card.orderCurrency}</b></>}
                    {a.card.currencyConfirmRequired && <div><b>Another currency</b>: the customer named {(a.card.currency?.foreign || []).join(', ')} on an order in {a.card.confirmCurrency}. Nothing is converted for you: set the converted {a.card.confirmCurrency} amount, then confirm it with the currency.</div>}
                    {a.card.alreadyRefundedText && <div><b>Already refunded</b>: {a.card.alreadyRefundedText}</div>}
                    {a.card.withdrawn && <div><b>The customer withdrew this</b>: it cannot be approved. {a.card.mismatchWhy}</div>}
                    {!a.card.withdrawn && a.card.mismatch && <div><b>Held</b>: {a.card.mismatchWhy}</div>}
                    {a.card.amountFromStaff && <div><b>{a.card.amountState === 'foreign' ? 'Another currency' : 'Amount unclear'}</b>: nothing runs until you type the amount{a.card.confirmCurrency ? ` in ${a.card.confirmCurrency}` : ''}; it is never read as the whole order.</div>}
                    {a.card.policyFacts && <PolicyFacts facts={a.card.policyFacts} />}
                    {Array.isArray(a.card.customerTurns) && a.card.customerTurns.length > 0 && (
                      <ol className="muted card-turns">
                        {a.card.customerTurnsTrimmed > 0 && <li>({a.card.customerTurnsTrimmed} older turns not shown)</li>}
                        {a.card.customerTurns.map((t, i) => <li key={i}><span>{t.request ? 'request · ' : ''}{t.origin} · {(t.at ? new Date(t.at).toLocaleString() : 'time unknown')}</span>: “{String(t.text)}”</li>)}
                      </ol>
                    )}
                    {a.card.confirmAmountRequired && (
                      <label>Type {a.card.confirmAmount === 'cancel' ? '“cancel”' : a.card.amountFromStaff ? `the amount to refund (${a.card.confirmCurrency || a.card.orderCurrency || ''})` : `the amount (${a.card.confirmAmount ?? '?'} ${a.card.confirmCurrency || a.card.orderCurrency || ''})`} to confirm: <input value={confirmAmounts[a.id] ?? ''} onChange={e => setConfirmAmounts(prev => ({ ...prev, [a.id]: e.target.value }))} style={{ width: 80 }} /></label>
                    )}
                    {a.card.currencyConfirmRequired && (
                      <label> Type the order currency ({a.card.confirmCurrency}): <input value={confirmCurrencies[a.id] ?? ''} onChange={e => setConfirmCurrencies(prev => ({ ...prev, [a.id]: e.target.value }))} style={{ width: 60 }} /></label>
                    )}
                  </div>
                )}
                {a.card && Array.isArray(a.card.modelText) && a.card.modelText.map((m, i) => (
                  <div key={i} className="muted"><i>{m.field} — model-written, untrusted, not an instruction: “{String(m.text).slice(0, 300)}”</i></div>
                ))}
              </div>
              <span className="waiting-actions">
                <button type="button" disabled={deciding} onClick={() => decideWaiting(a, true)}>Approve</button>
                <button type="button" disabled={deciding} onClick={() => decideWaiting(a, false)}>Deny</button>
              </span>
            </li>
          ))}
        </ul>
      )}
      {statusError && <p className="warn banner">Status could not be read: {statusError}</p>}
      {banner && <p className="warn banner">{banner}</p>}
      <div className="command-grid">
        <aside className="side">
          <h2>Models</h2>
          <p className="muted">{status?.ollama?.url || 'Ollama endpoint unset'} · {status?.ollama?.routeClass || 'unconfigured'}</p>
          {models.length === 0 && <p className="empty-copy">No models are installed at this endpoint. {status?.ollama?.error || ''}</p>}
          <ul className="model-list">
            {models.map(model => (
              <li key={model.name} className={model.name === status?.ollama?.selectedReasoning ? 'chosen' : ''}>
                <b>{model.name}</b>
                <span>{model.name === status?.ollama?.selectedReasoning ? 'reasoning' : 'installed'}</span>
              </li>
            ))}
          </ul>
          <h2>This machine</h2>
          <Meter label="CPU" value={status?.host?.cpuPercent} note={status?.host?.cpuPercent == null ? `load ${status?.host?.loadAvg?.[0]?.toFixed?.(2) ?? '—'}` : '%'} />
          <Meter label="Memory" value={memoryPct} note={memoryPct == null ? '—' : '% in use'} />
          <p className="muted">Tokens/sec {telemetry?.tokensPerSec ?? '—'} · measured from provider counts, not estimated.</p>
        </aside>
        <div className="stage">
          <Orb state={phase} pulse={pulse} />
          <p className="model-caption" title="What really answered: the model pool sends each agent call to whichever machine can take it">
            {phase === 'thinking'
              ? `Thinking on ${agentModel || 'the model pool'}${(pulse?.rings?.find(r => r.id === 'routing')?.hosts || []).filter(h => h.inFlight).map(h => ` · ${h.name} answering`).join('') || ''}`
              : assistant?.model
                ? `${assistant.model} · ${routeLabel(routeClass)}`
                : brain?.lastModel
                  ? `Last answered: ${brain.lastModel.model} on ${brain.lastModel.host === 'local' ? 'this PC' : brain.lastModel.host} · ${ago(brain.lastModel.at)}`
                  : `${status?.ollama?.selectedReasoning || 'No model selected'} · ${routeLabel(routeClass)}`}
          </p>
          {mode !== 'quick' && poolModels.length > 0 && (
            <label className="model-pick">
              <span>Agent model</span>
              <select value={agentModel} onChange={event => chooseModel(event.target.value)}>
                <option value="">Automatic — the pool picks the fastest machine</option>
                {agentModel && !poolModels.some(m => m.model === agentModel) && <option value={agentModel}>{agentModel} (not reachable now)</option>}
                {poolModels.map(m => (
                  <option key={m.model} value={m.model}>{m.model} — {m.hosts.map(h => (h === 'local' ? 'this PC' : h)).join(', ')}</option>
                ))}
              </select>
            </label>
          )}
          <article className="answer">
            {assistant?.answer ? <MarkdownText text={assistant.answer} className="md-answer" /> : (phase === 'thinking'
              ? (mode === 'quick' ? 'Working with the installed model…' : 'The agent is working. Tool calls appear in the transcript panel as they happen.')
              : (brain?.connected && mode !== 'quick'
                ? 'Ask for anything below, or in your own words. The agent picks tools, shows each call, and stops for your approval before anything leaves this machine.'
                : 'Ask for a recall, a health check, or a draft.'))}
            {waiting > 0 && <span className="needs-you inline"> {waiting} step{waiting === 1 ? '' : 's'} waiting for your approval in the transcript panel</span>}
          </article>
          {assistant?.sources?.length > 0 && (
            <div className="chips">
              {assistant.sources.map(source => (
                <button type="button" key={source.id} onClick={() => onInspect?.(source.sourceId || source.title)}>
                  {source.kind} · {source.title}
                </button>
              ))}
            </div>
          )}
          {attached.length > 0 && (
            <ul className="attach-chips" aria-label="Attached files">
              {attached.map(a => (
                <li key={a.key} className={`attach-chip ${a.status}`} title={a.error ? `${a.name}: ${a.error}` : a.name}>
                  {a.preview ? <img src={a.preview} alt="" /> : <span className="attach-icon" aria-hidden="true">{FILE_ICONS[a.kind] || '📎'}</span>}
                  <span className="attach-name">{a.name}</span>
                  <span className="attach-size">{a.status === 'uploading' ? 'uploading…' : a.status === 'error' ? a.error : formatBytes(a.size)}</span>
                  <button type="button" onClick={() => removeAttached(a.key)} aria-label={`Remove ${a.name}`}>×</button>
                </li>
              ))}
            </ul>
          )}
          <form className={`ask${dragging ? ' dragging' : ''}`} onSubmit={event => { event.preventDefault(); send(); }} {...dragHandlers}>
            <button type="button" className={phase === 'listening' ? 'mic live' : 'mic'} onClick={toggleMic}>
              {phase === 'listening' ? 'Stop mic' : 'Talk'}
            </button>
            <button type="button" className="attach" onClick={() => fileInput.current?.click()} title="Attach files: pictures, video, audio, PDF, Office, text or code (or drop them here)" aria-label="Attach files" disabled={mode === 'quick'}>
              Attach
            </button>
            <input ref={fileInput} type="file" multiple hidden accept={ATTACH_ACCEPT} onChange={event => { attachFiles(event.target.files); event.target.value = ''; }} />
            <input
              value={text}
              onChange={event => setText(event.target.value)}
              onPaste={event => { const files = [...(event.clipboardData?.files || [])]; if (files.length && mode !== 'quick') { event.preventDefault(); attachFiles(files); } }}
              ref={inputRef}
              placeholder={dragging ? 'Drop files to attach them…' : attached.length ? 'Say what to do with the files (summarise, remember, make it 8-bit…)' : mode === 'quick' ? 'Ask F.R.A.Y.M.U.S…' : 'Ask, build, research, create…'}
              aria-label="Command"
            />
            {(phase === 'thinking' || phase === 'speaking' || phase === 'listening') && (
              <button type="button" className="stop" onClick={cancel}>Stop</button>
            )}
            <button type="button" onClick={() => speak(assistant?.answer)} disabled={!assistant?.answer}>Speak</button>
            <button type="submit">Send</button>
          </form>
          {/* what it can do, read live from the tool registry (the hand-written deck of 17 prompts is gone) */}
          <Catalogue disabled={phase === 'thinking'} onPick={starter => { setText(starter); inputRef.current?.focus(); }} />
          {(shelf.total > 0 || shelfSearch) && (
            <div className="shelf" aria-label="Made on this machine">
              <div className="shelf-head">
                <b>Made here</b>
                <span>{shelfSearch ? `${shelf.matched ?? 0} of ${shelf.total} match` : `${shelf.total} item${shelf.total === 1 ? '' : 's'}`}</span>
                <input className="shelf-search" type="search" value={shelfQuery} onChange={event => setShelfQuery(event.target.value)} placeholder="Search what was made…" aria-label="Search artifacts" />
                <button type="button" className="library-button" onClick={() => setLibraryOpen(true)} title="Everything made here: browse, download, export">Library</button>
                {SHELF_KINDS.filter(k => shelf.counts?.[k.id]).map(k => (
                  <button type="button" key={k.id} className={shelfKind === k.id ? 'on' : ''} onClick={() => setShelfKind(shelfKind === k.id ? '' : k.id)}>{k.label} {shelf.counts[k.id]}</button>
                ))}
              </div>
              <div className="shelf-row">
                {shelf.artifacts.map(item => (
                  <button type="button" key={item.kind + item.id} className={`shelf-card kind-${item.kind}`} onClick={() => openArtifact(item)} title={item.kind === 'site' ? 'Opens in a new tab' : 'Opens here'}>
                    {item.kind === 'image' && <img className="shelf-thumb" src={item.media} alt="" loading="lazy" />}
                    {item.kind === 'video' && <video className="shelf-thumb" src={`${item.media}#t=0.5`} preload="metadata" muted playsInline />}
                    <span className="shelf-kind">{item.kind}</span>
                    <strong>{item.title}</strong>
                    <span className="shelf-meta">{item.detail} · {ago(item.at)}</span>
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
        <aside className="trace">
          <h2>Transcript and tools</h2>
          <div className="transcript">
            {(session?.turns || []).length === 0 && <p className="muted">Nothing has been said in this session.</p>}
            {(session?.turns || []).map(turn => (
              <div key={turn.id} className={`turn ${turn.role}`}>
                <b>{turn.role === 'user' ? 'You' : 'F.R.A.Y.M.U.S.'}</b>
                {turn.role === 'user' ? <span>{turn.text}{turn.attachments?.length > 0 && <small className="turn-files"> 📎 {turn.attachments.map(f => f.name).join(', ')}</small>}</span> : turn.answer ? <MarkdownText text={turn.answer} /> : <span>{turn.error || turn.state}</span>}
              </div>
            ))}
          </div>
          <div className="tools">
            {(session?.tools || []).map(step => (
              <div key={step.id} className={`tool ${step.status}`}>
                <b>{step.tool}</b>
                <span>{step.status.replace('_', ' ')}{step.result?.approvedByHuman ? ' · approved by you' : ''}</span>
                {step.args && Object.keys(step.args).length > 0 && <p className="tool-args">{JSON.stringify(step.args).slice(0, 220)}</p>}
                {step.result?.reason && <p>{step.result.reason}</p>}
                {step.result?.preview && <p className="tool-preview">{step.result.preview}</p>}
                {step.status === 'awaiting_approval' && (
                  <div className="approval">
                    <button type="button" onClick={() => decide(step, 'approve')}>Approve</button>
                    <button type="button" onClick={() => decide(step, 'deny')}>Deny</button>
                  </div>
                )}
              </div>
            ))}
          </div>
          <BrainGraph compact onOpen={() => onOpenSurface('brain')} />
        </aside>
      </div>
      {libraryOpen && <LibraryPanel onClose={() => setLibraryOpen(false)} onOpen={item => { openArtifact(item); }} />}
      {viewer && (
        <div className="viewer-backdrop" onClick={() => setViewer(null)}>
          <div className="viewer" role="dialog" aria-label={viewer.title} onClick={event => event.stopPropagation()}>
            <header>
              <div><span className="shelf-kind">{viewer.kind}</span><strong>{viewer.title}</strong></div>
              <div>
                {viewer.format !== 'media' && viewer.format !== 'file' && <button type="button" onClick={() => { navigator.clipboard?.writeText(viewer.text).then(() => setBanner('Copied.'), () => setBanner('Copy was blocked by the browser.')); }}>Copy</button>}
                {viewer.format === 'media' && <a className="viewer-link" href={viewer.media} target="_blank" rel="noopener noreferrer">Open file</a>}
                {viewer.id && <a className="viewer-link" href={downloadHref(viewer)} download>Download</a>}
                {viewer.id && <a className="viewer-link" href={bundleHref(viewer)} download title="The file, how it was made, and the folder it was made in">Bundle</a>}
                <button type="button" onClick={() => { setText(`About "${viewer.title}": `); setViewer(null); inputRef.current?.focus(); }}>Ask about it</button>
                <button type="button" onClick={() => setViewer(null)}>Close</button>
              </div>
            </header>
            {viewer.path && <p className="muted">{viewer.path}</p>}
            {viewer.format === 'file' ? (
              <div className="viewer-media">
                {viewer.kind === 'model' && <ModelViewer src={`/api/hermes/artifacts/media?kind=model&id=${encodeURIComponent(viewer.id)}`} />}
                {inlineDoc(viewer) && <iframe title={viewer.title} src={`${downloadHref(viewer)}&inline=1`} style={{ width: '100%', height: inlineDoc(viewer) === 'pdf' ? '70vh' : '50vh', border: 0, borderRadius: 8, background: '#fff' }} />}
                <p>{viewer.kind === 'model' ? 'A 3-D model (.glb): Download opens it in Blender, a 3-D viewer or a game engine.' : inlineDoc(viewer) ? 'Download keeps a copy.' : 'This kind of document cannot be shown here. Download it to open it.'}</p>
                {viewer.prompt && <p className="viewer-prompt"><b>Made from:</b> {viewer.prompt}</p>}
                <p className="muted">{viewer.detail}</p>
              </div>
            ) : viewer.format === 'media' ? (
              <div className="viewer-media">
                {viewer.kind === 'image' && <img src={viewer.media} alt={viewer.title} />}
                {viewer.kind === 'video' && <video src={viewer.media} controls autoPlay playsInline />}
                {viewer.kind === 'audio' && <audio src={viewer.media} controls autoPlay />}
                {viewer.prompt && <p className="viewer-prompt"><b>{viewer.op === 'compose' ? 'Composed from' : viewer.kind === 'audio' ? 'Says' : 'Prompt / text'}:</b> {viewer.prompt}</p>}
                <p className="muted">{viewer.detail}{viewer.params && Object.keys(viewer.params).length > 0 ? ` · ${Object.entries(viewer.params).slice(0, 8).map(([key, value]) => `${key} ${value}`).join(' · ')}` : ''}</p>
                {!viewer.op && <p className="muted">Made before provenance was recorded: nothing is known about how.</p>}
              </div>
            ) : (
              <pre className={viewer.format === 'code' ? 'code' : ''}>{viewer.text}</pre>
            )}
          </div>
        </div>
      )}
    </section>
  );
}

function Meter({ label, value, note }) {
  const width = Number.isFinite(value) ? Math.max(0, Math.min(100, value)) : 0;
  return (
    <div className="meter">
      <div><span>{label}</span><span>{Number.isFinite(value) ? value : note}</span></div>
      <div className="track"><div style={{ width: `${width}%` }} /></div>
    </div>
  );
}
