// Local Ollama watchdog (2026-12-07): this PC's Ollama stopped answering at 08:30 and nothing started it again for 12
// hours; meanwhile every cast build failed with "resource pressure" and the model pool lost its local models. When the
// resource envelope has seen the local Ollama not answering for OLLAMA_DOWN_MS, start it the way the Windows Startup
// shortcut does ("ollama app.exe", which runs the server), at most once per OLLAMA_RETRY_MS. Only an Ollama on this PC,
// only on Windows, only an installed one; OLLAMA_WATCHDOG=off turns it off.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { spawn } from 'node:child_process';

export const OLLAMA_DOWN_MS = 3 * 60_000;
export const OLLAMA_RETRY_MS = 30 * 60_000;
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

export const ollamaAppPath = (env = process.env) =>
  env.OLLAMA_APP_PATH || join(env.LOCALAPPDATA || '', 'Programs', 'Ollama', 'ollama app.exe');

/** Pure: should the watchdog start Ollama now? → {start, why} */
export function watchdogDecision({ downSince, now, lastStartAt = 0, url, platform, appExists, enabled = true }) {
  if (downSince == null) return { start: false, why: 'answering' };
  if (!enabled) return { start: false, why: 'the watchdog is turned off (OLLAMA_WATCHDOG=off)' };
  let host = '';
  try { host = new URL(url).hostname; } catch { /* not a URL */ }
  if (!LOCAL_HOSTS.has(host)) return { start: false, why: `Ollama at ${url} is not on this PC` };
  if (platform !== 'win32') return { start: false, why: 'starting Ollama is only done on Windows' };
  if (!appExists) return { start: false, why: 'Ollama is not installed where expected' };
  if (now - downSince < OLLAMA_DOWN_MS) return { start: false, why: 'down for less than the grace period' };
  if (lastStartAt && now - lastStartAt < OLLAMA_RETRY_MS) return { start: false, why: 'started recently; waiting before another try' };
  return { start: true, why: `not answering for ${Math.round((now - downSince) / 60_000)} min` };
}

const state = { downSince: null, lastStartAt: 0, starts: 0, lastWhy: null };
export const ollamaWatchdogStatus = () => ({ ...state });

/** Called with each envelope reading. Never throws. */
export function observeOllama(available, { url, now = Date.now(), env = process.env, platform = process.platform, start = startOllamaApp, log = console } = {}) {
  try {
    if (available) { if (state.downSince != null) log.log?.('[ollama-watchdog] the local Ollama answers again'); state.downSince = null; return { start: false, why: 'answering' }; }
    if (state.downSince == null) state.downSince = now;
    const app = ollamaAppPath(env);
    const d = watchdogDecision({ downSince: state.downSince, now, lastStartAt: state.lastStartAt, url, platform,
      appExists: existsSync(app), enabled: String(env.OLLAMA_WATCHDOG || '').toLowerCase() !== 'off' });
    if (d.start) {
      state.lastStartAt = now; state.starts++; state.lastWhy = d.why;
      log.warn?.(`[ollama-watchdog] the local Ollama is ${d.why}; starting ${app}`);
      start(app);
    }
    return d;
  } catch (e) {
    log.error?.(`[ollama-watchdog] ${e.message}`);
    return { start: false, why: e.message };
  }
}

function startOllamaApp(app) {
  const p = spawn(app, [], { detached: true, stdio: 'ignore', windowsHide: true });
  p.on('error', e => console.error(`[ollama-watchdog] could not start Ollama: ${e.message}`));
  p.unref();
}
