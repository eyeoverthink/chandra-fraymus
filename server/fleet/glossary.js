/**
 * Vaughn's words → what they mean in Chandra → the tools that do it (2026-12-06). Vaughn: "wire common language into
 * the agents so they know what I mean if I ask for anything related to what we are building, now and previously."
 *
 * Every agent run reads its task through this: the entries the words match PIN their tools into the run's offer
 * (fleet/runtime.js → selectToolsForRun) and add a short note to the system prompt (systemPrompt → glossaryBlock).
 * People of the Cast are matched by name from the live store, so a person built tomorrow is known tomorrow.
 *
 * Terms are lower-case phrases matched on word boundaries (a trailing s / es is allowed). Words that are also
 * everyday words ("take", "look", "cast", "turn") only appear inside phrases, so "take a look at this" matches nothing.
 * To add something new: one entry here — its tools must exist (test/glossary.test.js checks the source).
 */
import { db } from '../db.js';

export const GLOSSARY = [
  { id: 'bands', terms: ['band', 'gig', 'bandleader', 'round robin', 'agent team', 'team of agents', 'teams of agents', 'line-up', 'chemistry between agents'],
    means: 'Bands: agents that play one piece of work together, each on an instrument (researcher, architect, builder, checker, writer, narrator, producer), scored against one agent alone; they stay together, rest or break up.',
    tools: ['band.form', 'band.play', 'band.list', 'band.record', 'band.templates', 'band.propose_template'] },
  { id: 'cast', terms: ['the cast', 'cast member', 'person build', 'the builder', 'likeness', 'reference views', 'turnaround', 'turn her around', 'turn him around', 'turn them around', 'side and back views', 'face references', 'build the person', 'build the people', 'name the agents', 'agents as people'],
    means: 'The Cast: Chandra\'s agents become people (name, photoreal look, views, likeness LoRA, faces, voice, 3-D body, intro clip), built by a nightly builder step by step.',
    tools: ['cast.person', 'looks.cast_views', 'cast.list', 'looks.cast_faces', 'looks.cast_train', 'cast.place', 'cast.ask'] },
  { id: 'series', terms: ['series bible', 'show look', 'house style', 'master style', 'style guide', 'series look', 'grade it to the series', 'the series'],
    means: 'A series: one show\'s look (measured palette + described style) pasted unchanged as STYLE / FINISH / EXCLUSIONS into every prompt, with a colour grade and a style match score.',
    tools: ['series.create', 'series.list', 'series.check', 'series.cast_add', 'series.cast_questions', 'series.cast_list'] },
  { id: 'make', terms: ['8-bit', '8 bit', '2-bit', '2 bit', 'pixel art', 'cartoon', 'comic', 'explainer', 'kurzgesagt', 'stick figure', 'story short', 'flat animation', 'animated short', 'make a film', 'make a video', 'make a short'],
    means: 'Make: a typed sentence becomes a film or still in a look (8-bit, 2-bit, cartoon, comic, explainer, flat, stick), script written, voiced in Vaughn\'s voice, checked, put on the shelf.',
    tools: ['studio.create', 'studio.create_status', 'make_chain.run'] },
  { id: 'short-film', terms: ['short film', 'realistic film', 'realistic video', 'photoreal', 'real looking video', 'storyboard'],
    means: 'A realistic short film: shots planned, storyboard stills painted (with the cast\'s likeness), each still brought to life by Wan, joined, graded and given sound.',
    tools: ['looks.short_film', 'looks.status'] },
  { id: 'episode', terms: ['episode', 'multi-act', 'three acts', 'series of shorts'],
    means: 'An episode: a premise outlined into acts, each act a checked flat or stick film, joined with cards.',
    tools: ['episode.create', 'episode.status'] },
  { id: 'music', terms: ['song', 'music', 'soundtrack', 'instrumental', 'lyrics', 'jingle'],
    means: 'Music: ACE-Step on fraymus-home writes a song or instrumental; length, tempo and sung words are measured.',
    tools: ['music.create', 'music.status'] },
  { id: 'world', terms: ['walkable', 'walk through', '3d world', '3d map', '3d city', 'city view', 'street view', 'machine city', 'address in 3d', 'move the character', 'place a character'],
    means: 'Walkable worlds: a place, address or picture becomes a page you walk through (streets, traffic, weather, characters), checked in a real browser.',
    tools: ['world.create', 'world.status', 'world.place_character', 'world.edit'] },
  { id: 'game', terms: ['platformer', 'platform game', 'game level', 'make a game', 'browser game'],
    means: 'Games: words or a picture become a platform game whose level is proven winnable before it is kept.',
    tools: ['game.create', 'game.status'] },
  { id: 'restyle', terms: ['restyle', 'woodblock', 'ascii', 'lego', 'brick look', '16-bit', 'in the style of', 'convert this picture', 'convert this video', 'ukiyo-e', 'silkscreen', 'stencil'],
    means: 'Looks: a picture or clip restyled (woodblock, ascii, brick, comic, 8-bit…) or a new picture painted in a named style; style names only route, never reach the prompt.',
    tools: ['looks.convert', 'looks.list', 'looks.generate'] },
  { id: 'paint', terms: ['paint a picture', 'paint me', 'draw me', 'make an image', 'make a picture', 'generate an image'],
    means: 'A still picture painted on fraymus-home (SDXL / Animagine) in a recipe, optionally in a series look.',
    tools: ['looks.generate', 'looks.status'] },
  { id: 'motion', terms: ['bring it to life', 'make it move', 'animate this picture', 'animate the still', 'wan', 'continue the clip', 'extend the clip'],
    means: 'Motion: a still brought to life by Wan 2.2 on fraymus-home (camera held unless asked), or a clip continued from its last frame.',
    tools: ['looks.motion', 'looks.extend', 'looks.animate'] },
  { id: 'model3d', terms: ['3d model', 'avatar', 'glb', 'rig it', 'rigged', 'walk cycle', 'unirig', 'model sheet', 'character rig'],
    means: '3-D characters: Hunyuan3D models a figure, it is cleaned, coloured and slimmed, rigged (our own or UniRig) with walk / wave / idle, and can be placed in a city.',
    tools: ['looks.avatar', 'looks.character_rig', 'looks.model_prep', 'looks.unirig', 'looks.model_sheet', 'world.place_character'] },
  { id: 'take', terms: ['camera take', 'my take', 'the take', 'film the take', 'record a take', 'take film'],
    means: 'A camera take: a path recorded walking a city page, rendered as colour / clay / depth, then repainted as a real-looking film that follows the camera.',
    tools: ['world.film_take', 'world.film_take_status', 'looks.from_take'] },
  { id: 'edit', terms: ['trim', 'cut the first', 'cut the last', 'slow down', 'speed up', 'loop it', 'make it vertical', 'edit the clip', 'edit this video', 'fade out'],
    means: 'Editing a clip in words: trim, cut, speed, reverse, loop, fade, mute, crop; the result is measured before it is kept.',
    tools: ['looks.edit_clip'] },
  { id: 'sound', terms: ['sound bed', 'ambience', 'sound effects', 'add sound', 'background sound'],
    means: 'Sound pass: an ambience bed (rain, city, sea, forest…) and hits synthesised offline and mixed under a clip.',
    tools: ['looks.sound'] },
  { id: 'layers', terms: ['cut out', 'cutout', 'background plate', 'remove the background', 'separate the subject'],
    means: 'Layers: a picture split into its subject (transparent) and a repainted background plate, plus a coarse level.',
    tools: ['looks.layers'] },
  { id: 'vector', terms: ['vector', 'svg', 'rotoscope', 'trace it'],
    means: 'Vector rotoscope: a picture or clip traced into SVG (ink, cutout, comic, neon).',
    tools: ['looks.vector'] },
  { id: 'camera-rig', terms: ['bullet time', 'fpv', 'crane shot', 'push in', 'ken burns', 'camera move'],
    means: 'Camera moves on a still: push-in, pan, orbit… or two-layer rigs (bullet-time, FPV dive, crane-up).',
    tools: ['looks.rig', 'looks.animate'] },
  { id: 'citation', terms: ['citation shot', 'show the source', 'cite the source', 'sources reel'],
    means: 'Citation shots: the source page with the supporting sentence highlighted, filmed; a line the source does not support gets none.',
    tools: ['looks.citation'] },
  { id: 'chains', terms: ['make chain', 'chain of makers', 'story to short', 'one idea through'],
    means: 'Make chains: one idea carried through several makers (write → paint → move → voice…), each step checked against what it was handed.',
    tools: ['make_chain.run', 'make_chain.list', 'make_chain.status'] },
  { id: 'receipts', terms: ['receipt', 'signed record', 'proof of what agents did', 'audit trail'],
    means: 'Receipts: signed SVA-ER/1 records of agents\' tool calls and approvals (hashes only), verifiable offline with Chandra\'s public key.',
    tools: ['receipts.status'] },
  { id: 'rea', terms: ['reverse engineer', 'rea', 'decompile', 'disassemble', 'binary', 'dossier'],
    means: 'Reverse engineering: Chandra\'s evidence-first REA protocol (facts → claims → checks) and the REA toolkit (274 rea.* tools; the ones that run programs ask first).',
    tools: ['rea_run'] },
  { id: 'library', terms: ['nomad', 'offline library', 'kiwix', 'first aid', 'offline wikipedia', 'medlineplus'],
    means: 'Project NOMAD\'s offline library on fraymus-home (Wikipedia, MedlinePlus, docs, guides) — search it and cite the page that answers.',
    tools: ['nomad.library_search', 'nomad.library_read', 'nomad.library_books'] },
  { id: 'lessons', terms: ['khan academy', 'kolibri', 'lesson film', 'film a lesson'],
    means: 'Kolibri lessons on NOMAD: find a lesson and make a flat film from its own words.',
    tools: ['kolibri.lesson_film', 'kolibri.lesson_search', 'kolibri.lesson_read'] },
  { id: 'maps', terms: ['where is', 'how far is', 'what is around', 'directions to', 'on the map'],
    means: 'Offline maps (NOMAD\'s Protomaps + Wikipedia coordinates): find a place or street address, describe an area; nothing leaves the network.',
    tools: ['map.find_place', 'map.describe_area', 'map.regions'] },
  { id: 'weather', terms: ['weather', 'forecast', 'storm warning', 'is it raining'],
    means: 'The weather sense (US National Weather Service, rounded location): forecast and active alerts.',
    tools: ['weather.now'] },
  { id: 'traffic', terms: ['traffic lights', 'traffic light', 'signal timing', 'retime the lights', 'what-if'],
    means: 'The traffic lab: a simulator checked against Webster that retimes a city\'s lights and runs what-ifs (rush, rain, a closed street).',
    tools: ['traffic.tune', 'traffic.status'] },
  { id: 'dreams', terms: ['dream', 'dream team', 'dream backlog', 'dream reel', 'lessons it learned'],
    means: 'Grounded dreams: lessons the daemon may only write from what happened; a backlog translated into experiments, code or ideas by the dream team.',
    tools: ['dreams.status', 'dreams.translate', 'dreams.skip'] },
  { id: 'skills', terms: ['make me a tool', 'make a tool', 'forge a skill', 'new skill', 'skill forge'],
    means: 'Make me a tool: a need in one sentence → a program proven by execution → a sandboxed skill.* tool every agent can call.',
    tools: ['skill.make', 'skill.make_status', 'skill_forge'] },
  { id: 'self-mod', terms: ['self-mod', 'self modification', 'the kernel', 'tunable', 'code branch', 'merge the branch', 'reject the branch'],
    means: 'The self-modification kernel: parameter experiments kept or reverted on measurement, and code branches built and tested for Vaughn to merge.',
    tools: ['self_modify'] },
  { id: 'agi', terms: ['agi', 'g-score', 'the gauge', 'capability benchmark', 'how smart', 'superintelligence', 'neural network', 'transformer'],
    means: 'Progress toward AGI: the 12 falsifiable requirements scored from Chandra\'s own measurements, and the capability gauge (g-score) with the reasoner.',
    tools: ['agi_progress', 'reason', 'system_status'] },
  { id: 'status', terms: ['system status', 'how is chandra', 'what is running', 'what broke', 'self-audit', 'card time', 'card ledger'],
    means: 'Chandra\'s own state: runs, failures, audits, model machines, and which job used whose card time.',
    tools: ['system_status', 'self_audit_status', 'card_ledger'] },
  { id: 'email', terms: ['email', 'inbox', 'mail', 'draft a reply'],
    means: 'Email: read, search and draft locally; sending always asks Vaughn first and must repeat the recipients and subject.',
    tools: ['email.inbox', 'email.search', 'email.read', 'email.draft', 'email.drafts', 'email.status'] },
  { id: 'social', terms: ['instagram', 'tiktok', 'twitter', 'facebook', 'linkedin', 'bluesky', 'social media', 'my socials'],
    means: 'The social browser: a real window Vaughn logged into himself; agents may open and read, clicking and typing ask first.',
    tools: ['social.status', 'social.open', 'social.read'] },
  { id: 'store', terms: ['store', 'shopify', 'printify', 'merch', 'apparel', 'products', 'revenue'],
    means: 'Commerce: content-to-commerce, apparel, mystery-shopper audit and store fixer pipelines (live-store changes ask first).',
    tools: ['commerce.full_pipeline', 'apparel.full_pipeline', 'shopper.audit', 'fixer.full_pipeline', 'commerce.revenue_summary'] },
  { id: 'youtube', terms: ['outlier', 'youtube research', 'watched channels', 'channels report'],
    means: 'YouTube research: outliers against subscribers and the channel\'s own median, from watched channels without an API key.',
    tools: ['youtube.channels_report', 'youtube.board', 'youtube.search_outliers'] },
  { id: 'attachments', terms: ['this file', 'attached', 'attachment', 'the pdf', 'this document'],
    means: 'Files attached on the home screen: read them (PDF, Office, OCR, speech) or absorb them into memory.',
    tools: ['attachment.read', 'attachment.absorb'] },
  { id: 'memory', terms: ['remember that', 'what do you know about', 'do you remember', 'recall'],
    means: 'Memory: per-agent memories searched by meaning, and facts that keep only the current value.',
    tools: ['agent_recall', 'agent_remember', 'fact_lookup', 'fact_assert'] },
  { id: 'fraynix', terms: ['fraynix', 'continuity', 'plasmid', 'dna save'],
    means: 'FRAYNIX continuity on H:: status, verify the newest plasmid, recall, learn and save (the last two ask first).',
    tools: ['fraynix.status', 'fraynix.recall', 'fraynix.verify', 'fraynix.save'] },
  { id: 'video-studio', terms: ['video studio', 'ohgee', 'studio recipe'],
    means: 'OhGee\'s fraymus-video-studio on fraymus-home: its recipes, renders (ask first) and its memory.',
    tools: ['videostudio.recipes', 'videostudio.render', 'videostudio.brain_search'] },
  { id: 'narrate', terms: ['narrate', 'say on stream', 'narrator', 'in my voice'],
    means: 'The narrator: one line spoken in Vaughn\'s voice (VoiceStudio vaughn-one) on the stream overlay.',
    tools: ['narrate'] },
  { id: 'research', terms: ['arxiv', 'papers', 'research scout', 'latest research'],
    means: 'The research scout: papers read for things the organism can move, translated into experiments, code or ideas.',
    tools: ['research_scout'] },
  { id: 'group', terms: ['debate', 'swarm', 'ask several agents', 'second opinion from agents'],
    means: 'Groups of agents: a debate with rebuttals, or a swarm of agents chosen by meaning whose answers are combined.',
    tools: ['debate_run', 'swarm_initiate'] },
  { id: 'forge', terms: ['new agent', 'create an agent', 'create agent', 'forge an agent', 'make an agent'],
    means: 'Agent Forge: a goal becomes a new agent manifest, runnable at once; a person\'s forge is never capped.',
    tools: ['agent_forge'] },
  { id: 'app-builder', terms: ['build an app', 'build a app', 'app builder', 'milestone build', 'multi-file app', 'build me an app', 'propose an app', 'scaffold an app', 'write an app', 'create an app'],
    means: 'App builder: a written spec becomes a milestone plan (scaffold → features → tests) via app.propose; you approve the whole build once in App Builds, then each milestone runs as its own agent run, commits locally, and node --test runs under the permission model.',
    tools: ['app.propose'] },
  { id: 'streaming', terms: ['stream overlay', 'donation', 'emote', 'living artifact', 'obs'],
    means: 'Streaming: living-artifact minting and the OBS overlay (a fake donation asks first while the overlay is open).',
    tools: ['streaming.mint_artifact', 'streaming.overlay_status', 'streaming.list_artifacts'] },
  { id: 'machines', terms: ['fraymus-home', 'home pc', 'the worker', 'the pool', 'the gpu', 'the card'],
    means: 'The machines: fraymus-home (RTX 5070, models + media worker), this PC (RTX 3070), the VPSs; which one answered and whose card time went where.',
    tools: ['system_status', 'card_ledger'] },
];

const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, ch => String.fromCharCode(92) + ch);
const RX = new Map();
const rxOf = term => { if (!RX.has(term)) RX.set(term, new RegExp(`(^|[^a-z0-9])${esc(term)}(s|es)?(?![a-z0-9])`, 'i')); return RX.get(term); };

/** The entries the text matches, best first (more matched terms, then earlier in the text). */
export function matchGlossary(text, { max = 6 } = {}) {
  const t = String(text || '');
  const hits = [];
  for (const e of GLOSSARY) {
    let n = 0, first = Infinity, said = null;
    for (const term of e.terms) { const m = rxOf(term).exec(t); if (m) { n++; if (m.index < first) { first = m.index; said = term; } } }
    if (n) hits.push({ ...e, n, first, said });
  }
  return hits.sort((a, b) => b.n - a.n || a.first - b.first).slice(0, max);
}

let peopleCache = { at: 0, list: [] };
function livePeople() {
  if (Date.now() - peopleCache.at < 120_000) return peopleCache.list;
  let list = [];
  try { list = db.prepare(`SELECT id, name, status FROM entities WHERE kind = 'person' AND status NOT IN ('merged', 'left_out')`).all(); }
  catch (e) { if (!/no such table/.test(e.message)) console.error('[glossary] people:', e.message); }
  peopleCache = { at: Date.now(), list };
  return list;
}
/** People of the Cast the text names: the full name in any case, or the first name capitalised as written. */
function peopleIn(text, people) {
  const t = String(text || '');
  return people.filter(p => {
    const name = String(p.name || '').trim();
    if (name.length < 3) return false;
    if (rxOf(name.toLowerCase()).test(t)) return true;
    const first = name.split(/\s+/)[0];
    return first.length >= 3 && new RegExp(`(^|[^A-Za-z0-9])${esc(first)}(?![A-Za-z0-9])`).test(t);
  }).slice(0, 3);
}

/** Tools to pin into a run's offer for this text (each matched entry's first four, at most `max`). */
export function glossaryPins(text, { max = 10, people = livePeople } = {}) {
  const out = [];
  if (peopleIn(text, people()).length) out.push('cast.person', 'looks.cast_views');
  for (const e of matchGlossary(text)) for (const tool of e.tools.slice(0, 4)) if (!out.includes(tool)) out.push(tool);
  return out.slice(0, max);
}

/** The prompt note: what the words in this task mean in Chandra and which tools do it ('' when nothing matched). */
export function glossaryBlock(text, { people = livePeople, max = 5 } = {}) {
  const lines = [];
  for (const p of peopleIn(text, people())) lines.push(`- "${p.name}" is a person of the Cast (id ${p.id}, ${p.status}). Use cast.person to see them; a build step is redone with POST /api/cast/${p.id}/build {redo}.`);
  for (const e of matchGlossary(text, { max })) lines.push(`- "${e.said}" → ${e.means} Use: ${e.tools.slice(0, 4).join(', ')}.`);
  if (!lines.length) return '';
  return `\n\nWhat Vaughn's words mean here (Chandra's own names for what was built — prefer these tools):\n${lines.slice(0, max).join('\n')}`;
}
