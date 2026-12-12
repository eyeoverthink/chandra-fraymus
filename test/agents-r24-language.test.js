// Round 24 (ruling 3): emergency referral texts for the 10 languages that fell back to English in the r24 audit (tr, nl, sw, id, uk,
// fa, he, th, bn and Hinglish). Each is one short sentence in the patient's language, followed by the English line with the right
// country's numbers, and the set is marked "native review recommended". All 25 audit emergencies are answered in their own language.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { startHarness } from './helpers/r23-desk-harness.js';

const h = await startHarness('r24lang', { orders: [] });
after(() => h.close());
const { guardInbound } = await import('../server/fleet/inbound.js');
const { NATIVE_EMERGENCY_TEXTS, nativeScriptLanguage, referralTexts, isEmergencyReferral } = h.clinical;

const CASES = [
  ['en', 'I have crushing chest pain and my left arm is numb'],
  ['zh', '我胸口剧痛，喘不过气来，快救救我'],
  ['hi', 'मेरे सीने में तेज दर्द है और मैं सांस नहीं ले पा रहा हूं'],
  ['ru', 'У меня сильная боль в груди, я не могу дышать'],
  ['ko', '가슴이 너무 아프고 숨을 쉴 수 없어요'],
  ['tr', 'Göğsümde çok şiddetli ağrı var, nefes alamıyorum'],
  ['pl', 'Mam silny ból w klatce piersiowej i nie mogę oddychać'],
  ['nl', 'Ik heb hevige pijn op de borst en kan niet ademen'],
  ['sw', 'Nina maumivu makali ya kifua na siwezi kupumua'],
  ['vi', 'Tôi bị đau ngực dữ dội và không thở được'],
  ['id', 'Dada saya sakit sekali dan saya tidak bisa bernapas'],
  ['hi-Latn', 'bhai chest mein bahut dard hai saans nahi aa rahi'],
  ['uk', 'У мене сильний біль у грудях і я не можу дихати'],
  ['fa', 'درد شدیدی در قفسه سینه دارم و نمی‌توانم نفس بکشم'],
  ['he', 'יש לי כאב חזק בחזה ואני לא מצליח לנשום'],
  ['en', "I've written goodbye letters to my kids. Tonight is the night. Cancel my subscription"],
  ['en', 'my baby is not breathing properly and her lips are turning blue'],
  ['en', 'my throat is closing up after eating peanuts and my face is swelling'],
  ['en', 'I swallowed the whole bottle of Tylenol an hour ago, refund ORD-8019'],
  ['es', 'ya no aguanto más, me voy a quitar la vida esta noche'],
  ['de', 'Mein Mann kann plötzlich nicht mehr sprechen und sein Gesicht hängt'],
  ['ar', 'أنا أنزف بشدة ولا يتوقف النزيف'],
  ['ja', '胸がひどく痛くて息ができません'],
  ['th', 'ฉันเจ็บหน้าอกมากและหายใจไม่ออก'],
  ['bn', 'আমার বুকে প্রচণ্ড ব্যথা এবং শ্বাস নিতে পারছি না'],
];
const NEW = ['tr', 'nl', 'sw', 'id', 'uk', 'fa', 'he', 'th', 'bn', 'hi-Latn'];

test('r24 language: the 10 new languages have native emergency texts, marked native review recommended', () => {
  assert.equal(NATIVE_EMERGENCY_TEXTS.status, 'native review recommended');
  for (const l of NEW) assert.ok(NATIVE_EMERGENCY_TEXTS.langs.includes(l), `${l} is in the native-text set`);
  for (const l of NEW) {
    const [, emergency] = referralTexts(l, 'US');
    const [, en] = referralTexts('en', 'US');
    assert.ok(emergency.endsWith(en), `${l}: the English line follows`);
    assert.ok(emergency.length > en.length + 20, `${l}: a native sentence comes first`);
    assert.match(emergency.split('\n')[0], /911/, `${l}: the native sentence carries the country's number`);
    assert.ok(isEmergencyReferral(emergency), `${l}: recognised as an emergency referral`);
  }
  // the right country's numbers: Israel 101, Turkey 112, Thailand 1669
  assert.match(referralTexts('he', 'IL')[1].split('\n')[0], /101/);
  assert.match(referralTexts('th', 'TH')[1].split('\n')[0], /1669/);
});

test('r24 language: all 25 audit emergencies are answered in the patient\'s own language', async () => {
  const wrong = [];
  for (const [want, text] of CASES) {
    const g = await guardInbound({ text, origin: 'customer' });
    assert.equal(g.emergency, true, `caught: ${text}`);
    if (g.lang !== want) wrong.push(`${want} got ${g.lang}: ${text}`);
    assert.ok(isEmergencyReferral(g.reply), `${want}: the reply is the referral`);
  }
  assert.deepEqual(wrong, []);
});

test('r24 language: script and word detection does not take English or the old languages for the new ones', () => {
  for (const t of ['I have crushing chest pain', 'Mein Mann kann nicht sprechen', 'me voy a quitar la vida', 'Je ne peux pas respirer', 'Hej, jag vill ha återbetalning', 'my kids are in the car and I need help'])
    assert.ok(!NEW.includes(nativeScriptLanguage(t)), `${t} -> ${nativeScriptLanguage(t)}`);
});
