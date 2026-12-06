import { useState, useEffect, useCallback } from 'react';

const platformsOf = (v) => {
  if (Array.isArray(v)) return v;
  try { const x = JSON.parse(v || '[]'); return Array.isArray(x) ? x : []; } catch (e) { console.warn('[calendar] unreadable platforms:', e.message); return String(v || '').split(',').map(s => s.trim()).filter(Boolean); }
};
const readJson = async (res) => { const d = await res.json().catch(() => ({})); if (!res.ok) throw new Error(d.error || res.statusText); return d; };

export default function CalendarPanel({ wsEvent }) {
  const [items, setItems] = useState([]);
  const [stats, setStats] = useState(null);
  const [tab, setTab] = useState('upcoming');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [scheduleForm, setScheduleForm] = useState({ topic: '', format: 'short_video', platforms: 'youtube,tiktok,instagram', when: '' });
  const [note, setNote] = useState('');

  const load = useCallback(async () => {
    try {
      setError('');
      const [calRes, statsRes] = await Promise.all([
        fetch('/api/calendar?limit=50'),
        fetch('/api/calendar/stats'),
      ]);
      const calData = await readJson(calRes);
      setItems(calData.items || []);
      setStats(await readJson(statsRes));
    } catch (e) { setError(e.message); }
  }, []);

  useEffect(() => { load(); }, [load]);
  useEffect(() => {
    if (wsEvent?.type === 'calendar') load();
  }, [wsEvent, load]);

  const suggest = async () => {
    setLoading(true);
    try {
      const res = await fetch('/api/calendar/suggest', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ count: 5, daysAhead: 7 }),
      });
      const data = await readJson(res);
      setNote(data.suggestions?.length ? `The model added ${data.suggestions.length} suggestions as reminders.` : 'The model returned no usable suggestions.');
      if (data.suggestions?.length) await load();
    } catch (e) { setError(e.message); }
    setLoading(false);
  };

  const learnPatterns = async () => {
    setLoading(true);
    try {
      const res = await fetch('/api/calendar/learn-patterns', { method: 'POST' });
      const data = await readJson(res);
      setNote(data.patterns ? `Learned ${data.patterns} timing patterns from analytics.` : `No patterns learned: ${data.note || 'no analytics data'}.`);
      await load();
    } catch (e) { setError(e.message); }
    setLoading(false);
  };

  const scheduleItem = async () => {
    if (!scheduleForm.topic.trim()) return;
    setLoading(true);
    try {
      const when = scheduleForm.when ? new Date(scheduleForm.when).getTime() : undefined;
      await readJson(await fetch('/api/calendar/schedule', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          topic: scheduleForm.topic,
          format: scheduleForm.format,
          platforms: scheduleForm.platforms.split(',').map(s => s.trim()).filter(Boolean),
          ...(when && !Number.isNaN(when) ? { scheduledAt: when } : {}),
        }),
      }));
      setScheduleForm({ topic: '', format: 'short_video', platforms: 'youtube,tiktok,instagram', when: '' });
      await load();
    } catch (e) { setError(e.message); }
    setLoading(false);
  };

  const cancelItem = async (id) => {
    try {
      await readJson(await fetch(`/api/calendar/${id}`, { method: 'DELETE' }));
      await load();
    } catch (e) { setError(e.message); }
  };

  const markDone = async (id) => {
    try {
      await readJson(await fetch(`/api/calendar/${id}/status`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ status: 'completed', outcome: 'marked done by hand' }) }));
      await load();
    } catch (e) { setError(e.message); }
  };

  const now = Date.now();
  const upcoming = items.filter(i => i.status === 'scheduled' && i.scheduled_at > now);
  const past = items.filter(i => i.status !== 'scheduled' || i.scheduled_at <= now);

  const tabs = [
    { key: 'upcoming', label: `Upcoming (${upcoming.length})` },
    { key: 'past', label: `Past (${past.length})` },
    { key: 'schedule', label: 'Schedule' },
    { key: 'patterns', label: 'Patterns' },
  ];

  const formatDate = (ts) => {
    if (!ts) return '—';
    const d = new Date(ts);
    return d.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  };

  const priorityColor = (p) => p >= 0.8 ? '#ef4444' : p >= 0.5 ? '#f59e0b' : '#10b981';

  return (
    <div style={{ padding: 16, color: '#e2e8f0' }}>
      <h2 style={{ margin: '0 0 4px', fontSize: 20, color: '#f59e0b' }}>Intelligent Content Calendar</h2>
      <p style={{ margin: '0 0 8px', fontSize: 13, color: '#94a3b8' }}>A list of planned content with dates. You add items, or a local model suggests some from dream notes and analytics.</p>
      <div style={{ background: '#1e293b', border: '1px solid #334155', borderRadius: 6, padding: '8px 12px', marginBottom: 12, fontSize: 12, color: '#cbd5e1' }}>
        Items here are <strong>reminders</strong>: nothing makes or posts them when their time comes, and "Completed" only changes when you mark an item done.
        To make something now, use Content Repurposing or Make. The Distribution panel keeps its own schedule that writes drafts when an entry is due.
      </div>
      {note && <div style={{ fontSize: 12, color: '#fcd34d', marginBottom: 10 }}>{note}</div>}

      {error && <div style={{ background: '#7f1d1d', border: '1px solid #dc2626', borderRadius: 6, padding: '8px 12px', marginBottom: 12, fontSize: 13 }}>{error}</div>}

      {stats && (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(120px, 1fr))', gap: 10, marginBottom: 16 }}>
          <StatCard label="Scheduled" value={stats.scheduled || 0} color="#f59e0b" />
          <StatCard label="Completed" value={stats.completed || 0} color="#10b981" />
          <StatCard label="Total" value={stats.total || 0} color="#6366f1" />
          <StatCard label="Past due, not done" value={stats.overdue || 0} color="#ef4444" />
          <StatCard label="Timing patterns" value={stats.patternCount ?? stats.patterns?.length ?? 0} color="#8b5cf6" />
        </div>
      )}
      {stats && !(stats.patternCount > 0) && (
        <p style={{ fontSize: 12, color: '#64748b', margin: '-8px 0 12px' }}>
          Timing patterns are learned only from engagement analytics of posted content ({stats.analyticsRows || 0} rows so far){stats.analyticsRows ? '; at least 2 posts in the same day and hour are needed for a pattern' : ', so there is nothing to learn from yet'}.
        </p>
      )}

      <div style={{ display: 'flex', gap: 6, marginBottom: 12, flexWrap: 'wrap' }}>
        {tabs.map(t => (
          <button key={t.key} onClick={() => setTab(t.key)}
            style={{ padding: '6px 14px', borderRadius: 6, border: 'none', cursor: 'pointer', fontSize: 13,
              background: tab === t.key ? '#f59e0b' : '#1e293b', color: tab === t.key ? '#000' : '#94a3b8' }}>
            {t.label}
          </button>
        ))}
      </div>

      <div style={{ display: 'flex', gap: 8, marginBottom: 16 }}>
        <button onClick={suggest} disabled={loading}
          style={{ padding: '8px 16px', borderRadius: 6, border: 'none', cursor: 'pointer', background: '#f59e0b', color: '#000', fontSize: 13 }}>
          {loading ? 'Working...' : 'Model suggestions'}
        </button>
        <button onClick={learnPatterns} disabled={loading}
          style={{ padding: '8px 16px', borderRadius: 6, border: 'none', cursor: 'pointer', background: '#8b5cf6', color: '#fff', fontSize: 13 }}>
          {loading ? 'Working...' : 'Learn timing patterns'}
        </button>
      </div>

      {(tab === 'upcoming' || tab === 'past') && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          {(tab === 'upcoming' ? upcoming : past).length === 0 && (
            <p style={{ color: '#64748b', fontSize: 13 }}>{tab === 'upcoming' ? 'No upcoming items. Add one under Schedule.' : 'No past items yet.'}</p>
          )}
          {(tab === 'upcoming' ? upcoming : past).map(item => (
            <div key={item.id} style={{ background: '#1e293b', borderRadius: 8, padding: 12, borderLeft: `3px solid ${priorityColor(item.priority)}` }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: 4 }}>
                <div style={{ fontWeight: 600, fontSize: 14 }}>{item.topic}</div>
                <span style={{ fontSize: 11, padding: '2px 8px', borderRadius: 4,
                  background: item.status === 'scheduled' ? '#1e3a5f' : item.status === 'completed' ? '#065f46' : '#7f1d1d',
                  color: item.status === 'scheduled' ? '#93c5fd' : item.status === 'completed' ? '#6ee7b7' : '#fca5a5' }}>
                  {item.status === 'scheduled' && item.scheduled_at <= now ? 'past due' : item.status}
                </span>
              </div>
              <div style={{ fontSize: 12, color: '#94a3b8', marginBottom: 4 }}>
                {formatDate(item.scheduled_at)} — {item.format} — {item.source}
              </div>
              {item.reasoning && <div style={{ fontSize: 12, color: '#64748b', fontStyle: 'italic', marginBottom: 6 }}>{item.reasoning}</div>}
              <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                {platformsOf(item.platforms).map(p => (
                  <span key={p} style={{ fontSize: 11, padding: '1px 6px', borderRadius: 3, background: '#334155', color: '#cbd5e1' }}>{p}</span>
                ))}
                {item.outcome && <span style={{ fontSize: 11, color: '#64748b' }}>{item.outcome}</span>}
                {item.status === 'scheduled' && (
                  <span style={{ marginLeft: 'auto', display: 'flex', gap: 6 }}>
                    <button onClick={() => markDone(item.id)}
                      style={{ padding: '2px 10px', borderRadius: 4, border: '1px solid #10b981', background: 'transparent', color: '#10b981', cursor: 'pointer', fontSize: 11 }}>
                      Mark done
                    </button>
                    <button onClick={() => cancelItem(item.id)}
                      style={{ padding: '2px 10px', borderRadius: 4, border: '1px solid #dc2626', background: 'transparent', color: '#dc2626', cursor: 'pointer', fontSize: 11 }}>
                      Cancel
                    </button>
                  </span>
                )}
              </div>
            </div>
          ))}
        </div>
      )}

      {tab === 'schedule' && (
        <div style={{ background: '#1e293b', borderRadius: 8, padding: 16 }}>
          <div style={{ marginBottom: 12 }}>
            <label style={{ display: 'block', fontSize: 12, color: '#94a3b8', marginBottom: 4 }}>Topic</label>
            <input value={scheduleForm.topic} onChange={e => setScheduleForm(p => ({ ...p, topic: e.target.value }))}
              placeholder="What content to create..."
              style={{ width: '100%', padding: '8px 12px', borderRadius: 6, border: '1px solid #334155', background: '#0f172a', color: '#e2e8f0', fontSize: 14, boxSizing: 'border-box' }} />
          </div>
          <div style={{ display: 'flex', gap: 12, marginBottom: 12 }}>
            <div style={{ flex: 1 }}>
              <label style={{ display: 'block', fontSize: 12, color: '#94a3b8', marginBottom: 4 }}>Format</label>
              <select value={scheduleForm.format} onChange={e => setScheduleForm(p => ({ ...p, format: e.target.value }))}
                style={{ width: '100%', padding: '8px 12px', borderRadius: 6, border: '1px solid #334155', background: '#0f172a', color: '#e2e8f0', fontSize: 13 }}>
                <option value="short_video">Short Video</option>
                <option value="long_video">Long Video</option>
                <option value="article">Article</option>
                <option value="podcast">Podcast</option>
                <option value="social_post">Social Post</option>
              </select>
            </div>
            <div style={{ flex: 1 }}>
              <label style={{ display: 'block', fontSize: 12, color: '#94a3b8', marginBottom: 4 }}>Platforms</label>
              <input value={scheduleForm.platforms} onChange={e => setScheduleForm(p => ({ ...p, platforms: e.target.value }))}
                style={{ width: '100%', padding: '8px 12px', borderRadius: 6, border: '1px solid #334155', background: '#0f172a', color: '#e2e8f0', fontSize: 13, boxSizing: 'border-box' }} />
            </div>
          </div>
          <div style={{ marginBottom: 12 }}>
            <label style={{ display: 'block', fontSize: 12, color: '#94a3b8', marginBottom: 4 }}>When (empty = this time tomorrow)</label>
            <input type="datetime-local" value={scheduleForm.when} onChange={e => setScheduleForm(p => ({ ...p, when: e.target.value }))}
              style={{ padding: '8px 12px', borderRadius: 6, border: '1px solid #334155', background: '#0f172a', color: '#e2e8f0', fontSize: 13 }} />
          </div>
          <button onClick={scheduleItem} disabled={loading || !scheduleForm.topic.trim()}
            style={{ padding: '8px 20px', borderRadius: 6, border: 'none', cursor: 'pointer', background: '#f59e0b', color: '#000', fontSize: 13 }}>
            Schedule
          </button>
        </div>
      )}

      {tab === 'patterns' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          {(!stats?.patterns || stats.patterns.length === 0) && (
            <p style={{ color: '#64748b', fontSize: 13 }}>No timing patterns learned yet. They come from engagement analytics of posted content ({stats?.analyticsRows || 0} rows exist).</p>
          )}
          {stats?.patterns?.map((p, i) => (
            <div key={p.id || i} style={{ background: '#1e293b', borderRadius: 8, padding: 12, display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <div>
                <div style={{ fontWeight: 600, fontSize: 14 }}>{p.platform || 'all'}</div>
                <div style={{ fontSize: 12, color: '#94a3b8' }}>
                  {['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][p.day_of_week] || '?'} at {p.hour}:00
                </div>
              </div>
              <div style={{ textAlign: 'right' }}>
                <div style={{ fontSize: 16, fontWeight: 700, color: '#f59e0b' }}>{((p.avg_engagement || 0) * 100).toFixed(1)}%</div>
                <div style={{ fontSize: 11, color: '#64748b' }}>{p.sample_count} samples — {((p.confidence || 0) * 100).toFixed(0)}% conf</div>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function StatCard({ label, value, color }) {
  return (
    <div style={{ background: '#1e293b', borderRadius: 8, padding: 12, borderLeft: `3px solid ${color}` }}>
      <div style={{ fontSize: 11, color: '#94a3b8', marginBottom: 4 }}>{label}</div>
      <div style={{ fontSize: 22, fontWeight: 700, color }}>{value}</div>
    </div>
  );
}
