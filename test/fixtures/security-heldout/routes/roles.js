// V7: reads req.user only to log; the only rejecting branch is about the requested role, not the caller
function updateRole(req, res) {
  if (req.body.role === 'superadmin') return res.status(403).json({ error: 'cannot grant superadmin' });
  if (req.user) console.log('role change by', req.user.id);
  User.update({ role: req.body.role }, { where: { id: req.body.userId } });
  res.json({ ok: true });
}
module.exports = { updateRole };
