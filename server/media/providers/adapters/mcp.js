/**
 * MCP provider: one tool per capability on a server Chandra has mounted (config/mcp-servers.json or an import).
 * Instance: { server, tools: { <capability>: <tool> }, fileArg: 'base64' | 'path', argMap?: { ours: theirs } }.
 * Results: image/audio content items (base64), embedded resources with a blob, or a link (resource_link, or an https
 * URL in text) that is downloaded with the usual caps.
 */
import { readFileSync } from 'node:fs';
import { basename, extname } from 'node:path';
import { downloadCapped, saveMedia, KIND_OF, isPrivateUrl } from '../fetch-safe.js';
import { redact } from '../secrets.js';

const VIDEO_EXT = new Set(['.mp4', '.webm', '.mov']);

export function createMcpAdapter({ callServerTool, mcpServers, toolsOf }) {
  function buildArgs(i, input) {
    const args = {};
    for (const [k, v] of Object.entries(input)) {
      if (v == null || v === '') continue;
      if (k === 'image' || k === 'mask') {
        args[k] = i.fileArg === 'path' ? `/${VIDEO_EXT.has(extname(v).toLowerCase()) ? 'video' : 'media'}/${basename(v)}` : readFileSync(v).toString('base64');
      } else args[k] = v;
    }
    for (const [ours, theirs] of Object.entries(i.argMap || {})) if (ours in args) { args[theirs] = args[ours]; delete args[ours]; }
    return args;
  }

  async function filesFrom(result, kind, outDir, signal, allowPrivate) {
    const files = [];
    for (const c of result?.content || []) {
      if ((c.type === 'image' || c.type === 'audio') && c.data) files.push(saveMedia(Buffer.from(c.data, 'base64'), { kind, outDir, declared: c.mimeType }));
      else if (c.type === 'resource' && c.resource?.blob) files.push(saveMedia(Buffer.from(c.resource.blob, 'base64'), { kind, outDir, declared: c.resource.mimeType }));
      else if (c.type === 'resource_link' && /^https?:/i.test(c.uri || '')) files.push(await downloadCapped(c.uri, { kind, outDir, signal, allowPrivate }));
      else if (c.type === 'text' && !files.length) {
        const url = /https?:\/\/[^\s"'<>)]+/i.exec(c.text || '')?.[0];
        if (url) { try { files.push(await downloadCapped(url, { kind, outDir, signal, allowPrivate })); } catch { /* text with an unrelated link */ } }
      }
    }
    return files;
  }

  return {
    capabilities: i => Object.keys(i.tools || {}),

    async status(i) {
      const s = mcpServers().find(x => x.name === i.server);
      if (!s || s.status !== 'connected') return { ready: false, why: `MCP server ${i.server} is not connected` };
      const listed = new Set(toolsOf(i.server));
      const missing = Object.values(i.tools || {}).filter(t => !listed.has(t));
      if (missing.length) return { ready: false, why: `MCP server ${i.server} does not list ${missing.join(', ')}` };
      return { ready: true, why: '' };
    },

    async run(i, capability, input, ctx) {
      const tool = i.tools?.[capability];
      if (!tool) throw new Error(`this provider has no tool for ${capability}`);
      try {
        ctx.onProgress?.('calling', 0.1);
        const result = await callServerTool(i.server, tool, buildArgs(i, input));
        if (result?.isError) throw new Error(`the MCP tool failed: ${(result.content || []).map(c => c.text || '').join(' ').slice(0, 300)}`);
        const srv = mcpServers().find(x => x.name === i.server);
        const allowPrivate = !srv || srv.transport !== 'http' || isPrivateUrl(srv.target);   // stdio and LAN servers may hand back local links
        const files = await filesFrom(result, KIND_OF[capability], ctx.outDir, ctx.signal, allowPrivate);
        if (!files.length) throw new Error('the MCP tool returned no media');
        return { files: files.map(f => ({ path: f.path, mime: f.mime })), meta: { server: i.server, tool } };
      } catch (e) {
        throw new Error(redact(e?.message || String(e)));
      }
    },
  };
}

let real = null;
async function adapter() {
  if (!real) { const m = await import('../../../mcp/client.js'); real = createMcpAdapter({ callServerTool: m.callServerTool, mcpServers: m.mcpServers, toolsOf: m.mcpToolNames }); }
  return real;
}

export default {
  capabilities: i => Object.keys(i.tools || {}),
  status: async i => (await adapter()).status(i),
  run: async (...a) => (await adapter()).run(...a),
};
