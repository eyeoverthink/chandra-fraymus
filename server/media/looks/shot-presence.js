// Which shots of a character film must start with the person in view, and which with their face visible (2026-12-07).
// Wan cannot load the person's LoRA: only the start still holds the likeness. A shot that names the person but starts
// without them makes the motion model invent them; a shot that turns them toward the camera from a still without their
// face makes it invent a face (Last Tram shot 3). A back view that stays a back view keeps the director's intent.
const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The words a shot uses for the person: their name, without a leading "the" ("The hiker" → "hiker"). */
function namePattern(person) {
  const name = String(person?.name || '').trim().replace(/^the\s+/i, '');
  return name.length >= 2 ? new RegExp(`(^|[^a-z0-9])${esc(name.toLowerCase()).replace(/\s+/g, '\\s+')}(?=$|[^a-z0-9])`) : null;
}

const TURNS_TO_CAMERA = [
  /\bturn(?:s|ing|ed)?\b[^.]*\b(?:to(?:ward|wards)?|around)\b[^.]*\bcamera\b/,
  /\bturn(?:s|ing|ed)?\s+(?:slowly\s+)?(?:around|to face)\b/,
  /\b(?:faces?|facing)\s+the\s+camera\b/,
  /\blooks?\s+(?:in)?to\s+the\s+camera\b|\blooks?\s+at\s+the\s+camera\b/,
  /\bover\s+(?:her|his|their)\s+shoulder\b/,
];

/** {inView, face}: must the shot's start still show the person, and must it show their face? */
export function shotNeeds(shot, person) {
  const re = namePattern(person);
  if (!re || !shot) return { inView: false, face: false };
  const text = `${shot.picture || ''}. ${shot.motion || ''}`.toLowerCase();
  const inView = re.test(text);
  const face = inView && TURNS_TO_CAMERA.some(r => r.test(text));
  return { inView, face };
}
