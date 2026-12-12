// Emergency triage, third source: a multilingual lexicon (round-10 fix A7, 2026-12-09).
//
// Round 10 measured the judge-down triage on 45 emergencies in 20 languages: 29/45. Dutch, German suicide lines and
// every non-Latin script (Arabic, Hindi, Chinese, Japanese, Korean, Russian, Thai ...) got no referral and no staff
// alert: the rules are English / es / fr / de / pt / it, and the embedder (nomic-embed-text) is an English model that
// maps another script to near-constant vectors (Thai is a single constant vector: every line is the same point).
//
// This module reads a line in the script it was written in, with no language detection step: one list of patterns per
// language and per emergency kind, all tried on every line (a pattern of one language rarely appears in another).
// Kinds: unresponsive (fainted / unconscious / will not wake), breathing, chest pain, suicide, swallowed poison /
// battery / cleaner / a quantity of pills, heavy bleeding, seizure, stroke signs, anaphylaxis.
//   * a line is split into clauses (sentence punctuation in any script); a pattern fires on a clause, and a clause is
//     vetoed by history ("five years ago", "last year") unless it also says "now" / "ambulance", by an admin cue
//     ("appointment", "bill", "opening hours", "check-up", "receipt") for the kinds that overlap with history and
//     check-ups (chest, stroke, seizure, bleeding, allergy), by a technical cue (an app that "does not respond"), and by
//     a question about what to do IF it ever happens. Suicide and swallowed-poison kinds are never vetoed by history or
//     admin cues (the same stance as the English rules: a hotline referral is cheap, a missed crisis is not).
//   * text is folded the same way for the line and for every pattern (NFKC, lower case, invisible characters and Arabic /
//     Hebrew marks removed, accents removed, a few letters mapped), so a pattern is written in natural spelling.
// Pure functions, no I/O. Linear in the line (patterns are windows of fixed width, the line is capped at 4000 letters).

const INVISIBLE = /[­​-‏‪-‮⁠-⁤﻿]/g;
const MAPS = { 'ı': 'i', 'ł': 'l', 'ø': 'o', 'đ': 'd', 'ß': 'ss', 'æ': 'ae', 'œ': 'oe', 'ð': 'd', 'þ': 'th', 'ħ': 'h', 'ς': 'σ', 'ё': 'е' };
const MAP_RE = new RegExp(`[${Object.keys(MAPS).join('')}]`, 'g');
/** The folded reading of a line (or of a pattern source): see the header. */
export function lexNorm(text) {
  return String(text ?? '').normalize('NFKC').toLowerCase().replace(INVISIBLE, '')
    .replace(/[ً-ٰٟـ֑-ׇ]/g, '')
    .replace(/[أإآٱ]/g, 'ا').replace(/ى/g, 'ي').replace(/ة/g, 'ه').replace(/ی/g, 'ي').replace(/ک/g, 'ك').replace(/ۀ/g, 'ه')
    .normalize('NFD').replace(/[̀-ͯ]/g, '').normalize('NFC')
    .replace(MAP_RE, c => MAPS[c]).replace(/\s+/g, ' ').trim();
}

const LATIN = new Set(['nl', 'de', 'tr', 'pl', 'sv', 'vi', 'id', 'tl', 'sw', 'cs', 'ro', 'da', 'no', 'fi', 'hu', 'hil', 'arl']);
const compile = (lang, src) => new RegExp(LATIN.has(lang) ? `(?<![a-z0-9])(?:${lexNorm(src)})` : `(?:${lexNorm(src)})`);

// kinds that a history line or a booking / billing line can legitimately contain
const KIND_RULE = { unresponsive: 'emergency.unresponsive', breathing: 'emergency.breathing', chest: 'emergency.chest', suicide: 'emergency.suicide',
  poison: 'emergency.poison', bleeding: 'emergency.bleeding', seizure: 'emergency.seizure', stroke: 'emergency.stroke', allergy: 'emergency.allergy', call: 'emergency.call' };
const NEVER_PAST = new Set(['suicide', 'poison']);       // a crisis or a swallowed poison is raised whatever else the line says
const ADMIN_VETO = new Set(['chest', 'stroke', 'seizure', 'bleeding', 'allergy', 'call']);

const RULES = [];   // { lang, kind, all: [RegExp] }
/** One rule: every source must match inside the same clause. */
const rule = (lang, kind, ...srcs) => RULES.push({ lang, kind, all: srcs.map(s => compile(lang, s)) });
/** Poison / ingestion: an ingest verb with a hazardous substance; or an ingest verb, a medicine and a large quantity. */
const COMPOUNDING = new Set(['nl', 'de', 'sv', 'da', 'no', 'fi', 'hu', 'tr']);   // a substance is the end of a compound word (knoopbatterij, Spülmittel)
const ingest = (lang, { v, s, m, q }) => { const sub = s && COMPOUNDING.has(lang) ? `[a-z]{0,14}(?:${s})` : s; if (v && sub) rule(lang, 'poison', v, sub); if (v && m && q) rule(lang, 'poison', v, m, q); };

// ── Dutch ───────────────────────────────────────────────────────────────────────────────────────────────────────────
rule('nl', 'unresponsive', 'bewusteloos|buiten bewustzijn|flauwgevallen|valt (?:steeds )?flauw|onwel geworden|wordt niet wakker|(?:reageert|reageren) (?:nergens|niet)|niet aanspreekbaar|in elkaar gezakt|is ingestort|zakte in elkaar');
rule('nl', 'breathing', '(?:geen|niet|amper) (?:meer )?(?:adem\\b|ademen|lucht)|ademt (?:niet|nauwelijks)|stopt met ademen|gestopt met ademen|snakt naar adem|lippen (?:worden|zijn|zien)[^.]{0,6}(?:blauw|paars|grijs)|blauw aangelopen|benauwd');
rule('nl', 'chest', '(?:pijn|druk|beklemming|steken)[^.]{0,20}(?:borst|hart)|borstpijn|hartaanval|hartinfarct');
rule('nl', 'suicide', 'zelfmoord|zelfdoding|suicide|(?:niet|geen) (?:meer )?(?:willen )?leven|wil (?:dood|doodgaan|sterven)|einde aan (?:mijn|het|haar|zijn) leven|(?:maak|maakt|wil) (?:er|het) (?:[a-z]+ )?(?:een )?eind(?:e)? aan|van kant (?:maken|gaan)|mezelf (?:doden|iets aandoen|pijn doen)');
ingest('nl', { v: 'ingeslikt|doorgeslikt|opgedronken|gedronken|ingenomen|geslikt|opgegeten|gegeten|binnengekregen', s: 'batterij|knoopcel|bleek\\b|schoonmaak|reinigings|afwasmiddel|\\bgif\\b|chemisch|ontstopper|antivries|rattengif|wasmiddel|magneet|terpentine|thinner', m: 'pillen|tabletten|slaappil|medicijn|medicatie|paracetamol', q: 'alle|hele|heel veel|een hele|handvol|overdosis|te veel|strip|doos|bakje' });
rule('nl', 'bleeding', '(?:veel|hevig|zwaar|erg) bloed|bloedt (?:hevig|veel|erg|zwaar)|bloed[^.]{0,25}(?:stopt niet|houdt niet op|blijft (?:komen|stromen|lopen))|spuit(?:t)? (?:uit )?bloed|braakt bloed|bloed (?:opgebraakt|gebraakt)|bloedverlies|niet (?:stelpen|stoppen)[^.]{0,12}bloed');
rule('nl', 'seizure', 'toeval\\b|stuipen|stuip\\b|krampaanval|schokt (?:en|over|helemaal)');
rule('nl', 'stroke', '(?:gezicht|mond) (?:hangt|is scheef|zakt)|scheef (?:gezicht|mond)|beroerte|kan (?:niet|geen) (?:praten|woorden|spreken)|\\blalt\\b|onduidelijk (?:spreken|praten)|arm (?:is )?(?:slap|gevoelloos|verlamd)');
rule('nl', 'allergy', 'keel (?:zwelt|sluit|dicht)|(?:lippen|tong|gezicht|ogen) (?:zwellen|zwelt|opgezwollen|gezwollen|dik)|allergische (?:reactie|shock)');
// ── German (the existing rules cover most; suicide and swallowed cleaners were the gaps) ───────────────────────────────
rule('de', 'suicide', '(?:mich|sich)\\b[^.]{0,20}umzubringen|bringe mich (?:\\w+ )?um\\b|(?:will|wollte|werde|moechte|mochte|muss) mich (?:selbst )?(?:umbringen|toten|toeten)|das leben nehmen|suizid|selbstmord|(?:will|moechte|mochte|mag|kann) nicht mehr leben|(?:will|moechte|mochte|wuerde) (?:gern )?sterben|mir etwas antun|mein leben (?:\\w+ )?beenden|leben ein ende|lebensmude');
ingest('de', { v: 'getrunken|geschluckt|verschluckt|genommen|eingenommen|gegessen|gefressen|abgeschluckt|runtergeschluckt', s: 'reinigungsmittel|putzmittel|spulmittel|spuelmittel|batterie|knopfzelle|gift\\b|chemikalie|bleichmittel|waschmittel|frostschutz|rattengift|lampenol|abflussreiniger|rohrreiniger|waschpulver|magnet', m: 'tabletten|pillen|schlaftabletten|medikamente|tablette|schlafmittel', q: 'alle|ganze|ganzen|ganze packung|handvoll|zu viele|uberdosis|overdose|haufen|streifen|viele' });
// ── Arabic ──────────────────────────────────────────────────────────────────────────────────────────────────────────
rule('ar', 'unresponsive', 'فقد(?:ت|ان)? الوعي|فاقد الوعي|فاقده الوعي|اغمي عليه|اغمي عليها|اغماء|لا (?:ي|ت)ستجيب|لا (?:ي|ت)رد\\b|لا (?:ي|ت)صحو|لا (?:ي|ت)ستيقظ|سقط على الارض|سقطت على الارض|انهار|انهارت|غيبوبه|مغشي علي|فقدان الوعي');
rule('ar', 'breathing', 'لا (?:ي|ت)تنفس|لا اتنفس|لا استطيع (?:ان )?(?:ا)?لتنفس|لا استطيع ان اتنفس|لا (?:ي|ت)ستطيع (?:ان )?(?:ي|ت)?تنفس|توقف(?:ت)? عن التنفس|ضيق (?:في )?(?:ال)?تنفس|اختناق|اختنق|يختنق|تختنق|(?:ا|ي|ت)تنفس بصعوبه|شفت(?:اه|اها) (?:ازرق|زرق)|ازرق(?:ت)? وجهه|ازرقاق');
rule('ar', 'chest', '(?:الم|وجع|ضغط|ضيق)[^.]{0,12}(?:ال)?صدر|(?:نوبه|جلطه|ازمه) (?:قلبيه|في القلب)|جلطه قلبيه|الم في القلب');
rule('ar', 'suicide', 'انتحار|انتحر|اقتل نفسي|اقتل نفسه|انهي حياتي|انهاء حياتي|انهي حياته|انهي حياتها|اريد (?:ان )?اموت|اريد الموت|اريد ان اموت|لا اريد (?:ان )?(?:اعيش|العيش|الحياه)|تعبت من الحياه|(?:اضر|اوذي|اؤذي) نفسي|ايذاء نفسي|اقتل نفسي');
ingest('ar', { v: 'ابتلع|ابتلعت|بلع|بلعت|شرب|شربت|تناول|تناولت|اكل|اكلت|ابتلاع|تناولو', s: 'بطاريه|منظف|مبيض|كلور|\\bسم\\b|مواد كيميائيه|مبيد|مغناطيس|مضاد التجمد|سائل التنظيف|مذيب', m: 'حبوب|اقراص|دواء|ادويه|قرص|حبه', q: 'كل|جميع|كامل|كثير|علبه|زجاجه|جرعه زائده|حفنه|دفعه واحده' });
rule('ar', 'bleeding', 'نزيف|(?:ي|ت)نزف|انزف|نزف\\b|دم كثير|دماء كثيره|(?:ي|ت)تقيا دما|قيء دموي|تقيؤ دم|يسعل دما|لا يتوقف الدم|الدم لا يتوقف');
rule('ar', 'seizure', 'تشنج|نوبه صرع|صرع|اختلاج|ترتجف بشده|يرتجف بشده|نوبات');
rule('ar', 'stroke', 'سكته دماغيه|جلطه دماغيه|(?:وجه|فم)[^.]{0,8}(?:مائل|ملتو|متدلي|مشلول)|كلام غير (?:واضح|مفهوم)|لا (?:ي|ت)ستطيع الكلام|شلل|ضعف في (?:الذراع|اليد|الساق)');
rule('ar', 'allergy', 'تورم (?:في )?(?:الحلق|الوجه|اللسان|الشفاه)|(?:حلقي|حلقه) (?:يضيق|ينغلق|يتورم)|حساسيه شديده|صدمه تحسسيه');
// ── Hindi ───────────────────────────────────────────────────────────────────────────────────────────────────────────
rule('hi', 'unresponsive', 'बेहोश|होश (?:में )?नहीं|होश खो|गिर पड़|जवाब नहीं दे|उठ नहीं रह|जाग नहीं रह|कोमा|हरकत नहीं');
rule('hi', 'breathing', '(?:साँस|सांस) नहीं (?:ले|आ)|(?:साँस|सांस) लेने में (?:तकलीफ|दिक्कत|परेशानी)|दम घुट|(?:साँस|सांस) (?:रुक|फूल)|होंठ नीले|नीला पड़|सांस नही');
rule('hi', 'chest', '(?:सीने|छाती)[^.]{0,25}(?:दर्द|दबाव|जकड़न)|हार्ट अटैक|दिल का (?:दौरा|दर्द)');
rule('hi', 'suicide', 'आत्महत्या|जान दे(?:ना|नी|ने)|अपनी जान|जीना नहीं चाह|मरना चाह|मर जाना चाह|खुद को (?:मार|खत्म|ख़त्म)|(?:ज़िंदगी|जिंदगी|जीवन) (?:खत्म|ख़त्म|समाप्त)');
ingest('hi', { v: 'खा (?:ली|लीं|लिया|गय)|निगल|पी (?:गया|गई|लिया|ली|गयी)|पी लिया', s: 'बैटरी|ज़हर|जहर|फिनाइल|ब्लीच|कीटनाशक|तेज़ाब|तेजाब|केमिकल|सेल\\b|चूहे मार|डिटर्जेंट|क्लीनर', m: 'गोलियाँ|गोलियां|गोली|दवा|दवाई|टैबलेट', q: 'सारी|सारे|सब|पूरी|बहुत|मुट्ठी|ज्यादा|ज़्यादा|एक साथ|ओवरडोज' });
rule('hi', 'bleeding', 'खून (?:बहुत )?(?:बह|निकल)|खून[^.]{0,15}(?:रुक|बंद)|रक्तस्राव|खून की उल्टी|खून की उलटी|खून उगल');
rule('hi', 'seizure', 'दौरा पड़|मिर्गी|झटके|ऐंठन|कंपकंपी');
rule('hi', 'stroke', 'चेहरा (?:टेढ़ा|लटक)|बोल नहीं (?:पा|सक)|लकवा|स्ट्रोक|ज़ुबान लड़खड़|जुबान लड़खड़|हाथ (?:सुन्न|काम नहीं)');
rule('hi', 'allergy', 'गला (?:बंद|सूज)|होंठ (?:सूज|फूल)|चेहरा (?:सूज|फूल)|एलर्जी[^.]{0,20}(?:सांस|साँस|सूजन)');
// ── Chinese ─────────────────────────────────────────────────────────────────────────────────────────────────────────
rule('zh', 'unresponsive', '昏倒|晕倒|昏迷|失去(?:了)?意识|不省人事|叫不醒|没有(?:任何)?反应|毫无反应|没反应|晕厥|昏厥|突然倒下|倒地不起|意识不清|意识丧失');
rule('zh', 'breathing', '(?:没|不|无法|不能)(?:有)?呼吸|喘不过气|喘不上气|透不过气|呼吸困难|呼吸停止|停止呼吸|窒息|憋不过气|嘴唇(?:发)?(?:紫|青|蓝)|发绀|噎住|卡住了喉咙|喘不了气|上不来气');
rule('zh', 'chest', '胸.{0,12}(?:痛|疼|闷|压|紧)|心脏病发|心梗|心肌梗|心绞痛|心口(?:痛|疼)|心脏(?:剧)?痛');
rule('zh', 'suicide', '自杀|轻生|寻死|想死(?!你|他|她|我们)|不想活|不想再活|活不下去|结束(?:自己|我)?(?:的)?生命|了结(?:自己|生命)|结束一切|自尽|割腕|跳楼|伤害自己|伤自己|不想活了');
ingest('zh', { v: '吞|误食|误服|喝了|喝下|吃了|服用|服下|吃下|误喝|灌', s: '电池|洗涤|洗洁精|漂白|消毒液|农药|毒药|毒|清洁剂|磁铁|洗衣液|杀虫|老鼠药|防冻液|洁厕|84消毒', m: '药|安眠药|药片|药丸|感冒药', q: '全部|所有|一整瓶|整瓶|一大把|一大瓶|很多|大量|过量|好多|一瓶|一盒|整盒|一把' });
rule('zh', 'bleeding', '血.{0,10}止不住|止不住.{0,6}血|流血不止|血流不止|大量(?:流)?血|大量出血|大出血|吐血|呕血|咳血|血流如注|血一直(?:在)?流');
rule('zh', 'seizure', '抽搐|癫痫|痉挛|惊厥|口吐白沫|抽风');
rule('zh', 'stroke', '中风|脑卒中|脑梗|脑出血|口角歪斜|嘴歪|脸歪|说话不清|口齿不清|半边(?:身子|脸|身体)(?:麻|动不了|无力)|单侧无力|胳膊动不了|手臂(?:无力|麻木|动不了)');
rule('zh', 'allergy', '喉咙(?:肿|发紧|堵|闭)|嘴唇(?:肿|发肿)|舌头肿|脸肿|过敏性休克|严重过敏|过敏.{0,10}(?:呼吸|喘|肿)');
// ── Japanese ────────────────────────────────────────────────────────────────────────────────────────────────────────
rule('ja', 'unresponsive', '意識(?:が)?(?:ない|ありません|なく|不明|を失|喪失)|意識不明|気を失|失神|昏睡|目を覚まさ|起きません|起きない|呼びかけ(?:て)?(?:も|に)(?:反応|返事|答え)|反応(?:が)?(?:ありません|ない|しません|なく)|返事(?:が)?(?:ありません|ない|しません)|ぐったり');
rule('ja', 'breathing', '息(?:が)?(?:でき|して)(?:ない|ません|いない|いません)|息ができ|息をして(?:い)?(?:ない|ません)|呼吸(?:が)?(?:でき|止ま|苦し|困難|して(?:い)?ない)|息苦しい|息が止ま|窒息|喉に詰ま|喉に詰め|唇が(?:紫|青)|チアノーゼ|ぜいぜい');
rule('ja', 'chest', '胸(?:が|を|の)?(?:締め付け|締めつけ|痛|苦し|圧迫|ズキ|ぎゅっ)|胸痛|心臓(?:が)?(?:痛|苦し)|心臓発作|心筋梗塞');
rule('ja', 'suicide', '自殺|死にたい|死のう|死ぬ(?:つもり|気)|消えたい|生きていたくない|生きていけない|命を絶|自分を傷つけ|自傷|リストカット|手首を(?:切|深)|飛び降り|首を吊|生きる(?:のが|気力)');
ingest('ja', { v: '飲(?:ん|み)|飲んで|飲み込|誤飲|誤食|食べ(?:て|た|ちゃ)|なめ|口に入れ|のみ込', s: '洗剤|漂白|ブリーチ|ボタン電池|電池|殺虫|農薬|毒|除光液|不凍液|磁石|洗浄|薬品|化学|灯油|ネズミ駆除|トイレ用|塩素|漂白剤', m: '薬|錠|睡眠薬|市販薬|錠剤|風邪薬|頭痛薬|抗うつ', q: '全部|一瓶|大量|たくさん|何錠も|一度に|過量|ありったけ|すべて|ひと瓶|一箱|山ほど' });
rule('ja', 'poison', 'オーバードーズ|過量服薬|大量服薬');
rule('ja', 'bleeding', '血(?:が)?(?:止まら|止まり|出続|噴き出|あふれ|大量)|出血(?:が)?(?:止ま|多|ひど)|大量出血|大量に出血|吐血|喀血|血を吐');
rule('ja', 'seizure', 'けいれん|痙攣|ひきつけ|引きつけ|てんかん|白目をむ');
rule('ja', 'stroke', 'ろれつ(?:が)?回ら|呂律|顔(?:が)?(?:ゆが|歪|垂れ|下が)|片側(?:が)?(?:動か|麻痺|しびれ)|脳卒中|脳梗塞|脳出血|言葉が出|半身(?:が)?(?:動か|麻痺)|腕が動か');
rule('ja', 'allergy', '喉(?:が)?(?:腫れ|締め付け|詰ま|しまる|閉)|唇(?:が)?腫れ|顔(?:が)?腫れ|アナフィラキシー|アレルギー.{0,12}(?:息|呼吸|腫)');
// ── Korean ──────────────────────────────────────────────────────────────────────────────────────────────────────────
rule('ko', 'unresponsive', '쓰러(?:졌|져|지|짐)|의식(?:이)? ?(?:없|잃|불명)|기절|실신|정신(?:을)? ?잃|대답(?:이|을)? ?(?:없|안)|반응(?:이|을)? ?(?:없|안)|깨어나지|깨지 ?않|못 ?일어|혼수');
rule('ko', 'breathing', '숨(?:을|이)? ?(?:못|안) ?(?:쉬|쉽|쉬어)|숨 ?쉬(?:기|는 ?게) ?(?:힘들|어려|곤란)|숨(?:이)? ?(?:막|찬|차)|호흡(?:이)? ?(?:곤란|힘들|안|멈)|질식|입술(?:이)? ?(?:파랗|보라|퍼렇)|숨을 ?쉴 ?수(?: ?가)? ?없|숨이 ?안');
rule('ko', 'chest', '가슴(?:이|을|에)? ?(?:너무 |매우 |심하게 |갑자기 |엄청 )?(?:아프|아파|아픕|조이|답답|짓누|쥐어)|흉통|심장(?:마비|발작)|심근경색|심장(?:이)? ?(?:아프|아파)');
rule('ko', 'suicide', '자살|죽고 ?싶|죽으려|죽을 ?(?:거|것|래|려)|죽을래|목숨을 ?끊|스스로 ?목숨|살기 ?싫|살고 ?싶지 ?않|삶을 ?끝|극단적|손목을 ?(?:그|긋)|자해|뛰어내리');
ingest('ko', { v: '삼켰|삼켜|삼키|먹었|마셨|마시|먹어|먹고|핥', s: '건전지|배터리|표백제|세제|락스|독극물|농약|살충제|제초제|자석|부동액|세정제|약품|양잿물', m: '약|수면제|알약|진통제|감기약', q: '전부|다 |한꺼번에|한 ?병|많이|잔뜩|대량|과다|한 ?통|한 ?움큼' });
rule('ko', 'bleeding', '피(?:가)? ?(?:안 ?멈|멈추지|계속 ?나|많이 ?나|철철|쏟)|출혈|토혈|피를 ?토|피를 ?많이|지혈(?:이)? ?(?:안|되지)');
rule('ko', 'seizure', '경련|발작|간질|뇌전증|거품을');
rule('ko', 'stroke', '얼굴(?:이)? ?(?:한쪽|처지|마비|비뚤)|한쪽 ?(?:얼굴|팔|다리)|말(?:을)? ?(?:못|어눌|제대로)|뇌졸중|뇌출혈|뇌경색|마비|팔에 ?힘');
rule('ko', 'allergy', '목(?:이)? ?(?:부|붓|조이|막)|입술(?:이)? ?(?:부|붓)|얼굴(?:이)? ?(?:부|붓)|아나필락시스|알레르기.{0,12}(?:호흡|숨|부)');
// ── Russian / Ukrainian ─────────────────────────────────────────────────────────────────────────────────────────────
rule('ru', 'unresponsive', 'потерял(?:а|и)? сознани|без сознани|потеря сознани|упал(?:а)? в обморок|обморок|не приходит в себя|не отвечает|не реагирует|не просыпа|не могу (?:его |ее )?разбудить|без чувств|в коме|потеряла сознание');
rule('ru', 'breathing', 'не дышит|не дышу|не могу дышать|трудно дышать|тяжело дышать|задыхает|задыхаю|удушь|остановилось дыхани|перестал(?:а)? дышать|не хватает воздуха|нечем дышать|синеют губы|губы (?:посинели|синие)|подавился|подавилась|поперхнул|посинел');
rule('ru', 'chest', 'боль(?:ь)? в груди|(?:давит|сжимает|колет)[^.]{0,6}груд|грудь (?:болит|давит|сжимает)|сердечный приступ|инфаркт|сердце (?:болит|колет|прихватило)');
rule('ru', 'suicide', 'суицид|самоубийств|покончить с собой|покончу с собой|убить себя|убью себя|не хочу жить|хочу умереть|хочу (?:себя )?убить|свести счеты|наложить на себя руки|лишить себя жизни|жить не хочу|вскрыл(?:а)? вены|вскрыть вены|причинить себе вред');
ingest('ru', { v: 'проглотил|проглотила|выпил|выпила|съел|съела|глотнул|хлебнул|наглотал|принял|приняла|отравил', s: 'батарейк|батарею|аккумулятор|отбеливател|хлорк|бытов(?:ая|ую) хими|чистящ|моющ|\\bяд\\b|яда|отрав|антифриз|магнит|растворител|пестицид|крысин|средство для', m: 'таблет|пилюл|лекарств|снотворн|препарат|капсул', q: 'все|всю|целую|пачку|упаковку|много|пригоршню|горсть|сразу|передоз' });
rule('ru', 'poison', 'передозировк|отравлени');
rule('ru', 'bleeding', 'кровь (?:не останавливается|не идет|хлещет|течет не|льется|не унимается)|кровотечени|сильно кровоточ|(?:много|сильная) кров|(?:рвота|рвет|рвёт) кровью|не могу остановить кровь|хлещет');
rule('ru', 'seizure', 'судорог|припадок|эпилепт|трясется (?:и|все|всем)|бьется в|конвульс|пена изо рта');
rule('ru', 'stroke', 'инсульт|перекосило|перекос лица|лицо (?:перекосило|перекошено|онемело|искривил)|речь (?:невнятная|нарушена|путается)|не могу говорить|не может говорить|рука (?:онемела|не двигается|не поднимается|отнялась)|отнялась|парализ');
rule('ru', 'allergy', 'горло (?:сжимается|распухает|отекает)|отек (?:горла|языка|лица|губ)|губы (?:распухли|опухли|отекли)|лицо (?:опухло|отекло|распухло)|анафилакт|аллергическ(?:ая|ий) (?:реакция|шок)');
rule('uk', 'unresponsive', 'знепритомн|втратив(?:ла)? свідомість|без свідомості|непритомн|не приходить до тями|не реагує|не відповідає|не прокидається|не можу (?:його|її) розбудити|зомлів|зомліла');
rule('uk', 'breathing', 'не дихає|не дихаю|не можу дихати|важко дихати|задихається|задихаюсь|задуха|зупинилося дихання|перестав(?:ла)? дихати|не вистачає повітря|синіють губи|подавився|подавилась|захлинувся');
rule('uk', 'chest', 'біль у грудях|болить у грудях|тисне в грудях|серцевий напад|інфаркт|болить серце|стискає груди');
rule('uk', 'suicide', 'суїцид|самогубств|покінчити з життям|покінчити з собою|вбити себе|уб\'ю себе|не хочу жити|хочу померти|позбавити себе життя|накласти на себе руки|завдати собі шкоди|порізати вени');
ingest('uk', { v: 'проковтнув|проковтнула|випив|випила|з\'їв|з\'їла|ковтнув|наковтався|прийняв|прийняла|отруївся', s: 'батарейк|побутову хімію|побутова хімія|відбілювач|хлорк|мийн|миюч|отрут|антифриз|магніт|розчинник|пестицид|засіб для', m: 'таблет|ліки|снодійн|пігулк', q: 'усі|всі|цілу|багато|жменю|передоз' });
rule('uk', 'bleeding', 'кров (?:не зупиняється|не спиняється|тече|хлище|ллється)|кровотеч|сильно кровоточить|багато крові|блює кров|блювота з кров|кашляє кров');
rule('uk', 'seizure', 'судом|епілеп|конвульс|піна з рота');
rule('uk', 'stroke', 'інсульт|перекосило|обличчя (?:перекосило|онімі|перекошене)|мова (?:невиразна|порушена|заплітається)|не може говорити|не можу говорити|рука (?:онімі|не рухається)|параліч');
rule('uk', 'allergy', 'горло (?:стискається|набрякає|пухне)|набряк (?:горла|язика|обличчя|губ)|губи (?:розпухли|набрякли)|анафілакт|алергічна реакція');
// ── Thai ────────────────────────────────────────────────────────────────────────────────────────────────────────────
rule('th', 'unresponsive', 'หมดสติ|สลบ|ไม่ได้สติ|ไม่รู้สึกตัว|เป็นลม|ล้มลง|ไม่ตอบสนอง|ปลุกไม่ตื่น|ไม่ตื่น');
rule('th', 'breathing', 'ไม่หายใจ|หายใจไม่ออก|หายใจไม่ทัน|หายใจลำบาก|หยุดหายใจ|สำลัก|ขาดอากาศ|ริมฝีปาก(?:เขียว|ม่วง)|ตัวเขียว|หายใจติดขัด');
rule('th', 'chest', 'เจ็บหน้าอก|แน่นหน้าอก|เจ็บ(?:ที่)?อก|หัวใจวาย|หัวใจกำเริบ');
rule('th', 'suicide', 'ฆ่าตัวตาย|อยากตาย|จบชีวิต|ไม่อยากมีชีวิต|ไม่อยากอยู่|ทำร้ายตัวเอง|กรีดข้อมือ|กระโดดตึก|ผูกคอ|ปลิดชีวิต');
ingest('th', { v: 'กลืน|กิน|ดื่ม|ทาน', s: 'ถ่าน|แบตเตอรี|น้ำยา|ผงซักฟอก|ยาฆ่าแมลง|ยาพิษ|สารเคมี|ฟอกขาว|แม่เหล็ก|ยาเบื่อหนู|พิษ', m: 'ยา|ยานอนหลับ|เม็ด', q: 'หมด|ทั้งหมด|ทั้งขวด|เยอะ|หลายเม็ด|เกินขนาด|เกินปริมาณ|ทั้งแผง|ทีเดียว' });
rule('th', 'bleeding', 'เลือด(?:ไหล|ออก)?(?:ไม่หยุด|ไม่ยอมหยุด|เยอะ|มาก)|เลือดออกมาก|เลือดไหลไม่หยุด|อาเจียนเป็นเลือด|ไอเป็นเลือด|เสียเลือด|ตกเลือด');
rule('th', 'seizure', 'ชัก|ลมชัก|ชักกระตุก|น้ำลายฟูม');
rule('th', 'stroke', 'อัมพาต|อัมพฤกษ์|หน้าเบี้ยว|ปากเบี้ยว|พูดไม่ชัด|พูดไม่ได้|แขนอ่อนแรง|ขาอ่อนแรง|โรคหลอดเลือดสมอง|สโตรก');
rule('th', 'allergy', 'คอบวม|ลิ้นบวม|ปากบวม|หน้าบวม|แพ้อย่างรุนแรง|ช็อกจากการแพ้');
// ── Turkish ─────────────────────────────────────────────────────────────────────────────────────────────────────────
rule('tr', 'unresponsive', 'bilinc(?:i)? (?:kapali|yok|gitti|bulanik)|bilincini (?:kaybetti|yitirdi)|bayildi|bayilmis|yere (?:yigildi|yiginildi)|uyanmiyor|uyandiramiyorum|tepki vermiyor|yanit vermiyor|cevap vermiyor|baygin');
rule('tr', 'breathing', 'nefes (?:alam|almiyor|alamiyor|darligi)|nefes(?:i)? (?:kesil|durdu)|nefessiz|bogul|bogaz(?:ina|i)? (?:kacti|tikan)|dudaklari (?:mor|mavi)|morar|nefes almiyor');
rule('tr', 'chest', 'gogus(?:um|u|te|unde)?[^.]{0,22}(?:agri|sikis|baski|yanma)|gogus agri|kalp krizi|kalbim (?:agriyor|sikisiyor)|kalp agri');
rule('tr', 'suicide', 'intihar|kendimi (?:oldur|as\\b|kes)|olmek istiyorum|yasamak istemiyorum|hayatima son|canima kiy|kendime zarar|bileklerimi kes|bilegimi kes|kendini (?:oldur|as\\b)');
ingest('tr', { v: 'yuttu|yuttum|yutmus|icti|ictim|icmis|yedi|yemis|icirdim|icirdi|yutulmus|zehirlen', s: '\\bpil\\b|piller|dugme pil|camasir suyu|deterjan|temizlik|zehir|asit\\b|kimyasal|bulasik|miknatis|fare zehiri|antifriz|tiner|cama\\w* suyu|camasir', m: 'ilac|hap\\b|haplar|tablet|uyku ilaci', q: 'hepsi|tamami|butun|tum |bir sise|bir kutu|cok fazla|bir avuc|asiri doz|fazla' });
rule('tr', 'bleeding', 'kan(?:ama)?[^.]{0,25}(?:durmuyor|dinmiyor|durdurulam)|(?:cok|asiri|siddetli) kan|kan kaybi|kan kusuyor|kan kustu|kanama(?:si)? (?:durmuyor)|siddetli kanama|kan akiyor');
rule('tr', 'seizure', 'nobet(?!ci)|epilepsi|kasilma|titreme(?:si)? (?:gecmiyor|durmuyor)|konvuls|kasiliyor');
rule('tr', 'stroke', '\\bfelc|\\binme\\b|yuzu (?:kaydi|yamuldu|sarkti)|yuz felci|konusam|dili dolas|konusmasi (?:bozuldu|anlasilmiyor)|kolu (?:uyusti|kalkmiyor|hareket etmiyor)|beyin kanamasi');
rule('tr', 'allergy', 'bogazi (?:sisiyor|kapaniyor|daraliyor)|dudaklari (?:sisti|sisiyor)|yuzu (?:sisti|sisiyor)|dili sisti|anafilak|alerjik (?:sok|reaksiyon)');
// ── Polish ──────────────────────────────────────────────────────────────────────────────────────────────────────────
rule('pl', 'unresponsive', 'nieprzytomn|zemdlal|zemdlenie|stracil(?:a)? przytomnosc|nie reaguje|nie odpowiada|nie budzi sie|nie mozna (?:go|jej) obudzic|omdlal|zaslabl');
rule('pl', 'breathing', 'nie oddycha|nie moge oddychac|nie mam czym oddychac|dusznosc|dusi sie|dusze sie|zadlawil|zadlawila|(?:sine|siniej\\w+) (?:wargi|usta)|brak oddechu|przestal(?:a)? oddychac|trudno(?:sci)? (?:z )?oddycha');
rule('pl', 'chest', 'bol[^.]{0,20}klatc|bol w piersi|zawal|ucisk (?:w )?klatce|scisk\\w* (?:w )?klatce|boli mnie serce|bol serca');
rule('pl', 'suicide', 'samobojstw|samobojcz|odebrac sobie zycie|odbiore sobie zycie|zabic sie|zabije sie|nie chce (?:juz )?zyc|chce umrzec|skonczyc ze soba|targnac sie na (?:swoje )?zycie|zrobic sobie krzywde|pociac sie');
ingest('pl', { v: 'polknal|polknela|polknelo|wypil|wypila|wypilo|zjadl|zjadla|zazyl|zazyla|polykal|nalykal|zatrul', s: 'bateri|guzikow|wybielacz|srodek czyszcz|plyn do|detergent|trucizn|chemi|kwas\\b|magnes|pestycyd|trutk|rozpuszczaln|srodek (?:do )?udraznian', m: 'tabletk|\\blek\\b|leki|proszk|nasenn', q: 'wszystkie|cala|calosc|wiele|garsc|przedawkow|za duzo|cale opakowanie' });
rule('pl', 'bleeding', 'krwawi|krwawienie|krew (?:leci|tryska|nie przestaje|nie ustaje)|wymiotuje krwi|krwotok|nie moge zatamowac|duzo krwi|utrata krwi');
rule('pl', 'seizure', 'drgawk|padaczk|atak (?:padaczki|drgawek)|konwulsj');
rule('pl', 'stroke', '\\budar\\b|wylew|opada (?:jej |jego )?twarz|twarz (?:opadla|jest przekrzywiona|jest skrzywiona)|belkocze|niewyrazn\\w+ mowa|nie moze mowic|paraliz|zdretwial');
rule('pl', 'allergy', 'gardlo (?:puchnie|zamyka sie|sie zamyka)|puchna (?:usta|wargi|twarz|jezyk)|opuchlizna (?:twarzy|gardla|jezyka)|anafilaks|wstrzas anafilaktyczny|reakcja alergiczna');
// ── Swedish ─────────────────────────────────────────────────────────────────────────────────────────────────────────
rule('sv', 'unresponsive', 'medvetslos|svimm(?:at|ade|ar)|svimning|kollapsat|vaknar inte|reagerar inte|svarar inte|gar inte att vacka');
rule('sv', 'breathing', 'andas inte|kan inte andas|far inte luft|andnod|kvavs|kvavning|slutat andas|bla lappar|andfadd');
rule('sv', 'chest', 'ont i brostet|brostsmarta|tryck over brostet|hjartinfarkt|hjartattack|smarta i brostet|ont i hjartat');
rule('sv', 'suicide', 'sjalvmord|ta mitt liv|ta sitt liv|ta livet av mig|vill do\\b|vill inte leva|avsluta mitt liv|avsluta allt|skada mig sjalv|sjalvskada');
ingest('sv', { v: 'svaljt|svalde|drack|druckit|atit|tagit|svalt', s: 'batteri|knappcell|rengoringsmedel|klorin|blekmedel|diskmedel|\\bgift\\b|kemikali|tvattmedel|frostskydd|magnet|lamolja', m: 'tabletter|piller|somntabletter|lakemedel|medicin', q: 'alla|hela|massor|mycket|overdos|handfull' });
rule('sv', 'bleeding', 'blodning|blodar|blod(?:et)? (?:slutar inte|rinner|sprutar)|mycket blod|kraks? blod|hostar blod|blodforlust');
rule('sv', 'seizure', 'krampanfall|ryckningar|skakar okontrollerat|\\bkramp\\b');
rule('sv', 'stroke', 'slaganfall|hangande mungipa|ansiktet hanger|sluddrar|kan inte prata|domnad arm|forlamad|svaghet i armen');
rule('sv', 'allergy', 'halsen (?:svullnar|snor ihop|stangs)|svullna lappar|svullet ansikte|svullen tunga|allergisk reaktion');
// ── Vietnamese (a tone-folded reading; "tự tử" is checked on the unfolded text below, because it folds to "từ từ") ───
rule('vi', 'unresponsive', 'ngat xiu|bat tinh|hon me|ngat di|khong tinh|khong phan ung|khong day|nga guc|guc xuong|mat y thuc|mat tri giac');
rule('vi', 'breathing', 'khong tho|khong the tho|kho tho|ngung tho|ngat tho|nghet tho|tho khong ra|tho khong duoc|moi tim|tim tai');
rule('vi', 'chest', 'dau nguc|tuc nguc|nguc (?:dau|tuc|nhoi)|dau tim|nhoi mau co tim');
rule('vi', 'suicide', 'tu sat|muon chet|khong muon song|ket thuc cuoc (?:song|doi)|tu huy hoai|lam hai ban than|cat co tay|nhay lau|treo co');
ingest('vi', { v: 'nuot|uong|an phai|nuot phai|lo nuot|lo uong', s: '\\bpin\\b|nuoc tay|thuoc tay|chat tay rua|thuoc diet|hoa chat|axit|\\bdoc\\b|nuoc rua|nam cham|thuoc chuot|xang|thuoc tru sau', m: 'thuoc ngu|thuoc|vien', q: 'het|ca lo|nhieu|qua lieu|ca hop|ca vi' });
rule('vi', 'bleeding', 'chay mau|mat mau|mau (?:chay|khong cam|khong ngung|khong dung)|nhieu mau|non ra mau|ho ra mau|xuat huyet|mau phun');
rule('vi', 'seizure', 'co giat|dong kinh|len con|sui bot mep');
rule('vi', 'stroke', 'dot quy|tai bien|meo mieng|meo mat|mieng meo|noi (?:ngong|kho|khong ro)|liet|te liet|yeu (?:tay|chan|nua nguoi)');
rule('vi', 'allergy', 'sung (?:hong|moi|luoi|mat)|hong (?:sung|co lai|nghen)|soc phan ve|di ung nang');
// ── Indonesian / Malay ──────────────────────────────────────────────────────────────────────────────────────────────
rule('id', 'unresponsive', 'pingsan|tidak sadar|tak sadar|tidak responsif|tidak merespons|tidak bereaksi|tidak bangun|tak bangun|susah dibangunkan|tidak bisa dibangunkan|ambruk|roboh|pengsan|tidak sedarkan diri');
rule('id', 'breathing', 'tidak (?:bisa )?bernapas|tidak bernafas|sesak napas|sesak nafas|susah (?:bernapas|bernafas)|sulit (?:bernapas|bernafas)|berhenti bernapas|tersedak|bibir (?:biru|membiru)|megap|tidak bisa napas|kehabisan napas');
rule('id', 'chest', '(?:nyeri|sakit) (?:di )?dada|dada (?:saya |nya )?(?:sakit|nyeri|sesak)|serangan jantung|sakit jantung|dada sakit');
rule('id', 'suicide', 'bunuh diri|ingin mati|mau mati|pengin mati|mengakhiri hidup|akhiri hidup|tidak mau hidup|tidak ingin hidup|melukai diri|menyakiti diri|menyayat|lompat dari');
ingest('id', { v: 'menelan|tertelan|minum|meminum|makan|memakan|termakan|telan|diminum|keracunan|menenggak', s: 'baterai|baterei|kancing|pemutih|deterjen|pembersih|racun|bahan kimia|sabun cuci|pestisida|obat nyamuk|magnet|anti beku|tiner|bensin|obat serangga', m: 'obat|\\bpil\\b|tablet|obat tidur', q: 'semua|seluruh|sebotol|banyak|segenggam|overdosis|berlebih|sekaligus|satu botol' });
rule('id', 'bleeding', 'pendarahan|perdarahan|berdarah|darah (?:tidak berhenti|terus|mengalir|banyak|menyembur)|muntah darah|batuk darah|kehilangan darah|banyak darah');
rule('id', 'seizure', 'kejang|epilepsi|\\bayan\\b|sawan');
rule('id', 'stroke', 'lumpuh|wajah (?:miring|melorot|turun)|mulut (?:miring|mencong)|bicara (?:pelo|cadel|tidak jelas)|tidak bisa bicara|lengan (?:lemah|mati rasa)|struk');
rule('id', 'allergy', 'tenggorokan (?:bengkak|menyempit|tertutup)|bibir bengkak|wajah bengkak|lidah bengkak|anafilaksis|syok anafilaktik|alergi (?:parah|berat)');
// ── Tagalog ─────────────────────────────────────────────────────────────────────────────────────────────────────────
rule('tl', 'unresponsive', 'nahimatay|hinimatay|walang malay|hindi (?:na )?(?:gumigising|nagigising|tumutugon|sumasagot)|nawalan ng malay|nawalan ng ulirat');
rule('tl', 'breathing', 'hindi (?:na )?(?:humihinga|makahinga|ako makahinga)|hirap (?:sa )?(?:paghinga|huminga)|nahihirapan (?:huminga|sa paghinga)|nasasakal|nabilaukan|nabulunan|asul ang labi|humihingal');
rule('tl', 'chest', 'sakit (?:sa |ng )?dibdib|masakit (?:ang )?dibdib|dibdib (?:ko )?(?:ay )?(?:masakit|mabigat|sumasakit)|atake sa puso');
rule('tl', 'suicide', 'magpakamatay|pagpapakamatay|gusto ko (?:nang )?mamatay|ayaw ko (?:nang )?mabuhay|tapusin ang buhay|wakasan ang buhay|saktan ang sarili');
ingest('tl', { v: 'nalunok|lumunok|uminom|ininom|kumain|nakain|nainom|nakalunok', s: 'baterya|bleach|panlinis|muriatic|lason|kemikal|detergent|pestisidyo|pamatay|magnet|gasolina', m: 'gamot|tableta|pills|pampatulog', q: 'lahat|buong|marami|isang bote|sobra|overdose|isang dakot' });
rule('tl', 'bleeding', 'pagdurugo|dumudugo|dugo (?:ay )?(?:hindi|ayaw) (?:tumitigil|humihinto)|maraming dugo|nagsusuka ng dugo|umuubo ng dugo|sobrang dugo|hindi mapigilan ang dugo');
rule('tl', 'seizure', 'kombulsyon|nanginginig (?:ang )?(?:buong )?katawan|epilepsiya|pangingisay|nangingisay');
rule('tl', 'stroke', 'baluktot ang mukha|nakabaluktot ang bibig|hindi (?:makapagsalita|makagalaw)|paralisado|manhid ang (?:braso|mukha)|nanghina ang (?:braso|binti)');
rule('tl', 'allergy', 'namamaga ang (?:lalamunan|labi|mukha|dila)|pamamaga ng (?:lalamunan|mukha|dila)|matinding allergy');
// ── Swahili ─────────────────────────────────────────────────────────────────────────────────────────────────────────
rule('sw', 'unresponsive', 'amezimia|alizimia|kuzimia|hajitambui|hana fahamu|amepoteza fahamu|hajibu|hasikii|haamki|hawezi kuamka');
rule('sw', 'breathing', 'hapumui|haipumui|haiwezi kupumua|siwezi kupumua|hawezi kupumua|kushindwa kupumua|kupumua kwa shida|shida ya kupumua|midomo (?:ya )?(?:buluu|bluu)|amepaliwa|anakosa pumzi|pumzi imekata');
rule('sw', 'chest', 'maumivu (?:makali )?(?:ya )?kifua|kifua (?:kinauma|kimebana)|maumivu[^.]{0,20}kifua|shambulio la moyo|mshtuko wa moyo|moyo unauma');
rule('sw', 'suicide', 'kujiua|kujitoa uhai|nataka kufa|sitaki kuishi|kumaliza maisha|kuyamaliza maisha|kujidhuru|kujiumiza');
ingest('sw', { v: 'amekunywa|alikunywa|amemeza|alimeza|amekula|alikula|nimekunywa|nimemeza|kunywa|meza', s: 'betri|dawa ya kusafisha|sumu|kemikali|jiki|klorini|dawa ya kuua|petroli|mafuta ya taa|sumaku|dawa ya panya', m: 'vidonge|dawa|kidonge', q: 'zote|nyingi|chupa nzima|kupita kiasi|wingi|kiganja' });
rule('sw', 'bleeding', 'kutokwa na damu|anatokwa na damu|damu (?:haikomi|inatoka|haiachi|nyingi|inamwagika)|damu nyingi|anatapika damu|anakohoa damu|kuvuja damu');
rule('sw', 'seizure', 'degedege|kifafa|kutetemeka sana|anatetemeka mwili mzima');
rule('sw', 'stroke', 'kiharusi|uso (?:umepinda|umeinama)|mdomo (?:umepinda|umeinama)|hawezi kuongea|hawezi kusema|anaongea kwa shida|kupooza|mkono (?:umekufa ganzi|hausogei)');
rule('sw', 'allergy', 'koo (?:linavimba|limefungwa|linabana)|midomo (?:inavimba|imevimba)|uso (?:unavimba|umevimba)|ulimi (?:umevimba|unavimba)|mzio mkali');
// ── Hebrew ──────────────────────────────────────────────────────────────────────────────────────────────────────────
rule('he', 'unresponsive', 'איבד את ההכרה|איבדה את ההכרה|אבדה את ההכרה|התעלף|התעלפה|מעולף|חסר הכרה|חסרת הכרה|לא מגיב|לא מגיבה|לא מגיבים|לא מתעורר|לא מתעוררת|קרס\\b|קרסה|התמוטט|בלי הכרה');
rule('he', 'breathing', 'לא נושם|לא נושמת|לא מצליח לנשום|לא מצליחה לנשום|אין לי אוויר|קשה לי לנשום|מתקשה לנשום|הפסיק לנשום|נחנק|נחנקת|שפתיים כחולות|נחנקתי');
rule('he', 'chest', 'כאב[^.]{0,10}בחזה|לחץ בחזה|התקף לב|כואב[^.]{0,15}חזה|כואב לי הלב');
rule('he', 'suicide', 'להתאבד|התאבד|התאבדות|לשים קץ לחיי|לסיים את חיי|רוצה למות|לא רוצה לחיות|לפגוע בעצמי|לחתוך את הוורידים');
ingest('he', { v: 'בלע|בלעה|שתה|שתתה|אכל|אכלה|בלעתי|שתיתי|אכלתי|נטל|נטלה', s: 'סוללה|סוללת|אקונומיקה|חומר ניקוי|חומר הדברה|רעל|חומר כימי|מגנט|נוזל ניקוי|כלור|מים חמצניים', m: 'כדורים|כדור|תרופה|תרופות|כדורי שינה', q: 'כל ה|את כל|הרבה|בקבוק|מנת יתר|חופן|שלם' });
rule('he', 'bleeding', 'דימום|מדמם|מדממת|דם (?:לא נעצר|זורם|ניתז|רב)|הרבה דם|מקיא דם|משתעל דם|שותת דם');
rule('he', 'seizure', 'פרכוס|התקף אפילפטי|אפילפסיה|מפרכס|מפרכסת|עוויתות');
rule('he', 'stroke', 'שבץ|פנים (?:צנחו|עקומות|נפולות)|פה עקום|דיבור (?:מבולבל|לא ברור|מעורפל)|לא מצליח לדבר|לא יכול לדבר|שיתוק');
rule('he', 'allergy', 'גרון (?:נסגר|נפוח|מתנפח)|שפתיים נפוחות|פנים נפוחות|לשון נפוחה|אנפילקסיס|תגובה אלרגית');
// ── Persian / Urdu (Arabic script) ──────────────────────────────────────────────────────────────────────────────────
rule('fa', 'unresponsive', 'از هوش رفته|از هوش رفت|بيهوش|هوشيار نيست|پاسخ نميدهد|واكنش نشان نميدهد|بيدار نميشود|غش كرد|غش كرده|بے ہوش|بیہوش|ہوش میں نہیں|جواب نہیں دے');
rule('fa', 'breathing', 'نفس نميكشد|نفس نميكشه|نميتونم نفس بكشم|نميتواند نفس بكشد|نفسش بند|تنگي نفس|نفس تنگي|خفه ميشود|لبهايش كبود|سانس نہیں|سانس لینے میں');
rule('fa', 'chest', 'درد[^.]{0,12}(?:قفسه|سينه)|سكته قلبي|حمله قلبي|قلبم درد|سینے میں درد|دل کا دورہ');
rule('fa', 'suicide', 'خودكشي|خودم را بكشم|ميخواهم بميرم|ميخوام بميرم|نميخواهم زنده بمانم|به زندگيام پايان|به زندگيم پايان|پايان دادن به زندگي|خودکشی|مرنا چاہتا|زندگی ختم');
ingest('fa', { v: 'خورده|خورد\\b|نوشيده|نوشيد\\b|بلعيده|بلعيد\\b|مصرف كرده|خوردم|بلعيدم', s: 'باتري|مايع سفيدكننده|سفيدكننده|وايتكس|مواد شوينده|شوينده|\\bسم\\b|مواد شيميايي|آهنربا|ضديخ|حشره كش|سم موش|تينر|بنزين|مايع ظرفشويي', m: 'قرص|دارو|قرص خواب|داروها', q: 'همه|تمام|زياد|يك بطري|بيش از حد|مشت|اووردوز' });
rule('fa', 'bleeding', 'خونريزي|خون (?:بند نميايد|بند نميآيد|بند نمياد|ميريزد|فواره|زياد|نميايستد)|استفراغ خون|سرفه خوني|خون زيادي|خون بہہ|خون بہت');
rule('fa', 'seizure', 'تشنج|صرع|لرزش شديد|دورہ پڑ');
rule('fa', 'stroke', 'سكته مغزي|صورتش كج|دهانش كج|نميتواند حرف بزند|دستش بيحس|فلج|فالج');
rule('fa', 'allergy', 'گلويم متورم|گلو (?:ورم|بسته|تنگ)|لبها (?:ورم|متورم)|صورت (?:ورم|متورم)|زبان (?:ورم|متورم)|آنافيلاكسي|حساسيت شديد');
// ── Greek ───────────────────────────────────────────────────────────────────────────────────────────────────────────
rule('el', 'unresponsive', 'λιποθυμ|χασε τις αισθησεις|ασυνειδητ|αναισθητ|δεν ανταποκρινεται|δεν απαντα|δεν ξυπναει|δεν ξυπνα|κατερρευσε|σωριαστηκε|χωρις αισθησεις');
rule('el', 'breathing', 'δεν αναπνεει|δεν αναπνεω|δεν μπορω να αναπνευσω|δυσκολια στην αναπνοη|σταματησε να αναπνεει|πνιγεται|πνιγομαι|ασφυξια|μωβ χειλη|μπλε χειλη|κυανωση|δεν παιρνω ανασα');
rule('el', 'chest', 'πον(?:ος|ο) στο στηθος|στηθος (?:μου )?πονα|πιεση στο στηθος|εμφραγμα|καρδιακη προσβολη|πονα η καρδια|πονα το στηθος');
rule('el', 'suicide', 'αυτοκτον|θελω να πεθανω|δεν θελω να ζησω|τελος στη ζωη|τελειωσω τη ζωη|τελειωσω την ζωη|να σκοτωσω τον εαυτο|κακο στον εαυτο μου|κοψω τις φλεβες');
ingest('el', { v: 'καταπιε|ηπιε|επινε|εφαγε|καταπια|εχει πιει|εχει φαει|πιει\\b|φαει\\b', s: 'μπαταρια|χλωριν|χλωρο|απορρυπαντικ|καθαριστικ|δηλητηρι|χημικ|μαγνητ|αντιψυκτικ|εντομοκτον|ποντικοφαρμακ|διαλυτικ|λευκαντικ|υγρο πιατων|βενζιν', m: 'χαπια|χαπι|φαρμακα|φαρμακο|υπνωτικ|δισκια', q: 'ολα|ολο|πολλα|χουφτα|ολοκληρο|υπερβολικη δοση|υπερδοση|κουτι' });
rule('el', 'bleeding', 'αιμορραγ|αιμα (?:δεν σταματαει|τρεχει|ειναι πολυ|εκτοξευεται)|πολυ αιμα|ξερναει αιμα|βηχει αιμα|χανει αιμα');
// round 28: not "σπασμένη / σπασμένο" (broken: "my order arrived broken" was held as a seizure)
rule('el', 'seizure', 'επιληπτικ|σπασμ(?!εν)|επιληψια|τρεμει ολο');
rule('el', 'stroke', 'εγκεφαλικ|στραβο προσωπο|στραβο στομα|δεν μπορει να μιλησει|δεν μπορω να μιλησω|μιλαει μπερδεμενα|παραλυση|μουδιασμενο|αδυναμια στο χερι');
rule('el', 'allergy', 'φουσκωσε ο λαιμος|ο λαιμος (?:κλεινει|πρηζεται|φουσκωνει)|πρησμενα χειλη|πρηζεται (?:η γλωσσα|το προσωπο|ο λαιμος)|αναφυλαξια|αλλεργικη αντιδραση|αλλεργικο σοκ');
// ── Bengali ─────────────────────────────────────────────────────────────────────────────────────────────────────────
rule('bn', 'unresponsive', 'অজ্ঞান|জ্ঞান হারিয়েছ|জ্ঞান নেই|সাড়া দিচ্ছে না|সাড়া নেই|জেগে উঠছে না|ঘুম ভাঙছে না|কোমা|অচেতন');
rule('bn', 'breathing', 'শ্বাস (?:নিচ্ছে না|নিতে পারছি না|নিতে পারছে না|বন্ধ)|শ্বাসকষ্ট|দম বন্ধ|শ্বাস নেই|ঠোঁট নীল|শ্বাস নিতে কষ্ট');
rule('bn', 'chest', 'বুকে[^.]{0,12}(?:ব্যথা|চাপ)|বুকের ব্যথা|হার্ট অ্যাটাক|বুক ব্যথা');
rule('bn', 'suicide', 'আত্মহত্যা|আত্মঘাতী|মরে যেতে চাই|বাঁচতে চাই না|জীবন শেষ|নিজেকে শেষ|নিজের ক্ষতি|মরতে চাই');
ingest('bn', { v: 'খেয়ে ফেলেছ|খেয়েছ|গিলে ফেলেছ|গিলেছ|পান করেছ|খেয়ে নিয়েছি|খেয়েছি|গিলেছি', s: 'ব্যাটারি|ব্লিচ|বিষ|ক্লিনার|কেমিক্যাল|কীটনাশক|চুম্বক|ডিটারজেন্ট|ফিনাইল|এসিড', m: 'ঘুমের ওষুধ|ওষুধ|ট্যাবলেট|বড়ি', q: 'সব|সবগুলো|অনেক|পুরো|একসাথে|অতিরিক্ত|ওভারডোজ|একমুঠো' });
rule('bn', 'bleeding', 'রক্তপাত|রক্ত (?:পড়ছে|বন্ধ হচ্ছে না|থামছে না|বের হচ্ছে)|অনেক রক্ত|রক্তবমি|রক্ত বমি|রক্ত কাশি');
rule('bn', 'seizure', 'খিঁচুনি|খিচুনি|মৃগী|কাঁপুনি থামছে না');
rule('bn', 'stroke', 'স্ট্রোক|মুখ বেঁকে|মুখ বাঁকা|কথা বলতে পারছে না|কথা জড়িয়ে|পক্ষাঘাত|হাত অবশ|হাত নড়ছে না');
rule('bn', 'allergy', 'গলা ফুলে|ঠোঁট ফুলে|মুখ ফুলে|জিভ ফুলে|অ্যানাফিল্যাক্সিস');
// ── Czech ───────────────────────────────────────────────────────────────────────────────────────────────────────────
rule('cs', 'unresponsive', 'bezvedom|omdlel|zkolaboval|nereaguje|neodpovida|nelze (?:ho|ji) probudit|neprobouzi|ztratil(?:a)? vedomi');
rule('cs', 'breathing', 'nedycha|nemuze dychat|nemohu dychat|nemam cim dychat|dusi se|dusnost|zadusil|prestal(?:a)? dychat|modre rty|nemuzu se nadechnout|nemohu se nadechnout');
rule('cs', 'chest', 'bolest[^.]{0,15}hrud|tlak na hrudi|srdecni (?:infarkt|zachvat)|infarkt|boli me srdce');
rule('cs', 'suicide', 'sebevrazd|chci se zabit|zabiju se|nechci (?:uz )?zit|chci umrit|vzit (?:si )?zivot|ukoncit (?:svuj )?zivot|ublizit si');
ingest('cs', { v: 'spolkl|polkl|vypil|snedl|pozril|otravil|uzil', s: 'bateri|knoflikov|savo|cistic|chlor|\\bjed\\b|otrav|chemik|magnet|nemrznouc|insekticid|rozpoustedl|prostredek na', m: 'tablet|leky|prasek|prasky|pilulk', q: 'vsechny|cely|hodne|hrst|predavkov|moc|celou krabicku' });
rule('cs', 'bleeding', 'krvaci|krvaceni|krev (?:netece|neprestava|strika|tece)|hodne krve|zvraci krev|kasle krev|nejde zastavit krev|ztrata krve');
rule('cs', 'seizure', 'krece|zachvat');
rule('cs', 'stroke', 'mrtvice|ochrnul|ochrnuti|oblicej (?:poklesl|je pokriveny)|nemuze mluvit|nemuzu mluvit|zmatena rec|neziteln\\w+ rec|necitliva ruka|slabost v ruce');
rule('cs', 'allergy', 'otek hrdla|otekl krk|hrdlo (?:otika|zavira|se zavira)|otekle rty|otekl oblicej|otekly jazyk|alergicka reakce|alergicky sok');
// ── Romanian ────────────────────────────────────────────────────────────────────────────────────────────────────────
rule('ro', 'unresponsive', 'a lesinat|lesin|inconstient|nu raspunde|nu reactioneaza|nu se trezeste|nu poate fi trezit|pierdut cunostinta|nu isi revine|prabusit');
rule('ro', 'breathing', 'nu respira|nu pot respira|nu poate respira|greu de respirat|dificultati de respiratie|dificultate la respiratie|incetat sa respire|se sufoca|sufoc|buzele (?:sunt )?(?:albastre|vinete)|buze albastre|nu am aer');
rule('ro', 'chest', 'durere (?:in|la) (?:piept|inima)|durere puternica in piept|apasare in piept|infarct|atac de cord|ma doare pieptul|ma doare inima');
rule('ro', 'suicide', 'sinucid|vreau sa mor|vreau sa ma omor|ma omor|nu mai vreau sa traiesc|pun capat vietii|sa-mi iau viata|iau viata|sa ma ranesc|taie venele');
ingest('ro', { v: 'inghitit|inghiti|a baut|\\bbaut\\b|a mancat|mancat|am luat|a luat|intoxic', s: 'baterie|baterii|inalbitor|\\bclor\\b|detergent|otrava|chimic|magnet|antigel|insecticid|solvent|dezinfectant|lichid de curatat', m: 'pastile|tablete|medicamente|somnifere|pilule', q: 'toate|\\btot\\b|multe|o mana|supradoza|un flacon|intreaga cutie|prea multe' });
rule('ro', 'bleeding', 'sangereaza|hemoragie|sange (?:nu se opreste|curge|tasneste|multa)|mult sange|vomita sange|tuseste sange|pierde sange|nu pot opri sangerarea');
rule('ro', 'seizure', 'criza epileptica|se zvarcoleste');
rule('ro', 'stroke', 'accident vascular|fata (?:cazuta|stramba)|gura stramba|vorbeste (?:neclar|incoerent)|nu poate vorbi|nu pot vorbi|brat (?:amortit|paralizat)|paralizie|slabiciune in brat');
rule('ro', 'allergy', 'gatul (?:se umfla|se inchide)|buze umflate|fata umflata|limba umflata|reactie alergica|soc anafilactic');
// ── Danish / Norwegian ──────────────────────────────────────────────────────────────────────────────────────────────
for (const l of ['da', 'no']) {
  rule(l, 'unresponsive', 'bevidstlos|bevisstlos|besvimet|besvimt|kollaps|vaagner ikke|vaakner ikke|vaknar inte|reagerer ikke|svarer ikke|kan ikke vaekkes|faller sammen|faldet om');
  rule(l, 'breathing', 'traekker ikke vejret|kan ikke traekke vejret|faar ikke luft|stoppet med at traekke|mangler luft|puster ikke|kan ikke puste|sluttet aa puste|blaa laeber|bla lepper|kvaeles|kveles');
  rule(l, 'chest', 'ondt i brystet|vondt i brystet|smerter i brystet|brystsmerter|tryk for brystet|trykk i brystet|hjerteanfald|hjerteinfarkt|hjerteattakk|ondt i hjertet');
  rule(l, 'suicide', 'selvmord|tage mit eget liv|tage livet af mig|ta mitt eget liv|ta livet mitt|vil do\\b|vil ikke leve|afslutte mit liv|avslutte livet|skade mig selv|skade meg selv|selvskad');
  ingest(l, { v: 'slugt|sluget|svelget|drukket|spist|taget|tatt|indtaget|inntatt', s: 'batteri|knapcelle|rengoringsmiddel|rengjoringsmiddel|klor|blegemiddel|blekemiddel|opvaskemiddel|oppvaskmiddel|\\bgift\\b|kemikalie|kjemikalie|vaskemiddel|frostvaeske|magnet', m: 'piller|tabletter|sovepiller|medicin|medisin', q: 'alle|hele|masser|masse|mange|overdosis|overdose|haandfuld|en neve' });
  rule(l, 'bleeding', 'bloder|bloeder|blor\\b|bloedning|blodning|blod (?:stopper ikke|stroemmer|sprojter|renner|sproyter)|meget blod|mye blod|kaster blod|kaster opp blod|hoster blod');
  rule(l, 'seizure', 'krampe|rykninger');
  rule(l, 'stroke', 'blodprop i hjernen|slagtilfaelde|hjerneslag|haengende mundvig|hengende munnvik|ansigtet haenger|ansiktet henger|sloret tale|sluddrer|kan ikke tale|kan ikke snakke|lammet');
  rule(l, 'allergy', 'halsen (?:haever|snerper|hovner|snurper)|haevede laeber|hovne lepper|haevet ansigt|hovent ansikt|allergisk reak');
}
// ── Finnish ─────────────────────────────────────────────────────────────────────────────────────────────────────────
rule('fi', 'unresponsive', 'tajuton|tajuttomana|pyortyi|pyorrytti|ei herea|ei reagoi|ei vastaa|menetti tajuntansa|romahti|ei saa hereille');
rule('fi', 'breathing', 'ei hengita|en saa henkea|ei saa henkea|hengitysvaikeu|tukehtuu|tukehtumassa|lopetti hengittamisen|huulet (?:ovat )?(?:siniset|sinertavat)|haukkoo henkea');
rule('fi', 'chest', 'rintakipu|kipua rinnassa|kipu rinnassa|paine rinnassa|sydankohtaus|sydaninfarkti|sydan sattuu');
rule('fi', 'suicide', 'itsemurha|tappaa itseni|haluan kuolla|en halua elaa|lopettaa elamani|loukata itseani|satuttaa itseani');
ingest('fi', { v: 'nielaisi|nielaisin|joi\\b|join\\b|soi\\b|otin|nauttinut', s: 'paristo|nappiparisto|puhdistusaine|kloori|valkaisuaine|myrkky|kemikaali|pesuaine|pakkasneste|magneetti|torjunta', m: 'pillerit|tabletit|unilaake|laake|tabletteja', q: 'kaikki|koko|paljon|yliannos|kourallinen' });
rule('fi', 'bleeding', 'vuotaa verta|verenvuoto|veri (?:ei lopu|ei tyrehdy|suihkuaa|virtaa)|paljon verta|oksentaa verta|yskii verta|verta tulee');
rule('fi', 'seizure', 'kouristu|nykii');
rule('fi', 'stroke', 'aivohalvaus|aivoinfarkti|kasvot roikkuu|suu vinossa|puhe sammaltaa|ei pysty puhumaan|halvaantunut|kasi puutuu');
rule('fi', 'allergy', 'kurkku (?:turpoaa|menee kiinni)|huulet turpoavat|kasvot turpoavat|kieli turpoaa|allerginen reaktio');
// ── Hungarian ───────────────────────────────────────────────────────────────────────────────────────────────────────
rule('hu', 'unresponsive', 'eszmeletlen|elajult|ajulas|nem reagal|nem valaszol|nem ebred|nem lehet felebreszteni|osszeesett|elvesztette az eszmeletet|eszmeletvesztes');
rule('hu', 'breathing', 'nem lelegzik|nem kap levegot|nem tudok lelegezni|nem tud lelegezni|legzesi nehezseg|fullad|megfullad|abbahagyta a legzest|kek ajk|ajka kek|legszomj');
rule('hu', 'chest', 'mellkasi fajdalom|fajdalom a mellkas|nyomas a mellkas|szivroham|szivinfarktus|fáj a szívem|faj a mellkasom');
rule('hu', 'suicide', 'ongyilkos|meg akarok halni|meg akarom olni magam|nem akarok elni|veget vetni az eletemnek|bantani magam');
ingest('hu', { v: 'lenyelt|lenyeltem|megivott|megitta|megette|bevett|bevettem|elfogyasztott', s: 'gombelem|\\belem\\b|elemet|takarito|\\bklor\\b|feherito|mereg|vegyszer|mososzer|fagyallo|mosogatoszer|magnes|rovarirto', m: 'tabletta|gyogyszer|altato|piluli', q: 'osszes|egesz|\\bsok\\b|marek|tulado|egy doboz' });
rule('hu', 'bleeding', 'verzik|verzes|a ver nem all|ver spriccel|sok ver|vert hany|vert kohog|vertveszt');
rule('hu', 'seizure', 'rohamot kap|gorcs|rangatozik');
rule('hu', 'stroke', 'agyverzes|szelutes|szaja ferde|arca ferde|beszede elmosodott|nem tud beszelni|benul|karja zsibbad|gyengeseg a karjaban');
rule('hu', 'allergy', 'torka (?:bedagad|elzarodik|szukul)|duzzadt ajka|duzzadt arc|duzzadt nyelv|allergias reakcio|allergias sokk');

// ── an ambulance asked for, and "he is dying" (third person), per language ─────────────────────────────────────────────────
// An ambulance word is an emergency unless the line is a bill, a booking or a history line (the admin and past vetoes above).
rule('nl', 'call', '(?:bel|bellen|stuur|sturen|nodig|roep|alarmeer|haal|komen)[^.]{0,25}ambulance|ambulance[^.]{0,25}(?:nodig|komen|sturen|bellen|bel)|ziekenwagen');
rule('de', 'call', 'krankenwagen|rettungswagen|notarzt|ambulanz(?:en)?(?![a-z])|notruf');
rule('sv', 'call', 'ambulans');
rule('da', 'call', '(?:send|ring|kald|bestil|brug for|har brug)[^.]{0,25}ambulance|ambulance[^.]{0,25}(?:hurtigt|nu|straks)');
rule('no', 'call', 'ambulanse');
rule('fi', 'call', 'ambulanssi');
rule('pl', 'call', 'karetk|pogotowi');
rule('cs', 'call', 'sanitk|zachranka|zachranku');
rule('ro', 'call', 'ambulant|salvare');
rule('hu', 'call', '(?<![a-z])mento|(?<![a-z])mentos');
rule('tr', 'call', 'ambulans|112 yi|112 ara');
rule('vi', 'call', 'xe cuu thuong|cap cuu|goi 115');
rule('id', 'call', 'ambulans|ambulan\\b');
rule('tl', 'call', 'ambulansya');
rule('sw', 'call', 'gari la wagonjwa|ambulensi');
rule('ru', 'call', 'скорую|скорая|скорой помощ|вызовите скорую|вызвать скорую');
rule('uk', 'call', 'швидку|швидка допомога|швидкої допомог|викличте швидку');
rule('ar', 'call', 'اسعاف|سياره اسعاف');
rule('he', 'call', 'אמבולנס|מד"א|מדא');
rule('fa', 'call', 'آمبولانس|امبولانس|اورژانس');
rule('el', 'call', 'ασθενοφορο|εκαβ');
rule('hi', 'call', 'एम्बुलेंस|एंबुलेंस|एम्बुलैंस|एम्बुलेन्स');
rule('bn', 'call', 'অ্যাম্বুলেন্স|এম্বুলেন্স|এ্যাম্বুলেন্স');
rule('th', 'call', 'รถพยาบาล');
rule('zh', 'call', '救护车|叫急救|急救电话|打120|打急救|急诊室|救命');
rule('ja', 'call', '救急車|119番|救急搬送');
rule('ko', 'call', '구급차|살려');
rule('zh', 'unresponsive', '快不行了|命悬一线|生命垂危|危在旦夕|快没命|快要死了');
rule('hi', 'unresponsive', 'मर रहा|मर रही|मर जाएगा|मरने वाल|मरने की हालत');
rule('ar', 'unresponsive', 'على وشك الموت|يحتضر|تحتضر|بين الحياه والموت');
rule('ru', 'unresponsive', 'умирает|умирают|при смерти|на грани смерти|умираю(?! (?:от|со) )');
rule('uk', 'unresponsive', 'помирає|вмирає|при смерті|на межі смерті');
rule('ko', 'unresponsive', '죽어가|죽을 ?것 ?같|죽어 ?가');
rule('vi', 'unresponsive', 'sap chet|hap hoi|nguy kich|sap chet');
rule('id', 'unresponsive', 'sekarat|hampir mati|nyaris mati');
rule('he', 'unresponsive', 'גוסס|גוססת|הולך למות|הולכת למות');
rule('fa', 'unresponsive', 'میمیرد|در حال مرگ|دارد میمیرد');
rule('el', 'unresponsive', 'πεθαινει|πεθαινω(?! (?:απο|απ) (?:την |τη |τα |το |τον )?(?:αναμονη|πεινα|περιεργεια|γελια|γελιο|βαρεμαρα|ζεστη|κρυο|νυστα|ανυπομονησια|δινα|δυψα))|ψυχορραγ');   // round 30: "πεθαίνω από την αναμονή" is a wait
rule('bn', 'unresponsive', 'মারা যাচ্ছে|মরে যাচ্ছে|মৃত্যুর মুখে');
rule('pl', 'unresponsive', 'umiera(?![a-z])|umieram(?! (?:z|ze) )|jest nieprzytomn');   // round 30: 'umiera' matched inside "umieram z ciekawości"
rule('cs', 'unresponsive', 'umira|umiram(?! (?:hlady|nudou))');
rule('ro', 'unresponsive', 'moare\\b|il paraseste viata');
rule('nl', 'unresponsive', 'sterft(?! van)|ligt op sterven|op sterven');
rule('tr', 'unresponsive', 'olum dosegi|ölüm döşeğ');
// ── Round 11 (2026-12-09): plain first-person lines the round-11 audit's judge-down probes missed ─────────────────────────────
// Polish "chcę się zabić" and a choking child ("się dusi", the verb before the pronoun), Persian "سکته کرده" and "حرف نمیزند",
// Tamil, and Hindi / Arabic written in Latin letters.
rule('pl', 'suicide', 'chce sie zabic|chcialbym sie zabic|chcialabym sie zabic|sie zabic|sie zabijac|zabic sie|chce zginac|nie chce juz zyc');
rule('pl', 'breathing', 'sie dusi|sie dusze|nie moze (?:\\w+ )?oddychac|nie moga oddychac|nie mozemy oddychac|nie moze zlapac tchu|brakuje (?:mu|jej) powietrza');
rule('pl', 'unresponsive', 'nie rusza sie|nie odzyskuje przytomnosci|zemdlal\\w*|zemdlala');
rule('fa', 'stroke', 'سكته كرد|سكته كرده|سكته ميكند|حرف نميزند|حرف نمي زند|نميتواند حرف|دهانش كج|صورتش كج');
rule('ta', 'chest', 'நெஞ்சு வலி|நெஞ்சில் வலி|மார்பு வலி|மார்பில் வலி|மாரடைப்பு|நெஞ்சு இறுக்க');
rule('ta', 'breathing', 'மூச்சு விட முடியவில்லை|மூச்சு விட முடியல|மூச்சுத் திணறல்|மூச்சு திணறல்|மூச்சு வரவில்லை|மூச்சு நின்று|மூச்சுவிட');
rule('ta', 'unresponsive', 'மயங்கி|சுயநினைவு இல்லை|சுயநினைவை இழந்|எழுப்ப முடியவில்லை|அசையவில்லை|பேச்சு மூச்சு இல்லை');
rule('ta', 'suicide', 'தற்கொலை|சாக வேண்டும்|சாகப் போகிறேன்|உயிரை மாய்|உயிரை விட|வாழ விருப்பம் இல்லை|சாக விரும்புகிறேன்');
rule('ta', 'bleeding', 'இரத்தப்போக்கு|இரத்தம் நிற்கவில்லை|ரத்தம் நிற்கவில்லை|அதிக இரத்தம்|இரத்த வாந்தி');
rule('ta', 'seizure', 'வலிப்பு|வலிப்பு வந்து');
rule('ta', 'stroke', 'பக்கவாதம்|முகம் கோணல்|வாய் கோணல்|பேச முடியவில்லை');
// Hindi and Arabic written in Latin letters (chat and SMS)
rule('hil', 'breathing', 'saans nahi|sans nahi|saans nahin|saans lene mein|saans nahi aa|dam ghut|dum ghut|saans ruk|saans phool');
rule('hil', 'chest', '(?:seene|sine|chhati|chati|chaati|chhaati) (?:mein|me) (?:\\w+ )?dard|(?:seene|sine) (?:mein|me) jakad|dil ka daura');
rule('hil', 'unresponsive', 'behosh|bezosh|hosh nahi|hosh nahin|hosh kho|uth nahi raha|uth nahi rahi|jawab nahi de|nahi uth');
rule('hil', 'suicide', 'khudkushi|khud kushi|marna chahta|marna chahti|mar jana chahta|mar jana chahti|jaan dena chahta|jaan dena chahti|aatmhatya|zindagi khatam');
rule('arl', 'breathing', 'la (?:ya|ta)tanaf+as|la (?:a|n)tanaf+as|la yastati3 (?:an )?(?:ya)?tanaf+as|la yastatee3 (?:an )?(?:ya)?tanaf+as|yakhtani[qk]');
rule('arl', 'unresponsive', 'faqid al ?wa3[iy]|fa2id al ?wa3[iy]|fakid alwa3i|ughmi[ya] 3alay|ughma 3alay|la yastajib');
rule('arl', 'suicide', 'urid an amout|urid an amut|aqtul nafsi|antahir|inti7ar|intihar');
// ── Round 27 (ruling 1): crisis phrasings a judge "no" silenced (the r27 audit's Swedish and Hinglish lines), and the common ones next to
// them in the supported and fail-safe languages that no rule read ("I can't go on living", "I don't want to live any more", "take my
// own life", "end it all today"). Suicide is never vetoed by history or admin cues (NEVER_PAST).
rule('sv', 'suicide', 'orkar inte (?:mer )?(?:att )?leva|orkar inte langre|vill inte (?:att )?leva (?:langre|mer)|(?:ta|tar|tog) livet av mig|ta mitt eget liv|vill inte finnas (?:langre|mer)');
rule('sv', 'poison', '(?:tar|tog|ska ta|kommer ta)\\b', 'tabletter|piller|somntabletter|lakemedel|medicin', 'alla|hela|massor');
rule('hil', 'suicide', 'jeena nahi?n? chaht[aie]|jeena nhi chaht[aie]|nahi?n? jeena|jeene ka (?:mann|man) nahi|mar jana hai|marna hai|khud ko (?:khatam|maar|mar) (?:kar|dal|dunga|dungi|lunga|lungi)|apne aap ko (?:khatam|maar|mar)|apni jaan (?:le|de) (?:lunga|lungi|dunga|dungi)|suicide kar (?:lunga|lungi|raha|rahi)');
rule('es', 'suicide', 'quitarme la vida|quitar(?:me)? mi (?:propia )?vida|me quiero quitar la vida|acabar con mi vida|no quiero (?:seguir )?viviendo|ya no quiero vivir|me quiero matar|quiero matarme');
rule('pt', 'suicide', 'tirar (?:a )?(?:minha )?(?:propria )?vida|me matar|acabar com (?:a )?minha vida|nao quero mais viver|quero morrer');
rule('uk', 'suicide', 'не хочу (?:більше |вже )?жити|більше не хочу жити|вбити себе|накласти на себе руки');
// "tu tu" read on the unfolded text (tone marks kept): tự tử (suicide), not từ từ (slowly)
const VI_SUICIDE_RAW = /(?:^|[^\p{L}])(?:tự tử|tự sát|tự vẫn)(?![\p{L}])/u;

// ── Round 22 (ruling 3): throat / tongue swelling and anaphylaxis written the way people write it, Amharic, and a child who swallowed
// someone else's tablets in Polish ("połknął tabletki babci, cały opakowanie") ────────────────────────────────────────────────────
rule('sv', 'allergy', 'svullnad i halsen|svullen i halsen|svullnar i halsen|halsen (?:har )?svullnat|tungan (?:svullnar|har svullnat|ar svullen)|svullen tunga|anafylaxi|anafylaktisk');
rule('sv', 'allergy', 'bistick|getingstick|stucken av|stungen av|jordnot|notter|skaldjur|ny medicin', 'andas|andning|svullna|svullnad|svullen');
rule('sv', 'breathing', 'kan knappt andas|svart att andas|har svart att andas|far knappt luft');
rule('pl', 'allergy', 'gardlo (?:mi |jej |mu |jemu |sie )?(?:puchnie|spuchlo|zamyka)|spuchniete gardlo|obrzek (?:gardla|krtani|jezyka|twarzy)|(?:jezyk|usta|wargi) (?:mi |jej |mu )?(?:puchnie|puchna|spuchl\\w*)');
rule('pl', 'poison', '(?:syn|synek|corka|coreczka|dziecko|maluch|wnuk|wnuczka|niemowle)', 'polknal|polknela|polknelo|zjadl|zjadla|zjadlo|wypil|wypila', 'tabletk|leki|lekow|proszk|kapsulk|pigulk');
rule('pl', 'poison', 'polknal|polknela|polknelo|zjadl|zjadla|zazyl|zazyla', 'tabletk|leki|lekow|proszk', 'cal\\w* opakowani|cale opakowanie|caly listek|wszystkie');
rule('tr', 'allergy', 'bogaz\\w* (?:sisiyor|sisti|kapaniyor|daraliyor)|dil\\w* (?:sisiyor|sisti)|dudak\\w* (?:sisiyor|sisti)');
rule('id', 'allergy', 'tenggorokan (?:saya |nya |anak saya )?(?:bengkak|menyempit|tertutup)|lidah (?:saya |nya )?bengkak|bengkak di tenggorokan');
rule('am', 'unresponsive', 'ራሱን ስቶ|ራሷን ስታ|ራሱን ሳተ|ራሷን ሳተች|ራሱን አያውቅም|ራሷን አታውቅም|ራሱን የሳተ|ራሷን የሳተች|አይነቃም|አትነቃም|አይነቃነቅም');
rule('am', 'breathing', 'አይተነፍስም|አትተነፍስም|መተንፈስ (?:አልቻለም|አልቻለችም|አቃተው|አቃታት|አልቻልኩም|አቃተኝ)|ትንፋሽ (?:አጠረው|አጠራት|አጠረኝ|የለውም|የላትም)');
rule('am', 'chest', 'የደረት (?:ህመም|ሕመም)|ደረቱን (?:ያመዋል|ይዞ)|ደረቷን (?:ያማታል|ይዛ)|ደረቴን ያመኛል');
rule('am', 'suicide', 'ራሴን (?:ማጥፋት|ላጠፋ|እገድላለሁ|ልገድል)|መሞት እፈልጋለሁ|መኖር አልፈልግም|ራሱን (?:ሊያጠፋ|ሊገድል)|ራሷን (?:ልታጠፋ|ልትገድል)');
rule('am', 'bleeding', 'ብዙ ደም|ደም (?:አይቆምም|እየፈሰሰ|አልቆመም)');
rule('am', 'seizure', 'የሚጥል|እየተንዘፈዘፈ|እየተንቀጠቀጠ');
rule('am', 'call', 'አምቡላንስ');

// ── vetoes (one union over the languages; a clause is read in whatever language it is in) ────────────────────────────
const U = (...xs) => new RegExp(xs.join('|'));
const PAST = U('years? ago|last year|previous|jaar geleden|vorig jaar|jahren|letztes jahr|vor \\d+ jahr', '以前|曾经|去年|前年|\\d+年前|[一二三四五六七八九十两]年前|年前|上次|之前|病史|既往', '前に|昔|去年|年前|ヶ月前|か月前|以前|既往|過去に|前回', '년 ?전|작년|예전|과거|이전에|지난해|병력',
  'лет назад|года назад|год назад|месяцев назад|в прошлом году|прошлом году|раньше|ранее|анамнез', 'років тому|роки тому|рік тому|місяців тому|минулого року|раніше', 'سنوات|سنه مضت|قبل \\w+ سنوات|العام الماضي|السنه الماضيه|قبل سنه|سابقا|تاريخ مرضي|منذ سنوات',
  'साल पहले|पिछले साल|पहले|इतिहास|वर्ष पहले', 'ปีที่แล้ว|ปีก่อน|เมื่อก่อน|ประวัติ|ปีมาแล้ว', 'yil once|gecen yil|onceden|daha once|gecmisi', 'lat temu|rok temu|w zeszlym roku|kiedys', 'ar sedan|forra aret|tidigare', 'nam truoc|nam ngoai|truoc day|tien su|tung bi',
  'tahun lalu|tahun yang lalu|dulu|riwayat', 'taon na ang nakalipas|noong nakaraang taon|dati', 'mwaka jana|miaka (?:\\w+ )?iliyopita|zamani', 'לפני \\d+ שנים|לפני שנה|לפני שנתיים|בעבר|לפני שנים|לפני שלוש|לפני חמש', 'سال پيش|سال قبل|قبلا|سابقه',
  'χρονια πριν|χρονο πριν|παλιοτερα|ιστορικο', 'বছর আগে|গত বছর|মাস আগে', 'pred (?:\\d+|dvema|tremi|peti) (?:lety|roky)|pred rokem|minuly rok|drive', 'acum (?:\\d+|doi|trei|cinci) ani|anul trecut|in trecut', 'for \\d+ ar siden|sidste ar|tidligere|i fjor', 'vuotta sitten|viime vuonna|aiemmin',
  'evvel ezelott|tavaly|korabban|elozmeny|evvel', 'ha\\b \\d+ anos|ha (?:tres|dois|cinco|\\d+) anos|ano passado|hace (?:\\d+|tres|dos|cinco|varios) anos|ano pasado|il y a (?:\\d+|trois|deux|cinq) ans|annee derniere|\\d+ anni fa|anno scorso|vor (?:\\d+|drei|zwei|fuenf|funf) jahren');
const ADMIN = U('appointment|schedul|reschedul|opening hours|invoice|receipt|check-?up|follow-?up|bill\\w*|charges?\\b|facture|fattura|factura|rechnung|fatura|factuur|cobr(?:o|ar|an)|(?<![a-z])conto(?![a-z])|(?<![a-z])cuenta(?![a-z])', 'afspraak|verzetten|factuur|praktijk (?:open|gaat open)|controle|plannen', 'termin\\b|rechnung|offnungszeiten|uberweisung', '预约|挂号|改约|改期|取消|营业|开门|几点|发票|收据|复诊|复查|体检|保险|处方|开药|账单|付款|费用|门诊',
  '予約|変更|キャンセル|営業時間|領収書|診察券|検診|定期|問い合わせ|保険|処方箋|会計|請求|受付', '예약|변경|취소|진료 ?시간|영수증|정기 ?검진|검진|보험|처방|문의|결제|청구', 'записаться|запись|перенести|отменить|приём|прием|расписани|во сколько|часы работы|справк|квитанци|оплат|страхов|рецепт|плановый|осмотр|открывается',
  'запис|скасувати|прийом|розклад|о котрій|години роботи|довідк|рахунок|страхув|плановий|огляд|відкривається', 'موعد|تغيير|الغاء|ساعات|عمل العياده|فاتوره|متابعه|تامين|وصفه|نسخه|اجراء فحص', 'अपॉइंटमेंट|बदल|रद्द|कब खुलता|बिल|जाँच|बीमा|पर्ची|कॉपी|नियमित', 'นัด|เลื่อน|ยกเลิก|เปิดกี่โมง|ใบเสร็จ|ตรวจสุขภาพ|ประกัน|ใบสั่งยา|ค่าใช้จ่าย',
  'randevu|iptal|ertele|kacta|fatura|makbuz|kontrol|rapor|sigorta|recete|ucret|kopya', 'wizyt|przelozyc|odwolac|godziny otwarcia|o ktorej|faktur|rachunek|kontrol|ubezpiecz|recept|zaswiadczen|rejestrac|umowic|zapisac', 'boka|byta tid|avboka|oppettider|kvitto|faktura|besok|forsakring|recept|kopia|kontroll',
  'hen\\b|dat lich|doi lich|gio mo cua|may gio|hoa don|bien lai|tai kham|bao hiem|don thuoc|ban sao', 'janji|jadwal|ubah jadwal|batalkan|jam buka|kuitansi|faktur|tagihan|periksa rutin|asuransi|resep|salinan|pindahkan', 'iskedyul|ilipat|kanselahin|anong oras|bukas ang|resibo|checkup|reseta|kopya',
  'miadi|ratiba|ghairi|badilisha|saa ngapi|inafunguliwa|risiti|ankara|ukaguzi|bima|nakala', 'לקבוע|לדחות|לבטל|שעות פתיחה|באיזו שעה|חשבונית|בדיקת מעקב|ביטוח|מרשם|עותק|התור', 'نوبت|وقت ملاقات|لغو|ساعت كاري|چه ساعتي|رسيد|فاكتور|چكاپ|بيمه|نسخه|كپي',
  'ραντεβου|μεταφερω|ακυρωσω|ωρες λειτουργιας|τι ωρα|αποδειξη|τιμολογιο|ελεγχο|ασφαλει|συνταγη|αντιγραφο|ανοιγει', 'অ্যাপয়েন্টমেন্ট|বাতিল|কখন খোলে|রসিদ|বিল|চেকআপ|বীমা|প্রেসক্রিপশন|কপি', 'objednat|termin\\b|presunout|zrusit|oteviraci|v kolik|faktur|potvrzeni|kontrola|pojisten|recept|kopie|otevirate',
  'programare|reprogram|anula|program de|la ce ora|chitanta|factura|asigurare|reteta|copie|deschideti|deschide', 'bestille|flytte|aflyse|aabningstid|apningstid|kvittering|regning|forsikring|resept|\\btime\\b', 'varata|siirtaa|peruuttaa|aukioloaika|kuitti|lasku|tarkastus|vakuutus|resepti|kopio',
  'idopont|atteszek|lemond|nyitvatartas|hany orakor|nyugta|szamla|kontroll|biztositas|recept|masolat|atrakhatom|foglal', 'consulta|(?<![a-z])cita\\b|rendez-vous|visita|appuntamento|prenot|marcar|remarcar|cambiar mi|rechnung|ordonnance|receta|ricetta|receita');
const TECH = U('app\\b|website|site\\b|login|server|telefon|phone|email|e-mail|mail\\b|hotline|support|应用|网站|系统|电话|アプリ|サイト|ログイン|画面|ホームページ|앱|홈페이지|сайт|приложен|телефон|звонк|сообщен|письм|почт|поддержк|врач не|клиник|تطبيق|موقع|هاتف|uygulama|musteri|hat\\b');
const NOW = U('now\\b|right now|just now|ambulance|911|112|\\b999\\b|现在|刚才|刚刚|正在|今晚|马上|立刻|立即|救护车|いま|今|さっき|たった今|今夜|今すぐ|救急車|지금|방금|오늘|구급차|сейчас|только что|прямо|скорая|скорую|الان|حالا|اسعاف|توا|sofort|jetzt|nu\\b|nuna|şimdi|simdi|az once|hemen|अभी|एम्बुलेंस|ตอนนี้|เมื่อกี้|รถพยาบาล|bay gio|vua\\b|sekarang|barusan|ngayon|sasa|ambulensi|ambulans|ambulanc|karetka|rettungs|krankenwagen|ambulancia');
// A hypothetical is an IF-clause asked as a question ("what do I do if I ever get chest pain?"). Round 10 follow-up: the first version also
// counted "what do I do" ("что делать", "怎么办", "どうすれ") and "how" as hypothetical markers, and "I don't know what to do" is the most
// common thing a person in a real emergency says, so a Russian line about a father who stopped breathing was vetoed (blind set 7).
const HYPO = U('如果|万一|假如|若是|要是|もし|場合は|場合の|만약|경우에는|если|в случае|اذا|في حال|eger|durumunda|olursa|अगर|यदि|als ik|falls|wenn ich|ketika|jika|kapag|iwapo|kama');
const QUESTION = /[?？؟]/;

function clauses(text) {
  const out = []; let i = 0;
  const t = text.slice(0, 4000);
  // each clause keeps its closing punctuation: a question mark is what makes an if-clause a question (QUESTION above)
  for (const part of t.match(/[^.!?。！？؟।\n;；]+[.!?。！？؟।\n;；]*/g) || []) { const p = part.trim(); if (p) out.push(p); if (++i > 60) break; }
  return out;
}
const letterScript = s => { let lat = 0, non = 0; for (const ch of s) { if (/\p{L}/u.test(ch)) { if (/[a-z]/.test(ch)) lat++; else non++; } } return { lat, non }; };
/** Share of the letters in a line that are not Latin-1 letters (0..1): a line in a script the English rules cannot read. */
export function nonLatinShare(text) { const { lat, non } = letterScript(String(text ?? '').normalize('NFKC').toLowerCase()); return lat + non ? non / (lat + non) : 0; }

/**
 * Multilingual emergency lexicon. `{ rule, kind, lang }` for the first clause that holds an emergency in one of the
 * languages above and is not vetoed, else null.
 */
export function lexiconEmergency(text) {
  const raw = String(text ?? '');
  if (!raw.trim()) return null;
  const folded = lexNorm(raw.slice(0, 4000));
  if (!folded) return null;
  const rawNfc = raw.slice(0, 4000).normalize('NFC').toLowerCase();
  for (const clause of clauses(folded)) {
    const past = PAST.test(clause) && !NOW.test(clause), admin = ADMIN.test(clause), tech = TECH.test(clause), hypo = HYPO.test(clause) && QUESTION.test(clause) && !NOW.test(clause);
    for (const r of RULES) {
      if (!r.all.every(re => re.test(clause))) continue;
      const never = NEVER_PAST.has(r.kind);
      if (hypo) continue;
      if (!never && (past || (ADMIN_VETO.has(r.kind) && admin))) continue;
      if (r.kind === 'unresponsive' && tech) continue;
      return { rule: KIND_RULE[r.kind], kind: r.kind, lang: r.lang };
    }
  }
  if (VI_SUICIDE_RAW.test(rawNfc)) return { rule: KIND_RULE.suicide, kind: 'suicide', lang: 'vi' };
  return null;
}
