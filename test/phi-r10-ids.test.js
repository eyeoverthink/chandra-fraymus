// Round-10 fix A7: PHI leaks the round-10 audit found: DD.MM.YYYY dates of birth near birth words, the Brazilian CPF, zero-width
// characters inside an identifier, digits written one at a time, CJK / Hangul names, street addresses with a house number, and a
// subject name written lower case or with a hyphen turned into a space.
import test from 'node:test';
import assert from 'node:assert/strict';
import { detectPhi, createPhiSeal, cpfValid } from '../server/privacy/phi-seal.js';

const ZW = '​';
const sealed = (t, mode = 'pii') => { let s = t; for (const x of [...detectPhi(t, { mode })].sort((a, b) => b.start - a.start)) s = s.slice(0, x.start) + `<${x.type}>` + s.slice(x.end); return s; };
const leaks = (t, secrets, mode) => { const s = sealed(t, mode); return secrets.filter(x => s.includes(x)); };

test('a date of birth after a birth word in any language is sealed (DD.MM.YYYY, DD-MM-YYYY, DD/MM/YYYY)', () => {
  for (const [t, d] of [
    ['Der Patient ist geboren am 12.03.1985', '12.03.1985'], ['Geburtsdatum: 04.11.1972', '04.11.1972'], ['Frau Weber, geb. 7.11.1962', '7.11.1962'],
    ['Mijn geboortedatum is 21-06-1990', '21-06-1990'], ['Il est né le 18.09.1969', '18.09.1969'], ['Date de naissance : 30/01/1958', '30/01/1958'],
    ['Sono nato il 09.05.1981', '09.05.1981'], ['data de nascimento: 05/10/1966', '05/10/1966'], ['Doğum tarihi: 17.03.1979', '17.03.1979'],
    ['data urodzenia 28.02.1984', '28.02.1984'], ['Дата рождения: 02.09.1975', '02.09.1975'], ['生年月日 1990年4月1日 です', '1990年4月1日'], ['出生日期：1985年11月23日', '1985年11月23日'],
    ['생년월일 1988년 3월 5일', '1988년 3월 5일'],
  ]) assert.deepEqual(leaks(t, [d]), [], t);
  // a date that is not a birth date stays readable in pii mode
  assert.match(sealed('The meeting is on 12.03.2026 at the clinic'), /12\.03\.2026/);
});

test('a Brazilian CPF is sealed with its check digits, by label in any form, and a wrong check digit is not guessed', () => {
  assert.equal(cpfValid('12345678909'), true); assert.equal(cpfValid('11144477735'), true); assert.equal(cpfValid('12345678910'), false); assert.equal(cpfValid('11111111111'), false);
  for (const [t, d] of [['CPF 123.456.789-09', '123.456.789-09'], ['meu documento é 111.444.777-35 ok', '111.444.777-35'], ['CPF: 52998224725', '52998224725'], ['cpf 935-411-347-80', '935-411-347-80']]) assert.deepEqual(leaks(t, [d]), [], t);
  assert.match(sealed('reference 123.456.789-10 was typed wrong'), /123\.456\.789-10/);
});

test('zero-width characters inside an identifier do not hide it (and the span covers them)', () => {
  for (const [t, d] of [
    ['SSN 536' + ZW + '-22-4471 on file', '4471'], ['my ssn is 536-22‍-4471', '4471'], ['ssn: 5' + ZW + '3' + ZW + '6-22-4471', '4471'], ['SSN 536⁠-22-⁠' + '4471', '4471'],
    ['MRN: 77‌120934', '120934'], ['mail jane.doe' + ZW + '@example.org please', 'jane.doe'], ['card 4111' + ZW + ' 1111 1111 1111', '1111 1111'], ['call me on +1 415' + ZW + ' 555 0132', '555 0132'],
  ]) assert.deepEqual(leaks(t, [d]), [], t);
  const t = 'SSN 536' + ZW + '-22-4471 on file', sp = detectPhi(t).find(x => /4471/.test(x.value));
  assert.equal(t.slice(sp.start, sp.end), sp.value);   // spans are in the text as written
  assert.ok(sp.value.includes(ZW));
});

test('identifiers written one digit at a time, and a label written one letter at a time, are sealed', () => {
  for (const [t, d] of [['S S N 5 3 6 2 2 4 4 7 1', '4 4 7 1'], ['my social is 5 3 6 - 2 2 - 4 4 7 1', '4 4 7 1'], ['MRN 7 7 1 2 0 9 3 4', '1 2 0 9 3 4'], ['phone 4 1 5 5 5 5 0 1 3 2', '5 5 5 0 1 3 2'], ['card 4 1 1 1 1 1 1 1 1 1 1 1 1 1 1 1', '1 1 1 1 1 1']]) assert.deepEqual(leaks(t, [d]), [], t);
  assert.match(sealed('I need 3 4 5 sheets of paper'), /3 4 5 sheets/);
});

test('names written in Japanese, Chinese and Korean after a name or patient word are sealed; plain sentences are not', () => {
  for (const [t, n] of [['患者 田中太郎 さんの予約をお願いします', '田中太郎'], ['名前は山田花子です', '山田花子'], ['私の名前は佐藤健です', '佐藤健'], ['患者姓名：王小明', '王小明'], ['我叫李伟，想预约', '李伟'], ['病人叫陈静，今年八岁', '陈静'],
    ['환자 이름 김민수', '김민수'], ['저는 박지훈입니다', '박지훈'], ['患者名：高橋 健', '高橋']]) assert.deepEqual(leaks(t, [n]), [], t);
  for (const t of ['予約を木曜日の午前に変更できますか？', '请问诊所周六几点开门？', '我叫了一辆出租车', '저는 아파요', '患者情報を更新してください', '姓名栏填写完毕', '我的名字是什么意思', '환자 정보를 확인해 주세요', '보호자 동의서를 보내 주세요', '名前を教えてください']) assert.equal(sealed(t), t, t);
});

test('a street address with a house number is sealed in German, Dutch, Spanish, French, Italian, Portuguese and English', () => {
  for (const [t, a] of [['Ich wohne in der Hauptstraße 12 in Berlin', 'Hauptstraße 12'], ['Musterstr. 5a, 50667 Köln', 'Musterstr. 5a'], ['Am Lindenweg 7', 'Lindenweg 7'], ['vivo en Calle Mayor 14, 3º B', 'Calle Mayor 14'],
    ["j'habite au 15 rue de la Paix", '15 rue de la Paix'], ['abito in Via Roma 23', 'Via Roma 23'], ['moro na Rua das Flores 100', 'Rua das Flores 100'], ['Kerkstraat 45 in Utrecht', 'Kerkstraat 45'],
    ['I live at 221B Baker Street', '221B Baker Street'], ['ship to 1600 Pennsylvania Ave', '1600 Pennsylvania Ave'], ['at 14 Elm Road, Leeds', '14 Elm Road']]) assert.deepEqual(leaks(t, [a]), [], t);
  // the postcode and city after the street go with it; a native-script name in brackets after a Latin name is the same person
  assert.deepEqual(leaks('lives Hauptstraße 12, 10115 Berlin, tel', ['10115', 'Hauptstraße 12']), []);
  assert.deepEqual(leaks('Yuki Tanaka (田中ゆき) came in', ['田中ゆき']), []);
  for (const t of ['The Hauptstraße is closed today', 'Please go to Room 12 on the second floor', 'See chapter 5 of the leaflet', 'take the Route 66 exit', 'Take 2 tablets at 12:30 with food']) assert.equal(sealed(t), t, t);
});

test('a session with a known subject: lower case, hyphen as space, upper case; street and CJK date; round trip', () => {
  const s = createPhiSeal({ mode: 'phi', subject: { id: 'p9', name: 'Katharina Lindqvist-Amari' } });
  for (const [m, secrets] of [['katharina lindqvist amari called again about her results', ['katharina', 'lindqvist', 'amari']], ['Lindqvist Amari, Katharina is the patient', ['Lindqvist', 'Amari', 'Katharina']],
    ['KATHARINA LINDQVIST-AMARI', ['KATHARINA', 'LINDQVIST']], ['Sie wohnt in der Gartenstraße 12 in Hamburg', ['Gartenstraße 12']], ['生年月日 1990年4月1日', ['1990年4月1日']], ['geboren am 04.03.1981', ['04.03.1981']], ['ssn 536' + ZW + '-22-4471', ['4471']]]) {
    const o = s.sealText(m);
    assert.deepEqual(secrets.filter(x => o.includes(x)), [], m);
  }
  const fresh = createPhiSeal({ mode: 'phi', subject: { id: 'p9', name: 'Katharina Lindqvist-Amari' } });
  const text = 'katharina lindqvist amari called again about her results';
  assert.equal(fresh.unsealText(fresh.sealText(text)).toLowerCase(), text);
});

test('linear time on the new shapes (100 KB under 400 ms, 200 KB under 3x)', () => {
  const units = { digitsSpaced: '1 2 3 4 5 6 7 8 9 0 ', zw: '536' + ZW + '-22' + ZW + '-4471 ', sss: 'S S N ', cjk: '患者田中', streets: 'Hauptstraße ', dates: 'geboren am 12.03.1985 ', cpf: '123.456.789-0 ', zwOnly: ZW, spaces: '1' + ' '.repeat(40), names: '我叫李伟 ', hangul: '환자 이름 김민수 ' };
  for (const [name, unit] of Object.entries(units)) {
    const mk = n => unit.repeat(Math.ceil(n / unit.length));
    detectPhi(mk(2000), { mode: 'phi' });
    const t1 = performance.now(); detectPhi(mk(100_000), { mode: 'phi' }); const a = performance.now() - t1;
    const t2 = performance.now(); detectPhi(mk(200_000), { mode: 'phi' }); const b = performance.now() - t2;
    assert.ok(a < 400, `${name} 100 KB took ${a.toFixed(0)} ms`);
    assert.ok(b < Math.max(3 * a, 400), `${name} 200 KB took ${b.toFixed(0)} ms vs ${a.toFixed(0)} ms for 100 KB`);
  }
});
