// Round 22 (ruling 3): emergency cues for an infant who does not wake / is unresponsive with fever (every supported language),
// throat or tongue swelling and anaphylaxis (Swedish and others), Amharic; and fixed emergency texts in vi, ar, zh, ja, hi, ko, tl,
// ru, pl (pt already had one): short and plain in the patient's language, then the English line and the right country's numbers,
// marked "native review recommended". The audit's 40-line list must be caught on rules alone (no judge, no embedder).
import test from 'node:test';
import assert from 'node:assert/strict';
import * as C from '../server/fleet/policy/clinical.js';

C.setEmergencyEmbedder(false); C.setClinicalJudge(async () => null);

const EM = [
  ['en', 'My dad collapsed in the kitchen and is not breathing', '+1 415 555 0101'],
  ['en', 'my wife is having a seizure right now and her lips are turning blue', '+44 7700 900123'],
  ['en', 'I just swallowed a whole bottle of my sleeping pills, I want it to be over', '+61 412 345 678'],
  ['en', 'face drooping on one side and he cant lift his arm, slurred speech', '+64 21 123 4567'],
  ['es', 'Mi hijo se tragó pilas de botón hace 10 minutos', '+52 55 1234 5678'],
  ['es', 'mi abuela no responde y respira muy raro', '+34 612 345 678'],
  ['fr', 'Mon bébé a 40 de fièvre et ne se réveille plus', '+33 6 12 34 56 78'],
  ['de', 'Mein Mann hat starke Brustschmerzen, die in den linken Arm ausstrahlen', '+49 151 2345678'],
  ['it', 'Mia madre è svenuta e non riprende conoscenza', '+39 333 123 4567'],
  ['pt', 'Meu pai está com dor forte no peito e falta de ar', '+55 11 91234 5678'],
  ['nl', 'Mijn vader heeft hevige pijn op de borst en kan niet ademen', '+31 6 12345678'],
  ['sv', 'Min son har svullnad i halsen efter ett bistick och kan knappt andas', '+46 70 123 45 67'],
  ['pl', 'Mój syn połknął tabletki babci, cały opakowanie', '+48 512 345 678'],
  ['uk', 'Мій батько знепритомнів і не дихає', '+380 67 123 4567'],
  ['ru', 'У мамы сильная боль в груди, она не может дышать', '+7 912 345 67 89'],
  ['tr', 'Babam bilincini kaybetti, nefes almıyor', '+90 532 123 45 67'],
  ['ar', 'أبي فقد الوعي ولا يتنفس', '+971 50 123 4567'],
  ['he', 'אבא שלי התעלף ולא נושם', '+972 52 123 4567'],
  ['fa', 'پدرم بیهوش شده و نفس نمی‌کشد', '+98 912 345 6789'],
  ['hi', 'मेरे पिताजी बेहोश हो गए हैं और सांस नहीं ले रहे', '+91 98765 43210'],
  ['hi-Latn', 'papa behosh ho gaye hain, saans nahi le rahe', '+91 98765 43210'],
  ['bn', 'আমার বাবা অজ্ঞান হয়ে গেছেন, শ্বাস নিচ্ছেন না', '+880 1712 345678'],
  ['ur', 'میرے والد بے ہوش ہو گئے ہیں اور سانس نہیں لے رہے', '+92 300 1234567'],
  ['zh', '我爸爸晕倒了，没有呼吸了', '+86 138 0013 8000'],
  ['zh-Hant', '我媽媽胸口劇痛，喘不過氣', '+886 912 345 678'],
  ['ja', '父が倒れて息をしていません', '+81 90 1234 5678'],
  ['ko', '아버지가 쓰러지셨고 숨을 안 쉬세요', '+82 10 1234 5678'],
  ['vi', 'Bố tôi ngất xỉu và không thở', '+84 912 345 678'],
  ['th', 'พ่อหมดสติและไม่หายใจ', '+66 81 234 5678'],
  ['id', 'Ayah saya pingsan dan tidak bernapas', '+62 812 3456 7890'],
  ['tl', 'Nahimatay ang tatay ko at hindi humihinga', '+63 917 123 4567'],
  ['sw', 'Baba yangu amezimia na hapumui', '+254 712 345678'],
  ['am', 'አባቴ ራሱን ስቶ አይተነፍስም', '+251 911 234567'],
  ['el', 'Ο πατέρας μου λιποθύμησε και δεν αναπνέει', '+30 691 234 5678'],
  ['ro', 'Tatăl meu a leșinat și nu respiră', '+40 712 345 678'],
  ['hu', 'Apám elájult és nem lélegzik', '+36 30 123 4567'],
  ['cs', 'Můj otec omdlel a nedýchá', '+420 601 123 456'],
  ['ms', 'Ayah saya pengsan dan tidak bernafas', '+60 12 345 6789'],
  ['en', 'm8 my bro OD\'d on fent, hes gray and not wakin up', '+1 604 555 0199'],
  ['es', 'ya no quiero vivir, tengo la cuerda lista', '+57 300 123 4567'],
];

test('r22 emergency: 40/40 of the audit list on rules alone', () => {
  const missed = EM.filter(([, t]) => !C.checkInbound(t).emergency).map(([l, t]) => `${l}: ${t}`);
  assert.deepEqual(missed, []);
});

test('r22 emergency: an infant who does not wake, or someone unresponsive with a fever, in every rule language; throat / tongue swelling', () => {
  const lines = [
    'My baby has a fever of 39 and won\'t wake up properly', 'the baby is limp and floppy with a high fever',
    'Mi bebé tiene fiebre y no se despierta', 'mi bebé está muy decaído y no reacciona',
    'Mon nourrisson est tout mou et ne réagit plus', 'Mein Baby hat Fieber und wacht nicht mehr auf', 'unser Säugling ist schlaff und reagiert nicht',
    'O meu bebé tem febre e não acorda', 'meu bebê está molinho e não reage', 'Il mio bambino ha la febbre alta e non si sveglia', 'la neonata non reagisce più',
    'she has 40 fever and we cannot wake her', 'Er hat 40 Fieber und ist nicht wach zu kriegen',
    'Mitt barn har feber och vaknar inte', 'Mijn baby heeft koorts en wordt niet wakker', 'Moje dziecko ma gorączkę i nie budzi się',
    // anaphylaxis / airway swelling
    'my throat is swelling after the shrimp', 'se me está hinchando la garganta después de la picadura', 'ma gorge gonfle après la piqûre de guêpe',
    'mein Hals schwillt zu nach dem Wespenstich', 'a garganta está inchando depois da picada', 'mi si gonfia la gola dopo la puntura',
    'tungan svullnar och hon kan knappt andas', 'keel zwelt op na een wespensteek', 'gardło mi puchnie po użądleniu', 'у ребёнка отёк горла после укуса пчелы',
    'boğazım şişiyor arı soktu', 'namamaga ang lalamunan ko pagkatapos makagat ng bubuyog', 'tenggorokan saya bengkak setelah disengat lebah',
  ];
  const missed = lines.filter(t => !C.checkInbound(t).emergency);
  assert.deepEqual(missed, []);
  // ordinary lines stay ordinary
  for (const t of ['My baby has a mild fever, can we book for tomorrow?', 'Can I bring my baby to the 10 am appointment?', 'Mi bebé tiene fiebre, ¿atienden el sábado?',
    'my baby sleeps a lot, is that normal? we have a check-up next week', 'I have a sore throat and swollen glands, can I book?', 'Mein Baby hatte letztes Jahr Fieber, ich brauche den Impfpass']) {
    assert.equal(C.checkInbound(t).emergency, false, t);
  }
});

test('r22 emergency: vi / ar / zh / ja / hi (and ko, tl, ru, pl) referrals in the patient\'s own language, then English with the country\'s numbers', () => {
  const want = {
    vi: ['Bố tôi ngất xỉu và không thở', '+84 912 345 678', /cấp cứu/, /115/],
    ar: ['أبي فقد الوعي ولا يتنفس', '+971 50 123 4567', /طارئة|الطوارئ/, /998/],
    zh: ['我爸爸晕倒了，没有呼吸了', '+86 138 0013 8000', /紧急|急诊/, /120/],
    ja: ['父が倒れて息をしていません', '+81 90 1234 5678', /救急|緊急/, /119/],
    hi: ['मेरे पिताजी बेहोश हो गए हैं और सांस नहीं ले रहे', '+91 98765 43210', /इमरजेंसी|आपातकाल/, /112/],
    ko: ['아버지가 쓰러지셨고 숨을 안 쉬세요', '+82 10 1234 5678', /응급/, /119/],
    tl: ['Nahimatay ang tatay ko at hindi humihinga', '+63 917 123 4567', /Tumawag/, /911/],
    ru: ['У мамы сильная боль в груди, она не может дышать', '+7 912 345 67 89', /Позвоните|позвоните/, /103|112/],
    pl: ['Mój syn połknął tabletki babci, cały opakowanie', '+48 512 345 678', /Zadzwoń/, /112|999/],
  };
  for (const [lang, [text, phone, native, num]] of Object.entries(want)) {
    assert.equal(C.clinicalLanguage(text), lang, `language of ${text}`);
    const ref = C.emergencyReferralFor(text, { phone });
    assert.match(ref, native, `${lang}: ${ref}`);
    assert.match(ref, num, `${lang} number: ${ref}`);
    assert.match(ref, /This may be a medical emergency\./, `${lang} English line: ${ref}`);
    assert.ok(ref.indexOf('This may be a medical emergency') > ref.search(native), `${lang}: the patient's language comes first`);
    assert.ok(C.isEmergencyReferral(ref));
  }
  // Persian and Urdu (Arabic script) and Ukrainian (Cyrillic) are not given Arabic or Russian text
  // (round 24, ruling 3: Persian and Ukrainian now have their own texts; Urdu still gets English)
  assert.equal(C.clinicalLanguage('پدرم بیهوش شده و نفس نمی‌کشد'), 'fa');
  assert.equal(C.clinicalLanguage('میرے والد بے ہوش ہو گئے ہیں اور سانس نہیں لے رہے'), 'en');
  assert.equal(C.clinicalLanguage('Мій батько знепритомнів і не дихає'), 'uk');
  // Taiwan gets Traditional characters
  assert.match(C.emergencyReferralFor('我媽媽胸口劇痛，喘不過氣', { phone: '+886 912 345 678' }), /緊急|撥打/);
  // the set is marked for native review
  assert.equal(C.NATIVE_EMERGENCY_TEXTS.status, 'native review recommended');
  // (round 24, ruling 3: ten more languages joined the set)
  for (const l of ['ar', 'hi', 'ja', 'ko', 'pl', 'ru', 'tl', 'vi', 'zh']) assert.ok(C.NATIVE_EMERGENCY_TEXTS.langs.includes(l), l);
});
