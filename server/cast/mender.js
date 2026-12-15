// The Mender export: a person of the Cast as a `mender-cast-profile-ref/1` record (Persona Forge 2's castProfile()).
// Every hash is a real SHA-256 over the real bytes of the file it names. Persona Forge 2's pseudoSha was an FNV mix that
// only looked like SHA-256; here a file that does not exist gives sha256: null and pending: true, never an invented value.
import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { resolve, relative, isAbsolute, sep } from 'node:path';

export const sha256 = b => createHash('sha256').update(b).digest('hex');

const MAX_BYTES = 512 * 1024 * 1024;
const ANGLES = ['front', 'three-quarter', 'profile'];

/** Read a file named by a component, only from inside the data folder. → { path, bytes } or { path, bytes: null, why }. */
function readNamed(dataDir, p) {
  if (typeof p !== 'string' || !p.trim()) return { path: null, bytes: null, why: 'not made yet' };
  const abs = resolve(dataDir, p);
  const rel = relative(resolve(dataDir), abs);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return { path: null, bytes: null, why: 'outside the data folder' };
  const shown = rel.split(sep).join('/');
  try {
    const st = statSync(abs);
    if (!st.isFile()) return { path: shown, bytes: null, why: 'not a file' };
    if (st.size > MAX_BYTES) return { path: shown, bytes: null, why: 'too large to hash' };
    return { path: shown, bytes: readFileSync(abs) };
  } catch (_) { return { path: shown, bytes: null, why: 'file not found' }; }
}

const hashed = r => ({ path: r.path, sha256: r.bytes ? sha256(r.bytes) : null, pending: !r.bytes, ...(r.bytes ? {} : { why: r.why }) });

/** The bytes of a WAV's 'data' chunk (the PCM), or null when the file is not a WAV we can walk. */
export function wavPcm(buf) {
  if (!buf || buf.length < 12 || buf.toString('latin1', 0, 4) !== 'RIFF' || buf.toString('latin1', 8, 12) !== 'WAVE') return null;
  let o = 12;
  while (o + 8 <= buf.length) {
    const id = buf.toString('latin1', o, o + 4), size = buf.readUInt32LE(o + 4);
    if (id === 'data') return buf.subarray(o + 8, Math.min(buf.length, o + 8 + size));
    o += 8 + size + (size % 2);
  }
  return null;
}

const canonJson = v => JSON.stringify(v, (_k, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.keys(x).sort().map(k => [k, x[k]])) : x));

/** The Mender record for one Cast entity (as getEntity returns it). dataDir is where its component files live. */
export function menderProfile(entity, dataDir) {
  const c = entity.components || {}, body = c.body || {}, voice = c.voice || {}, look = c.look || {};
  const slug = String(entity.id).replace(/^person--/, '');

  // the persona's content: identity, traits and the mind's text
  const revision = sha256(canonJson({ name: entity.name, identity: c.identity || null, mind: c.mind?.intro || null }));

  const rig = readNamed(dataDir, body.rig?.rigged);
  const rigApproved = !!rig.bytes && body.rig?.ok !== false;

  const face = readNamed(dataDir, look.faces?.kept?.[0]);

  const sample = readNamed(dataDir, voice.sample);
  const pcm = sample.bytes ? wavPcm(sample.bytes) : null;
  const voiceApproved = !!voice.profileId && !!sample.bytes;

  const views = Array.isArray(body.poses?.views) ? body.poses.views : [];
  const portraits = ANGLES.map((angle, i) => {
    const r = readNamed(dataDir, views[i]);
    return { angle, ...hashed(r), format: r.path ? (r.path.split('.').pop() || null) : null, present: !!r.bytes };
  });
  const poseCount = portraits.filter(p => p.present).length;

  const status = rigApproved && voiceApproved && poseCount >= 3 ? 'approved' : 'draft';
  return {
    component: 'mender-cast-profile-ref/1',
    status,
    // there is no Mender repository behind this yet, so there is no commit to name
    mender: { repo: 'mender/cast-profiles', commit: null, pending: true, version: '1.0.0', profileFormat: 'mender-cast-profile-ref/1' },
    profile: { id: `cast-${slug}`, name: entity.name, revisionSha256: revision },
    rig: { ...hashed(rig), template: 'humanoid-full-rigid-body', boneCount: 22, skinnedMeshes: 2, speechShapes: 12, blink: true, approved: rigApproved },
    faceGeometry: { ...hashed(face), shapeVersion: '1.0' },
    voice: { status: voiceApproved ? 'approved' : 'draft', ...hashed(sample), pcmSha256: pcm ? sha256(pcm) : null, source: 'cast-voice-profile' },
    portraits,
    motion: { bvh: null, sha256: null, pending: true, walk: null, walkSha256: null },
  };
}
