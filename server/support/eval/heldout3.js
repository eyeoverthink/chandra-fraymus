/**
 * Third held-out support set (2026-12-08). Written blind by a separate agent from the eight help articles alone, with a
 * wider range of customers (formal, slangy, non-native, stories that never name the policy). Saved before the embedding
 * search was measured, so it is the clean test of that change and of the query rewrite. Do not tune against it.
 * Generated verbatim from F:/Claude-Work/chandra-competitive/2026-12-08/heldout3.json.
 */
export const HELDOUT3 = Object.freeze({
  answerable: Object.freeze([
 {
  "q": "Hello, I received a lamp last week and no longer want it. How long do I have to send it back?",
  "doc": "returns",
  "key": "within 30 days of delivery"
 },
 {
  "q": "bought a jacket in the clearance bit marked final sale, changed my mind lol can i still get my money back?",
  "doc": "returns",
  "key": "Final-sale items cannot be returned or refunded"
 },
 {
  "q": "I posted my return back to you on Monday, how many days until the money land on my card again?",
  "doc": "returns",
  "key": "within 5 business days"
 },
 {
  "q": "My order came to $90 and I need to send part of it back. Will I have to pay for the postage myself?",
  "doc": "returns",
  "key": "Return shipping is free for orders over $75"
 },
 {
  "q": "If I go with the regular delivery option, roughly how long until the parcel turns up?",
  "doc": "shipping",
  "key": "3 to 5 business days"
 },
 {
  "q": "I need a present for my dad's birthday on Thursday and it's Monday now. Is there a faster option and what does it cost?",
  "doc": "shipping",
  "key": "1 to 2 business days and costs $12"
 },
 {
  "q": "If I order at 11 in the morning, does it leave your warehouse today?",
  "doc": "shipping",
  "key": "Orders placed before 2 pm ship the same day"
 },
 {
  "q": "I live in Toronto, it is possible to send order to me?",
  "doc": "shipping",
  "key": "the United States, Canada and the European Union"
 },
 {
  "q": "How long are your headphones and other electronics covered if something breaks on its own?",
  "doc": "warranty",
  "key": "2-year limited warranty"
 },
 {
  "q": "ugh my tablet slipped off the counter and the screen cracked, is that something the warranty handles?",
  "doc": "warranty",
  "key": "does not cover water damage or accidental drops"
 },
 {
  "q": "My mum got me a speaker from you for Christmas and it just stopped turning on after 8 months, nobody dropped it. Is that covered?",
  "doc": "warranty",
  "key": "manufacturing defects"
 },
 {
  "q": "Is it possible to check out with PayPal instead of a card?",
  "doc": "payment",
  "key": "Visa, Mastercard, American Express and PayPal"
 },
 {
  "q": "Which credit cards does Northwind Goods accept?",
  "doc": "payment",
  "key": "Visa, Mastercard, American Express"
 },
 {
  "q": "I placed an order an hour ago but it hasn't shipped yet. Has my card already been charged?",
  "doc": "payment",
  "key": "charged when the order ships, not when it is placed"
 },
 {
  "q": "when do you actually take the money, like the second I click buy or later?",
  "doc": "payment",
  "key": "Your card is charged when the order ships"
 },
 {
  "q": "I can't remember my login and I'm locked out. How do I get back in?",
  "doc": "account",
  "key": "Forgot password link"
 },
 {
  "q": "Where would I go to change a password I have forgotten?",
  "doc": "account",
  "key": "reset your password from the sign-in page"
 },
 {
  "q": "If I close my account, what happens to all my past orders?",
  "doc": "account",
  "key": "removes your order history after 30 days"
 },
 {
  "q": "I want to delete my profile but I might need my old receipts for taxes. How long would my order history stay around?",
  "doc": "account",
  "key": "after 30 days"
 },
 {
  "q": "I ordered a blender this morning and found it cheaper elsewhere. Can I still cancel without paying anything?",
  "doc": "cancellations",
  "key": "cancel an order at no cost until it ships"
 },
 {
  "q": "my order already says shipped but i dont want it anymore, can i still cancel it?",
  "doc": "cancellations",
  "key": "it cannot be cancelled, but it can be returned after delivery"
 },
 {
  "q": "Good afternoon. Is there any fee for cancelling an order that has not yet been dispatched?",
  "doc": "cancellations",
  "key": "at no cost until it ships"
 },
 {
  "q": "I clicked order by accident on two of the same kettle and one is already in transit. What are my options for that one?",
  "doc": "cancellations",
  "key": "Once an order has shipped it cannot be cancelled"
 },
 {
  "q": "My aunt gave me a Northwind gift card three years ago that I just found in a drawer. Is it still good?",
  "doc": "giftcards",
  "key": "Gift cards never expire"
 },
 {
  "q": "can i just swap my gift card for cash instead, i dont need anything from the shop?",
  "doc": "giftcards",
  "key": "cannot be exchanged for cash"
 },
 {
  "q": "My gift card only covers half the cost of the boots I want. Can I pay the rest with my debit card?",
  "doc": "giftcards",
  "key": "used together with one other payment method"
 },
 {
  "q": "Is there an expiry date on the gift voucher I received for my wedding?",
  "doc": "giftcards",
  "key": "never expire"
 },
 {
  "q": "I'm normally a size 9 in sneakers, what size should I get from you?",
  "doc": "sizing",
  "key": "ordering half a size up"
 },
 {
  "q": "Are your shoes true to size or do they come up smaller or bigger?",
  "doc": "sizing",
  "key": "run half a size small"
 },
 {
  "q": "The trainers I got last week pinch my toes. Can I swap them for a bigger pair, and will that cost me?",
  "doc": "sizing",
  "key": "Exchanges for a different size are free within 30 days"
 }
]),
  notCovered: Object.freeze([
 "How much will I pay for postage if I return an order that only cost $40?",
 "What does regular delivery cost me if I don't pick express?",
 "Can I get my order delivered to an address in Mexico?",
 "Do you send parcels to Switzerland?",
 "Will I have to pay customs or import duties on an order shipped to Germany?",
 "Do you ship on weekends, or only weekdays?",
 "If I order at 1 pm on a Saturday, does it still go out the same day?",
 "Can I pay with Apple Pay or Google Pay?",
 "do u take discover card?",
 "Is there a buy now, pay later option like Klarna or Afterpay?",
 "Can I pay for my order with Bitcoin?",
 "Is there a warranty on furniture or clothing, or only on electronics?",
 "Can I buy an extended warranty to cover more than two years?",
 "What do I actually need to do to make a warranty claim, is there a form?",
 "Will you repair my laptop under warranty or send me a new one?",
 "Can I cancel just one item from an order that has three things in it?",
 "I typed the wrong street on my order, can I change the delivery address before it ships?",
 "How do I track where my parcel is right now?",
 "Is there a restocking fee when I return an opened item?",
 "If I want to swap shoes for a different size after 30 days, how much will that cost?",
 "Does the half-size-up advice also apply to your boots for wide feet?",
 "How can I check how much money is left on my gift card?",
 "I lost my gift card, can you replace it if I still have the receipt?",
 "Can I change the email address on my account?",
 "Do you offer a discount for military veterans?",
 "Do you price match if I find the same item cheaper at another shop?",
 "What is your customer service phone number?",
 "Do you have a physical shop I can visit in Chicago?",
 "Can I have my order gift-wrapped with a message for my sister?",
 "Are you hiring for warehouse jobs at the moment?"
]),
});
