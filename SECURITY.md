# Security policy

Chandra-FRAYMUS is a local-first runtime: an Express and WebSocket server on `127.0.0.1:8787`, a SQLite database in
`data/chandra.db`, and a React client. It runs agents that can read files, call tools, spend money through connectors and
generate media, so the security model is mostly about who may ask it to do things and what it may reach.

The full threat model is in [docs/THREAT-MODEL.md](docs/THREAT-MODEL.md). This file is the short version plus how to report.

## Reporting a vulnerability

Please report privately. Do not open a public issue for anything exploitable.

1. Preferred: open a private advisory on GitHub, at
   `https://github.com/eyeoverthink/chandra-fraymus/security/advisories/new` (Security tab, "Report a vulnerability").
2. If you cannot use GitHub advisories, contact the repository owner through the address on their GitHub profile and put
   "Chandra security" in the subject. Do not send exploit details over an unencrypted channel you do not trust.

Include: what you found, the route or file, the exact request or steps, the mode you ran in (dev loopback, production with
pairing, network-exposed), the commit, and what an attacker gains. A proof of concept that only reads is plenty; please do
not run anything destructive against a machine you do not own.

Targets, not guarantees (this is a one-owner project): an acknowledgement within 3 working days, a first assessment within
10, and a fix or a written reason within 30 for anything high or critical. Reporters who want credit get it. There is no
bounty programme.

## Supported versions

Only the current `master` branch is supported. There are no maintained release branches.

## Scope

In scope: the server in `server/`, the scripts in `scripts/`, the client in `client/`, the MCP server and client, the
browser extension in `extension/`, and the default configuration.

Out of scope: attacks that need code execution as the same OS user that runs Chandra (that user already owns the data
directory and the keys), denial of service by a person who is allowed to start jobs, third-party services Chandra calls,
and findings in `node_modules`.

## The short model

- **Default posture.** The server binds to loopback, refuses any `Host` or `Origin` that is not an exact allowed value, and
  refuses `Sec-Fetch-Site: cross-site`. There is no wildcard CORS (`server/local-http.js`).
- **Who can write.** An admin write on loopback needs the page cookie plus a same-origin browser request, or this boot's
  operator secret in `X-Chandra-Operator`, or a bearer token with the `admin` scope (`server/local-operator.js`,
  `server/mcp/auth.js`). In production UI pairing is on by default.
- **Network exposure.** A non-loopback client socket, a request that carries proxy headers (nginx, cloudflared, `tailscale
  serve`), a production deployment bound to a non-loopback `HOST`, `CHANDRA_LOOPBACK_TRUST=0` or `CHANDRA_REQUIRE_API_AUTH=1`
  makes `/api` and WebSocket upgrades fail closed without a valid bearer token; `/mcp` always requires a bearer token.
- **Tools.** Tools that send, post, spend or reach an arbitrary URL ask a person unless they say they are read-only
  (`server/fleet/tool-select.js`). Server-side fetches go through `publicFetch`, which checks every redirect hop
  (`server/safe-fetch.js`). Process execution is shell-free (`server/safe-exec.js`). Generated code runs in a Docker
  sandbox with no network (`server/sandbox/docker.js`).
- **Secrets.** Signing seeds and identity keys live in `data/keys/`, denied to every agent file tool, with an owner-only ACL
  (and DPAPI on Windows) (`server/key-store.js`).
- **Evidence.** Admin writes and refused admin writes leave signed, chained receipts (`server/fleet/receipts.js`).

## Known gaps (open at the time of writing)

These come from the round-10 outside-in review (`F:\Claude-Work\r10-rea-redteam\REPORT.md`) and the notes below. They are
listed here so nobody has to guess; none is fixed by this document.

1. **Loopback reads are open in dev mode.** With no token configured and `CHANDRA_UI_PAIRING` off, 165 of 209 probed `GET`
   routes answered without a credential, including `GET /api/access` (token ids, names, scopes), `/api/email/status`,
   `/api/email/drafts`, `/api/health` (workspace path) and `/api/fleet/tools`. Any local process can read them.
2. **`GET /api/ui/session` gives the UI token and cookie to any local caller** when pairing is off.
3. **Generated media is served `Cache-Control: public, max-age=86400`** and listed by unauthenticated routes.
4. **Header hygiene:** `X-Powered-By` and `X-Gateway-Version` fingerprint the server; some operational routes send no
   `Cache-Control`.
5. **Static analysis findings.** `node scripts/security-scan.mjs .` lists leads by severity; see the threat model for the
   latest count. They are leads, not confirmed vulnerabilities.

## Running the scanner

Chandra ships its own code scanner, `security.scan` (CLI and fleet tool):

```
node scripts/security-scan.mjs <folder> --out report.sarif
```

It writes SARIF 2.1.0 (upload it to GitHub code scanning, or open it in any SARIF viewer) and prints a short summary by
severity. It is read-only, never runs the scanned code, makes no network call, and compares dependencies with a bundled,
partial advisory snapshot instead of a live feed. It is a pattern and taint-lite engine: treat findings as leads.
