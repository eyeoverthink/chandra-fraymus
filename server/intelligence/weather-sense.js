// Weather sense — the forecast and active alerts for one place, from the US National Weather Service.
//
// Why (2026-12-04): Chandra made a film about a storm coming on the day a storm was coming. It was a coincidence — the
// goal engine picked a stock test sentence; nothing in Chandra knew the weather. This gives it a real sense of it.
//
// Privacy: the place (WEATHER_LOCATION — a place name, or "lat,lon") is turned into coordinates OFFLINE with NOMAD's maps
// (map-tools findPlace). Only those coordinates, rounded to two decimals (~1 km), are sent to api.weather.gov — no name,
// address, account or key. Nothing is sent until a location is configured. api.weather.gov is free, keyless, US only.
//
// Each poll (WEATHER_INTERVAL_MS, 30 min): /points → the forecast for the grid square + /alerts/active?point=. A new alert
// is published on the bus (system.weather), spoken by the narrator, and stored as a 'world' memory for 'system'; an alert
// that ends is published as cleared. The sense value (0–1, channel 'weather') is the strongest active alert's severity, or
// a share of the chance of storms in the next 12 hours when there is none.

import { randomUUID } from 'node:crypto';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { DATA_DIR } from '../config.js';
import { db } from '../db.js';
import { publish } from '../fleet/bus.js';
import { storeMemory } from '../fleet/agent-memory.js';

const DEFAULT_BASE = 'https://api.weather.gov';
const UA = 'chandra-fraymus weather sense (local agent)';   // generic on purpose: no name, account or contact leaves this PC
const MIN = 60_000;

// ── Pure parts ──────────────────────────────────────────────────────────────────────────────────
export const SEVERITY_SCORE = Object.freeze({ Extreme: 1, Severe: 0.8, Moderate: 0.5, Minor: 0.25, Unknown: 0.2 });
const STORMY = /thunder|storm|hurricane|tornado|blizzard|squall|gale|high wind|heavy rain|flood|snow|sleet|ice/i;

export const roundCoord = (x) => Math.round(Number(x) * 100) / 100;

export function parseLatLon(text) {
  const m = String(text || '').trim().match(/^(-?\d{1,2}(?:\.\d+)?)\s*,\s*(-?\d{1,3}(?:\.\d+)?)$/);
  if (!m) return null;
  const lat = Number(m[1]), lon = Number(m[2]);
  return Math.abs(lat) <= 90 && Math.abs(lon) <= 180 ? { lat, lon } : null;
}

// The next periods' chance of rain, weighted up when the forecast words say storm.
export function stormChance(periods = []) {
  let best = 0;
  for (const p of periods.slice(0, 2)) {
    const pop = Number(p?.probabilityOfPrecipitation?.value ?? p?.pop ?? 0) / 100;
    const words = `${p?.shortForecast || ''} ${p?.detailedForecast || ''}`;
    best = Math.max(best, STORMY.test(words) ? Math.max(pop, 0.5) : pop * 0.5);
  }
  return Math.max(0, Math.min(1, best));
}

export function weatherSignal({ alerts = [], periods = [] } = {}) {
  const alertMax = alerts.reduce((m, a) => Math.max(m, SEVERITY_SCORE[a.severity] ?? SEVERITY_SCORE.Unknown), 0);
  return +Math.max(alertMax, stormChance(periods) * 0.4).toFixed(3);
}

export function summarise(periods = [], alerts = []) {
  const p = periods[0];
  const now = p ? `${p.name}: ${p.shortForecast}, ${p.temperature}°${p.temperatureUnit}${p.windSpeed ? `, wind ${p.windSpeed} ${p.windDirection || ''}`.trimEnd() : ''}` : 'no forecast';
  const next = periods[1] ? `; ${periods[1].name}: ${periods[1].shortForecast}` : '';
  const warn = alerts.length ? ` — ${alerts.length} alert${alerts.length > 1 ? 's' : ''}: ${alerts.map(a => a.event).join(', ')}` : '';
  return now + next + warn;
}

// One alert from an NWS feature, keeping only what a person needs.
export function slimAlert(f) {
  const p = f?.properties || {};
  return { id: String(p.id || f?.id || ''), status: p.status || null, event: p.event || 'Alert', severity: p.severity || 'Unknown', urgency: p.urgency || null,
    certainty: p.certainty || null, headline: (p.headline || '').slice(0, 300), area: (p.areaDesc || '').slice(0, 200),
    onset: p.onset || p.effective || null, ends: p.ends || p.expires || null, instruction: (p.instruction || '').slice(0, 500) };
}

// ── Configuration and location ──────────────────────────────────────────────────────────────────
export function weatherConfig(env = process.env) {
  const location = String(env.WEATHER_LOCATION || '').trim();
  return {
    location,
    enabled: !!location && env.WEATHER_ENABLED !== '0',
    base: String(env.WEATHER_API_BASE || DEFAULT_BASE).replace(/\/+$/, ''),
    intervalMs: Math.max(5 * MIN, parseInt(env.WEATHER_INTERVAL_MS, 10) || 30 * MIN),
  };
}

// Place name → coordinates, offline (NOMAD's maps). "lat,lon" is used as given.
export async function resolveLocation(location, { findPlace = null } = {}) {
  const direct = parseLatLon(location);
  if (direct) return { ...direct, label: location, via: 'coordinates' };
  const find = findPlace || (await import('../media/map-tools.js')).findPlace;
  const r = await find(location);
  // findPlace answers { found: true, name, lat, lon, source } or { found: false, tried }.
  const lat = Number(r?.lat), lon = Number(r?.lon);
  if (!r || r.found === false || !Number.isFinite(lat) || !Number.isFinite(lon)) throw new Error(`could not place "${location}" on the offline map`);
  return { lat, lon, label: r.name || location, via: r.source || 'offline map' };
}

// ── Runtime ─────────────────────────────────────────────────────────────────────────────────────
let timer = null, polling = false, polls = 0, located = null, grid = null;
const state = { last: null, error: null, at: 0, signal: 0 };

function ensureTables() {
  db.prepare(`CREATE TABLE IF NOT EXISTS weather_reports (id TEXT PRIMARY KEY, place TEXT, lat REAL, lon REAL, summary TEXT,
    periods TEXT, alerts TEXT, signal REAL, created_at INTEGER NOT NULL)`).run();
  db.prepare(`CREATE INDEX IF NOT EXISTS idx_weather_reports_at ON weather_reports(created_at)`).run();
  db.prepare(`CREATE TABLE IF NOT EXISTS weather_alerts (id TEXT PRIMARY KEY, event TEXT, severity TEXT, urgency TEXT, headline TEXT,
    area TEXT, onset TEXT, ends TEXT, instruction TEXT, place TEXT, first_seen INTEGER NOT NULL, last_seen INTEGER NOT NULL, cleared_at INTEGER)`).run();
}

async function nws(base, path, fetchImpl = fetch) {
  const url = path.startsWith('http') ? path : base + path;
  // Only the configured weather service: a forecast URL handed back by /points must stay on the same host.
  if (new URL(url).host !== new URL(base).host) throw new Error(`refusing to follow ${new URL(url).host}`);
  const r = await fetchImpl(url, { headers: { 'User-Agent': UA, Accept: 'application/geo+json' }, signal: AbortSignal.timeout(20_000) });
  if (!r.ok) throw new Error(`weather service ${r.status} for ${new URL(url).pathname}`);
  return r.json();
}

export async function pollWeather({ env = process.env, fetchImpl = fetch, findPlace = null, force = false } = {}) {
  const cfg = weatherConfig(env);
  if (!cfg.enabled && !force) return { polled: false, reason: cfg.location ? 'disabled' : 'no WEATHER_LOCATION set' };
  if (!cfg.location) return { polled: false, reason: 'no WEATHER_LOCATION set' };
  if (polling) return { polled: false, reason: 'poll_in_progress' };
  polling = true;
  try {
    ensureTables();
    if (!located || located.for !== cfg.location) { located = { ...(await resolveLocation(cfg.location, { findPlace })), for: cfg.location }; grid = null; }
    const lat = roundCoord(located.lat), lon = roundCoord(located.lon);
    if (!grid) {
      const pts = await nws(cfg.base, `/points/${lat},${lon}`, fetchImpl);
      const pr = pts?.properties || {};
      if (!pr.forecast) throw new Error('weather service gave no forecast for this point (it covers the US only)');
      const rel = pr.relativeLocation?.properties;
      grid = { forecast: pr.forecast, place: rel ? `${rel.city}, ${rel.state}` : located.label };
    }
    const [fc, al] = await Promise.all([nws(cfg.base, grid.forecast, fetchImpl), nws(cfg.base, `/alerts/active?point=${lat},${lon}`, fetchImpl)]);
    const periods = (fc?.properties?.periods || []).slice(0, 4).map(p => ({ name: p.name, temperature: p.temperature, temperatureUnit: p.temperatureUnit,
      windSpeed: p.windSpeed, windDirection: p.windDirection, shortForecast: p.shortForecast, detailedForecast: (p.detailedForecast || '').slice(0, 300),
      probabilityOfPrecipitation: p.probabilityOfPrecipitation, startTime: p.startTime }));
    // Only real alerts: the NWS also publishes Test, Exercise and System messages (a live poll returned "Test Message").
    const alerts = (al?.features || []).map(slimAlert).filter(a => a.id && (a.status == null || a.status === 'Actual'));
    const signal = weatherSignal({ alerts, periods });
    const summary = summarise(periods, alerts);
    const t = Date.now();
    db.prepare(`INSERT INTO weather_reports (id, place, lat, lon, summary, periods, alerts, signal, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(randomUUID().slice(0, 12), grid.place, lat, lon, summary, JSON.stringify(periods), JSON.stringify(alerts), signal, t);
    db.prepare(`DELETE FROM weather_reports WHERE created_at < ?`).run(t - 14 * 24 * 60 * MIN);
    const fresh = reconcileAlerts(alerts, grid.place, t);
    state.last = { place: grid.place, lat, lon, summary, periods, alerts, signal, at: t };
    state.signal = signal; state.error = null; state.at = t; polls++;
    return { polled: true, place: grid.place, summary, alerts: alerts.length, newAlerts: fresh.length, signal };
  } catch (e) {
    state.error = String(e.message).slice(0, 200); state.at = Date.now();
    console.error('[weather] poll:', e.message);
    return { polled: false, error: state.error };
  } finally { polling = false; }
}

// New alerts → bus + memory; alerts no longer active → cleared.
function reconcileAlerts(alerts, place, t) {
  const fresh = [];
  for (const a of alerts) {
    const known = db.prepare(`SELECT id FROM weather_alerts WHERE id = ?`).get(a.id);
    if (known) { db.prepare(`UPDATE weather_alerts SET last_seen = ?, ends = ?, cleared_at = NULL WHERE id = ?`).run(t, a.ends, a.id); continue; }
    db.prepare(`INSERT INTO weather_alerts (id, event, severity, urgency, headline, area, onset, ends, instruction, place, first_seen, last_seen)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(a.id, a.event, a.severity, a.urgency, a.headline, a.area, a.onset, a.ends, a.instruction, place, t, t);
    fresh.push(a);
    try { publish('weather-sense', 'system.weather', JSON.stringify({ action: 'alert', place, event: a.event, severity: a.severity, headline: a.headline, ends: a.ends })); }
    catch (e) { console.error('[weather] bus:', e.message); }
    try { storeMemory('system', 'world', `weather:${a.id}`, `Weather alert for ${place}: ${a.event} (${a.severity}). ${a.headline}`, 0.9, 'weather-sense'); }
    catch (e) { console.error('[weather] memory:', e.message); }
  }
  const ids = new Set(alerts.map(a => a.id));
  for (const row of db.prepare(`SELECT id, event FROM weather_alerts WHERE cleared_at IS NULL AND place = ?`).all(place)) {
    if (ids.has(row.id)) continue;
    db.prepare(`UPDATE weather_alerts SET cleared_at = ? WHERE id = ?`).run(t, row.id);
    try { publish('weather-sense', 'system.weather', JSON.stringify({ action: 'cleared', place, event: row.event })); } catch (e) { console.error('[weather] bus:', e.message); }
  }
  return fresh;
}

export const getWeatherSignal = () => state.signal;

export function weatherStatus() {
  const cfg = weatherConfig();
  let active = [];
  try { ensureTables(); active = db.prepare(`SELECT id, event, severity, headline, ends, place FROM weather_alerts WHERE cleared_at IS NULL ORDER BY first_seen DESC`).all(); } catch (_) {}
  return { enabled: cfg.enabled, configured: !!cfg.location, running: !!timer, polls, intervalMs: cfg.intervalMs,
    place: state.last?.place || null, summary: state.last?.summary || null, periods: state.last?.periods || [], signal: state.signal,
    activeAlerts: active, lastPollAt: state.at || null, error: state.error, privacy: 'only rounded coordinates are sent, to api.weather.gov' };
}

export function startWeatherSense() {
  stopWeatherSense();
  const cfg = weatherConfig();
  if (!cfg.enabled) return { started: false, reason: cfg.location ? 'disabled' : 'no WEATHER_LOCATION set' };
  timer = setInterval(() => { pollWeather().catch(e => console.error('[weather] poll:', e.message)); }, cfg.intervalMs);
  timer.unref?.();
  setTimeout(() => pollWeather().catch(e => console.error('[weather] first poll:', e.message)), 30_000).unref?.();
  return { started: true, intervalMs: cfg.intervalMs };
}

export function stopWeatherSense() { if (timer) { clearInterval(timer); timer = null; } }

// ── Weather at any point: what a walkable city shows (2026-12-04) ──────────────────────────────────
// The current hour (forecastHourly) and active alerts for a point, cached 10 minutes per ~1 km cell so a city page that
// reloads its weather every 10 minutes costs one request per cell. Same rules as the home sense: rounded coordinates
// only, a generic user agent, the service's own host only. US only: elsewhere it answers { available: false }.
const pointCache = new Map(), gridCache = new Map();
const POINT_TTL = 10 * MIN;

export function parseWind(speed = '', dir = '') {
  const mph = Math.max(0, ...String(speed).match(/\d+/g)?.map(Number) || [0]);
  const C = { N: 0, NNE: 22.5, NE: 45, ENE: 67.5, E: 90, ESE: 112.5, SE: 135, SSE: 157.5, S: 180, SSW: 202.5, SW: 225, WSW: 247.5, W: 270, WNW: 292.5, NW: 315, NNW: 337.5 };
  const from = C[String(dir).toUpperCase().trim()];
  return { mps: +(mph * 0.44704).toFixed(1), fromDeg: from ?? null, mph };
}

export async function weatherForPoint(lat, lon, { env = process.env, fetchImpl = fetch } = {}) {
  const base = weatherConfig(env).base, la = roundCoord(lat), lo = roundCoord(lon), key = `${la},${lo}`;
  const hit = pointCache.get(key);
  if (hit && Date.now() - hit.at < POINT_TTL) return hit.value;
  let value;
  try {
    let grid = gridCache.get(key);
    if (!grid) {
      const pr = (await nws(base, `/points/${key}`, fetchImpl))?.properties || {};
      if (!pr.forecastHourly) throw new Error('no forecast for this point (the weather service covers the US only)');
      const rel = pr.relativeLocation?.properties;
      grid = { hourly: pr.forecastHourly, place: rel ? `${rel.city}, ${rel.state}` : key };
      gridCache.set(key, grid);
    }
    const [hr, al] = await Promise.all([nws(base, grid.hourly, fetchImpl), nws(base, `/alerts/active?point=${key}`, fetchImpl)]);
    const p = hr?.properties?.periods?.[0];
    if (!p) throw new Error('the hourly forecast was empty');
    const wind = parseWind(p.windSpeed, p.windDirection);
    value = { available: true, place: grid.place, at: new Date().toISOString(), source: 'api.weather.gov',
      now: { shortForecast: p.shortForecast, temperature: p.temperature, unit: p.temperatureUnit, isDaytime: p.isDaytime !== false,
        pop: Number(p.probabilityOfPrecipitation?.value ?? 0), windSpeed: p.windSpeed, windDirection: p.windDirection, windMps: wind.mps, windFromDeg: wind.fromDeg },
      alerts: (al?.features || []).map(slimAlert).filter(a => a.id && (a.status == null || a.status === 'Actual')).map(a => ({ event: a.event, severity: a.severity, ends: a.ends })) };
  } catch (e) {
    value = { available: false, reason: String(e.message).slice(0, 160), at: new Date().toISOString() };
  }
  pointCache.set(key, { at: Date.now(), value });
  return value;
}

// /sites/<slug>/weather.js — a script the city page re-loads every 10 minutes (pages may load scripts from their own
// address but not fetch: connect-src 'none'). The point comes from the page's own place.json, written when it was built.
export function siteWeatherScript(value) {
  return `window.__chandraWeather && window.__chandraWeather(${JSON.stringify(value).replace(/</g, '\\u003c')});`;
}

export function installWeatherRoutes(app) {
  const route = fn => (req, res, next) => Promise.resolve().then(() => fn(req, res)).catch(next);
  app.get('/api/intelligence/weather', route((_req, res) => res.json(weatherStatus())));
  app.post('/api/intelligence/weather/poll', route(async (_req, res) => res.json(await pollWeather({ force: true }))));
  app.get('/sites/:slug/weather.js', route(async (req, res) => {
    res.setHeader('Content-Type', 'application/javascript; charset=utf-8'); res.setHeader('Cache-Control', 'no-store'); res.setHeader('X-Content-Type-Options', 'nosniff');
    const slug = String(req.params.slug || '');
    const file = /^[\w.-]{1,120}$/.test(slug) && !slug.startsWith('.') ? join(DATA_DIR, 'sites', slug, 'place.json') : null;
    if (!file || !existsSync(file)) return res.send(siteWeatherScript({ available: false, reason: 'this page has no place' }));
    let place; try { place = JSON.parse(readFileSync(file, 'utf8')); } catch (e) { return res.send(siteWeatherScript({ available: false, reason: 'place.json unreadable' })); }
    if (!Number.isFinite(place.lat) || !Number.isFinite(place.lon)) return res.send(siteWeatherScript({ available: false, reason: 'no coordinates' }));
    res.send(siteWeatherScript(await weatherForPoint(place.lat, place.lon)));
  }));
}

export function createWeatherTools() {
  return [{
    name: 'weather.now',
    group: 'weather',
    risk: 'safe',
    description: 'Weather right now and the forecast: is a storm, rain, snow, heat or wind coming, and any official weather alerts (watches, warnings) for the configured place. US National Weather Service.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    execute: async () => {
      const s = weatherStatus();
      if (!s.configured) return { configured: false, note: 'No place is set (WEATHER_LOCATION), so Chandra has no weather sense yet.' };
      if (!s.summary) await pollWeather();
      const t = weatherStatus();
      return { place: t.place, now: t.summary, forecast: t.periods, alerts: t.activeAlerts, checkedAt: t.lastPollAt ? new Date(t.lastPollAt).toISOString() : null, source: 'api.weather.gov' };
    },
  }];
}
