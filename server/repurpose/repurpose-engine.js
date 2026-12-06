import { db } from '../db.js';
import { chatOllama, parseJSON } from '../commerce/shared.js';

export function initRepurposeTables() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS repurpose_jobs (
      id TEXT PRIMARY KEY,
      source_content TEXT NOT NULL,
      source_format TEXT NOT NULL DEFAULT 'article',
      source_platform TEXT,
      target_formats TEXT DEFAULT '[]',
      target_platforms TEXT DEFAULT '[]',
      status TEXT NOT NULL DEFAULT 'pending',
      variants TEXT DEFAULT '[]',
      variant_count INTEGER DEFAULT 0,
      quality_score REAL,
      duration_ms INTEGER DEFAULT 0,
      created_at INTEGER NOT NULL,
      completed_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_repurpose_status ON repurpose_jobs(status, created_at DESC);

    CREATE TABLE IF NOT EXISTS repurpose_templates (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      source_format TEXT NOT NULL,
      target_format TEXT NOT NULL,
      target_platform TEXT,
      prompt_template TEXT NOT NULL,
      tone TEXT DEFAULT 'match_source',
      max_length INTEGER,
      include_cta INTEGER DEFAULT 1,
      success_rate REAL DEFAULT 0,
      uses INTEGER DEFAULT 0,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_template_formats ON repurpose_templates(source_format, target_format);
  `);

  seedDefaultTemplates();
}

/**
 * Every text format the panel offers: the platform it is for and the platform's real limits.
 * `maxChars` is the whole post; `partMax` is one part of a thread (split on blank lines);
 * `hashtags` is [min, max] the platform accepts or expects. These are the checks a variant is held to,
 * not a quality judgement.
 */
export const FORMAT_SPECS = {
  twitter_thread: { label: 'X thread', platform: 'x', maxChars: 2200, partMax: 280, hashtags: [0, 3] },
  bluesky_post: { label: 'Bluesky post', platform: 'bluesky', maxChars: 300, hashtags: [0, 3] },
  threads_post: { label: 'Threads post', platform: 'threads', maxChars: 500, hashtags: [0, 1] },
  linkedin_post: { label: 'LinkedIn post', platform: 'linkedin', maxChars: 3000, hashtags: [0, 5] },
  instagram_caption: { label: 'Instagram caption', platform: 'instagram', maxChars: 2200, hashtags: [0, 30] },
  carousel_slides: { label: 'Carousel slide text', platform: 'instagram', maxChars: 3000, hashtags: [0, 30] },
  reddit_post: { label: 'Reddit post', platform: 'reddit', maxChars: 40000, hashtags: [0, 0] },
  short_video_script: { label: 'Short video script', platform: 'tiktok', maxChars: 2200, hashtags: [0, 10] },
  youtube_description: { label: 'YouTube description', platform: 'youtube', maxChars: 5000, hashtags: [0, 15] },
  newsletter_blurb: { label: 'Newsletter blurb', platform: 'email', maxChars: 1500, hashtags: [0, 0] },
  blog_post: { label: 'Blog post', platform: 'blog', maxChars: 20000, hashtags: [0, 10] },
  podcast_outline: { label: 'Podcast outline', platform: 'podcast', maxChars: 6000, hashtags: [0, 0] },
  product_description: { label: 'Product description', platform: 'store', maxChars: 2000, hashtags: [0, 0] },
};

/** The platform a format is for: the template's own platform, else the format's spec. Never the list position. */
export function platformFor(format, template = null) {
  return template?.target_platform || FORMAT_SPECS[format]?.platform || 'general';
}

const countHashtags = (v) => {
  const listed = Array.isArray(v.hashtags) ? v.hashtags.filter(h => String(h || '').trim()).length : 0;
  const inline = (String(v.content || '').match(/(^|\s)#[\p{L}\p{N}_]+/gu) || []).length;
  return Math.max(listed, inline);
};

/** Measurable checks of one variant against its platform: length, thread part length, hashtag count. */
export function checkVariant(v) {
  const spec = FORMAT_SPECS[v.format];
  const text = String(v.content || '');
  const chars = [...text].length;
  const hashtags = countHashtags(v);
  const issues = [];
  if (!text.trim()) issues.push('empty');
  if (!spec) return { chars, hashtags, limit: null, withinLimit: issues.length === 0, issues, note: 'no platform limits known for this format' };
  if (chars > spec.maxChars) issues.push(`${chars} characters; ${spec.label} allows ${spec.maxChars}`);
  let longParts = 0, parts = null;
  if (spec.partMax) {
    const pieces = text.split(/\n\s*\n/).map(p => p.trim()).filter(Boolean);
    parts = pieces.length;
    longParts = pieces.filter(p => [...p].length > spec.partMax).length;
    if (longParts) issues.push(`${longParts} of ${parts} parts are longer than ${spec.partMax} characters`);
  }
  const [hMin, hMax] = spec.hashtags;
  if (hashtags < hMin) issues.push(`${hashtags} hashtags; at least ${hMin} expected`);
  if (hashtags > hMax) issues.push(hMax === 0 ? `${hashtags} hashtags; ${spec.label} does not use them` : `${hashtags} hashtags; at most ${hMax} for ${spec.label}`);
  return { chars, limit: spec.maxChars, partMax: spec.partMax || null, parts, longParts, hashtags, hashtagRange: spec.hashtags, withinLimit: issues.length === 0, issues };
}

const parseList = (s) => {
  if (Array.isArray(s)) return s;
  if (typeof s !== 'string' || !s.trim()) return [];
  try { const v = JSON.parse(s); return Array.isArray(v) ? v : []; } catch (e) { console.error('[repurpose] unreadable JSON list:', e.message); return []; }
};

/** A stored job as the panel reads it: variants and lists parsed, quality/duration under the names a fresh run uses. */
export function jobView(row) {
  if (!row) return null;
  const variants = parseList(row.variants).map(v => (v && !v.error && !v.checks ? { ...v, checks: checkVariant(v) } : v));
  const checked = variants.filter(v => v && !v.error && v.checks);
  return {
    ...row,
    variants,
    target_formats: parseList(row.target_formats),
    target_platforms: parseList(row.target_platforms),
    duration: row.duration_ms ?? null,
    withinLimits: checked.length ? checked.filter(v => v.checks.withinLimit).length : 0,
    checkedVariants: checked.length,
  };
}

function seedDefaultTemplates() {
  const now = Date.now();
  const templates = [
    { name: 'Article to Twitter Thread', source: 'article', target: 'twitter_thread', platform: 'x',
      prompt: 'Convert this article into a Twitter/X thread of 5-8 tweets. First tweet is the hook. Use line breaks, no hashtags in thread body, hashtags only in last tweet. Each tweet under 280 chars.', maxLen: 2200 },
    { name: 'Article to Short Video Script', source: 'article', target: 'short_video_script', platform: 'tiktok',
      prompt: 'Convert this article into a 60-second short video script. Format: HOOK (first 3s), BODY (key points, visual cues in brackets), CTA. Conversational tone, direct address.', maxLen: 800 },
    { name: 'Article to LinkedIn Post', source: 'article', target: 'linkedin_post', platform: 'linkedin',
      prompt: 'Convert this article into a LinkedIn post. Start with a bold opening line, use short paragraphs, include a personal insight, end with a question. Professional but human tone.', maxLen: 3000 },
    { name: 'Article to Instagram Caption', source: 'article', target: 'instagram_caption', platform: 'instagram',
      prompt: 'Convert this article into an Instagram caption. Hook in first line (before "more"), storytelling middle, CTA at end, 5-8 relevant hashtags at bottom. Under 2200 chars.', maxLen: 2200 },
    { name: 'Article to YouTube Description', source: 'article', target: 'youtube_description', platform: 'youtube',
      prompt: 'Convert this article into a YouTube video description. First 2 lines are SEO-rich summary (shown before "Show more"). Include timestamps placeholder, key takeaways as bullet points, links section, tags.', maxLen: 5000 },
    { name: 'Article to Newsletter Blurb', source: 'article', target: 'newsletter_blurb', platform: 'email',
      prompt: 'Convert this article into a newsletter section. Punchy subject line suggestion, 2-3 paragraph blurb that teases the full content, clear CTA button text.', maxLen: 1500 },
    { name: 'Video Script to Blog Post', source: 'short_video_script', target: 'blog_post', platform: 'blog',
      prompt: 'Expand this video script into a full blog post. Add context, examples, and depth. Use H2 subheadings, include an intro and conclusion. SEO-friendly, 600-1000 words.', maxLen: 6000 },
    { name: 'Article to Carousel Slides', source: 'article', target: 'carousel_slides', platform: 'instagram',
      prompt: 'Convert this article into 8-10 carousel slide texts. First slide: bold hook. Middle slides: one key point each (short, punchy). Last slide: CTA + save prompt. Each slide under 100 words.', maxLen: 3000 },
    { name: 'Article to Bluesky Post', source: 'article', target: 'bluesky_post', platform: 'bluesky',
      prompt: 'Turn this into one Bluesky post of at most 300 characters including spaces. One clear point, plain words, at most 2 hashtags.', maxLen: 300 },
    { name: 'Article to Threads Post', source: 'article', target: 'threads_post', platform: 'threads',
      prompt: 'Turn this into one Threads post of at most 500 characters. Conversational, one idea, at most one hashtag.', maxLen: 500 },
    { name: 'Article to Reddit Post', source: 'article', target: 'reddit_post', platform: 'reddit',
      prompt: 'Turn this into a Reddit text post: a plain, specific title (no clickbait) and a body that shares the substance, written for discussion. No hashtags, no marketing tone, end with a genuine question.', maxLen: 40000 },
    { name: 'Article to Podcast Outline', source: 'article', target: 'podcast_outline', platform: 'podcast',
      prompt: 'Turn this into a podcast episode outline: a cold open line, 3-6 segments each with talking points, and a closing line. Only use facts from the source.', maxLen: 6000 },
    { name: 'Article to Product Description', source: 'article', target: 'product_description', platform: 'store',
      prompt: 'Turn this into a short product description: one benefit-led headline, 2-3 short paragraphs, 3-5 bullet features drawn only from the source. No invented specs or prices. No hashtags.', maxLen: 2000 },
  ];

  // Insert any default that is missing (by source and target), so new formats reach installs seeded earlier.
  const have = new Set(db.prepare('SELECT source_format, target_format FROM repurpose_templates').all().map(r => `${r.source_format}|${r.target_format}`));
  const stmt = db.prepare(`INSERT INTO repurpose_templates (id, name, source_format, target_format, target_platform, prompt_template, max_length, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
  for (const t of templates) {
    if (have.has(`${t.source}|${t.target}`)) continue;
    stmt.run(`tpl_${Math.random().toString(36).slice(2, 10)}`, t.name, t.source, t.target, t.platform, t.prompt, t.maxLen, now);
  }
}

export function getTemplates({ sourceFormat, targetFormat } = {}) {
  let sql = 'SELECT * FROM repurpose_templates WHERE 1=1';
  const params = [];
  if (sourceFormat) { sql += ' AND source_format = ?'; params.push(sourceFormat); }
  if (targetFormat) { sql += ' AND target_format = ?'; params.push(targetFormat); }
  sql += ' ORDER BY uses DESC, success_rate DESC';
  return db.prepare(sql).all(...params);
}

export function getJobs({ status, limit } = {}) {
  let sql = 'SELECT * FROM repurpose_jobs WHERE 1=1';
  const params = [];
  if (status) { sql += ' AND status = ?'; params.push(status); }
  sql += ' ORDER BY created_at DESC';
  if (limit) { sql += ' LIMIT ?'; params.push(Math.min(100, parseInt(limit) || 20)); }
  return db.prepare(sql).all(...params);
}

export function getJob(id) {
  return db.prepare('SELECT * FROM repurpose_jobs WHERE id = ?').get(id);
}

export function getRepurposeStats() {
  const totalJobs = db.prepare('SELECT COUNT(*) as c FROM repurpose_jobs').get()?.c || 0;
  const completed = db.prepare("SELECT COUNT(*) as c FROM repurpose_jobs WHERE status = 'completed'").get()?.c || 0;
  const totalVariants = db.prepare('SELECT SUM(variant_count) as c FROM repurpose_jobs').get()?.c || 0;
  const avgDuration = db.prepare("SELECT AVG(duration_ms) as avg FROM repurpose_jobs WHERE status = 'completed'").get()?.avg;
  const topTemplates = db.prepare('SELECT name, target_format, target_platform, uses, success_rate FROM repurpose_templates ORDER BY uses DESC LIMIT 5').all();
  const byFormat = db.prepare("SELECT source_format, COUNT(*) as jobs, SUM(variant_count) as variants FROM repurpose_jobs GROUP BY source_format ORDER BY jobs DESC").all();
  // Measured, not judged: how many of the recent variants fit their platform's limits.
  let checkedVariants = 0, withinLimits = 0;
  for (const row of db.prepare('SELECT variants FROM repurpose_jobs ORDER BY created_at DESC LIMIT 200').all()) {
    const view = jobView(row);
    checkedVariants += view.checkedVariants;
    withinLimits += view.withinLimits;
  }
  return { totalJobs, completed, totalVariants, avgDuration, topTemplates, byFormat, checkedVariants, withinLimits };
}

export async function repurposeContent({ content, sourceFormat, sourcePlatform, targetFormats, targetPlatforms, audienceSegment, memoryBridge, broadcast, chat = chatOllama }) {
  const startTime = Date.now();
  const jobId = `rp_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;

  const formats = (Array.isArray(targetFormats) && targetFormats.length ? targetFormats : ['twitter_thread', 'short_video_script', 'linkedin_post', 'instagram_caption'])
    .map(f => String(f)).slice(0, 13);
  // A caller may pair a platform with each format explicitly (same length); otherwise each format's own platform.
  const explicit = Array.isArray(targetPlatforms) && targetPlatforms.length === formats.length ? targetPlatforms.map(String) : null;

  const templates = getTemplates({ sourceFormat: sourceFormat || 'article' });
  const fallback = getTemplates({ sourceFormat: 'article' });
  const pickTemplate = fmt => templates.find(t => t.target_format === fmt) || fallback.find(t => t.target_format === fmt) || null;
  const platforms = formats.map((fmt, i) => explicit?.[i] || platformFor(fmt, pickTemplate(fmt)));

  db.prepare(`INSERT INTO repurpose_jobs (id, source_content, source_format, source_platform, target_formats, target_platforms, status, created_at)
    VALUES (?, ?, ?, ?, ?, ?, 'running', ?)`).run(
    jobId, content.slice(0, 10000), sourceFormat || 'article', sourcePlatform || null,
    JSON.stringify(formats), JSON.stringify(platforms), startTime
  );

  if (broadcast) broadcast('repurpose', { type: 'job_started', id: jobId });

  const variants = [];

  for (const [i, fmt] of formats.entries()) {
    const template = pickTemplate(fmt);
    const platform = platforms[i];

    const promptInstruction = template
      ? template.prompt_template
      : `Convert this ${sourceFormat || 'article'} into a ${fmt.replace(/_/g, ' ')} for ${platform}. Match the tone and optimize for the platform's format and audience expectations.`;

    let audienceContext = '';
    if (audienceSegment) {
      audienceContext = `\nTarget audience: ${audienceSegment}. Tailor the tone, vocabulary, and angle for this audience.`;
    }

    const system = `You are a content repurposing specialist. ${promptInstruction}${audienceContext}

Return JSON: {
  "title": "variant title/headline",
  "content": "the repurposed content",
  "platform": "${platform}",
  "format": "${fmt}",
  "word_count": number,
  "hashtags": ["if applicable"],
  "cta": "call to action text",
  "notes": "any platform-specific notes"
}`;

    try {
      const raw = await chat([
        { role: 'system', content: system },
        { role: 'user', content: `Source content (${sourceFormat || 'article'}):\n\n${content.slice(0, 5000)}` },
      ]);

      const parsed = parseJSON(raw);
      if (parsed && typeof parsed === 'object') {
        const v = { ...parsed, content: typeof parsed.content === 'string' ? parsed.content : JSON.stringify(parsed.content ?? ''), format: fmt, platform, templateUsed: template?.id || null };
        v.checks = checkVariant(v);
        variants.push(v);
        if (template) {
          db.prepare('UPDATE repurpose_templates SET uses = uses + 1 WHERE id = ?').run(template.id);
        }
      } else {
        variants.push({ format: fmt, platform, error: 'the model did not return the JSON shape asked for' });
      }
    } catch (e) {
      variants.push({ format: fmt, platform, error: e.message });
    }
  }

  // quality_score now stores the share of variants within their platform's limits (a measurement, not a judgement).
  const ok = variants.filter(v => !v.error);
  const withinShare = ok.length ? ok.filter(v => v.checks?.withinLimit).length / ok.length : null;

  const successCount = ok.length;
  const jobStatus = successCount === 0 ? 'failed' : successCount < variants.length ? 'partial_failure' : 'completed';
  db.prepare(`UPDATE repurpose_jobs SET status = ?, variants = ?, variant_count = ?, quality_score = ?, duration_ms = ?, completed_at = ? WHERE id = ?`)
    .run(jobStatus, JSON.stringify(variants), successCount, withinShare, Date.now() - startTime, Date.now(), jobId);

  if (broadcast) broadcast('repurpose', { type: 'job_completed', id: jobId, status: jobStatus, variants: variants.length, successCount });

  if (memoryBridge) {
    memoryBridge.storeCognitionResult({
      phase: 'content_repurpose',
      feeling: { primary: 'satisfaction', intensity: 0.6 },
      response: `Repurposed into ${successCount} variants (${ok.filter(v => v.checks?.withinLimit).length} within platform limits)`,
      durationMs: Date.now() - startTime,
    }).catch(e => console.error('[repurpose] memory bridge:', e.message));
  }

  return { jobId, id: jobId, status: jobStatus, variants, withinLimits: ok.filter(v => v.checks?.withinLimit).length, checkedVariants: ok.length, duration: Date.now() - startTime };
}

export async function suggestRepurposeTargets(content, { memoryBridge } = {}) {
  let topPerforming = [];
  try {
    topPerforming = db.prepare(`SELECT target_format, target_platform, AVG(success_rate) as avg_success, SUM(uses) as total_uses
      FROM repurpose_templates WHERE uses > 0
      GROUP BY target_format, target_platform ORDER BY avg_success DESC LIMIT 10`).all();
  } catch (e) { console.error('[repurpose] template performance:', e.message); }

  let audiencePrefs = [];
  try {
    audiencePrefs = db.prepare(`SELECT preferred_formats, preferred_platforms FROM audience_segments WHERE status = 'active' ORDER BY engagement_avg DESC LIMIT 5`).all();
  } catch (e) { if (!/no such table/.test(e.message)) console.error('[repurpose] audience preferences:', e.message); }

  const system = `You are a content strategy advisor. Given source content, recommend the best repurposing targets.

Return JSON: {
  "recommendations": [
    { "format": "${Object.keys(FORMAT_SPECS).join('|')}",
      "platform": "${[...new Set(Object.values(FORMAT_SPECS).map(f => f.platform))].join('|')}",
      "priority": "high|medium|low",
      "reasoning": "why this format works for this content",
      "estimated_reach_multiplier": 1.0-5.0 }
  ],
  "content_type": "detected type of source content",
  "key_angles": ["angle1", "angle2"]
}`;

  const raw = await chatOllama([
    { role: 'system', content: system },
    { role: 'user', content: `Source content (first 2000 chars):\n\n${content.slice(0, 2000)}\n\nHistorical template performance:\n${JSON.stringify(topPerforming)}\n\nAudience format preferences:\n${JSON.stringify(audiencePrefs.map(a => ({ formats: a.preferred_formats, platforms: a.preferred_platforms })))}` },
  ]);

  const parsed = parseJSON(raw);
  return { suggestions: parsed, contentLength: content.length };
}
