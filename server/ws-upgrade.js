import { allowedRequest } from './local-http.js';
import { authorizeUpgrade } from './mcp/auth.js';

/**
 * HTTP upgrade handler for the WebSocket endpoints. Upgrades get the same Host/Origin boundary as HTTP
 * (allowedRequest) and the same token rule as /api (authorizeUpgrade: Authorization header or a `bearer.<token>`
 * subprotocol; /ws/extension needs CHANDRA_EXTENSION_KEY instead). Until 2026-12-07 an upgrade checked only the
 * boundary, so any non-browser client (no Origin) with the public Host got /ws, /ws/obs and /ws/extension.
 *
 * routes: { '/ws': ws => ..., '/ws/obs': ws => ..., ... } — called with (ws, req) after a successful upgrade.
 */
export function createUpgradeHandler({ wss, isReady = () => true, routes }) {
  return (req, socket, head) => {
    const refuse = (code, text) => {
      try { socket.end(`HTTP/1.1 ${code} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n${code === 401 ? 'WWW-Authenticate: Bearer\r\n' : ''}\r\n`); } catch {}
      socket.destroy();
    };
    if (!isReady()) return refuse(503, 'Service Unavailable');
    if (!allowedRequest(req)) return refuse(403, 'Forbidden');
    let pathname;
    try { pathname = new URL(req.url, 'http://local').pathname; } catch { return refuse(400, 'Bad Request'); }
    const route = Object.hasOwn(routes, pathname) ? routes[pathname] : null;
    if (!route) return refuse(404, 'Not Found');
    const auth = authorizeUpgrade(req, pathname);
    if (!auth.ok) return refuse(auth.status, 'Unauthorized');
    req.principal = auth.principal || undefined;
    wss.handleUpgrade(req, socket, head, ws => route(ws, req));
  };
}
