/**
 * Email routes and agent tools (see mail.js). Routes are the operator's own panel: pressing Send there is the person
 * sending. Agent tools read, search and draft freely; email.send asks a person first and must repeat the draft's
 * recipients and subject, so the approval card shows them.
 */
import { createMail, UNTRUSTED } from './mail.js';

let mail = null;
export const getMail = () => (mail ||= createMail());

const route = fn => (req, res, next) => Promise.resolve().then(() => fn(req, res)).catch(e => {
  if (e.status) res.status(e.status).json({ error: e.message, code: e.code }); else next(e);
});

export function installEmailRoutes(app) {
  app.get('/api/email/status', route((_req, res) => res.json(getMail().status())));
  app.post('/api/email/check', route(async (_req, res) => res.json(await getMail().check())));
  app.get('/api/email/inbox', route(async (req, res) => res.json(await getMail().inbox({ folder: req.query.folder || 'INBOX', limit: req.query.limit }))));
  app.get('/api/email/search', route(async (req, res) => res.json(await getMail().search(req.query.q, { folder: req.query.folder || 'INBOX', limit: req.query.limit }))));
  app.get('/api/email/messages/:uid', route(async (req, res) => res.json(await getMail().read(req.params.uid, { folder: req.query.folder || 'INBOX' }))));
  app.get('/api/email/drafts', route((req, res) => res.json({ drafts: getMail().listDrafts({ status: req.query.status || null, limit: Math.min(200, Math.max(1, parseInt(req.query.limit, 10) || 50)) }) })));
  app.post('/api/email/drafts', route((req, res) => res.status(201).json(getMail().saveDraft({ ...(req.body || {}), id: null, createdBy: 'operator' }))));
  app.put('/api/email/drafts/:id', route((req, res) => res.json(getMail().saveDraft({ ...(req.body || {}), id: req.params.id }))));
  app.delete('/api/email/drafts/:id', route((req, res) => res.json(getMail().deleteDraft(req.params.id))));
  app.post('/api/email/drafts/:id/send', route(async (req, res) => res.json(await getMail().sendDraft(req.params.id))));
}

/** Would this email.send actually send something? (the draft exists, is unsent, recipients and subject match) */
export function sendable(args, m = getMail()) {
  const d = args?.draftId ? m.getDraft(String(args.draftId)) : null;
  if (!d || d.status === 'sent') return false;
  try {
    const want = (Array.isArray(args.to) ? args.to : String(args.to || '').split(/[,;]/)).map(x => x.trim()).filter(Boolean).sort().join(',');
    return want === [...d.to].sort().join(',') && String(args.subject || '').trim() === d.subject;
  } catch { return false; }
}

const str = (max, description) => ({ type: 'string', maxLength: max, description });
const list = description => ({ type: 'array', items: { type: 'string', maxLength: 200 }, maxItems: 20, description });

export function createEmailTools() {
  return [
    { name: 'email.status', network: 'external', group: 'email', risk: 'safe', description: 'Is email set up: which account, which servers, and what is missing. Use before reading or sending mail.',
      parameters: { type: 'object', properties: {}, additionalProperties: false }, execute: async () => getMail().status() },
    { name: 'email.inbox', network: 'external', group: 'email', risk: 'safe', description: `Read the newest messages in the inbox (or another folder): sender, subject, date, read or not. ${UNTRUSTED}`,
      parameters: { type: 'object', properties: { folder: str(80, 'Folder, default INBOX'), limit: { type: 'integer', minimum: 1, maximum: 50 } }, additionalProperties: false },
      execute: async ({ args }) => getMail().inbox(args) },
    { name: 'email.search', network: 'external', group: 'email', risk: 'safe', description: `Search mail by words in the subject, sender or body. ${UNTRUSTED}`,
      parameters: { type: 'object', properties: { query: str(200, 'What to look for'), folder: str(80, 'Folder, default INBOX'), limit: { type: 'integer', minimum: 1, maximum: 50 } }, required: ['query'], additionalProperties: false },
      execute: async ({ args }) => getMail().search(args.query, args) },
    { name: 'email.read', network: 'external', group: 'email', risk: 'safe', description: `Read one message (by the uid email.inbox or email.search gave): its text and attachment names. ${UNTRUSTED}`,
      parameters: { type: 'object', properties: { uid: { type: 'integer', minimum: 1 }, folder: str(80, 'Folder, default INBOX') }, required: ['uid'], additionalProperties: false },
      maxResultChars: 14000, execute: async ({ args }) => getMail().read(args.uid, args) },
    { name: 'email.draft', network: 'external', group: 'email', risk: 'safe', description: 'Write an email as a draft (nothing is sent): recipients, subject, text, and files from the shelf to attach by their names. Returns the draft id. To send it, use email.send — a person approves sending.',
      parameters: { type: 'object', properties: { to: list('Recipient addresses'), cc: list('Copy to'), subject: str(300, 'Subject'), body: str(20000, 'The text'), attachments: list('Shelf file names to attach'), inReplyTo: str(300, 'Message id this answers') }, required: ['to', 'subject', 'body'], additionalProperties: false },
      execute: async ({ args }, ctx) => { const d = getMail().saveDraft({ ...args, createdBy: ctx?.agentId || 'agent' }); return { draft: d, next: `Drafted, not sent. To send it, call email.send with draftId ${d.id}, the same recipients and the same subject; a person approves it first.` }; } },
    { name: 'email.drafts', network: 'external', group: 'email', risk: 'safe', description: 'List saved drafts (and ones already sent or that failed).',
      parameters: { type: 'object', properties: { status: { type: 'string', enum: ['draft', 'sent', 'error'] } }, additionalProperties: false },
      execute: async ({ args }) => ({ drafts: getMail().listDrafts({ status: args.status || null, limit: 30 }) }) },
    { name: 'email.send', network: 'external', group: 'email', risk: 'medium',   // approval decided by approvalWhen (fleet needsApproval checks risk 'approval' first and would skip it)
      // a person is asked only about a send that can happen: a draft that exists, is unsent and matches the repeated
      // recipients and subject. Anything else goes straight to execute, which refuses and sends nothing — so no approval
      // card ever names a draft that does not exist (an agent invented "draft_12345" before its draft was saved, 2026-12-05)
      callGated: true, approvalWhen: args => sendable(args), description: 'Send a saved draft. Asks a person first. Give the draft id and repeat its recipients and subject exactly — the approval shows them, and a mismatch is refused.',
      parameters: { type: 'object', properties: { draftId: str(60, 'The draft id from email.draft'), to: list('The draft\'s recipients, exactly'), subject: str(300, 'The draft\'s subject, exactly') }, required: ['draftId', 'to', 'subject'], additionalProperties: false },
      execute: async ({ args }) => getMail().sendDraft(args.draftId, { expectTo: args.to, expectSubject: args.subject }) },
  ];
}
