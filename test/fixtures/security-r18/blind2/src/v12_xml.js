const libxml = require('libxmljs');
exports.importCcd = (req, res) => res.json(libxml.parseXml(req.body.xml, { noent: true }).root().name());
