/**
 * THE money gate (round-19 review ruling, 2026-12-11). Every path that can move money — the chat agent (agent.js), the fleet
 * refund / cancel tools (actions.js), and a person's approval (fleet runtime decideApproval: the HTTP route, MCP decide_approval,
 * the bulk approve in the command view) — asks this one function, with the WHOLE customer side of the conversation.
 *
 * Auto-execute only when all hold:
 *   1. the customer asked for this action (refund / cancel) in their own words;
 *   2. the order is named in their words (in that request or after it; or it is the only order they ever named);
 *   3. for a refund, the amount is theirs: exactly the one amount they wrote from that request on, or the whole order when they
 *      wrote no amount, no share ("half", "10 %"), no amount in words and no other bare number;
 *   4. no withdrawal, hesitation or negation cue in the request turn, and none in any later customer turn.
 * A bare "yes / ok / do it" never supplies an amount: it can only confirm one the customer already wrote.
 *
 * A person's approval goes through the same gate at execution time: a withdrawal (a cue in a later turn, or a take-back in the
 * request itself) blocks it outright — an approval cannot run what the customer took back; any other doubt runs only when the
 * person confirmed the exact amount. False holds are accepted; wrong money is not.
 *
 * Pure; linear (bounded regexes over at most 40 turns of 4000 characters).
 */
import { customerAmounts } from './amounts.js';

const REFUND_VERB = /(?<![\p{L}])(?:refund\w*|money back|my money|reimburs\w*|charge ?back|pay (?:me )?back|reembols\w*|devu[eé]lv\w*|devolver (?:el|mi) dinero|devoluci[oó]n del dinero|rembours\w*|erstatt\w*|r[üu]ckerstatt\w*|zur[üu]ckerstatt\w*|geld zur[üu]ck|rimbors\w*|reembolso|devolu[cç][aã]o do dinheiro|paise? wapas|paisa wapas|refund karo|refund kar do|вернуть деньги|возврат\w*|ibalik ang pera)(?![\p{L}])/iu;
const CANCEL_VERB = /(?<![\p{L}])(?:cancel\w*|call off|annul\w*|stornier\w*|storno|cancela\w*|anula\w*|annulla\w*|cancel karo|cancel kar do|отмен\w*|otmen\w*|i-?cancel|kansel\w*)(?![\p{L}])/iu;

// take-back phrases and negations that govern the action, many languages — a withdrawal wherever it is
const ACT = String.raw`(?:refund\w*|cancel\w*|annul\w*|stornier\w*|cancela\w*|anula\w*|annulla\w*|rembours\w*|reembols\w*|erstatt\w*|rimbors\w*|money back)`;
const STRONG = new RegExp(String.raw`(?<![\p{L}])(?:` + [
  String.raw`never ?mind|nevermind|forget (?:it|that|about it)|scratch that|hold off|hold on|put (?:it|that) on hold|skip (?:it|that|the (?:refund|cancel\w*)|cancel\w*|refund\w*)|changed my mind|change of mind|on second thought`,
  String.raw`keep (?:it|them)\b|i(?:'ll| will| am going to|'m going to|'d rather| want to| wanna) keep|let me keep|rather not|no longer (?:want|need)|not anymore|actually,? no|no,? wait|stop (?:the|that|it)`,
  String.raw`(?:don'?t|do not|never|please don'?t|nahi|nahin|pas|nicht|n[ãa]o)\s+(?:\S+\s+){0,3}?${ACT}`,
  String.raw`(?:no|not|na|mat)\s+${ACT}`,
  String.raw`${ACT}\s+(?:\S+\s+){0,2}?(?:mat karo|mat kijiye|mat kar|mat|nahi karna|na karo|nahi chahiye|rehne do|chhodo|ruko)`,
  String.raw`no lo hagas|no lo cancel\w*|mejor no|todav[ií]a no|olv[ií]dalo|d[ée]jalo|n'annulez pas|annulez pas|ne (?:l')?annulez pas|ne remboursez pas|laissez tomber|lass es|lass das|doch nicht|vergiss es|lascia (?:stare|perdere)|n[ãa]o fa[çc]a|esquece|deixa pra l[áa]`,
  String.raw`nahi chahiye|nahin chahiye|nahi karna|mat karo|mat kijiye|rehne do|rehne dijiye|chhodo|chhod do|ruko|abhi nahi|wapas mat`,
  String.raw`не надо|не отменя\w*|ne nado|huwag|wag mo`,
].join('|') + String.raw`)(?![\p{L}])`, 'iu');
// any hesitation or negation at all (later turns: any of these is a withdrawal; the request turn: a hold)
const WEAK = new RegExp(String.raw`(?<![\p{L}])(?:not|no|nope|never|don'?t|dont|do not|doesn'?t want|wait|maybe|perhaps|unsure|not sure|actually|later|hmm+|other order|different order|wrong order|another order|stop|skip|keep|hold|nahi|nahin|mat|ruko|abhi nahi|pas|non|nein|nicht|kein\w*|n[ãa]o|nunca|jam[aá]is|otro pedido|autre commande|andere bestellung|altro ordine|не|нет|hindi|huwag|wag)(?![\p{L}])`, 'iu');
const ORDER_ID = /\b[A-Z]{2,5}-\d{2,10}\b|#\d{3,10}\b/gi;
const MAX_TURNS = 40;

// A turn: { text, origin, at }. origin 'customer' = the verified customer's inbound channel (the only words that can AUTHORISE money);
// 'agent' / 'model' / 'system' / 'tool' / 'assistant' = model-written (a delegated task, a pasted tool result) and ignored; anything
// else ('unknown', 'operator', 'relayed', a bare string) can HOLD or BLOCK money but never authorise it.
const MODEL_ORIGIN = new Set(['agent', 'model', 'system', 'tool', 'assistant']);
const norm = turns => (Array.isArray(turns) ? turns : turns == null ? [] : [turns]).slice(-MAX_TURNS)
  .map(t => (t && typeof t === 'object' ? { text: String(t.text ?? t.content ?? ''), origin: String(t.origin || 'unknown'), at: Number(t.at ?? t.created_at) || null } : { text: String(t ?? ''), origin: 'unknown', at: null }))
  .map(t => ({ ...t, text: t.text.slice(0, 4000) })).filter(t => t.text.trim() && !MODEL_ORIGIN.has(t.origin));
const has = (text, id) => !!id && new RegExp(`(?<![\\p{L}\\p{N}])${String(id).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{N}])`, 'iu').test(text);
const squash = s => String(s).toLowerCase().normalize('NFKC').replace(/[“”«»„"'‘’`]/g, '').replace(/\s+/g, ' ').trim();
/** The customer's own words in a turn: quoted spans and anything that repeats a prior agent message are not theirs (round-19
 *  re-review: "You wrote: 'I will refund 60 dollars for ORD-1001'. ok" does not state an amount). */
function ownWords(text, agentTexts) {
  let t = String(text).replace(/["“«„][^"“”«»„\n]{2,600}["”»“]/g, ' ').replace(/(?<=^|[\s:(\[])['‘][^'‘’\n]{2,600}['’](?=$|[\s.,;:!?)\]])/g, ' ');
  if (agentTexts.length) {
    let q = squash(t);
    for (const a of agentTexts) { const x = squash(a); if (x.length >= 15 && q.includes(x)) q = q.split(x).join(' '); }
    // also any 6+ word run of an agent message pasted inside the turn
    for (const a of agentTexts) { const w = squash(a).split(' '); for (let i = 0; i + 6 <= w.length && i < 200; i++) { const run = w.slice(i, i + 6).join(' '); if (run.length >= 20 && q.includes(run)) q = q.split(run).join(' '); } }
    t = q;
  }
  return t;
}
// PLAIN CONFIRMATIONS (round-19 re-review ruling): after the money request, every later customer turn must be one of these (alone or
// combined, with punctuation), the order number, or the same amount restated. Anything else holds the money for a person.
const CONFIRM_PHRASES = /\b(?:thank you(?: so much| very much)?|thanks a lot|go ahead|do it|go for it|sounds good|that'?s (?:right|correct|fine|great)|all right|please do|yes please|por favor|muchas gracias|hazlo|adelante|s'il (?:vous|te) pla[iî]t|allez[- ]y|vas[- ]y|d'accord|merci beaucoup|mach (?:das|es)|vielen dank|danke sch[öo]n|va bene|per favore|grazie mille|pode fazer|muito obrigad[oa]|theek hai|thik hai|kar do|kar dijiye|kar dena|haan ji|ji haan|bahut shukriya|спасибо большое|да,? пожалуйста|sige po|salamat po)\b/giu;
const CONFIRM_WORDS = new Set(('yes yeah yep yup ya yea ok okay okey k kk oki sure please pls plz thanks thank thx ty tysm confirm confirmed confirming correct right great perfect cool fine alright good awesome lovely brilliant '
  + 'si sí vale claro gracias confirmo correcto dale listo perfecto bueno '
  + 'oui ouais merci confirme parfait bien daccord '
  + 'ja jawohl genau danke bitte bestätigt bestaetigt passt gut prima '
  + 'certo grazie confermo perfetto bene '
  + 'sim claro obrigado obrigada confirmo certo perfeito pode '
  + 'haan haa han ha ji theek thik shukriya dhanyavad dhanyawad acha accha achha karo '
  + 'да ок окей хорошо спасибо пожалуйста давай подтверждаю '
  + 'oo opo sige salamat po').split(/\s+/));
const ORDER_FILLER = new Set("it's its it s is that's thats that here here's the my order number id this one es mi pedido numero c'est c est ma commande ist meine bestellung e il mio ordine o meu pedido encomenda hai mera".split(' '));
const EMOJI_OK = /[\u{1F44D}\u{1F44C}\u{1F64F}\u{2705}\u{2714}\u{1F642}\u{1F600}-\u{1F606}\u{2764}\u{FE0F}\u{1F3FB}-\u{1F3FF}]/gu;
export function plainConfirmation(text, { orderId = null, amounts = [] } = {}) {
  let t = String(text ?? '').slice(0, 600);
  if (t.length >= 600) return false;
  // the order number (only this order) and the same amount restated
  for (const id of t.match(ORDER_ID) || []) { if (!orderId || id.toUpperCase() !== String(orderId).toUpperCase()) return false; }
  const namesOrder = (t.match(ORDER_ID) || []).length > 0;
  t = t.replace(ORDER_ID, ' ');
  const said = customerAmounts(t).amounts;
  if (said.some(a => !amounts.some(b => Math.abs(a - b) < 0.005))) return false;
  t = t.replace(/[$€£¥]\s?\d[\d.,\s]*|\d[\d.,]*\s?(?:dollars?|bucks|euros?|pounds?|usd|eur|gbp|d[óo]lares)?/gi, ' ');
  t = t.toLowerCase().normalize('NFKC').replace(EMOJI_OK, ' ').replace(CONFIRM_PHRASES, ' ');
  const words = t.replace(/[^\p{L}\p{N}\s]+/gu, ' ').split(/\s+/).filter(Boolean);
  const strip = w => w.normalize('NFD').replace(/[̀-ͯ]/g, '');
  // with the order number in the turn, the words that only present it are allowed too ("It's ORD-1001.", "my order is ORD-1001")
  return words.every(w => CONFIRM_WORDS.has(w) || CONFIRM_WORDS.has(strip(w)) || (namesOrder && ORDER_FILLER.has(strip(w))));
}
/** The customer text a person needs to see: from the request turn on (or every turn when there is no request), clipped. */
function shownText(turns, from) {
  const part = from >= 0 ? turns.slice(from) : turns;
  return part.map((t, i) => `${from >= 0 && i === 0 ? '[request] ' : ''}${t}`).join('\n— ').slice(-1500);
}

/**
 * → { allow, withdrawn, needsConfirm, reasons, shown, stated: { amounts, partial, words }, proposed, confirmAmount }
 *   allow        run without a person (or, with approvedBy 'human', run: the person confirmed whatever was in doubt)
 *   withdrawn    the customer took it back: never runs, not even with a person's approval
 *   needsConfirm not allowed on its own; a person may run it by confirming `confirmAmount`
 */
export function moneyGate({ action, orderId = null, amount = null, turns = [], remaining = null, approvedBy = null, confirmedAmount = null, orderReferenced = false, agentTexts = [], cardCreatedAt = null } = {}) {
  const agentT = (Array.isArray(agentTexts) ? agentTexts : []).map(x => String(x ?? '')).filter(Boolean).slice(-20);
  const T0 = norm(turns);
  const T = T0.map(t => t.text);
  const own = T0.map(t => ownWords(t.text, agentT));
  const act = action === 'cancel' ? 'cancel' : 'refund';
  const verb = act === 'cancel' ? CANCEL_VERB : REFUND_VERB;
  const proposed = amount == null || amount === '' ? null : Number(amount);
  const reasons = [];
  let withdrawn = false, reopened = false;
  let si = -1;
  for (let i = own.length - 1; i >= 0; i--) if (verb.test(own[i])) { si = i; break; }
  const after = si >= 0 ? own.slice(si) : [];
  if (!T.length) reasons.push('no customer words on record');
  else if (si < 0) reasons.push(`the customer never asked for a ${act} in their own words (a "yes" or "ok" only confirms an amount they wrote; quoted or pasted agent text is not theirs)`);
  else if (T0[si].origin !== 'customer') reasons.push(`the ${act} request did not come from the verified customer's own channel (origin: ${T0[si].origin})`);
  // a take-back anywhere is a withdrawal (an extra signal: the plain-confirmation rule below is the gate)
  for (let i = Math.max(0, si); i < own.length; i++) { const st = STRONG.exec(own[i]); if (st) { withdrawn = true; reasons.push(`${i === si ? 'the request' : 'a later message'} takes it back ("${st[0]}"): "${T[i].slice(0, 120)}"`); break; } }
  if (si >= 0) { const wk = WEAK.exec(own[si]); if (wk) reasons.push(`the request has a negation or hesitation ("${wk[0]}"): "${T[si].slice(0, 120)}"`); }
  // the amount (the request turn and later turns, the customer's own words only)
  const statedAmounts = new Set(); let partial = false, words = false, bare = false;
  const amountTurns = si >= 0 ? after : own.slice(-5);
  for (const t of amountTurns) {
    const c = customerAmounts(t);
    c.amounts.forEach(a => statedAmounts.add(a)); partial ||= c.partial; words ||= c.words;
    const rest = t.replace(ORDER_ID, ' ').replace(/[$€£¥]\s?\d[\d.,\s]{0,20}k?|\d[\d.,]{0,20}\s?(?:k\b|[€£¥$]|dollars?|bucks|euros?|pounds?|cents?|usd|eur|gbp|d[óo]lares|pesos?|reais|real|francs?)/gi, ' ');
    if (/\d/.test(rest)) bare = true;
  }
  const stated = [...statedAmounts];
  // PLAIN CONFIRMATIONS ONLY after the request (round-19 re-review ruling)
  if (si >= 0) {
    const reqAmounts = customerAmounts(own[si]).amounts;
    for (let i = si + 1; i < own.length; i++) {
      if (plainConfirmation(own[i], { orderId, amounts: reqAmounts.length ? reqAmounts : stated })) continue;
      reasons.push(`a later message is not a plain confirmation: "${T[i].slice(0, 160)}"`);
      // a person's yes cannot run past words that arrived after the card was raised (or whose time is unknown): the card re-opens
      if (approvedBy === 'human' && (cardCreatedAt == null || T0[i].at == null || T0[i].at > Number(cardCreatedAt))) reopened = true;
    }
  }
  // the order (customer-origin words only)
  const custOwn = own.filter((_, i) => T0[i].origin === 'customer');
  const afterCust = si >= 0 ? own.slice(si).filter((_, k) => T0[si + k].origin === 'customer') : [];
  const idsAfter = new Set(afterCust.flatMap(t => (t.match(ORDER_ID) || []).map(x => x.toUpperCase())));
  const idsAll = new Set(custOwn.flatMap(t => (t.match(ORDER_ID) || []).map(x => x.toUpperCase())));
  const oid = orderId ? String(orderId).toUpperCase() : null;
  if (!oid) reasons.push('no order');
  else if (idsAfter.size > 1) reasons.push(`the customer named several orders (${[...idsAfter].join(', ')})`);
  else if (!(orderReferenced && idsAfter.size === 0) && (idsAfter.size === 1 ? !idsAfter.has(oid) : !(idsAll.size <= 1 && custOwn.some(t => has(t, oid))))) reasons.push(`the customer did not name order ${oid} for this ${act}`);
  let confirmAmount = proposed;
  if (act === 'refund' && si >= 0) {
    if (partial) reasons.push('the customer asked for a share of the order, not an amount');
    if (words) reasons.push('the customer wrote the amount in words');
    if (stated.length > 1) reasons.push(`the customer wrote several amounts (${stated.join(' / ')})`);
    else if (stated.length === 1) {
      if (proposed == null) reasons.push(`the customer asked for ${stated[0]}, the request is for the whole order`);
      else if (Math.abs(proposed - stated[0]) >= 0.005) reasons.push(`the customer asked for ${stated[0]}, the request is for ${proposed}`);
    } else {
      if (bare) reasons.push('the customer wrote a number whose meaning is unclear');
      const rem = remaining != null && Number.isFinite(Number(remaining)) ? Number(remaining) : null;
      if (proposed != null && !(rem != null && Math.abs(proposed - rem) < 0.005)) reasons.push(`the customer wrote no amount, the request is for ${proposed}`);
    }
  }
  if (confirmAmount == null && act === 'refund') confirmAmount = remaining != null ? Number(remaining) : null;
  const shown = shownText(T, si);
  const blocked = withdrawn || reopened;
  const autoOk = reasons.length === 0;
  let allow = autoOk && !blocked;
  let needsConfirm = !autoOk && !blocked;
  if (!allow && !blocked && approvedBy === 'human') {
    const want = act === 'cancel' ? null : confirmAmount;
    const ok = act === 'cancel' ? confirmedAmount != null && String(confirmedAmount).toLowerCase() === 'cancel' || confirmedAmount === true
      : want != null && confirmedAmount != null && confirmedAmount !== '' && Math.abs(Number(confirmedAmount) - want) < 0.005;
    if (ok) { allow = true; needsConfirm = false; }
  }
  return { allow, withdrawn: blocked, reopened, needsConfirm, reasons, shown, stated: { amounts: stated, partial, words }, proposed, confirmAmount: act === 'cancel' ? 'cancel' : confirmAmount, action: act };
}
