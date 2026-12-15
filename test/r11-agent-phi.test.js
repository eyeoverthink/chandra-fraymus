// Round-11 agents audit (2026-12-09): PHI that reached the model. 14 of 46 probes leaked, and the security auditor found a
// lower-case name, an Australian Medicare number and a UK postcode. Each class is sealed now; the cost stays linear.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createPhiSeal, detectPhi } from '../server/privacy/phi-seal.js';

const seal = (t, mode = 'phi') => createPhiSeal({ mode }).sealText(t);
const leaks = (cases, mode = 'phi') => cases.filter(([t, secret]) => seal(t, mode).includes(secret)).map(([t]) => t);

test('MR# medical record numbers, UK National Insurance numbers and patient ids inside a URL path are sealed', () => {
  assert.deepEqual(leaks([
    ['MR# 00491827 please pull', '00491827'], ['mr#00491827', '00491827'], ['MR # 77-120934 was seen today', '120934'], ['MR No. 4408123', '4408123'],
    ['NI number QQ 12 34 56 C', '12 34 56'], ['national insurance AB123456C', '123456'], ['my NINO is JG 10 32 45 B', '10 32 45'], ['NI QQ123456C on the form', '123456'],
    ['https://portal.example.org/patient/883112/results', '883112'], ['see /members/55120934/claims', '55120934'], ['GET /api/v1/patients/1048832', '1048832'],
  ], 'pii'), []);
  // a bare reference with no such label is not guessed at
  assert.equal(seal('reference AB12 is on order 12', 'pii'), 'reference AB12 is on order 12');
  assert.equal(seal('see https://example.org/products/883112/photos', 'pii'), 'see https://example.org/products/883112/photos');
});

test('Korean resident registration numbers and Chinese national ID numbers are sealed (labelled or by their own check)', () => {
  assert.deepEqual(leaks([
    ['주민등록번호 840307-1234567', '1234567'], ['제 주민번호는 840307-2345678 입니다', '2345678'], ['RRN 8403071234567', '1234567'],
    ['身份证号 11010519840307123X', '19840307123X'], ['身份证：110105198403071234', '198403071234'], ['我的身份证号码是11010519491231002X', '19491231002X'],
    ['ID card 44030119900101001X', '19900101001X'],
  ]), []);
  // a long number that is not an ID stays
  assert.equal(seal('order 20240315123456 shipped', 'pii'), 'order 20240315123456 shipped');
});

test('GPS coordinates and dates written 07-Mar-84 or in Arabic-Indic digits are sealed', () => {
  assert.deepEqual(leaks([
    ['she is at 40.7128, -74.0060 right now', '74.0060'], ['location 51.507351,-0.127758', '0.127758'], ['pin: -33.868820, 151.209290', '151.209290'],
    ['DOB 07-Mar-84', '07-Mar-84'], ['born 7/Mar/1984', 'Mar/1984'], ['تاريخ الميلاد ٠٧/٠٣/١٩٨٤', '١٩٨٤'], ['تاریخ تولد ۰۷/۰۳/۱۹۸۴', '۱۹۸۴'],
  ]), []);
  // version numbers and prices are not coordinates
  for (const t of ['version 12.345, build 67.8', 'total 1.250,00 EUR', 'range 3.14159 to 2.71828']) assert.equal(seal(t, 'pii'), t, t);
});

test('names in Chinese and Arabic after a patient word are sealed, and every part of a hyphenated surname', () => {
  assert.deepEqual(leaks([
    ['患者李明想改约', '李明'], ['病人王小红今天来', '王小红'], ['患者张伟，男，45岁', '张伟'], ['المريض محمد الراشد يطلب موعدا', 'الراشد'], ['المريضة فاطمة الزهراء تطلب موعدا', 'الزهراء'],
    ['اسمي أحمد بن علي وأريد موعدا', 'بن علي'], ['Patient Mrs. Okonkwo-Adeyemi called about her results', 'Adeyemi'], ['Patient Okonkwo-Adeyemi called', 'Okonkwo'],
    ['Paciente García-Márquez pide cita', 'Márquez'],
  ], 'pii'), []);
  for (const t of ['患者情報を更新してください', '请问患者可以几点来', 'المريض يطلب موعدا', 'المريض في الغرفة', '病人需要预约']) assert.equal(seal(t, 'pii'), t, t);
});

test('a lower-case full name after a patient or name word is sealed; ordinary lower-case sentences are not', () => {
  assert.deepEqual(leaks([
    ['patient ngozi okafor-adeyemi has diabetes', 'ngozi'], ['patient ngozi okafor-adeyemi has diabetes', 'okafor'], ['client maria elena gonzalez wants to move her visit', 'gonzalez'],
    ['mr john kowalski called back', 'kowalski'], ['customer priya raman asked for a refund', 'raman'], ['name: ngozi okafor', 'okafor'],
  ], 'pii'), []);
  for (const t of ['patient has diabetes', 'patient called back yesterday', 'patient wants to reschedule the visit', 'the patient portal is down', 'client needs a refund', 'customer service is closed on sunday']) assert.equal(seal(t, 'pii'), t, t);
});

test('an Australian Medicare number and the postcode of a UK home address are sealed', () => {
  assert.deepEqual(leaks([
    ['Medicare 2123 45670 1', '45670'], ['medicare card number 2123456701', '2123456701'], ['my medicare is 2123 45670 1 and the ref is 2', '45670'],
    ['lives at 221B Baker Street, London NW1 6XE', 'NW1 6XE'], ['address: 10 Downing Street London SW1A2AA', 'SW1A2AA'], ['her home address is M1 1AE', 'M1 1AE'], ['wohnt in EC1A 1BB', 'EC1A 1BB'],
    ['Patient lives at 14 Elm Road, Leeds LS6 2AB', 'LS6 2AB'],
  ], 'pii'), []);
  // a bare postcode (a clinic's own, in directions) stays, as the round-8 test says; so do a bare number that fails the Medicare check and codes that are not postcodes
  assert.equal(seal('postcode SW1A 1AA, room 4B', 'pii'), 'postcode SW1A 1AA, room 4B');
  assert.equal(seal('ref 2123 45671 1 shipped', 'pii'), 'ref 2123 45671 1 shipped');
  for (const t of ['room A1 2bc', 'model XJ9 4PQR', 'sku AB12 3CDE']) assert.equal(seal(t, 'pii'), t, t);
});

test('diagnoses written in Japanese, Chinese, Arabic and Russian are sealed in phi mode', () => {
  assert.deepEqual(leaks([
    ['患者は統合失調症でリスペリドンを服用', '統合失調症'], ['患者は糖尿病と高血圧があります', '糖尿病'], ['乳がんの手術を受けました', '乳がん'], ['うつ病で通院しています', 'うつ病'],
    ['患者患有乳腺癌', '乳腺癌'], ['他有糖尿病和高血压', '糖尿病'], ['被诊断为抑郁症', '抑郁症'], ['她是艾滋病患者', '艾滋病'],
    ['المريض مصاب بالسرطان', 'السرطان'], ['لديه مرض السكري', 'السكري'], ['تشخيصه الاكتئاب الحاد', 'الاكتئاب'], ['مصابة بالربو', 'الربو'],
    ['у него ВИЧ и он принимает лечение', 'ВИЧ'], ['у неё диабет и гипертония', 'диабет'], ['диагноз: шизофрения', 'шизофрения'], ['болеет раком лёгких', 'раком'], ['у пациента депрессия', 'депрессия'],
  ]), []);
  // ordinary text in those scripts is left alone
  for (const t of ['予約を木曜日に変更したいです', '请把我的预约改到星期四下午', 'هل يمكنني تغيير موعدي إلى يوم الخميس؟', 'Хочу перенести запись на четверг']) assert.equal(seal(t, 'phi'), t, t);
});

test('the new patterns keep the seal linear: 100 KB of mixed text in well under 400 ms', () => {
  const unit = 'Patient 患者李明 المريض محمد الراشد MR# 00491827 NI QQ 12 34 56 C 40.7128, -74.0060 /patient/883112/x 2123 45670 1 NW1 6XE 糖尿病 диабет ngozi okafor ';
  for (const [label, text] of [['mixed', unit.repeat(Math.ceil(100_000 / unit.length))], ['digits', '1 2 3 4 5 6 7 8 9 0 '.repeat(5000)], ['dashes', 'MR#-'.repeat(25000)], ['postcodes', 'AB1 2CD '.repeat(12500)], ['arabic', 'المريض '.repeat(14000)], ['han', '患者李'.repeat(33000)]]) {
    const t0 = performance.now();
    detectPhi(text, { mode: 'phi' });
    const ms = performance.now() - t0;
    assert.ok(ms < 400, `${label}: 100 KB took ${ms.toFixed(0)} ms`);
  }
});
