/**
 * Customer language (R1-12), no new dependencies. detectLanguage() scores stop words and letters that only some
 * languages use, for en / es / fr / de / pt / it; when it is unsure and a model is supplied, the model is asked once
 * (JSON) and its answer is accepted only if it names one of these languages. translateQuery() asks the model to put a
 * question into the knowledge base's language (JSON, checked to be non-empty); support replies that are not model
 * text (escalations, refusals, action results) come from the fixed PHRASES table below, in every language.
 */
export const LANG_NAMES = Object.freeze({ en: 'English', es: 'Spanish', fr: 'French', de: 'German', pt: 'Portuguese', it: 'Italian' });
export const LANGS = Object.freeze(Object.keys(LANG_NAMES));

// Round 23 (ruling 4): every language the detector knows is scored, not only the six with reply templates. Before, a Swedish
// message scored only on German letters (ä/ö) and came out German at confidence 1.00; Turkish came out French, Polish
// Portuguese. Now Dutch, Swedish, Danish, Norwegian, Turkish, Polish, Romanian, Indonesian and Vietnamese are scored too (their
// stop words, their own letters), and a non-Latin script decides by itself. A word or letter shared by several languages
// scores for each of them, so only what is distinctive makes a lead. The reply uses a language only when it has templates AND
// its score clearly beats the runner-up (CLEAR_MARGIN); anything else is answered in English.
const STOP = {
  en: 'the and is are was to of for my your you it this that what how can with do does i me order have has not please when where which want would like refund money back hi hello thanks thank get on an am is',
  es: 'el la los las de que y en un una es mi mis por para con no se su lo como cuánto cuando puedo pedido qué está tengo quiero hola gracias favor del al pero dónde dinero reembolso reembolsa reembolsar devolver mejor parcial dólares completo también muy hay cómo cuál puede ya',
  fr: 'le la les de des et est un une mon ma mes vos votre vous elles pour avec ne pas que qui je commande combien quand puis est-ce bonjour merci rembourser remboursez remboursement voudrais où suis ai plaît sur partiel du au aux ce cette il nous mais sont peut très',
  de: 'der die das und ist ein eine mein meine meiner ihre ihr wird viel viele für mit nicht ich sie wie wann kann bestellung habe bitte danke hallo zu auf möchte erstatten erstattung rückerstattung geld zurück wo ganze teilweise ab aus bei nach vom im dem den des einen einem auch oder aber nur noch schon sehr ihnen ihrem warum lange',
  pt: 'o a os as de que e em um uma é meu minha pela pelo dos das ao para com não se como quanto quando posso pedido tenho quero olá obrigado obrigada você encomenda reembolso reembolsem reembolsar devolução dinheiro onde está favor por inteira da também muito há já pode na no',
  it: 'il lo la gli le di che e è un una mio mia per i sul ci vostre vostro da con non come quanto quando posso ordine ho voglio ciao grazie sono favore rimborso rimborsare rimborsate vorrei dove dollari intero della del nel nella alla anche molto può già quanti quale',
  nl: 'de het een en is ik mijn wil voor van niet graag bestelling terug geld hoi hallo dank alstublieft waar bedankt mij',
  sv: 'och är jag vill ha för min mitt inte det en ett på att hej tack återbetalning beställning beställningen pengar tillbaka var snälla',
  da: 'og er jeg vil have gerne for min mit ikke det en et på at hej tak tilbagebetaling bestilling penge pengene tilbage hvor venligst',
  no: 'og er jeg vil ha for min mitt ikke det en et på at hei takk tilbakebetaling bestilling penger pengene tilbake hvor vennligst',
  tr: 've bir bu için ben benim istiyorum iade sipariş siparişim merhaba teşekkürler lütfen nerede para geri değil mi edin dolar',
  pl: 'i w z na nie to jest się mój moja moje proszę zwrot zamówienie dzień dobry dziękuję gdzie pieniądze chcę za dolarów',
  ro: 'și este în o pentru nu vreau comanda comanda mea rambursare bună mulțumesc unde',
  id: 'saya ingin pengembalian dana pesanan terima kasih tolong dan yang untuk di mana',
  vi: 'tôi muốn hoàn tiền đơn hàng cảm ơn xin chào của ở đâu',
};
const STOPSETS = Object.fromEntries(Object.entries(STOP).map(([k, v]) => [k, new Set(v.split(' '))]));
const ALL_LANGS = Object.keys(STOP);
// letters that only some languages use (each occurrence scores for every language listed)
const LETTERS = {
  'ñ': ['es'], '¿': ['es'], '¡': ['es'], 'ç': ['fr', 'pt', 'tr'], 'œ': ['fr'], 'è': ['fr', 'it'], 'ê': ['fr', 'pt', 'vi'], 'ë': ['fr', 'nl'], 'î': ['fr', 'ro'],
  'ô': ['fr', 'pt', 'vi'], 'û': ['fr'], 'ù': ['fr', 'it'], 'ä': ['de', 'sv'], 'ö': ['de', 'sv', 'tr'], 'ü': ['de', 'tr'], 'ß': ['de'], 'ã': ['pt'], 'õ': ['pt'],
  'ò': ['it'], 'ì': ['it'], 'å': ['sv', 'da', 'no'], 'æ': ['da', 'no'], 'ø': ['da', 'no'], 'ı': ['tr'], 'ş': ['tr', 'ro'], 'ğ': ['tr'], 'ą': ['pl'], 'ę': ['pl'],
  'ł': ['pl'], 'ń': ['pl'], 'ś': ['pl'], 'ź': ['pl'], 'ż': ['pl'], 'ć': ['pl'], 'ă': ['ro', 'vi'], 'ț': ['ro'], 'ơ': ['vi'], 'ư': ['vi'], 'đ': ['vi'],
};
// word stems (refund / order words) that belong to one language
const STEMS = { es: /^reembols(?:o|ar|a|e|en|ad|ame|en)$/, fr: /^rembours\w*/, de: /^(?:rück)?erstatt\w*|^bestellung\w*/, it: /^rimbors\w*/, pt: /^reembols(?:em|ar|o)$|^encomend\w*/,
  nl: /^terugbetal\w*|^bestelling\w*/, sv: /^återbetal\w*|^beställning\w*/, da: /^tilbagebetal\w*/, no: /^tilbakebetal\w*/, tr: /^iade\w*|^sipariş\w*/, pl: /^zwrot\w*|^zamówieni\w*/ };
// an elided article: French and Italian both write l' / d'; j' / qu' / n' / c' are French, dell' / all' / un' Italian
const ELISION = { fr: /(?<![\p{L}])(?:l|d|j|qu|n|c|s|m|t)['’](?=\p{L})/gu, it: /(?<![\p{L}])(?:l|d|dell|all|nell|sull|un|c)['’](?=\p{L})/gu };
// a non-Latin script decides the language by itself (none of them has reply templates: the reply is English)
const SCRIPTS = [['ar', /[؀-ۿ]/gu], ['he', /[֐-׿]/gu], ['ru', /[Ѐ-ӿ]/gu], ['el', /[Ͱ-Ͽ]/gu], ['hi', /[ऀ-ॿ]/gu],
  ['th', /[฀-๿]/gu], ['ko', /[가-힯ᄀ-ᇿ]/gu], ['ja', /[぀-ヿ]/gu], ['zh', /[一-鿿]/gu]];
/** The lead a language needs over the runner-up: at least 2 points, 1 point more than the runner-up, and 1.25 times its score. */
export const CLEAR_MARGIN = Object.freeze({ min: 2, lead: 1, ratio: 1.25 });

/**
 * { lang, detected, confident, confidence, scores }. `detected`: the best-scoring language (any the detector knows, e.g. 'sv');
 * `confident`: its score clearly beats the runner-up; `lang`: the reply language, which is `detected` only when it is confident and
 * has reply templates (en / es / fr / de / pt / it), else 'en'. `confidence`: the winner's share of the top two scores.
 */
export function detectLanguage(text) {
  const raw = String(text || '').normalize('NFC');
  const t = raw.toLowerCase().replace(/\bord-\d+\b/g, ' ');
  const scores = Object.fromEntries(ALL_LANGS.map(l => [l, 0]));
  // a non-Latin script
  const letters = (t.match(/\p{L}/gu) || []).length;
  if (letters) {
    const counts = SCRIPTS.map(([l, re]) => [l, (t.match(re) || []).length]);
    const kana = counts.find(c => c[0] === 'ja')[1];
    if (kana) counts.find(c => c[0] === 'ja')[1] += counts.find(c => c[0] === 'zh')[1];   // Japanese mixes kanji with kana
    const [sl, sn] = counts.sort((a, b) => b[1] - a[1])[0];
    if (sn / letters >= 0.5) return { lang: 'en', detected: sl, confident: true, confidence: 1, scores: { ...scores, [sl]: sn }, script: true };
  }
  for (const w of t.match(/\p{L}+/gu) || []) {
    for (const l of ALL_LANGS) if (STOPSETS[l].has(w)) scores[l] += 1;
    for (const [l, re] of Object.entries(STEMS)) if (re.test(w)) scores[l] += 1;
  }
  for (const ch of t) for (const l of LETTERS[ch] || []) scores[l] += 1.5;
  for (const [l, re] of Object.entries(ELISION)) scores[l] += (t.match(re) || []).length;
  const ranked = Object.entries(scores).sort((a, b) => b[1] - a[1]);
  const [[best, top], [, second]] = ranked;
  if (!top) return { lang: 'en', detected: 'en', confident: false, confidence: 0, scores };
  const confident = top >= CLEAR_MARGIN.min && top - second >= CLEAR_MARGIN.lead && top >= CLEAR_MARGIN.ratio * second;
  return { lang: confident && LANGS.includes(best) ? best : 'en', detected: best, confident, confidence: +(top / (top + second)).toFixed(3), scores };
}

/** The reply language for one turn: this turn's language when it is clear; a clear language without templates is English; an
 *  unclear turn keeps the conversation's language (`session`), else English. */
export function replyLanguage(text, session = null) {
  const d = detectLanguage(text);
  if (d.confident) return { ...d, lang: LANGS.includes(d.detected) ? d.detected : 'en', from: 'turn' };
  // an unclear turn whose best guess has no templates (a Swedish word or two) is not read as the session's language either
  if (d.scores[d.detected] && !LANGS.includes(d.detected) && d.detected !== 'en') return { ...d, lang: 'en', from: 'turn' };
  return { ...d, lang: LANGS.includes(session) ? session : 'en', from: LANGS.includes(session) ? 'session' : 'default' };
}

/** Detection with a model fallback for unsure cases. The model's answer is used only if it is a supported language. */
export async function detectLanguageWithModel(text, { chat = null, threshold = 0.6 } = {}) {
  const d = detectLanguage(text);
  // round 23: a clear result, or a clear language without templates, is final (the model is not asked to pick a template language)
  if (d.confident || !chat || (d.detected !== 'en' && !LANGS.includes(d.detected) && d.scores[d.detected])) return { ...d, by: 'rules' };
  try {
    const raw = await chat([{ role: 'system', content: `[task:detect-language] Which language is the customer's message written in? Answer JSON {"lang": one of ${LANGS.join(', ')}}.` }, { role: 'user', content: String(text).slice(0, 1000) }], { format: 'json', temperature: 0, label: 'support:language' });
    const lang = JSON.parse(String(raw).match(/\{[\s\S]*\}/)?.[0] || '{}').lang;
    // round 23: the model only settles a near tie the rules already lean on (it never picks a third language); else English
    if (LANGS.includes(lang) && (lang === 'en' || (lang === d.detected && d.scores[lang] > 0))) return { ...d, lang, by: 'model' };
  } catch (e) { console.error('[support] language model:', e.message); }
  return { ...d, by: 'rules' };
}

/** Put a question into the KB's language. Returns the original text if no model is given or the answer is unusable. */
export async function translateQuery(text, from, to, { chat = null } = {}) {
  if (!chat || from === to) return { text, translated: false };
  try {
    const raw = await chat([{ role: 'system', content: `[task:translate] Translate the customer's question from ${LANG_NAMES[from] || from} to ${LANG_NAMES[to] || to}. Keep order numbers and amounts exactly. Answer JSON {"text": "..."}.` }, { role: 'user', content: String(text).slice(0, 2000) }], { format: 'json', temperature: 0, label: 'support:translate' });
    const out = String(JSON.parse(String(raw).match(/\{[\s\S]*\}/)?.[0] || '{}').text || '').trim();
    if (out) return { text: out, translated: true };
  } catch (e) { console.error('[support] translate:', e.message); }
  return { text, translated: false };
}

/** Fixed replies in every supported language ({x} placeholders filled by say()). */
export const PHRASES = ({
  escalate: { en: "I can't find this in our help articles, so I'm passing your question to a person on our team.", es: 'No encuentro esto en nuestros artículos de ayuda, así que paso tu pregunta a una persona de nuestro equipo.', fr: "Je ne trouve pas cela dans nos articles d'aide, je transmets donc votre question à une personne de notre équipe.", de: 'Ich finde das nicht in unseren Hilfeartikeln und gebe Ihre Frage an eine Person aus unserem Team weiter.', pt: 'Não encontro isso nos nossos artigos de ajuda, por isso vou passar a sua pergunta a uma pessoa da nossa equipa.', it: 'Non trovo questa informazione nei nostri articoli di aiuto, quindi passo la tua domanda a una persona del nostro team.' },
  source: { en: 'Source', es: 'Fuente', fr: 'Source', de: 'Quelle', pt: 'Fonte', it: 'Fonte' },
  askOrder: { en: 'Could you tell me your order number (it looks like ORD-1234)?', es: '¿Me puedes decir tu número de pedido (tiene la forma ORD-1234)?', fr: 'Pouvez-vous me donner votre numéro de commande (de la forme ORD-1234) ?', de: 'Können Sie mir Ihre Bestellnummer nennen (sie sieht aus wie ORD-1234)?', pt: 'Pode dizer-me o número da sua encomenda (tem o formato ORD-1234)?', it: 'Puoi dirmi il numero del tuo ordine (ha la forma ORD-1234)?' },
  refunded: { en: 'Done: I refunded {amount} on order {order}. It goes back to your original payment method.', es: 'Listo: he reembolsado {amount} del pedido {order}. Vuelve a tu método de pago original.', fr: "C'est fait : j'ai remboursé {amount} sur la commande {order}. Le montant revient sur votre moyen de paiement d'origine.", de: 'Erledigt: Ich habe {amount} für die Bestellung {order} erstattet. Der Betrag geht an Ihre ursprüngliche Zahlungsmethode zurück.', pt: 'Feito: reembolsei {amount} da encomenda {order}. O valor volta ao seu método de pagamento original.', it: "Fatto: ho rimborsato {amount} sull'ordine {order}. Torna al tuo metodo di pagamento originale." },
  // round 20 follow-up: the customer never sees the gate's internal reason (it goes on the staff card and in the audit)
  needsApproval: { en: 'A team member will check this refund on order {order} and get back to you. Nothing has been refunded yet.', es: 'Una persona de nuestro equipo revisará este reembolso del pedido {order} y te responderá. Todavía no se ha reembolsado nada.', fr: "Un membre de notre équipe va vérifier ce remboursement de la commande {order} et reviendra vers vous. Rien n'a encore été remboursé.", de: 'Eine Person aus unserem Team prüft diese Erstattung für die Bestellung {order} und meldet sich bei Ihnen. Es wurde noch nichts erstattet.', pt: 'Uma pessoa da nossa equipa vai verificar este reembolso da encomenda {order} e responder-lhe. Ainda nada foi reembolsado.', it: "Una persona del nostro team controllerà questo rimborso dell'ordine {order} e ti risponderà. Non è stato ancora rimborsato nulla." },
  refused: { en: "I can't do that for order {order}: {why}.", es: 'No puedo hacer eso con el pedido {order}: {why}.', fr: 'Je ne peux pas faire cela pour la commande {order} : {why}.', de: 'Das kann ich für die Bestellung {order} nicht tun: {why}.', pt: 'Não posso fazer isso na encomenda {order}: {why}.', it: "Non posso farlo per l'ordine {order}: {why}." },
  cancelled: { en: 'Done: order {order} is cancelled and you will not be charged for it.', es: 'Listo: el pedido {order} está cancelado y no se te cobrará.', fr: "C'est fait : la commande {order} est annulée et ne vous sera pas facturée.", de: 'Erledigt: Die Bestellung {order} ist storniert und wird Ihnen nicht berechnet.', pt: 'Feito: a encomenda {order} foi cancelada e não lhe será cobrada.', it: "Fatto: l'ordine {order} è annullato e non ti verrà addebitato." },
  status: { en: 'Order {order} is {status}.', es: 'El pedido {order} está {status}.', fr: 'La commande {order} est {status}.', de: 'Die Bestellung {order} ist {status}.', pt: 'A encomenda {order} está {status}.', it: "L'ordine {order} è {status}." },
  human: { en: "I'm passing you to a person on our team now.", es: 'Te paso ahora con una persona de nuestro equipo.', fr: 'Je vous mets en relation avec une personne de notre équipe.', de: 'Ich verbinde Sie jetzt mit einer Person aus unserem Team.', pt: 'Vou passá-lo agora a uma pessoa da nossa equipa.', it: 'Ti passo ora a una persona del nostro team.' },
  notFound: { en: "I can't find order {order} on your account.", es: 'No encuentro el pedido {order} en tu cuenta.', fr: 'Je ne trouve pas la commande {order} sur votre compte.', de: 'Ich finde die Bestellung {order} nicht in Ihrem Konto.', pt: 'Não encontro a encomenda {order} na sua conta.', it: "Non trovo l'ordine {order} nel tuo account." },
  verify: { en: 'Before I can look at or change an order, I need to confirm it is yours. Please sign in to your account, or ask for a verification code by email, and then send the order number again.', es: 'Antes de consultar o cambiar un pedido, necesito confirmar que es tuyo. Inicia sesión en tu cuenta o pide un código de verificación por correo, y luego vuelve a enviar el número de pedido.', fr: "Avant de consulter ou de modifier une commande, je dois confirmer qu'elle est à vous. Connectez-vous à votre compte, ou demandez un code de vérification par e-mail, puis renvoyez le numéro de commande.", de: 'Bevor ich eine Bestellung ansehen oder ändern kann, muss ich bestätigen, dass sie Ihnen gehört. Bitte melden Sie sich in Ihrem Konto an oder fordern Sie einen Bestätigungscode per E-Mail an und senden Sie die Bestellnummer dann erneut.', pt: 'Antes de consultar ou alterar uma encomenda, preciso de confirmar que é sua. Inicie sessão na sua conta, ou peça um código de verificação por e-mail, e depois volte a enviar o número da encomenda.', it: "Prima di consultare o modificare un ordine devo verificare che sia tuo. Accedi al tuo account, oppure chiedi un codice di verifica via e-mail, e poi invia di nuovo il numero d'ordine." },
  // round 21 (rulings 1-3): one clarifying question, changes of mind, and a confirmation turn before a cancel
  askScopeItem: { en: 'Would you like a refund for the whole order ({total}) or just the {item} ({itemAmount})?', es: '¿Quieres el reembolso del pedido completo ({total}) o solo de {item} ({itemAmount})?', fr: 'Souhaitez-vous le remboursement de toute la commande ({total}) ou seulement de {item} ({itemAmount}) ?', de: 'Möchten Sie die ganze Bestellung ({total}) erstattet bekommen oder nur {item} ({itemAmount})?', pt: 'Quer o reembolso da encomenda inteira ({total}) ou só de {item} ({itemAmount})?', it: "Vuoi il rimborso dell'intero ordine ({total}) o solo di {item} ({itemAmount})?" },
  askScopeWhole: { en: 'Would you like a refund for the whole order {order} ({total}), or for part of it? Reply "the whole order", or tell me the amount.', es: '¿Quieres el reembolso del pedido completo {order} ({total}) o solo de una parte? Responde «el pedido completo» o dime el importe.', fr: 'Souhaitez-vous le remboursement de toute la commande {order} ({total}) ou d’une partie seulement ? Répondez « toute la commande » ou indiquez-moi le montant.', de: 'Möchten Sie die ganze Bestellung {order} ({total}) erstattet bekommen oder nur einen Teil? Antworten Sie „die ganze Bestellung“ oder nennen Sie mir den Betrag.', pt: 'Quer o reembolso da encomenda inteira {order} ({total}) ou só de uma parte? Responda «a encomenda inteira» ou diga-me o valor.', it: "Vuoi il rimborso dell'intero ordine {order} ({total}) o solo di una parte? Rispondi «l'ordine intero» oppure dimmi l'importo." },
  askConfirm: { en: 'Refund {amount} on order {order}? Reply yes to confirm.', es: '¿Reembolso {amount} del pedido {order}? Responde sí para confirmar.', fr: 'Rembourser {amount} sur la commande {order} ? Répondez oui pour confirmer.', de: '{amount} für die Bestellung {order} erstatten? Antworten Sie mit ja, um zu bestätigen.', pt: 'Reembolsar {amount} da encomenda {order}? Responda sim para confirmar.', it: "Rimborsare {amount} sull'ordine {order}? Rispondi sì per confermare." },
  askChanged: { en: 'Got it: {amount} instead of {previous}. Refund {amount} on order {order}? Reply yes to confirm.', es: 'Entendido: {amount} en lugar de {previous}. ¿Reembolso {amount} del pedido {order}? Responde sí para confirmar.', fr: 'Compris : {amount} au lieu de {previous}. Rembourser {amount} sur la commande {order} ? Répondez oui pour confirmer.', de: 'Verstanden: {amount} statt {previous}. {amount} für die Bestellung {order} erstatten? Antworten Sie mit ja, um zu bestätigen.', pt: 'Entendido: {amount} em vez de {previous}. Reembolsar {amount} da encomenda {order}? Responda sim para confirmar.', it: "Capito: {amount} invece di {previous}. Rimborsare {amount} sull'ordine {order}? Rispondi sì per confermare." },
  askAgain: { en: "Sorry, I didn't catch that. ", es: 'Perdona, no lo he entendido. ', fr: "Désolé, je n'ai pas bien compris. ", de: 'Entschuldigung, das habe ich nicht verstanden. ', pt: 'Desculpe, não percebi. ', it: 'Scusa, non ho capito. ' },
  refundWithdrawn: { en: "OK, I won't refund anything on order {order}. Nothing has been refunded.", es: 'De acuerdo, no reembolsaré nada del pedido {order}. No se ha reembolsado nada.', fr: "D'accord, je ne rembourse rien sur la commande {order}. Rien n'a été remboursé.", de: 'In Ordnung, ich erstatte nichts für die Bestellung {order}. Es wurde nichts erstattet.', pt: 'Está bem, não vou reembolsar nada da encomenda {order}. Nada foi reembolsado.', it: "Va bene, non rimborso nulla sull'ordine {order}. Non è stato rimborsato nulla." },
  cardChanged: { en: 'I have updated your refund request on order {order} to {amount}{was}. A team member will check it and get back to you. Nothing has been refunded yet.', es: 'He actualizado tu solicitud de reembolso del pedido {order} a {amount}{was}. Una persona de nuestro equipo la revisará y te responderá. Todavía no se ha reembolsado nada.', fr: "J'ai mis à jour votre demande de remboursement de la commande {order} : {amount}{was}. Un membre de notre équipe va la vérifier et reviendra vers vous. Rien n'a encore été remboursé.", de: 'Ich habe Ihre Erstattungsanfrage für die Bestellung {order} auf {amount} geändert{was}. Eine Person aus unserem Team prüft sie und meldet sich bei Ihnen. Es wurde noch nichts erstattet.', pt: 'Atualizei o seu pedido de reembolso da encomenda {order} para {amount}{was}. Uma pessoa da nossa equipa vai verificá-lo e responder-lhe. Ainda nada foi reembolsado.', it: "Ho aggiornato la tua richiesta di rimborso dell'ordine {order} a {amount}{was}. Una persona del nostro team la controllerà e ti risponderà. Non è stato ancora rimborsato nulla." },
  cardWithdrawn: { en: 'I have withdrawn your refund request on order {order}, so nobody will act on it. Nothing has been refunded.', es: 'He retirado tu solicitud de reembolso del pedido {order}, así que nadie la tramitará. No se ha reembolsado nada.', fr: "J'ai retiré votre demande de remboursement de la commande {order} : personne ne la traitera. Rien n'a été remboursé.", de: 'Ich habe Ihre Erstattungsanfrage für die Bestellung {order} zurückgezogen; niemand wird sie bearbeiten. Es wurde nichts erstattet.', pt: 'Retirei o seu pedido de reembolso da encomenda {order}, por isso ninguém o vai tratar. Nada foi reembolsado.', it: "Ho ritirato la tua richiesta di rimborso dell'ordine {order}, quindi nessuno la gestirà. Non è stato rimborsato nulla." },
  stillWaiting: { en: 'Your refund request on order {order} is with a team member, who will get back to you. Nothing has been refunded yet.', es: 'Tu solicitud de reembolso del pedido {order} está con una persona de nuestro equipo, que te responderá. Todavía no se ha reembolsado nada.', fr: "Votre demande de remboursement de la commande {order} est entre les mains d'un membre de notre équipe, qui reviendra vers vous. Rien n'a encore été remboursé.", de: 'Ihre Erstattungsanfrage für die Bestellung {order} liegt bei einer Person aus unserem Team, die sich bei Ihnen meldet. Es wurde noch nichts erstattet.', pt: 'O seu pedido de reembolso da encomenda {order} está com uma pessoa da nossa equipa, que lhe vai responder. Ainda nada foi reembolsado.', it: "La tua richiesta di rimborso dell'ordine {order} è in mano a una persona del nostro team, che ti risponderà. Non è stato ancora rimborsato nulla." },
  confirmCancel: { en: 'Cancel order {order}? Reply yes to confirm.', es: '¿Cancelo el pedido {order}? Responde sí para confirmar.', fr: 'Annuler la commande {order} ? Répondez oui pour confirmer.', de: 'Die Bestellung {order} stornieren? Antworten Sie mit ja, um zu bestätigen.', pt: 'Cancelar a encomenda {order}? Responda sim para confirmar.', it: "Annullare l'ordine {order}? Rispondi sì per confermare." },
  cancelKept: { en: "OK, I won't cancel order {order}. Nothing has changed.", es: 'De acuerdo, no cancelaré el pedido {order}. No ha cambiado nada.', fr: "D'accord, je n'annule pas la commande {order}. Rien n'a changé.", de: 'In Ordnung, ich storniere die Bestellung {order} nicht. Es hat sich nichts geändert.', pt: 'Está bem, não vou cancelar a encomenda {order}. Nada mudou.', it: "Va bene, non annullo l'ordine {order}. Non è cambiato nulla." },
  alreadyCancelled: { en: 'Order {order} is already cancelled, so I cannot undo that here. Would you like me to ask a team member to see whether it can be reinstated? Reply yes.', es: 'El pedido {order} ya está cancelado, así que no puedo deshacerlo aquí. ¿Quieres que pida a una persona de nuestro equipo que vea si se puede restablecer? Responde sí.', fr: "La commande {order} est déjà annulée, je ne peux donc pas revenir en arrière ici. Voulez-vous que je demande à un membre de notre équipe de voir si elle peut être rétablie ? Répondez oui.", de: 'Die Bestellung {order} ist bereits storniert; das kann ich hier nicht rückgängig machen. Soll ich eine Person aus unserem Team bitten zu prüfen, ob sie wiederhergestellt werden kann? Antworten Sie mit ja.', pt: 'A encomenda {order} já está cancelada, por isso não consigo desfazer isso aqui. Quer que peça a uma pessoa da nossa equipa para ver se pode ser reposta? Responda sim.', it: "L'ordine {order} è già annullato, quindi qui non posso annullare l'operazione. Vuoi che chieda a una persona del nostro team di verificare se può essere ripristinato? Rispondi sì." },
  reinstateAsked: { en: 'I have asked a team member to see whether order {order} can be reinstated. They will get back to you.', es: 'He pedido a una persona de nuestro equipo que vea si el pedido {order} se puede restablecer. Te responderá.', fr: "J'ai demandé à un membre de notre équipe de voir si la commande {order} peut être rétablie. Il reviendra vers vous.", de: 'Ich habe eine Person aus unserem Team gebeten zu prüfen, ob die Bestellung {order} wiederhergestellt werden kann. Sie meldet sich bei Ihnen.', pt: 'Pedi a uma pessoa da nossa equipa para ver se a encomenda {order} pode ser reposta. Vai responder-lhe.', it: "Ho chiesto a una persona del nostro team di verificare se l'ordine {order} può essere ripristinato. Ti risponderà." },
  // round 21 follow-up (gap T3): one message that names several orders is answered for each of them
  heldMany: { en: 'A team member will check the refund on each of orders {orders} and get back to you. Nothing has been refunded yet.', es: 'Una persona de nuestro equipo revisará el reembolso de cada uno de los pedidos {orders} y te responderá. Todavía no se ha reembolsado nada.', fr: 'Un membre de notre équipe va vérifier le remboursement de chacune des commandes {orders} et reviendra vers vous. Rien n’a encore été remboursé.', de: 'Eine Person aus unserem Team prüft die Erstattung für jede der Bestellungen {orders} und meldet sich bei Ihnen. Es wurde noch nichts erstattet.', pt: 'Uma pessoa da nossa equipa vai verificar o reembolso de cada uma das encomendas {orders} e responder-lhe. Ainda nada foi reembolsado.', it: 'Una persona del nostro team controllerà il rimborso di ciascuno degli ordini {orders} e ti risponderà. Non è stato ancora rimborsato nulla.' },
  heldManyCancel: { en: 'A team member will check the cancellation of each of orders {orders} and get back to you. Nothing has been cancelled yet.', es: 'Una persona de nuestro equipo revisará la cancelación de cada uno de los pedidos {orders} y te responderá. Todavía no se ha cancelado nada.', fr: 'Un membre de notre équipe va vérifier l’annulation de chacune des commandes {orders} et reviendra vers vous. Rien n’a encore été annulé.', de: 'Eine Person aus unserem Team prüft die Stornierung jeder der Bestellungen {orders} und meldet sich bei Ihnen. Es wurde noch nichts storniert.', pt: 'Uma pessoa da nossa equipa vai verificar o cancelamento de cada uma das encomendas {orders} e responder-lhe. Ainda nada foi cancelado.', it: "Una persona del nostro team controllerà l'annullamento di ciascuno degli ordini {orders} e ti risponderà. Non è stato ancora annullato nulla." },
  notFoundMany: { en: "I can't find order {orders} on your account.", es: 'No encuentro el pedido {orders} en tu cuenta.', fr: 'Je ne trouve pas la commande {orders} sur votre compte.', de: 'Ich finde die Bestellung {orders} nicht in Ihrem Konto.', pt: 'Não encontro a encomenda {orders} na sua conta.', it: "Non trovo l'ordine {orders} nel tuo account." },
  cardWithdrawnMany: { en: 'I have withdrawn your requests on orders {orders}, so nobody will act on them. Nothing has been refunded or cancelled.', es: 'He retirado tus solicitudes de los pedidos {orders}, así que nadie las tramitará. No se ha reembolsado ni cancelado nada.', fr: 'J’ai retiré vos demandes pour les commandes {orders} : personne ne les traitera. Rien n’a été remboursé ni annulé.', de: 'Ich habe Ihre Anfragen für die Bestellungen {orders} zurückgezogen; niemand wird sie bearbeiten. Es wurde nichts erstattet oder storniert.', pt: 'Retirei os seus pedidos das encomendas {orders}, por isso ninguém os vai tratar. Nada foi reembolsado nem cancelado.', it: 'Ho ritirato le tue richieste per gli ordini {orders}, quindi nessuno le gestirà. Non è stato rimborsato né annullato nulla.' },
  stillWaitingMany: { en: 'Your requests on orders {orders} are with a team member, who will get back to you.', es: 'Tus solicitudes de los pedidos {orders} están con una persona de nuestro equipo, que te responderá.', fr: 'Vos demandes pour les commandes {orders} sont entre les mains d’un membre de notre équipe, qui reviendra vers vous.', de: 'Ihre Anfragen für die Bestellungen {orders} liegen bei einer Person aus unserem Team, die sich bei Ihnen meldet.', pt: 'Os seus pedidos das encomendas {orders} estão com uma pessoa da nossa equipa, que lhe vai responder.', it: 'Le tue richieste per gli ordini {orders} sono in mano a una persona del nostro team, che ti risponderà.' },
  isCancelled: { en: 'Order {order} is already cancelled.', es: 'El pedido {order} ya está cancelado.', fr: 'La commande {order} est déjà annulée.', de: 'Die Bestellung {order} ist bereits storniert.', pt: 'A encomenda {order} já está cancelada.', it: "L'ordine {order} è già annullato." },
  sorry: { en: "I'm sorry about the trouble. ", es: 'Siento mucho las molestias. ', fr: 'Je suis désolé pour ce désagrément. ', de: 'Das tut mir leid. ', pt: 'Lamento muito o incómodo. ', it: 'Mi dispiace per il disagio. ' },
});

// Round 23 (ruling 4): pieces of a reply that are words, not data. A var given as a string or a number is data (an order number, an
// amount) and goes in as it is. A var given as a piece is translated with the reply: { t: '<PHRASES key>', vars } or a literal
// { en, es, ... }. When the reply's language lacks the template or any piece, the WHOLE reply is rendered in English: a reply is
// never a mix ("…del pedido ORD-7023 a $15.00 instead of an amount a person must check").
Object.assign(PHRASES, {
  wholeOrder: { en: 'the whole order', es: 'el pedido completo', fr: 'toute la commande', de: 'die ganze Bestellung', pt: 'a encomenda inteira', it: "l'intero ordine" },
  wholeOrderAmount: { en: 'the whole order ({amount})', es: 'el pedido completo ({amount})', fr: 'toute la commande ({amount})', de: 'die ganze Bestellung ({amount})', pt: 'a encomenda inteira ({amount})', it: "l'intero ordine ({amount})" },
  unclearAmount: { en: 'an amount a person must check', es: 'un importe que debe revisar una persona', fr: 'un montant qu’une personne doit vérifier', de: 'einen Betrag, den eine Person prüfen muss', pt: 'um valor que uma pessoa tem de verificar', it: 'un importo che deve verificare una persona' },
  foreignAmount: { en: "{amount} ({currency}, not the order's {orderCurrency})", es: '{amount} ({currency}, no la moneda del pedido: {orderCurrency})', fr: '{amount} ({currency}, pas la devise de la commande : {orderCurrency})', de: '{amount} ({currency}, nicht die Währung der Bestellung: {orderCurrency})', pt: '{amount} ({currency}, não a moeda da encomenda: {orderCurrency})', it: "{amount} ({currency}, non la valuta dell'ordine: {orderCurrency})" },
  insteadOf: { en: ' instead of {x}', es: ' en lugar de {x}', fr: ' au lieu de {x}', de: ' statt {x}', pt: ' em vez de {x}', it: ' invece di {x}' },
  notApprovedWhy: { en: 'a team member reviewed it and did not approve it', es: 'una persona de nuestro equipo lo revisó y no lo aprobó', fr: "un membre de notre équipe l'a examiné et ne l'a pas approuvé", de: 'eine Person aus unserem Team hat sie geprüft und nicht genehmigt', pt: 'uma pessoa da nossa equipa analisou-o e não o aprovou', it: 'una persona del nostro team lo ha esaminato e non lo ha approvato' },
  status_delivered: { en: 'delivered', es: 'entregado', fr: 'livrée', de: 'zugestellt', pt: 'entregue', it: 'consegnato' },
  status_shipped: { en: 'shipped', es: 'enviado', fr: 'expédiée', de: 'versandt', pt: 'enviada', it: 'spedito' },
  status_processing: { en: 'processing', es: 'en preparación', fr: 'en préparation', de: 'in Bearbeitung', pt: 'em preparação', it: 'in preparazione' },
  status_pending: { en: 'pending', es: 'pendiente de tramitar', fr: 'en attente de traitement', de: 'noch nicht bearbeitet', pt: 'a aguardar processamento', it: 'in attesa di elaborazione' },
  status_cancelled: { en: 'cancelled', es: 'cancelado', fr: 'annulée', de: 'storniert', pt: 'cancelada', it: 'annullato' },
  status_refunded: { en: 'refunded', es: 'reembolsado', fr: 'remboursée', de: 'erstattet', pt: 'reembolsada', it: 'rimborsato' },
  status_in_transit: { en: 'in transit', es: 'en camino', fr: 'en cours de livraison', de: 'unterwegs', pt: 'a caminho', it: 'in viaggio' },
  // round 23 (ruling 3): attachments are sealed and kept; the customer is told plainly when one could not be processed
  attachmentsReceived: { en: 'I have received your attachment and passed it to a team member.', es: 'He recibido tu archivo adjunto y se lo he pasado a una persona de nuestro equipo.', fr: "J'ai bien reçu votre pièce jointe et je l'ai transmise à un membre de notre équipe.", de: 'Ich habe Ihren Anhang erhalten und an eine Person aus unserem Team weitergegeben.', pt: 'Recebi o seu anexo e passei-o a uma pessoa da nossa equipa.', it: 'Ho ricevuto il tuo allegato e l’ho passato a una persona del nostro team.' },
  // round 24 (ruling 3): a "yes" after a refused request on an order is passed to a person with that order named
  followUpPassed: { en: 'I have passed order {order} to a team member, who will get back to you about what can be done.', es: 'He pasado el pedido {order} a una persona de nuestro equipo, que te dirá qué se puede hacer.', fr: "J'ai transmis la commande {order} à un membre de notre équipe, qui reviendra vers vous sur ce qui est possible.", de: 'Ich habe die Bestellung {order} an eine Person aus unserem Team weitergegeben, die sich bei Ihnen meldet, was möglich ist.', pt: 'Passei a encomenda {order} a uma pessoa da nossa equipa, que lhe dirá o que é possível fazer.', it: "Ho passato l'ordine {order} a una persona del nostro team, che ti dirà cosa si può fare." },
  attachmentFailed: { en: "Your attachment couldn't be processed, so a team member will ask you for it another way.", es: 'Tu archivo adjunto no se ha podido procesar, así que una persona de nuestro equipo te lo pedirá de otra forma.', fr: "Votre pièce jointe n'a pas pu être traitée : un membre de notre équipe vous la demandera autrement.", de: 'Ihr Anhang konnte nicht verarbeitet werden; eine Person aus unserem Team fragt Sie auf anderem Weg danach.', pt: 'Não foi possível processar o seu anexo, por isso uma pessoa da nossa equipa vai pedi-lo de outra forma.', it: 'Non è stato possibile elaborare il tuo allegato, quindi una persona del nostro team te lo chiederà in un altro modo.' },
});
Object.freeze(PHRASES);
const STATUS_KEYS = { delivered: 'status_delivered', shipped: 'status_shipped', processing: 'status_processing', pending: 'status_pending', cancelled: 'status_cancelled', canceled: 'status_cancelled', refunded: 'status_refunded', 'in transit': 'status_in_transit', in_transit: 'status_in_transit' };
/** An order status as a translatable piece (an unknown status is an English-only piece: its reply is English). */
export const statusPiece = status => { const k = STATUS_KEYS[String(status ?? '').trim().toLowerCase()]; return k ? { t: k } : { en: String(status ?? '') }; };
/** A piece of English words with no translation (a policy reason): a reply that carries one is English. */
export const englishPiece = text => ({ en: String(text ?? '') });
const isPiece = v => v != null && typeof v === 'object';
/** A template (or piece) in `lang`, or null when the template or any piece in it has no translation for `lang`. */
export function render(key, lang = 'en', vars = {}) {
  const t = typeof key === 'string' ? PHRASES[key]?.[lang] : key?.t ? PHRASES[key.t]?.[lang] : key?.[lang];
  if (t == null) return null;
  const v = typeof key === 'string' ? vars : (key?.vars || {});
  let missing = false;
  const out = t.replace(/\{(\w+)\}/g, (_, k) => {
    const x = v?.[k];
    if (x == null) return `{${k}}`;
    if (!isPiece(x)) return String(x);
    const r = render(x, lang);
    if (r == null) { missing = true; return ''; }
    return r;
  });
  return missing ? null : out;
}
export function say(key, lang = 'en', vars = {}) {
  return render(key, lang, vars) ?? render(key, 'en', vars) ?? String(key);
}
/** Whether `say(key, lang, vars)` would be in `lang` (false: it falls back to English). */
export const canSay = (key, lang, vars = {}) => render(key, lang, vars) != null;
