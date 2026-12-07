// Chromium's own sandbox stays on (red-team R7, 2026-12-07). Agent browsing visits attacker-chosen pages, and with
// --no-sandbox a renderer exploit runs as the Windows user. Chromium's sandbox works on Windows and macOS and for a
// non-root Linux user. The only case that needs it off is Chromium as root on Linux (the Docker image), and that is an
// explicit opt-in: CHANDRA_BROWSER_NO_SANDBOX=1 (set in the Dockerfile), which logs a warning once per process.
let warned = false;

/** Extra Chromium args for the sandbox policy: [] normally, ['--no-sandbox', …] only with the explicit opt-in. */
export function chromiumSandboxArgs({ env = process.env, log = console.warn } = {}) {
  if (env.CHANDRA_BROWSER_NO_SANDBOX !== '1') return [];
  if (!warned) {
    warned = true;
    log('[browser] CHANDRA_BROWSER_NO_SANDBOX=1: Chromium runs WITHOUT its sandbox; a renderer exploit on any page an agent opens runs with this process\'s rights. Use only in a container.');
  }
  return ['--no-sandbox', '--disable-setuid-sandbox'];
}
