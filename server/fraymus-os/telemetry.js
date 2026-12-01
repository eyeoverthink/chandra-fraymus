import { randomUUID } from 'node:crypto';

// Measured 2026-12-01: fraymus_os_requests held 291,607 rows; summary() loaded every one of them into JavaScript on
// each home-screen status poll (705 ms, every few seconds), and record() wrote one row per model call (~49 ms each at
// synchronous=FULL). Now the summary is running totals — one SQL aggregate at start, then each recorded row is folded
// in as it happens — and rows are written in one transaction every FLUSH_MS (list() flushes first, so the log is never
// behind what it shows). The totals are exactly what the old row-by-row loop computed.
const FLUSH_MS = 5_000, FLUSH_AT = 200;

export function createTelemetry(db) {
  const insert = db.prepare(`INSERT INTO fraymus_os_requests (
    id, kind, endpoint, route_class, model, bytes_sent, bytes_received,
    tokens_in, tokens_out, eval_duration_ns, duration_ms, ok, error, created_at
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);

  const totals = { calls: { local: 0, private: 0, public: 0, other: 0 }, bytesSent: { local: 0, private: 0, public: 0, other: 0 }, blockedPublic: 0, tokensIn: 0, tokensOut: 0, sawTokens: false, tokenSeconds: 0, tokenWeight: 0, requestCount: 0 };
  const bucketOf = rc => (['local', 'private', 'public'].includes(rc) ? rc : 'other');

  // One aggregate over what is already stored; the same rules as fold() below.
  try {
    for (const r of db.prepare(`SELECT
        CASE WHEN error = 'public_cloud_disabled' THEN 'blocked'
             WHEN route_class IN ('local', 'private', 'public') THEN route_class ELSE 'other' END AS bucket,
        COUNT(*) AS n,
        SUM(COALESCE(bytes_sent, 0)) AS bytes,
        SUM(CASE WHEN tokens_in IS NOT NULL OR tokens_out IS NOT NULL THEN 1 ELSE 0 END) AS token_rows,
        SUM(COALESCE(tokens_in, 0)) AS tin, SUM(COALESCE(tokens_out, 0)) AS tout,
        SUM(CASE WHEN tokens_out IS NULL THEN 0 WHEN eval_duration_ns > 0 THEN eval_duration_ns / 1e9 WHEN duration_ms > 0 THEN duration_ms / 1000.0 ELSE 0 END) AS secs,
        SUM(CASE WHEN tokens_out IS NOT NULL AND (eval_duration_ns > 0 OR duration_ms > 0) THEN tokens_out ELSE 0 END) AS weight
      FROM fraymus_os_requests GROUP BY bucket`).all()) {
      totals.requestCount += r.n;
      if (r.bucket === 'blocked') { totals.blockedPublic += r.n; continue; }
      totals.calls[r.bucket] += r.n;
      totals.bytesSent[r.bucket] += r.bytes || 0;
      if (r.token_rows > 0) { totals.sawTokens = true; totals.tokensIn += r.tin || 0; totals.tokensOut += r.tout || 0; }
      totals.tokenSeconds += r.secs || 0; totals.tokenWeight += r.weight || 0;
    }
  } catch (e) { console.error('[telemetry] could not read stored totals:', e.message); }

  function fold(v) {
    // v = the row's values in column order (see insert)
    const [, , , routeClass, , bytesSent, , tokensIn, tokensOut, evalNs, durationMs, , error] = v;
    totals.requestCount += 1;
    if (error === 'public_cloud_disabled') { totals.blockedPublic += 1; return; }
    const b = bucketOf(routeClass);
    totals.calls[b] += 1;
    totals.bytesSent[b] += bytesSent || 0;
    if (tokensIn != null || tokensOut != null) { totals.sawTokens = true; totals.tokensIn += tokensIn || 0; totals.tokensOut += tokensOut || 0; }
    if (tokensOut != null) {
      if (evalNs > 0) { totals.tokenSeconds += evalNs / 1e9; totals.tokenWeight += tokensOut; }
      else if (durationMs > 0) { totals.tokenSeconds += durationMs / 1000; totals.tokenWeight += tokensOut; }
    }
  }

  let pending = [], timer = null;
  function flush() {
    if (timer) { clearTimeout(timer); timer = null; }
    if (!pending.length) return 0;
    const rows = pending; pending = [];
    try { db.transaction(list => { for (const v of list) insert.run(...v); })(rows); }
    catch (e) { console.error('[telemetry] rows not written:', e.message, rows.length); }
    return rows.length;
  }
  process.once('beforeExit', flush);
  process.prependListener('exit', () => { try { flush(); } catch (_) {} }); // before db.js closes the database

  function record(entry) {
    const v = [
      entry.id || randomUUID(),
      entry.kind || 'request',
      entry.endpoint || null,
      entry.routeClass || 'invalid',
      entry.model || null,
      Number.isFinite(entry.bytesSent) ? entry.bytesSent : 0,
      Number.isFinite(entry.bytesReceived) ? entry.bytesReceived : null,
      Number.isFinite(entry.tokensIn) ? entry.tokensIn : null,
      Number.isFinite(entry.tokensOut) ? entry.tokensOut : null,
      Number.isFinite(entry.evalDurationNs) ? entry.evalDurationNs : null,
      Number.isFinite(entry.durationMs) ? entry.durationMs : 0,
      entry.ok ? 1 : 0,
      entry.error || null,
      Date.now(),
    ];
    fold(v);
    pending.push(v);
    if (pending.length >= FLUSH_AT) flush();
    else if (!timer) { timer = setTimeout(flush, FLUSH_MS); timer.unref?.(); }
  }

  function list(limit = 50) {
    flush(); // the log shows everything recorded so far
    const capped = Math.min(200, Math.max(1, limit));
    return db.prepare(`SELECT id, kind, endpoint, route_class AS routeClass, model,
      bytes_sent AS bytesSent, bytes_received AS bytesReceived,
      tokens_in AS tokensIn, tokens_out AS tokensOut,
      eval_duration_ns AS evalDurationNs, duration_ms AS durationMs,
      ok, error, created_at AS createdAt
      FROM fraymus_os_requests ORDER BY created_at DESC LIMIT ?`).all(capped);
  }

  function summary() {
    const { calls, bytesSent, tokenSeconds, tokenWeight } = totals;
    return {
      localCalls: calls.local,
      privateCalls: calls.private,
      publicCalls: calls.public,
      blockedPublicAttempts: totals.blockedPublic,
      otherCalls: calls.other,
      bytesSent: { ...bytesSent },
      dataSentBytes: bytesSent.local + bytesSent.private + bytesSent.public + bytesSent.other,
      tokensIn: totals.sawTokens ? totals.tokensIn : null,
      tokensOut: totals.sawTokens ? totals.tokensOut : null,
      tokensPerSec: tokenSeconds > 0 ? Math.round((tokenWeight / tokenSeconds) * 100) / 100 : null,
      tokensMeasured: totals.sawTokens,
      requestCount: totals.requestCount,
      measured: true,
    };
  }

  return { record, list, summary, flush };
}
