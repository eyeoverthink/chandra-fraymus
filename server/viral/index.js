// Viral Engine entry point. The radar runs only when CHANDRA_VIRAL=1 (default off); without it the routes are installed
// and nothing is started, scheduled or fetched. Plan 1 is a dry run: publish.post is a stub and no route posts.
import { createRadar, startRadar } from './radar.js';
import { installViralRoutes as installRoutes } from './routes.js';

let radar = null, running = null;

const getRadar = deps => (radar ||= createRadar(deps));

/**
 * Register the skin capabilities: radar.scan, radar.score, make.trendPack, judge.corroborated, judge.blockedCategories,
 * judge.novelty, media.checks, model.rubric (judgeOnVoice) and publish.post (a stub returning { drafted: true }).
 */
export function registerViralCapabilities(deps) { return getRadar(deps).registerCapabilities(); }

/** The capabilities as tool definitions ({ name, description, network, impl }); radar.scan is network:'external'. */
export function createViralTools(deps) { return getRadar(deps).defs.map(d => ({ ...d })); }

export function startViralEngine({ env = process.env, ...opts } = {}) {
  if (env.CHANDRA_VIRAL !== '1') return { started: false, reason: 'CHANDRA_VIRAL is not 1' };
  if (running) return { started: true, already: true };
  const deps = { ...opts }; delete deps.timers;
  running = startRadar({ ...opts, radar: getRadar(deps) });
  return { started: true };
}

/** Stop the radar; resolves when the cycle and the pack being made have finished (no new ones start). */
export function stopViralEngine() {
  if (!running) return Promise.resolve();
  const r = running; running = null;
  return r.stop();
}

export function installViralRoutes(app) {
  installRoutes(app, { getRadar: () => radar, enabled: () => !!running });
}
