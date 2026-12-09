import test from 'node:test';
import assert from 'node:assert/strict';
import { splitFigures, cropBox, colourFamily, coloursAgree, describedOutfit, describedHair, judgeView, facingOf, sheetPrompts } from '../server/media/looks/turnaround.js';

const MARA = 'Mara: woman, aged 30s; slim, average height; warm olive skin; hair short black bob; a small scar over the left brow; wearing navy raincoat over a grey sweater, dark jeans, black boots; with a silver watch';

// a synthetic sheet: pale grey backdrop, four dark figures with gaps between them
function sheet(w, h, figures) {
  const rgb = new Uint8Array(w * h * 3).fill(205);
  for (const [x0, x1] of figures) for (let y = Math.round(h * 0.1); y < Math.round(h * 0.92); y++) for (let x = x0; x <= x1; x++) { const i = (y * w + x) * 3; rgb[i] = 40; rgb[i + 1] = 50; rgb[i + 2] = 90; }
  return rgb;
}

test('the figures in a sheet are found by their columns, left to right', () => {
  const w = 1536, h = 640, figs = [[120, 300], [480, 640], [820, 950], [1180, 1380]];
  const found = splitFigures(sheet(w, h, figs), w, h);
  assert.equal(found.length, 4);
  found.forEach((f, i) => { assert.ok(Math.abs(f.x0 - figs[i][0]) <= 8 && Math.abs(f.x1 - figs[i][1]) <= 8, JSON.stringify(f)); });
  // two figures touching across a tiny gap are one figure; a thin speck is not a figure
  const joined = splitFigures(sheet(w, h, [[100, 400], [410, 700], [1000, 1010]]), w, h);
  assert.equal(joined.length, 1);
  const box = cropBox(found[2], w, h, { aspect: 0.5 });
  assert.ok(box.width >= h * 0.5 - 1 && box.left <= figs[2][0] && box.left + box.width - 1 >= figs[2][1]);
});

test('colours are read as families, and only real look-alikes agree', () => {
  assert.equal(colourFamily('navy raincoat'), 'blue');
  assert.equal(colourFamily('olive green'), 'green');
  assert.equal(colourFamily('army green coat'), 'green');
  assert.equal(colourFamily('a silver watch'), 'grey');
  assert.equal(colourFamily('a coat'), null);
  assert.ok(coloursAgree('blue', 'black'), 'navy is often read as black');
  assert.ok(!coloursAgree('blue', 'green'), 'navy is not olive');
  const o = describedOutfit(MARA);
  assert.deepEqual(o.outer, { noun: 'raincoat', colour: 'blue', word: 'navy' });
  assert.equal(o.top.colour, 'grey');
  assert.equal(o.feet.colour, 'black');
});

test('the failed Mara view is refused; a matching one is kept', () => {
  const bad = { people: 1, facing: 'front', clothing: [{ item: 'coat', colour: 'olive green' }, { item: 'boots', colour: 'black' }], held: ['an umbrella'] };
  const v = judgeView(bad, MARA);
  assert.equal(v.ok, false);
  assert.ok(v.problems.some(p => /coat is olive green/.test(p)));
  assert.ok(v.problems.some(p => /umbrella/.test(p)));
  const good = { people: 1, facing: 'three-quarter left', clothing: [{ item: 'raincoat', colour: 'dark navy' }, { item: 'sweater', colour: 'grey' }, { item: 'jeans', colour: 'dark blue' }], held: [] };
  assert.deepEqual(judgeView(good, MARA), { ok: true, problems: [] });
  assert.equal(judgeView({ ...good, people: 2 }, MARA).ok, false, 'two people in one panel');
  assert.equal(judgeView(null, MARA).ok, false);
  assert.ok(judgeView({ ...good, held: ['umbrella'] }, `${MARA}, holding a red umbrella`).ok, 'a described umbrella is fine');
});

test('facings are normalised and the prompts ask for one sheet of the same person', () => {
  assert.equal(facingOf({ facing: 'three-quarter left' }), 'three-quarter');
  assert.equal(facingOf({ facing: 'left side' }), 'side');
  assert.equal(facingOf({ facing: 'back' }), 'back');
  assert.equal(facingOf({ facing: 'front' }), 'front');
  assert.equal(facingOf(null), 'other');
  const [body, head] = sheetPrompts({ kind: 'character', description: MARA });
  assert.match(body.prompt, /one wide studio photograph/);
  assert.match(body.negative, /frames, borders, panels/, 'photo prints with borders are kept out');
  assert.match(body.prompt, /45 degrees/);
  assert.match(body.prompt, /navy raincoat/);
  assert.match(body.prompt, /The hair is short black bob every time/, 'the hair is said on its own');
  assert.match(body.negative, /3d render/, 'renders are kept out');
  assert.match(body.negative, /umbrella/, 'props she was not given are kept out');
  assert.ok(!/umbrella/.test(sheetPrompts({ kind: 'character', description: `${MARA}, holding an umbrella` })[0].negative));
  assert.equal(body.width, 1536); assert.equal(head.height, 512);
});

test('the faults of the second Mara sheet are refused: long hair, a 3-D render, a skirt for jeans; crops stop short of the neighbour', () => {
  assert.deepEqual(describedHair(MARA), { text: 'hair short black bob', length: 'short', colour: 'black' });
  assert.equal(describedHair('a man with long red hair, in a grey suit').length, 'long');
  const base = { people: 1, facing: 'front', style: 'photograph', hair: { colour: 'black', length: 'short' }, clothing: [{ item: 'raincoat', colour: 'navy' }, { item: 'jeans', colour: 'dark blue' }], held: [] };
  assert.ok(judgeView(base, MARA).ok, JSON.stringify(judgeView(base, MARA)));
  assert.ok(judgeView({ ...base, hair: { colour: 'black', length: 'shoulder' } }, MARA).ok, 'shoulder length is not far from a bob');
  assert.match(judgeView({ ...base, hair: { colour: 'black', length: 'long' } }, MARA).problems.join(), /hair is long/);
  assert.match(judgeView({ ...base, hair: { colour: 'blonde', length: 'short' } }, MARA).problems.join(), /hair is blonde/);
  assert.match(judgeView({ ...base, style: '3d render' }, MARA).problems.join(), /not a photograph/);
  assert.match(judgeView({ ...base, clothing: [{ item: 'raincoat', colour: 'navy' }, { item: 'skirt', colour: 'olive' }] }, MARA).problems.join(), /wears skirt, the description says jeans/);
  assert.match(judgeView({ ...base, clothing: [{ item: 'jeans', colour: 'olive green' }] }, MARA).problems.join(), /jeans is olive green/, '"dark" jeans are not olive');
  assert.ok(judgeView({ ...base, clothing: [{ item: 'raincoat', colour: 'navy' }, { item: 'jeans', colour: 'black' }] }, MARA).ok, '"dark" jeans may read as black');
  const box = cropBox({ x0: 500, x1: 600 }, 1536, 512, { aspect: 0.8, lo: 470, hi: 640 });
  assert.ok(box.left >= 470 && box.left + box.width - 1 <= 640, JSON.stringify(box));
});

test('LoRA captions tie the outfit to the trigger word; the verdict counts matches per arm; cast prompts carry the trigger', async () => {
  const { loraCaption, loraVerdict } = await import('../server/media/looks/index.js');
  const { castPrompt, castLoraFields, castTrigger } = await import('../server/media/series.js');
  const c = { kind: 'character', answers: { presentation: 'Woman' }, description: MARA };
  const cap = loraCaption('mara_ab12', c, { role: 'body', facing: 'three-quarter' });
  assert.equal(cap, 'mara_ab12, woman, three-quarter view, full body, grey studio backdrop');
  assert.ok(!/raincoat|navy/.test(cap), 'the outfit is not captioned, so it is learned as part of the trigger word');
  assert.match(loraCaption('mara_ab12', c, { role: 'head', facing: 'other' }), /^mara_ab12, woman, head and shoulders portrait/);
  const yes = { ok: true }, no = { ok: false };
  assert.equal(loraVerdict([yes, yes, no], [no, yes, no]).better, true);
  assert.equal(loraVerdict([no, no, no], [yes, no, no]).better, false);
  assert.equal(loraVerdict([yes, no, no], [no, yes, no]).same, true);
  const trained = { ...c, lora: { name: 'chandra-cast-mara_ab12.safetensors', token: 'mara_ab12', strength: 0.8 } };
  assert.equal(castTrigger(trained), 'mara_ab12 woman');
  assert.match(castPrompt([trained]), /CAST: mara_ab12 woman, Mara: woman/);
  assert.deepEqual(castLoraFields([c, trained]), { lora: 'chandra-cast-mara_ab12.safetensors', lora_strength: 0.8 });
  assert.deepEqual(castLoraFields([c]), {});
  assert.deepEqual(castLoraFields([{ ...trained, lora: { ...trained.lora, name: null } }]), {}, 'a LoRA that did worse is not loaded');
});

test('the fourth run: a missing raincoat and a face twenty years too old are refused; the age is read from the description', async () => {
  const { describedAge } = await import('../server/media/looks/turnaround.js');
  assert.equal(describedAge(MARA), 35);
  assert.equal(describedAge('a man in his late 50s'), 58);
  assert.equal(describedAge('a 42 year old woman'), 42);
  assert.equal(describedAge('a teenage boy'), 16);
  assert.equal(describedAge('a person'), null);
  const base = { people: 1, age: 34, facing: 'side', style: 'photograph', hair: { colour: 'black', length: 'short' }, clothing: [{ item: 'raincoat', colour: 'navy' }, { item: 'sweater', colour: 'grey' }, { item: 'jeans', colour: 'dark blue' }], held: [] };
  assert.ok(judgeView(base, MARA).ok);
  const noCoat = { ...base, clothing: [{ item: 'sweater', colour: 'grey' }, { item: 'jeans', colour: 'dark blue' }] };
  assert.match(judgeView(noCoat, MARA).problems.join(), /raincoat is missing/);
  assert.ok(judgeView(noCoat, MARA, { role: 'head' }).ok, 'a head-and-shoulders view need not show the whole coat');
  assert.match(judgeView({ ...base, age: 55 }, MARA).problems.join(), /looks about 55/);
  assert.ok(judgeView({ ...base, age: 44 }, MARA).ok, 'within twelve years');
});

test('colour bleed: each garment is weighted with its own colour, and the skin colour is kept off the clothes', async () => {
  const { bleedGuard } = await import('../server/media/looks/turnaround.js');
  const g = bleedGuard(MARA);
  assert.ok(g.emphasis.includes('(navy raincoat:1.3)') && g.emphasis.includes('(grey sweater:1.3)'), JSON.stringify(g.emphasis));
  assert.ok(g.negative.includes('olive raincoat'), 'the skin\'s "olive" is kept off the coat');
  assert.ok(!g.negative.includes('black raincoat'), 'black is a look-alike of navy, not a bleed');
});

test('a pale coat is not a navy one, and the portrait with the most exact colours is chosen to turn', async () => {
  const { colourExactness } = await import('../server/media/looks/turnaround.js');
  const base = { people: 1, age: 35, facing: 'front', style: 'photograph', hair: { colour: 'black', length: 'short' }, clothing: [{ item: 'raincoat', colour: 'navy' }, { item: 'sweater', colour: 'grey' }, { item: 'jeans', colour: 'dark blue' }], held: [] };
  assert.match(judgeView({ ...base, clothing: [{ item: 'raincoat', colour: 'light grey-blue' }] }, MARA).problems.join(), /raincoat is light grey-blue, the description says navy/);
  const pale = { ...base, clothing: [{ item: 'raincoat', colour: 'grey' }, { item: 'sweater', colour: 'grey' }] };
  assert.ok(colourExactness(base, MARA) > colourExactness(pale, MARA));
});

test('cast prompts for SDXL carry the bleed guard; Wan prompts stay plain', async () => {
  const { castPrompt, castNegative } = await import('../server/media/series.js');
  const c = { kind: 'character', answers: { presentation: 'woman' }, description: MARA };
  assert.match(castPrompt([c], { weights: true }), /wearing \(navy raincoat:1\.3\)/);
  assert.ok(!/:1\.3/.test(castPrompt([c])), 'no weighting syntax for Wan');
  assert.match(castNegative([c]), /olive raincoat/);
});

test('re-check 2: a navy coat read as plain grey or silver is refused, and the silver watch is kept off the coat', async () => {
  const { bleedGuard } = await import('../server/media/looks/turnaround.js');
  const base = { people: 1, age: 35, facing: 'front', style: 'photograph', hair: { colour: 'black', length: 'short' }, clothing: [{ item: 'raincoat', colour: 'navy' }], held: [] };
  assert.match(judgeView({ ...base, clothing: [{ item: 'coat', colour: 'grey' }] }, MARA).problems.join(), /coat is grey, the description says navy/);
  assert.match(judgeView({ ...base, clothing: [{ item: 'coat', colour: 'silver' }] }, MARA).problems.join(), /coat is silver/);
  assert.ok(judgeView({ ...base, clothing: [{ item: 'coat', colour: 'dark grey' }] }, MARA).ok, 'dark grey under studio light may be navy');
  assert.ok(bleedGuard(MARA).negative.includes('silver raincoat'));
  assert.ok(!bleedGuard(MARA).negative.includes('grey sweater'), 'the sweater is grey: no guard against its own colour');
});

test('first cast build (Saoirse Doherty): grey is dark enough for "dark trousers", and an open blazer read as a cardigan is the blazer', () => {
  const SAOIRSE = 'a woman in her 30s, long dark brown hair tied back in a loose braid, round black glasses; a simple black blouse with a gray blazer and dark trousers';
  const base = { people: 1, age: 34, facing: 'side', style: 'photograph', hair: { colour: 'dark brown', length: 'long' }, held: [] };
  const seenThen = { ...base, clothing: [{ item: 'cardigan', colour: 'grey' }, { item: 'trousers', colour: 'grey' }] };
  assert.deepEqual(judgeView(seenThen, SAOIRSE).problems, []);
  // still refused: a skirt, a light-coloured blazer, a cardigan in the wrong colour, no outer layer at all
  assert.match(judgeView({ ...base, clothing: [{ item: 'blazer', colour: 'grey' }, { item: 'skirt', colour: 'black' }] }, SAOIRSE).problems.join(), /skirt/);
  assert.match(judgeView({ ...base, clothing: [{ item: 'cardigan', colour: 'red' }, { item: 'trousers', colour: 'black' }] }, SAOIRSE).problems.join(), /cardigan is red/);
  assert.match(judgeView({ ...base, clothing: [{ item: 'blouse', colour: 'black' }, { item: 'trousers', colour: 'black' }] }, SAOIRSE).problems.join(), /blazer is missing/);
  // a navy garment read as plain grey is still refused (the rule this one narrows)
  assert.match(judgeView({ ...base, clothing: [{ item: 'coat', colour: 'grey' }] }, MARA).problems.join(), /the description says navy/);
});

test('a vision reading that fails on a busy card is tried again; a non-JSON answer is not', async () => {
  const { readView } = await import('../server/media/looks/turnaround.js');
  let calls = 0;
  const flaky = async () => { calls++; return calls < 3 ? { ok: false, status: 500 } : { ok: true, json: async () => ({ message: { content: '{"people":1}' } }) }; };
  const r = await readView(Buffer.from('x'), { fetchImpl: flaky, waitMs: 1 });
  assert.equal(calls, 3); assert.equal(r.seen.people, 1);
  calls = 0;
  const prose = async () => { calls++; return { ok: true, json: async () => ({ message: { content: 'I see a woman' } }) }; };
  const p = await readView(Buffer.from('x'), { fetchImpl: prose, waitMs: 1 });
  assert.equal(calls, 1); assert.equal(p.seen, null);
});

test('a suit is an outer layer: Lan Duong shown in shirt and tie without the navy suit jacket is refused (2026-12-06)', () => {
  const LAN = 'Man, aged 40s; Light brown skin; Black hair, medium length; wearing Dark navy blue suit with a white dress shirt and a light gray tie';
  const base = { people: 1, age: 45, facing: 'front', style: 'photograph', hair: { colour: 'black', length: 'short' }, held: [] };
  const seenThen = { ...base, clothing: [{ item: 'shirt', colour: 'white' }, { item: 'tie', colour: 'grey' }, { item: 'trousers', colour: 'grey' }, { item: 'belt', colour: 'black' }] };
  assert.match(judgeView(seenThen, LAN).problems.join(), /suit is missing/);
  const suited = { ...base, clothing: [{ item: 'suit jacket', colour: 'navy' }, { item: 'shirt', colour: 'white' }, { item: 'tie', colour: 'grey' }, { item: 'trousers', colour: 'navy' }] };
  assert.deepEqual(judgeView(suited, LAN).problems, []);
});

test('a full-body view must show the feet: Lan Duong\'s portrait cut at the thighs is refused; a head view is not judged on feet', () => {
  const LAN = 'Man, aged 40s; Black hair, medium length; wearing a white dress shirt and a light gray tie';
  const base = { people: 1, age: 45, facing: 'front', style: 'photograph', hair: { colour: 'black', length: 'short' }, held: [], clothing: [{ item: 'shirt', colour: 'white' }, { item: 'tie', colour: 'grey' }] };
  assert.match(judgeView({ ...base, feet: false }, LAN).problems.join(), /feet are cut off/);
  assert.deepEqual(judgeView({ ...base, feet: true }, LAN).problems, []);
  assert.deepEqual(judgeView(base, LAN).problems, [], 'a reading without the field is judged as before');
  assert.deepEqual(judgeView({ ...base, feet: false }, LAN, { role: 'head' }).problems, []);
});

test('the turn prompt carries only the motion, never the description; seeds differ by job and attempt (2026-12-06)', async () => {
  const { turnPrompt, turnSeed } = await import('../server/media/looks/turnaround.js');
  const LAN = 'Man, aged 40s; wearing Dark navy blue suit with a white dress shirt and a light gray tie';
  const left = turnPrompt('left', LAN);
  assert.match(left, /^The man turns his whole body slowly to the left on the spot/);
  assert.match(left, /then the back/);
  assert.doesNotMatch(left, /navy|suit|tie|aged/i, 'Wan painted a suit jacket on mid-turn when the description was in the prompt');
  assert.match(turnPrompt('right', 'a woman in her 30s'), /^The woman turns her whole body slowly to the right/);
  assert.match(turnPrompt('left', 'a robot courier'), /^The person turns/);
  const seeds = new Set(['look-a', 'look-b'].flatMap(id => [0, 1, 2].flatMap(n => ['left', 'right'].map(w => turnSeed(id, w, n)))));
  assert.equal(seeds.size, 12, 'every job, way and attempt gets its own seed');
  assert.equal(turnSeed('look-a', 'left', 0), turnSeed('look-a', 'left', 0), 'and the same inputs give the same seed');
});

test('facing is read from eyes and shoulders: the 4B model called clear profiles "three-quarter" (Lan Duong, 2026-12-06)', () => {
  const said = 'three-quarter left';
  assert.equal(facingOf({ facing: said, eyes_visible: 1, shoulders: 'seen edge-on, one behind the other', nose: 'seen in outline against the background' }), 'side');
  assert.equal(facingOf({ facing: said, eyes_visible: 1, shoulders: 'one shoulder is nearer the camera', nose: 'seen in outline against the background' }), 'three-quarter', 'one eye without edge-on shoulders stays three-quarter');
  assert.equal(facingOf({ facing: said, eyes_visible: 2, shoulders: 'one shoulder is nearer the camera' }), 'three-quarter');
  assert.equal(facingOf({ facing: 'three-quarter right', eyes_visible: 0, shoulders: 'the back faces the camera' }), 'back');
  assert.equal(facingOf({ facing: 'front' }), 'front', 'a reading without the new fields is read as before');
});

test('age is not judged from behind: Lan\'s back view was refused as "about 28"', () => {
  const D = 'Man, aged 40s; wearing a navy suit with a white shirt';
  const back = { people: 1, age: 28, facing: 'back', eyes_visible: 0, shoulders: 'the back faces the camera', style: 'photograph', hair: { colour: 'black', length: 'short' }, held: [], feet: true, clothing: [{ item: 'suit jacket', colour: 'navy' }, { item: 'trousers', colour: 'navy' }] };
  assert.deepEqual(judgeView(back, D).problems, []);
  assert.match(judgeView({ ...back, facing: 'front', eyes_visible: 2, shoulders: 'both shoulders face the camera' }, D).problems.join(), /about 28/);
});

test('turn rounds: another round only while no side or back view came out; a failed later round keeps what came before', async () => {
  const { turnRounds } = await import('../server/media/looks/turnaround.js');
  const plan = outcomes => { let n = 0; return async () => { const o = outcomes[n++]; if (o instanceof Error) throw o; return o; }; };
  let r = await turnRounds({ maxRounds: 3, runRound: plan([['front', 'side']]) });
  assert.deepEqual(r, { facings: ['front', 'side'], rounds: 1, error: null }, 'a side view in round 1 ends it');
  r = await turnRounds({ maxRounds: 3, runRound: plan([['front', 'three-quarter'], ['back']]) });
  assert.equal(r.rounds, 2); assert.deepEqual(r.facings, ['front', 'three-quarter', 'back']);
  // Lan Duong, 2026-12-06: round 2 hit a ComfyUI fault and the whole step failed, losing round 1's frames
  r = await turnRounds({ maxRounds: 3, runRound: plan([['front', 'three-quarter'], new Error('ComfyUI reported an error: Fault failed: 2')]) });
  assert.deepEqual(r.facings, ['front', 'three-quarter']); assert.equal(r.rounds, 2); assert.match(r.error, /Fault failed/);
  await assert.rejects(() => turnRounds({ maxRounds: 3, runRound: plan([new Error('no machine')]) }), /no machine/, 'a first round that fails with nothing made still fails');
});

test('turn rounds: a round that fails halfway keeps the frames it already made (the left turn before a failed right)', async () => {
  const { turnRounds } = await import('../server/media/looks/turnaround.js');
  const r = await turnRounds({ maxRounds: 3, runRound: async () => { throw Object.assign(new Error('right turn failed'), { partial: ['front', 'side'] }); } });
  assert.deepEqual(r.facings, ['front', 'side']); assert.equal(r.rounds, 1); assert.match(r.error, /right turn failed/);
});

test('a full-body view must be standing: Jinwei Li\'s set was all seated on a stool (2026-12-07)', () => {
  const D = 'Man, aged 30s; wearing a navy long-sleeve top and blue jeans';
  const base = { people: 1, age: 32, facing: 'front', style: 'photograph', hair: { colour: 'black', length: 'short' }, held: [], feet: true, clothing: [{ item: 'top', colour: 'navy' }, { item: 'jeans', colour: 'blue' }] };
  assert.match(judgeView({ ...base, pose: 'sitting' }, D).problems.join(), /sitting/);
  assert.deepEqual(judgeView({ ...base, pose: 'standing' }, D).problems, []);
  assert.deepEqual(judgeView(base, D).problems, [], 'a reading without the field is judged as before');
  assert.deepEqual(judgeView({ ...base, pose: 'sitting' }, D, { role: 'head' }).problems, [], 'a head view is not judged on pose');
});

test('the portrait painter is told not to seat the person', async () => {
  const { frontPrompt } = await import('../server/media/looks/turnaround.js');
  const p = frontPrompt({ kind: 'character', description: 'Man, aged 30s; wearing a navy top and blue jeans' });
  assert.match(p.negative, /sitting/); assert.match(p.negative, /stool/); assert.match(p.negative, /chair/);
});

// 2026-12-07: clothing at any framing — an undescribed outer layer and a described bag were never checked
const HIKER = 'a woman in her thirties with short brown hair, wearing a red fleece top, dark trousers and boots, carrying a green backpack';

test('an outer layer the description does not give is refused, at head framing too', () => {
  const r = { people: 1, facing: 'front', clothing: [{ item: 'jacket', colour: 'black' }, { item: 'fleece top', colour: 'red' }], held: [] };
  for (const role of ['head', 'body']) {
    const v = judgeView(r, HIKER, { role });
    assert.ok(v.problems.some(p => /wears a jacket the description does not give/.test(p)), `${role}: ${v.problems}`);
  }
  // an open top read as a cardigan is not an extra outer layer when the description has no outer garment
  assert.ok(!judgeView({ people: 1, facing: 'front', clothing: [{ item: 'cardigan', colour: 'red' }], held: [] }, HIKER, { role: 'head' }).problems.some(p => /description does not give/.test(p)));
});

test('a described bag is checked for colour, whether read as clothing or as held', () => {
  const base = { people: 1, facing: 'back', clothing: [{ item: 'fleece top', colour: 'red' }, { item: 'trousers', colour: 'black' }, { item: 'boots', colour: 'brown' }], feet: true, pose: 'standing' };
  assert.ok(judgeView({ ...base, held: ['a green backpack'] }, HIKER).ok, 'the right bag passes');
  const asHeld = judgeView({ ...base, held: ['an orange backpack'] }, HIKER);
  assert.ok(asHeld.problems.some(p => /backpack is orange.*green/.test(p)), asHeld.problems.join('; '));
  const asWorn = judgeView({ ...base, clothing: [...base.clothing, { item: 'backpack', colour: 'blue' }], held: [] }, HIKER);
  assert.ok(asWorn.problems.some(p => /backpack is blue.*green/.test(p)), asWorn.problems.join('; '));
});

test('a described backpack missing from a full-body back or side view is refused; a front view is not judged on it', () => {
  const r = f => ({ people: 1, facing: f, clothing: [{ item: 'fleece top', colour: 'red' }], held: [], feet: true, pose: 'standing' });
  assert.ok(judgeView(r('back'), HIKER).problems.some(p => /backpack is missing/.test(p)));
  assert.ok(judgeView(r('side'), HIKER).problems.some(p => /backpack is missing/.test(p)));
  assert.ok(!judgeView(r('front'), HIKER).problems.some(p => /backpack/.test(p)), 'straps may hide it from the front');
  assert.ok(!judgeView(r('back'), HIKER, { role: 'head' }).problems.some(p => /backpack/.test(p)), 'out of frame at head framing');
});

test('a character front prompt leads with presentation, age, outfit and hair (later 77-token chunks weigh less)', async () => {
  const { frontPrompt } = await import('../server/media/looks/turnaround.js');
  const c = { kind: 'character', name: 'Ines Halden', description: 'Ines Halden: Woman, aged 38; Tall and narrow; Pale skin; Long face, grey-blue eyes that rest on one point, straight brows, thin mouth that rarely hurries; hair Ash-blonde, chin-length; wearing Charcoal wool overshirt over a cream knit, slim black trousers',
    answers: { presentation: 'Woman', age: '38', outfit: 'Charcoal wool overshirt over a cream knit, slim black trousers', hair: 'Ash-blonde, chin-length', build: 'Tall and narrow' } };
  const p = frontPrompt(c).prompt;
  const words = p.split(/\s+/);
  const at = words.findIndex(w => /charcoal/i.test(w));
  assert.ok(at > 0 && at < 45, `outfit within the first 45 words (at ${at}): ${p.slice(0, 200)}`);
  assert.match(p, /^full-body studio photograph, the whole body from head to feet in the frame/, 'framing leads');
  assert.ok(p.indexOf('head to feet') < p.indexOf('Charcoal'), 'framing comes before the outfit');
  assert.match(p, /arms relaxed at the sides: woman, aged 38; wearing Charcoal wool overshirt/);
  const product = frontPrompt({ kind: 'product', description: 'a red kettle', answers: { what: 'kettle' } }).prompt;
  assert.match(product, /^full-body studio photograph of the a red kettle/);
});
