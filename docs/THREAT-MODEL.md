# Chandra-FRAYMUS threat model

Written 2026-12-09 from the code in this repository and the round-10 outside-in review
(`F:\Claude-Work\r10-rea-redteam\REPORT.md`). It describes what is protected, where the trust boundaries are, what
could go wrong at each (STRIDE), which controls exist today, and what is still open. Where a statement depends on a file,
the file is named so it can be checked. Reporting instructions are in [SECURITY.md](../SECURITY.md).

## 1. What Chandra is, for threat purposes

One Node process (`server/index.js`, Express plus WebSocket, port 8787) owns a SQLite database (`data/chandra.db`), a keys
folder (`data/keys/`), generated media, and a fleet of agents that call tools. It also talks to: a browser UI (React,
served by the same process), a browser extension (WebSocket `/ws/extension`), local model servers (Ollama, ComfyUI), media
and training workers on other machines (`scripts/worker/`, one GPU lock), external services through connectors (Shopify,
Printify, e-mail, SMS, social, deploy targets), external MCP servers (HTTP and stdio, `server/mcp/client.js`), an MCP
server of its own (`/mcp`), a Docker sandbox for model-written code, and a UDP mesh to a Raspberry Pi node (`fmp1`, port
47100) over the owner's tailnet.

Single-owner by design: there are no end-user accounts. "Users" are the operator, bearer-token holders (scopes `read`, `run`,
`admin`), and, for the clinic and support features, customers whose data the operator holds.

## 2. Assets

| Asset | Where | Why it matters |
|---|---|---|
| Signing seed and identity keys (Ed25519) | `data/keys/` (`server/key-store.js`) | Forge receipts and identity; receipts are the audit trail |
| Operator secret and UI cookie value | memory plus `data/keys/operator-secret.txt` (`server/local-operator.js`) | Unlocks tokenless admin writes |
| API tokens (PATs) and OAuth clients | `data/chandra.db`, stored as SHA-256 hashes (`server/mcp/auth.js`) | Remote access at a chosen scope |
| Connector credentials (Shopify, Printify, mail, SMS, social, deploy) | environment and secret files, never in the client bundle | Spend money, send as the operator, publish |
| Customer and patient data (clinic, support, commerce) | `data/chandra.db` | Privacy law exposure; PHI sealing in `server/privacy/` |
| Agent memory, facts, reflections, drafts | `data/chandra.db` | Private content; poisoning changes agent behaviour |
| Generated media and client work | `data/` media folders | Client confidentiality |
| The host machine | the operator's PC and the owner's other machines | A tool that runs code or spawns a process is a path onto it |
| Receipts and the admin audit log | `server/fleet/receipts.js` | Proof of who did what; tampering hides abuse |

## 3. Actors

- **Operator**: the person at the machine. Trusted.
- **Local process / other OS user on the same host**: not the operator; can reach loopback.
- **Web page in the operator's browser**: untrusted code that can send requests to loopback (CSRF, DNS rebinding).
- **Remote caller with a token**: trusted to the token's scope.
- **Network attacker**: reaches the port only if the server is exposed (proxy, tunnel, tailnet, non-loopback bind).
- **Agent and model output**: untrusted. A model can be steered by web pages, e-mails, documents and tool results.
- **Third-party content**: web pages, MCP servers, packages, worker replies, mesh peers.

## 4. Trust boundaries and data flow

```
 browser page / extension --(1) loopback HTTP+WS--> Express :8787 --(3) tools--> connectors / fetch / exec / files
        ^                                              |  |  |
   (2) pairing, cookie, tokens                         |  |  +--(5) Docker sandbox (no network)
                                                       |  +-----(6) workers (GPU, media) over SSH / HTTP
   remote caller with PAT --(4) /api, /mcp-->  -------+
   external MCP servers <--(7)--> mcp/client.js          mesh peer (Pi) <--(8) UDP fmp1, tailnet--> hive-mesh
```

1. **Loopback listener** (`server/local-http.js`, `server/app.js`).
2. **Local operator trust**: pairing, page cookie, operator secret (`server/local-operator.js`).
3. **Tool boundary**: agent -> tool -> outside world (`server/fleet/tool-select.js`, `safe-fetch.js`, `safe-exec.js`).
4. **Token and MCP boundary**: bearer tokens, OAuth `client_credentials`, `/mcp` (`server/mcp/`).
5. **Sandbox**: model-written code (`server/sandbox/docker.js`, app-builder tests under `node --permission`).
6. **Workers**: other machines that run jobs (`scripts/worker/`, GPU lock).
7. **External MCP servers** mounted over HTTP or stdio (`server/mcp/client.js`).
8. **Tailnet and mesh**: Tailscale reachability and the `fmp1` UDP link (`server/intelligence/fmp1-node.js`).

## 5. STRIDE by boundary

S spoofing, T tampering, R repudiation, I information disclosure, D denial of service, E elevation of privilege.

### B1. Loopback listener

| | Threat | Existing control | Gap |
|---|---|---|---|
| S | A web page or another host pretends to be the UI (DNS rebinding, wrong Host) | Exact Host allow-list (loopback and port, production allow-list only), exact Origin allow-list, `Sec-Fetch-Site` refusal; verified 403 for bad Host, Origin and cross-site | None known; the allow-list is the only barrier for read routes |
| T | Cross-site POST changes state (CSRF) | Same checks plus SameSite=Strict page cookie for admin writes | Cookie is handed out by `/api/ui/session` when pairing is off (see B2) |
| I | Tokenless GET reads data | Origin and Host checks only | **Open (REA M-1):** with no token configured and pairing off, 165 of 209 probed GET routes answer without a credential: `/api/access` (token ids, names, scopes), `/api/email/status`, `/api/email/drafts`, `/api/health` (workspace path), `/api/settings/diagnostics`, `/api/fleet/tools`, `/api/gateway/catalog`, `/api/shopper/runs`, `/api/commerce/config`. No secret value appeared in sampled bodies. Any local process can read them. |
| I | Cached media | none | **Open (REA M-3):** `/media` and `/video` send `Cache-Control: public, max-age=86400`; URLs are listed by unauthenticated routes |
| I | Fingerprinting | rate limit headers, nosniff, frame deny, no-referrer | `X-Powered-By`, `X-Gateway-Version` sent; some ops routes lack `Cache-Control` (REA L-1, L-2) |
| D | Flooding | Rate limit (600 per window, header counter); readiness gate while starting or stopping | Local only; not designed against a hostile local process |
| E | n/a at this layer | | |

### B2. Local operator trust (pairing, cookie, operator secret)

| | Threat | Existing control | Gap |
|---|---|---|---|
| S | Any local caller becomes the operator | Admin writes need page cookie plus same-origin browser request, or `X-Chandra-Operator` (random per boot, file is owner-only, in the keys folder that agent file tools cannot read), or an `admin` token. A sandboxed app test suspends the browser path and requires the secret for every tokenless request. | **Open (REA M-2):** `GET /api/ui/session` returns the UI token and cookie to any loopback caller when `CHANDRA_UI_PAIRING` is off (dev default). The boundary is then "can reach port 8787". |
| T | A model-written test calls Chandra's own admin API (the R5-1 attack) | Sandboxed child has no network; sandbox window on top | Relies on the sandbox staying offline |
| R | Admin writes with no record | Every admin write, and every refused admin write (coalesced), leaves a signed chained receipt | Receipts are as safe as `data/keys/` |
| E | Pairing link leaked | One-time short-lived code in the URL, never the secret itself; pairing on by default under `NODE_ENV=production` (`CHANDRA_UI_PAIRING=0` opts out) | Opt-out exists; dev mode is off |

### B3. Tool boundary (agents, tools, connectors)

| | Threat | Existing control | Gap |
|---|---|---|---|
| S | Prompt injection makes an agent act as the operator | Outbound or side-effecting tools ask a person unless explicitly read-only (`needsApproval`); approvals record a subject so one customer's approval cannot cover another; tool results from the web are marked untrusted | The approval is only as good as the person reading it; the label `risk: 'safe'` is historical and does not exempt a tool |
| T | Tool writes files or runs commands from model text | `safe-exec` is shell-free with allow-lists; file tools deny `data/keys/` and secret paths; workspace confinement tests | Many tools (760 at the 2026-12-07 audit); each new tool needs the egress label |
| I | Data leaves via a fetch tool | `publicFetch` resolves once, pins the address, checks every redirect hop, drops auth on cross-origin redirects; tools that reach the network carry `network: 'external'` (a test enforces it); PHI and PII sealing before text goes to a model | Tools outside the registry's factories are not covered by the egress test |
| R | Agent action cannot be attributed | Ledger, receipts (`SVA-ER/1`), approval rows | Receipts prove a record was signed, not that the action was wise |
| D | Runaway loops spend money or time | Budgets, restart rules, daemon limits | Cost caps depend on connector configuration |
| E | Agent reaches admin routes through its own server | Self-calls carry `X-Chandra-Internal`; loopback redirects replayed by fetch were closed (R3 V3) | A new tool that uses raw `fetch` bypasses `publicFetch` |

### B4. Tokens, OAuth and the MCP server

| | Threat | Existing control | Gap |
|---|---|---|---|
| S | Stolen or guessed token | Tokens stored as SHA-256 hashes, constant-time compare, scopes `read` `run` `admin`, expiry, failure throttling (10 per minute per address), OAuth `client_credentials` only | Tokens are bearer secrets: transport must be TLS when exposed |
| T | Replay or scope widening | Scope chosen per route and method (`apiScopeFor`); `/mcp` validates arguments against the advertised JSON Schema | Route-to-scope map must be kept current for new routes |
| I | Token list readable | Admin gate when exposed | **Open:** `GET /api/access` is open on loopback in dev mode (REA M-1) |
| D | Auth endpoint brute force | Throttle above | Per-address only |
| E | A `read` token calls a write | Same scope check; WebSocket upgrades use the same rule (`/ws/extension` also needs its pairing key) | None known |

### B5. Sandbox

| | Threat | Existing control | Gap |
|---|---|---|---|
| E | Model-written code escapes or reaches the network | Docker run with immutable `sha256:` pinned images, `--network=none`, read-only root, `65534:65534`, `CapDrop: ALL`, tmpfs `noexec`, 256 MB memory, 15 s limit, 32 KB output, post-start verification and quarantine; app-builder tests use `node --permission` without network | Docker daemon compromise is out of scope; Windows `node --permission` is less strict than the container |
| D | Fork bombs, large output | Memory, time and output caps | |
| I | Test reads keys | Keys folder outside `--allow-fs-read` | |

### B6. Workers (media, GPU, training)

| | Threat | Existing control | Gap |
|---|---|---|---|
| S | A fake worker answers jobs | Workers are chosen from configured hosts; reached over SSH tunnels or the private network | **Gap:** job replies are trusted data; no signed worker replies |
| T | Poisoned model output or media | Output validation for images; hashed bundles for training hand-off | Weights are not signature-checked on load |
| D | Two jobs fight for the GPU | One GPU lock file on the main PC | A stale lock blocks work until cleared |
| I | Job inputs leave the machine | Workers are the owner's own machines; PHI sealing before outside calls | Clinic data must not be sent to a worker not on the owner's network |

### B7. External MCP servers

| | Threat | Existing control | Gap |
|---|---|---|---|
| E | A mounted server runs code or lies | Import is an admin write (receipted); stdio servers start from a reviewed config (`config/mcp-servers.json`); results are untrusted data | A stdio server runs as the Chandra user: only mount code you trust |
| T | Tool descriptions steer the agent (tool poisoning) | Approvals on outbound tools; results marked untrusted | Descriptions are shown to the model; review them at import |

### B8. Tailnet and mesh

| | Threat | Existing control | Gap |
|---|---|---|---|
| S | A device on the tailnet impersonates the Pi node | Mesh peers carry node ids and keys (Ed25519 identity); UDP port is not forwarded to the internet | **Gap:** a compromised tailnet member can send UDP to the port; the mesh is for telemetry and digests, treat it as untrusted input |
| I | Tailnet reaches the HTTP port | Server binds loopback; `tailscale serve` connects from 127.0.0.1 with proxy headers, which switches API auth to fail closed | Do not bind `0.0.0.0` in dev: the process refuses outside production |
| D | Multicast on the wrong NIC | Fixed once (one-way link was multicast on the wrong NIC) | |

## 6. Cross-cutting threats

- **Supply chain.** npm packages, pip packages, model weights, MCP servers. Control: `package-lock.json`, pinned Docker image
  digests. Gap: no automated advisory check in CI; `security.scan` carries a small offline snapshot only.
- **Secrets in source.** Control: secrets load from environment or `data/keys/`; the client bundle was scanned clean in round 10.
  The scanner's high-entropy and key-prefix rules cover regressions.
- **Local database.** SQLite is not encrypted at rest; anyone with the OS user's file access reads it. Same-user attacks are
  out of scope (see SECURITY.md).
- **Static-analysis leads.** `security.scan` run on this repository on 2026-12-09 reported 157 leads
  (critical 0, high 97, medium 47, low 13): path-traversal 66, unsafe-eval 28, missing-auth 25, weak-hash 13,
  reflected-xss 9, ssrf 5, open-redirect 4, sql-injection 3. They are pattern leads with known false positives (for example
  paths already confined by a helper, or MD5 and SHA-1 used for ETags and ids); none has been triaged yet.

## 7. Open items, in the order to fix them

1. Gate the whole `/api` GET surface behind the local-operator check (or at least `/api/access*`, `/api/email/*`,
   `/api/commerce/*`, `/api/shopper/*`, `/api/fleet/tools`, `/api/gateway/catalog`) and correct the comment in
   `server/mcp/auth.js` that says `/api/access` GETs "keep their own admin gate" (REA M-1).
2. Turn `CHANDRA_UI_PAIRING` on by default whenever more than one local principal can reach the port, and bind the UI token to a
   per-process secret delivered only through the pairing fragment (REA M-2).
3. `Cache-Control: private, no-cache` and the UI token on `/media`, `/video`, `/audio` (REA M-3).
4. `app.disable('x-powered-by')`, drop `X-Gateway-Version`, one `no-store` default for `/api/*` (REA L-1, L-2).
5. Triage the 157 scanner leads, starting with the 5 `ssrf`, 3 `sql-injection` and 9 `reflected-xss` results.
6. Sign worker replies, and verify model weights by hash on load.
7. Add `security.scan` with a SARIF upload to CI.

## 8. Review cadence

Update this file when a boundary changes (a new listener, connector class, worker type or token scope) and after each
red-team round. The last review was the round-10 outside-in pass of 2026-12-09.
