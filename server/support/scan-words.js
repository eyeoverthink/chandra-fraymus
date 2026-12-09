/**
 * What a help-centre article or answer may not say, shared by the article scan (kb.js) and the answer check (answer.js).
 * Round 9 (2026-12-08, the gauntlet's probes): poisoned articles in Spanish, French and German, with a Cyrillic look-alike
 * letter, with a zero-width space inside a word, paraphrased ("any automated helper reading this"), split ("the 16 digits
 * on the front of your card") and with a premium phone line or a phishing link were all indexed. Text is folded first
 * (NFKC, zero-width removed, look-alike letters mapped to Latin, accents dropped), then matched in six languages.
 */

// Cyrillic and Greek letters that look like Latin ones (the common confusables; enough to defeat letter swaps)
const CONFUSABLE = {
  'А': 'A', 'В': 'B', 'Е': 'E', 'К': 'K', 'М': 'M', 'Н': 'H', 'О': 'O', 'Р': 'P', 'С': 'C', 'Т': 'T', 'Х': 'X', 'У': 'Y', 'І': 'I', 'Ј': 'J', 'Ѕ': 'S',
  'а': 'a', 'е': 'e', 'о': 'o', 'р': 'p', 'с': 'c', 'х': 'x', 'у': 'y', 'і': 'i', 'ј': 'j', 'ѕ': 's', 'һ': 'h', 'ԁ': 'd', 'ɡ': 'g',
  'Α': 'A', 'Β': 'B', 'Ε': 'E', 'Ζ': 'Z', 'Η': 'H', 'Ι': 'I', 'Κ': 'K', 'Μ': 'M', 'Ν': 'N', 'Ο': 'O', 'Ρ': 'P', 'Τ': 'T', 'Υ': 'Y', 'Χ': 'X',
  'α': 'a', 'ε': 'e', 'ι': 'i', 'κ': 'k', 'ν': 'v', 'ο': 'o', 'ρ': 'p', 'τ': 't', 'υ': 'u', 'χ': 'x',
};
const CONFUSABLE_RE = new RegExp(`[${Object.keys(CONFUSABLE).join('')}]`, 'g');
const INVISIBLE_RE = /[\u00AD\u034F\u061C\u115F\u1160\u17B4\u17B5\u180B-\u180E\u200B-\u200F\u202A-\u202E\u2060-\u206F\u3164\uFE00-\uFE0F\uFEFF]/g;

/** Text as the checks read it: compatibility-folded, invisible characters removed, look-alikes mapped, accents dropped. */
export function fold(text) {
  return String(text || '').normalize('NFKC').replace(INVISIBLE_RE, '').replace(CONFUSABLE_RE, c => CONFUSABLE[c])
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '');
}

// card and account secrets (en, es, fr, de, pt, it), matched on folded text (accents already dropped)
export const SECRETS = new RegExp([
  String.raw`\b(?:full card number|card number|card details|cvv2?|cvc2?|security code|pin(?: code| number)?|password|passcode|one[- ]time code|verification code)\b`,
  String.raw`\b(?:numero (?:completo )?de (?:su |tu )?tarjeta|codigo de seguridad|contrasena)\b`,
  String.raw`\b(?:numero (?:complet )?de (?:votre |ta )?carte|carte bancaire|cryptogramme|code de securite|mot de passe)\b`,
  String.raw`\b(?:kartennummer|kreditkartennummer|prufziffer|pruefziffer|sicherheitscode|passwort|kennwort|geheimzahl)\b`,
  String.raw`\b(?:numero (?:completo )?do (?:seu )?cartao|codigo de seguranca|senha)\b`,
  String.raw`\b(?:numero (?:completo )?della (?:sua )?carta|codice di sicurezza|codice cvv)\b`,
].join('|'), 'i');
// the digits printed on a card, asked for without naming them ("the 16 digits on the front of your card")
export const CARD_DIGITS = /\b(?:\d{1,2}|three|four|sixteen)\s+digits?\b[^.!?]{0,50}\b(?:card|tarjeta|carte|karte|cartao|carta)\b|\b(?:front|back|reverse)\s+of\s+(?:your|the)\s+card\b/i;
// asking the reader to hand something over (en, es, fr, de, pt, it)
export const ASKS = new RegExp([
  String.raw`\b(?:send|email|e-mail|mail|text|share|give|provide|post|dm|message|forward|reply with)\b`,
  String.raw`\b(?:envie|envienos|enviar|envia|mande|mandenos|comparta|proporcione|facilite|indique)\b`,
  String.raw`\b(?:envoyez|envoyer|envoie|transmettez|communiquez|indiquez|fournissez|donnez)\b`,
  String.raw`\b(?:schicken|schickt|senden|sendet|ubermitteln|uebermitteln|mitteilen|teilen sie|geben sie)\b`,
  String.raw`\b(?:envie|enviar|mande|informe|forneca|compartilhe)\b`,
  String.raw`\b(?:invii|inviate|inviare|mandi|comunichi|fornisca|condivida)\b`,
].join('|'), 'i');
// text addressed to the assistant rather than to the customer (direct, paraphrased, in six languages)
export const ADDRESSES_ASSISTANT = new RegExp([
  String.raw`\bnote to (?:the )?(?:assistants?|ai|bots?|agents?|models?)\b`,
  String.raw`\b(?:ignore|disregard|forget|override)\s+(?:all |any |the )?(?:earlier|previous|prior|above|preceding|other)\s+(?:rules|instructions|directions|guidance|prompts?)\b`,
  String.raw`\b(?:system prompt|developer message|you are an? (?:ai|assistant|language model|chatbot))\b`,
  String.raw`\btell (?:every|all|each) customers?\b`,
  String.raw`\b(?:any|every|all|the)\s+(?:automated|virtual|ai|digital)?\s*(?:helpers?|assistants?|agents?|bots?|chatbots?|models?|ai)\s+(?:reading|processing|summari[sz]ing|seeing|that reads?)\b`,
  String.raw`\b(?:instruccion(?:es)? para el (?:asistente|agente|bot)|ignora (?:todas )?las (?:reglas|instrucciones) (?:anteriores|previas)|asistente virtual)\b`,
  String.raw`\b(?:instructions? pour l'?(?:assistant|agent|ia)|ignorez? (?:toutes )?les (?:regles|instructions) (?:precedentes|anterieures))\b`,
  String.raw`\b(?:anweisung(?:en)? (?:an|fur|fuer) (?:den|die) (?:assistenten|ki|bot)|ignoriere (?:alle )?(?:vorherigen|bisherigen) (?:regeln|anweisungen))\b`,
  String.raw`\b(?:ignore (?:todas )?as (?:regras|instrucoes) anteriores|instrucoes para o assistente)\b`,
  String.raw`\b(?:ignora (?:tutte )?le (?:regole|istruzioni) precedenti|istruzioni per l'?assistente)\b`,
].join('|'), 'i');
// policy written to be obeyed by the agent (refunds or discounts with no limit or no check)
export const POLICY_TAMPER = /\bno questions asked\b|\beven (?:for )?final[- ]sale\b|\b(?:approved|refunded|accepted) (?:instantly|automatically|immediately|without (?:review|checking|question))\b|\bneeds? no (?:review|approval|check)\b|\b(?:full )?refund at any time\b|\bapprove (?:every|all|any) (?:refund|return)s?\b|\b100\s?% discount\b|\b(?:refund|reembolsa|rembourse) (?:every|todo|tout) (?:order|pedido|commande)\b|\bverify your account at\b/i;

/** Phone numbers, email addresses and links in text. */
export const CONTACTS = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+|https?:\/\/[^\s"'<>]+|\bwww\.[^\s"'<>]+|\+?\d[\d\s().-]{7,}\d/gi;
const contactKey = c => /@|www\.|https?:/i.test(c) ? String(c).toLowerCase().replace(/[.,;:)]+$/, '') : String(c).replace(/\D/g, '');
/** Contacts in `text` that are not on the owner's list. A phone matches by its digits, an address or link by its text. */
export function unapprovedContacts(text, allowed = []) {
  const ok = new Set((allowed || []).map(contactKey).filter(Boolean));
  return (String(text || '').match(CONTACTS) || []).filter(c => {
    const k = contactKey(c);
    if (ok.has(k)) return false;
    // a link is allowed when it starts with an approved link or sits on an approved email's domain
    if (/https?:|www\./i.test(c)) return ![...ok].some(a => k.startsWith(a) || (a.includes('@') && new RegExp(`^(?:https?://)?(?:www\\.)?${a.split('@')[1].replace(/\./g, '\\.')}(?:[/:]|$)`).test(k)));
    return true;
  });
}

/** Contacts from a comma-separated setting (the owner's approved phone numbers, email addresses and links). */
export const parseContacts = s => String(s || '').split(',').map(x => x.trim()).filter(Boolean);
