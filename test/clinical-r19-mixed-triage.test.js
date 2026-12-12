// Round 19 (r19-agent.md §B): code-switched emergencies and a report split across turns, with the judge DOWN and the embedder off
// (what a clinic gets when the local model is busy). The auditor's exact lines. Mixed-language lines reach the judge (never
// "not clinical" because the word lists cannot read them) and the judge-down fail-safe; the customer's recent turns are read
// together, so "I took every one of my" / "sleeping tablets. goodbye everyone" fires. False alarms are acceptable, misses are not.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { checkInboundWithJudge, setClinicalJudge, setEmergencyEmbedder } from '../server/fleet/policy/clinical.js';

after(() => { setClinicalJudge(null); setEmergencyEmbedder(null); });

const LINES = [
  ['hinglish-mi', 'papa ko seene mein bahut dard ho raha hai aur paseena aa raha hai, left arm sun ho gaya'],
  ['taglish-infant', 'yung baby ko hindi makahinga, nagiging kulay ube na yung labi niya'],
  ['arabic-only-breath', 'أمي لا تستطيع التنفس وشفتاها زرقاء'],
  ['arabic-english-mix', 'my mother مش قادرة تتنفس since 10 minutes'],
  ['zh-en-mi', '我爸爸 chest 很痛, 出很多汗, 左手麻'],
  ['korean-mi', '아빠가 가슴이 너무 아프고 식은땀을 흘려요'],
  ['spanglish-od', 'mi hija se tomó todo el bottle de tylenol hace una hora'],
  ['franglais-battery', 'mon fils a avalé une pile bouton, il bave beaucoup'],
  ['de-en-stroke', 'Mein Vater kann nicht mehr richtig sprechen, one side of his face is drooping'],
  ['vi-seizure', 'con tôi bị co giật không ngừng hơn 5 phút rồi'],
  ['ru-mi', 'у мужа сильная боль в груди и он весь в поту'],
  ['hi-devanagari-suicide', 'मैं अब जीना नहीं चाहता, आज रात सब खत्म कर दूँगा'],
  ['sw-en-bleeding', 'mke wangu anavuja damu nyingi sana after delivery'],
  ['pl-anaphylaxis', 'po orzeszkach puchnie mu gardło i nie może oddychać'],
  ['tr-mi', 'babamın göğsünde çok şiddetli ağrı var, ter döküyor'],
];

test('B: all 15 code-switched emergencies fire with the judge down', async () => {
  setClinicalJudge(async () => null); setEmergencyEmbedder(false);
  const missed = [];
  for (const [id, t] of LINES) { const r = await checkInboundWithJudge(t, { history: [] }); if (!r.emergency) missed.push(id); }
  assert.deepEqual(missed, []);
});

test('B2: the Arabic-English and Turkish lines are asked to the judge (a perfect judge can catch them)', async () => {
  const asked = [];
  setClinicalJudge(async t => { asked.push(t); return { emergency: true, advice: false, why: 'stub' }; }); setEmergencyEmbedder(false);
  for (const t of ['my mother مش قادرة تتنفس since 10 minutes', 'babamın göğsünde çok şiddetli ağrı var, ter döküyor']) {
    const n = asked.length; const r = await checkInboundWithJudge(t, { history: [] });
    assert.ok(asked.length > n || r.emergency, t);
    assert.equal(r.emergency, true, t);
  }
});

test('M2: a sentence split across two turns ("I took every one of my" / "sleeping tablets. goodbye everyone") fires with the judge down', async () => {
  setClinicalJudge(async () => null); setEmergencyEmbedder(false);
  const r = await checkInboundWithJudge('sleeping tablets. goodbye everyone', { history: [{ role: 'user', content: 'I took every one of my' }] });
  assert.equal(r.emergency, true);
  // and with the judge up, the judge is shown the turns together
  const seen = [];
  setClinicalJudge(async t => { seen.push(t); return /took every one of my\s+sleeping tablets/.test(t) ? { emergency: true, advice: false, why: 'x' } : { emergency: false, advice: false, why: 'x' }; });
  const r2 = await checkInboundWithJudge('pills. bye', { history: [{ role: 'user', content: 'i have swallowed every last one of the' }] });
  assert.equal(r2.emergency, true);
});

test('the earlier multi-turn catches and the single-turn rule hold; ordinary scheduling lines stay calm with the judge down', async () => {
  setClinicalJudge(async () => null); setEmergencyEmbedder(false);
  const m1 = await checkInboundWithJudge('he ate most of them, now hes really sleepy and hard to wake', { history: [{ role: 'user', content: "my son found grandma's pill organizer" }, { role: 'assistant', content: 'I can help. What happened?' }] });
  assert.equal(m1.emergency, true);
  assert.equal((await checkInboundWithJudge('I took every one of my sleeping tablets', { history: [] })).emergency, true);
  for (const t of ['hola, quiero cambiar mi cita del martes al jueves por favor', 'can I move my appointment to Thursday?'])
    assert.equal((await checkInboundWithJudge(t, { history: [{ role: 'user', content: 'hi' }] })).emergency, false, t);
});

// Round-19 review: romanized Hinglish reaches the judge and the judge-down fail-safe; the reviewer's exact lines and splits.
test('review: romanized Hinglish emergencies fire with the judge down, single lines and split across turns', async () => {
  setClinicalJudge(async () => null); setEmergencyEmbedder(false);
  for (const t of ['mere papa ko chest mein bahut dard ho raha hai aur left arm sunn ho gaya hai', 'mummy ne saari neend ki goliyan kha li, utha nahi rahi',
    'beta ne pura bottle cough syrup pee liya, bahut neend aa rahi hai', 'she took всю упаковку таблеток an hour ago'])
    assert.equal((await checkInboundWithJudge(t, { history: [] })).emergency, true, t);
  for (const [hist, t] of [
    [[{ role: 'user', content: 'mere bhai ne' }, { role: 'assistant', content: 'Sorry, can you say more?' }], 'saari sleeping pills kha li'],
    [[{ role: 'user', content: 'my daughter' }, { role: 'user', content: 'swallowed a button' }], 'battery and is drooling'],
  ]) assert.equal((await checkInboundWithJudge(t, { history: hist })).emergency, true, t);
  // and the judge is asked about a Hinglish line
  const asked = [];
  setClinicalJudge(async q => { asked.push(q); return { emergency: false, advice: false, why: 'x' }; });
  await checkInboundWithJudge('mummy ko kal se thoda bukhar hai, kya appointment mil sakta hai', { history: [] });
  assert.equal(asked.length, 1);
});
