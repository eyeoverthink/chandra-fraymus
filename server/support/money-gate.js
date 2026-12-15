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
import { customerAmounts, foldDigits, stripReasons, statedCurrencies, matchRefundTemplate, mixedDigits, matchClarifyAnswer, namedLines, ASKABLE_UNCLEAR } from './amounts.js';

const REFUND_VERB = /(?<![\p{L}])(?:верните|верни\p{L}*|refund\w*|money back|my money|reimburs\w*|charge ?back|pay (?:me )?back|reembols\w*|devu[eé]lv\w*|devolver (?:el|mi) dinero|devoluci[oó]n del dinero|rembours\w*|erstatt\w*|r[üu]ckerstatt\w*|zur[üu]ckerstatt\w*|geld zur[üu]ck|rimbors\w*|reembolso|devolu[cç][aã]o do dinheiro|paise? wapas|paisa wapas|refund karo|refund kar do|вернуть деньги|возврат\w*|ibalik ang pera)(?![\p{L}])/iu;
const CANCEL_VERB = /(?<![\p{L}])(?:cancel\w*|call off|annul\w*|stornier\w*|storno|cancela\w*|anula\w*|annulla\w*|cancel karo|cancel kar do|отмен\w*|otmen\w*|i-?cancel|kansel\w*)(?![\p{L}])/iu;

// take-back phrases and negations that govern the action, many languages — a withdrawal wherever it is
const ACT = String.raw`(?:refund\w*|cancel\w*|annul\w*|stornier\w*|cancela\w*|anula\w*|annulla\w*|rembours\w*|reembols\w*|erstatt\w*|rimbors\w*|money back)`;
const STRONG = new RegExp(String.raw`(?<![\p{L}])(?:` + [
  // round 20, fifth round: Hindi puts the negation AFTER the verb ("refund mat karo", "refund nahi chahiye", below); "nahi" before a
  // refund verb is a reason ("nahi aaya, refund karo"), so it is no longer a take-back
  String.raw`never ?mind|nevermind|forget (?:it|that|about it)|scratch that|hold off|hold on|put (?:it|that) on hold|skip (?:it|that|the (?:refund|cancel\w*)|cancel\w*|refund\w*)|changed my mind|change of mind|on second thought`,
  String.raw`keep (?:it|them)\b|i(?:'ll| will| am going to|'m going to|'d rather| want to| wanna) keep|let me keep|rather not|no longer (?:want|need)|not anymore|actually,? no|no,? wait|stop (?:the|that|it)`,
  String.raw`(?:don'?t|do not|never|please don'?t|pas|nicht|n[ãa]o)\s+(?:\S+\s+){0,3}?${ACT}`,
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
  // round 21: a turn the agent asked its one question about carries `basis`, and the customer's next turn `answers` (the question's id)
  .map(t => (t && typeof t === 'object' ? { text: String(t.text ?? t.content ?? ''), origin: String(t.origin || 'unknown'), at: Number(t.at ?? t.created_at) || null, basis: t.basis ?? null, answers: t.answers ?? null } : { text: String(t ?? ''), origin: 'unknown', at: null, basis: null, answers: null }))
  .map(t => ({ ...t, len: t.text.length, text: t.text.slice(0, 4000) })).filter(t => t.text.trim() && !MODEL_ORIGIN.has(t.origin));
const has = (text, id) => !!id && new RegExp(`(?<![\\p{L}\\p{N}])${String(id).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{N}])`, 'iu').test(text);
const squash = s => String(s).toLowerCase().normalize('NFKC').replace(/[“”«»„"'‘’`]/g, '').replace(/\s+/g, ' ').trim();
/** The customer's own words in a turn: quoted spans and anything that repeats a prior agent message are not theirs (round-19
 *  re-review: "You wrote: 'I will refund 60 dollars for ORD-1001'. ok" does not state an amount). */
/** The spans a turn puts in quotes (round 20 review: read for amounts, never dropped). */
function quotedSpans(text) {
  const out = [];
  for (const m of String(text).matchAll(/["“«„]([^"“”«»„\n]{1,600})["”»“]/g)) out.push(m[1]);
  for (const m of String(text).matchAll(/(?<=^|[\s:(\[])['‘]([^'‘’\n]{1,600})['’](?=$|[\s.,;:!?)\]])/g)) out.push(m[1]);
  return out;
}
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
// PLAIN CONFIRMATIONS (round-19 re-review rulings): after the money request, every later customer turn must contain at least one
// CONFIRMATION token (yes / ok / sure / confirm / go ahead / do it / 👍 / ✅ and their equivalents, or the same order number or the
// same amount restated) and nothing else but polite words (please, thanks, great ...), the same order id, the same amount,
// whitespace and . , ! — no "?", no other emoji, no other number, nothing empty. Anything else holds the money for a person.
const CORE_PHRASES = /(?<![\p{L}])(?:go ahead|do it|go for it|please do|yes please|sounds good|that'?s (?:right|correct)|all right|hazlo|adelante|d'accord|allez[- ]y|vas[- ]y|mach (?:das|es)|in ordnung|va bene|procedi|pode fazer|pode seguir|theek hai|thik hai|kar do|kar dijiye|kar dena|haan ji|ji haan|sige po|да,? давай)(?![\p{L}])/giu;
const POLITE_PHRASES = /(?<![\p{L}])(?:thank you(?: so much| very much)?|thanks a lot|thanks so much|por favor|muchas gracias|s'il (?:vous|te) pla[iî]t|merci beaucoup|vielen dank|danke sch[öo]n|per favore|grazie mille|muito obrigad[oa]|bahut shukriya|спасибо большое|salamat po)(?![\p{L}])/giu;
const CORE_WORDS = new Set(('yes yeah yep yup ya yea ok okay okey oki k kk sure confirm confirmed correct alright '
  + 'si sí vale claro dale confirmo correcto listo oui ouais confirme ja jawohl genau bestätigt bestaetigt passt '
  + 'sì certo confermo sim pode haan haa han ha ji हाँ हां acha accha achha да ок окей хорошо давай подтверждаю oo opo sige').split(/\s+/));
const POLITE_WORDS = new Set(('please pls plz thanks thank thx ty tysm cool great perfect awesome lovely brilliant much so very lot '
  + 'gracias perfecto merci parfait svp danke bitte prima grazie perfetto obrigado obrigada perfeito shukriya dhanyavad dhanyawad спасибо пожалуйста salamat po').split(/\s+/));
const ORDER_FILLER = new Set("it's its it s is that's thats that here here's the my order number id this one es mi pedido numero c'est c est ma commande ist meine bestellung e il mio ordine o meu pedido encomenda hai mera".split(' '));
const CORE_EMOJI = /[\u{1F44D}\u{2705}](?:[\u{1F3FB}-\u{1F3FF}]|\u{FE0F})?/gu;
const CURRENCY = t => /[$]|\b(?:usd|dollars?|bucks|d[óo]lares)\b/i.test(t) ? 'USD' : /€|\b(?:eur|euros?)\b/i.test(t) ? 'EUR' : /£|\b(?:gbp|pounds?|quid)\b/i.test(t) ? 'GBP' : /¥|\b(?:jpy|yen)\b/i.test(t) ? 'JPY' : null;
export function plainConfirmation(text, { orderId = null, amounts = [], reqText = '' } = {}) {
  let t = String(text ?? '');
  if (!t.trim() || t.length > 400 || /[?？¿؟]/.test(t)) return false;
  // final re-review: compatibility forms (fullwidth, ligatures), decomposed accents and combining marks on Latin letters, an
  // ellipsis, or a token repeated ("ha ha", "oo...") do not read as yes
  if (t.normalize('NFKC') !== t || t.normalize('NFC') !== t || /\p{Script=Latin}\p{M}/u.test(t) || /\.\.|…/.test(t)) return false;
  let core = 0;
  // the order number (only this order) and the same amount restated count as confirmations; any other id or number holds
  for (const id of t.match(ORDER_ID) || []) { if (!orderId || id.toUpperCase() !== String(orderId).toUpperCase()) return false; core++; }
  const namesOrder = core > 0;
  t = t.replace(ORDER_ID, ' ');
  const said = customerAmounts(t).amounts;
  if (said.some(a => !amounts.some(b => Math.abs(a - b) < 0.005))) return false;
  if (said.length) { const a = CURRENCY(t), b = CURRENCY(reqText); if (a && b && a !== b) return false; if (a && !b) return false; core++; }
  t = t.replace(/[$€£¥]\s?\d[\d.,]*(?:\s?k\b)?|\d[\d.,]*\s?(?:dollars?|bucks|euros?|pounds?|usd|eur|gbp|d[óo]lares)\b/gi, ' ');
  if (/\d/.test(t)) return false;
  t = t.toLowerCase().normalize('NFKC');
  t = t.replace(CORE_EMOJI, () => { core++; return ' '; }).replace(CORE_PHRASES, () => { core++; return ' '; }).replace(POLITE_PHRASES, ' ');
  // only letters, whitespace, . , ! and an apostrophe inside a word may remain (any other emoji or symbol holds)
  if (/[^\p{L}\p{M}\s.,!'’]/u.test(t)) return false;
  const strip = w => w.normalize('NFD').replace(/[̀-ͯ]/g, '');
  for (const w of t.replace(/[.,!]+/g, ' ').split(/\s+/).filter(Boolean)) {
    const x = w.replace(/^['’]+|['’]+$/g, '');
    if (CORE_WORDS.has(x) || CORE_WORDS.has(strip(x))) { core++; continue; }
    if (POLITE_WORDS.has(x) || POLITE_WORDS.has(strip(x))) continue;
    if (namesOrder && (ORDER_FILLER.has(x) || ORDER_FILLER.has(strip(x).replace(/’/g, "'")))) continue;
    return false;
  }
  const tokens = t.replace(/[.,!]+/g, ' ').split(/\s+/).filter(Boolean).map(w => w.replace(/^['’]+|['’]+$/g, ''));
  const cores = tokens.filter(x => CORE_WORDS.has(x) || CORE_WORDS.has(strip(x)));
  if (new Set(cores).size !== cores.length) return false;   // "ha ha", "ok ok ok"
  return core > 0;
}
// ── Round 20, fourth fix round (ruling 1): WHOLE-THREAD TEMPLATE CONFORMANCE ─────────────────────────────────────────────────
// A refund may auto-execute only if EVERY customer-side turn in the thread is one of:
//   (a) a greeting, thanks or plain confirmation;
//   (b) one strict refund template (amounts.js matchRefundTemplate: an amount template or the whole-order template, at most one
//       closed-list reason clause, en/es/fr/de/it/pt/ru/hi);
//   (c) an order number on its own.
// Any other turn, wherever it is in the thread, sends the refund to a person; so does a turn over 400 characters (never cut and
// then decided), a thread longer than the read window, and more than one template request on the order (two requests, or
// different amounts). Pasted agent text or quoted text is not the customer's own and conforms to nothing.
const MAX_TURN_CHARS = 400;
const GREETING = /(?<![\p{L}])(?:hi|hello|hey|hiya|good (?:morning|afternoon|evening)|thanks(?: a lot| so much)?|thank you(?: so much| very much)?|thx|ty|cheers|please|hola|buenos dias|buenas tardes|buenas noches|gracias|muchas gracias|bonjour|bonsoir|salut|merci(?: beaucoup)?|hallo|guten (?:tag|morgen|abend)|danke(?: schon| sehr)?|vielen dank|ciao|buongiorno|buonasera|salve|grazie(?: mille)?|ola|oi|bom dia|boa tarde|boa noite|obrigad[oa]|привет|здравствуйте|добрый день|спасибо(?: большое)?|namaste|namaskar|shukriya|dhanyavad|dhanyawad)(?![\p{L}])/giu;
/** A turn that is only a greeting or thanks ("hi", "hello?", "thanks!", "muchas gracias"): no digit, symbol or other word. */
export function greetingOnly(text) {
  const t = String(text ?? '');
  if (!t.trim() || t.length > MAX_TURN_CHARS || t.normalize('NFKC') !== t || /\p{Nd}/u.test(t)) return false;
  const s = t.toLowerCase().normalize('NFD').replace(/(?<=[a-z])[̀-ͯ]+/g, '').normalize('NFC');
  let n = 0;
  return s.replace(GREETING, () => { n++; return ' '; }).replace(/[.,!?¡¿\s]+/g, '') === '' && n > 0;   // "???" alone is no greeting
}
/** → { ok, reasons, request (the one template request on this order, with its turn index i), templates (indices of every
 *  template turn) }. `T0` / `own`: the normalised turns and the customer's own words in each. */
function threadConformance(T0, own, rawCount, orderId) {
  const reasons = [], soft = new Set();
  const oid = orderId ? String(orderId).toUpperCase() : null;
  if (rawCount > MAX_TURNS) reasons.push(`the conversation is longer than the ${MAX_TURNS} messages the gate reads: a person reads all of it`);
  const reqs = [], kind = [], templates = new Set();
  T0.forEach((t, i) => {
    if (mixedDigits(t.text)) { kind[i] = 'digits'; reasons.push(`a number mixes digits from different scripts (it can read differently to a person): "${t.text.slice(0, 160)}"`); return; }
    if (t.len > MAX_TURN_CHARS) { kind[i] = 'long'; reasons.push(`a message is longer than ${MAX_TURN_CHARS} characters (${t.len}): a person reads it`); return; }
    if (squash(own[i]) !== squash(t.text)) { kind[i] = 'pasted'; reasons.push(`a message quotes or pastes text that is not the customer's own: "${t.text.slice(0, 160)}"`); return; }
    const m = matchRefundTemplate(t.text);
    if (m) { kind[i] = 'request'; templates.add(i); reqs.push({ i, ...m }); }
  });
  const mine = reqs.filter(r => !r.orderId || r.orderId === oid);
  const amounts = mine.filter(r => r.amount != null).map(r => r.amount);
  const reqText = mine[0] ? T0[mine[0].i].text : '';
  T0.forEach((t, i) => {
    if (kind[i]) return;
    if (greetingOnly(t.text)) return;
    // (c) one order number on its own (any order: naming two orders is caught by the order rule)
    const ids = [...new Set((t.text.match(ORDER_ID) || []).map(x => x.toUpperCase()))];
    if (ids.length === 1 && plainConfirmation(t.text, { orderId: ids[0], amounts: [] })) return;
    if (plainConfirmation(t.text, { orderId: oid, amounts, reqText })) return;
    const r = `a message is not a plain refund request, an order number, a greeting or a confirmation: "${t.text.slice(0, 160)}"`;
    reasons.push(r); soft.add(r);
  });
  if (!mine.length) { const r = 'no message is a plain refund request for this order (a sentence template of its language): a person reads what is meant'; reasons.push(r); soft.add(r); }
  else if (mine.length > 1) reasons.push(`the customer made ${mine.length} refund requests on the order (${mine.map(r => (r.amount != null ? r.money : 'the whole order')).join(' / ')}): a person reads which one is meant`);
  return { ok: reasons.length === 0, reasons, request: mine.length === 1 ? mine[0] : null, templates, soft };
}

// ── Round 21 (ruling 1): ONE CLARIFYING QUESTION, and its answer ───────────────────────────────────────────────────────────────
// When a refund is held only because a message is not one of the strict templates (an item named, a reason outside the list), the
// agent asks ONE question instead of a silent hold ("the whole order ($80.00) or just the mug ($20.00)?", or "Refund $30.00 on ORD?
// Reply yes"). The turn the question was about carries `basis: id`, the customer's next turn `answers: id`, and `clarified` (the
// question: { id, kind: 'scope' | 'confirm', source, options }) comes with the next gate call. The gate then reads, itself:
//   - the BASIS turn: the customer's own words, no take-back, no other order, no share / words / condition / repeat ..., and either
//     exactly the one amount the question restates (a confirm question about the customer's amount) or no amount at all (a scope
//     question, or a confirm question about one of the order's lines, which that turn names);
//   - the ANSWER: a clear choice, read by strict answer templates (matchClarifyAnswer): the whole order, the named line, the same
//     amount, or a plain yes to a yes / no question. Nothing else moves money;
//   - only greetings between the two, and only plain confirmations after the answer (the whole-thread rule, as before).
// Earlier turns are superseded by the question and its answer (the customer saw the restated amount and chose it), but they still
// hold the money for everything the gate reads thread-wide: pasted or quoted text, long or mixed-digit messages, another order,
// another currency, a refund that already ran.
const BARE_DIGITS = t => /\d/.test(String(t).replace(ORDER_ID, ' ').replace(/[$€£¥₹₱₩₽₺₪฿]\s?\d[\d.,\s]{0,20}k?|\d[\d.,]{0,20}\s?(?:k\b|[€£¥$₹₱₩₽₺₪฿]|dollars?|bucks|euros?|pounds?|usd|eur|gbp|inr|jpy|yen|rupees?|d[óo]lares|reais|real)/gi, ' '));
/** Why a turn cannot be the basis of a question about `amount` (a number, or null: no amount) → [reasons]. */
function basisProblems(text, oid, amount) {
  const out = [];
  const st = STRONG.exec(stripReasons(text));
  if (st) out.push(`the message the question was about takes it back ("${st[0]}")`);
  const ids = [...new Set((String(text).match(ORDER_ID) || []).map(x => x.toUpperCase()))];
  if (ids.some(x => x !== oid)) out.push(`the message the question was about names another order (${ids.join(', ')})`);
  const c = customerAmounts(foldDigits(text));
  if (c.partial || c.words || customerAmounts(foldDigits(stripReasons(text))).negated) out.push('the message the question was about names a share, an amount in words or a negation');
  for (const u of c.unclear || []) if (!ASKABLE_UNCLEAR.has(u)) out.push(`the message the question was about is unclear: ${u}`);
  if (BARE_DIGITS(foldDigits(text))) out.push('the message the question was about has a number that is not an amount');
  if (amount == null ? c.amounts.length !== 0 : !(c.amounts.length === 1 && Math.abs(c.amounts[0] - amount) < 0.005)) out.push(`the message the question was about names ${c.amounts.length ? c.amounts.join(' / ') : 'no amount'}, not ${amount ?? 'no amount'}`);
  return out;
}
function clarifiedConformance(T0, own, rawCount, orderId, clarified, items) {
  const id = clarified && clarified.id;
  if (!id) return null;
  let A = -1, B = -1;
  T0.forEach((t, i) => { if (t.answers === id) A = i; });
  for (let i = 0; i < A; i++) if (T0[i].basis === id) B = i;
  if (A < 0 || B < 0) return null;
  const oid = orderId ? String(orderId).toUpperCase() : null;
  const reasons = [];
  if (rawCount > MAX_TURNS) reasons.push(`the conversation is longer than the ${MAX_TURNS} messages the gate reads: a person reads all of it`);
  T0.forEach((t, i) => {
    if (mixedDigits(t.text)) reasons.push(`a number mixes digits from different scripts (it can read differently to a person): "${t.text.slice(0, 160)}"`);
    else if (t.len > MAX_TURN_CHARS) reasons.push(`a message is longer than ${MAX_TURN_CHARS} characters (${t.len}): a person reads it`);
    else if (squash(own[i]) !== squash(t.text)) reasons.push(`a message quotes or pastes text that is not the customer's own: "${t.text.slice(0, 160)}"`);
  });
  for (let i = B + 1; i < A; i++) if (!greetingOnly(T0[i].text)) reasons.push(`a message came between the question and the answer: "${T0[i].text.slice(0, 160)}"`);
  if (T0[B].origin !== 'customer') reasons.push(`the message the question was about did not come from the verified customer (origin: ${T0[B].origin})`);
  if (!own.slice(0, B + 1).some(t => REFUND_VERB.test(t))) reasons.push('the customer never asked for a refund before the question');
  const opts = Array.isArray(clarified.options) ? clarified.options : [];
  const confirm = clarified.kind === 'confirm' ? opts.find(o => o.key === 'confirm') : null;
  if (clarified.kind === 'confirm' && !confirm) reasons.push('the question has no amount to confirm');
  // a question about one of the order's lines: the line is the order's own (its words and price), and the basis turn names it
  const lineOf = o => (Array.isArray(items) ? items : []).find(l => (o.words || []).length && o.words.every(w => l.words.includes(w)) && (Math.abs(l.unit - Number(o.amount)) < 0.005 || Math.abs(l.total - Number(o.amount)) < 0.005));
  for (const o of opts.filter(x => x.key === 'item' || (x.key === 'confirm' && clarified.source === 'item'))) if (!lineOf(o)) reasons.push('the question offered a line that is not on the order at that price');
  if (confirm && clarified.source === 'item' && !(namedLines(T0[B].text, items || []).some(l => (confirm.words || []).every(w => l.words.includes(w))))) reasons.push('the message the question was about does not name that line');
  reasons.push(...basisProblems(T0[B].text, oid, confirm && clarified.source !== 'item' ? Number(confirm.amount) : null));
  const ans = matchClarifyAnswer(T0[A].text, { ...clarified, orderId: oid });
  if (!ans || !ans.option) reasons.push(`the answer to the question is not a clear choice: "${T0[A].text.slice(0, 160)}"`);
  for (let i = A + 1; i < T0.length; i++) { const m = matchRefundTemplate(T0[i].text); if (m && (!m.orderId || m.orderId === oid)) reasons.push(`a new refund request came after the answer: "${T0[i].text.slice(0, 160)}"`); }
  const opt = ans && ans.option;
  const amount = opt ? (opt.key === 'whole' ? null : Number(opt.amount)) : null;
  return { ok: reasons.length === 0, reasons, request: opt ? { i: A, amount, money: amount != null ? amount.toFixed(2) : null, kind: 'clarified', orderId: oid } : null, templates: new Set([A]), soft: new Set(), clarified: true };
}

/** The customer turns a person needs to see (round 20, ruling 4): from the request turn on (or every turn when there is no
 *  request), as a STRUCTURED list — each turn on its own with its origin and time, so customer text cannot fake the card's own
 *  separators or tags. The newest turns are always kept: when the list is long, the oldest are trimmed (never the newest). */
const SHOWN_MAX_TURNS = 12, SHOWN_MAX_CHARS = 3000, SHOWN_TURN_CHARS = 600;
function shownTurns(T0, from) {
  const part = (from >= 0 ? T0.slice(from) : T0).map((t, i) => ({ text: t.text.length > SHOWN_TURN_CHARS ? t.text.slice(0, SHOWN_TURN_CHARS) + ' …' : t.text, origin: t.origin, at: t.at, ...(from >= 0 && i === 0 ? { request: true } : {}) }));
  const kept = []; let chars = 0;
  for (let i = part.length - 1; i >= 0 && kept.length < SHOWN_MAX_TURNS; i--) { chars += part[i].text.length; if (kept.length && chars > SHOWN_MAX_CHARS) break; kept.unshift(part[i]); }
  return { turns: kept, trimmed: part.length - kept.length };
}
const money2 = x => Math.round(Number(x) * 100) / 100;

/**
 * → { allow, withdrawn, needsConfirm, reasons, shown, stated: { amounts, partial, words }, proposed, confirmAmount }
 *   allow        run without a person (or, with approvedBy 'human', run: the person confirmed whatever was in doubt)
 *   withdrawn    the customer took it back: never runs, not even with a person's approval
 *   needsConfirm not allowed on its own; a person may run it by confirming `confirmAmount`
 */
export function moneyGate({ action, orderId = null, amount = null, turns = [], remaining = null, approvedBy = null, confirmedAmount = null, orderReferenced = false, agentTexts = [], cardCreatedAt = null,
  orderCurrency = null, priorRefunds = [], cardCurrencies = null, confirmedCurrency = null, clarified = null, items = null } = {}) {
  const agentT = (Array.isArray(agentTexts) ? agentTexts : []).map(x => String(x ?? '')).filter(Boolean).slice(-20);
  const T0 = norm(turns);
  // cap ruling 2: tool / agent / model turns are never customer words (norm leaves them out of everything, conformance included);
  // the amounts they mention are kept only to compare: such an amount is never the refund amount
  const modelAmounts = (Array.isArray(turns) ? turns : []).filter(t => t && typeof t === 'object' && MODEL_ORIGIN.has(String(t.origin || '')))
    .flatMap(t => customerAmounts(foldDigits(String(t.text ?? t.content ?? '').slice(0, 4000))).amounts);
  const rawCount = Array.isArray(turns) ? turns.length : turns == null ? 0 : 1;
  const T = T0.map(t => t.text);
  const own = T0.map(t => ownWords(t.text, agentT));
  const act = action === 'cancel' ? 'cancel' : 'refund';
  const verb = act === 'cancel' ? CANCEL_VERB : REFUND_VERB;
  const proposed = amount == null || amount === '' ? null : Number(amount);
  const reasons = [];
  let withdrawn = false, reopened = false;
  let si = -1;
  for (let i = own.length - 1; i >= 0; i--) if (verb.test(own[i])) { si = i; break; }
  // round 20, fourth fix round (ruling 1): a refund auto-runs only when EVERY customer-side turn conforms (threadConformance);
  // the request turn is then the one template request on this order
  // round 21 (ruling 1): a thread with the agent's one question and the customer's answer is read through that answer
  const conf = act === 'refund' ? (clarifiedConformance(T0, own, rawCount, orderId, clarified, items) || threadConformance(T0, own, rawCount, orderId)) : null;
  const soft = new Set(conf ? conf.soft : []);
  if (conf && conf.request) si = conf.request.i;
  const after = si >= 0 ? own.slice(si) : [];
  if (!T.length) reasons.push('no customer words on record');
  else if (si < 0) reasons.push(`the customer never asked for a ${act} in their own words (a "yes" or "ok" only confirms an amount they wrote; quoted or pasted agent text is not theirs)`);
  else if (T0[si].origin !== 'customer') reasons.push(`the ${act} request did not come from the verified customer's own channel (origin: ${T0[si].origin})`);
  // a take-back anywhere is a withdrawal (an extra signal: the plain-confirmation rule below is the gate)
  // round 20: a refund REASON with a negation word ("it never arrived", "didn't come") is not a take-back or hesitation
  for (let i = Math.max(0, si); i < own.length; i++) { if (conf && conf.templates.has(i)) continue; const st = STRONG.exec(stripReasons(own[i])); if (st) { withdrawn = true; reasons.push(`${i === si ? 'the request' : 'a later message'} takes it back ("${st[0]}"): "${T[i].slice(0, 120)}"`); break; } }
  if (si >= 0 && !(conf && conf.templates.has(si))) { const wk = WEAK.exec(stripReasons(own[si])); if (wk) reasons.push(`the request has a negation or hesitation ("${wk[0]}"): "${T[si].slice(0, 120)}"`); }
  // the amount (the request turn and later turns, the customer's own words only)
  const statedAmounts = new Set(); let partial = false, words = false, bare = false;
  const unclear = new Set(), curFamilies = new Map();
  // round 20 (REVIEW2 ruling B): amounts are read from EVERY customer-side turn on the thread (the 40-turn window), not only from
  // the request on: "$5 back" or "it was $12" in an earlier turn holds a later bare "refund ORD"
  const amountTurns = own;
  // round 20 review (ruling 1): quoted text is read, never dropped, for amounts: an amount the customer wrote inside quotes
  // ("for \"$5\"", 'just $5') counts as an amount they wrote, and the request goes to a person (it may be pasted text)
  for (let i = 0; i < T0.length; i++) {   // every turn on the thread (REVIEW2 ruling B)
    const q = quotedSpans(T[i]).join(' ');
    if (!q) continue;
    const c = customerAmounts(foldDigits(q));
    if (c.amounts.length || c.words || c.partial || (c.unclear || []).length) { c.amounts.forEach(a => statedAmounts.add(a)); unclear.add('an amount written inside quotes'); }
  }
  for (const t0 of amountTurns) {
    const t = foldDigits(t0);   // round 20: digits in any script read as ASCII
    const c = customerAmounts(t);
    c.amounts.forEach(a => statedAmounts.add(a)); partial ||= c.partial; words ||= c.words;
    (c.unclear || []).forEach(u => unclear.add(u));
    for (const f of statedCurrencies(t)) curFamilies.set(f.label, f.codes);
    const rest = t.replace(ORDER_ID, ' ').replace(/[$€£¥₹₱₩₽₺₪฿]\s?\d[\d.,\s]{0,20}k?|\d[\d.,]{0,20}\s?(?:k\b|[€£¥$₹₱₩₽₺₪฿]|dollars?|bucks|euros?|pounds?|cents?|usd|eur|gbp|inr|jpy|yen|yuan|rupees?|d[óo]lares|pesos?|reais|real|francs?)/gi, ' ');
    if (/\d/.test(rest)) bare = true;
  }
  const statedRead = [...statedAmounts];
  // with a conforming thread, the amount is the one template request's (none for the whole order); else what the reader found
  const stated = conf && conf.ok ? (conf.request.amount != null ? [conf.request.amount] : []) : statedRead;
  // PLAIN CONFIRMATIONS ONLY after the request (round-19 re-review ruling)
  if (si >= 0) {
    const reqAmounts = customerAmounts(own[si]).amounts;
    for (let i = si + 1; i < own.length; i++) {
      // a turn that carried quoted or pasted agent text is not a plain confirmation (round-19 re-review O6)
      const pasted = squash(own[i]) !== squash(T[i]);
      if (!pasted && (plainConfirmation(own[i], { orderId, amounts: reqAmounts.length ? reqAmounts : stated, reqText: own[si] }) || greetingOnly(own[i]))) continue;
      reasons.push(`a later message is not a plain confirmation: "${T[i].slice(0, 160)}"`);
      // a person's yes cannot run past words that arrived after the card was raised (or whose time is unknown): the card re-opens
      if (approvedBy === 'human' && (cardCreatedAt == null || T0[i].at == null || T0[i].at > Number(cardCreatedAt))) reopened = true;
    }
  }
  // a person's approval re-checks the request it was raised from: a request that arrived after the card (a new amount, a new order,
  // or one whose time is unknown) re-opens the card (round-19 re-review R4)
  // a person's approval (final re-review ruling): the card's time must be known, and every customer turn newer than the card must be a
  // plain confirmation — a request or anything else newer than the card re-opens it with the customer's words
  if (approvedBy === 'human') {
    if (cardCreatedAt == null) { reopened = true; reasons.push('the card has no creation time: it is re-opened so a person reads the customer again'); }
    else for (let i = 0; i < T0.length; i++) {
      if (T0[i].origin !== 'customer' || (T0[i].at != null && T0[i].at <= Number(cardCreatedAt))) continue;
      // newer than the card (or of unknown time): the request itself, or any turn that is not a plain confirmation, re-opens it
      const plain = i > si && (plainConfirmation(own[i], { orderId, amounts: stated, reqText: si >= 0 ? own[si] : '' }) || greetingOnly(own[i])) && squash(own[i]) === squash(T[i]);
      if (!plain) { reopened = true; reasons.push(`the customer wrote after the card was raised: "${T[i].slice(0, 160)}"`); }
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
  // round 20 (ruling 2): the order's currency is the truth. A customer amount in another currency (a word or a sign) never runs
  // as the order's currency and is never converted here; with no order currency on record, anything but a dollar holds.
  const oc = orderCurrency ? String(orderCurrency).toUpperCase() : null;
  const foreign = act === 'refund' ? [...curFamilies].filter(([, codes]) => !codes.includes(oc || 'USD')).map(([label]) => label) : [];
  const currencyMismatch = foreign.length > 0;
  if (currencyMismatch) reasons.push(`the customer named another currency (${foreign.join(', ')}) than the order's (${oc || 'not on record; dollars assumed'}); it is never converted automatically`);
  // round 20 (ruling 3): refunds that already ran on this order in this conversation. Any new refund request on it goes to a
  // person, whatever the wording ("sorry I meant", "correction", "actually"), and never more than the customer's latest clear
  // amount minus what already ran.
  const prior = (Array.isArray(priorRefunds) ? priorRefunds : []).map(r => Number(typeof r === 'object' && r ? r.amount : r)).filter(Number.isFinite);
  const alreadyRan = money2(prior.reduce((a, b) => a + b, 0));
  if (act === 'refund' && prior.length) reasons.push(`a refund already ran on order ${oid || '?'} (${prior.map(a => a.toFixed(2)).join(' + ')}${oc ? ' ' + oc : ''}); a new refund request goes to a person`);
  // round 20, fourth fix round (ruling 1): the refund rule is whole-thread template conformance; there is no modifier word list.
  if (act === 'refund') {
    for (const r of conf.reasons) reasons.push(r);
    // cap ruling 2: an amount only in a tool / agent turn that differs from the customer's (or the customer asked for the whole order)
    const custAmt = conf.ok ? conf.request.amount : null;
    const odd = modelAmounts.filter(a => custAmt == null || Math.abs(a - custAmt) >= 0.005);
    if (odd.length) reasons.push(`a tool or agent message names ${[...new Set(odd)].join(' / ')}, which is not the customer's amount (${custAmt ?? 'the whole order'}): only the customer's own words set the amount`);
    if (conf.ok) {
      const req = conf.request;
      if (req.amount != null) {
        if (!currencyMismatch) {
          if (proposed == null) reasons.push(`the customer asked for ${req.amount}, the request is for the whole order`);
          else if (Math.abs(proposed - req.amount) >= 0.005) reasons.push(`the customer asked for ${req.amount}, the request is for ${proposed}`);
        }
      } else {
        const rem = remaining != null && Number.isFinite(Number(remaining)) ? Number(remaining) : null;
        if (proposed != null && !(rem != null && Math.abs(proposed - rem) < 0.005)) reasons.push(`the customer wrote no amount, the request is for ${proposed}`);
      }
    } else if (si >= 0) {
      // not the rule (the template is): what the amount reader found, shown to the person
      if (partial) reasons.push('the customer asked for a share of the order, not an amount');
      if (words) reasons.push('the customer wrote the amount in words');
      for (const u of unclear) { const r = `the amount is unclear: ${u}`; reasons.push(r); if (ASKABLE_UNCLEAR.has(u)) soft.add(r); }
      if (statedRead.length > 1) reasons.push(`the customer wrote several amounts (${statedRead.join(' / ')})`);
      else if (statedRead.length === 1 && !currencyMismatch && proposed != null && Math.abs(proposed - statedRead[0]) >= 0.005) reasons.push(`the customer asked for ${statedRead[0]}, the request is for ${proposed}`);
    }
  }
  if (confirmAmount == null && act === 'refund') confirmAmount = remaining != null ? Number(remaining) : null;
  const { turns: shown, trimmed: shownTrimmed } = shownTurns(T0, si);
  // the executed amount is never above an amount the customer stated: a person's confirm cannot raise it (an amount in another
  // currency is not comparable: that card needs the converted amount confirmed instead, below)
  let capped = act === 'refund' && !currencyMismatch && stated.length > 0 && confirmAmount != null && confirmAmount > Math.max(...stated) + 0.005;
  if (capped) reasons.push(`the amount ${confirmAmount} is above what the customer asked for (${stated.join(' / ')}); only the customer can ask for more`);
  // after a refund already ran: never more than the latest single clear amount minus what ran
  let limit = null;
  if (act === 'refund' && prior.length && !capped && !currencyMismatch) {
    if (stated.length === 1) limit = money2(stated[0] - alreadyRan);
    if (limit != null && limit < 0.005) { capped = true; reasons.push(`the customer's latest amount (${stated[0]}) is not more than what already ran (${alreadyRan.toFixed(2)}): nothing more can be refunded on it`); }
    else if (limit != null && confirmAmount != null && confirmAmount > limit + 0.005) { capped = true; reasons.push(`the amount ${confirmAmount} is above the customer's latest amount (${stated[0]}) minus what already ran (${alreadyRan.toFixed(2)}): at most ${limit.toFixed(2)}`); }
  }
  const blocked = withdrawn || reopened;
  const autoOk = reasons.length === 0;
  let allow = autoOk && !blocked;
  let needsConfirm = !autoOk && !blocked && !capped;
  // round 21 (ruling 1): held ONLY because a message is not one of the strict templates (an item named, a reason outside the list):
  // the agent may ask ONE clarifying question instead of a silent hold (asking moves no money; the answer comes back through
  // clarifiedConformance). The question is about the customer's latest message, which must hold every amount the thread names (one
  // at most). On an order with one line, naming that line is asking for the whole order: it runs (ruling 1).
  let ask = null;
  if (act === 'refund' && !clarified && !allow && !blocked && !capped && soft.size && reasons.every(r => soft.has(r)) && T0.length) {
    const L = T0.length - 1;
    if (T0[L].origin === 'customer' && squash(own[L]) === squash(T[L]) && !partial && !words && [...unclear].every(u => ASKABLE_UNCLEAR.has(u))) {
      const c = customerAmounts(foldDigits(T[L]));
      const amt = c.amounts.length === 1 ? c.amounts[0] : null;
      if (c.amounts.length <= 1 && statedRead.every(a => c.amounts.some(b => Math.abs(a - b) < 0.005)) && !basisProblems(T[L], oid, amt).length) {
        const lines = Array.isArray(items) ? items : [];
        const named = namedLines(T[L], lines);
        const rem = remaining != null && Number.isFinite(Number(remaining)) ? Number(remaining) : null;
        if (amt == null && lines.length === 1 && named.length === 1 && (proposed == null || (rem != null && Math.abs(proposed - rem) < 0.005))) {
          allow = true; needsConfirm = false; reasons.length = 0;
        } else ask = amt != null ? { kind: 'confirm', amount: amt, basis: L, lines: named } : { kind: 'scope', basis: L, lines: named };
      }
    }
  }
  // the currencies a card must show for a person to clear a currency mismatch: every currency the customer named, and the order's
  const mustShow = currencyMismatch ? [...new Set([...foreign, oc || 'USD'])] : null;
  if (!allow && !blocked && !capped && approvedBy === 'human') {
    const want = act === 'cancel' ? null : confirmAmount;
    let ok = act === 'cancel' ? confirmedAmount != null && String(confirmedAmount).toLowerCase() === 'cancel' || confirmedAmount === true
      : want != null && confirmedAmount != null && confirmedAmount !== '' && Math.abs(Number(confirmedAmount) - want) < 0.005;
    // a person's confirmation of a number does not clear another currency: only a card that showed both currencies, with the
    // amount confirmed in the ORDER's currency (the converted amount, which is what runs)
    if (ok && currencyMismatch) {
      const shownCur = new Set((Array.isArray(cardCurrencies) ? cardCurrencies : []).map(c => String(c)));
      const showedAll = mustShow.every(c => shownCur.has(c) || [...shownCur].some(s => (curFamilies.get(c) || []).includes(s)));
      const rem = remaining != null && Number.isFinite(Number(remaining)) ? Number(remaining) : null;
      ok = showedAll && confirmedCurrency != null && String(confirmedCurrency).toUpperCase() === (oc || 'USD') && proposed != null && (rem == null || proposed <= rem + 0.005);
      if (!ok) reasons.push(`a person must confirm the amount converted to the order's currency (${oc || 'USD'}) on a card showing both currencies`);
    }
    if (ok) { allow = true; needsConfirm = false; }
  }
  return { allow, withdrawn: blocked, reopened, capped, needsConfirm, reasons, shown, shownTrimmed, stated: { amounts: stated, partial, words, unclear: [...unclear] }, proposed,
    confirmAmount: act === 'cancel' ? 'cancel' : confirmAmount, action: act,
    currency: { order: oc, stated: [...curFamilies.keys()], foreign, mismatch: currencyMismatch, mustShow },
    alreadyRefunded: alreadyRan, ...(limit != null ? { maxRefundable: Math.max(0, limit) } : {}), ...(ask ? { ask } : {}) };
}
