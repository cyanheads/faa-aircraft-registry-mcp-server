/**
 * @fileoverview Characterizes standalone CLI readiness diagnostics and logging.
 * @module tests/scripts/mirror-cli.test
 */

import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import {
  brotliCompressSync,
  deflateRawSync,
  deflateSync,
  gzipSync,
  zstdCompressSync,
} from 'node:zlib';
import { openSqliteHandle } from '@cyanheads/mcp-ts-core/mirror';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createRegistryMirror } from '@/services/registry/registry-mirror.js';
import { withRegistrySnapshot } from '@/services/registry/registry-snapshot.js';
import { buildFixtureDb } from '../fixtures/build-fixture-db.js';
import { makeZip } from '../fixtures/make-zip.js';

const exec = promisify(execFile);
let scratch: string;

beforeAll(async () => {
  scratch = await mkdtemp(join(tmpdir(), 'faa-cli-'));
});

afterAll(async () => {
  await rm(scratch, { recursive: true, force: true });
});

const multiPageArchive = makeZip(
  (
    [
      ['ENGINE.txt', 'CODE\n'],
      ['ACFTREF.txt', 'CODE\n'],
      ['DEREG.txt', 'N-NUMBER\n'],
      ['RESERVED.txt', 'N-NUMBER\n'],
      ['MASTER.txt', `N-NUMBER\n${Array.from({ length: 5001 }, (_, i) => 10000 + i).join('\n')}\n`],
    ] as const
  ).map(([name, data]) => ({ name, data: Buffer.from(data) })),
);

async function startArchiveServer(respond: (response: ServerResponse) => void) {
  const listener = createServer((_request, response) => respond(response));
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening', { signal: AbortSignal.timeout(5000) });
  const address = listener.address();
  if (!address || typeof address === 'string') throw new Error('Expected a TCP listener.');
  return {
    url: `http://127.0.0.1:${address.port}/registry.zip`,
    async close() {
      listener.closeAllConnections();
      await new Promise<void>((resolve) => listener.close(() => resolve()));
    },
  };
}

function runWriter(
  mode: 'init' | 'refresh',
  mirrorPath: string,
  url: string,
  signalAfterWipe?: 'SIGINT' | 'SIGTERM',
) {
  const preload = signalAfterWipe ? ['--preload', './tests/fixtures/signal-mirror-writer.ts'] : [];
  const child = spawn('bun', [...preload, `src/cli/faa-mirror-${mode}.ts`], {
    env: {
      ...process.env,
      NODE_ENV: 'production',
      FAA_DATABASE_URL: url,
      FAA_MIRROR_PATH: mirrorPath,
      LOGS_DIR: join(scratch, 'logs'),
      MCP_LOG_LEVEL: 'info',
      FAA_TEST_SIGNAL_AFTER_WIPE: signalAfterWipe,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (chunk) => {
    output += chunk;
  });
  child.stderr.on('data', (chunk) => {
    output += chunk;
  });
  const exited = new Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
    output: string;
  }>((resolve, reject) => {
    child.once('close', (code, signal) => resolve({ code, signal, output }));
    child.once('error', reject);
  });
  const forceStop = setTimeout(() => child.kill('SIGKILL'), 5000);
  const result = exited.finally(() => clearTimeout(forceStop));
  return {
    child,
    result,
    async close() {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await result;
    },
  };
}

describe('standalone mirror writer diagnostics', () => {
  it.each(['init', 'refresh'] as const)(
    'reports %s success with the applied count',
    async (mode) => {
      const server = await startArchiveServer((response) => response.end(multiPageArchive));
      const writer = runWriter(mode, join(scratch, `success-${mode}.db`), server.url);
      try {
        const result = await writer.result;
        expect(result).toMatchObject({ code: 0, signal: null });
        expect(result.output).toContain(
          `FAA registry mirror ${mode} complete: 5001 records applied`,
        );
      } finally {
        await Promise.all([writer.close(), server.close()]);
      }
    },
  );

  it('reads a cached archive from a data URL', async () => {
    const url = `data:application/zip;base64,${multiPageArchive.toString('base64')}`;
    const writer = runWriter('init', join(scratch, 'cached.db'), url);
    try {
      const result = await writer.result;
      expect(result.code).toBe(0);
      expect(result.output).toContain('5001 records applied');
      expect(result.output).not.toContain(url);
    } finally {
      await writer.close();
    }
  });

  it.each([true, false])('checks the gzip trailer (complete=%s)', async (complete) => {
    const path = join(scratch, `gzip-${complete}.db`);
    await buildFixtureDb(path);
    const body = gzipSync(multiPageArchive);
    const server = await startArchiveServer((response) => {
      response.writeHead(200, { 'Content-Encoding': 'gzip' });
      response.end(complete ? body : body.subarray(0, -8));
    });
    const writer = runWriter('refresh', path, server.url);
    try {
      expect(await writer.result).toMatchObject({ code: complete ? 0 : 1, signal: null });
      const handle = await openSqliteHandle(path);
      try {
        expect(
          withRegistrySnapshot(handle, () =>
            handle.prepare('SELECT COUNT(*) AS n FROM registration').get(),
          ),
        ).toEqual({ n: complete ? 5001 : 4 });
      } finally {
        handle.close();
      }
    } finally {
      await Promise.all([writer.close(), server.close()]);
    }
  });

  it.each([
    ['other', (archive: Buffer) => archive],
    ['x-gzip', gzipSync],
    ['gzip, identity', gzipSync],
    ['br', brotliCompressSync],
    ['deflate', deflateSync],
    ['deflate', deflateRawSync],
    ['zstd', zstdCompressSync],
  ] as const)('reads a ZIP served with %s (%#)', async (encoding, compress) => {
    const body = compress(multiPageArchive);
    const server = await startArchiveServer((response) => {
      response.writeHead(200, { 'Content-Encoding': encoding });
      response.end(body);
    });
    const writer = runWriter('init', join(scratch, `${compress.name}-${encoding}.db`), server.url);
    try {
      const result = await writer.result;
      expect(result.code).toBe(0);
      expect(result.output).toContain('5001 records applied');
    } finally {
      await Promise.all([writer.close(), server.close()]);
    }
  });

  it('still reports an unexpected archive download failure', async () => {
    const server = await startArchiveServer((response) => response.writeHead(503).end());
    const writer = runWriter('refresh', join(scratch, 'http-failure.db'), server.url);
    try {
      const result = await writer.result;
      expect(result).toMatchObject({ code: 1, signal: null });
      expect(result.output).toContain('FAA registry download failed: HTTP 503');
      expect(result.output).not.toContain('mirror refresh complete');
    } finally {
      await Promise.all([writer.close(), server.close()]);
    }
  });
});

describe('standalone mirror writer interruption', () => {
  const cases = [
    ['init', 'SIGINT', 130],
    ['refresh', 'SIGTERM', 143],
  ] as const;

  it.each(cases)(
    'releases the %s lease on %s during the archive download',
    async (mode, signal, exitCode) => {
      const path = join(scratch, `download-stop-${mode}.db`);
      await buildFixtureDb(path);
      const request = Promise.withResolvers<void>();
      const server = await startArchiveServer(() => request.resolve());
      const writer = runWriter(mode, path, server.url);
      try {
        await Promise.race([
          request.promise,
          writer.result.then(({ output }) => {
            throw new Error(output);
          }),
        ]);
        const competing = runWriter('refresh', path, server.url);
        try {
          const result = await competing.result;
          expect.soft(result).toMatchObject({ code: 1, signal: null });
          expect.soft(result.output.match(/sync_locked/g)).toHaveLength(1);
          expect.soft(result.output).toContain('up to two minutes for the lease to expire');
          expect.soft(result.output).not.toContain('McpError');
        } finally {
          await competing.close();
        }
        expect(writer.child.kill(signal)).toBe(true);
        const result = await writer.result;
        expect.soft(result).toMatchObject({ code: exitCode, signal: null });
        expect.soft(result.output).toContain(signal);
        expect.soft(result.output).not.toContain('McpError');
        const handle = await openSqliteHandle(path);
        try {
          expect
            .soft(handle.prepare('SELECT owner FROM mirror_sync_lease WHERE id = 1').get())
            .toEqual({ owner: null });
          expect
            .soft(handle.prepare('SELECT status FROM mirror_sync_state').get())
            .toEqual({ status: 'error' });
          expect(
            withRegistrySnapshot(handle, () =>
              handle.prepare('SELECT COUNT(*) AS n FROM registration').get(),
            ),
          ).toEqual({ n: 4 });
        } finally {
          handle.close();
        }
        await retryWriter(mode, path);
      } finally {
        await Promise.all([writer.close(), server.close()]);
      }
    },
  );

  it.each(cases)(
    'releases the %s lease on %s after the wipe and keeps readers loading',
    async (mode, signal, exitCode) => {
      const path = join(scratch, `post-wipe-stop-${mode}.db`);
      await buildFixtureDb(path);
      const server = await startArchiveServer((response) => response.end(multiPageArchive));
      const writer = runWriter(mode, path, server.url, signal);
      try {
        const result = await writer.result;
        expect.soft(result).toMatchObject({ code: exitCode, signal: null });
        expect.soft(result.output).toContain(signal);
        expect.soft(result.output).not.toContain(`mirror ${mode} complete:`);
        const handle = await openSqliteHandle(path);
        try {
          expect
            .soft(handle.prepare('SELECT owner FROM mirror_sync_lease WHERE id = 1').get())
            .toEqual({ owner: null });
          expect
            .soft(handle.prepare('SELECT status FROM mirror_sync_state').get())
            .toEqual({ status: 'error' });
          expect(() => withRegistrySnapshot(handle, () => undefined)).toThrow(
            expect.objectContaining({ data: { reason: 'mirror_loading', retryable: true } }),
          );
          expect(handle.prepare('SELECT COUNT(*) AS n FROM registration').get()).toEqual({ n: 0 });
        } finally {
          handle.close();
        }
        await retryWriter(mode, path);
      } finally {
        await Promise.all([writer.close(), server.close()]);
      }
    },
  );
});

async function retryWriter(mode: 'init' | 'refresh', mirrorPath: string): Promise<void> {
  const server = await startArchiveServer((response) => response.end(multiPageArchive));
  const writer = runWriter(mode, mirrorPath, server.url);
  try {
    const result = await writer.result;
    expect(result).toMatchObject({ code: 0, signal: null });
    expect(result.output).toContain(`FAA registry mirror ${mode} complete: 5001 records applied`);
    const handle = await openSqliteHandle(mirrorPath);
    try {
      expect(
        withRegistrySnapshot(handle, () =>
          handle.prepare('SELECT COUNT(*) AS n FROM registration').get(),
        ),
      ).toEqual({ n: 5001 });
    } finally {
      handle.close();
    }
  } finally {
    await Promise.all([writer.close(), server.close()]);
  }
}

it('gives the event loop a turn before parsing the next MASTER page', async () => {
  const stop = new AbortController();
  const mock = vi
    .spyOn(globalThis, 'fetch')
    .mockImplementation(async () => new Response(multiPageArchive));
  const mirror = createRegistryMirror({
    mirrorPath: join(scratch, 'batch-abort.db'),
    databaseUrl: 'https://example.invalid/registry.zip',
  });
  let pending: NodeJS.Immediate | undefined;
  try {
    await expect(
      mirror.runSync({
        mode: 'init',
        signal: AbortSignal.any([stop.signal, AbortSignal.timeout(5000)]),
        onProgress({ records }) {
          if (records === 5000) {
            pending = setImmediate(() => stop.abort(new Error('Interrupted between pages')));
          }
        },
      }),
    ).rejects.toThrow('Interrupted between pages');
    expect(await mirror.store.count()).toBe(5000);
  } finally {
    if (pending) clearImmediate(pending);
    mock.mockRestore();
    await mirror.close();
  }
});

describe('standalone mirror verify diagnostics', () => {
  it.each(['initialized', 'cold', 'ready-empty', 'loading'] as const)(
    'reports %s mirror readiness with visible logs',
    async (state) => {
      const mirrorPath = join(scratch, `${state}.db`);
      if (state !== 'cold') await buildFixtureDb(mirrorPath);
      if (state === 'ready-empty') {
        const handle = await openSqliteHandle(mirrorPath);
        handle.exec('DELETE FROM registration');
        handle.close();
      }
      if (state === 'loading') {
        const handle = await openSqliteHandle(mirrorPath);
        handle.exec(
          "INSERT INTO registry_generation VALUES (1, 'fixture-owner', 1, 1, '2026-11-09')",
        );
        handle.close();
      }
      const result = await exec('bun', ['src/cli/faa-mirror-verify.ts'], {
        env: {
          ...process.env,
          NODE_ENV: 'production',
          FAA_MIRROR_PATH: mirrorPath,
          LOGS_DIR: join(scratch, 'logs'),
          MCP_LOG_LEVEL: 'info',
        },
      }).then(
        ({ stdout, stderr }) => ({ code: 0, output: stdout + stderr }),
        (error) => ({ code: error.code, output: error.stdout + error.stderr }),
      );
      expect(result.code).toBe(state === 'initialized' ? 0 : 1);
      expect(result.output).toContain('FAA registry mirror status:');
      expect(result.output).toContain(
        {
          initialized: 'integrity check passed',
          cold: 'Mirror is NOT ready',
          'ready-empty': 'registration table is EMPTY',
          loading: 'Mirror is loading',
        }[state],
      );
    },
  );
});
