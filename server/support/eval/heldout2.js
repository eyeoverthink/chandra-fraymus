/**
 * Second held-out support set (2026-12-08). Written blind by another separate agent from the eight help articles alone,
 * asked for more casual wording and synonyms the text does not use. Made AFTER the first held-out set (heldout.js) had
 * been used to diagnose the word-coverage rule, so this one is the clean test of the relevance judge. Do not tune
 * against it; write heldout3 for the next change. Four not-covered questions that repeated earlier sets word for word
 * ("do you ship to australia?" and three more) were dropped, leaving 26.
 */
export const HELDOUT2 = Object.freeze({
  answerable: Object.freeze([
    { q: 'bought a lamp like 3 weeks ago and it just doesnt go with anything, can i still send it back for my money?', doc: 'returns', key: 'within 30 days of delivery' },
    { q: 'got a jacket on clearance that was marked final sale and it fits weird... any chance i can get my money back on that one?', doc: 'returns', key: 'Final-sale items cannot be returned' },
    { q: 'how long till the refund actually shows up on my card once you guys get the return?', doc: 'returns', key: 'within 5 business days' },
    { q: 'my order was around $90, do I have to pay the postage to send it back?', doc: 'returns', key: 'free for orders over $75' },
    { q: 'how fast is regular delivery?', doc: 'shipping', key: '3 to 5 business days' },
    { q: 'need this by thursday for a birthday, whats the faster option and how much extra is it??', doc: 'shipping', key: 'costs $12' },
    { q: 'do u guys deliver to canada?', doc: 'shipping', key: 'the United States, Canada and the European Union' },
    { q: 'if I order at like 11am will it go out today?', doc: 'shipping', key: 'before 2 pm ship the same day' },
    { q: 'my headphones from you died after about 18 months, are they still covered?', doc: 'warranty', key: '2-year limited warranty' },
    { q: 'ok so my bluetooth speaker went in the pool lol, will the warranty fix it?', doc: 'warranty', key: 'does not cover water damage' },
    { q: 'what kind of problems does the guarantee on gadgets actually cover?', doc: 'warranty', key: 'manufacturing defects' },
    { q: 'knocked my tablet off the desk and the screen cracked, is that a warranty thing?', doc: 'warranty', key: 'accidental drops' },
    { q: 'can i pay with my MC?', doc: 'payment', key: 'Mastercard' },
    { q: 'do you take paypal or is it cards only?', doc: 'payment', key: 'PayPal' },
    { q: 'when exactly does my credit card get hit, the moment i click buy or later on?', doc: 'payment', key: 'charged when the order ships' },
    { q: 'amex ok?', doc: 'payment', key: 'American Express' },
    { q: 'locked out, cant remember my login password, how do i get back in?', doc: 'account', key: 'Forgot password link' },
    { q: 'if I close my account what happens to all my old orders?', doc: 'account', key: 'removes your order history after 30 days' },
    { q: 'where do i go to reset my pw?', doc: 'account', key: 'from the sign-in page' },
    { q: 'i deleted my profile by accident yesterday, is my purchase history already gone?', doc: 'account', key: 'after 30 days' },
    { q: 'placed an order an hour ago and changed my mind, can i cancel without paying anything?', doc: 'cancellations', key: 'at no cost until it ships' },
    { q: 'my package is already on its way, is it too late to cancel?', doc: 'cancellations', key: 'cannot be cancelled' },
    { q: 'tracking says it went out yesterday but I dont want it anymore, what can I do?', doc: 'cancellations', key: 'can be returned after delivery' },
    { q: 'is there a fee if i cancel before it leaves the warehouse?', doc: 'cancellations', key: 'You can cancel an order at no cost' },
    { q: 'my aunt gave me one of your gift cards back in 2019, is it still good or did it run out?', doc: 'giftcards', key: 'never expire' },
    { q: 'can i just cash out whats left on my gift card?', doc: 'giftcards', key: 'cannot be exchanged for cash' },
    { q: 'gift card doesnt cover the whole total, can i put the rest on my debit card?', doc: 'giftcards', key: 'used together with one other payment method' },
    { q: 'do ur sneakers fit true to size?', doc: 'sizing', key: 'run half a size small' },
    { q: "I'm normally a 9 in most brands, what size should I grab in your shoes?", doc: 'sizing', key: 'ordering half a size up' },
    { q: 'these boots pinch, can i swap them for a bigger size and does that cost me anything?', doc: 'sizing', key: 'free within 30 days' },
  ]),
  notCovered: Object.freeze([
    'can i pay with apple pay?', 'do u deliver to mexico?',
    'can I pay with bitcoin or some other crypto?', 'do you accept discover cards?', 'who pays the customs duties on orders going to the EU?',
    'does the warranty cover furniture too or just electronics?', 'is there an extended warranty i can buy on top of the normal one?',
    'how much is return postage if my order was under $75?', 'what time zone is the 2 pm cutoff in?', 'can i change the delivery address after i already placed the order?',
    'can I top up or reload a gift card?', 'can I split one payment across two different credit cards?',
    'do your clothes run small too or is it just the shoes?', 'is there a size chart for kids shoes?', 'do you price match if something goes on sale right after i buy it?',
    'can i pay in installments with klarna or afterpay?', 'how long does a warranty claim usually take to get sorted?', 'does the warranty still count if i gave the item to someone as a gift?',
    'is express shipping available to canada?', 'do you have a physical store where i can drop off a return?', 'do you offer student or military discounts?',
    'how do I get a VAT invoice for my order?', 'is there a fee to swap my shoes for a different color instead of a different size?',
    "can i get my account back after it's been deleted?", 'do you sell refurbished electronics?', 'what courier do you use, ups or fedex or someone else?',
  ]),
});
