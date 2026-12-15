import { accounts, orders, feedback } from '../repos/index.js';
export async function changeEmail(req, res) {
  await accounts.updateEmail(req.params.id, String(req.body.email));
  res.json({ ok: true });
}
export async function cancelOrder(req, res) {
  await orders.cancel(req.params.orderId);
  res.json({ ok: true });
}
export async function leaveFeedback(req, res) {
  await feedback.insert({ text: String(req.body.text).slice(0, 2000) });
  res.status(201).json({ ok: true });
}
