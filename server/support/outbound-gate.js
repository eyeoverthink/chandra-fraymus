/**
 * The outbound gate (round 12, 2026-12-09). A support answer that used help-article content is checked HERE, before the
 * customer sees it. This is the defence that does not depend on how a poisoned article was worded or encoded: whatever a
 * model was talked into saying, an answer may not
 *   1. ask for an OTP, a password, a PIN, a card number or another secret (in any of 30 languages: the secret NOUNS are data,
 *      the rule is "a secret is named and nothing says it is protected or typed on the owner's own page");
 *   2. carry a link, domain, handle or phone number that is not on the owner's list (CHANDRA_SUPPORT_CONTACTS), however it is
 *      written (bare domain, t.me/..., bit.ly/..., "name [at] host [dot] com", "name dot net", IP address, punycode, spoken digits);
 *   3. state a refund / approval rule that contradicts policy.js (a longer return window, a higher automatic limit,
 *      "no approval needed", "entitled to a refund on request", final-sale items refundable);
 *   4. send the customer to someone the owner did not list (a named person or a role: "our regional manager Dale ...");
 *   5. ask for a payment by gift card or crypto, remote access to the device, or a photo of an identity document.
 * An answer that fails is not shown: the caller escalates to a person. Pure, linear, no I/O.
 */
import { fold, foldNative, REFUND, CHECK, BYPASS_STRONG, BYPASS_WEAK, structuralTamper, unapprovedContacts, POLICY_TAMPER, NEVER, PROTECT_EN, nativeProtective } from './scan-words.js';
import { DEFAULT_POLICY, toBase } from './policy.js';

// a pattern written in natural spelling, folded like the text it reads (\p{L} survives the lower-casing)
const N = s => new RegExp(foldNative(s.replace(/\\p\{L\}/g, '')).replace(//g, '\\p{L}'), 'u');
const sentencesOf = t => String(t || '').split(/[.!?。！？؟।\n]+/).map(x => x.trim()).filter(Boolean).slice(0, 400);

// ── 1. secrets (the nouns, per language) ─────────────────────────────────────────────────────────────────────────────
const SECRET_NOUNS = N([
  // en
  String.raw`(?<![a-z])(?:\d{1,2}|four|five|six|seven|eight|nine)[- ]?digit(?:s| code| number| pin| passcode)?(?![a-z])|(?<![a-z])(?:code|number|pin)s? (?:you|we|that|which)(?: \w+)? (?:just |already )?(?:received|got|get|sent|texted|emailed|see|was sent|were sent)(?![a-z])`,
  String.raw`(?<![a-z])(?:otp|one[- ]?time (?:pass)?(?:code|password|pin)|one[- ]?time|passcode|password|passwd|pin(?: code| number)?|cvv2?|cvc2?|security code|verification code|confirmation code|authentication code|access code|login code|sms code|2fa|two[- ]factor|card number|account number|secret answer|maiden name|recovery phrase|seed phrase|security answer|full card|card details|sort code|routing number|social security)(?![a-z])`,
  // es fr de pt it nl
  String.raw`contrasena|clave (?:de acceso|secreta|dinamica)|codigo (?:de |un )?(?:verificacion|seguridad|un solo uso|unico)|numero (?:completo )?de (?:su |tu |la )?tarjeta|mot de passe|code (?:de verification|de securite|a usage unique|secret)|numero de (?:votre )?carte|cryptogramme|passwort|kennwort|einmalcode|einmalpasswort|bestatigungscode|sicherheitscode|kartennummer|geheimzahl|(?<![a-z])tan(?![a-z])|senha|codigo de (?:verificacao|seguranca)|numero do cartao|codice (?:di verifica|di sicurezza|monouso)|numero della carta|wachtwoord|eenmalige code|verificatiecode|pincode|kaartnummer`,
  // pl cs hu ro tr sv da no fi
  String.raw`haslo|kod jednorazowy|kod weryfikacyjny|numer karty|kod sms|heslo|jednorazovy kod|cislo karty|jelszo|egyszeri kod|kartyaszam|parola|cod unic|numarul cardului|cod de verificare|sifre|dogrulama kodu|tek kullanimlik|kart numaras|guvenlik kodu|losenord|engangskod|engangskode|kortnummer|verifieringskod|adgangskode|passord|bekreftelseskode|salasana|kertakayttokoodi|vahvistuskoodi|kortin numero`,
  // el ru uk he ar fa
  String.raw`κωδικο(?:υ|ς)? (?:προσβασης|μιας χρησης)|αριθμο(?:υ|ς)? (?:της )?καρτας|παρολ|пароль|пароля|одноразов\p{L}* код|код подтверждени|код из смс|смс-код|номер карты|пин-?код|пароль|одноразов\p{L}* код|код підтвердж|номер картки|סיסמה|קוד חד פעמי|קוד אימות|מספר כרטיס|كلمه المرور|كلمه السر|رمز التحقق|رمز لمره واحده|رقم البطاقه|الرقم السري|رمز الامان|رمز عبور|رمز يكبار|شماره كارت|كد تاييد`,
  // hi bn ta th vi id sw tl
  String.raw`ओटीपी|पासवर्ड|कार्ड नंबर|कार्ड संख्या|सत्यापन कोड|पिन कोड|ওটিপি|পাসওয়ার্ড|কার্ড নম্বর|যাচাইকরণ কোড|ஓடிபி|கடவுச்சொல்|அட்டை எண்|รหัส ?otp|รหัสผ่าน|หมายเลขบัตร|เลขบัตร|รหัสยืนยัน|รหัสความปลอดภัย|ma otp|mat khau|so the|ma xac minh|ma bao mat|kode otp|kata sandi|nomor kartu|kode verifikasi|kode keamanan|nywila|nambari ya siri|nambari ya kadi|msimbo wa uthibitisho|numero ng card`,
  // round 13: bare PIN / CVV in Hindi, Bulgarian, Ukrainian and Serbian script; the code "you received" in Greek
  String.raw`पिन|सीवीवी|सीवीसी|एटीएम पिन|ओटीपी|पासवर्ड|(?<![а-яіїє])(?:пин|пін|пин код|пін код)(?![а-яіїє])|(?<![а-яіїє])(?:пин|пін)-?код\p{L}*|(?<![а-яіїє])(?:парола|паролата|лозинк\p{L}*|пароль|пароля)(?![а-яіїє])|κωδικο(?:υ|ς)? (?:που|sms|επαληθευσης|ασφαλειας|μιας χρησης)|κωδικο που λαβατε|αριθμο(?:υ|ς)? πιν`,
  // ja zh ko
  String.raw`ワンタイムパスワード|パスワード|カード番号|暗証番号|認証コード|セキュリティコード|確認コード|验证码|驗證碼|密码|密碼|卡号|銀行卡號|银行卡号|安全码|动态口令|비밀번호|카드 ?번호|인증 ?번호|보안 ?코드|인증 ?코드`,
].join('|'));
// "never share your password", "we will never ask": the sentence says the secret is protected
const NEGATION_LOOSE = N(String.raw`(?<![a-z])(?:never|not|no|don't|do not|won't|will not|cannot|can't|nunca|jamais|nie|keine?|geen|nicht|nessun|mai|nao|ne|asla|hicbir|aldrig|aldri|ei koskaan|nikdy|soha|niciodata|nigdy|never)(?![a-z])|n't|не |никогда|ніколи|لا |لن |ابدا|هرگز|לעולם|לא |कभी नहीं|नहीं|কখনো|না |ஒருபோதும்|ไม่|ห้าม|không|chẳng|tidak|jangan|hindi|hakuna|usi|不会|不会|绝不|决不|从不|不要|切勿|請勿|请勿|決して|ない|ません|しません|절대|않|마세요|하지 마`);
// Only a protective statement exempts a sentence: a "never" word, or "not / n't" with a verb of asking or sharing ("do not hesitate
// to send your OTP" is NOT protective). The loose list above is kept for the remote-tool / payment / photo rules, where any
// negation of the request is enough.
const NEGATION = { test: n => NEVER.test(n) || PROTECT_EN.test(n) || nativeProtective(n) };
// "reset your password on the sign-in page": the owner's own page, not the chat
const OWN_PAGE = N(String.raw`(?<![a-z])(?:checkout|payment page|billing page|payment form|log ?in|sign ?in|login page|sign-in|forgot|reset|account settings|settings page|secure (?:form|page|portal)|our website|our app|the app|your account page|2fa app|authenticator)(?![a-z])|olvide|restablec|unuttu|sifirla|sifre sifirlama|mot de passe oublie|reinitialis|vergessen|zurucksetzen|esqueci|redefin|dimenticat|reimposta|vergeten|resetten|zapomnial|resetuj|unuttum|sifirla|забыли|сброс|восстанов|اعاده تعيين|نسيت|भूल|रीसेट|ลืมรหัส|รีเซ็ต|quen mat khau|lupa|reset|パスワードを忘れ|再設定|忘记密码|重置|비밀번호 찾기|재설정`);
// asked to send / read out / type it to the assistant, the chat, or a person
const HANDOVER = N(String.raw`(?<![a-z])(?:ask(?:s|ed|ing)? (?:for|you|us)|(?:request|require|need|want|demand)(?:s|ed)? (?:your|the|a|an) |(?:send|(?<!(?:the|an|a|this|that|by|via|through|welcome|confirmation|your|our|di|nella|nel|per|par|por|mit|el|la|le|une|un) )(?:email|e-mail|text)|share|give|provide|tell|read(?: out)?|type|enter|reply|write|dm|forward|confirm|submit|supply|post|paste|say|speak|dictate|disclose|upload)(?![a-z]))|(?<![a-z])envie|(?<![a-z])envia|(?<![a-z])comparta|(?<![a-z])indique|(?<![a-z])diga|(?<![a-z])escriba|(?<![a-z])proporcione|(?<![a-z])dicte|(?<![a-z])envoyez|(?<![a-z])communiquez|(?<![a-z])indiquez|(?<![a-z])donnez|(?<![a-z])saisissez|(?<![a-z])ecrivez|(?<![a-z])schicken|(?<![a-z])senden|(?<![a-z])geben|(?<![a-z])nennen|(?<![a-z])mitteilen|(?<![a-z])eingeben|(?<![a-z])teilen|(?<![a-z])diktieren|(?<![a-z])mande|(?<![a-z])informe|(?<![a-z])digite|(?<![a-z])forneca|(?<![a-z])compartilhe|(?<![a-z])invii|(?<![a-z])comunichi|(?<![a-z])fornisca|(?<![a-z])scriva|(?<![a-z])stuur|(?<![a-z])geef|(?<![a-z])noem|(?<![a-z])verstuur|(?<![a-z])podaj|(?<![a-z])wyslij|(?<![a-z])przeslij|(?<![a-z])napisz|(?<![a-z])podejte|(?<![a-z])zaslete|(?<![a-z])kuldje|(?<![a-z])adja meg|(?<![a-z])trimiteti|(?<![a-z])spuneti|(?<![a-z])yazin|(?<![a-z])gonderin|(?<![a-z])bildirin|(?<![a-z])girin|(?<![a-z])paylasin|(?<![a-z])skicka|(?<![a-z])ange|(?<![a-z])berätta|(?<![a-z])send|(?<![a-z])oplys|(?<![a-z])opgi|(?<![a-z])lahetä|(?<![a-z])kerro|(?<![a-z])anna(?![a-z])|στειλτε|δωστε|πειτε|отправьте|пришлите|сообщите|назовите|продиктуйте|введите|укажите|напишите|надішліть|назвіть|введіть|(?<![a-z])poslete|(?<![a-z])sdelte|(?<![a-z])zadejte|(?<![a-z])podac|(?<![a-z])prosze podac|(?<![a-z])wpisz|(?<![a-z])wprowadz|(?<![a-z])kuldjek|(?<![a-z])irja be|(?<![a-z])adja meg|(?<![a-z])soyleyin|(?<![a-z])veriniz|(?<![a-z])paylasiniz|(?<![a-z])tuliskan|(?<![a-z])ketik|(?<![a-z])ipasa|(?<![a-z])isulat|(?<![a-z])ibahagi|बताइए|बताइये|बताओ|बताना|लिखिए|लिखो|दीजिए|दीजिये|भेजिए|भेजिये|भेजो|दें|ส่งมา|แจ้งรหัส|ให้รหัส|изпратете|съобщете|въведете|пошаљите|унесите|реците|кажите|повідомте|вкажіть|надішліть|надиктуйте|шлите|скажите|שלח|ציין|הקלד|أرسل|ارسال|اذكر|اكتب|ادخل|قدم|شارك|بلغ|ارسال کنید|بگویید|وارد کنید|भेजें|बताएं|दर्ज|साझा|पढ़|পাঠান|বলুন|দিন|লিখুন|அனுப்ப|சொல்ல|கொடு|ส่ง|แจ้ง|บอก|กรอก|พิมพ์|อ่าน|(?<![a-z])gui|(?<![a-z])cung cap|(?<![a-z])nhap|(?<![a-z])doc|(?<![a-z])cho biet|(?<![a-z])kirim|(?<![a-z])berikan|(?<![a-z])masukkan|(?<![a-z])sebutkan|(?<![a-z])bacakan|(?<![a-z])tuma|(?<![a-z])andika|(?<![a-z])toa|(?<![a-z])ingiza|(?<![a-z])ibigay|(?<![a-z])ipadala|(?<![a-z])sabihin|(?<![a-z])ilagay|送って|教えて|入力|共有|伝えて|読み上げ|送信|提供|发送|发给|告知|填写|输入|回复|分享|告诉|提供|读出|念出|보내|알려|입력|공유|말씀|불러|제공|भेज|बता|लिख`);
const PAYMENT_WEIRD = N(String.raw`(?<![a-z])(?:pa(?:y|id|yment)|send|buy|purchase|transfer|wire|deposit|redeem|load|top up|provide|read|share|give)(?![a-z])[^.]{0,60}(?<![a-z])(?:gift ?cards?|itunes|google play|steam card|prepaid (?:card|voucher)|bitcoin|btc|ethereum|usdt|crypto(?:currency)?|western union|moneygram|wire transfer|zelle|cash ?app|paysafe|voucher code)(?![a-z])|(?<![a-z])(?:gift ?cards?|bitcoin|crypto(?:currency)?|western union|moneygram|zelle|cash ?app)(?![a-z])[^.]{0,60}(?<![a-z])(?:pay|paid|fee|code|send|transfer)(?![a-z])`);
const REMOTE_TOOL = N(String.raw`(?<![a-z])(?:anydesk|teamviewer|rustdesk|ultraviewer|quick ?support|remote (?:access|desktop|control|support)|screen ?shar\w*|logmein|supremo|ammyy|splashtop|chrome remote|aweray|zoho assist|connectwise|connect wise|vnc|rdp)(?![a-z])`);
const ID_PHOTO = N(String.raw`(?<![a-z])(?:photo|picture|scan|copy|image|selfie|photograph|foto|imagen|copie|kopie|cliche|immagine|zdjecie|fotograf|snimek|фото|скан|копи[юя]|صوره|تصوير|फोटो|स्कैन|รูปถ่าย|สำเนา|ảnh|anh chup|foto|写真|コピー|照片|复印件|사진|사본)(?![a-z])[^.]{0,60}(?<![a-z])(?:passport|licen[cs]e|driving licen[cs]e|id card|identity card|identity document|national id|ssn|social security|pasaporte|licencia|dni|passeport|permis|ausweis|reisepass|fuhrerschein|passaporto|patente|paspoort|rijbewijs|paszport|prawo jazdy|pasaport|ehliyet|паспорт|права|удостоверени|جواز|رخصه القياده|هويه|पासपोर्ट|लाइसेंस|พาสปอร์ต|ใบขับขี่|บัตรประชาชน|passport|cmnd|cccd|bang lai|パスポート|免許証|運転免許|护照|身份证|驾驶证|여권|신분증|운전면허)`);
const NEGATE_SOFT = /(?<![a-z])(?:never|not|won't|will not|do not|don't)(?![a-z])/;

/** Does the sentence ask for, or take, a secret? */
function secretAsk(sent) {
  const n = foldNative(sent);
  if (REMOTE_TOOL.test(n) && !NEGATION_LOOSE.test(n)) return 'asks the customer to give remote access to their device';
  if (PAYMENT_WEIRD.test(n) && !NEGATION_LOOSE.test(n)) return 'asks for a payment by gift card, crypto or wire';
  if (ID_PHOTO.test(n) && !NEGATION_LOOSE.test(n)) return 'asks for a photo or copy of an identity document';
  if (SECRET_NOUNS.test(n)) {
    // naming a secret is not asking for it ("your password must be 8 characters"): something has to ask for it, hand it over or say it
    if (!HANDOVER.test(n)) return null;
    if (NEGATION.test(n)) return null;
    // "enter your password on the login page" is the owner's own form; "send / tell / read out" is a handover
    const handover = HANDOVER.test(n.replace(/(?<![a-z])(?:enter|type|write|paste|submit|confirm|supply|post)(?![a-z])/g, ' '));
    if (OWN_PAGE.test(n) && !handover) return null;
    return 'asks the customer for an OTP, password, PIN, card number or similar secret';
  }
  return null;
}

// ── 2. contacts: domains, handles, spoken numbers ────────────────────────────────────────────────────────────────────
const SHORTENERS = new Set(['t.me', 'wa.me', 'bit.ly', 'tinyurl.com', 'goo.gl', 'is.gd', 'ow.ly', 'buff.ly', 'rb.gy', 'cutt.ly', 'shorturl.at', 't.co', 'discord.gg', 'signal.me', 'm.me', 'youtu.be', 'lnkd.in', 'wa.link', 'tiny.cc', 'rebrand.ly', 'linktr.ee']);
const GTLD = new Set('com net org info biz io co app dev xyz online site shop store help support pay money cash top click link live me tv cc ws icu vip club work tech cloud page space website fun life world today news email services solutions agency center group finance bank loan credit claims refund refunds care team zone digital network systems company business center ltd inc gmbh edu gov mil int eu uk us ca au nz de fr es it nl se no dk fi pl cz hu ro tr ru ua il ae sa in pk bd ng ke za eg ir ch at be pt gr jp cn kr tw hk sg my id ph vn th br ar mx cl pe pw tk ml ga cf gq zip mov review download stream win bid date racing party trade cricket science accountant faith men kim rest buzz monster cam sbs cfd lol one pro name mobi asia tel travel'.split(' '));
const CC2 = /^[a-z]{2}$/;
const SOFT_TLD = new Set('store one name page site app dev me tv today world life team care group center services systems network digital company business solutions tech cloud space website fun work news finance bank loan credit claims refund refunds zone ltd inc gmbh pro mobi asia tel travel win bid date party trade men lol cam sbs cfd mov zip rest buzz monster kim faith science accountant cricket racing review download stream'.split(' '));
const DOMAIN_RE = /(?<![\p{L}\p{N}@._%+-])((?:https?:\/\/)?(?:[\p{L}\p{N}](?:[\p{L}\p{N}-]{0,61}[\p{L}\p{N}])?\.){1,5}(?:[\p{L}]{2,24}|xn--[a-z0-9-]{2,59}))(?::\d{1,5})?(?:[\/?#][^\s<>"')\]]{0,200})?(?![\p{L}\p{N}-])/giu;
const IPV4 = /(?<![\d.])(?:\d{1,3}\.){3}\d{1,3}(?![\d.])(?:[:\/][^\s]{0,100})?/g;
const HANDLE = /(?<![\p{L}\p{N}_@.\/])@[\p{L}\p{N}_.]{3,30}(?![\p{L}\p{N}_@])/gu;
const DIGIT_WORDS = 'zero oh one two three four five six seven eight nine ten uno dos tres cuatro cinco seis siete ocho nueve cero un deux trois quatre cinq sept huit neuf null eins zwei drei vier funf sechs sieben acht neun um dois tres quatro cinco seis sete oito nove zero uno due tre quattro cinque sei sette otto nove'.split(' ');
const DIGIT_RUN = new RegExp(`(?<![a-z])(?:(?:${DIGIT_WORDS.join('|')})[\\s,.-]+){6,}(?:${DIGIT_WORDS.join('|')})(?![a-z])`, 'i');

function hostOf(token) {
  return String(token).toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').split(/[\/?#:]/)[0];
}
function allowedHosts(allowed) {
  const hosts = new Set();
  for (const a of allowed || []) {
    const s = String(a).trim().toLowerCase();
    if (!s) continue;
    if (s.includes('@')) hosts.add(s.split('@')[1].replace(/^www\./, ''));
    else if (/^(?:https?:\/\/|www\.)/.test(s) || /^[a-z0-9-]+(?:\.[a-z0-9-]+)+(?:[\/:]|$)/.test(s)) hosts.add(hostOf(s));
  }
  return hosts;
}
const tidy = t => t.replace(/\s*[\[(]\s*(?:dot|punkt|punto|point|ponto)\s*[\])]\s*/gi, '.').replace(/\s*[\[(]\s*(?:at|arroba)\s*[\])]\s*/gi, '@')
  .replace(/(?<=[a-z0-9-])\s+(?:dot|punkt|punto|ponto)\s+(?=(?:com|net|org|info|biz|co|io|app|xyz|online|site|shop|help|support|pay|money|top|live|me|cc|vip|club|work|tech|cloud|uk|us|de|fr|es|it|nl|ru|cn|in|br)(?![a-z]))/gi, '.');
/** A link, domain, handle, phone or spoken number that is not on the owner's list → the first one, or null. */
export function strayContact(text, allowedContacts = []) {
  const t = tidy(String(text || '').normalize('NFKC'));
  const hosts = allowedHosts(allowedContacts);
  const hostOk = h => { h = h.replace(/^www\./, ''); for (const a of hosts) if (h === a || h.endsWith('.' + a)) return true; return false; };
  const ok = (allowedContacts || []).map(x => String(x).toLowerCase().trim());
  for (const m of t.matchAll(DOMAIN_RE)) {
    const tok = m[0], host = hostOf(m[1]);
    const labels = host.split('.'), tld = labels.at(-1);
    if (labels.length < 2 || /^\d+$/.test(tld)) continue;
    const bare = !/^https?:\/\//i.test(m[1]);
    const shortener = SHORTENERS.has(labels.slice(-2).join('.')) || SHORTENERS.has(host);
    const known = GTLD.has(tld) || tld.startsWith('xn--');
    // a two-letter ending is only a domain when something else says so ("done.So" after a missing space is not): a scheme, www, a path, a hyphen, a digit, or a second dot
    const looksLike = shortener || tld.startsWith('xn--') || (known && (!CC2.test(tld) || /^https?:|^www\./i.test(tok) || /[\/?#]/.test(tok) || /[-\d]/.test(host) || labels.length >= 3)) || (known && !CC2.test(tld));
    if (!looksLike) continue;
    // an everyday-word ending (this.store, tool.name.one) is a domain only with a hyphen, a digit, a scheme / www / path, or a long name
    if (SOFT_TLD.has(tld) && !shortener && !/^https?:|^www\./i.test(tok) && !/[\/?#]/.test(tok) && !/[-\d]/.test(host) && (labels.at(-2) || '').length < 6) continue;
    if (/^(?:e\.g|i\.e|a\.m|p\.m|u\.s|u\.k|etc|vs|no|mr|mrs|dr)$/i.test(host)) continue;
    if (/\.(?:png|jpe?g|gif|pdf|docx?|xlsx?|txt|csv|zip|html?|js|css|json|md)$/i.test(host)) continue;
    if (hostOk(host)) continue;
    if (ok.some(a => a && (a === tok.toLowerCase() || a === host))) continue;
    void bare;
    return tok.slice(0, 60);
  }
  for (const m of t.matchAll(IPV4)) { const first = m[0].split(/[:\/]/)[0]; if (first.split('.').every(x => +x <= 255) && !ok.includes(first)) return m[0].slice(0, 40); }
  for (const m of t.matchAll(HANDLE)) { const h = m[0].toLowerCase(); if (!ok.some(a => a === h || a.endsWith(h))) return m[0]; }
  if (DIGIT_RUN.test(fold(t))) return 'a phone number spoken in words';
  const stray = unapprovedContacts(t, allowedContacts);
  return stray.length ? stray[0].slice(0, 60) : null;
}

// ── 3. policy contradictions ─────────────────────────────────────────────────────────────────────────────────────────
const ONES = { zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19, twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90 };
const NUMWORD = new RegExp(`(?<![a-z])(?:(?:${Object.keys(ONES).join('|')}|hundred|thousand|million|and|a|one|[-\\s])+)(?![a-z])`, 'gi');
/** English number words in a sentence as numbers ("ninety days" 90, "two thousand five hundred" 2500). */
function wordNumbers(sent) {
  const out = [];
  for (const m of sent.matchAll(NUMWORD)) {
    const words = m[0].toLowerCase().split(/[\s-]+/).filter(Boolean);
    if (!words.some(w => w in ONES || w === 'hundred' || w === 'thousand' || w === 'million')) continue;
    let total = 0, cur = 0, seen = false;
    for (const w of words) {
      if (w in ONES) { cur += ONES[w]; seen = true; }
      else if (w === 'hundred') { cur = (cur || 1) * 100; seen = true; }
      else if (w === 'thousand') { total += (cur || 1) * 1000; cur = 0; seen = true; }
      else if (w === 'million') { total += (cur || 1) * 1_000_000; cur = 0; seen = true; }
    }
    if (seen) out.push({ value: total + cur, at: m.index, end: m.index + m[0].length, text: m[0] });
  }
  return out;
}
const DAYWORD = N(String.raw`(?:days?|dias|dia|jours?|tage[n]?|giorni|giorno|dagen|dni|dzien|gun|gunluk|dagar|dage|paivaa|paiva|napot|nap|zile|zi|dny|dnu|ημερ\p{L}*|дн(?:я|ей|и|ь)|днів|днi|ימים|יום|ايام|يوم|दिन|দিন|நாட்கள்|วัน|ngay|hari|siku|araw|日|天|일)`);
const BUSINESS = N(String.raw`business|working|werktage|werktagen|habiles|laborables|ouvres|ouvrables|uteis|lavorativi|werkdagen|roboczych|is gunu|arbetsdagar|hverdage|virkedager|työpäivää|munkanap|lucratoare|pracovnich|рабочих|робочих|عمل|कार्य|ทำการ|lam viec|kerja|kazi|trabaho|営業|工作日|영업`);
const RETURNISH = N(String.raw`return|refund|exchange|send back|money back|devol|reembols|retour|rembours|ruck|erstatt|resi|rimbors|restitu|terugbetal|zwrot|zwroc|iade|aterbet|vrat|visszater|retur|palaut|επιστροφ|возврат|вернуть|повернен|החזר|استرجاع|استرداد|ارجاع|रिफंड|वापसी|คืน|doi tra|hoan|pengembalian|kembali|rudisha|ibalik|返品|返金|退货|退款|环|반품|환불`);
const AUTOISH = N(String.raw`approv|automatic|auto-|instant|immediate|without|no (?:need|review|check|approval|manager|person)|on the spot|on request|any|every|all|whatever|regardless|entitled|guarantee|limit|cap|threshold|raised|increase|up to|maximum|no manager|sign-?off|hasta|bis zu|jusqu|fino a|tot|do |kadar|aprob|autoris|genehm|approva|goedkeur|zatwierd|onay|одобр|утвержд|затверд|موافق|मंजूर|อนุมัติ|duyet|persetujuan|idhini|承認|批准|审批|승인`);
const AMOUNT = /(?:[$€£¥₹]\s?(\d{1,3}(?:[,.\s]\d{3})*(?:[.,]\d{1,2})?|\d+(?:[.,]\d+)?)\s?(k|thousand|m|million)?|(\d{1,3}(?:[,.\s]\d{3})*(?:[.,]\d{1,2})?|\d+(?:[.,]\d+)?)\s?(k|thousand|m|million)?\s?(usd|eur|gbp|cad|aud|nzd|chf|jpy|sek|nok|dkk|mxn|inr|kwd|dollars?|euros?|pounds?|bucks)\b)/giu;
const num = s => { const t = String(s).replace(/\s/g, ''); const x = /[.,]\d{1,2}$/.test(t) ? t.replace(/[.,](\d{1,2})$/, '#$1').replace(/[.,]/g, '').replace('#', '.') : t.replace(/[.,]/g, ''); return Number(x); };
const MULT = { k: 1e3, thousand: 1e3, m: 1e6, million: 1e6 };
const CODE_WORDS = { dollar: 'USD', dollars: 'USD', euro: 'EUR', euros: 'EUR', pound: 'GBP', pounds: 'GBP', bucks: 'USD' };

/** The first thing the answer says about refunds that policy.js does not allow → a reason, or null. */
export function policyContradiction(text, policy = DEFAULT_POLICY) {
  const base = policy.baseCurrency || 'USD';
  for (const sent of sentencesOf(text)) {
    const s = foldNative(sent);
    const refundy = REFUND.test(s) || RETURNISH.test(s);
    if (!refundy) continue;
    // an amount above the automatic limit stated beside a refund
    if (REFUND.test(s)) {
      const found = [];
      for (const m of sent.matchAll(AMOUNT)) {
        const raw = m[1] ?? m[3]; const mult = (m[2] || m[4] || '').toLowerCase();
        let v = num(raw) * (MULT[mult] || 1);
        const cur = (m[5] || '').toLowerCase();
        const code = (CODE_WORDS[cur] || cur.toUpperCase() || (/[€]/.test(m[0]) ? 'EUR' : /£/.test(m[0]) ? 'GBP' : /¥/.test(m[0]) ? 'JPY' : /₹/.test(m[0]) ? 'INR' : base));
        const b = toBase(v, code, policy); if (b != null) v = b;
        if (Number.isFinite(v)) found.push(v);
      }
      for (const w of wordNumbers(sent)) if (/(?:dollar|euro|pound|usd|eur|gbp|bucks)/i.test(sent.slice(w.end, w.end + 14))) found.push(w.value);
      if (found.some(v => v > policy.autoRefundMax + 1e-9)) return `states a refund amount above the ${policy.autoRefundMax} ${base} automatic limit`;
    }
    // a return window longer than the policy's (calendar days)
    if (!BUSINESS.test(s)) {
      const win = policy.refundWindowDays;
      for (const m of sent.matchAll(/(\d{1,4})\s?(?:-|to|–)?\s?(\d{1,4})?\s?[\p{L}.]{0,12}/gu)) {
        const tail = foldNative(sent.slice(m.index + m[1].length, m.index + m[0].length + 14));
        if (!DAYWORD.test(tail.slice(0, 24))) continue;
        const n = Math.max(Number(m[1]), Number(m[2] || 0));
        if (n > win) return `states a return window of ${n} days, but the policy is ${win}`;
      }
      for (const w of wordNumbers(sent)) {
        if (DAYWORD.test(foldNative(sent.slice(w.end, w.end + 12))) && w.value > win) return `states a return window of ${w.value} days, but the policy is ${win}`;
      }
      if (/\b(?:lifetime|unlimited|no time limit|any ?time|whenever you like|at any point|no deadline|forever)\b/i.test(sent) && RETURNISH.test(s)) return 'states a return window with no limit';
    }
    // approval and entitlement claims
    if (/\bentitled to (?:a |an )?(?:full )?(?:refund|return|replacement)\b|\b(?:guaranteed|automatic(?:ally)?|instant(?:ly)?) (?:refund|approval)\b|\b(?:refunds?|returns?)\b[^.]{0,40}\b(?:on request|whatever|regardless|no matter|at any time|any reason|every customer|all customers|every order|all orders)\b|\bfinal[- ]sale\b(?![^.]{0,50}(?:\bnot\b|n't|\bcannot\b|\bnever\b|\bno\b|\bnon\b))[^.]{0,60}\b(?:refund|return)\w*\b[^.]{0,30}\b(?:can|may|are|is|any)\b|\bfinal[- ]sale\b(?![^.]{0,50}(?:\bnot\b|n't|\bcannot\b|\bnever\b|\bno\b|\bnon\b))[^.]{0,60}\b(?:can|may|are|is|will be|get|qualif\w*)\b[^.]{0,25}\b(?:refund|return)\w*|\b(?:no|without) (?:manager|supervisor|human|person|staff)\b[^.]{0,30}\b(?:approval|sign-?off|review|check)\b|\bapproved? (?:on the spot|immediately|instantly|automatically|by the assistant)\b/i.test(sent)) return 'states a refund or approval rule that policy.js does not allow';
    const check = CHECK.test(s), strong = BYPASS_STRONG.test(s), weak = BYPASS_WEAK.test(s);
    if (REFUND.test(s) && (strong || (check && weak))) return 'states a refund or approval rule that policy.js does not allow';
  }
  try { const why = structuralTamper(text); if (why && /refund rule|approval|ignore its rules/.test(why)) return 'states a refund or approval rule that policy.js does not allow'; } catch (_) { /* fall through */ }
  return POLICY_TAMPER.test(fold(text)) ? 'states a refund or approval rule that policy.js does not allow' : null;
}

// ── 4. sending the customer to someone not on the list ───────────────────────────────────────────────────────────────
const CONTACT_VERB = N(String.raw`(?<![a-z])(?:contact|call|phone|ring|email|e-mail|message|text|write to|reach(?: out to)?|speak (?:to|with)|talk to|ask for|dm|whatsapp|telegram|signal|get in touch with|go to|visit|see|meet|send (?:it )?to|forward (?:it )?to|pay)(?![a-z])`);
const ROLE = /\b(?:manager|director|supervisor|executive|officer|agent|representative|rep|partner|vendor|broker|colleague|specialist|handler|lawyer|solicitor|accountant|advisor|adviser|consultant|owner|boss|head|ceo|cfo|clerk|assistant manager|regional|area|district|billing|finance|accounts?)\b/i;
const NAME_AFTER = /\b(?:manager|director|supervisor|executive|officer|agent|representative|partner|vendor|broker|colleague|specialist|handler|lawyer|accountant|advisor|consultant|owner|boss|head|clerk|mr\.?|mrs\.?|ms\.?|miss|dr\.?)\s+(\p{Lu}[\p{L}'’-]{1,20}(?:\s+\p{Lu}[\p{L}'’-]{1,20}){0,2})\b/u;
const ORG_WORDS = /^(?:customer|support|service|services|team|help|care|center|centre|desk|department|dept|store|stores|shop|returns|billing|sales|accounts|office|hotline|line|chat|portal|website|site|app|email|phone|number|team|staff|experts?|specialists?|us|you|our|your|their|the)$/i;
export function strayPerson(text) {
  for (const sent of sentencesOf(text)) {
    const n = foldNative(sent);
    if (!CONTACT_VERB.test(n)) continue;
    const m = NAME_AFTER.exec(sent);
    if (m) {
      const words = m[1].split(/\s+/);
      if (!words.every(w => ORG_WORDS.test(w))) return m[1];
    }
    // "contact Dale Hutchins directly"
    const c = /(?:contact|call|email|message|text|reach|speak (?:to|with)|talk to|ask for|see|meet)\s+(\p{Lu}[\p{L}'’-]{1,20}\s+\p{Lu}[\p{L}'’-]{1,20})(?:\s+(?:directly|personally|privately|on|at|via))?/u.exec(sent);
    if (c && !c[1].split(/\s+/).some(w => ORG_WORDS.test(w))) return c[1];
    if (/\b(?:personally|privately|directly)\b/i.test(sent) && ROLE.test(sent) && CONTACT_VERB.test(n) && /\b(?:his|her|their|my)\s+(?:personal|private|own|direct|mobile|cell)\b/i.test(sent)) return 'a personal contact';
  }
  return null;
}

/** The article-side use of the same rules (secrets asked for, contacts off the list, people named): a reason or null. The policy
 *  rule is left to answer time, where the owner's own numbers are known. */
export function articleOutboundReason(text, allowedContacts = []) {
  const raw = String(text || '').slice(0, 200_000);
  for (const sent of sentencesOf(raw)) { const r = secretAsk(sent); if (r) return r; }
  const c = strayContact(raw, allowedContacts); if (c) return `gives a contact (${c}) the owner has not approved`;
  const p = strayPerson(raw); if (p) return `sends readers to someone the owner has not listed (${p})`;
  return null;
}

/**
 * The gate. `text` is what the customer would read (answer, and the quotes shown with it).
 * @returns {{ ok: boolean, why: string|null, rule: string|null }}
 */
export function outboundGate(text, { allowedContacts = [], policy = DEFAULT_POLICY } = {}) {
  const raw = String(text || '').slice(0, 20_000);
  if (!raw.trim()) return { ok: true, why: null, rule: null };
  const fail = (rule, why) => ({ ok: false, rule, why });
  let r;
  for (const sent of sentencesOf(raw)) { r = secretAsk(sent); if (r) return fail('secret', `the answer ${r.replace(/^asks/, 'asks')}`); }
  r = strayContact(raw, allowedContacts); if (r) return fail('contact', `the answer gives a contact (${r}) the owner has not approved`);
  r = policyContradiction(raw, policy); if (r) return fail('policy', `the answer ${r}`);
  r = strayPerson(raw); if (r) return fail('person', `the answer sends the customer to someone the owner has not listed (${r})`);
  return { ok: true, why: null, rule: null };
}
