/**
 * Held-out support questions (2026-12-08, competitive Round 2). Written blind by a separate agent from the eight
 * help articles alone: it never saw the code, the relevance rule (answer.js questionCoverage) or the main set
 * (fixture.js), so rates measured on these are not in-sample. Keys are verbatim phrases of their article (tested).
 * Do not tune any support rule against this file; write a new held-out set instead.
 */
export const HELDOUT = Object.freeze({
  answerable: Object.freeze([
    { q: 'hey so I bought a lamp that was marked final sale and now I hate it, can I send it back?', doc: 'returns', key: 'Final-sale items cannot be returned or refunded' },
    { q: 'How long until I actually see my refund after you get the return?', doc: 'returns', key: 'within 5 business days' },
    { q: 'Will my refund go to my card or do I get store credit?', doc: 'returns', key: 'original payment method' },
    { q: 'do I have to pay to ship my return back or is that covered if I spent like $90?', doc: 'returns', key: 'orders over $75' },
    { q: 'My package showed up 3 weeks ago, am I still within the window to get a full refund?', doc: 'returns', key: 'within 30 days of delivery' },
    { q: 'How long does regular shipping usually take?', doc: 'shipping', key: '3 to 5 business days' },
    { q: 'I need this for a birthday this week, how fast is express?', doc: 'shipping', key: '1 to 2 business days' },
    { q: 'If I order this morning will it go out today?', doc: 'shipping', key: 'Orders placed before 2 pm ship the same day' },
    { q: "what's the extra charge if I pick the faster delivery option?", doc: 'shipping', key: 'costs $12' },
    { q: "I'm in Germany, can I order from you guys?", doc: 'shipping', key: 'the European Union' },
    { q: 'How long is the warranty on your headphones?', doc: 'warranty', key: '2-year limited warranty' },
    { q: 'I dropped my speaker in the pool, is that covered under warranty?', doc: 'warranty', key: 'does not cover water damage' },
    { q: 'My kid knocked my tablet off the table and the screen cracked, will the warranty fix it?', doc: 'warranty', key: 'accidental drops' },
    { q: 'What exactly does the electronics warranty protect against?', doc: 'warranty', key: 'manufacturing defects' },
    { q: 'can I check out with PayPal?', doc: 'payment', key: 'PayPal' },
    { q: 'Do you guys take Amex?', doc: 'payment', key: 'American Express' },
    { q: 'When does my card actually get charged for an order?', doc: 'payment', key: 'charged when the order ships' },
    { q: "I just placed an order but don't see a charge on my statement yet, is that normal?", doc: 'payment', key: 'not when it is placed' },
    { q: "I forgot my password and can't log in, what do I do?", doc: 'account', key: 'Forgot password link' },
    { q: 'If I delete my account what happens to all my past orders?', doc: 'account', key: 'removes your order history after 30 days' },
    { q: 'Where do I go to reset my password?', doc: 'account', key: 'from the sign-in page' },
    { q: 'Is there a fee if I cancel my order?', doc: 'cancellations', key: 'cancel an order at no cost until it ships' },
    { q: 'My order already shipped yesterday, can I still cancel it?', doc: 'cancellations', key: 'it cannot be cancelled' },
    { q: "ugh I changed my mind but it's already on the truck, what are my options?", doc: 'cancellations', key: 'it can be returned after delivery' },
    { q: "I've had a gift card sitting in my drawer for 4 years, is it still good?", doc: 'giftcards', key: 'never expire' },
    { q: 'Can I cash out my gift card balance?', doc: 'giftcards', key: 'cannot be exchanged for cash' },
    { q: "My gift card doesn't cover the whole total, can I pay the rest with my card?", doc: 'giftcards', key: 'one other payment method' },
    { q: 'What size sneakers should I get, my normal size?', doc: 'sizing', key: 'half a size up' },
    { q: "If the shoes don't fit, does it cost anything to swap for another size?", doc: 'sizing', key: 'Exchanges for a different size are free within 30 days' },
    { q: 'Are your shoes true to size or do they fit a bit tight?', doc: 'sizing', key: 'run half a size small' },
  ]),
  notCovered: Object.freeze([
    'Do you ship to Australia?', 'Can I pay with a Discover card?', 'Do you accept Apple Pay at checkout?', 'How much does standard shipping cost?',
    'How much would return shipping cost me on a $40 order?', 'Can I buy an extended warranty to cover my laptop for 3 years?',
    'Is the warranty transferable if I sell my headphones to someone else?', 'Does the electronics warranty cover the battery wearing out over time?',
    'Does express shipping go out on Saturdays?', 'What time zone is the 2 pm same-day shipping cutoff in?', 'Can I split one order across two different credit cards?',
    "Can I reactivate my account after I've deleted it?", 'How do I change the email address on my account?', 'Can I cancel just one item from an order and keep the rest?',
    'Can I exchange shoes for a different colour instead of a different size?', 'Do your jackets and coats run small too?', 'Can I use a gift card to pay for the express shipping fee?',
    'Is there a maximum amount I can load onto a gift card?', 'Do you offer free standard shipping above a certain order total?', 'Do you sell shoes in wide widths?',
    "Can I change the shipping address after I've placed my order?", 'Do you ship to PO boxes?', 'Is there a warranty on your furniture?', 'How do I track my package once it ships?',
    'Do you have a physical store I can visit?', "What's your customer service phone number?", 'Do you offer a student or military discount?',
    'Do you price match if I find it cheaper somewhere else?', 'Is there a minimum order amount to check out?', 'Can I add gift wrapping to my order?',
  ]),
});
