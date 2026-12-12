// A stand-in for the Docker DAST runner (server/security/dast/docker-runner.js), injected in tests. It speaks the same
// interface ({ health, run }) and answers each planned probe from a fake app function, returning stdout in the probe
// program's own line format, so everything after the runner (parsing, PHI check, verdicts, storage) is exercised.
// It runs no code from the repo it is given.

/**
 * app(probe) -> { status, body?, location?, error?, hang? } | undefined (no answer). `health`: the health() result.
 * `fail`: an Error to throw from run() (with an optional dastAudit). `ready`: false to simulate an app that never
 * listens. `termination`: override ('timeout', 'app-exited', ...). Every call is recorded in `calls`.
 */
export function createFakeDastRunner({ app = () => ({ status: 401 }), health = { available: true, engineId: 'fake-engine' }, fail = null, ready = true, termination = 'exit', cleanup = { confirmed: true, removed: ['fake'] } } = {}) {
  const calls = { health: 0, runs: [] };
  return {
    kind: 'fake', calls,
    async health() { calls.health++; return typeof health === 'function' ? health() : health; },
    async run(args) {
      calls.runs.push(args);
      if (fail) throw fail;
      const lines = [];
      if (termination === 'app-exited') return { termination, exitCode: 1, stdout: '', treeHash: 'f'.repeat(64), engineId: 'fake-engine', cleanup, ms: 5 };
      if (!ready) lines.push(JSON.stringify({ type: 'not-ready', ms: 30000 }));
      else {
        lines.push(JSON.stringify({ type: 'ready', ms: 12 }));
        for (const p of args.plan.probes) {
          const r = app(p);
          if (!r || r.hang) continue;
          const body = Buffer.from(r.body == null ? '' : typeof r.body === 'string' ? r.body : JSON.stringify(r.body));
          lines.push(JSON.stringify({ type: 'probe', id: p.id, status: r.error ? null : r.status, error: r.error, login: !!(r.location && /login/i.test(r.location)), b64: body.toString('base64'), bytes: body.length, truncated: false, ms: 1 }));
        }
        if (termination === 'exit') lines.push(JSON.stringify({ type: 'done' }));
      }
      return { termination, exitCode: termination === 'exit' ? 0 : null, stdout: lines.join('\n') + '\n', treeHash: 'f'.repeat(64), engineId: 'fake-engine', copied: { files: 3, bytes: 100, leftOut: { secrets: 1, links: 0, other: 0 } }, cleanup, ms: 5 };
    },
  };
}
