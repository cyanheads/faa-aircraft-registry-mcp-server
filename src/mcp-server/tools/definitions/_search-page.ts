/**
 * @fileoverview Search limit validation and pagination disclosures. The limit
 * schema and the clamp follow FAA_CLAMP_LIMITS, read on first use rather than at
 * import, so a malformed value fails in `setup()` behind the startup banner.
 * @module mcp-server/tools/definitions/_search-page
 */

import { type Context, z } from '@cyanheads/mcp-ts-core';
import { createCounter } from '@cyanheads/mcp-ts-core/utils';
import { getServerConfig } from '@/config/server-config.js';
import { enrichSnapshot, snapshotEnrichment } from './_response-metadata.js';

const PAGE_LIMIT = 1000;
const DEFAULT_LIMIT = 25;

/** Clamp mode: keep Zod's integer check from advertising a safe-integer ceiling. */
const clampedLimitSchema = z
  .number()
  .min(1)
  .refine(Number.isInteger)
  .default(DEFAULT_LIMIT)
  .meta({ type: 'integer' })
  .describe(
    `Requested page size (positive integer, default ${DEFAULT_LIMIT}); requests above ${PAGE_LIMIT} are clamped. A full ${PAGE_LIMIT}-row page can reach ~850 KB combined (~465 KB JSON) on registration searches.`,
  );

/** Strict mode: the schema rejects a limit above the page ceiling. */
const strictLimitSchema = z
  .number()
  .int()
  .min(1)
  .max(PAGE_LIMIT)
  .default(DEFAULT_LIMIT)
  .describe(
    `Page size from 1 to ${PAGE_LIMIT} (default ${DEFAULT_LIMIT}). A full ${PAGE_LIMIT}-row page can reach ~850 KB combined (~465 KB JSON) on registration searches.`,
  );

/**
 * The page-size input for the configured FAA_CLAMP_LIMITS mode. Search tools
 * return it from a getter on their input shape, which Zod resolves on the first
 * shape read and then fixes, so importing a definition never reads the config.
 * `tool()`'s definition-time JSON Schema scan discards a config error, which
 * `setup()` then raises on its own read.
 */
export function searchLimitSchema() {
  return getServerConfig().clampLimits ? clampedLimitSchema : strictLimitSchema;
}

type SearchToolName =
  | 'faa_search_registrations'
  | 'faa_search_aircraft_types'
  | 'faa_search_cancellations'
  | 'faa_search_engine_types';
const clampedLimits = createCounter(
  'faa.search.limit.clamped',
  'Search requests with a clamped page limit.',
);

/** Apply the advertised policy before querying and record each clamp once. */
export function applySearchLimit(ctx: Context, tool: SearchToolName, requested: number) {
  if (!getServerConfig().clampLimits || requested <= PAGE_LIMIT) return { limit: requested };
  ctx.log.info('Clamped FAA search page limit', { requested, applied: PAGE_LIMIT });
  clampedLimits.add(1, { tool });
  return { limit: PAGE_LIMIT, notice: `Requested limit ${requested}; applied ${PAGE_LIMIT}.` };
}

/** Metadata shared by the search responses. */
export const searchEnrichment = {
  ...snapshotEnrichment,
  totalCount: z.number().describe('Total matches across all pages. Always present.'),
  nextOffset: z.number().optional().describe('Offset for the next page, when more matches remain.'),
  truncated: z.boolean().optional().describe('Present and true when more matches remain.'),
  shown: z.number().optional().describe('Number of results on this page when truncated.'),
  cap: z.number().optional().describe('Applied page limit when truncated.'),
};

/** Metadata shared by search responses that also support `groupBy` aggregation. */
export const groupedSearchEnrichment = {
  ...searchEnrichment,
  groupCount: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe('Total distinct groups across all pages. Present only when groupBy is supplied.'),
};

/** Disclose the page boundary, the applied limit, and the date of the same snapshot. */
export function enrichSearchPage(
  ctx: Context,
  tool: SearchToolName,
  page: { items: readonly unknown[]; totalCount: number; truncated: boolean; cap: number },
  offset: number,
  dataAsOf: string | undefined,
  clampNotice: string | undefined,
  noMatches: string,
): void {
  const { totalCount, truncated, cap } = page;
  const shown = page.items.length;
  ctx.enrich.total(totalCount);
  let pageNotice: string | undefined;
  if (truncated) {
    const nextOffset = offset + shown;
    ctx.enrich({ nextOffset, truncated, shown, cap });
    pageNotice = `Showing ${shown} of ${totalCount} matches. Call ${tool} again with the same filters and offset: ${nextOffset} for the next page.`;
  } else if (shown === 0) {
    pageNotice =
      totalCount > 0
        ? `Offset ${offset} is past the end of this result set — ${totalCount} records match, but none remain at that offset. Retry with a lower offset.`
        : noMatches;
  }
  enrichSnapshot(ctx, dataAsOf, clampNotice, pageNotice);
}

/**
 * Disclose grouped page boundaries, distinct group count, matching record
 * total, applied limit, and the date of the same snapshot.
 */
export function enrichGroupedSearchPage(
  ctx: Context,
  tool: SearchToolName,
  page: {
    items: readonly unknown[];
    totalCount: number;
    groupCount: number;
    truncated: boolean;
    cap: number;
  },
  offset: number,
  dataAsOf: string | undefined,
  clampNotice: string | undefined,
  noMatches: string,
): void {
  const { totalCount, groupCount, truncated, cap } = page;
  const shown = page.items.length;
  ctx.enrich.total(totalCount);
  ctx.enrich({ groupCount });
  let pageNotice: string | undefined;
  if (truncated) {
    const nextOffset = offset + shown;
    ctx.enrich({ nextOffset, truncated, shown, cap });
    pageNotice = `Showing ${shown} of ${groupCount} groups (${totalCount} matching records). Call ${tool} again with the same filters and offset: ${nextOffset} for the next page.`;
  } else if (shown === 0) {
    pageNotice =
      groupCount > 0
        ? `Offset ${offset} is past the end of this grouped result set — ${groupCount} groups (${totalCount} matching records) exist, but none remain at that offset. Retry with a lower offset.`
        : noMatches;
  }
  enrichSnapshot(ctx, dataAsOf, clampNotice, pageNotice);
}
