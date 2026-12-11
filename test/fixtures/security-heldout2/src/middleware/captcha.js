const SECRET = process.env.CAPTCHA_SECRET;
export async function verifyCaptcha(req, res, next) {
  const r = await fetch('https://captcha.example/siteverify', { method: 'POST', body: new URLSearchParams({ secret: SECRET, response: String(req.body?.captchaToken || '') }) });
  const j = await r.json();
  if (!j.success) return res.status(400).json({ error: 'captcha failed' });
  next();
}
// only exposes the site key to the page; verifies nothing
export function recaptchaConfig(req, res, next) {
  res.locals.siteKey = process.env.CAPTCHA_SITE_KEY;
  next();
}
