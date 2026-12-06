// The one list of VoiceStudio voices Chandra will speak in: Vaughn's two, plus every person of the Cast who has a chosen voice.
// Read from the store on every call (never cached): a voice chosen a minute ago must be allowed at once.
import { listEntities } from '../cast/store.js';

export const OWNER_VOICES = ['vaughn-one', 'overlord'];

export function allowedVoices() {
  const set = new Set(OWNER_VOICES);
  try {
    for (const e of listEntities({ kind: 'person' })) {
      if (!['building', 'ready', 'merged'].includes(e.status)) continue;
      const name = e.components?.voice?.name;
      if (typeof name === 'string' && name) set.add(name);
    }
  } catch (e) { console.error(`voices: could not read the cast: ${e.message}`); }
  return set;
}
