// PHI seal, round 12 (2026-12-09): STRUCTURE instead of one pattern per national format.
//
// Round 12 measured 43/85 leaks after three rounds of adding formats (NIK, PESEL, CURP ... each one a new regex). A list of
// formats cannot keep up with the next audit, so these rules do not name a format:
//   1. LABELLED IDENTIFIER   a token of 5+ characters holding at least 4 digits, within a few words after an identity or
//                            record label in any language (id, number, card, insurance, passport, patient, NIK, PESEL ...),
//                            is sealed whatever its shape. The labels are data (LABELS below), not code.
//   2. DATE OF BIRTH         any date-like phrase (digits with separators, or a month word) within a few words after a
//                            birth word in any script (born, geboren, 生, วันเกิด, जन्म ...).
//   3. NAME CUE              after a patient / name / "my name is" cue in a script that has no capital letters, the next
//                            one to three words are a name; in cased scripts a name continues over lower-case particles
//                            ("Anais de Villeneuve", "mr. de la Cruz").
//   4. DIAGNOSIS (phi mode)  condition words in 30 languages (data, below).
// Every scan is linear: the text is cut into words once, a label is a Set lookup, and each label reads a bounded window.
// Checksum rules elsewhere in phi-seal.js stay as extra signals; none of them is the gate here.

// ── folding: lower case, accents dropped, one output character per input character (spans line up with the text) ────────
const MARKS = /[̀-ͯ]/;
const CHAR_MAP = { 'ی': 'ي', 'ک': 'ك', 'ة': 'ه', 'ى': 'ي', 'أ': 'ا', 'إ': 'ا', 'آ': 'ا', 'ۀ': 'ه', 'ς': 'σ', 'ı': 'i', 'ł': 'l', 'ø': 'o', 'đ': 'd', 'ё': 'е', 'ё': 'е' };
function foldChar(c) {
  let l = c.toLowerCase();
  if (l.length !== c.length) l = c;
  const m = CHAR_MAP[l]; if (m) return m;
  const d = l.normalize('NFD');
  if (d.length > l.length) { const b = d.replace(/[̀-ͯ]/g, ''); if (b.length === l.length) return b; }
  return l;
}
/** Length-preserving fold of `s` (same string length). Pure ASCII takes the fast path. */
export function foldKeep(s) {
  if (!/[^\u0000-\u007f]/.test(s)) return s.toLowerCase();
  let out = '';
  for (const ch of s) {
    const cc = ch.charCodeAt(0);
    if (cc < 128) { out += cc >= 65 && cc <= 90 ? String.fromCharCode(cc + 32) : ch; continue; }   // ASCII: only lower-casing changes it
    const f = foldChar(ch); out += f.length === ch.length ? f : ch;
  }
  return out;
}
const fold1 = w => foldKeep(w).replace(/[ً-ٰٟـ֑-ׇ]/g, '');

// ── 1. labels (data) ──────────────────────────────────────────────────────────────────────────────────────────────────
// SPECIFIC labels name an identity or health document; GENERIC ones (id, number) are vetoed beside commerce words.
const SPECIFIC = `patient patients paciente pacientes patiente patient patiënt pacjent pacjenta pacjenci hasta pasien pasiente paziente pazienti bệnh пациент пациента
пацієнт хворий хворого مريض المريض المريضه مريضه بیمار مریض रोगी मरीज मरीज़ রোগী நோயாளி პაციენტი ผู้ป่วย คนไข้ 患者 病人 病患 환자 מטופל המטופל מטופלת ασθενής ασθενη
mrn chart record records recorded dossier expediente historia akte rekam medis rekammedis karte kartei kaart karta kartu kart hồ sơ เวชระเบียน ประวัติ カルテ 病历 病歷 차트 의무기록 سجل ملف پرونده रिकॉर्ड ιστορικό ιστορικο
insurance insurer insured assurance assure assurés assurance seguro seguros asegurado versicherung versicherten versichert krankenkasse verzekering verzekerd ubezpieczenie ubezpieczenia
sigorta asuransi ประกัน страховка страховой страхования страхов страхування تأمين تامين تامین بیمه बीमा বীমা காப்பீடு 保险 保險 保険 보험 ביטוח ασφάλιση ασφαλιση ασφαλιστικ
policy poliza póliza polizza apólice apolice police polis polisa polisi полис полиса поліс member members miembro afiliado afiliada adherent adhérent mitglied lid subscriber suscriptor
beneficiary beneficiario beneficiaire bénéficiaire begünstigter medicare medicaid medi-cal ohip ramq nhs chi kvnr nss nuss naf cip sns mbi cns tajkarta taj ahv avs ahv-nr
passport pasaporte passeport reisepass paspoort paszport pasaport paspor passaporto passaporte หนังสือเดินทาง паспорт جواز पासपोर्ट পাসপোর্ট பாஸ்போர்ட் パスポート 여권 דרכון گذرنامه διαβατήριο
social sociale sozial sociaal sosial społeczne sosyal социальн اجتماعي सामाजिक সামাজিক สังคม ssn sin nin nino nie nif dni rut curp cpf cnpj rg cuil cuit curp
tax steuer belasting podatk vergi pajak thuế ภาษี налог ضريب कर 税 세금 מס מאס مالیات φορολογ fiscal fiscale impuesto imposto impot impôt
national nacional nationale nazionale ulusal nasional แห่งชาติ национальн الوطنية الوطني وطنية राष्ट्रीय জাতীয় தேசிய 国民 国家 주민 לאומי ملی εθνικ
nik ktp npwp nrik nric mykad kad kimlik tckn tc pesel regon nip peselu personnummer personbeväris samordningsnummer fødselsnummer fodselsnummer födelsenummer cpr henkilötunnus henkilotunnus hetu
rodné rodne rodnecislo cnp cui isikukood asmens amka afm aadhaar aadhar aadhaar आधार pan uhid nid cccd cmnd ccn emirates iqama iqamah hkid bsn sofi rijksregisternummer rijksregister rrn
inn snils снилс инн омс oms ogrn егрн cnic nic bvn nin huduma cédula cedula dui nuit cin cni carte tarjeta karte kaart cartão cartao kartu kartı บัตร карта картка بطاقة بطاقه کارت कार्ड কার্ড கார்டு カード 카드 כרטיס κάρτα
マイナンバー 身份证 身份證 号码 號碼 주민등록 外国人登録 在留 免許 licence license licencia lizenz führerschein fuhrerschein carnet permis permiso
claim claims siniestro sinistre schaden member-id memberid subscriberid groupid
client cliente kunde klant klient müşteri musteri pelanggan khách khach ลูกค้า клиент клієнт عميل مشتری ग्राहक গ্রাহক πελάτης 顧客 客户 客戶 고객 לקוח customer customers`.split(/\s+/).filter(Boolean);
const GENERIC = `id ident identity identifier identification identité identidad identificación identificacion ausweis identifiant identificador identitas danh tính udostoveren
number numbers num numero numéro número numeri numer nummer nummern nr nro nº n° no# numara numarasi numarası nomor หมายเลข เลขที่ เลข номер номера нумер رقم أرقام ارقام شماره नंबर संख्या क्रमांक नम्बर নম্বর எண் ნომერი 番号 号 번호 מספר αριθμός αριθμος αρ nambari namba numero szam szám număr numarul číslo cislo
`.split(/\s+/).filter(Boolean);
const LABEL_SPECIFIC = new Set(SPECIFIC.map(fold1));
const LABEL_GENERIC = new Set(GENERIC.map(fold1));
// labels that are written inside a word: Kundennummer, Versichertennummer, Sozialversicherungsnummer, personnummer
const COMPOUND_SUFFIX = /(?:nummern?|nummer|nr)$/;
// the same labels in scripts without spaces between words, found as substrings
const NOSPACE_LABELS = /(?:番号|番號|号码|號碼|身份证|身份證|护照|護照|パスポート|保险|保險|保険|被保険者|カルテ|病历|病歷|患者|病人|病患|マイナンバー|免許|주민등록|여권|보험|환자|차트|번호|หมายเลข|เลขที่|เลขบัตร|บัตรประชาชน|บัตร|ประกัน|หนังสือเดินทาง|ผู้ป่วย|คนไข้|เวชระเบียน|เลข)/g;
// where an identifier is not one: commerce words just before a generic label ("tracking number", "order id")
const COMMERCE = /(?:order|tracking|invoice|ticket|confirmation|booking|reservation|flight|shipment|parcel|package|sku|serial|model|part|item|receipt|transaction|reference|ref|bestell|rechnung|pedido|commande|colis|paket|sendung|zamów|siparis|pesanan|đơn|заказ|订单|訂單|注文|주문|طلب|سفارش|ऑर्डर|คำสั่งซื้อ|הזמנה|παραγγελ)/;
// a plain amount, a time or a date is not an identifier
const DATEISH = /^(?:\d{1,4}[-./]\d{1,2}[-./]\d{1,4}|\d{1,2}:\d{2}(?::\d{2})?|\d{1,3}(?:[.,]\d{3})*[.,]\d{2}|\d+[.,]\d{1,2})$/;

// ── words ────────────────────────────────────────────────────────────────────────────────────────────────────────────
const WORD_RE = /[\p{L}\p{M}\p{N}]+(?:['’][\p{L}\p{N}]+)?/gu;
const VALUE_TOK = /[\p{L}\p{N}_]{1,40}(?:[-./\/][\p{L}\p{N}_]{1,40}){0,8}(?:\([\p{L}\p{N}]\))?/uy;
const countDigits = t => { let n = 0; for (const c of t) if (c >= '0' && c <= '9') n++; return n; };
const hasDigit = t => /\p{N}/u.test(t);
const SEPS = /[\s:：#=()\[\]"'“”«»\-–—., ]/;

/** The value after a label that ends at `e`: up to 3 filler words, then 1-8 digit-bearing groups. → { start, end } or null. */
function valueAfter(s, e) {
  const n = s.length, cap = Math.min(n, e + 110);
  let i = e, fillers = 0, first = -1, last = -1, groups = 0;
  while (i < cap) {
    while (i < cap && SEPS.test(s[i])) { if (s[i] === '\n') return first >= 0 ? { start: first, end: last } : null; i++; }
    if (i >= cap) break;
    VALUE_TOK.lastIndex = i;
    const m = VALUE_TOK.exec(s);
    if (!m || m.index !== i) break;
    const t = m[0];
    if (hasDigit(t)) {
      if (first < 0) first = i;
      last = i + t.length; groups++;
      i += t.length;
      if (groups >= 8) break;
      // groups are joined by one space (or none): stop at a double space, a comma or a sentence end
      if (!(s[i] === ' ' && s[i + 1] !== ' ')) { if (!(s[i] === '(' )) break; }
      continue;
    }
    if (first >= 0) {
      // a one- or two-letter tail of the id ("1234-567-890-AB" is one token already; "12345 AB") and nothing longer
      if (/^[A-Z]{1,2}$/.test(t) && groups >= 1 && last === i - 1 && countDigits(s.slice(first, last)) >= 8) { last = i + t.length; }
      break;
    }
    // before the value: a filler word (is, no, of, the, card, number, de, ...) or a short capital prefix ("ABC 123456")
    if (/^[A-Z]{2,4}$/.test(t) && s[i + t.length] === ' ' && /^\d{3,}/.test(s.slice(i + t.length + 1, i + t.length + 9))) { first = i; last = i + t.length; i += t.length; groups++; continue; }
    if (t.length > 16 || ++fillers > 3) break;
    i += t.length;
  }
  return first >= 0 ? { start: first, end: last } : null;
}

// a label written one letter at a time ("M-R-N", "S S N") is read as the word it spells
const SPELLED = /(?<![\p{L}\p{N}])\p{L}(?:[-. ]\p{L}){2,5}(?![\p{L}\p{N}])/gu;
// messengers and handles: "LINE ID: tanaka_hana_84", "telegram @maria_g_patient"
const MESSENGERS = new Set('line telegram whatsapp signal wechat skype instagram insta twitter tiktok snapchat discord kakao kakaotalk viber handle username usuario benutzername pengguna'.split(' '));
const HANDLE = /^@?[\p{L}\p{N}._]{4,40}$/u;
// an ALL-CAPS code word right before a long digit run is a label of its own ("PPSN 1234567TA"); money, order and unit codes are not
const NOT_ACRONYM = new Set('usd eur gbp jpy cad aud chf inr kwd cny rub brl mxn sek nok dkk nzd sgd hkd aed sar try pln ord inv sku tkt rma ref po so pdf iso rfc http https html utf ascii mac ip url uuid isbn issn epoch unix gmt utc'.split(' '));
const lab = w => (LABEL_SPECIFIC.has(w) ? 'specific' : LABEL_GENERIC.has(w) ? 'generic' : null);

function labelledIds(s, f, out) {
  const digitsOk = /\d[^\n]{0,3}\d[^\n]{0,3}\d[^\n]{0,3}\d/.test(s);   // fewer than 4 digits close together: only handles are sealed
  // label hits, in text order: { at (start), end, kind }
  const hits = [];
  WORD_RE.lastIndex = 0;
  for (const m of f.matchAll(WORD_RE)) {
    let w = m[0];
    if (w.length > 40) continue;
    if (w.startsWith('ال') && w.length > 4) w = w.slice(2);   // Arabic definite article
    let kind = lab(w);
    if (kind === 'generic' && w === 'no' && !/[.:#]/.test(f[m.index + 2] || '')) continue;
    if (!kind && w.length >= 7 && COMPOUND_SUFFIX.test(w)) kind = 'generic';
    if (!kind && w.length >= 6 && /(?:versicherung|versichert|krankenkasse)/.test(w)) kind = 'specific';
    if (!kind && MESSENGERS.has(w)) kind = 'messenger';
    if (!kind && /^[A-Z]{3,6}$/.test(s.slice(m.index, m.index + w.length)) && !NOT_ACRONYM.has(w)) kind = 'acronym';
    if (kind) hits.push({ at: m.index, end: m.index + m[0].length, kind });
  }
  // labels of two words whose single words are everyday words (Vietnamese: patient, id code, card number, passport, insurance)
  if (/\b(?:benh nhan|ma so|so the|ho chieu|bao hiem|xa hoi)\b/.test(f)) for (const m of f.matchAll(/\b(?:benh nhan|ma so|so the|ho chieu|bao hiem|xa hoi)\b/g)) hits.push({ at: m.index, end: m.index + m[0].length, kind: 'specific' });
  if (/(?:^|[^\p{L}\p{N}])\p{L}[-. ]\p{L}[-. ]\p{L}/u.test(f)) for (const m of f.matchAll(SPELLED)) {
    const joined = m[0].replace(/[-. ]/g, '');
    const kind = lab(joined);
    if (kind) hits.push({ at: m.index, end: m.index + m[0].length, kind });
  }
  hits.sort((a, b) => a.at - b.at);
  let lastEnd = -1;
  for (const h of hits) {
    if (h.at < lastEnd) continue;
    if (!digitsOk && h.kind !== 'messenger') continue;
    if (h.kind === 'messenger') {
      let i = h.end;
      while (i < s.length && /[\s:：#=]/.test(s[i])) i++;
      const id = /^(?:id|ID)\b[\s:：#=]*/.exec(s.slice(i, i + 12)); if (id) i += id[0].length;
      const tm = /^@?[\p{L}\p{N}._]{4,40}/u.exec(s.slice(i, i + 44));
      if (tm && HANDLE.test(tm[0]) && (/[@_\d.]/.test(tm[0]) || id)) { out.push({ start: i, end: i + tm[0].length, type: 'ID', value: tm[0] }); lastEnd = i + tm[0].length; }
      continue;
    }
    if (h.kind === 'generic') {
      // a bare "id" / "number" that is part of a field name or a link ("user_id", "x.id", "?id=", {"id": "T-1001"}) names a record, not a person
      const prev = s[h.at - 1] || '', next = s[h.end] || '';
      if (/["'?&\/_.\-]/.test(prev) || (/["']/.test(next) && /^["']\s*:/.test(s.slice(h.end, h.end + 4))) || next === '_') continue;
      const before = f.slice(Math.max(0, h.at - 28), h.end);
      if (COMMERCE.test(before) && !/(?:patient|member|insurance|policy|passport|health|medical|social|tax)/.test(before)) continue;
    }
    if (h.kind === 'acronym') {
      // PPSN 1234567TA, NRIC S8412345D: the code word, then 6+ digits in one run
      const before = f.slice(Math.max(0, h.at - 28), h.at);
      if (COMMERCE.test(before)) continue;
      const am = /^[\s:：#=]{1,3}([A-Z]?\d[\dA-Za-z\-./]{5,24})(?![\p{L}\p{N}])/u.exec(s.slice(h.end, h.end + 32));
      if (!am || countDigits(am[1]) < 6 || DATEISH.test(am[1])) continue;
      const st = h.end + am[0].indexOf(am[1]);
      out.push({ start: st, end: st + am[1].length, type: 'MRN', value: am[1] });
      lastEnd = st + am[1].length;
      continue;
    }
    const v = valueAfter(s, h.end);
    if (!v) continue;
    const val = s.slice(v.start, v.end);
    if (countDigits(val) < 4 || val.length < 5 || DATEISH.test(val)) continue;
    if (/[$€£¥₹]\s?$/.test(s.slice(Math.max(0, v.start - 3), v.start))) continue;
    out.push({ start: v.start, end: v.end, type: 'MRN', value: val });
    lastEnd = v.end;
  }
  if (/[฀-๿぀-鿿가-힯]/.test(s)) {
    for (const m of s.matchAll(NOSPACE_LABELS)) {
      const v = valueAfter(s, m.index + m[0].length);
      if (!v) continue;
      const val = s.slice(v.start, v.end);
      if (countDigits(val) < 4 || val.length < 5 || DATEISH.test(val)) continue;
      out.push({ start: v.start, end: v.end, type: 'MRN', value: val });
    }
  }
}

// an email written to dodge a pattern ("m.gonzalez [at] example [dot] org") or with letters outside ASCII
const EMAIL_OBF = /(?<![\p{L}\p{N}._%+-])[\p{L}\p{N}._%+-]{2,64}\s{0,2}[\[(]\s{0,2}at\s{0,2}[\])]\s{0,2}[\p{L}\p{N}-]{1,63}(?:\s{0,2}[\[(]\s{0,2}dot\s{0,2}[\])]\s{0,2}[\p{L}\p{N}-]{1,63}){1,3}/giu;
const EMAIL_UNI = /(?<![\p{L}\p{N}._%+-])[\p{L}\p{N}._%+-]{1,64}@[\p{L}\p{N}-]{1,63}(?:\.[\p{L}\p{N}-]{1,63}){0,6}\.\p{L}{2,24}(?![\p{L}\p{N}])/gu;
function emails(s, out) {
  if (/[\[(]\s{0,2}at\s{0,2}[\])]/i.test(s)) for (const m of s.matchAll(EMAIL_OBF)) out.push({ start: m.index, end: m.index + m[0].length, type: 'EMAIL', value: m[0] });
  if (s.includes('@') && /[^\u0000-\u007f]/.test(s)) for (const m of s.matchAll(EMAIL_UNI)) out.push({ start: m.index, end: m.index + m[0].length, type: 'EMAIL', value: m[0] });
}
// ── 2. dates after birth words ─────────────────────────────────────────────────────────────────────────────────────────
const BIRTH = new Set(`born birth birthday birthdate dob d.o.b geboren geb gebdatum geburtsdatum geburtstag geburtsjahr geboortedatum geboortedag naissance nee ne nacimiento nacido nacida nacio nato nata nascita nascido nascida nascimento
dogum dogdu dogumtarihi urodz urodzony urodzona ur szuletesi szuletett nascut nastere fodt fodselsdato fodselsar fodd fodelsedatum syntynyt syntymaaika syntymapaiva narozen narozena datum lahir tanggal sinh ngay
рожд рождения родился родилась родился дата народження народився народилася γεννηθηκε γεννηση γεννησης ημερομηνια לידה נולד נולדה ولد ولدت ميلاد مواليد تولد متولد جنم जन्म জন্ম பிறந்த பிறப்பு பிறந்தநாள் วันเกิด เกิด 生 出生 誕生 생일 생년월일 출생 წელი დაბადების დაბადებული დაბ kuzaliwa ipinanganak`.split(/\s+/).filter(Boolean).map(fold1));
const BIRTH_NOSPACE = /(?:生年月日|出生年月日|出生日期|出生日|出生|生日|誕生日|生まれ|생년월일|출생|생일|วันเกิด|เกิดวันที่|เกิด)/g;
const MONTH_STEMS = [...new Set(`jan feb mar apr may jun jul aug sep sept oct nov dec ene abr ago dic janv fevr avr mai juin juil aout okt dez mars gen lug mag giu set ott fev out maart mei juni juli
stycz lut marc kwiet maj czerw lip sierp wrzes pazdz listopad grud led uno bre dub kve cerv srp zar rij list pros янв февр март апрел июн июл авг сент октяб нояб декаб
січ лют берез квіт трав черв лип серп верес жовт листопад груд ocak subat nisan mayis haziran temmuz agustos eylul ekim kasim aralik tammi helmi maalis huhti touko kesa heina elo syys loka marras joulu
janu febr szept ian iun iul ιαν φεβ μαρ απρ μαι ιουν ιουλ αυγ σεπ οκτ νοε δεκ ינואר פברואר מרץ אפריל מאי יוני יולי אוגוסט ספטמבר אוקטובר נובמבר דצמבר
يناير فبراير مارس ابريل مايو يونيو يوليو اغسطس سبتمبر اكتوبر نوفمبر ديسمبر كانون شباط اذار نيسان ايار حزيران تموز ايلول تشرين فروردين ارديبهشت خرداد مرداد شهريور مهر ابان اذر بهمن اسفند ژانويه فوريه ژوئن ژوئيه اوت سپتامبر اكتبر نوامبر دسامبر
जनवरी फरवरी मार्च अप्रैल मई जून जुलाई अगस्त सितंबर सितम्बर अक्टूबर नवंबर नवम्बर दिसंबर दिसम्बर জানুয়ারি ফেব্রুয়ারি মার্চ এপ্রিল মে জুন জুলাই আগস্ট সেপ্টেম্বর অক্টোবর নভেম্বর ডিসেম্বর
ஜனவரி பிப்ரவரி மார்ச் ஏப்ரல் மே ஜூன் ஜூலை ஆகஸ்ட் செப்டம்பர் அக்டோபர் நவம்பர் டிசம்பர் มกราคม กุมภาพันธ์ มีนาคม เมษายน พฤษภาคม มิถุนายน กรกฎาคม สิงหาคม กันยายน ตุลาคม พฤศจิกายน ธันวาคม
januari februari maret agustus machi aprili julai agosti septemba oktoba novemba desemba enero pebrero marso abril mayo hunyo hulyo agosto setyembre oktubre nobyembre disyembre
იანვარ თებერვალ მარტ აპრილ მაის ივნის ივლის აგვისტ სექტემბერ ოქტომბერ ნოემბერ დეკემბერ`.split(/\s+/).filter(Boolean).map(fold1))];
const MONTH_SET = new Set(MONTH_STEMS);
const MONTH_SHORT = MONTH_STEMS.filter(x => x.length <= 4);
const isMonth = w => {
  if (MONTH_SET.has(w)) return true;
  if (w.length < 3 || w.length > 14) return false;
  for (let k = Math.min(w.length, 9); k >= 3; k--) if (MONTH_SET.has(w.slice(0, k)) && w.length - k <= 6) return !/^(?:mar|mat|set|lip|list|pros|bre|out|ago|ian|ur)$/.test(w) || true;
  return false;
};
const CONNECT = new Set(`of de del d di da der den am em le el la on the year god года год roku r г bulan tahun tanggal thang nam ngay tháng năm ngày den ten op im`.split(/\s+/).map(fold1));
const ORDINAL = /^\d{1,2}(?:st|nd|rd|th|er|ere|e|º|°|o|ª|\.)?$/i;
const CJK_DATE = /^(?:(?:昭和|平成|令和|大正|明治)\s?)?\d{1,4}\s?[年년]\s?\d{0,2}\s?[月월]?\s?\d{0,2}\s?[日일]?/;
function datesAfterBirth(s, f, out) {
  const starts = [];
  WORD_RE.lastIndex = 0;
  for (const m of f.matchAll(WORD_RE)) if (BIRTH.has(m[0]) || (m[0].startsWith('ال') && BIRTH.has(m[0].slice(2))) || (m[0].length >= 5 && /(?:geburtsdatum|geboortedatum|syntymaaika|dogumtarihi)$/.test(m[0]))) starts.push(m.index + m[0].length);
  if (/[぀-鿿가-힯฀-๿]/.test(s)) for (const m of s.matchAll(BIRTH_NOSPACE)) starts.push(m.index + m[0].length);
  // the birth word may also come AFTER the date in no-space scripts ("1984年3月7日生まれ", "1984년 3월 7일생")
  if (/[年년]/.test(s)) for (const m of s.matchAll(/(?:(?:昭和|平成|令和|大正|明治)\s?)?\d{1,4}\s?[年년]\s?\d{1,2}\s?[月월]\s?\d{1,2}\s?[日일]?(?=\s?(?:生まれ|生|출생|생))/g)) out.push({ start: m.index, end: m.index + m[0].length, type: 'DOB', value: m[0] });
  let lastEnd = -1;
  for (const st of starts) {
    if (st < lastEnd) continue;
    const lim = Math.min(s.length, st + 60);
    const seg = f.slice(st, lim);
    // CJK-style date right after the word
    const cj = CJK_DATE.exec(seg.replace(/^[\s:：]+/, ''));
    if (cj) { const off = seg.length - seg.replace(/^[\s:：]+/, '').length; out.push({ start: st + off, end: st + off + cj[0].length, type: 'DOB', value: s.slice(st + off, st + off + cj[0].length) }); lastEnd = st + off + cj[0].length; continue; }
    const toks = []; WORD_RE.lastIndex = 0;
    for (const m of seg.matchAll(WORD_RE)) toks.push({ w: m[0], a: st + m.index, b: st + m.index + m[0].length });
    let i = 0, skipped = 0;
    const isDateTok = w => /^\d{1,4}$/.test(w) || ORDINAL.test(w) || /^w\d{1,2}$/.test(w) || isMonth(w) || /^\d{1,4}[年년月월日일]/.test(w);
    while (i < toks.length && !isDateTok(toks[i].w)) { if (++skipped > 4 || toks[i].w.length > 14) break; i++; }
    if (i >= toks.length || !isDateTok(toks[i].w)) continue;
    let j = i, endTok = i, nums = 0, months = 0, big = 0;
    for (; j < toks.length; j++) {
      const t = toks[j];
      if (j > i && /[.!?;]\s+\p{Lu}|[\n]/u.test(s.slice(toks[j - 1].b, t.a)) && !/^[.]\s?$/.test(s.slice(toks[j - 1].b, t.a))) break;
      if (j > i && t.a - toks[j - 1].b > 4) break;
      if (isDateTok(t.w)) { endTok = j; if (isMonth(t.w)) months++; else { nums++; if (/^\d{4}$/.test(t.w)) big++; } }
      else if (CONNECT.has(t.w) && j + 1 < toks.length) continue;
      else break;
    }
    if (!((months && nums) || (!months && nums >= 3) || (nums >= 2 && big))) continue;
    const a = toks[i].a, b = toks[endTok].b;
    out.push({ start: a, end: b, type: 'DOB', value: s.slice(a, b) });
    lastEnd = b;
  }
}

// ── 3. names ─────────────────────────────────────────────────────────────────────────────────────────────────────────
// Cues for scripts without capital letters. After one, the next words are a name (never more than three; up to five when a
// particle such as Arabic "bin" joins them).
const UNCASED_CUES = `रोगी मरीज मरीज़ नाम পেশেন্ট রোগী রোগীর নাম நோயாளி பெயர் პაციენტი სახელი המטופל מטופל מטופלת שם שמי بیمار مریض اسم نام اسمي اسمه ታካሚ អ្នកជំងឺ လူနာ රෝගියා દર્દી రోగి ರೋಗಿ രോഗി ਮਰੀਜ਼ पेशेंट श्री श्रीमती सुश्री`.split(/\s+/).filter(Boolean);
const UNCASED_CUE_RE = new RegExp(`(?<![\\p{L}\\p{M}])(?:${[...new Set(UNCASED_CUES)].sort((a, b) => b.length - a.length).join('|')})(?![\\p{L}\\p{M}])`, 'gu');
// Thai (and similar) write no spaces, so the cue may be glued to the next word
const NOSPACE_CUE_RE = /(?:ผู้ป่วย|คนไข้|ผมชื่อ|ฉันชื่อ|ดิฉันชื่อ|ชื่อ)/gu;
// Arabic: the cue is the definite noun; a name there is taken only when a particle (bin, ibn, abd ...) makes it longer than two words
const AR_CUE_RE = /(?<![\p{L}\p{M}])(?:المريض|المريضه|المريضة|المراجع|المراجعه|المراجعة|اسمي|اسمه|اسمها|الاسم)(?![\p{L}\p{M}])/gu;
const AR_PART = new Set(['بن', 'ابن', 'بنت', 'ابو', 'أبو', 'ام', 'أم', 'عبد', 'بو', 'ال']);
// words that end a name (function words of those scripts), so "patient Ravi Kumar was admitted" stops after Kumar
const NAME_STOP = new Set(`को के की ने से का है हैं में और था थी भर्ती এর কে ও আছে হয়েছে ভর্তি ஒரு உள்ளார் வந்தார் என்பவர் அனுமதிக்கப்பட்டார் არის იყო და ที่ ได้ มา ไป ใน และ เมื่อ มี เป็น จะ ต้อง อยู่ ถูก ของ กับ แล้ว של הוא היא עם את הגיע בא ואת هو هي في من على الى إلى مع کرد است را در به با که و يطلب تطلب يريد تريد`.split(/\s+/));
const SCRIPT_UNCASED = /[֐-׿ऀ-෿฀-໿ༀ-႟Ⴀ-ჿሀ-፿ក-៿؀-ۿ]/;
function wordsAfter(s, i, max, allowParticles) {
  const words = [];
  let p = i;
  while (words.length < max && p < s.length) {
    const wm = /^[\p{L}\p{M}]+(?:['’‌‍][\p{L}\p{M}]+)*/u.exec(s.slice(p, p + 40));
    if (!wm) break;
    const w = wm[0];
    if (NAME_STOP.has(w) || /^[A-Za-z0-9]/.test(w) || !SCRIPT_UNCASED.test(w) || w.length < 2) break;
    words.push({ a: p, b: p + w.length, w });
    p += w.length;
    if (s[p] !== ' ' && s[p] !== ' ') break;
    p++;
    if (allowParticles && AR_PART.has(words.at(-1).w)) max = Math.max(max, words.length + 2);
  }
  return words;
}
function uncasedNameAfterCue(s, out) {
  if (SCRIPT_UNCASED.test(s)) {
    const push = words => { if (words.length) out.push({ start: words[0].a, end: words.at(-1).b, type: 'NAME', value: s.slice(words[0].a, words.at(-1).b) }); };
    for (const re of [UNCASED_CUE_RE, NOSPACE_CUE_RE]) {
      for (const m of s.matchAll(re)) {
        let i = m.index + m[0].length;
        // skip punctuation and a second cue word ("ผู้ป่วยชื่อ", "שם המטופל:")
        for (let k = 0; k < 3; k++) {
          while (i < s.length && /[\s:：,،\-–.]/.test(s[i])) i++;
          const again = /^(?:ผู้ป่วย|คนไข้|ชื่อ|המטופל|מטופל|שם|नाम|নাম|பெயர்|სახელი)/u.exec(s.slice(i, i + 16));
          if (again && (re === NOSPACE_CUE_RE || !/[\p{L}\p{M}]/u.test(s[i + again[0].length] || ' '))) i += again[0].length; else break;
        }
        push(wordsAfter(s, i, 3, false));
      }
    }
    if (/[؀-ۿ]/.test(s)) for (const m of s.matchAll(AR_CUE_RE)) {
      let i = m.index + m[0].length;
      while (i < s.length && /[\s:：,،\-–.]/.test(s[i])) i++;
      const words = wordsAfter(s, i, 3, true);
      if (words.length >= 3 && words.slice(1).some(x => AR_PART.has(x.w))) push(words);
    }
  }
  // Japanese: 患者の山本健一さん, お客様の田中花子様
  if (/[぀-鿿]/.test(s)) for (const m of s.matchAll(/(?:患者|患者様|お客様|ご本人|契約者|被保険者)の([一-鿿々]{2,4}(?:\s?[一-鿿々]{1,3})?|[ァ-ー]{2,10})(?=さん|様|氏|が|は|を|に|の|、|。|$|\s)/gu)) {
    const st = m.index + m[0].indexOf(m[1]);
    out.push({ start: st, end: st + m[1].length, type: 'NAME', value: m[1] });
  }
}
// Cased scripts: after a title or a patient / intro cue, a name runs over lower-case particles and a "Surname, Given" tail.
const PARTICLE = new Set('de del della dei di da das dos do du des la le les el al bin ibn bint binti ben bar van von vom der den ter ten ni ní nic mac mc o ó y e i st san santa'.split(' '));
const CAP_WORD = /^\p{Lu}[\p{L}'’]*(?:-\p{Lu}?[\p{L}'’]+){0,3}\.?$/u;
const NAME_CUE_LATIN = /(?<![\p{L}\p{N}])(?:mr|mrs|ms|miss|mx|dr|prof|sr|sra|srta|herr|frau|mme|monsieur|madame|signor|signora|sig|patient|paciente|patiente|patiënt|pacjent|pasien|hasta|bệnh nhân|name|nombre|nom|naam|imię|imie|nama|isim|my name is|i am|i'm|this is|soy|me llamo|je m'appelle|je suis|ich bin|ich heiße|mijn naam is|nazywam się|nama saya|adım|ismim)\.?[ \t]*[:\-]?[ \t]+/giu;
function latinNamesAfterCue(s, out, cap) {
  if (!/\p{Lu}/u.test(s)) return;
  for (const m of s.matchAll(NAME_CUE_LATIN)) {
    let p = m.index + m[0].length;
    const words = [];
    for (let guard = 0; guard < 8 && p < s.length; guard++) {
      const wm = /^[\p{L}'’.-]+/u.exec(s.slice(p, p + 40));
      if (!wm) break;
      const w = wm[0].replace(/[.,]+$/, '');
      const lw = foldKeep(w);
      const isCap = CAP_WORD.test(w) && !cap.has(lw) && !/^\p{Lu}{2,4}$/u.test(w);
      const isPart = PARTICLE.has(lw);
      if (!isCap && !isPart) break;
      if (isPart && words.length === 0 && !/^(?:de|del|van|von|da|di|la|le|el|al|bin|ibn|ter|ten)$/.test(lw)) break;
      words.push({ a: p, b: p + w.length, part: isPart });
      p += wm[0].length;
      // a comma followed by one more capitalised word: "de la Cruz-Ñandú, Joaquín"
      if (s[p] === ' ' || s[p] === '\t') p++;
      else if (s[p] === ',' && words[0].part && words.some(x => !x.part) && /^[ \t]\p{Lu}\p{Ll}/u.test(s.slice(p + 1, p + 4))) { p++; while (s[p] === ' ') p++; }
      else break;
      if (words.length >= 6) break;
    }
    while (words.length && words.at(-1).part) words.pop();
    if (!words.some(x => !x.part)) continue;
    out.push({ start: words[0].a, end: words.at(-1).b, type: 'NAME', value: s.slice(words[0].a, words.at(-1).b) });
  }
}
// two capitalised words joined by a lower-case particle, anywhere: "Ludwig van Beethoven", "Anais de Villeneuve"
const PARTICLE_RUN = /(?<![\p{L}\p{N}])(\p{Lu}[\p{Ll}'’-]{1,30})((?:\s+(?:de|del|della|di|da|van|von|der|den|bin|ibn|ter|ten|la|le|el|al|dos|das|du|ni|ní)){1,2}\s+\p{Lu}[\p{Ll}'’-]{1,30}(?:-\p{Lu}?[\p{Ll}'’]{1,30})?)(?![\p{L}\p{N}])/gu;
function particleRuns(s, out, common) {
  if (!/\s(?:de|del|della|di|da|van|von|der|den|bin|ibn|ter|ten|la|le|el|al|dos|das|du|ni|ní)\s+\p{Lu}/u.test(s)) return;
  for (const m of s.matchAll(PARTICLE_RUN)) {
    const first = foldKeep(m[1]);
    if (common.has(first)) continue;
    out.push({ start: m.index, end: m.index + m[0].length, type: 'NAME', value: m[0] });
  }
}

// ── 4. diagnoses in 30 languages (data) ────────────────────────────────────────────────────────────────────────────────
// Entries are separated by commas. A single word is a stem (matched at a word start, with an ending of up to 7 letters; up to
// 2 for a stem of 5 letters or fewer); an entry with spaces is a phrase. Thai, Chinese, Japanese and Korean entries match
// anywhere in a run (those scripts have no spaces).
const COND_LIST = `
tieu duong, ung thu, huyet ap, dai thao duong, tram cam, dong kinh, dot quy, nhoi mau co tim, sa sut tri tue, mo mau, serangan jantung, penyakit jantung, sakit jantung, gagal ginjal, kolesterol tinggi,
diabete, diabetes, diabet, suikerziekte, sukkersyge, cukrzyc, cukrovk, cukorbeteg, kencing manis, seker hastalig, diyabet, kisukari, sakit gula,
hypertens, hipertens, ipertension, bluthochdruck, hoher blutdruck, vysoky tlak, magas vernyomas, nadcisnien, tansiyon, verenpainetauti, hojt blodtryk, hogt blodtryck, hoyt blodtrykk, hoge bloeddruk, darah tinggi, shinikizo la damu, altapresyon, mataas na presyon,
cancer, cancro, kanker, kanser, kreft, krebs, rakovin, syopa, daganat, saratani, tumor, tumour, tumore,
asthm, asztma, astim, hika, pumu, hen suyen,
depress, depresi, depresj, depresszi, masennus,
epilep, kifafa,
infarct, infarto, infarkt, herzinfarkt, hjerteinfarkt, sydaninfarkti, zawal, nhoi mau, atake sa puso, miokard,
schlaganfall, ictus, beroerte, hjerneslag, udar, mrtvic, aivohalvaus, agyvervezes, accident vascular, stroke,
hepatit, hepatite, hepatitis, hepatitt, hepatiitti, zapalenie watroby, zloutenk, viem gan,
tuberc, tubercul, tuberkul, tuberkuloz, verem, gruzlic, lao phoi, kifua kikuu,
schizophren, schizofren, skizofren, esquizofren, skitsofren, tam than phan liet,
alzheimer, demen, demenc, dementia,
bipolar, angststorung, anxiete, ansiedad, ansiedade, ansiolit,
herzinsuffizienz, niereninsuffizienz, insuffisance cardiaque, insuficiencia cardiaca, insuficiencia renal,
cholesterol, cholesterin, kolesterol, kolesterool,
schwanger, grossesse, embarazo, gravidez, gravidanza, zwanger, ciaza, tehotenstv, terhesseg, sarcina, hamile, raskaana, ujauzito, mimba, buntis, kehamilan,
arthrose, artrite, artrosis, arthritis, arthrite,
anemi, anaemi, migraine, migrana, migren, sclerose, esclerosis, thyroid, schilddruse, tiroid, tireoid,
διαβητ, υπερταση, καρκιν, ασθμα, καταθλιψ, επιληψ, εμφραγμα, εγκεφαλικ, ηπατιτιδ, φυματιωσ, σχιζοφρενει, αλτσχαιμερ, εγκυμοσυν, χοληστερ, ειδς,
діабет, гіпертон, гіпертенз, астм, депресі, інфаркт, інсульт, гепатит, туберкульоз, шизофрені, альцгеймер, деменці, вагітн, холестерин, епілепс,
диабет, гипертон, астм, депресс, эпилеп, инфаркт, инсульт, гепатит, туберкулез, шизофрен, деменци, беременн, холестерин,
סוכרת, לחץ דם, סרטן, אסטמה, דיכאון, איידס, אפילפסיה, התקף לב, שבץ, הפטיטיס, שחפת, סכיזופרניה, אלצהיימר, דמנציה, הריון, כולסטרול,
ديابت, سكري, السكري, سرطان, ربو, ضغط الدم, اكتئاب, ايدز, صرع, جلطه, سكته, التهاب الكبد, فصام, الزهايمر, خرف, كوليسترول,
فشار خون, افسردگي, اسكيزوفرني, الزايمر, زوال عقل, باردار, هپاتيت, ديابت,
मधुमेह, डायबिटीज, उच्च रक्तचाप, रक्तचाप, कैंसर, दमा, अस्थमा, अवसाद, डिप्रेशन, एचआईवी, एड्स, मिर्गी, दिल का दौरा, हृदय रोग, स्ट्रोक, लकवा, हेपेटाइटिस, तपेदिक, सिज़ोफ्रेनिया, अल्ज़ाइमर, गर्भवती, कोलेस्ट्रॉल,
ডায়াবেটিস, উচ্চ রক্তচাপ, ক্যান্সার, হাঁপানি, অ্যাজমা, বিষণ্ণতা, ডিপ্রেশন, এইচআইভি, এইডস, মৃগী, হার্ট অ্যাটাক, স্ট্রোক, হেপাটাইটিস, যক্ষ্মা, সিজোফ্রেনিয়া, আলঝেইমার, গর্ভবতী, কোলেস্টেরল,
நீரிழிவு, சர்க்கரை நோய், இரத்த அழுத்தம், புற்றுநோய், ஆஸ்துமா, மன அழுத்தம், எச்ஐவி, எய்ட்ஸ், வலிப்பு, மாரடைப்பு, பக்கவாதம், மஞ்சள் காமாலை, காசநோய், மனச்சிதைவு, அல்சைமர், கர்ப்பம்,
ქრონიკული, დიაბეტ, კიბო, ასთმა, დეპრესია, ეპილეფსია, ინფარქტ, ინსულტ, ჰეპატიტ, ტუბერკულოზ, შიზოფრენია
`.split(',').map(x => fold1(x.trim().replace(/\s+/g, ' '))).filter(x => x.length >= 3);
// short ones that must stand alone (a stem of 3-4 letters would match inside other words)
const COND_SHORT = ['hiv', 'aids', 'sida', 'vih', 'vvu', 'ptsd', 'adhd', 'copd', 'tbc', 'rak', 'avc', 'ictus', 'ειδς', 'ایدز', 'ايدز', 'снид', 'спид', 'віл', 'вич'];
const COND_NOSPACE = `เบาหวาน, ความดันโลหิตสูง, ความดัน, มะเร็ง, หอบหืด, ซึมเศร้า, เอชไอวี, เอดส์, ลมชัก, โรคหัวใจ, หัวใจวาย, อัมพาต, หลอดเลือดสมอง, ตับอักเสบ, วัณโรค, จิตเภท, อัลไซเมอร์, ตั้งครรภ์, ไขมันในเลือด,
糖尿病, 高血压, 癌症, 哮喘, 抑郁症, 艾滋病, 癫痫, 心脏病, 中风, 肝炎, 结核, 精神分裂, 痴呆, 怀孕, 高血壓, 精神分裂症, 失智症,
高血圧, 喘息, うつ病, エイズ, てんかん, 心臓病, 脳卒中, 結核, 統合失調症, 認知症, 妊娠,
당뇨, 고혈압, 유방암, 폐암, 위암, 간암, 대장암, 전립선암, 췌장암, 자궁암, 갑상선암, 백혈병, 림프종, 천식, 우울증, 에이즈, 간질, 뇌전증, 심근경색, 심장병, 뇌졸중, 중풍, 간염, 결핵, 조현병, 정신분열, 치매, 알츠하이머, 임신, 고지혈증, 콜레스테롤`.split(',').map(x => x.trim()).filter(x => x.length >= 2);
const escRe = x => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const SINGLE = [...new Set(COND_LIST.filter(w => !w.includes(' ')))].sort((a, b) => b.length - a.length);
const PHRASES = [...new Set(COND_LIST.filter(w => w.includes(' ')))].sort((a, b) => b.length - a.length);
const PRE = '(?<![\\p{L}\\p{M}\\p{N}])(?:ال|وال|بال|لل|و)?';
const STEM_LONG = new RegExp(`${PRE}(?:${SINGLE.filter(w => w.length > 5).map(escRe).join('|')})[\\p{L}\\p{M}]{0,7}`, 'gu');
const STEM_SHORT = new RegExp(`${PRE}(?:${SINGLE.filter(w => w.length <= 5).map(escRe).join('|')})[\\p{L}\\p{M}]{0,2}(?![\\p{L}\\p{M}])`, 'gu');
const PHRASE_RE = new RegExp(`${PRE}(?:${PHRASES.map(escRe).join('|')})[\\p{L}\\p{M}]{0,5}(?![\\p{L}\\p{M}\\p{N}])`, 'gu');
// medicines by their ending (language independent): -vir, -mab, -pril, -sartan, -olol, -statin, -azole, -cillin, -mycin ...
const DRUG_RE = /(?<![\p{L}\p{N}])[\p{L}]{3,20}(?:vir|mab|pril|sartan|olol|statin|azole|cillin|mycin|zepam|triptan|prazole|tidine|gliptin|glutide|formin|dronate|setron|oxetine|zapine|apin|tinib|oxacin|parin|barbital)(?![\p{L}\p{N}])/gu;
const EXACT_RE = new RegExp(`(?<![\\p{L}\\p{M}\\p{N}])(?:${COND_SHORT.map(x => escRe(fold1(x))).join('|')})(?:-[\\p{L}]+)?(?![\\p{L}\\p{M}\\p{N}])`, 'gu');
const NOSPACE_RE = new RegExp([...new Set(COND_NOSPACE)].sort((a, b) => b.length - a.length).map(escRe).join('|'), 'gu');
function diagnoses(s, f, out) {
  for (const m of f.matchAll(DRUG_RE)) if (m[0].length >= 8) out.push({ start: m.index, end: m.index + m[0].length, type: 'CLINICAL', value: s.slice(m.index, m.index + m[0].length) });
  for (const re of [STEM_LONG, STEM_SHORT, PHRASE_RE, EXACT_RE]) for (const m of f.matchAll(re)) out.push({ start: m.index, end: m.index + m[0].length, type: 'CLINICAL', value: s.slice(m.index, m.index + m[0].length) });
  if (/[฀-๿぀-鿿가-힯]/.test(s)) for (const m of s.matchAll(NOSPACE_RE)) out.push({ start: m.index, end: m.index + m[0].length, type: 'CLINICAL', value: m[0] });
}

/**
 * Structural spans for `s` (NFKC-folded text, digits already 0-9): labelled identifiers, birth dates, names after a cue,
 * and (phi mode) diagnoses. `common` is the seal's set of common words (never a name).
 */
export function structuralSpans(s, { mode = 'pii', names = true, common = new Set() } = {}) {
  const out = [];
  if (!s || s.length < 3) return out;
  const f = foldKeep(s);
  const g = f.length === s.length ? f : s.toLowerCase();
  labelledIds(s, g, out);
  datesAfterBirth(s, g, out);
  emails(s, out);
  if (names) { uncasedNameAfterCue(s, out); latinNamesAfterCue(s, out, common); particleRuns(s, out, common); }
  if (mode === 'phi') diagnoses(s, g, out);
  return out;
}
