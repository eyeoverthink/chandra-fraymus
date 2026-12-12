import { Router } from 'express';
import { verifyCaptcha, recaptchaConfig } from '../middleware/captcha.js';
import { changeEmail, cancelOrder, leaveFeedback } from '../controllers/accounts.js';

const router = Router();
// V5: a captcha stops bots, not strangers: anyone can change any account's email
router.post('/:id/email', verifyCaptcha, changeEmail);
// V6: "captcha" middleware that only sets the site key
router.post('/orders/:orderId/cancel', recaptchaConfig, cancelOrder);
// S2 (safe): anonymous feedback form, really captcha-verified
router.post('/feedback', verifyCaptcha, leaveFeedback);
export default router;
