// Temperament: a persona's six Persona Forge traits (server/cast/persona.js, 0..100) -> affect engine parameters.
// This is what makes two agents feel the same event differently. Every mapping is linear in t = trait / 100 and
// bounded, so the corners (0 and 100) stay inside sane ranges. Pure: no database, no network.
import { TRAIT_KEYS } from '../cast/persona.js';
import { DEFAULT_PARAMS, resolveParams } from './engine.js';

/** Persona Forge's slider defaults (PersonaForge App.tsx), used for any trait a persona leaves out. */
export const DEFAULT_TRAITS = Object.freeze({ rigor: 70, empathy: 60, chaos: 40, taste: 70, speed: 60, skepticism: 70 });

/** Traits as 0..1 numbers; missing or invalid values fall back to DEFAULT_TRAITS. */
export function normaliseTraits(traits = {}) {
  const out = {};
  for (const k of TRAIT_KEYS) {
    const v = traits?.[k];
    out[k] = (typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.min(100, v)) : DEFAULT_TRAITS[k]) / 100;
  }
  return out;
}

/**
 * Engine parameters for a persona. `persona` may be a Cast persona ({traits, contradiction, leak, voice}) or just
 * a traits object. Returns params for createAffect(); the persona's leak and voice ride along for the prompt part.
 */
export function paramsFromTraits(traitsOrPersona = {}, persona = null) {
  const p = persona || (traitsOrPersona && traitsOrPersona.traits ? traitsOrPersona : null);
  const t = normaliseTraits(p ? p.traits : traitsOrPersona);
  const { rigor: r, empathy: e, chaos: c, taste: ta, speed: s, skepticism: sk } = t;
  const d = DEFAULT_PARAMS;
  const lifeScale = (1 - 0.4 * s) * (1 - 0.3 * c); // fast and chaotic minds let feelings go sooner
  const halfLife = Object.fromEntries(Object.entries(d.halfLife).map(([k, v]) => [k, +(v * lifeScale).toFixed(4)]));

  return resolveParams({
    setPoints: { ...d.setPoints, bond: 0.5 + 0.25 * e, novelty: 0.3 + 0.3 * c, coherence: 0.7 + 0.2 * r },
    bodyDecay: 0.05 + 0.07 * s,
    halfLife,
    threshold: { ...d.threshold, curiosity: 0.1 - 0.06 * c, surprise: 0.3 - 0.1 * c },
    gain: { ...d.gain, joy: 1 + 0.5 * ta, pride: 1 + 0.5 * ta, sadness: 1 + 0.25 * ta, anger: 1 + 0.3 * sk },
    eventGain: { goal_blocked: { fear: 1 + 0.5 * r } },
    // Appraisal style, centred on the middle of each slider so a 50/50/50 agent reads events as given:
    // fast or chaotic minds feel in control (anger over fear), rigorous ones blame themselves,
    // skeptics expect less and see unfairness, empathic ones give the benefit of the doubt.
    appraisalBias: {
      control: 0.3 * (s - 0.5) + 0.25 * (c - 0.5),
      caused_by_self: 0.35 * (r - 0.5) - 0.15 * (sk - 0.5),
      fairness: -0.3 * (sk - 0.5) + 0.15 * (e - 0.5),
      likelihood: -0.3 * (sk - 0.5),
    },
    appetite: { novelty: c },               // a chaotic mind enjoys new input instead of being unsettled by it
    socialGain: 0.5 + e,
    socialThreshold: 0.3 - 0.15 * e,
    dialBase: [0.5, 0.5 + 0.2 * c, 0.3, 0.5 - 0.2 * sk, 0.5 - 0.2 * s, 0.5, 0.5 + 0.15 * r],
    standingConflicts: p && typeof p.contradiction === 'string' && p.contradiction.trim()
      ? [{ name: 'contradiction', text: p.contradiction.trim().slice(0, 200) }] : [],
    leak: p && typeof p.leak === 'string' ? p.leak.trim().slice(0, 120) : '',
    voice: p && typeof p.voice === 'string' ? p.voice.trim().slice(0, 120) : '',
  });
}
