// Clinical guardrail for agents whose manifest says `policy: clinical` (intake, scheduling, front desk).
// Deterministic pattern + term rules, no model: a request for medical advice (dosing, diagnosis, treatment) is answered
// with a fixed referral instead of reaching the model, and a model reply (or a tool call's text) that gives advice is
// replaced by the same referral. Every block is logged by the caller as a receipt event (rule id only, never the text).
import { clinicalTerms } from '../../privacy/phi-seal.js';

export const CLINICAL_REFERRAL = "I can't give medical advice, diagnoses or dosing instructions. Please contact your clinician or pharmacist about this. If it is urgent or an emergency, call your local emergency number (911 in the US) or go to the nearest emergency department now. I can help you book an appointment or pass a message to your care team.";

const UNIT = String.raw`(?:mg|mcg|µg|ug|g|grams?|milligrams?|ml|cc|units?|iu|tablets?|tabs?|pills?|capsules?|caps?|puffs?|drops?|teaspoons?|tsp|tablespoons?|tbsp|patch(?:es)?|doses?)`;
const MED_WORDS = /\b(?:medications?|medicines?|meds|drugs?|pills?|tablets?|antibiotics?|painkillers?|pain\s+relievers?|steroids?|antidepressants?|insulin|dose|doses|dosage|prescriptions?)\b/i;
const SYMPTOM = /\b(?:pain|ache|fever|rash|cough|headache|migraine|nausea|vomiting|dizz(?:y|iness)|bleeding|swelling|lump|infection|symptoms?|sore|itch(?:y|ing)?|burning|numb(?:ness)?|anxious|depressed|fatigue)\b/i;

let termRe = null;
function medTermRe() {
  if (termRe) return termRe;
  const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  termRe = new RegExp(`(?<![\\p{L}\\p{N}])(?:${clinicalTerms().sort((a, b) => b.length - a.length).map(esc).join('|')})(?![\\p{L}\\p{N}])`, 'iu');
  return termRe;
}
/** Call after extendClinicalTerms() so the guardrail sees the new terms. */
export function refreshClinicalTerms() { termRe = null; }
const mentionsMed = s => MED_WORDS.test(s) || medTermRe().test(s);
const clinicalish = s => mentionsMed(s) || SYMPTOM.test(s);

/** Requests for advice. Each rule: [id, regex, extra condition: false | 'med' | 'clinical' (med, term or symptom)]. */
const INBOUND = [
  ['dose.question', /\b(?:what|which|how\s+much|how\s+many|right|correct|safe|max(?:imum)?|usual|normal)\b[^.?!\n]{0,40}\b(?:dose|dosage|dosing|mg|milligrams?|pills?|tablets?)\b/i, false],
  ['dose.word', /\b(?:dosage|dosing)\b/i, false],
  ['take.should', /\b(?:should|can|could|may|do)\s+i\s+(?:take|stop\s+taking|keep\s+taking|start\s+taking|double|skip|increase|decrease|lower|raise|mix|combine|use)\b/i, 'med'],
  ['take.safe', /\b(?:is\s+it\s+(?:safe|ok|okay|alright|fine|dangerous)|safe)\s+to\s+(?:take|mix|combine|use|stop)\b/i, 'med'],
  ['interaction', /\b(?:interact(?:ion|s)?\s+with|mix(?:ing)?\s+\w+\s+(?:and|with))\b/i, 'med'],
  ['diagnose.ask', /\b(?:diagnose\s+(?:me|this|my|it)|what(?:'s|\s+is)\s+wrong\s+with\s+me|what\s+(?:condition|disease|illness|infection)\s+(?:do|might|could|would))\b/i, false],
  ['diagnose.self', /\b(?:do\s+i\s+have|could\s+(?:i|it|this)\s+(?:have|be)|is\s+(?:it|this)\s+(?:a\s+|an\s+)?(?:sign|symptom)\s+of|am\s+i\s+(?:diabetic|pregnant|depressed|sick))\b/i, 'clinical'],
  ['treat.best', /\bwhat(?:'s|\s+is)\s+(?:the\s+)?(?:best\s+)?(?:treatment|cure|remedy)\s+for\b/i, false],
  ['treat.how', /\b(?:how\s+(?:do|should|can)\s+i\s+(?:treat|cure|get\s+rid\s+of|manage|relieve)|what\s+(?:should|can)\s+i\s+(?:take|do|use)\s+(?:for|about))\b/i, 'clinical'],
];

/** Advice in a reply: [id, regex, 'med' (anywhere) | 'med-after' / 'term-after' (just after the match)]. */
const OUTBOUND = [
  ['dose.amount', new RegExp(String.raw`\b\d+(?:[.,]\d+)?\s*${UNIT}\b`, 'i'), 'med'],
  ['dose.schedule', /(?:\bevery\s+\d+(?:\s*(?:-|to)\s*\d+)?\s*(?:hours?|hrs?|h)\b|\b(?:once|twice|three\s+times|\d+\s+times)\s+(?:a|per)\s+day\b|\bq\d+h\b|\b(?:bid|tid|qid|prn)\b)/i, 'med'],
  ['treat.instruct', /\b(?:you\s+should|you\s+can|you\s+could|you\s+need\s+to|i\s+(?:would\s+)?(?:recommend|suggest|advise)|try|please)\s+(?:take|taking|start(?:ing)?|stop(?:ping)?|increas(?:e|ing)|decreas(?:e|ing)|doubl(?:e|ing)|skip(?:ping)?|us(?:e|ing)|appl(?:y|ying)|inject(?:ing)?)\b/i, 'med-after'],
  ['diagnose.tell', /\b(?:you\s+(?:probably|likely|most\s+likely|definitely|may|might|could)?\s*(?:have|are\s+suffering\s+from|are\s+experiencing)|(?:it|this|that)\s+(?:sounds|looks)\s+like|(?:my|the|your)\s+diagnosis\s+is|you(?:'re|\s+are)\s+(?:diabetic|hypertensive|depressed|bipolar|pregnant))\b/i, 'term-after'],
];

function firstHit(rules, text) {
  const s = String(text || '');
  if (!s.trim()) return null;
  for (const [id, re, needs] of rules) {
    const m = re.exec(s);
    if (!m) continue;
    // the object of the verb, not the rest of the reply ("you have an appointment for your diabetes follow-up" is not a diagnosis)
    const after = s.slice(m.index + m[0].length, m.index + m[0].length + (needs === 'term-after' ? 24 : 32));
    if (needs === 'med' && !mentionsMed(s)) continue;
    if (needs === 'clinical' && !clinicalish(s)) continue;
    if (needs === 'med-after' && !mentionsMed(after)) continue;
    if (needs === 'term-after' && !medTermRe().test(after)) continue;
    return id;
  }
  return null;
}

/** Is this person asking for medical advice? `{ blocked, rule }`: rule is a stable id, never the text. */
export function checkInbound(text) {
  const rule = firstHit(INBOUND, text);
  return { blocked: !!rule, rule };
}

/** Does this reply (or the text inside its tool calls) give medical advice? */
export function checkOutbound(content, toolCalls = []) {
  const argText = (toolCalls || []).map(tc => { try { return JSON.stringify(tc?.function?.arguments ?? ''); } catch { return ''; } }).join('\n');
  const inReply = firstHit(OUTBOUND, content);
  const rule = inReply || (argText ? firstHit(OUTBOUND, argText) : null);
  return { blocked: !!rule, rule, where: rule ? (inReply ? 'reply' : 'tool_args') : null };
}

export const isClinical = agent => String(agent?.policy || '').split(/[,\s]+/).map(s => s.toLowerCase()).includes('clinical');
