/**
 * @fileoverview faa_search_aircraft_types — search the aircraft reference table by
 * manufacturer/model name, aircraft type, or category to discover the 6–7-character
 * manufacturer/model codes and browse specs. Fills the discovery gap before
 * faa_get_aircraft_type. Discloses the total match count and pages via offset.
 * @module mcp-server/tools/definitions/search-aircraft-types.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import { AIRCRAFT_TYPE_CODE_LIST } from '@/services/registry/decode.js';
import { DESIGNATOR_SPELLING_BUDGET } from '@/services/registry/normalize.js';
import { getRegistryService } from '@/services/registry/registry-service.js';
import { mirrorLoadingError } from '../../_mirror-errors.js';
import { codedValueSchema } from './_schemas.js';
import {
  applySearchLimit,
  enrichSearchPage,
  searchEnrichment,
  searchLimitSchema,
} from './_search-page.js';

const aircraftTypeSummarySchema = z
  .object({
    code: z
      .string()
      .describe(
        '6–7-character manufacturer/model/series code — pass to faa_get_aircraft_type for full specs or faa_search_registrations as manufacturerModelCode for exact registration matches.',
      ),
    manufacturer: z.string().optional().describe('Aircraft manufacturer name.'),
    model: z.string().optional().describe('Aircraft model name.'),
    aircraftType: codedValueSchema.optional().describe('Aircraft type as code + label.'),
    category: codedValueSchema
      .optional()
      .describe('Aircraft category (Land, Sea, Amphibian) as code + label.'),
    numberOfEngines: z.number().optional().describe('Number of engines; may be blank.'),
    numberOfSeats: z.number().optional().describe('Number of seats; may be blank.'),
  })
  .describe(
    'A decoded aircraft-reference summary; use code with faa_get_aircraft_type for full specs.',
  );

export const searchAircraftTypesTool = tool('faa_search_aircraft_types', {
  title: 'faa-aircraft-registry-mcp-server: search aircraft types',
  description:
    'Search FAA aircraft types by manufacturer/model name, aircraft type code, or category code to discover 6–7-character manufacturer/model/series codes and browse specifications. Pass a code to faa_get_aircraft_type for specs or faa_search_registrations as manufacturerModelCode for exact registration matches, then faa_lookup_registration for details. At least one filter is required. Every response reports totalCount (all matches, not just this page); when more remain, it returns nextOffset — pass it back as offset to page forward.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },

  input: z.object({
    query: z
      .string()
      .optional()
      .describe(
        `Aircraft manufacturer or model. Each search term matches a token prefix, such as 172 matching 172S, hyphenated and joined designators match each other, such as PA28 and PA-28, and adjacent space-separated terms also match their joined spelling, such as SR 22 matching SR22 or de Havilland matching DEHAVILLAND. A search adds up to ${DESIGNATOR_SPELLING_BUDGET} spelling variants across intra-term expansions and adjacent-pair joins, in term order; variants that exceed what remains are skipped.`,
      ),
    aircraftType: z
      .string()
      .optional()
      .describe(
        `FAA aircraft type code, exact match: ${AIRCRAFT_TYPE_CODE_LIST}. Trimmed and uppercased; blank is unset.`,
      ),
    category: z
      .string()
      .optional()
      .describe(
        'Aircraft category code: 1 (Land), 2 (Sea), 3 (Amphibian), exact match. Trimmed; blank is unset.',
      ),
    // A getter: FAA_CLAMP_LIMITS is read on the first shape read, not at import.
    get limit() {
      return searchLimitSchema();
    },
    offset: z
      .number()
      .int()
      .min(0)
      .default(0)
      .describe(
        'Zero-based index of the first result to return — pass the nextOffset from a previous response, with identical filters, to page forward (default 0).',
      ),
  }),

  output: z.object({
    aircraftTypes: z
      .array(aircraftTypeSummarySchema)
      .describe('Matching aircraft-reference summaries for this page (up to limit).'),
  }),

  enrichment: searchEnrichment,

  errors: [
    mirrorLoadingError,
    {
      reason: 'invalid_aircraft_type',
      thrownBy: 'service',
      code: JsonRpcErrorCode.ValidationError,
      when: 'aircraftType is not 1–9, H or O.',
      recovery: `Provide aircraftType as one code: ${AIRCRAFT_TYPE_CODE_LIST}.`,
    },
    {
      reason: 'invalid_category',
      thrownBy: 'service',
      code: JsonRpcErrorCode.ValidationError,
      when: 'category is not 1, 2 or 3.',
      recovery: 'Provide category as 1 (Land), 2 (Sea) or 3 (Amphibian).',
    },
    {
      reason: 'no_filters',
      code: JsonRpcErrorCode.ValidationError,
      when: 'No search filter was supplied.',
      recovery:
        'Provide a query (manufacturer/model name), an aircraftType code, or a category code to search.',
    },
  ],

  async handler(input, ctx) {
    const service = getRegistryService();
    const query = input.query?.trim() || undefined;
    const aircraftType = input.aircraftType?.trim() || undefined;
    const category = input.category?.trim() || undefined;

    if (!query && !aircraftType && !category) {
      throw ctx.fail('no_filters', 'At least one search filter is required.');
    }

    const { limit, notice } = applySearchLimit(ctx, 'faa_search_aircraft_types', input.limit);
    let dataAsOf: string | undefined;
    const page = await service.searchAircraftTypes(
      {
        ...(query ? { query } : {}),
        ...(aircraftType ? { aircraftType } : {}),
        ...(category ? { category } : {}),
        limit,
        offset: input.offset,
      },
      ctx,
      (snapshot) => {
        dataAsOf = snapshot.dataAsOf;
      },
    );

    enrichSearchPage(
      ctx,
      'faa_search_aircraft_types',
      page,
      input.offset,
      dataAsOf,
      notice,
      'No aircraft types matched the supplied filters. Broaden the name query or verify the type/category code.',
    );

    return { aircraftTypes: page.items };
  },

  format: (result) => {
    if (result.aircraftTypes.length === 0) {
      return [{ type: 'text', text: 'No matching aircraft types.' }];
    }
    const coded = (v?: { code: string; label?: string | undefined }) =>
      v ? (v.label ? `${v.label} (${v.code})` : v.code) : undefined;
    const lines: string[] = [];
    for (const a of result.aircraftTypes) {
      lines.push(
        `### ${escapeMarkdownInline([a.manufacturer, a.model].filter(Boolean).join(' ') || a.code)}`,
      );
      const facts: string[] = [`Code: ${escapeMarkdownInline(a.code)}`];
      const type = coded(a.aircraftType);
      if (type) facts.push(`Type: ${escapeMarkdownInline(type)}`);
      const category = coded(a.category);
      if (category) facts.push(`Category: ${escapeMarkdownInline(category)}`);
      if (a.numberOfEngines !== undefined) facts.push(`Engines: ${a.numberOfEngines}`);
      if (a.numberOfSeats !== undefined) facts.push(`Seats: ${a.numberOfSeats}`);
      lines.push(facts.join(' | '));
    }
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
