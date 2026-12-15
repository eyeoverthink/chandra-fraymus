const vm = require('vm');
exports.rule = (req, res) => res.json({ v: vm.runInNewContext(req.body.expr, {}) });
