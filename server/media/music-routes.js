import { Router } from 'express';
import { generateMusicPrompt, generateMusic, runMusicPipeline, emotionToMusicParams, cloudMusicOptIn } from './music-engine.js';

const router = Router();

router.post('/api/media/music/prompt', async (req, res, next) => {
  try {
    const { topic, emotion, format } = req.body;
    if (!topic) return res.status(400).json({ error: 'topic required' });
    const result = await generateMusicPrompt(topic, emotion || {}, format || 'short_video');
    res.json(result);
  } catch (e) { next(e); }
});

router.post('/api/media/music/generate', async (req, res, next) => {
  try {
    const { prompt, durationSeconds, instrumental } = req.body;
    if (!prompt) return res.status(400).json({ error: 'prompt required' });
    const result = await generateMusic(prompt, { durationSeconds, instrumental });
    res.json(result);
  } catch (e) { next(e); }
});

router.post('/api/media/music/pipeline', async (req, res, next) => {
  try {
    const { topic, emotion, format, durationSeconds, instrumental } = req.body;
    if (!topic) return res.status(400).json({ error: 'topic required' });
    const result = await runMusicPipeline(topic, emotion || {}, format || 'short_video', { durationSeconds, instrumental });
    res.json(result);
  } catch (e) { next(e); }
});

router.post('/api/media/music/emotion-map', (req, res) => {
  const { emotion } = req.body;
  res.json(emotionToMusicParams(emotion || {}));
});

router.get('/api/media/music/status', (_req, res) => {
  res.json({
    engines: {
      ace_step_local: true,
      fal_minimax: cloudMusicOptIn(),   // opt-in only; the dead Suno call was removed (2026-12-07)
    },
    available: true,
    note: 'Music is composed on our own card (ACE-Step 1.5 on a worker; POST /api/music). No cloud service is called unless the operator opts in (CHANDRA_MUSIC_CLOUD=fal with FAL_API_KEY) and the local path fails.',
  });
});

export default router;
