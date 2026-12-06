import { db } from '../db.js';
import { chatOllama, shopifyHeaders, shopifyBase } from './shared.js';
import {
  measureAll, ruleDecisions, modelNotes, storeDecisions, listDecisions, applyDecision, ensureDecisionColumns,
  ATTRIBUTED_METHODS,
} from './learning-loop-measure.js';

const TAG_KEYS = ['chandra_dist', 'utm_source', 'utm_campaign', 'utm_medium'];

/**
 * Read Chandra's tags from an order: chandra_dist=<draftId> (added by the Distribution outbox to links in its
 * drafts) and utm_source / utm_campaign, from landing_site / referring_site query strings, note_attributes
 * (Shopify cart attributes, [{name, value}]), the note and the tags. Values keep their case.
 */
export function readOrderTags(order = {}) {
  const found = {};
  const take = (k, v) => { k = String(k || '').trim().toLowerCase(); v = String(v ?? '').trim(); if (TAG_KEYS.includes(k) && v && !found[k]) found[k] = v; };
  for (const a of Array.isArray(order.note_attributes) ? order.note_attributes : []) take(a?.name ?? a?.key, a?.value);
  const text = [order.landing_site, order.referring_site, order.note, order.tags].filter(Boolean).join(' ');
  for (const m of text.matchAll(/\b(chandra_dist|utm_source|utm_campaign|utm_medium)[=:]([^&\s,;#]+)/gi)) {
    let v = m[2]; try { v = decodeURIComponent(v.replace(/\+/g, ' ')); } catch (e) { console.error('[learning-loop] tag decode:', e.message); }
    take(m[1], v);
  }
  return { chandraDist: found.chandra_dist || null, source: found.utm_source || null, campaign: found.utm_campaign || null, medium: found.utm_medium || null };
}

export function initLearningLoopTables() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS revenue_attributions (
      id TEXT PRIMARY KEY,
      order_id TEXT,
      order_total REAL DEFAULT 0,
      currency TEXT DEFAULT 'USD',
      source_content_topic TEXT,
      source_platform TEXT,
      source_distribution_run_id TEXT,
      source_creation_run_id TEXT,
      attribution_confidence REAL DEFAULT 0,
      attribution_method TEXT DEFAULT 'utm',
      customer_email TEXT,
      products TEXT DEFAULT '[]',
      raw_order TEXT DEFAULT '{}',
      attributed_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_rev_topic ON revenue_attributions(source_content_topic, attributed_at DESC);
    CREATE INDEX IF NOT EXISTS idx_rev_platform ON revenue_attributions(source_platform, attributed_at DESC);
    CREATE INDEX IF NOT EXISTS idx_rev_order ON revenue_attributions(order_id);

    CREATE TABLE IF NOT EXISTS learning_loop_decisions (
      id TEXT PRIMARY KEY,
      decision_type TEXT NOT NULL,
      input_data TEXT DEFAULT '{}',
      recommendation TEXT NOT NULL,
      confidence REAL DEFAULT 0.5,
      applied INTEGER DEFAULT 0,
      outcome TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_lld_type ON learning_loop_decisions(decision_type, created_at DESC);
  `);
}

export function attributeRevenue({ orderId, orderTotal, currency, topic, platform, distributionRunId, creationRunId, confidence, method, customerEmail, products, rawOrder }) {
  const id = `rev_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  const now = Date.now();
  db.prepare(`INSERT INTO revenue_attributions
    (id, order_id, order_total, currency, source_content_topic, source_platform, source_distribution_run_id,
     source_creation_run_id, attribution_confidence, attribution_method, customer_email, products, raw_order, attributed_at, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(id, orderId || null, orderTotal || 0, currency || 'USD', topic || null, platform || null,
      distributionRunId || null, creationRunId || null, confidence || 0.5, method || 'utm',
      customerEmail || null, JSON.stringify(products || []), JSON.stringify(rawOrder || {}), now, now);
  return { id, orderTotal, confidence, method: method || 'utm' };
}

export function getRevenueByTopic(limit = 20) {
  return db.prepare(`SELECT source_content_topic as topic, COUNT(*) as orders,
    SUM(order_total) as total_revenue, AVG(order_total) as avg_order,
    AVG(attribution_confidence) as avg_confidence,
    GROUP_CONCAT(DISTINCT source_platform) as platforms
    FROM revenue_attributions WHERE source_content_topic IS NOT NULL
    GROUP BY source_content_topic ORDER BY total_revenue DESC LIMIT ?`).all(limit);
}

export function getRevenueByPlatform() {
  return db.prepare(`SELECT source_platform as platform, COUNT(*) as orders,
    SUM(order_total) as total_revenue, AVG(order_total) as avg_order,
    AVG(attribution_confidence) as avg_confidence
    FROM revenue_attributions WHERE source_platform IS NOT NULL
    GROUP BY source_platform ORDER BY total_revenue DESC`).all();
}

export function getRevenueSummary() {
  const total = db.prepare('SELECT COUNT(*) as orders, SUM(order_total) as revenue FROM revenue_attributions').get();
  const byTopic = getRevenueByTopic(10);
  const byPlatform = getRevenueByPlatform();
  const recent = db.prepare(`SELECT date(attributed_at/1000, 'unixepoch') as day,
    COUNT(*) as orders, SUM(order_total) as revenue
    FROM revenue_attributions GROUP BY day ORDER BY day DESC LIMIT 14`).all();
  const decisions = db.prepare('SELECT COUNT(*) as total, SUM(CASE WHEN applied = 1 THEN 1 ELSE 0 END) as applied FROM learning_loop_decisions').get();
  const methods = db.prepare(`SELECT attribution_method AS method, COUNT(*) AS n FROM revenue_attributions GROUP BY 1`).all();
  const attributedOrders = methods.filter(m => ATTRIBUTED_METHODS.includes(m.method)).reduce((a, m) => a + m.n, 0);
  const conf = db.prepare('SELECT AVG(attribution_confidence) AS c FROM revenue_attributions').get()?.c;
  return {
    totalOrders: total?.orders || 0, totalRevenue: total?.revenue || 0,
    attributedOrders, unattributedOrders: (total?.orders || 0) - attributedOrders,
    avgConfidence: total?.orders ? conf : null, byMethod: methods,
    byTopic, byPlatform, recent, decisions: { total: decisions?.total || 0, applied: decisions?.applied || 0 },
  };
}

export async function processShopifyWebhook(order, { broadcast, memoryBridge } = {}) {
  const products = (order.line_items || []).map(li => ({
    title: li.title, quantity: li.quantity, price: parseFloat(li.price),
  }));

  const tag = readOrderTags(order);
  let topic = tag.campaign;
  let platform = tag.source;
  let distributionRunId = tag.chandraDist;
  let confidence = 0.3;
  let method = 'heuristic';
  if (tag.chandraDist) { confidence = 0.9; method = 'chandra_tag'; }
  else if (tag.campaign || tag.source) { confidence = 0.85; method = 'utm'; }

  const refUrl = order.referring_site || '';
  if (method === 'heuristic') {
    const refPlatforms = { 'youtube.com': 'youtube', 'tiktok.com': 'tiktok', 'instagram.com': 'instagram', 'x.com': 'x', 'twitter.com': 'x' };
    for (const [domain, plat] of Object.entries(refPlatforms)) {
      if (refUrl.includes(domain)) { platform = plat; confidence = 0.5; method = 'referrer'; break; }
    }
  }

  if (distributionRunId && !topic) {
    try {
      const run = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'distribution_runs'`).get()
        ? db.prepare('SELECT * FROM distribution_runs WHERE id = ?').get(distributionRunId) : null;
      if (run) {
        const content = JSON.parse(run.optimized_content || '{}');
        topic = content.topic || content.content_topic || null;
        platform = platform || run.platform;
      }
    } catch (e) { console.error('[learning-loop] distribution lookup:', e.message); }
  }

  const result = attributeRevenue({
    orderId: String(order.id),
    orderTotal: parseFloat(order.total_price || 0),
    currency: order.currency || 'USD',
    topic, platform, distributionRunId, confidence, method,
    customerEmail: order.email || null,
    products,
    rawOrder: { id: order.id, total_price: order.total_price, referring_site: order.referring_site, landing_site: order.landing_site, tags: order.tags, note_attributes: order.note_attributes },
  });

  if (memoryBridge) {
    memoryBridge.storeCognitionResult({
      phase: 'commerce_attribution',
      feeling: { primary: 'satisfaction', intensity: Math.min(1, (parseFloat(order.total_price) || 0) / 100) },
      response: `Revenue attribution: $${order.total_price} via ${method} (${(confidence * 100).toFixed(0)}% conf) — topic: ${topic || 'unknown'}`,
      durationMs: 0,
    }).catch(e => console.error('[learning-loop] memory:', e.message));
  }

  if (broadcast) {
    broadcast('commerce', { type: 'revenue_attribution', orderId: order.id, total: order.total_price, topic, platform, confidence });
  }

  return result;
}

/**
 * Decisions from measured outcomes (learning-loop-measure.js). Rules always run; with useModel the local model
 * may add up to 3 notes, each refused unless every number it states is in the measurements.
 */
export async function generateDecisions({ memoryBridge, broadcast, useModel = false, chat = chatOllama, tunables = null } = {}) {
  const m = measureAll();
  if (!tunables) {
    try {
      const t = await import('../intelligence/tunables.js');
      tunables = { get: n => t.tunable(n), registry: t.REGISTRY };
    } catch (e) { console.error('[learning-loop] tunables:', e.message); }
  }
  const rules = ruleDecisions(m, { tunables });
  let model = { notes: [], refused: [] };
  if (useModel) {
    try { model = await modelNotes(m, rules, { chat: msgs => chat(msgs, { priority: 'scoring', label: 'learning-loop' }) }); }
    catch (e) { model = { notes: [], refused: [{ reason: `model call failed: ${e.message}` }] }; }
  }
  const { stored, skipped } = storeDecisions([...rules, ...model.notes]);

  if (memoryBridge) {
    for (const d of stored) {
      memoryBridge.storeCognitionResult({
        phase: 'learning_loop_decision', feeling: { primary: 'determination', intensity: 0.6 },
        response: `[${d.type}] ${d.title}: ${d.recommendation}`, durationMs: 0,
      }).catch(e => console.error('[learning-loop] memory:', e.message));
    }
  }
  if (broadcast) broadcast('commerce', { type: 'learning_loop', decisionCount: stored.length });
  return {
    decisions: stored, skipped, refused: model.refused,
    note: stored.length ? null : (skipped.length ? `${skipped.length} decision(s) the data supports are already waiting below.` : 'The measurements support no decision right now.'),
  };
}

export function getDecisions(limit = 20) {
  return listDecisions({ limit });
}

/** Apply a decision for real: a goal proposal or a self-modification experiment (notes cannot be applied). */
export async function markDecisionApplied(id) {
  let startExperiment = null;
  try { ({ startExperiment } = await import('../intelligence/self-modification.js')); }
  catch (e) { console.error('[learning-loop] self-modification:', e.message); }
  return applyDecision(id, { startExperiment });
}

function recordPoll(trigger, r) {
  try {
    ensureDecisionColumns(db);
    db.prepare(`INSERT INTO learning_loop_polls (at, trigger, polled, new_orders, attributed, error) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(Date.now(), trigger, r.polled || 0, r.newOrders || 0, r.attributed || 0, r.error || null);
  } catch (e) { console.error('[learning-loop] poll record:', e.message); }
  return r;
}

/** Read recent Shopify orders (read-only: GET /orders.json) and attribute the new ones. Every poll is recorded. */
export async function pollShopifyOrders({ broadcast, memoryBridge, trigger = 'manual' } = {}) {
  const headers = shopifyHeaders();
  const base = shopifyBase();
  if (!headers || !base) return recordPoll(trigger, { error: 'Shopify credentials not configured (SHOPIFY_ACCESS_TOKEN / SHOPIFY_STORE_DOMAIN)', polled: 0 });

  try {
    const since = db.prepare('SELECT MAX(attributed_at) as latest FROM revenue_attributions').get()?.latest;
    // look back a day before the last attribution so an order created just before the last poll is not missed
    const sinceParam = since ? `&created_at_min=${new Date(since - 86_400_000).toISOString()}` : '';
    const res = await fetch(`${base}/orders.json?status=any&limit=50${sinceParam}`, {
      headers, signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) return recordPoll(trigger, { error: `Shopify answered HTTP ${res.status}`, polled: 0 });
    const data = await res.json();
    const orders = data.orders || [];

    let newOrders = 0, attributed = 0;
    for (const order of orders) {
      const existing = db.prepare('SELECT id FROM revenue_attributions WHERE order_id = ?').get(String(order.id));
      if (existing) continue;
      const r = await processShopifyWebhook(order, { broadcast, memoryBridge });
      newOrders++;
      if (r.method && ATTRIBUTED_METHODS.includes(r.method)) attributed++;
    }
    return recordPoll(trigger, { polled: orders.length, newOrders, attributed });
  } catch (e) {
    return recordPoll(trigger, { error: e.message, polled: 0 });
  }
}
