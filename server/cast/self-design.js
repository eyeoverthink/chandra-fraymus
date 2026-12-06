// The Cast — self-description. An agent drafts itself as a fictional person in ONE model call (no tools, so it cannot
// delegate); code checks the draft: a name nobody has, not a real person, no brands, grounded in the agent's facts.
import { agentFacts } from './agents.js';
import { listEntities } from './store.js';
import { QUESTIONS, describeCast } from '../media/series.js';
import { chatOllama } from '../commerce/shared.js';
import { kiwixHttpSource, kiwixHttpConfig } from '../media/kiwix-http.js';
import { suggestNames } from './name-pool.js';

const MAX_ATTEMPTS = 3;
const HISTORY_MAX_WORDS = 120;
const BRANDS = ['nike', 'adidas', 'gucci', 'prada', "levi's", 'levis', 'north face', 'patagonia', 'chanel', 'rolex', 'ray-ban', 'ray ban',
  'reebok', 'under armour', 'lululemon', 'h&m', 'burberry', 'louis vuitton', 'versace', 'carhartt', 'uniqlo', 'timberland',
  'new balance', 'calvin klein', 'tommy hilfiger', 'ralph lauren', 'dr. martens', 'dr martens', 'cartier', 'casio', 'fitbit'];
// Brands are checked only where clothing is described (outfit, accessories); build, skin, hair and manner may use ordinary words.
const CLOTHING_KEYS = ['outfit', 'accessories'];
const PROFESSION_RE = /(singer|actor|actress|scientist|politician|musician|footballer|writer|author|painter|rapper|comedian|director|businessman|businesswoman|athlete|economist|philosopher|poet|model|journalist|engineer|inventor|entrepreneur|chef|mathematician)/i;

const words = s => String(s ?? '').trim().split(/\s+/).filter(Boolean);
const norm = s => String(s ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
const letters = s => String(s ?? '').toLowerCase().normalize('NFKD').replace(/[^a-z]/g, '');
function editDistance(a, b) {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return d[a.length][b.length];
}
// A one-letter variation that keeps the start (Venn/Ven, Elyra/Elira, Voss/Vos). Different starts are different names
// (Lira/Mira), and names of three letters or fewer count only when equal (Kai/Kat).
const alike = (a, b) => a === b || (Math.max(a.length, b.length) >= 4 && a.slice(0, 2) === b.slice(0, 2) && editDistance(a, b) <= 1);

/**
 * Why `name` is too close to a name already in the cast, or null. Measured on the first live run (66 drafts): the model
 * reached for the same few names (nine Voss, eight Venn, three Mira Solen), so each first name and each surname may be used
 * once in the whole cast, and a one-letter variation (Venn/Ven, Elyra/Elira) counts as the same.
 */
export function nameClash(name, taken = []) {
  const raw = words(name), parts = raw.map(letters).filter(Boolean);
  if (!parts.length) return null;
  const first = parts[0], last = parts.length > 1 ? parts[parts.length - 1] : null;
  for (const t of taken) {
    const tp = words(t).map(letters).filter(Boolean);
    if (!tp.length) continue;
    if (tp.join(' ') === parts.join(' ')) return `the name "${name}" is taken: choose another`;
    if (alike(first, tp[0])) return `the first name "${raw[0]}" is too close to "${t}", already in the cast: choose a different first name`;
    const tl = tp.length > 1 ? tp[tp.length - 1] : null;
    if (last && tl && alike(last, tl)) return `the surname "${raw[raw.length - 1]}" is too close to "${t}", already in the cast: choose a different surname`;
  }
  return null;
}
const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Brand names found in any of the strings (whole words, case-insensitive). */
export function brandsIn(values) {
  const text = ' ' + norm(values.join(' | ')).replace(/[^a-z0-9&'.\- |]/g, ' ') + ' ';
  return BRANDS.filter(b => new RegExp(`(^|[^a-z0-9])${esc(b)}($|[^a-z0-9])`).test(text));
}

/** True when a library article is titled exactly `name` and its opening reads like a real person. Never throws. */
export async function isRealPerson(name, { source } = {}) {
  try {
    const src = source || kiwixHttpSource(kiwixHttpConfig());
    if (!src.ready && source == null) return false;
    const hits = await src.search(String(name));
    const hit = (hits || []).find(h => norm(h.title) === norm(name));
    if (!hit) return false;
    const intro = String(await src.intro(hit.key) || '').slice(0, 800);
    return /\b(born|\(\d{4}\s*[–-])/i.test(intro) || new RegExp(`\\b(is|was) (an?|the) [^.]{0,80}${PROFESSION_RE.source}`, 'i').test(intro);
  } catch (e) {
    console.error(`[cast-self-design] isRealPerson(${name}): ${e.message}`);
    return false;
  }
}

/** Messages for one self-design call. `feedback` = problems from the last attempt. */
export function selfDesignMessages(facts, feedback = [], taken = [], ideas = []) {
  // not the voice question: it asks for a VoiceStudio id ("e.g. vaughn-one"), and a person's voice is designed later
  const keys = QUESTIONS.character.filter(q => q.key !== 'voice').map(q => `"${q.key}" (${q.ask})`).join(', ');
  const system = [
    `You are ${facts.name}, an agent in the Chandra fleet. Your role: ${facts.role || 'unspecified'}. ${facts.description || ''}`.trim(),
    'You are designing yourself as a fictional person who will represent you in films and worlds. Ground every choice in your facts:',
    'the profession and skills come from what you actually do. Cite the facts you used in "grounded_in".',
    'Invent a new human name that is not a real person and not an agent id. Clothing must be generic: no brand names.',
    'The cast is many different people: take your name from any culture or language, and choose an age anywhere from 20 to 70 that fits your history.',
    ...(ideas.length ? [`Name ideas nobody in the cast has yet, from different cultures: ${ideas.join(', ')}. Take one, adapt it, or invent your own in the same spirit (an ordinary human name, not a fantasy one).`] : []),
    ...(taken.length ? [`Names already in the cast. Your first name and your surname must each differ from every one of these, and not be a one-letter variation of them: ${taken.slice(-120).join(', ')}.`] : []),
    'Answer with ONE JSON object only:',
    `{"identity":{"name","age","presentation","history" (at most ${HISTORY_MAX_WORDS} words),"profession","skills" (3 to 8),"temperament","interests" (list)},`,
    `"look":{${keys}},"grounded_in":[short quotes of your facts]}`,
  ].join('\n');
  const f = [
    `Agent id: ${facts.id}`,
    `Runs: ${facts.runs.total} (${facts.runs.done} done, ${facts.runs.error} failed)`,
    `Most used tools: ${facts.topTools.map(t => `${t.name} x${t.count}`).join(', ') || 'none yet'}`,
    `Typical quality: ${facts.qualityMean == null ? 'not scored yet' : facts.qualityMean.toFixed(2)}`,
    `What I remember about: ${facts.memoryThemes.join(', ') || 'nothing yet'}`,
    `Hand-written by Vaughn: ${facts.handWritten ? 'yes' : 'no (forged)'}`,
  ].join('\n');
  const user = feedback.length ? `${f}\n\nYour last draft was refused. Fix these and answer again:\n- ${feedback.join('\n- ')}` : `${f}\n\nDesign yourself.`;
  return [{ role: 'system', content: system }, { role: 'user', content: user }];
}

/** Check a draft in code. Async because the real-person check reads the library. */
export async function checkSelfDesign(draft, { takenNames = [], isRealPerson: realCheck = isRealPerson, agentId = null } = {}) {
  const problems = [];
  const d = draft && typeof draft === 'object' ? draft : {};
  const id = d.identity && typeof d.identity === 'object' ? d.identity : {};
  const lookIn = d.look && typeof d.look === 'object' ? d.look : {};
  const name = String(id.name ?? '').trim();

  if (!name) problems.push('no name');
  else {
    const clash = nameClash(name, takenNames);
    if (clash) problems.push(clash);
    // id-shaped only: hand-written agents (ariadne, helix...) already have person names and may keep them
    if (/_/.test(name) || /-v\d+$/i.test(name) || /^[a-z0-9]+(-[a-z0-9]+)+$/.test(name)) problems.push(`"${name}" looks like an agent id: a person's name, not an agent id`);
    let real = false;
    try { real = !!(await realCheck(name)); } catch (e) { console.error(`[cast-self-design] real-person check failed for "${name}": ${e.message}`); }
    if (real) problems.push(`"${name}" is a real person: invent a name that is nobody`);
  }
  for (const k of ['age', 'presentation', 'profession', 'temperament']) if (!String(id[k] ?? '').trim()) problems.push(`no ${k}`);
  const history = String(id.history ?? '').trim();
  if (!history) problems.push('no history');
  else if (words(history).length > HISTORY_MAX_WORDS) problems.push(`history is ${words(history).length} words: at most ${HISTORY_MAX_WORDS}`);
  const skills = Array.isArray(id.skills) ? id.skills.map(s => String(s).trim()).filter(Boolean) : [];
  if (skills.length < 3 || skills.length > 8) problems.push(`skills must be 3 to 8 (got ${skills.length})`);
  const interests = Array.isArray(id.interests) ? id.interests.map(s => String(s).trim()).filter(Boolean) : [];

  const lookAnswers = {};
  for (const q of QUESTIONS.character) { const v = lookIn[q.key]; if (v != null && String(v).trim()) lookAnswers[q.key] = String(v).trim().slice(0, 160); }
  // The voice answer describes how they sound; a bare id (seen live: "vaughn-one", Vaughn's cloned voice) is not a
  // description and must not travel with the person. Their real voice is designed later and chosen by Vaughn.
  if (lookAnswers.voice && !/\s/.test(lookAnswers.voice)) delete lookAnswers.voice;
  const missing = describeCast('character', name || 'x', lookAnswers).missing;
  if (missing.length) problems.push(`look is missing: ${missing.join(', ')}`);
  const brands = brandsIn(CLOTHING_KEYS.map(k => lookAnswers[k]).filter(Boolean));
  if (brands.length) problems.push(`brand names in the look (${brands.join(', ')}): keep clothing generic`);

  const grounded = Array.isArray(d.grounded_in) ? d.grounded_in.map(s => String(s).trim()).filter(Boolean) : [];
  if (!grounded.length) problems.push('grounded_in is empty: name the facts you used');

  return { ok: problems.length === 0, problems, identity: { name, age: String(id.age ?? ''), presentation: String(id.presentation ?? ''), history, profession: String(id.profession ?? ''), skills, temperament: String(id.temperament ?? ''), interests, grounded_in: grounded }, lookAnswers };
}

function parseDraft(reply) {
  if (reply && typeof reply === 'object') return reply;
  const s = String(reply ?? '');
  try { return JSON.parse(s); } catch { /* fall through to the outermost braces */ }
  const a = s.indexOf('{'), b = s.lastIndexOf('}');
  if (a >= 0 && b > a) return JSON.parse(s.slice(a, b + 1));
  throw new Error('the reply was not JSON');
}

function takenFromStore() {
  const out = [];
  for (const e of listEntities()) { out.push(e.name); if (e.components?.identity?.name) out.push(e.components.identity.name); }
  return out;
}

/** Draft one agent as a person. At most two attempts, the problems fed back. Never throws. */
export async function draftSelf(agentId, { chat = chatOllama, isRealPerson: realCheck = isRealPerson, facts = null, agents, takenNames = null } = {}) {
  let problems = [], attempts = 0;
  try {
    const f = facts || (agents ? agentFacts(agentId, agents) : agentFacts(agentId));
    // takenNames: pass ONE shared Set (or array) for a whole batch (the naming job, Task 5); an accepted name is added to it
    // so the next agent in the batch cannot pick it. With none given, the names already in the store are used.
    const shared = takenNames || new Set(takenFromStore());
    for (attempts = 1; attempts <= MAX_ATTEMPTS; attempts++) {
      let draft;
      try {
        const inUse = [...shared].filter(Boolean);
        const reply = await chat(selfDesignMessages(f, problems, inUse, suggestNames(inUse, `${agentId}:${attempts}`)), { format: 'json', priority: 'goal', label: 'cast:self-design' });
        draft = parseDraft(reply);
      } catch (e) {
        problems = [`the draft could not be read: ${e.message}`];
        console.error(`[cast-self-design] ${agentId} attempt ${attempts}: ${e.message}`);
        continue;
      }
      const r = await checkSelfDesign(draft, { takenNames: [...shared], isRealPerson: realCheck, agentId });
      if (r.ok) {
        if (typeof shared.add === 'function') shared.add(r.identity.name); else if (Array.isArray(shared)) shared.push(r.identity.name);
        return { ok: true, identity: r.identity, lookAnswers: r.lookAnswers, problems: [], attempts };
      }
      problems = r.problems;
    }
  } catch (e) {
    console.error(`[cast-self-design] ${agentId}: ${e.message}`);
    problems = [e.message];
  }
  return { ok: false, identity: null, lookAnswers: null, problems, attempts: Math.min(attempts, MAX_ATTEMPTS) };
}
