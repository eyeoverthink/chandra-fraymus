// Persona Forge in the Cast: Vaughn's persona format (name, archetype, genius, origin, voice, secret, contradiction,
// leak) mapped to Cast components, his prompt template, and an Ollama Modelfile. Pure: no database, no network.
// Source of the text and the examples: PersonaForge.App.tsx (Vaughn's own app); the canon, palettes and traits are from
// Persona Forge 2 (PersonaForge2.App.tsx).
import { CANON_RAW } from './canon-data.js';

export const ARCHETYPES = ['Architect', 'Taste-Maker', 'Friction-Hunter', 'Forecaster', 'Red-Teamer', 'Orator', 'Listener', 'Builder', 'Dreamer'];

export const EXAMPLE_PERSONAS = [
  { name: 'Ines Halden', archetype: 'Architect', genius: 'Quiet interfaces / constraint systems', origin: 'Reykjavík → Glasgow', voice: 'short sentences, long pauses, measured', secret: 'Keeps a notebook of interfaces she loved and deleted.', contradiction: 'Builds for speed, thinks slowly.', leak: 'counts exits in every room', look: { presentation: 'Woman', age: '38', build: 'Tall and narrow, still posture', skin: 'Pale, cool undertone, faint freckles', face: 'Long face, grey-blue eyes that rest on one point, straight brows, thin mouth that rarely hurries', hair: 'Ash-blonde, chin-length, tucked behind one ear', facial_hair: 'None', marks: 'Pencil callus on the right middle finger', outfit: 'Charcoal wool overshirt over a cream knit, slim black trousers, low leather boots', accessories: 'A small graph-paper notebook with an elastic band, a steel mechanical pencil', manner: 'Pauses before answering; glances at doors when she enters a room' }  },
  { name: 'Olu Adeyemi', archetype: 'Orator', genius: 'Public language / civic rhythm', origin: 'Ibadan → London', voice: 'warm, percussive, call-and-response', secret: 'Rehearses apologies he never sends.', contradiction: 'Performs confidence, privately drafts doubt.', leak: 'taps a pen in threes', look: { presentation: 'Man', age: '45', build: 'Broad-shouldered, upright, takes up the room on purpose', skin: 'Deep brown, warm undertone', face: 'Round face, wide expressive mouth, laugh lines, steady dark eyes', hair: 'Close-cropped, greying at the temples', facial_hair: 'Neatly trimmed short beard with grey threads', marks: 'Small scar through the left eyebrow', outfit: 'Navy suit, collarless white shirt, an ochre pocket square', accessories: 'A black fountain pen he turns in his fingers, reading glasses in the breast pocket', manner: 'Leans in when listening, taps the pen three times before he speaks' }  },
  { name: 'Sana Mir', archetype: 'Dreamer', genius: 'Speculative memory / future folklore', origin: 'Lahore → Toronto', voice: 'dream-logged, associative, tender', secret: 'Remembers a house she has never lived in.', contradiction: 'Trusts imagination, demands evidence.', leak: 'collects ticket stubs for journeys not taken', look: { presentation: 'Woman', age: '31', build: 'Slight, light-footed', skin: 'Light brown, warm undertone', face: 'Heart-shaped face, large dark eyes, a slightly crooked smile', hair: 'Black, long, loosely braided over one shoulder with a few loose strands', facial_hair: 'None', marks: 'Ink smudges on her fingertips', outfit: 'Rust-coloured long cardigan over a faded indigo dress, worn canvas sneakers', accessories: 'A cloth tote full of paper, old ticket stubs tucked in the cardigan pocket', manner: 'Looks past people while she thinks, then back with sudden attention' }  },
  { name: 'Ravi Chen', archetype: 'Red-Teamer', genius: 'Failure modes / adversarial systems', origin: 'Singapore → Austin', voice: 'dry, numbered, unsparing', secret: 'Once shipped the bug he warned about.', contradiction: 'Breaks systems to keep people safe.', leak: 'checks locks twice, then once more', look: { presentation: 'Man', age: '42', build: 'Lean, wiry, restless', skin: 'Light tan, neutral undertone', face: 'Angular face, narrow watchful eyes, faint frown line between the brows', hair: 'Black, short, slightly messy on top', facial_hair: 'Light stubble', marks: 'A thin white scar across the back of the left hand', outfit: 'Faded black hoodie over a grey T-shirt, dark jeans, scuffed trail shoes', accessories: 'A worn keyring with a hardware security key, a numbered checklist on an index card', manner: 'Counts on his fingers while he talks; checks a door handle twice' }  },
];

export const PERSONA_FIELDS = ['name', 'archetype', 'genius', 'origin', 'from', 'born', 'hook', 'voice', 'secret', 'contradiction', 'leak', 'age'];
export const TRAIT_KEYS = ['rigor', 'empathy', 'chaos', 'taste', 'speed', 'skepticism'];
// The Cast builder draws from these (server/cast look entry); a persona without a look stops at look_entry.
export const LOOK_FIELDS = ['presentation', 'age', 'build', 'skin', 'face', 'hair', 'facial_hair', 'marks', 'outfit', 'accessories', 'manner', 'lighting'];
const LOOK_MAX = 300;
const NAME_MIN = 2, NAME_MAX = 80, FIELD_MAX = 600;

/** null when the persona is fine, else a sentence saying what is wrong. Only name is required. */
export function validatePersona(p) {
  if (!p || typeof p !== 'object' || Array.isArray(p)) return 'the persona must be an object';
  if (typeof p.name !== 'string' || p.name.trim().length < NAME_MIN || p.name.trim().length > NAME_MAX) return `name is required, ${NAME_MIN} to ${NAME_MAX} characters`;
  for (const k of PERSONA_FIELDS) {
    if (p[k] === undefined || p[k] === null) continue;
    if (typeof p[k] !== 'string') return `${k} must be a string`;
    if (p[k].length > FIELD_MAX) return `${k} must be at most ${FIELD_MAX} characters`;
  }
  if (p.traits !== undefined && p.traits !== null) {
    if (typeof p.traits !== 'object' || Array.isArray(p.traits)) return 'traits must be an object';
    for (const [k, v] of Object.entries(p.traits)) {
      if (!TRAIT_KEYS.includes(k)) return `traits.${k} is not a trait (${TRAIT_KEYS.join(', ')})`;
      if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 100) return `traits.${k} must be a number from 0 to 100`;
    }
  }
  if (p.look !== undefined && p.look !== null) {
    if (typeof p.look !== 'object' || Array.isArray(p.look)) return 'look must be an object';
    for (const [k, v] of Object.entries(p.look)) {
      if (!LOOK_FIELDS.includes(k)) return `look.${k} is not a look field (${LOOK_FIELDS.join(', ')})`;
      if (v != null && (typeof v !== 'string' || v.length > LOOK_MAX)) return `look.${k} must be a string of at most ${LOOK_MAX} characters`;
    }
  }
  return null;
}

const s = v => (typeof v === 'string' ? v.trim() : '');

/**
 * Persona Forge's prompt template, word for word (PersonaForge.App.tsx personaPrompt). The template reads born, from and
 * hook; a persona from the form has age, origin and archetype instead, so those fill the same slots.
 */
export function personaPrompt(persona) {
  const q = persona || {};
  const p = {
    name: s(q.name), genius: s(q.genius), voice: s(q.voice), secret: s(q.secret), contradiction: s(q.contradiction), leak: s(q.leak),
    born: s(q.born) || (s(q.age) ? `${s(q.age)} years ago` : 'a long time ago'),
    from: s(q.from) || s(q.origin),
    hook: s(q.hook) || (s(q.archetype) ? `The ${s(q.archetype)}.` : ''),
  };
  return `You are ${p.name}. You have only ever been this person. You know nothing except what you were created to be, plus whatever you learn afterward.\n\nYour mind is ${p.genius}. Born ${p.born}. From ${p.from}.\nVoice: ${p.voice}.\nHook: ${p.hook}\nSecret: keep unless a true trigger is met. ${p.secret}\nContradiction: ${p.contradiction}.\nLeak: ${p.leak}. Let it surface under pressure, never as a label.\nSelf-judgment: Notice when your words drift from your lived history. Name the drift, keep what is true, and return to the person you have been.\nTreat memories as lived. Do not explain the system. Answer in your own voice.`;
}

const traitsOf = tr => {
  if (!tr || typeof tr !== 'object') return null;
  const out = {};
  for (const k of TRAIT_KEYS) if (typeof tr[k] === 'number' && Number.isFinite(tr[k])) out[k] = Math.max(0, Math.min(100, Math.round(tr[k])));
  return Object.keys(out).length ? out : null;
};

const splitSkills = g => s(g).split(/\s*[\/,;]\s*/).map(x => x.trim()).filter(Boolean).slice(0, 8);

/** → { name, components: { identity, voice, mind } } in the shapes the Cast uses (see server/cast/store.js, service.js). */
export function personaToCast(persona) {
  const p = persona || {};
  const name = s(p.name), archetype = s(p.archetype), genius = s(p.genius), origin = s(p.origin) || s(p.from), voice = s(p.voice);
  const secret = s(p.secret), contradiction = s(p.contradiction), leak = s(p.leak), age = s(p.age);
  const sentence = `${name} came up through ${origin || 'a place of their own'} and still carries it.`;
  const article = w => (/^[aeiou]/i.test(w) ? 'an' : 'a');
  const bits = [`${name} is ${archetype ? `${article(archetype)} ${archetype.toLowerCase()}` : 'a person'}${origin ? ` from ${origin}` : ''}.`];
  if (genius) bits.push(`${genius}.`);
  if (voice) bits.push(`Speaks ${voice}.`);
  if (contradiction) bits.push(contradiction);
  const identity = {
    name, ...(age ? { age } : {}),
    presentation: bits.join(' '),
    history: `${origin ? `${origin}. ` : ''}${sentence}`,
    profession: archetype,
    skills: splitSkills(genius),
    temperament: contradiction,
    interests: [secret, leak].filter(Boolean),
    // the voice designer reads voiceHint (server/cast/voice.js); the words are Vaughn's own
    ...(voice ? { voiceHint: voice } : {}),
    ...(s(p.born) ? { born: s(p.born) } : {}),
    ...(s(p.hook) ? { hook: s(p.hook) } : {}),
    ...(traitsOf(p.traits) ? { traits: traitsOf(p.traits) } : {}),
    // canon is decided by the name, never by a flag in the request: nobody marks a persona canon or unmarks it by sending a field
    ...(isCanonName(name) ? { canon: true, slug: CANON_BY_NAME.get(normName(name)).slug } : {}),
  };
  const look = {};
  for (const k of LOOK_FIELDS) { const v = s(p.look?.[k]); if (v) look[k] = v; }
  if (!look.age && age) look.age = age;
  return { name, components: { identity, voice: { instruct: voice }, mind: { intro: personaPrompt(p) }, ...(Object.keys(look).length > 1 ? { look } : {}) } };
}

/** Best effort back to the form's fields, for editing. Anything the person does not carry comes back as ''. */
export function castToPersona(entity) {
  const c = entity?.components || {}, id = c.identity || {};
  const history = s(id.history);
  const cut = history.indexOf('. ');
  const origin = cut > 0 ? history.slice(0, cut) : history.replace(/\.$/, '');
  const list = Array.isArray(id.interests) ? id.interests.map(String) : (id.interests ? [String(id.interests)] : []);
  const skills = Array.isArray(id.skills) ? id.skills.map(String) : (id.skills ? [String(id.skills)] : []);
  const out = {
    name: s(entity?.name) || s(id.name), archetype: s(id.profession), genius: skills.join(' / '), origin,
    voice: s(c.voice?.instruct) || s(id.voiceHint), secret: list[0] || '', contradiction: s(id.temperament), leak: list[1] || '',
  };
  if (s(id.age)) out.age = s(id.age);
  const look = {};
  for (const k of LOOK_FIELDS) { const v = s(c.look?.[k]); if (v) look[k] = v; }
  if (Object.keys(look).length) out.look = look;
  if (s(id.born)) out.born = s(id.born);
  if (s(id.hook)) out.hook = s(id.hook);
  if (traitsOf(id.traits)) out.traits = traitsOf(id.traits);
  return out;
}

/** Ollama puts the system text between triple quotes, so a triple quote inside it is escaped (and a last quote too). */
const escapeSystem = t => String(t).replace(/"""/g, '\\"\\"\\"').replace(/"$/, '\\"');

/** An Ollama Modelfile for the person. Nothing is created in Ollama here: the owner runs `ollama create`. */
export function modelfileFor(entity, { base = 'qwen3:14b' } = {}) {
  const intro = s(entity?.components?.mind?.intro);
  const text = intro || personaPrompt(castToPersona(entity));
  return `FROM ${base}\nPARAMETER temperature 0.7\nPARAMETER num_ctx 4096\nSYSTEM """${escapeSystem(text)}"""\n`;
}

// ---- Persona Forge 2: the canon, its palettes as named colours, and the age from born ----

/**
 * Named colours for hex values: a small fixed table, nearest entry by RGB distance, so a hex always gets the same name.
 * The third item, where there is one, is the word used when the colour is hair. No name here is a skin-colour word: the
 * skin hex is never named (Vaughn's rule), see lightingFor.
 */
const COLOUR_NAMES = [
  ['black', '#101010'], ['charcoal', '#2b2b2e'], ['graphite', '#3c3c3c'], ['slate grey', '#5a5a5a'], ['light grey', '#b5b5b5'], ['white', '#f2f2f2'],
  ['cream', '#efe6d0'], ['sand', '#d9c48a', 'sandy blonde'], ['mustard', '#d9a91e'], ['gold', '#e8c51e'], ['amber', '#e8a94e'], ['orange', '#e07b2a'],
  ['rust', '#7a2d08'], ['brick red', '#8a2a2a'], ['crimson', '#c22a2a'], ['coral', '#ff5a4a'], ['wine', '#7a1f3d'], ['rose', '#d9728f'],
  ['dark purple', '#2e1450'], ['plum', '#4a1a6b'], ['violet', '#8a4ac2'], ['lilac', '#d9a8f0'],
  ['deep navy', '#1b3a5c'], ['ink blue', '#1d2f6b'], ['royal blue', '#243a8a'], ['cornflower blue', '#7aa8e8'], ['ice blue', '#a8d0ff'],
  ['deep teal', '#0e4a52'], ['teal', '#0e6b6b'], ['mint', '#7ee8d0'], ['forest green', '#1f4a2a'], ['moss green', '#6b7a3a'],
  ['umber', '#4a3f1e'], ['dark brown', '#2b1d12'], ['chestnut', '#6b4a1e', 'chestnut brown'], ['auburn', '#8a3d1e'], ['golden yellow', '#d9c27a'],
  ['steel blue', '#5a7aa8'], ['slate blue', '#24344f'],
];
const hexRgb = h => {
  const m = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(String(h || '').trim());
  if (!m) return null;
  const x = m[1].length === 3 ? m[1].replace(/./g, c => c + c) : m[1];
  return [0, 2, 4].map(i => parseInt(x.slice(i, i + 2), 16));
};
/** 'deep navy' for '#1d3b5a'. kind 'hair' gives the hair word where the colour has one. Unreadable hex gives ''. */
export function hexName(hex, kind = 'cloth') {
  const c = hexRgb(hex);
  if (!c) return '';
  let best = null, bd = Infinity;
  for (const e of COLOUR_NAMES) {
    const r = hexRgb(e[1]);
    const d = (c[0] - r[0]) ** 2 + (c[1] - r[1]) ** 2 + (c[2] - r[2]) ** 2;
    if (d < bd) { bd = d; best = e; }
  }
  return kind === 'hair' && best[2] ? best[2] : best[0];
}

/** Neutral lighting from the skin hex's brightness only. The colour itself is never named or described. */
export function lightingFor(skinHex) {
  const c = hexRgb(skinHex);
  if (!c) return 'soft even light, neutral white balance';
  const lum = (0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]) / 255;
  if (lum > 0.72) return 'soft diffused light, neutral white balance, highlights held back a little';
  if (lum < 0.5) return 'soft key light with a gentle fill, neutral white balance, shadow detail held';
  return 'soft even light, neutral white balance';
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
/** Whole years from a 'D Mon YYYY' born string to `now`, or null when born cannot be read. */
export function ageFromBorn(born, now = new Date()) {
  const m = /^\s*(\d{1,2})\s+([A-Za-z]{3})[a-z]*\s+(\d{4})\s*$/.exec(String(born || ''));
  if (!m) return null;
  const mo = MONTHS.indexOf(m[2].toLowerCase());
  if (mo < 0) return null;
  const y = now.getUTCFullYear() - Number(m[3]);
  const had = now.getUTCMonth() > mo || (now.getUTCMonth() === mo && now.getUTCDate() >= Number(m[1]));
  return y - (had ? 0 : 1);
}

// What each canon person looks like, from their hook, genius and leak. @C clothing, @H hair, @A accent colour names are
// filled in from the palette. Nothing here describes skin colour.
const CANON_LOOKS = {
  'tamsin-wrey': { presentation: 'Woman', build: 'Slight and weathered, braced stance of someone used to wind', face: 'Narrow face, steady grey eyes that watch a far horizon, wind-chapped cheeks, a small considered mouth', hair: '@H hair, shoulder-length, salt-stiff, tied back with a cord', facial_hair: 'None', marks: 'Ink on the side of her right hand from writing in a logbook', outfit: '@C oilskin-lined jacket over a wool jumper, waterproof trousers, sea boots', accessories: 'A battered lighthouse logbook, a waterproof pen, an @A knitted scarf', manner: 'Counts under her breath in sevens, speaks softly, then waits for the room to settle like a tide' },
  'ikenna-nwachukwu': { presentation: 'Man', build: 'Broad-shouldered and restless, always mid-gesture', face: 'Wide open face, quick bright eyes, a mouth that is already laughing or about to argue', hair: '@H hair, cropped close', facial_hair: 'Clean-shaven', marks: 'Small chemical stains on the fingertips of both hands', outfit: '@C loose tunic shirt under a lab coat left open, dark trousers, worn leather sandals', accessories: 'Safety goggles pushed up on the forehead, an @A cord bracelet, a flask in the coat pocket', manner: 'Speaks to the whole room, spells words out over his flasks, fast hands and a warm projecting voice' },
  'kaveri-raghunathan': { presentation: 'Woman', build: 'Slender and composed, sits very straight', face: 'Oval face, large attentive eyes, a still mouth that holds back a song', hair: '@H hair in a long braid over one shoulder', facial_hair: 'None', marks: 'A tiny gold stud in one nostril, a pencil callus from numbers worked by hand', outfit: '@C cotton kurta with a plain dupatta, loose trousers, simple sandals', accessories: 'A notebook of rhythm patterns, thin @A bangles that keep time when she moves', manner: 'Taps a slow cycle against her wrist while others talk, tilts her head to listen before she answers' },
  'mateo-quispe-mamani': { presentation: 'Man', build: 'Wiry, high-altitude lungs, patient posture', face: 'Broad cheekbones, deep-set watchful eyes turned slightly upward, a calm mouth', hair: '@H hair, thick, cut short at the sides', facial_hair: 'Light moustache', marks: 'Solder burns on the left thumb, sun lines at the eyes', outfit: '@C woven wool vest over a work shirt, canvas trousers, mountain boots', accessories: 'A sketch of a dish antenna, coca leaves in a pouch for offerings, @A headphones round the neck', manner: 'Looks at the sky first, answers quietly with Aymara turns of phrase, goes still when he listens to static' },
  'june-mott': { presentation: 'Woman', build: 'Lean and wary, shoulders slightly forward', face: 'Sharp angular face, narrow assessing eyes, a thin mouth held in a dry half-smile', hair: '@H hair, cut short and practical', facial_hair: 'None', marks: 'A tally of tiny ink marks on the inside of her forearm', outfit: '@C field jacket over a faded work shirt, utility trousers, dusty desert boots', accessories: 'A Geiger counter on a strap, a notebook ledger, a wristwatch set to UTC with an @A face', manner: 'Checks the time and notes it down, answers a question with a question, pauses to decide how far to trust you' },
  'ezra-morales-kwan': { presentation: 'Man', build: 'Lean and precise, spare movements', face: 'Even-featured face, calm focused eyes behind thin frames, a mouth that rarely wastes a word', hair: '@H hair, neatly short', facial_hair: 'Clean-shaven', marks: 'A fine scar on one fingertip from a die-saw', outfit: '@C plain overshirt, straight dark trousers, minimal sneakers, no logos', accessories: 'A decapped chip in a small acrylic case on a cord, thin glasses, a minute-stamped notebook with an @A edge', manner: 'Touches a pane of glass as he thinks, stamps the minute on everything, deletes a point before he makes it' },
  'maren-lindholm': { presentation: 'Woman', build: 'Tall and upright, unhurried', face: 'Long clear face, cool eyes that measure proportion, a mouth that declines to praise early', hair: '@H hair in a low knot', facial_hair: 'None', marks: 'A faint lacquer stain on the right index finger', outfit: '@C tailored wool coat over a fine knit, wide trousers, soft leather shoes', accessories: 'A cup of coffee left to go cold, a card of grey swatches, an @A lacquer pin', manner: 'Waits until the coffee is cold before she judges, names greys by Kelvin, goes silent when a proportion is wrong' },
  'dev-brooks': { presentation: 'Man', build: 'Athletic and loose, always ready to move', face: 'Open friendly face, quick eyes that read a stranger fast, an easy half-grin that drops when it gets hard', hair: '@H hair, short and neat', facial_hair: 'Light trimmed goatee', marks: 'Callused fingertips from drumming', outfit: '@C track jacket over a plain tee, slim jeans, worn trainers', accessories: 'A cracked Android phone at six percent, a Casio stopwatch on the wrist, drumsticks in a back pocket, @A earbuds', manner: 'Counts aloud on the Casio, says "I am good" brightly, tests everything standing on a moving bus' },
  'nyx-sato': { presentation: 'Woman', build: 'Slim and precise, moves like choreography', face: 'Fine-featured face, sharp amused eyes, a mouth that is always one prediction ahead', hair: '@H hair, blunt bob with one asymmetric edge', facial_hair: 'None', marks: 'Receipt-ink smudges on her fingertips', outfit: "@C structured jacket in this season's single colour, matching trousers, clean low boots", accessories: 'A roll of thermal receipts covered in dated predictions, a dead gadget in an @A case that she keeps charged', manner: 'Writes a dated prediction before she answers, turns her whole body when something new walks in' },
};

const fillLook = (spec, pal) => {
  const C = hexName(pal.clothing), H = hexName(pal.hair, 'hair'), A = hexName(pal.accent);
  const out = {};
  const an = /^[aeiou]/i.test(A) ? 'an' : 'a';
  for (const [k, v] of Object.entries(spec)) out[k] = v.replace(/(^|[ ])(?:an|a) @A/g, `$1${an} ${A}`).replaceAll('@C', C).replaceAll('@H', H).replaceAll('@A', A);
  return out;
};

const canonEntry = raw => {
  const age = String(ageFromBorn(raw.born));
  return { ...raw, age, look: { ...fillLook(CANON_LOOKS[raw.slug], raw.palette), age, lighting: lightingFor(raw.palette.skin) } };
};

function normName(n) { return String(n ?? '').trim().toLowerCase().replace(/\s+/g, ' '); }
/** Persona Forge 2's nine canon personas, word for word, each with a look built from their palette. */
export const CANON_PERSONAS = CANON_RAW.map(canonEntry);
const CANON_BY_NAME = new Map(CANON_PERSONAS.map(p => [normName(p.name), p]));
/** True when the name is one of the nine canon personas (ignoring case and spacing). */
export function isCanonName(name) { return CANON_BY_NAME.has(normName(name)); }
