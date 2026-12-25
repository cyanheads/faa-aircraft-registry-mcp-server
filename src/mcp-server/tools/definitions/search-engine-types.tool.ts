/**
 * @fileoverview faa_search_engine_types — search the FAA engine reference table
 * by engine model name (and optional manufacturer) to discover five-digit
 * engine manufacturer/model codes, rated horsepower or thrust, and active US
 * registration counts. Fills the engine-code discovery gap before
 * faa_search_registrations. Discloses the total match count and pages via
 * offset.
 * @module mcp-server/tools/definitions/search-engine-types.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import type {
  EngineTypeMakeCount,
  EngineTypeSearchFilters,
} from '@/services/registry/engine-search.js';
import { getRegistryService } from '@/services/registry/registry-service.js';
import { compact } from '@/services/registry/types.js';
import { mirrorLoadingError } from '../../_mirror-errors.js';
import { codedText, codedValueSchema } from './_schemas.js';
import {
  applySearchLimit,
  enrichSearchPage,
  searchEnrichment,
  searchLimitSchema,
} from './_search-page.js';

const engineTypeSummarySchema = z
  .object({
    code: z
      .string()
      .describe(
        'Five-digit FAA engine manufacturer/model code — pass to faa_search_registrations as engineManufacturerModelCode to find active registrations with this engine.',
      ),
    make: z
      .string()
      .optional()
      .describe('Engine manufacturer name from the FAA engine reference table.'),
    model: z.string().optional().describe('Engine model name from the FAA engine reference table.'),
    engineType: codedValueSchema
      .optional()
      .describe(
        "Engine type (e.g. Reciprocating, Turbo-fan) as code + label. Reflects the FAA engine reference table (ENGINE.txt) and can differ from a registration's recorded engineType.",
      ),
    horsepower: z
      .number()
      .positive()
      .optional()
      .describe(
        'Rated horsepower from the FAA engine reference table; omitted when zero or blank.',
      ),
    thrustLbs: z
      .number()
      .positive()
      .optional()
      .describe(
        'Rated thrust in pounds from the FAA engine reference table; omitted when zero or blank.',
      ),
    activeRegistrations: z
      .number()
      .int()
      .min(0)
      .describe('Count of active US aircraft registrations referencing this engine code.'),
  })
  .describe(
    'A decoded engine-reference summary with its active registration count; pass code to faa_search_registrations as engineManufacturerModelCode.',
  );

/** Build the empty-result notice, surfacing available makes on a make mismatch. */
function buildNoMatchNotice(
  model: string,
  make: string | undefined,
  availableMakes: readonly EngineTypeMakeCount[] | undefined,
  totalAvailableMakes: number | undefined,
): string {
  if (availableMakes && availableMakes.length > 0) {
    const listed = availableMakes
      .map((entry) => `${entry.make} (${entry.activeRegistrations})`)
      .join(', ');
    const total = totalAvailableMakes ?? availableMakes.length;
    const scope =
      total > availableMakes.length
        ? `Top ${availableMakes.length} of ${total} makes`
        : 'Available makes';
    const makeLabel = make ? `"${make}"` : 'the supplied make';
    return `No engine types matched model "${model}" with make ${makeLabel}. ${scope} for "${model}": ${listed}. Retry without make or use one of these prefixes.`;
  }
  return `No engine types matched model "${model}". Try a shorter model designator (for example "O-320" or "IO-520") or check the spelling.`;
}

export const searchEngineTypesTool = tool('faa_search_engine_types', {
  title: 'faa-aircraft-registry-mcp-server: search engine types',
  description:
    'Search the FAA engine reference table by engine model name (and optional manufacturer) to discover five-digit engine manufacturer/model codes, rated horsepower or thrust, and active US registration counts. Pass a code to faa_search_registrations as engineManufacturerModelCode to find active registrations with that engine. Normalization strips spaces and punctuation and folds the letter O to zero on both sides, so "O-320", "O 320", and "O320" match identically. Results sort by activeRegistrations descending, then code ascending. Every response reports totalCount across all pages and returns nextOffset when more matches remain.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },

  input: z.object({
    model: z
      .string()
      .min(1)
      .describe(
        'Engine model substring to search for (required, e.g. "IO-520", "O-320", "PT6A-140", "CFM56"). Case-insensitive; spaces and punctuation are stripped and the letter O is folded to zero on both sides so "O-320", "O 320", "O - 320", and "O320" match identically. Must contain at least one ASCII letter or digit.',
      ),
    make: z
      .string()
      .optional()
      .describe(
        'Optional engine manufacturer prefix filter (e.g. "CONT MOTOR", "Lycoming", "Rolls-Royce", "P&W"). Trimmed (blank is unset), sliced to 10 characters to match the FAA ENGINE.txt manufacturer width, then normalized identically to model and prefix-matched.',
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
    engineTypes: z
      .array(engineTypeSummarySchema)
      .describe(
        'Matching engine-reference summaries for this page (up to limit), ordered by activeRegistrations descending then code ascending.',
      ),
  }),

  enrichment: searchEnrichment,

  errors: [
    mirrorLoadingError,
    {
      reason: 'invalid_model',
      thrownBy: 'service',
      code: JsonRpcErrorCode.ValidationError,
      when: 'model contains no ASCII letters or digits (for example whitespace-only or punctuation-only input).',
      recovery:
        'Provide an engine model containing at least one ASCII letter or digit, such as "IO-520", "O-320", or "CFM56".',
    },
  ],

  async handler(input, ctx) {
    const make = input.make?.trim() || undefined;
    const { limit, notice } = applySearchLimit(ctx, 'faa_search_engine_types', input.limit);
    let dataAsOf: string | undefined;
    const page = await getRegistryService().searchEngineTypes(
      compact<EngineTypeSearchFilters>({
        model: input.model,
        make,
        limit,
        offset: input.offset,
      }),
      ctx,
      (snapshot) => {
        dataAsOf = snapshot.dataAsOf;
      },
    );

    enrichSearchPage(
      ctx,
      'faa_search_engine_types',
      page,
      input.offset,
      dataAsOf,
      notice,
      buildNoMatchNotice(input.model.trim(), make, page.availableMakes, page.totalAvailableMakes),
    );

    return { engineTypes: page.items };
  },

  format: (result) => {
    if (result.engineTypes.length === 0) {
      return [{ type: 'text', text: 'No matching engine types.' }];
    }
    const lines: string[] = [];
    for (const e of result.engineTypes) {
      lines.push(
        `### ${escapeMarkdownInline([e.make, e.model].filter(Boolean).join(' ') || e.code)}`,
      );
      const facts: string[] = [`Code: ${escapeMarkdownInline(e.code)}`];
      if (e.engineType) facts.push(`Type: ${codedText(e.engineType)}`);
      if (e.horsepower !== undefined) facts.push(`Horsepower: ${e.horsepower} hp`);
      if (e.thrustLbs !== undefined) facts.push(`Thrust: ${e.thrustLbs} lb`);
      facts.push(`Active registrations: ${e.activeRegistrations}`);
      lines.push(facts.join(' | '));
    }
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
