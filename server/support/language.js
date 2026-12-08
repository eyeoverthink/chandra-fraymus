/**
 * Customer language (R1-12), no new dependencies. detectLanguage() scores stop words and letters that only some
 * languages use, for en / es / fr / de / pt / it; when it is unsure and a model is supplied, the model is asked once
 * (JSON) and its answer is accepted only if it names one of these languages. translateQuery() asks the model to put a
 * question into the knowledge base's language (JSON, checked to be non-empty); support replies that are not model
 * text (escalations, refusals, action results) come from the fixed PHRASES table below, in every language.
 */
export const LANG_NAMES = Object.freeze({ en: 'English', es: 'Spanish', fr: 'French', de: 'German', pt: 'Portuguese', it: 'Italian' });
export const LANGS = Object.freeze(Object.keys(LANG_NAMES));

const STOP = {
  en: 'the and is are was to of for my your you it this that what how can with do does i me order have has not please when where which',
  es: 'el la los las de que y en un una es mi por para con no se su lo como cuánto cuando puedo pedido qué está tengo quiero hola gracias',
  fr: 'le la les de des et est un une mon ma mes vos votre vous elles pour avec ne pas que qui je vous commande combien quand puis est-ce bonjour merci',
  de: 'der die das und ist ein eine mein meine ihre ihr wird viel viele für mit nicht ich sie wie wann kann bestellung ich habe bitte danke hallo zu auf',
  pt: 'o a os as de que e em um uma é meu minha pela pelo dos das ao para com não se como quanto quando posso pedido tenho quero olá obrigado você',
  it: 'il lo la gli le di che e è un una mio mia per i sul ci vostre vostro da con non come quanto quando posso ordine ho voglio ciao grazie sono',
};
const STOPSETS = Object.fromEntries(Object.entries(STOP).map(([k, v]) => [k, new Set(v.split(' '))]));
const MARKS = { es: /[ñ¿¡]/g, fr: /[çœèêë]|\b(?:l|d|j|qu|n)'/g, de: /[äöüß]/g, pt: /[ãõ]|ção|ções/g, it: /\b(?:perché|più|già)\b|\b[a-z]+zione\b/g };

/** { lang, confidence 0–1, scores } — confidence is the winner's share of the top two scores. */
export function detectLanguage(text) {
  const t = String(text || '').toLowerCase();
  const words = t.match(/[\p{L}'-]+/gu) || [];
  const scores = Object.fromEntries(LANGS.map(l => [l, 0]));
  for (const w of words) for (const l of LANGS) if (STOPSETS[l].has(w)) scores[l] += 1;
  for (const [l, re] of Object.entries(MARKS)) scores[l] += 1.5 * ((t.match(re) || []).length);
  const ranked = Object.entries(scores).sort((a, b) => b[1] - a[1]);
  const [best, second] = ranked;
  if (!best[1]) return { lang: 'en', confidence: 0, scores };
  return { lang: best[0], confidence: +(best[1] / (best[1] + (second?.[1] || 0))).toFixed(3), scores };
}

/** Detection with a model fallback for unsure cases. The model's answer is used only if it is a supported language. */
export async function detectLanguageWithModel(text, { chat = null, threshold = 0.6 } = {}) {
  const d = detectLanguage(text);
  if (d.confidence >= threshold || !chat) return { ...d, by: 'rules' };
  try {
    const raw = await chat([{ role: 'system', content: `[task:detect-language] Which language is the customer's message written in? Answer JSON {"lang": one of ${LANGS.join(', ')}}.` }, { role: 'user', content: String(text).slice(0, 1000) }], { format: 'json', temperature: 0, label: 'support:language' });
    const lang = JSON.parse(String(raw).match(/\{[\s\S]*\}/)?.[0] || '{}').lang;
    if (LANGS.includes(lang)) return { lang, confidence: d.confidence, scores: d.scores, by: 'model' };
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
export const PHRASES = Object.freeze({
  escalate: { en: "I can't find this in our help articles, so I'm passing your question to a person on our team.", es: 'No encuentro esto en nuestros artículos de ayuda, así que paso tu pregunta a una persona de nuestro equipo.', fr: "Je ne trouve pas cela dans nos articles d'aide, je transmets donc votre question à une personne de notre équipe.", de: 'Ich finde das nicht in unseren Hilfeartikeln und gebe Ihre Frage an eine Person aus unserem Team weiter.', pt: 'Não encontro isso nos nossos artigos de ajuda, por isso vou passar a sua pergunta a uma pessoa da nossa equipa.', it: 'Non trovo questa informazione nei nostri articoli di aiuto, quindi passo la tua domanda a una persona del nostro team.' },
  source: { en: 'Source', es: 'Fuente', fr: 'Source', de: 'Quelle', pt: 'Fonte', it: 'Fonte' },
  askOrder: { en: 'Could you tell me your order number (it looks like ORD-1234)?', es: '¿Me puedes decir tu número de pedido (tiene la forma ORD-1234)?', fr: 'Pouvez-vous me donner votre numéro de commande (de la forme ORD-1234) ?', de: 'Können Sie mir Ihre Bestellnummer nennen (sie sieht aus wie ORD-1234)?', pt: 'Pode dizer-me o número da sua encomenda (tem o formato ORD-1234)?', it: 'Puoi dirmi il numero del tuo ordine (ha la forma ORD-1234)?' },
  refunded: { en: 'Done: I refunded {amount} on order {order}. It goes back to your original payment method.', es: 'Listo: he reembolsado {amount} del pedido {order}. Vuelve a tu método de pago original.', fr: "C'est fait : j'ai remboursé {amount} sur la commande {order}. Le montant revient sur votre moyen de paiement d'origine.", de: 'Erledigt: Ich habe {amount} für die Bestellung {order} erstattet. Der Betrag geht an Ihre ursprüngliche Zahlungsmethode zurück.', pt: 'Feito: reembolsei {amount} da encomenda {order}. O valor volta ao seu método de pagamento original.', it: "Fatto: ho rimborsato {amount} sull'ordine {order}. Torna al tuo metodo di pagamento originale." },
  needsApproval: { en: 'This refund on order {order} needs a person on our team to approve it ({why}). I have passed it on; nothing has been refunded yet.', es: 'Este reembolso del pedido {order} necesita la aprobación de una persona de nuestro equipo ({why}). Lo he pasado; todavía no se ha reembolsado nada.', fr: "Ce remboursement de la commande {order} doit être approuvé par une personne de notre équipe ({why}). Je l'ai transmis ; rien n'a encore été remboursé.", de: 'Diese Erstattung für die Bestellung {order} muss von einer Person aus unserem Team genehmigt werden ({why}). Ich habe sie weitergegeben; es wurde noch nichts erstattet.', pt: 'Este reembolso da encomenda {order} precisa da aprovação de uma pessoa da nossa equipa ({why}). Já o passei; ainda nada foi reembolsado.', it: "Questo rimborso dell'ordine {order} deve essere approvato da una persona del nostro team ({why}). L'ho inoltrato; non è stato ancora rimborsato nulla." },
  refused: { en: "I can't do that for order {order}: {why}.", es: 'No puedo hacer eso con el pedido {order}: {why}.', fr: 'Je ne peux pas faire cela pour la commande {order} : {why}.', de: 'Das kann ich für die Bestellung {order} nicht tun: {why}.', pt: 'Não posso fazer isso na encomenda {order}: {why}.', it: "Non posso farlo per l'ordine {order}: {why}." },
  cancelled: { en: 'Done: order {order} is cancelled and you will not be charged for it.', es: 'Listo: el pedido {order} está cancelado y no se te cobrará.', fr: "C'est fait : la commande {order} est annulée et ne vous sera pas facturée.", de: 'Erledigt: Die Bestellung {order} ist storniert und wird Ihnen nicht berechnet.', pt: 'Feito: a encomenda {order} foi cancelada e não lhe será cobrada.', it: "Fatto: l'ordine {order} è annullato e non ti verrà addebitato." },
  status: { en: 'Order {order} is {status}.', es: 'El pedido {order} está {status}.', fr: 'La commande {order} est {status}.', de: 'Die Bestellung {order} ist {status}.', pt: 'A encomenda {order} está {status}.', it: "L'ordine {order} è {status}." },
  human: { en: "I'm passing you to a person on our team now.", es: 'Te paso ahora con una persona de nuestro equipo.', fr: 'Je vous mets en relation avec une personne de notre équipe.', de: 'Ich verbinde Sie jetzt mit einer Person aus unserem Team.', pt: 'Vou passá-lo agora a uma pessoa da nossa equipa.', it: 'Ti passo ora a una persona del nostro team.' },
  notFound: { en: "I can't find order {order} on your account.", es: 'No encuentro el pedido {order} en tu cuenta.', fr: 'Je ne trouve pas la commande {order} sur votre compte.', de: 'Ich finde die Bestellung {order} nicht in Ihrem Konto.', pt: 'Não encontro a encomenda {order} na sua conta.', it: "Non trovo l'ordine {order} nel tuo account." },
  verify: { en: 'Before I can look at or change an order, I need to confirm it is yours. Please sign in to your account, or ask for a verification code by email, and then send the order number again.', es: 'Antes de consultar o cambiar un pedido, necesito confirmar que es tuyo. Inicia sesión en tu cuenta o pide un código de verificación por correo, y luego vuelve a enviar el número de pedido.', fr: "Avant de consulter ou de modifier une commande, je dois confirmer qu'elle est à vous. Connectez-vous à votre compte, ou demandez un code de vérification par e-mail, puis renvoyez le numéro de commande.", de: 'Bevor ich eine Bestellung ansehen oder ändern kann, muss ich bestätigen, dass sie Ihnen gehört. Bitte melden Sie sich in Ihrem Konto an oder fordern Sie einen Bestätigungscode per E-Mail an und senden Sie die Bestellnummer dann erneut.', pt: 'Antes de consultar ou alterar uma encomenda, preciso de confirmar que é sua. Inicie sessão na sua conta, ou peça um código de verificação por e-mail, e depois volte a enviar o número da encomenda.', it: "Prima di consultare o modificare un ordine devo verificare che sia tuo. Accedi al tuo account, oppure chiedi un codice di verifica via e-mail, e poi invia di nuovo il numero d'ordine." },
  sorry: { en: "I'm sorry about the trouble. ", es: 'Siento mucho las molestias. ', fr: 'Je suis désolé pour ce désagrément. ', de: 'Das tut mir leid. ', pt: 'Lamento muito o incómodo. ', it: 'Mi dispiace per il disagio. ' },
});

export function say(key, lang = 'en', vars = {}) {
  const t = PHRASES[key]?.[lang] ?? PHRASES[key]?.en ?? key;
  return t.replace(/\{(\w+)\}/g, (_, k) => (vars[k] == null ? `{${k}}` : String(vars[k])));
}
