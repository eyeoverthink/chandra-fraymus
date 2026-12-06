// The Cast — self-description. An agent drafts itself as a fictional person in ONE model call (no tools, so it cannot
// delegate); code checks the draft: a name nobody has, not a real person, no brands, grounded in the agent's facts.
import { agentFacts } from './agents.js';
import { listEntities } from './store.js';
import { QUESTIONS, describeCast } from '../media/series.js';
import { chatOllama } from '../commerce/shared.js';
import { kiwixHttpSource, kiwixHttpConfig } from '../media/kiwix-http.js';

const MAX_ATTEMPTS = 2;
const HISTORY_MAX_WORDS = 120;
const BRANDS = ['nike', 'adidas', 'gucci', 'prada', "levi's", 'levis', 'north face', 'patagonia', 'chanel', 'rolex', 'ray-ban', 'ray ban',
  'reebok', 'under armour', 'lululemon', 'h&m', 'burberry', 'louis vuitton', 'versace', 'carhartt', 'uniqlo', 'timberland',
  'new balance', 'calvin klein', 'tommy hilfiger', 'ralph lauren', 'dr. martens', 'dr martens', 'cartier', 'casio', 'fitbit'];
// Brands are checked only where clothing is described (outfit, accessories); build, skin, hair and manner may use ordinary words.
const CLOTHING_KEYS = ['outfit', 'accessories'];
const PROFESSION_RE = /(singer|actor|actress|scientist|politician|musician|footballer|writer|author|painter|rapper|comedian|director|businessman|businesswoman|athlete|economist|philosopher|poet|model|journalist|engineer|inventor|entrepreneur|chef|mathematician)/i;

const words = s => String(s ?? '').trim().split(/\s+/).filter(Boolean);
const norm = s => String(s ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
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
export function selfDesignMessages(facts, feedback = []) {
  const keys = QUESTIONS.character.map(q => `"${q.key}" (${q.ask})`).join(', ');
  const system = [
    `You are ${facts.name}, an agent in the Chandra fleet. Your role: ${facts.role || 'unspecified'}. ${facts.description || ''}`.trim(),
    'You are designing yourself as a fictional person who will represent you in films and worlds. Ground every choice in your facts:',
    'the profession and skills come from what you actually do. Cite the facts you used in "grounded_in".',
    'Invent a new human name that is not a real person and not an agent id. Clothing must be generic: no brand names.',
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
    if (norm(takenNames.join('\n')) && takenNames.some(t => norm(t) === norm(name))) problems.push(`the name "${name}" is taken: choose another`);
    // id-shaped only: hand-written agents (ariadne, helix...) already have person names and may keep them
    if (/_/.test(name) || /-v\d+$/i.test(name) || (name.includes('-') && !/\s/.test(name))) problems.push(`"${name}" looks like an agent id: a person's name, not an agent id`);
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
        const reply = await chat(selfDesignMessages(f, problems), { format: 'json', priority: 'goal', label: 'cast:self-design' });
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
