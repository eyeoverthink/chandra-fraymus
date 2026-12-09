/**
 * "Make me a tool that does X" in one call (outline §14, the Brahma Evo comparison): the verifier writes a
 * self-proving program for the need (it must run and print ALL PASS), then the Skill Forge turns the passed program
 * into a sandboxed tool every agent can call. Nothing is used unproven: a need the verifier cannot prove, or the forge
 * cannot crystallize, ends with the reason and no tool.
 */
import { randomUUID } from 'node:crypto';
import { runVerifierLoop } from './verifier-loop.js';
import { crystallize } from './skill-forge.js';

const jobs = new Map();
const clip = (s, n) => (String(s || '').length > n ? `${String(s).slice(0, n - 1)}…` : String(s || ''));

/** The verifier's goal for a need: a reusable function, demonstrated by its own checks. */
export function skillGoal(need) {
  let n = String(need || '').trim(), end = n.length;
  while (end > 0 && (n[end - 1] === '.' || /\s/.test(n[end - 1]))) end--;   // linear, not /[.\s]+$/ (CodeQL polynomial-redos)
  n = n.slice(0, end);
  return `Write a small reusable JavaScript function that ${n.replace(/^(a tool|a function|something) that\s+/i, '')}. `
    + 'It takes one plain object of inputs and returns one plain object of results; it is pure (no network, no files, no clock or randomness unless given as input). '
    + 'Below it, demonstrate it with at least four checks on concrete inputs, including an edge case, each printing PASS or FAIL, then ALL PASS.';
}

const view = j => j && { id: j.id, need: j.need, status: j.status, stage: j.stage, loopId: j.loopId, skill: j.skill, reason: j.reason, startedAt: j.startedAt, seconds: j.seconds };
export const skillMakeJob = id => view(jobs.get(id));

export function startSkillMake({ need, source = 'api' }) {
  const n = String(need || '').trim();
  if (n.length < 8) throw Object.assign(new Error('say what the tool should do (need), in a sentence'), { status: 400 });
  const job = { id: `skillmake-${randomUUID().slice(0, 8)}`, need: clip(n, 300), status: 'running', stage: 'the verifier is writing and proving the program', loopId: null, skill: null, reason: null, startedAt: Date.now(), seconds: null, source };
  jobs.set(job.id, job);
  while (jobs.size > 100) jobs.delete(jobs.keys().next().value);
  (async () => {
    const loop = await runVerifierLoop(skillGoal(n), { language: 'javascript', maxIterations: 5, triggeredBy: `skill-make:${source}` });
    job.loopId = loop.loopId;
    if (loop.status !== 'passed') { job.status = 'failed'; job.reason = `the program was not proved (${loop.status}${loop.reason ? `: ${loop.reason}` : ''}, ${loop.iterations ?? 0} tries)`; return; }
    job.stage = 'the Skill Forge is making it a tool';
    const c = await crystallize({ loopId: loop.loopId, force: true, trigger: `skill-make:${source}` });
    if (!c.crystallized) { job.status = 'failed'; job.reason = `the proved program could not be made a tool (${c.reason || 'see the Skill Forge'})`; return; }
    job.status = 'done'; job.skill = { id: c.id, tool: String(c.name).startsWith('skill.') ? c.name : `skill.${c.name}`, deterministic: c.deterministic };
  })().catch(e => { job.status = 'failed'; job.reason = clip(e.message, 300); })
    .finally(() => { job.stage = job.status; job.seconds = Math.round((Date.now() - job.startedAt) / 1000); });
  return view(job);
}

export function createSkillMakeTools() {
  return [
    { name: 'skill.make', group: 'skill', risk: 'safe', ownsReply: true,
      description: 'Make a new tool from a need in one sentence ("a tool that converts Roman numerals", "checks whether an ISBN-13 is valid"). The verifier writes a program and must prove it by running its own checks; the Skill Forge then turns it into a sandboxed tool every agent can call (skill.<name>). Pure computation only: no network, no files. Takes a few minutes. Returns a job id.',
      parameters: { type: 'object', properties: { need: { type: 'string', minLength: 8, maxLength: 400, description: 'What the tool should do, in the person\'s words' } }, required: ['need'], additionalProperties: false },
      execute: async ({ args }) => { const j = startSkillMake({ need: args.need, source: 'agent' }); return { ...j, replyToUser: `Making that tool: the program is written and must prove itself before it becomes a tool. This takes a few minutes; it is not finished yet — job ${j.id}.` }; } },
    { name: 'skill.make_status', group: 'skill', risk: 'safe',
      description: 'Progress and result of a tool being made (skill.make): the new tool\'s name, or why it was not made.',
      parameters: { type: 'object', properties: { id: { type: 'string', maxLength: 40 } }, required: ['id'], additionalProperties: false },
      execute: async ({ args }) => { const j = skillMakeJob(args.id); if (!j) throw new Error('no such job (jobs are kept until a restart)'); return j; } },
  ];
}

export function installSkillMakeRoutes(app) {
  app.post('/api/intelligence/skills/make', (req, res, next) => { try { res.status(202).json(startSkillMake(req.body || {})); } catch (e) { if (e.status) res.status(e.status).json({ error: e.message }); else next(e); } });
  app.get('/api/intelligence/skills/make/:id', (req, res) => { const j = skillMakeJob(req.params.id); if (!j) return res.status(404).json({ error: 'no such job' }); res.json(j); });
}
