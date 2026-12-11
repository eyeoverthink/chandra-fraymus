# Chandra-FRAYMUS — Architecture & Routing Guide

Autonomous multi-agent runtime (Express + WebSocket on `:8787`, SQLite WAL in `data/chandra.db`) + Vite/React 19 frontend (`client/`).

> Historical session notes and full subsystem inventory (594 KB) were archived to [docs/archive/CLAUDE-HISTORY.md](docs/archive/CLAUDE-HISTORY.md) to keep agent context lean.

## Quick Commands
- `npm run dev` — Express server (`:8787`) + Vite client (`:5173`)
- `npm run server` — Server only
- `npm run build && npm start` — Production client build + production server
- `npm test` — Full test suite via `scripts/run-tests.mjs` (scratch `CHANDRA_DATA_DIR` isolation)

## Core Subsystems
- **Runtime & HTTP Boundary:** `server/index.js`, `server/app.js`, `server/config.js`, `server/local-http.js` (strict Host/Origin/`Sec-Fetch-Site` allowlist in both dev and production; never wildcard CORS), `server/lifecycle.js`, `server/data-lock.js`
- **Local UI trust:** `server/local-operator.js` — UI pairing (`CHANDRA_UI_PAIRING`) is on by default under `NODE_ENV=production` (page cookie only via `node scripts/ui-pair-url.mjs`; `CHANDRA_UI_PAIRING=0` opts out), opt-in (`=1`) in dev. Refused admin writes leave coalesced `admin_audit_denied` receipts (`server/mcp/auth.js`).
- **Phone bridge:** `server/phone/` (`bridge.js` tailnet-only IP-bound listener, `PHONE_BRIDGE=1`; `mcp.js` five phone tools only; `inbox.js`/`process.js` saves; phone tokens `kind='phone'` in `server/mcp/auth.js`, made by `scripts/phone-token.mjs`). Off by default; restart is the owner's call.
- **Database:** `server/db.js` (WAL + `synchronous = NORMAL`), `server/db-migrate.js`
- **Auth & MCP:**
  - `server/mcp/auth.js` — OAuth2 `client_credentials`, scoped PATs (`read`/`run`/`admin`), `verifyBearer`, fail-closed `requireApiAuth` for network-exposed production deployments and `/api/access/*`
  - `server/mcp/server.js` — Streamable HTTP `/mcp` server with full JSON Schema advertisement and runtime argument validation
  - `server/mcp/client.js` — External MCP client supporting **both HTTP and stdio** transports (including mounting `fraymus-unified-os` via `gateway/mcp-hub.mjs`)
- **Agent Fleet & Receipts:** `server/fleet/runtime.js`, `server/fleet/bus.js`, `server/fleet/receipts.js` (`@eyeoverthink/sva-gate` `SVA-ER/1`), `server/fleet/route-crystallizer.js`, `server/bands/`
- **Execution Sandbox:** `server/sandbox/docker.js` (immutable `sha256:` pinned images, `--network=none`, `--read-only`, `65534:65534`, `CapDrop: ALL`, post-start verification & quarantine)
- **Cartoon show:** `server/media/cartoon/` (written 2D style → series, checked character/prop/location sheets, scene stills at scale, voiced two-part episodes on Wan 2.2; see the archive section)
- **Intelligence & Workflows:** `server/intelligence/` (CTRNN worker, OPEG, facts, memory), `server/workflow/engine.js`, `server/automations/scheduler.js`
- **Crypto Identity:** `server/fraymus/core/identity.js` (Ed25519 + small-order public key rejection)

## Connecting `fraymus-unified-os` over Stdio MCP
Mount `eyeoverthink/fraymus-unified-os` (zero-dep WASM audio DSP, ASCII 9-square video editor, 3D Block-Proxy previz, and pure-JS REA forensics) via `config/mcp-servers.json` (see `config/mcp-servers.example.json`) or `buildFraymusOsMcpConfig()` in `server/mcp/client.js`.
