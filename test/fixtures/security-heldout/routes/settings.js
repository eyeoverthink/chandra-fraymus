function saveSettings(req, res) {
  if (!req.user) return res.status(401).end();
  Settings.upsert({ owner: req.user.id, ...req.body.settings });
  res.json({ ok: true });
}
module.exports = { saveSettings };
