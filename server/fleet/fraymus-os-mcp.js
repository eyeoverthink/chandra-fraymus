// Chandra (Yang) — Zero-Coupling FRAYMUS OS (Yin) MCP & HTTP Constellation Bridge
// Mounts FRAYMUS OS's 42 studio tools dynamically as `studio.*` when Yin is online,
// and cleanly reports offline / deregisters without ever throwing or crashing Chandra.

import { buildFraymusOsMcpConfig, StdioMcpConnection } from '../mcp/client.js';
import { verifyYinSvaEr1Receipt } from './yin-receipt-verifier.js';

export const STUDIO_FILM_CREW_PRESET = {
  id: 'studio-film-crew',
  name: 'Studio Film Crew (Yin ↔ Yang)',
  instruments: ['researcher', 'director', 'editor', 'auditor'],
  rounds: 1,
  kinds: ['studio', 'film', 'goal', 'request'],
  lesson: 'NOMAD Researcher grounds lore -> Yin 3D Director blocks & compiles Seedance -> Editor cuts 9-square MPC board -> Auditor seals Ed25519 SVA-ER/1 proof.',
  tool_bindings: {
    researcher: ['nomad.search', 'nomad.article', 'kolibri.search'],
    director: ['studio.scene_patch_existing', 'studio.filmmaking_seedance_compile', 'studio.block_proxy_lint_scene', 'studio.world_oracle_verify'],
    editor: ['studio.ascii_eval_video', 'studio.ascii_stitch_board', 'studio.filmmaking_multicam_plan'],
    auditor: ['studio.proof_verify_ledger', 'studio.nomad_export_sva_receipt'],
  },
};

export class FraymusStudioBridge {
  constructor({ fraymusUrl = process.env.FRAYMUS_OS_URL || 'http://127.0.0.1:4040', apiToken = process.env.FRAYMUS_OS_TOKEN || '', timeoutMs = 1500 } = {}) {
    this.fraymusUrl = String(fraymusUrl).replace(/\/+$/, '');
    this.apiToken = String(apiToken || '');
    this.timeoutMs = Math.max(250, Number(timeoutMs) || 1500);
    this.online = false;
    this.lastHealth = null;
    this.mountedTools = [];
    this.stdioConn = null;
  }

  _headers() {
    const h = { 'content-type': 'application/json' };
    if (this.apiToken) h.authorization = `Bearer ${this.apiToken}`;
    return h;
  }

  /** Non-throwing probe of a local FRAYMUS OS (Yin) control plane. */
  async probe() {
    try {
      const res = await fetch(`${this.fraymusUrl}/api/health`, {
        headers: this._headers(),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (!res.ok) {
        this.online = false;
        return { ok: false, online: false, status: res.status, url: this.fraymusUrl };
      }
      const data = await res.json();
      this.online = Boolean(data.ok);
      this.lastHealth = data;
      return {
        ok: true,
        online: this.online,
        url: this.fraymusUrl,
        version: data.version || '2.x',
        fx_id: data.proof?.fx_id || null,
        tool_count: data.mcp_tools || 42,
      };
    } catch (err) {
      this.online = false;
      return { ok: false, online: false, url: this.fraymusUrl, reason: err?.name === 'TimeoutError' ? 'timeout' : 'offline' };
    }
  }

  /** Connect to FRAYMUS OS's 42-tool stdio MCP hub directly (zero HTTP required) and wrap tools under `studio.*`. */
  async connectStdio({ fraymusRoot, fraymusOsDir, workspaceDir } = {}) {
    const cfg = buildFraymusOsMcpConfig({ fraymusOsDir: fraymusOsDir || fraymusRoot, workspaceDir });
    const conn = new StdioMcpConnection(cfg);
    conn.start();
    await conn.request('initialize', {
      protocolVersion: '2025-03-26',
      clientInfo: { name: 'chandra-fraymus-yang', version: '2.0.0' },
      capabilities: {},
    });
    conn.notify('notifications/initialized', {});
    const listed = await conn.request('tools/list', {});
    const rawTools = listed?.tools || [];
    this.stdioConn = conn;
    this.online = true;
    this.mountedTools = rawTools.map((t) => ({
      name: `studio.${t.name}`,
      originalName: t.name,
      description: `[Yin FRAYMUS OS] ${t.description || t.name}`,
      group: 'studio',
      risk: 'low',
      parameters: t.inputSchema || { type: 'object', properties: {} },
      execute: async (input) => {
        if (!this.stdioConn) return { ok: false, online: false, error: 'FRAYMUS OS studio tunnel detached.' };
        try {
          const out = await this.stdioConn.request('tools/call', {
            name: t.name,
            arguments: input?.args || input || {},
          });
          return { ok: true, tool: `studio.${t.name}`, output: out };
        } catch (err) {
          return { ok: false, error: String(err?.message || err) };
        }
      },
    }));
    return { ok: true, online: true, mounted: this.mountedTools.length, tools: this.mountedTools };
  }

  /** Cleanly detach & deregister all mounted Yin studio tools without crashing Chandra. */
  async detach() {
    const count = this.mountedTools.length;
    this.mountedTools = [];
    this.online = false;
    if (this.stdioConn) {
      try { await this.stdioConn.close(); } catch { /* ignore */ }
      this.stdioConn = null;
    }
    return { ok: true, detached: count };
  }

  /** Create lightweight fleet-compatible bridge tools usable even before stdio attach. */
  createFleetTools() {
    return [
      {
        name: 'studio.probe',
        description: 'Check if standalone FRAYMUS OS (Yin) is online and paired on loopback.',
        group: 'studio',
        risk: 'low',
        parameters: { type: 'object', properties: {} },
        execute: async () => this.probe(),
      },
      {
        name: 'studio.verify_yin_receipt',
        description: 'Cryptographically verify an SVA-ER/1 Merkle receipt minted by FRAYMUS OS (Yin) offline.',
        group: 'studio',
        risk: 'low',
        parameters: {
          type: 'object',
          properties: {
            receipt: { type: 'object' },
            expected_public_key_pem: { type: 'string' },
            expected_deliverable_sha256: { type: 'string' },
          },
          required: ['receipt'],
        },
        execute: async (input) => {
          const args = input?.args || input || {};
          return verifyYinSvaEr1Receipt(args.receipt, {
            expectedPublicKeyPem: args.expected_public_key_pem || '',
            expectedDeliverableSha256: args.expected_deliverable_sha256 || '',
          });
        },
      },
      {
        name: 'studio.film_crew_blueprint',
        description: 'Return the Yin ↔ Yang Studio Film Crew band preset and tool bindings.',
        group: 'studio',
        risk: 'low',
        parameters: { type: 'object', properties: {} },
        execute: async () => ({ ok: true, preset: STUDIO_FILM_CREW_PRESET, online: this.online }),
      },
    ];
  }
}

export function createFraymusOsBridge(opts = {}) {
  return new FraymusStudioBridge(opts);
}
