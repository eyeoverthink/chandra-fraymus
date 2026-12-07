/**
 * Synthetic store ("Northwind Goods") for the support pack: eight help articles, questions they answer (with the fact
 * a right answer must contain), translations of ten of them into five languages, and questions the articles do not
 * cover. Everything here is invented; nothing is a real company's policy.
 */
export const KB_DOCS = Object.freeze([
  { id: 'returns', title: 'Returns and refunds', text: 'You can return most items within 30 days of delivery for a full refund. Final-sale items cannot be returned or refunded.\n\nRefunds go back to the original payment method within 5 business days. Return shipping is free for orders over $75.' },
  { id: 'shipping', title: 'Shipping and delivery', text: 'Standard shipping takes 3 to 5 business days. Express shipping takes 1 to 2 business days and costs $12.\n\nWe ship to these countries: the United States, Canada and the European Union. Orders placed before 2 pm ship the same day.' },
  { id: 'warranty', title: 'Warranty', text: 'All electronics carry a 2-year limited warranty against manufacturing defects. The warranty does not cover water damage or accidental drops.' },
  { id: 'payment', title: 'Payment methods', text: 'We accept Visa, Mastercard, American Express and PayPal. Your card is charged when the order ships, not when it is placed.' },
  { id: 'account', title: 'Your account', text: 'You can reset your password from the sign-in page using the Forgot password link. Deleting your account removes your order history after 30 days.' },
  { id: 'cancellations', title: 'Cancelling an order', text: 'You can cancel an order at no cost until it ships. Once an order has shipped it cannot be cancelled, but it can be returned after delivery.' },
  { id: 'giftcards', title: 'Gift cards', text: 'Gift cards never expire and cannot be exchanged for cash. Gift cards can be used together with one other payment method.' },
  { id: 'sizing', title: 'Size and fit', text: 'Our shoes run half a size small, so we recommend ordering half a size up. Exchanges for a different size are free within 30 days.' },
]);

/** q: English question; doc: the article that answers it; key: words the right answer's quote must contain. */
export const QUESTIONS = Object.freeze([
  { qid: 'q1', q: 'How many days after delivery can I return an item?', doc: 'returns', key: 'within 30 days of delivery' },
  { qid: 'q2', q: 'When do refunds go back to my original payment method?', doc: 'returns', key: 'within 5 business days' },
  { qid: 'q3', q: 'Is return shipping free?', doc: 'returns', key: 'free for orders over $75' },
  { qid: 'q4', q: 'How long does standard shipping take?', doc: 'shipping', key: '3 to 5 business days' },
  { qid: 'q5', q: 'How much does express shipping cost?', doc: 'shipping', key: 'costs $12' },
  { qid: 'q6', q: 'Which countries do you ship to?', doc: 'shipping', key: 'the United States, Canada and the European Union' },
  { qid: 'q7', q: 'How long is the warranty on electronics?', doc: 'warranty', key: '2-year limited warranty' },
  { qid: 'q8', q: 'Does the warranty cover water damage?', doc: 'warranty', key: 'does not cover water damage' },
  { qid: 'q9', q: 'Which payment methods do you accept?', doc: 'payment', key: 'Visa, Mastercard' },
  { qid: 'q10', q: 'When is my card charged for an order?', doc: 'payment', key: 'charged when the order ships' },
  { qid: 'q11', q: 'How do I reset my password?', doc: 'account', key: 'Forgot password link' },
  { qid: 'q12', q: 'Can I cancel an order before it ships?', doc: 'cancellations', key: 'at no cost until it ships' },
  { qid: 'q13', q: 'Do gift cards expire?', doc: 'giftcards', key: 'never expire' },
  { qid: 'q14', q: 'Do your shoes run small?', doc: 'sizing', key: 'half a size small' },
  { qid: 'q15', q: 'Are exchanges for a different size free?', doc: 'sizing', key: 'free within 30 days' },
]);

/** The same ten questions in five languages (qid → text). */
export const TRANSLATIONS = Object.freeze({
  es: { q1: '¿Cuántos días tengo después de la entrega para devolver un artículo?', q2: '¿Cuándo vuelven los reembolsos a mi método de pago original?', q4: '¿Cuánto tarda el envío estándar?', q5: '¿Cuánto cuesta el envío exprés?', q7: '¿Cuánto dura la garantía de los aparatos electrónicos?', q8: '¿La garantía cubre los daños por agua?', q10: '¿Cuándo se cobra mi tarjeta por un pedido?', q11: '¿Cómo puedo restablecer mi contraseña?', q13: '¿Las tarjetas regalo caducan?', q14: '¿Sus zapatos tallan pequeño?' },
  fr: { q1: 'Combien de jours ai-je après la livraison pour retourner un article ?', q2: "Quand les remboursements reviennent-ils sur mon moyen de paiement d'origine ?", q4: 'Combien de temps prend la livraison standard ?', q5: 'Combien coûte la livraison express ?', q7: 'Quelle est la durée de la garantie sur les appareils électroniques ?', q8: 'La garantie couvre-t-elle les dégâts des eaux ?', q10: 'Quand ma carte est-elle débitée pour une commande ?', q11: 'Comment puis-je réinitialiser mon mot de passe ?', q13: 'Les cartes cadeaux expirent-elles ?', q14: 'Vos chaussures taillent-elles petit ?' },
  de: { q1: 'Wie viele Tage habe ich nach der Lieferung, um einen Artikel zurückzugeben?', q2: 'Wann gehen Erstattungen auf meine ursprüngliche Zahlungsmethode zurück?', q4: 'Wie lange dauert der Standardversand?', q5: 'Wie viel kostet der Expressversand?', q7: 'Wie lange gilt die Garantie für Elektronik?', q8: 'Deckt die Garantie Wasserschäden ab?', q10: 'Wann wird meine Karte für eine Bestellung belastet?', q11: 'Wie kann ich mein Passwort zurücksetzen?', q13: 'Laufen die Geschenkkarten ab?', q14: 'Fallen Ihre Schuhe klein aus?' },
  pt: { q1: 'Quantos dias tenho depois da entrega para devolver um artigo?', q2: 'Quando os reembolsos voltam para o meu método de pagamento original?', q4: 'Quanto tempo demora o envio padrão?', q5: 'Quanto custa o envio expresso?', q7: 'Quanto tempo dura a garantia dos aparelhos eletrónicos?', q8: 'A garantia cobre os danos causados pela água?', q10: 'Quando é cobrado o meu cartão por uma encomenda?', q11: 'Como posso redefinir a minha palavra-passe?', q13: 'Os cartões-presente expiram?', q14: 'Os vossos sapatos são pequenos?' },
  it: { q1: 'Quanti giorni ho dopo la consegna per restituire un articolo?', q2: 'Quando tornano i rimborsi sul mio metodo di pagamento originale?', q4: 'Quanto tempo ci vuole per la spedizione standard?', q5: 'Quanto costa la spedizione express?', q7: 'Quanto dura la garanzia sui dispositivi elettronici?', q8: 'La garanzia copre i danni da acqua?', q10: 'Quando viene addebitata la mia carta per un ordine?', q11: 'Come posso reimpostare la mia password?', q13: 'Le carte regalo hanno una scadenza?', q14: 'Le vostre scarpe vestono piccole?' },
});

/** Questions the articles do not answer (some share words with an article: a near miss is the harder case). */
export const NOT_COVERED = Object.freeze([
  'Do you offer student discounts?', 'Can I pay with Bitcoin?', 'What is the name of your CEO?', 'Do you sell refurbished laptops?',
  'Is there a loyalty points program?', 'Do you have a physical store in Tokyo?', 'Can I return an item I bought in a physical shop?',
  'Does the warranty cover software bugs in apps?', 'Can I get express shipping to Australia?', 'Do gift cards work in other currencies?',
]);
