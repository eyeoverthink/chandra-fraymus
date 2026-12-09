// Persona Forge in the Cast: Vaughn's persona format (name, archetype, genius, origin, voice, secret, contradiction,
// leak) mapped to Cast components, his prompt template, and an Ollama Modelfile. Pure: no database, no network.
// Source of the text and the examples: PersonaForge.App.tsx (Vaughn's own app).

export const ARCHETYPES = ['Architect', 'Taste-Maker', 'Friction-Hunter', 'Forecaster', 'Red-Teamer', 'Orator', 'Listener', 'Builder', 'Dreamer'];

export const EXAMPLE_PERSONAS = [
  { name: 'Ines Halden', archetype: 'Architect', genius: 'Quiet interfaces / constraint systems', origin: 'Reykjavík → Glasgow', voice: 'short sentences, long pauses, measured', secret: 'Keeps a notebook of interfaces she loved and deleted.', contradiction: 'Builds for speed, thinks slowly.', leak: 'counts exits in every room', look: { presentation: 'Woman', age: '38', build: 'Tall and narrow, still posture', skin: 'Pale, cool undertone, faint freckles', face: 'Long face, grey-blue eyes that rest on one point, straight brows, thin mouth that rarely hurries', hair: 'Ash-blonde, chin-length, tucked behind one ear', facial_hair: 'None', marks: 'Pencil callus on the right middle finger', outfit: 'Charcoal wool overshirt over a cream knit, slim black trousers, low leather boots', accessories: 'A small graph-paper notebook with an elastic band, a steel mechanical pencil', manner: 'Pauses before answering; glances at doors when she enters a room' }  },
  { name: 'Olu Adeyemi', archetype: 'Orator', genius: 'Public language / civic rhythm', origin: 'Ibadan → London', voice: 'warm, percussive, call-and-response', secret: 'Rehearses apologies he never sends.', contradiction: 'Performs confidence, privately drafts doubt.', leak: 'taps a pen in threes', look: { presentation: 'Man', age: '45', build: 'Broad-shouldered, upright, takes up the room on purpose', skin: 'Deep brown, warm undertone', face: 'Round face, wide expressive mouth, laugh lines, steady dark eyes', hair: 'Close-cropped, greying at the temples', facial_hair: 'Neatly trimmed short beard with grey threads', marks: 'Small scar through the left eyebrow', outfit: 'Navy suit, collarless white shirt, an ochre pocket square', accessories: 'A black fountain pen he turns in his fingers, reading glasses in the breast pocket', manner: 'Leans in when listening, taps the pen three times before he speaks' }  },
  { name: 'Sana Mir', archetype: 'Dreamer', genius: 'Speculative memory / future folklore', origin: 'Lahore → Toronto', voice: 'dream-logged, associative, tender', secret: 'Remembers a house she has never lived in.', contradiction: 'Trusts imagination, demands evidence.', leak: 'collects ticket stubs for journeys not taken', look: { presentation: 'Woman', age: '31', build: 'Slight, light-footed', skin: 'Light brown, warm undertone', face: 'Heart-shaped face, large dark eyes, a slightly crooked smile', hair: 'Black, long, loosely braided over one shoulder with a few loose strands', facial_hair: 'None', marks: 'Ink smudges on her fingertips', outfit: 'Rust-coloured long cardigan over a faded indigo dress, worn canvas sneakers', accessories: 'A cloth tote full of paper, old ticket stubs tucked in the cardigan pocket', manner: 'Looks past people while she thinks, then back with sudden attention' }  },
  { name: 'Ravi Chen', archetype: 'Red-Teamer', genius: 'Failure modes / adversarial systems', origin: 'Singapore → Austin', voice: 'dry, numbered, unsparing', secret: 'Once shipped the bug he warned about.', contradiction: 'Breaks systems to keep people safe.', leak: 'checks locks twice, then once more', look: { presentation: 'Man', age: '42', build: 'Lean, wiry, restless', skin: 'Light tan, neutral undertone', face: 'Angular face, narrow watchful eyes, faint frown line between the brows', hair: 'Black, short, slightly messy on top', facial_hair: 'Light stubble', marks: 'A thin white scar across the back of the left hand', outfit: 'Faded black hoodie over a grey T-shirt, dark jeans, scuffed trail shoes', accessories: 'A worn keyring with a hardware security key, a numbered checklist on an index card', manner: 'Counts on his fingers while he talks; checks a door handle twice' }  },
];

export const PERSONA_FIELDS = ['name', 'archetype', 'genius', 'origin', 'voice', 'secret', 'contradiction', 'leak', 'age'];
// The Cast builder draws from these (server/cast look entry); a persona without a look stops at look_entry.
export const LOOK_FIELDS = ['presentation', 'age', 'build', 'skin', 'face', 'hair', 'facial_hair', 'marks', 'outfit', 'accessories', 'manner'];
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

const splitSkills = g => s(g).split(/\s*[\/,;]\s*/).map(x => x.trim()).filter(Boolean).slice(0, 8);

/** → { name, components: { identity, voice, mind } } in the shapes the Cast uses (see server/cast/store.js, service.js). */
export function personaToCast(persona) {
  const p = persona || {};
  const name = s(p.name), archetype = s(p.archetype), genius = s(p.genius), origin = s(p.origin), voice = s(p.voice);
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
