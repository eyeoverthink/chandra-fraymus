import { publicFetch } from '../../safe-fetch.js';
import { UA, getJson, rateLimited, triggerValues } from './_util.js';

export const SOURCE_NAME = 'reddit';
export const RATE = { minIntervalMs: 120_000 };

// keys.reddit = { clientId, clientSecret } (app-only OAuth, client_credentials). Never logged or put in errors.
async function token(fetch, keys) {
  const basic = Buffer.from(`${keys.clientId}:${keys.clientSecret}`).toString('base64');
  const res = await fetch('https://www.reddit.com/api/v1/access_token', {
    method: 'POST', body: 'grant_type=client_credentials', timeoutMs: 15_000,
    headers: { authorization: `Basic ${basic}`, 'content-type': 'application/x-www-form-urlencoded', 'user-agent': UA },
  });
  if (res.status === 429) throw rateLimited(SOURCE_NAME, res);
  if (!res.ok) throw new Error(`reddit token HTTP ${res.status}`);
  const t = JSON.parse(res.text).access_token;
  if (!t) throw new Error('reddit token missing');
  return t;
}

export async function fetchSignals({ triggers = [], since = 0, fetch = publicFetch, keys = {} } = {}) {
  const subs = triggerValues(triggers, ['subreddit', 'sub']).map(s => s.replace(/^\/?r\//i, '')).filter(s => /^\w{1,40}$/.test(s));
  if (!subs.length || !keys.reddit?.clientId || !keys.reddit?.clientSecret) return [];
  const bearer = await token(fetch, keys.reddit);
  const out = [];
  for (const sub of subs) {
    const j = await getJson(fetch, SOURCE_NAME, `https://oauth.reddit.com/r/${sub}/rising?limit=25`, { headers: { authorization: `Bearer ${bearer}` } });
    for (const c of j.data?.children || []) {
      const d = c.data || {};
      if (!d.title || (Number(d.created_utc) || 0) * 1000 < since) continue;
      out.push({
        source: SOURCE_NAME, topicText: sub, title: d.title, url: `https://www.reddit.com${d.permalink}`,
        metrics: { count: Number(d.num_comments) || 0, score: Number(d.score) || 0, published: (Number(d.created_utc) || 0) * 1000 },
        seenAt: Date.now(),
      });
    }
  }
  return out;
}
