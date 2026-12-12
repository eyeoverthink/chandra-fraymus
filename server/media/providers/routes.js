/** HTTP routes for media providers and media jobs. */
import { CAPABILITIES, listProviders } from './registry.js';

export function installMediaProviderRoutes(app) {
  app.get('/api/media/providers', async (req, res) => {
    const cap = req.query.capability ? String(req.query.capability) : null;
    if (cap && !CAPABILITIES.includes(cap)) return res.status(400).json({ error: `capability must be one of ${CAPABILITIES.join(', ')}` });
    try { res.json({ providers: await listProviders(cap) }); }
    catch (e) { res.status(500).json({ error: 'provider list failed' }); }
  });
}
