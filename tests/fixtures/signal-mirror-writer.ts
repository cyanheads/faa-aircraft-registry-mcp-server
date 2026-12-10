/** Send a real process signal at a deterministic post-wipe ingest checkpoint. */
import { logger } from '@cyanheads/mcp-ts-core/utils';

const info = logger.info.bind(logger);
logger.info = (message, ...args) => {
  info(message, ...args);
  const signal = process.env.FAA_TEST_SIGNAL_AFTER_WIPE;
  if (
    (signal === 'SIGINT' || signal === 'SIGTERM') &&
    /^Ingested \d+ engine reference rows$/.test(message)
  ) {
    process.kill(process.pid, signal);
  }
};
