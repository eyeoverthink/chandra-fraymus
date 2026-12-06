import { OLLAMA_URL, HOST, PORT } from './config.js';

/**
 * System settings — what is true about this server, nothing invented.
 *
 * Until 2026-12-06 this module also stored `ollamaModel`, `autoReflect` and `reflectIntervalMin` in kv.system_settings
 * and the Settings panel let you "pick a model". Nothing in the server read any of them: model calls go through the
 * model pool (server/intelligence/model-pool.js, MODEL_HOSTS), reflection timing is the tunable
 * `reflection.min_interval_ms`. They were removed so the panel cannot claim a setting that does nothing. The old kv row
 * is left in place (harmless) and is not read.
 *
 * Real controls live where they act: protocol mode (/api/awareness/protocol), tunables (/api/intelligence/tunables),
 * model pool (/api/intelligence/model-pool), autonomy (/api/fraymus/autonomy/*), daemon (/api/daemon/*).
 */
let db;

export function installSettingsRoutes(app, database) {
  db = database;

  app.get('/api/settings', (_req, res) => {
    const mem = process.memoryUsage();
    res.json({
      server: { host: HOST, port: PORT, ollamaUrl: OLLAMA_URL, uptime: process.uptime(), pid: process.pid },
      memory: { rss: mem.rss, heapUsed: mem.heapUsed, heapTotal: mem.heapTotal },
      controls: {
        protocol: '/api/awareness/protocol',
        tunables: '/api/intelligence/tunables',
        modelPool: '/api/intelligence/model-pool',
        autonomy: '/api/fraymus/autonomy/status',
        daemon: '/api/daemon/status',
      },
    });
  });

  // Nothing here is writable any more; say where the real controls are instead of silently accepting a value.
  app.put('/api/settings', (_req, res) => {
    res.status(410).json({
      error: 'No settings are stored here any more: the old model/auto-reflect values were never read by the server. '
        + 'Use the protocol mode (POST /api/awareness/protocol/activate), tunables (PUT /api/intelligence/tunables/:name) '
        + 'or MODEL_HOSTS for the model pool.',
    });
  });

  // Models installed in THIS PC's Ollama (not loaded, not the pool). Kept for diagnostics.
  app.get('/api/settings/models', async (_req, res) => {
    try {
      const r = await fetch(`${OLLAMA_URL}/api/tags`, { signal: AbortSignal.timeout(10_000) });
      const data = await r.json();
      const models = (data.models || []).map(m => ({
        name: m.name,
        size: m.size,
        modified: m.modified_at,
        family: m.details?.family,
        paramSize: m.details?.parameter_size,
        quantization: m.details?.quantization_level,
      }));
      res.json({ models, scope: 'installed in this PC\'s Ollama' });
    } catch (e) {
      res.json({ models: [], scope: 'installed in this PC\'s Ollama', error: e.message });
    }
  });

  app.get('/api/settings/diagnostics', async (_req, res) => {
    const diag = { ollama: false, db: false, timestamp: Date.now() };
    try {
      const r = await fetch(`${OLLAMA_URL}/api/tags`, { signal: AbortSignal.timeout(5_000) });
      diag.ollama = r.ok;
      const d = await r.json();
      diag.ollamaInstalled = d.models?.length || 0;
    } catch (e) {
      diag.ollamaError = e.message;
    }
    try {
      db.prepare('SELECT 1').get();
      diag.db = true;
      diag.dbMode = db.prepare('PRAGMA journal_mode').get()?.journal_mode;
    } catch (e) {
      diag.dbError = e.message;
    }
    diag.nodeVersion = process.version;
    diag.platform = process.platform;
    diag.arch = process.arch;
    diag.uptime = process.uptime();
    res.json(diag);
  });
}
