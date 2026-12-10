/**
 * @fileoverview faa_search_cancellations — search FAA cancellation (DEREG) rows by
 * serial number, manufacturer/model code, export country, or cancel-date range, to
 * trace an airframe across the N-numbers it has carried and where it was exported.
 * Rows share faa_get_registration_status's cancellation projection, so every make
 * and model gate applies to both tools; owner name and address are never returned
 * or matched. The service validates and normalizes every filter. Discloses the
 * total match count and pages via offset.
 * @module mcp-server/tools/definitions/search-cancellations.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import { getRegistryService } from '@/services/registry/registry-service.js';
import { type CancellationSearchFilters, compact } from '@/services/registry/types.js';
import { mirrorLoadingError } from '../../_mirror-errors.js';
import { cancellationSchema, codedText } from './_schemas.js';
import {
  applySearchLimit,
  enrichSearchPage,
  searchEnrichment,
  searchLimitSchema,
} from './_search-page.js';

/** A cancel-date bound's non-blank branch; the service validates the calendar date. */
const cancelDateSchema = z
  .string()
  .meta({ format: 'date' })
  .describe('Calendar date as YYYY-MM-DD.');

const cancellationSummarySchema = z
  .object({
    nNumber: z
      .string()
      .describe(
        'N-number the cancelled registration was under, without the leading "N"; pass it to faa_get_registration_status for that mark\'s current state.',
      ),
    nNumberDisplay: z.string().describe('N-number with the leading "N" for display.'),
    ...cancellationSchema.shape,
    yearManufactured: z
      .number()
      .optional()
      .describe('Year manufactured as recorded on the cancellation row; often blank.'),
    modeSCodeHex: z
      .string()
      .optional()
      .describe(
        'Mode S code in hex (ICAO 24-bit address) of the N-number, not of the airframe: it follows the mark.',
      ),
  })
  .describe('One cancellation row and the N-number it was under.');

export const searchCancellationsTool = tool('faa_search_cancellations', {
  title: 'faa-aircraft-registry-mcp-server: search cancellations',
  description:
    'Search FAA cancellation (deregistration) records by serial number, manufacturer/model code, export country, or cancel-date range to trace an airframe across the N-numbers it has carried and where it was exported. Filters are AND-combined, a blank value is unset, and at least one filter is required. Rows come newest cancelDate first with undated rows last, then by N-number. Serial numbers repeat across builders, so treat matches as candidates and corroborate them with manufacturerModelCode. Pass a row nNumber to faa_get_registration_status for the current state of that mark. Owner names and addresses are never returned or matched. Responses report totalCount across all pages and return nextOffset when more matches remain.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },

  input: z.object({
    serialNumber: z
      .string()
      .optional()
      .describe(
        'Exact manufacturer serial number, trimmed and matched case-insensitively. Leading zeros, punctuation, and internal spaces are significant. Blank is unset. Add manufacturerModelCode to narrow serials shared across builders.',
      ),
    manufacturerModelCode: z
      .string()
      .optional()
      .describe(
        'FAA manufacturer/model/series code, trimmed and uppercased; blank is unset. Exactly 5 characters (manufacturer + model) match every series, such as 20727 matching 2072714; 6–7 characters match one code exactly. Discover codes with faa_search_aircraft_types.',
      ),
    exportCountry: z
      .string()
      .optional()
      .describe(
        'Case-insensitive prefix of the FAA export-destination spelling, trimmed; blank is unset. FAA country names are abbreviated, so "china" matches CHINA PEOPLES REP and "korea" matches both Koreas. Rows with no export country never match, and the registrant address country is never matched.',
      ),
    // Blank is a schema branch, so a client that asserts `format: date` still sends it.
    cancelDateFrom: z
      .union([z.literal(''), cancelDateSchema])
      .optional()
      .describe(
        'Earliest cancel date, inclusive, as YYYY-MM-DD (e.g. 2019-07-04); blank is unset. Rows with no recorded cancel date never match a date bound.',
      ),
    cancelDateTo: z
      .union([z.literal(''), cancelDateSchema])
      .optional()
      .describe(
        'Latest cancel date, inclusive, as YYYY-MM-DD; blank is unset. Must not be earlier than cancelDateFrom. Rows with no recorded cancel date never match a date bound.',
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
    cancellations: z
      .array(cancellationSummarySchema)
      .describe(
        'Matching cancellation rows for this page (up to limit), newest cancelDate first with undated rows last.',
      ),
  }),

  enrichment: searchEnrichment,

  errors: [
    mirrorLoadingError,
    {
      reason: 'invalid_code',
      thrownBy: 'service',
      code: JsonRpcErrorCode.ValidationError,
      when: 'manufacturerModelCode is not 5 or 6–7 alphanumeric characters after trimming.',
      recovery:
        'Pass the first five characters of a code to match every series of one manufacturer and model, or a 6–7-character code from faa_search_aircraft_types to match one code exactly.',
    },
    {
      reason: 'invalid_date',
      thrownBy: 'service',
      code: JsonRpcErrorCode.ValidationError,
      when: 'cancelDateFrom or cancelDateTo is not a calendar date written as YYYY-MM-DD.',
      recovery:
        'Pass each cancel-date bound as a calendar date in YYYY-MM-DD form, such as 2019-07-04, or leave it blank.',
    },
    {
      reason: 'invalid_date_range',
      thrownBy: 'service',
      code: JsonRpcErrorCode.ValidationError,
      when: 'cancelDateFrom is later than cancelDateTo.',
      recovery: 'Set cancelDateFrom on or before cancelDateTo, or pass only one of the two bounds.',
    },
    {
      reason: 'no_filters',
      thrownBy: 'service',
      code: JsonRpcErrorCode.ValidationError,
      when: 'Every search filter is absent, empty, or whitespace.',
      recovery:
        'Provide at least one of serialNumber, manufacturerModelCode, exportCountry, cancelDateFrom, or cancelDateTo.',
    },
  ],

  async handler(input, ctx) {
    const { limit, notice } = applySearchLimit(ctx, 'faa_search_cancellations', input.limit);
    let dataAsOf: string | undefined;
    // The service trims each filter, treats blank as unset, and validates before reading.
    const page = await getRegistryService().searchCancellations(
      compact<CancellationSearchFilters>({
        serialNumber: input.serialNumber,
        manufacturerModelCode: input.manufacturerModelCode,
        exportCountry: input.exportCountry,
        cancelDateFrom: input.cancelDateFrom,
        cancelDateTo: input.cancelDateTo,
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
      'faa_search_cancellations',
      page,
      input.offset,
      dataAsOf,
      notice,
      'No cancellation rows matched the supplied filters. Check the serial number exactly as the FAA records it, leading zeros, dashes and spaces included; pass only the first five manufacturerModelCode characters to include every series, or look up the code with faa_search_aircraft_types; shorten exportCountry to a prefix such as "korea"; widen the cancel-date range; or remove a filter.',
    );

    return { cancellations: page.items };
  },

  format: (result) => {
    if (result.cancellations.length === 0) {
      return [{ type: 'text', text: 'No matching cancellations.' }];
    }
    const lines: string[] = [];
    for (const c of result.cancellations) {
      const aircraft = [c.yearManufactured?.toString(), c.make, c.model].filter(Boolean).join(' ');
      lines.push(
        `### ${escapeMarkdownInline(c.nNumberDisplay)} (N-number: ${escapeMarkdownInline(c.nNumber)})${aircraft ? ` — ${escapeMarkdownInline(aircraft)}` : ''}`,
      );
      const facts: string[] = [];
      if (c.cancelDate) facts.push(`Cancelled: ${escapeMarkdownInline(c.cancelDate)}`);
      if (c.certIssueDate)
        facts.push(`Certificate issued: ${escapeMarkdownInline(c.certIssueDate)}`);
      if (c.airworthinessDate)
        facts.push(`Airworthiness date: ${escapeMarkdownInline(c.airworthinessDate)}`);
      if (c.airworthinessClass)
        facts.push(`Airworthiness class: ${codedText(c.airworthinessClass)}`);
      if (c.serialNumber) facts.push(`Serial: ${escapeMarkdownInline(c.serialNumber)}`);
      if (c.manufacturerModelCode)
        facts.push(`Mfr/model code: ${escapeMarkdownInline(c.manufacturerModelCode)}`);
      if (c.exportCountry) facts.push(`Export country: ${escapeMarkdownInline(c.exportCountry)}`);
      if (c.status) facts.push(`Status recorded at cancellation: ${codedText(c.status)}`);
      if (c.modeSCodeHex) facts.push(`Mode S: ${escapeMarkdownInline(c.modeSCodeHex)}`);
      if (facts.length > 0) lines.push(facts.join(' | '));
    }
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
