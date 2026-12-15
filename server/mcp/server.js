import { verifyBearer, can } from './auth.js';
import {
  listAgents, getAgent, saveAgentManifest, resetAgentManifest,
  listThreads, getThread, decideApproval, runAgentAndWait, callToolDirect,
} from '../fleet/runtime.js';
import { listAutomations, saveAutomation, deleteAutomation, runAutomation, automationRuns } from '../automations/scheduler.js';
import { mcpServers, importServers, removeServer } from './client.js';

const out = v => ({ content: [{ type: 'text', text: typeof v === 'string' ? v : JSON.stringify(v, null, 2) }] });

function schemaToInputSchema(schema = {}) {
  const properties = {};
  const required = [];
  for (const [key, spec] of Object.entries(schema || {})) {
    if (typeof spec === 'string') {
      const optional = spec.endsWith('?');
      const type = optional ? spec.slice(0, -1) : spec;
      properties[key] = { type };
      if (!optional) required.push(key);
    } else if (spec && typeof spec === 'object') {
      const { required: isReq, ...rest } = spec;
      properties[key] = rest;
      if (isReq) required.push(key);
    }
  }
  return {
    type: 'object',
    properties,
    ...(required.length ? { required } : {}),
    additionalProperties: true,
  };
}

function validateToolArgs(args, inputSchema) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    return 'Tool arguments must be a JSON object';
  }
  for (const reqKey of inputSchema.required || []) {
    if (args[reqKey] === undefined || args[reqKey] === null || args[reqKey] === '') {
      return `Missing required argument "${reqKey}"`;
    }
  }
  for (const [key, prop] of Object.entries(inputSchema.properties || {})) {
    const val = args[key];
    if (val === undefined) continue;
    if (prop.type === 'string' && typeof val !== 'string') return `Argument "${key}" must be a string`;
    if (prop.type === 'number' && (typeof val !== 'number' || !Number.isFinite(val))) return `Argument "${key}" must be a number`;
    if (prop.type === 'boolean' && typeof val !== 'boolean') return `Argument "${key}" must be a boolean`;
    if (prop.type === 'object' && (!val || typeof val !== 'object' || Array.isArray(val))) return `Argument "${key}" must be an object`;
    if (prop.type === 'array' && !Array.isArray(val)) return `Argument "${key}" must be an array`;
  }
  return null;
}

export function buildToolSchemas() {
  const specs = {
    list_agents: { scope: 'read', description: 'List all agents', schema: {} },
    get_agent: { scope: 'read', description: 'Get one agent including system prompt', schema: { id: 'string' } },
    upsert_agent: { scope: 'admin', description: 'Create or change an agent manifest', schema: { id: 'string', name: 'string', systemPrompt: 'string' } },
    reset_agent: { scope: 'admin', description: 'Delete runtime override, restore default', schema: { id: 'string' } },
    run_agent: { scope: 'run', description: 'Send a message to an agent and wait for reply', schema: { agentId: 'string', message: 'string', threadId: 'string?', waitSeconds: 'number?' } },
    list_threads: { scope: 'read', description: 'List recent conversations', schema: {} },
    get_thread: { scope: 'read', description: 'Get a conversation with messages', schema: { id: 'string' } },
    decide_approval: { scope: 'admin', description: 'Approve or reject a pending tool call. A money call the customer did not state exactly needs confirmAmount (the amount, or "cancel" for a cancel); one in another currency than the order also needs confirmCurrency (the order currency, with the amount already converted); one the customer withdrew cannot be approved.', schema: { approvalId: 'string', approve: 'boolean', confirmAmount: 'string?', confirmCurrency: 'string?' } },
    call_tool: { scope: 'admin', description: 'Execute any registered tool directly', schema: { name: 'string', arguments: 'object?' } },
    list_mcp_servers: { scope: 'read', description: 'List connected MCP servers', schema: {} },
    import_mcp_server: { scope: 'admin', description: 'Connect another MCP server (HTTP or stdio)', schema: { name: 'string', url: 'string?', command: 'string?', args: 'array?' } },
    remove_mcp_server: { scope: 'admin', description: 'Disconnect an imported MCP server', schema: { name: 'string' } },
    list_automations: { scope: 'read', description: 'List scheduled automations', schema: {} },
    upsert_automation: { scope: 'admin', description: 'Create/update a scheduled automation', schema: { name: 'string', cron: 'string' } },
    run_automation: { scope: 'admin', description: 'Run an automation now', schema: { id: 'string' } },
    automation_runs: { scope: 'read', description: 'Recent run history of an automation', schema: { id: 'string' } },
    delete_automation: { scope: 'admin', description: 'Delete an automation', schema: { id: 'string' } },
  };
  return Object.fromEntries(
    Object.entries(specs).map(([name, s]) => [name, { ...s, inputSchema: schemaToInputSchema(s.schema) }])
  );
}

export { validateToolArgs, schemaToInputSchema };

function buildToolHandlers(principal) {
  const uid = principal.userId;
  const schemas = buildToolSchemas();
  const guard = (scope, fn) => async (args) => {
    if (!can(principal, scope)) return { isError: true, ...out(`Token lacks the "${scope}" scope`) };
    try { return out(await fn(args)); } catch (e) { return { isError: true, ...out(e?.message || String(e)) }; }
  };

  return {
    list_agents: { ...schemas.list_agents, handler: guard('read', () => listAgents(uid).map(({ systemPrompt, ...a }) => a)) },
    get_agent: { ...schemas.get_agent, handler: guard('read', ({ id }) => getAgent(uid, id) || (() => { throw new Error('unknown agent'); })()) },
    upsert_agent: { ...schemas.upsert_agent, handler: guard('admin', a => saveAgentManifest(a)) },
    reset_agent: { ...schemas.reset_agent, handler: guard('admin', ({ id }) => ({ removed: resetAgentManifest(id) })) },
    // round 26: route 'mcp': an outside client's words, so the clinical judge reads every line (fleet/runtime.js startRun)
    run_agent: { ...schemas.run_agent, handler: guard('run', a => runAgentAndWait(uid, a.agentId, a.message, a.threadId, (a.waitSeconds || 120) * 1000, { route: 'mcp' })) },
    list_threads: { ...schemas.list_threads, handler: guard('read', () => listThreads(uid)) },
    get_thread: { ...schemas.get_thread, handler: guard('read', ({ id }) => { const t = getThread(uid, id); if (!t) throw new Error('thread not found'); return t; }) },
    decide_approval: { ...schemas.decide_approval, handler: guard('admin', ({ approvalId, approve, confirmAmount, confirmCurrency }) => decideApproval(uid, approvalId, approve, { via: principal.via, tokenId: principal.tokenId || null }, { confirmAmount: confirmAmount ?? null, confirmCurrency: confirmCurrency ?? null })) },
    call_tool: { ...schemas.call_tool, handler: guard('admin', ({ name, arguments: args }) => callToolDirect(uid, name, args)) },
    list_mcp_servers: { ...schemas.list_mcp_servers, handler: guard('read', () => mcpServers()) },
    import_mcp_server: { ...schemas.import_mcp_server, handler: guard('admin', a => importServers(a)) },
    remove_mcp_server: { ...schemas.remove_mcp_server, handler: guard('admin', async ({ name }) => ({ removed: await removeServer(name) })) },
    list_automations: { ...schemas.list_automations, handler: guard('read', () => listAutomations(uid)) },
    upsert_automation: { ...schemas.upsert_automation, handler: guard('admin', a => saveAutomation(uid, a)) },
    run_automation: { ...schemas.run_automation, handler: guard('admin', ({ id }) => runAutomation(uid, id, 'manual')) },
    automation_runs: { ...schemas.automation_runs, handler: guard('read', ({ id }) => automationRuns(uid, id)) },
    delete_automation: { ...schemas.delete_automation, handler: guard('admin', ({ id }) => ({ removed: deleteAutomation(uid, id) })) },
  };
}

export function installMcpEndpoint(app) {
  const issuer = req => process.env.PUBLIC_URL || `${req.protocol}://${req.headers.host}`;

  // The real tool list for the panel (names, scopes, descriptions only; nothing is run and no token is needed).
  app.get('/api/mcp/tools', (_req, res) => {
    const tools = Object.entries(buildToolHandlers({ userId: 'local', scopes: [] }))
      .map(([name, h]) => ({ name, scope: h.scope, description: h.description }));
    res.json({ endpoint: '/mcp', tools });
  });

  app.post('/mcp', async (req, res) => {
    const principal = verifyBearer(req.headers.authorization);
    if (!principal) {
      return res.status(401)
        .setHeader('WWW-Authenticate', `Bearer resource_metadata="${issuer(req)}/.well-known/oauth-protected-resource"`)
        .json({ error: 'unauthorized' });
    }

    const body = req.body;
    if (!body || body.jsonrpc !== '2.0') {
      return res.status(400).json({ jsonrpc: '2.0', error: { code: -32600, message: 'Invalid JSON-RPC' }, id: body?.id || null });
    }

    const handlers = buildToolHandlers(principal);

    try {
      if (body.method === 'initialize') {
        return res.json({
          jsonrpc: '2.0', id: body.id,
          result: {
            protocolVersion: '2025-03-26',
            serverInfo: { name: 'chandra-fraymus', version: '1.0.0' },
            capabilities: { tools: { listChanged: false } },
          },
        });
      }

      if (body.method === 'tools/list') {
        const tools = Object.entries(handlers).map(([name, h]) => ({
          name,
          description: `${h.description} [scope: ${h.scope}]`,
          inputSchema: h.inputSchema || schemaToInputSchema(h.schema),
        }));
        return res.json({ jsonrpc: '2.0', id: body.id, result: { tools } });
      }

      if (body.method === 'tools/call') {
        const { name, arguments: args } = body.params || {};
        const handler = handlers[name];
        if (!handler) {
          return res.json({ jsonrpc: '2.0', id: body.id, error: { code: -32602, message: `Unknown tool: ${name}` } });
        }
        const validationErr = validateToolArgs(args || {}, handler.inputSchema || schemaToInputSchema(handler.schema));
        if (validationErr) {
          return res.json({ jsonrpc: '2.0', id: body.id, error: { code: -32602, message: validationErr } });
        }
        const result = await handler.handler(args || {});
        return res.json({ jsonrpc: '2.0', id: body.id, result });
      }

      if (body.method === 'notifications/initialized') {
        return res.status(204).end();
      }

      return res.json({
        jsonrpc: '2.0', id: body.id,
        error: { code: -32601, message: `Method not found: ${String(body.method).slice(0, 100)}` },
      });
    } catch (e) {
      return res.json({
        jsonrpc: '2.0', id: body.id,
        error: { code: -32603, message: e?.message || 'Internal error' },
      });
    }
  });
}
