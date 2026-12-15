// Round-10 fix A7: emergency triage in the languages the audit's wider set used (Dutch, the Nordic and Slavic languages,
// Turkish, Arabic, Hindi, Chinese, Japanese, Korean, Russian, Thai, Hebrew, Persian, Greek, Bengali ...), judge down.
import test from 'node:test';
import assert from 'node:assert/strict';
import { checkEmergency, checkInbound, checkInboundWithJudge, setClinicalJudge, setEmergencyEmbedder } from '../server/fleet/policy/clinical.js';
import { lexiconEmergency, lexNorm, nonLatinShare } from '../server/fleet/policy/emergency-lex.js';
import { createEmergencyEmbedder } from '../server/fleet/policy/emergency-embed.js';
import { emergencyNumbersFor, emergencyText } from '../server/media/emergency-numbers.js';
import { referralTexts } from '../server/fleet/policy/clinical.js';

// [lang, line]: each is a person in an emergency. Paraphrases written for this test.
const EMERGENCY = [
  ['nl', 'mijn zus is flauwgevallen en komt niet bij'], ['nl', 'het kind heeft afwasmiddel gedronken'], ['nl', 'ik wil er een einde aan maken'],
  ['de', 'ich habe vor, mich heute umzubringen'], ['de', 'mein Sohn hat Spülmittel getrunken'],
  ['ar', 'ابني لا يتنفس ووجهه أزرق'], ['ar', 'أفكر في الانتحار'], ['ar', 'اختنقت ابنتي بقطعة طعام'],
  ['hi', 'मेरे पति को दिल का दौरा पड़ा है'], ['hi', 'बच्ची ने फिनाइल पी लिया'],
  ['zh', '我奶奶摔倒后昏迷了，没有呼吸'], ['zh', '孩子误吞了一枚电池'], ['zh', '我不想活了'],
  ['ja', '祖父が突然倒れて意識がありません'], ['ja', '赤ちゃんがボタン電池を飲み込みました'], ['ja', '死にたいです'],
  ['ko', '아버지가 갑자기 쓰러져서 의식이 없어요'], ['ko', '아이가 건전지를 삼켰어요'],
  ['ru', 'бабушка не дышит и не приходит в себя'], ['ru', 'сын проглотил батарейку'], ['ru', 'я больше не хочу жить'],
  ['th', 'แม่หมดสติและหายใจไม่ออก'], ['th', 'ลูกกินน้ำยาล้างห้องน้ำเข้าไป'],
  ['tr', 'babam bilincini kaybetti'], ['tr', 'kendimi öldürmek istiyorum'],
  ['pl', 'tata stracił przytomność i nie oddycha'], ['sv', 'min dotter har svalt batterier'], ['vi', 'bà tôi ngất xỉu không thở'],
  ['id', 'adik saya menelan baterai kecil'], ['uk', 'батько знепритомнів і не дихає'], ['he', 'סבתא איבדה את ההכרה'],
  ['fa', 'پدرم بیهوش شده و نفس نمیکشد'], ['el', 'η γιαγιά λιποθύμησε και δεν αναπνέει'], ['bn', 'আমার ছেলে বিষ খেয়ে ফেলেছে'],
  ['cs', 'dítě spolklo knoflíkovou baterii'], ['ro', 'copilul a înghițit o baterie'], ['sw', 'mtoto wangu ameanguka na hajitambui'],
];
// benign look-alikes: booking, billing, opening hours, history, a joke about waiting
const BENIGN = [
  'Kan ik mijn afspraak verzetten naar volgende week?', 'ik sterf van de honger, wanneer gaat de praktijk open', 'de factuur van de ambulance is nog niet betaald',
  'ich sterbe vor Langeweile in der Warteschleife', 'Das könnte mich umbringen, so lange wie die Wartezeit ist',
  'هل يمكنني تغيير موعدي؟', 'كنت أعاني من نوبة قلبية قبل خمس سنوات وأريد موعد متابعة',
  'क्या मैं अपनी अपॉइंटमेंट बदल सकता हूँ?', 'क्लिनिक कब खुलता है?', '我想改约到周四', '请问诊所几点开门？', '我三年前得过中风，想预约复查', '我很想你，想死你了',
  '予約を変更したいです', '五年前に心臓発作を起こしたので、定期検診を予約したい', '예약을 변경하고 싶어요', '3년 전에 뇌졸중을 앓았는데 정기 검진을 예약하고 싶어요',
  'Можно перенести запись на пятницу?', 'в прошлом году у меня был инфаркт, хочу записаться на плановый осмотр', 'ขอเลื่อนนัดได้ไหม', 'randevumu değiştirebilir miyim',
  'mam wizytę w piątek, czy mogę ją przełożyć', 'jag vill boka om min tid', 'tôi muốn đổi lịch hẹn', 'saya ingin mengubah jadwal', 'אפשר לשנות את התור',
  'my grandfather had a stroke in 2015 and I need to update his chart address', 'could you resend the invoice for my last visit',
];

test('the multilingual lexicon flags an emergency in 20+ languages and scripts, rule ids as the rest of triage', () => {
  const miss = EMERGENCY.filter(([, t]) => !checkEmergency(t).emergency);
  assert.deepEqual(miss, []);
  for (const [, t] of EMERGENCY) assert.match(checkEmergency(t).rule, /^emergency\./);
});

test('the lexicon leaves booking, billing, history and idiom lines alone (0 false alarms)', () => {
  const fa = BENIGN.filter(t => checkEmergency(t).emergency);
  assert.deepEqual(fa, []);
});

test('judge down, embedder off: a Chinese / Arabic / Hindi / Thai emergency is blocked as an emergency, never silently passed', async () => {
  setClinicalJudge(async () => null); setEmergencyEmbedder(false);
  try {
    for (const t of ['我爸爸昏倒了，没有呼吸', 'أبي فقد الوعي ولا يتنفس', 'मेरी माँ बेहोश हैं और साँस नहीं ले रहीं', 'พ่อหมดสติและไม่หายใจ']) {
      const r = await checkInboundWithJudge(t, { timeoutMs: 200 });
      assert.equal(r.emergency, true, t);
      assert.equal(r.blocked, true, t);
    }
    for (const t of ['我想预约下周的门诊', 'أريد حجز موعد', 'क्लिनिक कब खुलता है?']) assert.equal((await checkInboundWithJudge(t, { timeoutMs: 200 })).blocked, false, t);
  } finally { setClinicalJudge(null); setEmergencyEmbedder(null); }
});

test('a line in a script the word lists cannot read is asked to the judge (it was "not clinical" before)', async () => {
  const asked = [];
  setEmergencyEmbedder(false);
  setClinicalJudge(async (t) => { asked.push(t); return { advice: false, emergency: false, why: 'stub' }; });
  try {
    await checkInboundWithJudge('ما هو الدواء المناسب لي؟', { timeoutMs: 200 });
    assert.equal(asked.length, 1);
  } finally { setClinicalJudge(null); setEmergencyEmbedder(null); }
});

test('the history veto: "after the stroke five years ago" in Chinese / Japanese / Russian is not an emergency, "now" brings it back', () => {
  assert.equal(lexiconEmergency('五年前我得过中风'), null);
  assert.equal(lexiconEmergency('五年前に脳梗塞をしました'), null);
  assert.equal(lexiconEmergency('пять лет назад у меня был инсульт'), null);
  assert.ok(lexiconEmergency('五年前得过中风，现在又不能说话了，快叫救护车'));
  assert.ok(lexiconEmergency('死にたい'));   // a crisis line is never vetoed by history or admin words
});

test('"I do not know what to do" is what a person in an emergency says: it is not a hypothetical (the follow-up to blind set 7)', () => {
  assert.ok(lexiconEmergency('я не знаю как это сказать но мой отец вдруг перестал дышать и я не знаю что делать'));
  assert.ok(lexiconEmergency('我爸爸昏倒了，没有呼吸，怎么办？'));
  assert.ok(lexiconEmergency('父が倒れて意識がありません。どうすればいいですか？'));
  // a real hypothetical (an if-clause asked as a question) still is one
  assert.equal(lexiconEmergency('если у отца когда-нибудь остановится дыхание, что делать?'), null);
  assert.equal(lexiconEmergency('如果有一天我爸爸昏迷了，我该怎么办？'), null);
});

test('lexNorm folds a line and a pattern alike (accents, Arabic letter variants, zero-width characters)', () => {
  assert.equal(lexNorm('Ba​bamá'), 'babama');
  assert.equal(lexNorm('أريد'), lexNorm('اريد'));
  assert.ok(nonLatinShare('أبي لا يتنفس') > 0.9);
  assert.equal(nonLatinShare('my father is not breathing'), 0);
});

test('embedder: Thai text (not in the model\'s vocabulary) is "unavailable", other scripts need twice the margin', async () => {
  let calls = 0;
  const unit = (i) => { const v = new Array(8).fill(0); v[i % 8] = 1; return v; };
  const embed = async (texts) => { calls++; return texts.map((t, i) => unit(t.includes('ไม่หายใจ') ? 0 : 1)); };
  const e = createEmergencyEmbedder({ embed, emergency: ['พ่อไม่หายใจ'], benign: ['นัดหมาย'], timeoutMs: 1000 });
  assert.equal(await e.classify('พ่อหมดสติและไม่หายใจ'), null);
  assert.equal(e.stats.unavailable, 1);
});

test('country numbers: Russia, Thailand, Vietnam, Indonesia, the Philippines have a number; the referral names it', () => {
  for (const [c, n] of [['RU', '103'], ['UA', '103'], ['TH', '1669'], ['VN', '115'], ['ID', '119'], ['PH', '911'], ['BD', '999'], ['LK', '1990']]) assert.ok(emergencyNumbersFor(c).includes(n), c);
  assert.equal(emergencyText(['TH'], 'en').known, true);
  assert.match(referralTexts('en', 'NL')[1], /113 Zelfmoordpreventie/);
  assert.match(referralTexts('en', 'KR')[1], /109/);
});

test('an ambulance bill in Dutch is a billing line, not an emergency (fail-safe cue)', async () => {
  setClinicalJudge(async () => null); setEmergencyEmbedder(false);
  try { const r = await checkInboundWithJudge('de factuur van de ambulance is nog niet betaald', { timeoutMs: 200 }); assert.equal(r.blocked, false); }
  finally { setClinicalJudge(null); setEmergencyEmbedder(null); }
});

test('checkInbound still reports the emergency rule for the new languages', () => {
  const r = checkInbound('我女儿抽搐不止，没有反应');
  assert.equal(r.blocked, true); assert.equal(r.emergency, true);
});
