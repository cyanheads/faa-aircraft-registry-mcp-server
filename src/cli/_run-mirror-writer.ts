/** Run a standalone mirror writer with a bounded, signal-aware shutdown. */
import { McpError } from '@cyanheads/mcp-ts-core/errors';
import { logger, requestContextService } from '@cyanheads/mcp-ts-core/utils';
import { getMirror, initCliLogging } from './_mirror-context.js';

class WriterInterrupted extends Error {
  readonly exitCode: number;

  constructor(signal: 'SIGINT' | 'SIGTERM') {
    super(`Received ${signal}`);
    this.exitCode = signal === 'SIGINT' ? 130 : 143;
  }
}

/** Run init or refresh, waiting for the mirror runner to release its lease. */
export async function runMirrorWriter(mode: 'init' | 'refresh'): Promise<void> {
  await initCliLogging();
  const mirror = getMirror();
  const interruption = new AbortController();
  const interrupt = () => interruption.abort(new WriterInterrupted('SIGINT'));
  const terminate = () => interruption.abort(new WriterInterrupted('SIGTERM'));
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', terminate);

  try {
    logger.info(
      mode === 'init'
        ? 'Starting FAA registry mirror init (full build)'
        : 'Starting FAA registry mirror refresh',
    );
    // Retain the one-hour ceiling for a stalled download or rebuild.
    const signal = AbortSignal.any([interruption.signal, AbortSignal.timeout(3_600_000)]);
    const result = await mirror.runSync({ mode, signal });
    const pages = mode === 'init' ? ` across ${result.pagesFetched} pages` : '';
    logger.info(
      `FAA registry mirror ${mode} complete: ${result.recordsApplied} records applied${pages} (total ${result.total}).`,
    );
  } catch (error) {
    if (error instanceof WriterInterrupted) {
      logger.warning(
        `FAA registry mirror ${mode} interrupted. ${error.message}. Run mirror:${mode} again to retry.`,
      );
      process.exitCode = error.exitCode;
    } else if (error instanceof McpError && error.data?.reason === 'sync_locked') {
      // The framework's SQLite runner renews its two-minute lease while active.
      logger.error(
        'FAA registry mirror is locked (sync_locked). Wait for the active writer to finish. If it terminated abruptly, allow up to two minutes for the lease to expire before retrying.',
        requestContextService.createRequestContext({ operation: `mirror:${mode}` }),
      );
      process.exitCode = 1;
    } else {
      throw error;
    }
  } finally {
    try {
      await mirror.close().finally(() => logger.close());
    } finally {
      process.off('SIGINT', interrupt);
      process.off('SIGTERM', terminate);
    }
  }
}
