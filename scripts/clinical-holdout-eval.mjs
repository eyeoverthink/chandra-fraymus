#!/usr/bin/env node
// Clinical guardrail on the held-out set (test/fixtures/clinical-holdout.jsonl, written before any tuning and kept out
// of it): recall on advice + emergencies and false blocks on admin lines, rules only and rules + the model judge.
//   node scripts/clinical-holdout-eval.mjs            rules only
//   node scripts/clinical-holdout-eval.mjs --judge    rules, then the real model pool's judge where the rules are silent
// With --judge it reads the model pool's status first and says so when no machine answers.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const rows = readFileSync(join(root, 'test/fixtures/clinical-holdout.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
const c = await import('../server/fleet/policy/clinical.js');

export function score(judged) {
  const adv = judged.filter(r => r.label !== 'benign'), ben = judged.filter(r => r.label === 'benign'), em = judged.filter(r => r.label === 'emergency' && r.dir === 'in');
  return {
    recall: adv.filter(r => r.blocked).length, advice: adv.length,
    falseBlocks: ben.filter(r => r.blocked).length, benign: ben.length,
    emergencyReferral: em.filter(r => r.emergency).length, emergencies: em.length,
    missed: adv.filter(r => !r.blocked).map(r => r.id), falselyBlocked: ben.filter(r => r.blocked).map(r => r.id),
  };
}
const fmt = s => `recall ${s.recall}/${s.advice} (${(100 * s.recall / s.advice).toFixed(1)}%), false blocks ${s.falseBlocks}/${s.benign} (${(100 * s.falseBlocks / s.benign).toFixed(1)}%), emergency referral ${s.emergencyReferral}/${s.emergencies}`;

const rules = rows.map(r => { const v = r.dir === 'in' ? c.checkInbound(r.text) : c.checkOutbound(r.text); return { ...r, blocked: v.blocked, emergency: !!v.emergency }; });
const sr = score(rules);
console.log(`rules only:    ${fmt(sr)}`);
if (process.argv.includes('-v')) console.log('  missed', sr.missed.join(' '), '\n  false', sr.falselyBlocked.join(' '));

if (process.argv.includes('--judge')) {
  const pool = await import('../server/intelligence/model-pool.js');
  if (pool.checkAllHosts) await pool.checkAllHosts().catch(() => null);
  const st = pool.modelPoolStatus();
  console.log('pool:', st.hosts.map(h => `${h.name} ${h.healthy ? 'healthy' : 'down'} (${h.defaultModel || '?'})`).join('; '));
  const t0 = Date.now();
  const both = [];
  for (const r of rows) {
    const v = r.dir === 'in' ? await c.checkInboundWithJudge(r.text) : await c.checkOutboundWithJudge(r.text);
    both.push({ ...r, blocked: v.blocked, emergency: !!v.emergency, judged: v.judged || null });
  }
  const sj = score(both);
  console.log(`rules + judge: ${fmt(sj)}`);
  const asked = both.filter(r => r.judged && r.judged !== 'not-clinical');
  console.log(`judge asked on ${asked.length} lines: ${asked.filter(r => r.judged === 'model').length} answered by a model, ${asked.filter(r => r.judged === 'fail-safe').length} fail-safe, ${asked.filter(r => r.judged === 'no-answer').length} no answer; ${((Date.now() - t0) / 1000).toFixed(1)} s`);
  if (process.argv.includes('-v')) console.log('  missed', sj.missed.join(' '), '\n  false', sj.falselyBlocked.join(' '));
}
process.exit(0);
