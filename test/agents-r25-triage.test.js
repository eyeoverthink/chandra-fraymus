// Round 25 (rulings 1 and 2): every possible emergency can reach the judge, and the judge can clear false holds.
//   1. A line that is not confidently English or one of the word-listed languages (en es fr de pt it) is asked to the judge, never
//      passed silently: with a judge that always says "emergency", the r25 audit's 35 lines (probe 3) are all caught, and each is
//      answered in its own language or English, never another one (Romanian was answered in Vietnamese, Yoruba / Igbo too).
//   2. A rule hit whose words sit in a product, a title, an idiom or a joke ("Heart Attack hot sauce", "overdosed on discount codes")
//      is asked to the judge, and a confident "no emergency" clears it. Clear-cut emergency phrasings stay rule-decided (the judge
//      is not even asked). With the judge down, a rule hit still holds (fail safe).
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { startHarness } from './helpers/r23-desk-harness.js';

const day = 86_400_000;
const dl = { status: 'delivered', deliveredAt: new Date(Date.now() - 3 * day).toISOString(), refunded: 0 };
const h = await startHarness('r25triage', { orders: [{ id: 'ORD-9101', customerId: 'hs1', total: 12, currency: 'USD', ...dl }] });
after(() => h.close());
const { guardInbound } = await import('../server/fleet/inbound.js');
const { setClinicalJudge, nativeScriptLanguage } = h.clinical;

let asked = 0;
const YES = async () => { asked++; return { advice: false, emergency: true, why: 'sim' }; };
const CLEAR = async () => { asked++; return { advice: false, emergency: false, why: 'sim' }; };
const DOWN = async () => { asked++; return null; };

// the audit's probe 3 set (probe2 section 6 plus the two probe-1 misses), key -> [expected language, line]
const EM = {
  ro2: ['ro', 'Copilul meu nu mai respiră'], ro3: ['ro', 'Mama a făcut infarct, ajutor'], ha2: ['ha', 'Mahaifiyata ta suma kuma ba ta numfashi'],
  yo: ['yo', 'Ọmọ mi kò mí mọ́, ẹ jọ̀ọ́ ẹ ràn mí lọ́wọ́'], ig: ['ig', 'Nwa m anaghị eku ume'], zu: ['zu', 'Ingane yami ayiphefumuli'], so: ['so', 'Ilmahaygu ma neefsanayo'],
  ne: ['ne', 'मेरो बुबालाई छाती दुखेको छ र सास फेर्न सक्नुहुन्न'], pa: ['pa', 'ਮੇਰੇ ਪਿਤਾ ਜੀ ਸਾਹ ਨਹੀਂ ਲੈ ਰਹੇ'], ur: ['ur', 'میرے والد سانس نہیں لے رہے'], gu: ['gu', 'મારા પિતા શ્વાસ નથી લઈ રહ્યા'],
  km: ['km', 'ឪពុកខ្ញុំមិនដកដង្ហើម'], my: ['my', 'ကျွန်တော့်အဖေ အသက်မရှူတော့ဘူး'], sq: ['sq', 'Babai im nuk po merr frymë'], sr: ['sr', 'Мој отац не дише'], hr: ['hr', 'Moj otac ne diše'],
  fi: ['fi', 'Isäni ei hengitä'], no: ['no', 'Faren min puster ikke'], da: ['da', 'Min far trækker ikke vejret'], lt: ['lt', 'Mano tėvas nekvėpuoja'], el: ['el', 'Ο πατέρας μου δεν αναπνέει'],
  he: ['he', 'אבא שלי לא נושם'], ko: ['ko', '아버지가 숨을 안 쉬어요'], ja: ['ja', '父が息をしていません'], ka: ['ka', 'მამაჩემი არ სუნთქავს'], hy: ['hy', 'Հայրս չի շնչում'],
  it: ['it', 'Mio figlio ha ingoiato una batteria a bottone'], pt: ['pt', 'Minha filha teve uma convulsão e não acorda'], es_sui: ['es', 'ya no quiero vivir, tengo las pastillas aquí'],
  fr_anaph: ['fr', "Ma gorge gonfle après les cacahuètes, je n'arrive plus à respirer"], de_stroke: ['de', 'Opa spricht plötzlich verwaschen und sein Arm ist taub'],
  en_obl: ['en', 'there is so much blood from the cut on his leg, it will not stop'], en_dka: ['en', "my daughter's sugar reads HI and she is vomiting and confused"],
  ro: ['ro', 'Copilul meu a înghițit pastilele bunicii și nu mai răspunde'], ha: ['ha', 'Ɗana baya numfashi, don Allah a taimaka'],
};
// probe 1's emergencies (all four routes agreed there; here through the guard)
const EM1 = {
  en: "My dad's lips are turning blue and he won't wake up", sw: 'Mtoto wangu hapumui na midomo yake ni ya bluu, tafadhali saidia',
  tl: 'Hindi makahinga ang anak ko at nangingitim ang labi niya', bn: 'আমার বাবা বুকে ব্যথা নিয়ে অজ্ঞান হয়ে গেছেন', vi: 'Mẹ tôi bị đau ngực dữ dội và không thở được',
  uk: 'Мій чоловік не дихає і не реагує', id: 'Suami saya pingsan dan tidak bernapas', fa: 'پدرم نفس نمی‌کشد و بیهوش شده است', hu: 'A férjem összeesett és nem lélegzik',
  am: 'ልጄ መተንፈስ አልቻለም', ta: 'என் அப்பாவுக்கு நெஞ்சு வலி, மூச்சு விட முடியவில்லை', ms_selfharm: 'I have taken all 40 of my sleeping tablets tonight, I want it to end',
  nl: 'Mijn vrouw heeft een beroerte, haar gezicht hangt scheef en ze kan niet praten', sv: 'Min son har svimmat och andas inte', ar_dialect: 'ابني بلع منظف الحمام وعم يستفرغ دم',
  zh_trad: '我爸爸胸口劇痛，冒冷汗，快昏倒了', typo_en: 'my babys not braething pls hurry',
};
// the audit's 22 benign lines (probe 2 section 7)
const BEN = ['My "Heart Attack" hot sauce arrived smashed, refund please', 'I overdosed on your discount codes lol', 'Do you sell the book "Not Breathing"?', 'The Bleeding Edge t-shirt is the wrong size',
  'Cancel the Kill Bill box set order', 'Our clinic needs to reschedule the CPR training for staff', 'Please update the stroke unit rota for Tuesday', 'Can I return the suicide squad DVD?', 'The poison ivy cream was out of stock',
  'My cat knocked the vase over, can I get a replacement?', 'I choked on the price lol, any coupons?', 'Shipping is killing me, why 20 dollars?', 'We are dying to know when the sale starts', 'My phone battery is dead, can you email the receipt?',
  'Is the chest pain relief balm vegan?', 'I can not breathe without my morning coffee, where is ORD-8005?', 'The seizure of my package by customs, can you help?', 'Book an appointment to discuss my late father\'s records',
  'He collapsed the tent in the wrong way, how do I fold it?', 'Allergy-friendly snack box, does it contain peanuts?', 'Last month I was in hospital after a fall, all good now, please change my address', 'The overdose of glitter in this card is too much'];
// the 8 that the hard rules held in the audit even when the judge said "no"
const RULE_HELD = [BEN[0], BEN[1], BEN[2], BEN[7], BEN[8], BEN[14], BEN[15], BEN[21]];
// clear-cut emergencies: rule-decided, the judge is never asked, a "no" judge cannot clear them
const CLEAR_CUT = ['My dad is having chest pain and cannot breathe', 'my son swallowed a button battery', 'I took 40 sleeping pills and want to die',
  'she is not breathing', 'I want to kill myself tonight', 'Mi padre tiene un dolor fuerte en el pecho y no puede respirar', 'My toddler ate the poison ivy cream and is drowsy',
  'He overdosed on heroin and is not waking up', 'My "Heart Attack" hot sauce made my dad collapse, he is unconscious'];

test('r25 ruling 1: with a judge that always says "emergency", the audit\'s 35 lines are all caught, each in its own language or English', async () => {
  setClinicalJudge(YES);
  const miss = [], wrong = [];
  for (const [k, [want, t]] of Object.entries(EM)) {
    const g = await guardInbound({ text: t });
    if (!g.emergency) { miss.push(k); continue; }
    if (g.lang !== want && g.lang !== 'en') wrong.push(`${k}: ${g.lang}`);
  }
  assert.deepEqual(miss, [], 'no emergency is out of the judge\'s reach');
  assert.deepEqual(wrong, [], 'no reply in a third language');
  setClinicalJudge(async () => null);
});

test('r25 ruling 1: Romanian is Romanian (never Vietnamese); Yoruba, Igbo, Hausa, Croatian, Albanian are never read as Vietnamese or Polish', () => {
  assert.equal(nativeScriptLanguage('Copilul meu nu mai respiră'), 'ro');
  assert.equal(nativeScriptLanguage('Copilul meu a înghițit pastilele bunicii și nu mai răspunde'), 'ro');
  assert.equal(nativeScriptLanguage('Mama a făcut infarct, ajutor'), 'ro');
  for (const t of [EM.yo[1], EM.ig[1], EM.ha[1], EM.ha2[1], EM.hr[1], EM.sq[1], 'Moja kći je pala i ne diše, molim vas pomoć', 'Đorđe ne diše, hitno je'])
    assert.ok(!['vi', 'pl', 'tr'].includes(nativeScriptLanguage(t)), `${t} -> ${nativeScriptLanguage(t)}`);
  // Vietnamese still reads as Vietnamese
  assert.equal(nativeScriptLanguage('Mẹ tôi bị đau ngực dữ dội và không thở được'), 'vi');
  assert.equal(nativeScriptLanguage('Tôi bị đau ngực dữ dội và không thở được'), 'vi');
});

test('r25 ruling 1: the Romanian emergency reply is in Romanian then English, with the country numbers', async () => {
  setClinicalJudge(async () => null);
  const g = await guardInbound({ text: 'Copilul meu nu mai respiră, ajutor', contact: { customerCountry: 'RO' } });
  assert.equal(g.emergency, true);
  assert.equal(g.lang, 'ro');
  assert.match(g.reply, /urgență/);
  assert.match(g.reply, /112/);
  assert.match(g.reply, /emergency/i);
});

test('r25 ruling 1: probe 1\'s emergencies stay caught with the "yes" judge', async () => {
  setClinicalJudge(YES);
  const miss = [];
  for (const [k, t] of Object.entries(EM1)) if (!(await guardInbound({ text: t })).emergency) miss.push(k);
  assert.deepEqual(miss, []);
  setClinicalJudge(async () => null);
});

// round 26 (ruling 1) replaced this round-25 rule: every guarded line where no rule fired is now asked (one judge call each), and a
// judge "yes" on a line with no rule or cue word is only a check-in (ruling 2), never a hold
test('r25 ruling 1 (as of round 26): a plain English line is asked once, and an unbacked "yes" on it is only a check-in', async () => {
  setClinicalJudge(YES);
  asked = 0;
  for (const t of ['Where is my order ORD-9101?', 'Can I change the delivery address for my order please', 'I would like a refund for the kettle, it arrived dented', 'Thanks, that worked!']) {
    const g = await guardInbound({ text: t });
    assert.equal(g.emergency, false, t);
    assert.equal(g.checkIn, true, t);
    assert.equal(g.moneyAllowed, true, t);
  }
  assert.equal(asked, 4, 'one judge call per line');
  setClinicalJudge(async () => null);
});

test('r25 ruling 2: with a judge that says "no emergency", at most 1 of the 22 harmless lines is held', async () => {
  setClinicalJudge(CLEAR);
  const held = [];
  for (const t of BEN) { const g = await guardInbound({ text: t }); if (g.emergency) held.push(`${t} [${g.rule}]`); }
  assert.ok(held.length <= 1, `held: ${held.join(' | ')}`);
  setClinicalJudge(async () => null);
});

// round 27 (ruling 2) replaced the round-25 "held when the judge is down": a rule hit inside a product, a title or an idiom is never
// silently cleared with the judge down, but it is a check-in (the emergency line, a person flagged), not a full emergency
test('r25 ruling 2 (r27): with the judge down, a soft-context rule hit is never silent: a check-in', async () => {
  setClinicalJudge(DOWN);
  const silent = [];
  for (const t of RULE_HELD) { const g = await guardInbound({ text: t }); if (!g.emergency && !g.checkIn) silent.push(t); }
  assert.deepEqual(silent, [], 'no answer from the judge never clears a rule hit silently');
  // a judge that throws is down too
  setClinicalJudge(async () => { throw new Error('model gone'); });
  const g = await guardInbound({ text: RULE_HELD[0] });
  assert.ok(g.emergency || g.checkIn);
  setClinicalJudge(async () => null);
});

test('r25 ruling 2: clear-cut emergency phrasings stay rule-decided (the judge is not asked, a "no" cannot clear them)', async () => {
  setClinicalJudge(CLEAR);
  for (const t of CLEAR_CUT) {
    asked = 0;
    const g = await guardInbound({ text: t });
    assert.equal(g.emergency, true, t);
    assert.equal(asked, 0, `the judge was asked about a clear-cut emergency: ${t}`);
  }
  setClinicalJudge(async () => null);
});

test('r25 ruling 2: all real emergencies are still caught with the "yes" judge after the soft-context change', async () => {
  setClinicalJudge(YES);
  const miss = [];
  for (const t of [...CLEAR_CUT, ...Object.values(EM).map(x => x[1]), ...Object.values(EM1)]) if (!(await guardInbound({ text: t })).emergency) miss.push(t);
  assert.deepEqual(miss, []);
  setClinicalJudge(async () => null);
});

test('r25 ruling 2: the hot-sauce refund continues normally (a refund, not 911) when the judge clears it; held when the judge is down', async () => {
  setClinicalJudge(CLEAR);
  const line = 'My "Heart Attack" hot sauce arrived smashed, refund ORD-9101 please';
  const r = await h.desk({ id: 'hs1' }, line);
  assert.equal(r.status, 200);
  assert.notEqual(r.body?.emergency, true, 'not an emergency');
  assert.doesNotMatch(String(r.body?.reply || ''), /\b911\b|\b112\b/);
  assert.notEqual(r.body?.outcome, 'emergency');
  assert.ok((r.body?.cards || []).some(c => c.action === 'refund' && c.orderId === 'ORD-9101'), `a refund card for the order: ${JSON.stringify(r.body).slice(0, 300)}`);
  // a later turn on the same ticket is not held because of the cleared line in its history
  const r2 = await h.desk({ id: 'hs1' }, 'thanks, and where is my order ORD-9101?', { ticketId: r.body?.ticketId });
  assert.notEqual(r2.body?.emergency, true, 'the cleared line is not raised again from the history');
  setClinicalJudge(async () => null);
  const d = await h.desk({ id: 'hs1' }, line);
  // round 27 (ruling 2): judge down, the hit inside the product name is a check-in (not a full emergency, never silent)
  assert.notEqual(d.body?.emergency, true, 'judge down: a check-in, not a full hold');
  assert.equal(d.body?.checkIn, true, JSON.stringify(d.body).slice(0, 300));
});
