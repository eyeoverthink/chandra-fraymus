// The one list of VoiceStudio voices Chandra will speak in: Vaughn's own, plus every person of the Cast who has a chosen voice.
// Read from the store on every call (never cached): a voice chosen a minute ago must be allowed at once.
import { listEntities } from '../cast/store.js';

// vaughn-two (VoiceStudio profile 51a936a4): Vaughn's choice for narration, 2026-12-08 (set CREATION_VS_VOICE_HERO=vaughn-two)
export const OWNER_VOICES = ['vaughn-one', 'vaughn-two', 'overlord'];
const SPEAKING = ['building', 'ready', 'merged'];

export function allowedVoices({ list = listEntities } = {}) {
  const set = new Set(OWNER_VOICES);
  try {
    for (const e of list({ kind: 'person' })) {
      if (!SPEAKING.includes(e.status)) continue;
      const name = e.components?.voice?.name;
      if (typeof name === 'string' && name) set.add(name);
    }
  } catch (e) { console.error(`voices: could not read the cast: ${e.message}`); }
  return set;
}

// The film slots' defaults, read when a line is spoken (not at load): hero = first cast member, robot = second.
const SLOT_DEFAULTS = { hero: 'vaughn-one', robot: 'overlord' };
const slotSetting = (slot, env) => slot === 'robot' ? env.CREATION_VS_VOICE_ROBOT : (env.CREATION_VS_VOICE_HERO || env.FRAYMUS_VOICE_ID);

/**
 * The VoiceStudio voice for one film speaker (2026-12-07): a Cast person named in the film speaks in their own chosen
 * voice; anyone else gets the slot's voice from the environment as it is now. Only allowed voices are ever returned.
 */
export function filmVoiceFor(speaker, slot, { list = listEntities, env = process.env } = {}) {
  const allowed = allowedVoices({ list });
  const who = String(speaker || '').trim().toLowerCase();
  if (who) {
    try {
      const person = list({ kind: 'person' }).find(e => SPEAKING.includes(e.status) && String(e.name || '').trim().toLowerCase() === who);
      const own = person?.components?.voice?.name;
      if (own && allowed.has(own)) return own;
    } catch (e) { console.error(`voices: could not read the cast: ${e.message}`); }
  }
  const fallback = SLOT_DEFAULTS[slot] || SLOT_DEFAULTS.hero;
  const set = slotSetting(slot, env);
  return set && allowed.has(set) ? set : fallback;
}
