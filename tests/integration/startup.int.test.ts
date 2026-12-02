/**
 * @fileoverview Server startup against malformed config, through the real entry
 * points: the source entry on Bun and the built entry on Node. A bad
 * FAA_CLAMP_LIMITS or FAA_DATABASE_URL must stop startup behind the framework's
 * configuration banner (exit 1, the variable named, no stack), and a malformed
 * FAA_REDACT_OWNER_PII must never stop it — it resolves to redacted.
 * @module tests/integration/startup.int.test
 */

import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, delimiter, join } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildFixtureDb } from '../fixtures/build-fixture-db.js';
import { withStdioServer } from '../fixtures/stdio-client.js';

const exec = promisify(execFile);
const root = new URL('../../', import.meta.url).pathname;
let scratch: string;
let mirrorPath: string;

/**
 * The spawned server's environment: no inherited FAA_* or DEBUG values, logs in
 * scratch, and the fixture index. bunfig's `run.bun` prepends a node→Bun shim to
 * PATH; dropping it keeps `node` real Node under the Bun test lane.
 */
function environment(overrides: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (key !== 'DEBUG' && !key.startsWith('FAA_')) env[key] = value;
  }
  return {
    ...env,
    PATH: process.env.PATH?.split(delimiter)
      .filter((entry) => !basename(entry).startsWith('bun-node-'))
      .join(delimiter),
    MCP_TRANSPORT_TYPE: 'stdio',
    MCP_LOG_LEVEL: 'info',
    LOGS_DIR: join(scratch, 'logs'),
    OTEL_ENABLED: 'false',
    FAA_MIRROR_PATH: mirrorPath,
    ...overrides,
  };
}

/** Run one entry to exit with stdin already closed, so a server that starts also stops. */
async function start(runtime: string, args: readonly string[], env: NodeJS.ProcessEnv) {
  const run = exec(runtime, [...args], { cwd: root, env, timeout: 30_000 });
  run.child.stdin?.end();
  return run.then(
    ({ stderr }) => ({ code: 0, stderr }),
    (error: { code?: number; stderr?: string }) => ({ code: error.code, stderr: error.stderr }),
  );
}

beforeAll(async () => {
  scratch = await mkdtemp(join(tmpdir(), 'faa-startup-'));
  mirrorPath = join(scratch, 'faa-registry.db');
  await buildFixtureDb(mirrorPath);
  // The built entry is what `node dist/index.js` runs; build it from this tree.
  await exec('bun', ['run', 'build'], { cwd: root, timeout: 120_000 });
}, 180_000);

afterAll(async () => {
  if (scratch) await rm(scratch, { recursive: true, force: true });
});

describe.each([
  { runtime: 'bun', args: ['src/index.ts'] },
  { runtime: 'node', args: ['dist/index.js'] },
] as const)('$runtime $args.0', ({ runtime, args }) => {
  it.each([
    ['FAA_CLAMP_LIMITS', 'maybe'],
    ['FAA_DATABASE_URL', 'not-a-url'],
  ])('fails behind the configuration banner for %s=%s', async (name, value) => {
    const { code, stderr } = await start(runtime, args, environment({ [name]: value }));
    expect(code).toBe(1);
    expect(stderr).toContain('Configuration error — server failed to start');
    expect(stderr).toContain(`  - ${name} (`);
    expect(stderr).not.toMatch(/^\s+at /m);
  });
});

describe.each(['node', 'bun'])('built entry on %s', (runtime) => {
  it('starts with a malformed FAA_REDACT_OWNER_PII and serves a redacted record', async () => {
    await withStdioServer(
      runtime,
      root,
      environment({ FAA_REDACT_OWNER_PII: 'banana' }),
      async (call) => {
        const result = await call('faa_lookup_registration', { nNumber: 'N-12345' });
        expect(result.isError, JSON.stringify(result.structuredContent)).not.toBe(true);
        expect(result.structuredContent).toMatchObject({
          nNumber: '12345',
          ownerRedacted: true,
          state: 'WA',
        });
        expect(result.structuredContent).not.toHaveProperty('owner');
      },
    );
  });
});
