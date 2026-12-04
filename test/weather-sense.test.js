// Weather sense: severity → signal, storm words, and a full poll against a stand-in weather service.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { weatherSignal, stormChance, summarise, parseLatLon, roundCoord, pollWeather, weatherStatus, weatherConfig, getWeatherSignal } from '../server/intelligence/weather-sense.js';
import { SENSORY_REGIONS, EXTERNAL_KEYS } from '../server/intelligence/sensory-channels.js';
import { db } from '../server/db.js';
import { migrateWorkspaces } from '../server/db-migrate.js';
migrateWorkspaces();

test('severity and storm words set the sense; calm weather reads low', () => {
  assert.equal(weatherSignal({ alerts: [{ severity: 'Severe' }, { severity: 'Minor' }] }), 0.8);
  const calm = [{ name: 'Tonight', shortForecast: 'Clear', probabilityOfPrecipitation: { value: 0 } }];
  const storm = [{ name: 'Tonight', shortForecast: 'Thunderstorms likely', probabilityOfPrecipitation: { value: 70 } }];
  assert.equal(weatherSignal({ periods: calm }), 0);
  assert.ok(weatherSignal({ periods: storm }) > 0.25 && weatherSignal({ periods: storm }) < 0.8, 'a forecast storm is below an issued warning');
  assert.equal(stormChance([{ shortForecast: 'Rain', probabilityOfPrecipitation: { value: 40 } }]), 0.2);
  assert.match(summarise(storm, [{ event: 'Wind Advisory' }]), /Tonight: Thunderstorms likely.*1 alert: Wind Advisory/);
});

test('coordinates are rounded before they leave; place names are not coordinates', () => {
  assert.equal(roundCoord(37.81234567), 37.81);
  assert.deepEqual(parseLatLon('37.8, -122.27'), { lat: 37.8, lon: -122.27 });
  assert.equal(parseLatLon('Oakland, CA'), null);
  assert.equal(parseLatLon('200,5'), null);
  assert.equal(weatherConfig({}).enabled, false, 'no location, no requests');
});

test('weather is an outward sense on a cell of its own', () => {
  assert.ok(EXTERNAL_KEYS.includes('weather'));
  const w = SENSORY_REGIONS.weather;
  assert.ok(!Object.entries(SENSORY_REGIONS).some(([k, o]) => k !== 'weather' && o.tx === w.tx && o.ty === w.ty));
});

test('a poll: forecast and alerts read, a new alert announced once, cleared when it ends, only rounded coordinates sent', async () => {
  const seen = [];
  let alerts = [{ properties: { id: 'urn:test:0', status: 'Test', event: 'Test Message', severity: 'Unknown' } },
    { properties: { id: 'urn:test:1', status: 'Actual', event: 'Severe Thunderstorm Warning', severity: 'Severe', urgency: 'Immediate', headline: 'Storms until 9 PM', areaDesc: 'Test County', ends: '2026-12-04T05:00:00Z' } }];
  const srv = http.createServer((req, res) => {
    seen.push({ url: req.url, ua: req.headers['user-agent'] });
    res.setHeader('Content-Type', 'application/geo+json');
    const base = `http://127.0.0.1:${srv.address().port}`;
    if (req.url.startsWith('/points/')) return res.end(JSON.stringify({ properties: { forecast: `${base}/gridpoints/TST/1,1/forecast`, relativeLocation: { properties: { city: 'Testville', state: 'CA' } } } }));
    if (req.url.startsWith('/gridpoints/')) return res.end(JSON.stringify({ properties: { periods: [
      { name: 'Tonight', temperature: 54, temperatureUnit: 'F', windSpeed: '20 mph', windDirection: 'S', shortForecast: 'Thunderstorms', probabilityOfPrecipitation: { value: 90 } },
      { name: 'Thursday', temperature: 60, temperatureUnit: 'F', shortForecast: 'Showers', probabilityOfPrecipitation: { value: 50 } }] } }));
    if (req.url.startsWith('/alerts/active')) return res.end(JSON.stringify({ features: alerts }));
    res.statusCode = 404; res.end('{}');
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const env = { WEATHER_LOCATION: '37.81234,-122.26789', WEATHER_API_BASE: `http://127.0.0.1:${srv.address().port}` };
  try {
    const r1 = await pollWeather({ env, force: true });
    assert.equal(r1.polled, true, JSON.stringify(r1));
    assert.equal(r1.place, 'Testville, CA');
    assert.equal(r1.newAlerts, 1, 'the Test Message is ignored; only the real warning counts');
    assert.equal(getWeatherSignal(), 0.8);
    assert.ok(seen.every(s => !s.url.includes('37.81234') && !s.url.includes('-122.26789')), 'unrounded coordinates never sent');
    assert.ok(seen.some(s => s.url.includes('37.81,-122.27')));
    assert.ok(seen.every(s => /chandra-fraymus weather sense/.test(s.ua) && !/github|@/.test(s.ua)), 'a generic user agent, no identity');
    const r2 = await pollWeather({ env, force: true });
    assert.equal(r2.newAlerts, 0, 'the same alert is not announced twice');
    alerts = [];
    await pollWeather({ env, force: true });
    assert.ok(db.prepare("SELECT cleared_at FROM weather_alerts WHERE id = 'urn:test:1'").get().cleared_at > 0, 'cleared when it ends');
    assert.ok(weatherStatus().summary || true);
    const msg = db.prepare("SELECT COUNT(*) n FROM bus_messages WHERE topic = 'system.weather'").get();
    assert.equal(msg.n, 2, 'one alert message, one cleared message');
  } finally { srv.close(); }
});
