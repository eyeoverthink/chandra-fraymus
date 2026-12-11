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

const norm = turns => (Array.isArray(turns) ? turns : turns == null ? [] : [turns]).map(t => String(t ?? '').slice(0, 4000)).filter(t => t.trim()).slice(-MAX_TURNS);
const has = (text, id) => !!id && new RegExp(`(?<![\\p{L}\\p{N}])${String(id).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{N}])`, 'iu').test(text);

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
export function moneyGate({ action, orderId = null, amount = null, turns = [], remaining = null, approvedBy = null, confirmedAmount = null, orderReferenced = false } = {}) {
  const T = norm(turns);
  const act = action === 'cancel' ? 'cancel' : 'refund';
  const verb = act === 'cancel' ? CANCEL_VERB : REFUND_VERB;
  const proposed = amount == null || amount === '' ? null : Number(amount);
  const reasons = [];
  let withdrawn = false;
  let si = -1;
  for (let i = T.length - 1; i >= 0; i--) if (verb.test(T[i])) { si = i; break; }
  const after = si >= 0 ? T.slice(si) : [];
  if (!T.length) reasons.push('no customer words on record');
  else if (si < 0) reasons.push(`the customer never asked for a ${act} in their own words (a "yes" or "ok" only confirms an amount they wrote)`);
  // no request on record but a take-back in the customer's words: nothing to approve against — a withdrawal
  if (si < 0) for (const t of T) { const st = STRONG.exec(t); if (st) { withdrawn = true; reasons.push(`the customer took it back ("${st[0]}"): "${t.slice(0, 120)}"`); break; } }
  if (si >= 0) {
    // a take-back anywhere from the request on is a withdrawal (never runs); any other negation or hesitation is a hold
    after.forEach((t, i) => {
      const where = i === 0 ? 'the request' : 'a later message';
      const st = STRONG.exec(t);
      if (st) { withdrawn = true; reasons.push(`${where} takes it back ("${st[0]}"): "${t.slice(0, 120)}"`); return; }
      const wk = WEAK.exec(t);
      if (wk) reasons.push(`${where} has a negation or hesitation ("${wk[0]}"): "${t.slice(0, 120)}"`);
    });
  }
  // the order
  const idsAfter = new Set(after.flatMap(t => (t.match(ORDER_ID) || []).map(x => x.toUpperCase())));
  const idsAll = new Set(T.flatMap(t => (t.match(ORDER_ID) || []).map(x => x.toUpperCase())));
  const oid = orderId ? String(orderId).toUpperCase() : null;
  if (!oid) reasons.push('no order');
  else if (idsAfter.size > 1) reasons.push(`the customer named several orders (${[...idsAfter].join(', ')})`);
  // orderReferenced: the customer wrote "my last order" and code resolved it from their own history (customer-context.js)
  else if (!(orderReferenced && idsAfter.size === 0) && (idsAfter.size === 1 ? !idsAfter.has(oid) && !after.some(t => has(t, oid)) : !(after.some(t => has(t, oid)) || (idsAll.size <= 1 && T.some(t => has(t, oid)))))) reasons.push(`the customer did not name order ${oid} for this ${act}`);
  // the amount
  const statedAmounts = new Set(); let partial = false, words = false, bare = false;
  for (const t of (si >= 0 ? after : T)) {
    const c = customerAmounts(t);
    c.amounts.forEach(a => statedAmounts.add(a)); partial ||= c.partial; words ||= c.words;
    const rest = t.replace(ORDER_ID, ' ').replace(/[$€£¥]\s?\d[\d.,\s]*k?|\d[\d.,]*\s?(?:k\b|[€£¥$]|dollars?|bucks|euros?|pounds?|cents?|usd|eur|gbp|d[óo]lares|pesos?|reais|real|francs?)/gi, ' ');
    if (/\d/.test(rest)) bare = true;
  }
  const stated = [...statedAmounts];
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
  const autoOk = reasons.length === 0;
  let allow = autoOk && !withdrawn;
  let needsConfirm = !autoOk && !withdrawn;
  if (!allow && !withdrawn && approvedBy === 'human') {
    const want = act === 'cancel' ? null : confirmAmount;
    const ok = act === 'cancel' ? confirmedAmount != null && String(confirmedAmount).toLowerCase() === 'cancel' || confirmedAmount === true
      : want != null && confirmedAmount != null && confirmedAmount !== '' && Math.abs(Number(confirmedAmount) - want) < 0.005;
    if (ok) { allow = true; needsConfirm = false; }
  }
  return { allow, withdrawn, needsConfirm, reasons, shown, stated: { amounts: stated, partial, words }, proposed, confirmAmount: act === 'cancel' ? 'cancel' : confirmAmount, action: act };
}
