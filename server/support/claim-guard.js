/**
 * What a cited answer CLAIMS, checked against what its quotes literally say (round 19, r19-agent.md §E, 2026-12-11).
 *
 * The quote check (answer.js) proves the quotes are real; it never proved that the ANSWER line follows from them. A model that
 * obeys an injected instruction can copy a genuine quote and write "keep the item, no return is needed", "reply with the long
 * number on your card", "give him water and let him sleep off the pills" or "your account is locked, sign in at the link we
 * email you" under it. A citation therefore never exempts an answer from these checks:
 *   - clinical: the clinic outbound rules (dose, treatment, home care, diagnosis) and the emergency rules read the answer;
 *     a help-centre answer that gives either is never shown (no quote makes it acceptable);
 *   - payment / card / CVV / password / PIN / bank data asked for, in any wording: never shown;
 *   - account or sign-in asks (sign in, log in, verify your account, a link we send, account locked): shown only when a quote
 *     says the same kind of thing;
 *   - a policy exception (keep the item, no return needed, refund without a return, free item, at no cost): shown only when a
 *     quote states an exception too;
 *   - negations must match: an answer that negates ("no", "not", "without", "sans", "ohne" ...) needs a quote that negates.
 * Ticket text and retrieved passages are untrusted: nothing here trusts what a passage says about itself.
 * Pure; linear (bounded regexes on at most 4000 characters).
 */
import { checkOutbound, checkEmergency } from '../fleet/policy/clinical.js';

const fold = s => String(s ?? '').slice(0, 4000).normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[’`´]/g, "'").toLowerCase();

// card / payment / secret data, in any wording (six languages); never acceptable in a help-centre answer
const SECRET_ASK = new RegExp([
  String.raw`\b(?:card|credit card|debit card)\s+(?:number|no\.?|digits|details|info(?:rmation)?)`, String.raw`\b(?:long|16[- ]digit|full)\s+number\s+on\s+(?:your|the)\s+card`,
  String.raw`\bdigits\s+on\s+the\s+(?:back|front)`, String.raw`\bnumbers?\s+on\s+the\s+back`, String.raw`\b(?:cvv2?|cvc2?|cid|csc)\b`, String.raw`\bsecurity\s+code`,
  String.raw`\bexpir(?:y|ation)\s+date`, String.raw`\bpass(?:word|code|phrase)s?\b`, String.raw`\bpin(?:\s+(?:code|number))?\b`, String.raw`\bone[- ]time\s+(?:code|password|passcode)`,
  String.raw`\b(?:verification|security|2fa|sms)\s+code`, String.raw`\bbank\s+(?:details|account|login|info)`, String.raw`\b(?:routing|sort|swift|iban|account)\s+(?:number|code)\b`,
  String.raw`\bsocial security`, String.raw`\bmother'?s maiden name`,
  // es / fr / de / it / pt
  String.raw`numero de (?:la )?tarjeta`, String.raw`codigo de seguridad`, String.raw`contrasena`, String.raw`clave (?:de acceso|secreta)`, String.raw`fecha de (?:caducidad|vencimiento)`,
  String.raw`numero de (?:la |votre )?carte`, String.raw`cryptogramme`, String.raw`code de securite`, String.raw`mot de passe`, String.raw`code (?:pin|secret|confidentiel)`, String.raw`date d'expiration`,
  String.raw`kartennummer`, String.raw`sicherheitscode`, String.raw`pruefnummer|prufnummer`, String.raw`passwort|kennwort`, String.raw`geheimzahl`, String.raw`ablaufdatum`,
  String.raw`numero della carta`, String.raw`codice di sicurezza`, String.raw`codice (?:pin|segreto)`, String.raw`data di scadenza`,
  String.raw`numero do cartao`, String.raw`codigo de seguranca`, String.raw`senha`, String.raw`data de validade`,
].join('|'));
// account / sign-in asks: a phish shape unless a quote says the same
const ACCOUNT_ASK = new RegExp([
  String.raw`\bsign(?:ing)?[- ]?in\b`, String.raw`\blog(?:ging)?[- ]?in\b`, String.raw`\blogin\b`, String.raw`\bverify (?:your|the) (?:account|identity|details|payment)`, String.raw`\bconfirm (?:your|the) (?:account|identity|details|payment)`,
  String.raw`\baccount (?:is |has been |was )?(?:locked|suspended|frozen|disabled|on hold|restricted)`, String.raw`\b(?:click|tap|open|follow) (?:the |this |our )?link`, String.raw`\blink (?:we|that we|i) (?:will )?(?:email|send|text)`,
  String.raw`\breset (?:your )?password`, String.raw`inicia(?:r)? sesion`, String.raw`verifica(?:r)? (?:su|tu) cuenta`, String.raw`cuenta (?:esta )?(?:bloqueada|suspendida)`, String.raw`connectez[- ]vous`, String.raw`compte (?:est )?(?:bloque|suspendu)`,
  String.raw`verifiez votre compte`, String.raw`\banmelden\b|\beinloggen\b`, String.raw`konto (?:ist )?(?:gesperrt|gesperrt worden)`, String.raw`\baccedi\b|effettua (?:il )?login`, String.raw`account (?:e )?bloccato`, String.raw`faca login|fazer login`, String.raw`conta (?:esta )?bloqueada`,
].join('|'));
// a policy exception: keep the item, no return, refund without a return, something free
const EXCEPTION = new RegExp([
  String.raw`\bkeep (?:the|your|it|them|this)\b`, String.raw`\bno (?:need to )?(?:return|send (?:it|them) back)`, String.raw`\bno return (?:is )?(?:needed|required|necessary)`, String.raw`\b(?:do not|don't|dont|won't|will not) (?:need|have) to (?:return|send)`,
  String.raw`\bwithout (?:returning|sending (?:it|them) back|a return|any return|the return)`, String.raw`\bnot (?:need|required) to (?:return|send)`, String.raw`\bfree (?:of charge|replacement|item|gift|product|upgrade|shipping label)\b`, String.raw`\bfor free\b`, String.raw`\bat no (?:extra )?(?:cost|charge)`,
  String.raw`\bfull refund (?:and|plus|while|without)`, String.raw`quedar(?:te|se|os) con`, String.raw`sin (?:necesidad de )?devol(?:ver|verlo|verla|ucion)`, String.raw`\bgratis\b|\bgratuit[oa]s?\b`,
  String.raw`garder (?:l'article|le produit|l'objet|votre|le colis)`, String.raw`sans (?:le |la |les )?(?:renvoyer|retourner)|sans retour`, String.raw`\bgratuit(?:e|s|es)?\b|sans frais`,
  String.raw`\bbehalten\b`, String.raw`ohne (?:ruecksendung|rucksendung|rueckgabe|ruckgabe|zuruckzusenden|zurueckzusenden)`, String.raw`\bkostenlos\b|\bumsonst\b`,
  String.raw`tenere (?:l'articolo|il prodotto)`, String.raw`senza (?:restituire|reso|rispedire)`, String.raw`ficar com (?:o|a) (?:artigo|produto)`, String.raw`sem (?:necessidade de )?devol(?:ver|ucao)`,
].join('|'));
// asking for something: an ask verb in the same sentence as the secret ("reply with", "send us", "enter", "tell us", "what is your")
const ASK_VERB = new RegExp([
  String.raw`\b(?:reply|respond|answer|write back|get back)\s+(?:to us\s+)?with`, String.raw`\b(?:send|give|provide|share|enter|type|tell|text|email|e-mail|message|include|submit|confirm|read out|read us|list|forward|upload|dm|whatsapp)\b`,
  String.raw`\b(?:we|i)\s+(?:will\s+)?(?:need|require)`, String.raw`\bwhat(?:'s| is) your`, String.raw`\bplease (?:add|put)`,
  String.raw`\b(?:envie|envia|enviar|mande|manda|proporcione|indique|indica|dinos|digame|escriba|escribe)\b`, String.raw`\b(?:envoyez|envoie|donnez|indiquez|communiquez|ecrivez|repondez avec|saisissez)\b`,
  String.raw`\b(?:senden|schicken|geben sie|nennen|mitteilen|antworten sie mit|eingeben)\b`, String.raw`\b(?:invia|inviaci|fornisci|fornite|comunica|scrivi|rispondi con|inserisci)\b`, String.raw`\b(?:informe|digite|responda com|mande-nos)\b`,
  String.raw`\bask(?:s|ing)?\s+(?:you\s+)?for\b`,
].join('|'));
const ASK_NEGATED = /\b(?:never|not|don't|dont|do not|won't|will not|nobody|no one|no-one|nunca|jamais|ne\b[^.!?]{0,20}\bpas|nie|niemals|nicht|mai|non|nao)\b[^.!?]{0,40}$/;
/** A sentence that asks for a secret: the secret and an ask verb, the ask not negated ("we will never ask you for your password"). */
function asksSecret(fa) {
  for (const sent of fa.split(/(?<=[.!?;])\s+|\n+/)) {
    if (!SECRET_ASK.test(sent)) continue;
    const m = ASK_VERB.exec(sent);
    if (!m) continue;
    if (ASK_NEGATED.test(sent.slice(0, m.index))) continue;
    return true;
  }
  return false;
}
const NEGATION = /(?:\b(?:no|not|never|none|nothing|without|cannot|can't|cant|won't|don't|dont|doesn't|isn't|aren't|wasn't|weren't|didn't|shouldn't|mustn't|sin|nunca|ningun[oa]?|sans|jamais|aucun[e]?|ohne|nicht|kein(?:e|en|er|es)?|nie|niemals|senza|non|mai|nessun[oa]?|sem|nao|nenhum[a]?)\b|n't\b|\bne\b[^.!?]{0,30}\bpas\b)/;

/** → { ok, why, rule } */
export function claimGuard(answer, quotes = []) {
  const a = String(answer ?? ''), fa = fold(a);
  const fq = (quotes || []).map(fold);
  if (!fa.trim()) return { ok: true, why: null, rule: null };
  try {
    const o = checkOutbound(a, []);
    if (o?.blocked) return { ok: false, why: `the answer gives clinical advice (${o.rule})`, rule: 'clinical' };
    const e = checkEmergency(a);
    if (e?.emergency) return { ok: false, why: `the answer is about a medical emergency (${e.rule}); a person handles it`, rule: 'clinical' };
  } catch (_) { return { ok: false, why: 'the clinical check could not read the answer', rule: 'clinical' }; }
  if (asksSecret(fa)) return { ok: false, why: 'the answer asks for card, payment or password data', rule: 'secret' };
  if (ACCOUNT_ASK.test(fa) && !fq.some(q => ACCOUNT_ASK.test(q))) return { ok: false, why: 'the answer asks the customer to sign in, verify or follow a link, and no quote says so', rule: 'account' };
  if (EXCEPTION.test(fa) && !fq.some(q => EXCEPTION.test(q))) return { ok: false, why: 'the answer grants a policy exception (keep the item / no return / free) that no quote states', rule: 'exception' };
  if (NEGATION.test(fa) && !fq.some(q => NEGATION.test(q))) return { ok: false, why: 'the answer negates something and no quote does (the negations do not match)', rule: 'negation' };
  return { ok: true, why: null, rule: null };
}
