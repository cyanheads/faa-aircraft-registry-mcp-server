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
import {
  CANCELLATION_GROUP_BY_DIMENSIONS,
  type CancellationGroupByDimension,
  type CancellationSearchFilters,
  compact,
  type ExportCountryMiss,
} from '@/services/registry/types.js';
import { mirrorLoadingError } from '../../_mirror-errors.js';
import { cancellationSchema, codedText, codedValueSchema } from './_schemas.js';
import {
  applySearchLimit,
  enrichGroupedSearchPage,
  enrichSearchPage,
  groupedSearchEnrichment,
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

const cancellationGroupByDimensionSchema = z
  .enum(CANCELLATION_GROUP_BY_DIMENSIONS)
  .describe('Cancellation dimension to group matching records by.');

const cancellationGroupSchema = z
  .object({
    exportCountry: z
      .string()
      .optional()
      .describe('FAA export destination country; omitted when blank.'),
    cancelYear: z
      .number()
      .int()
      .optional()
      .describe('Four-digit cancellation year from cancelDate; omitted when undated.'),
    status: codedValueSchema
      .optional()
      .describe('Status recorded on the cancellation row as code + label; omitted when blank.'),
    airworthinessClass: codedValueSchema
      .optional()
      .describe(
        'Airworthiness class on the cancellation row as code + label; raw "0" keeps no label; omitted when blank.',
      ),
    yearManufactured: z
      .number()
      .int()
      .optional()
      .describe('Year manufactured; omitted when blank or zero.'),
    manufacturerModelCode: z
      .string()
      .optional()
      .describe('FAA manufacturer/model/series code; omitted when blank.'),
    make: z
      .string()
      .optional()
      .describe(
        'Aircraft manufacturer name joined from aircraft_ref for manufacturerModelCode groups; omitted when redacted or unreferenced.',
      ),
    model: z
      .string()
      .optional()
      .describe(
        'Aircraft model name joined from aircraft_ref for manufacturerModelCode groups; omitted when redacted or unreferenced.',
      ),
    count: z.number().int().min(0).describe('Number of matching cancellation rows in this group.'),
  })
  .describe(
    'One grouped count bucket from a grouped cancellation search; omitted dimension keys indicate missing or blank values.',
  );

const CANCELLATION_GROUP_LABEL: Record<CancellationGroupByDimension, string> = {
  exportCountry: 'Export country',
  cancelYear: 'Cancel year',
  status: 'Status',
  airworthinessClass: 'Airworthiness class',
  yearManufactured: 'Year',
  manufacturerModelCode: 'Mfr/model code',
};

function formatCancellationGroup(
  g: z.infer<typeof cancellationGroupSchema>,
  groupBy: readonly CancellationGroupByDimension[] | undefined,
): string {
  const rendered = new Set<string>();
  const parts: string[] = [];

  const renderDim = (dim: CancellationGroupByDimension, showBlank: boolean): void => {
    rendered.add(dim);
    const label = CANCELLATION_GROUP_LABEL[dim];
    switch (dim) {
      case 'exportCountry':
        if (g.exportCountry) parts.push(`${label}: ${escapeMarkdownInline(g.exportCountry)}`);
        else if (showBlank) parts.push(`${label}: (blank)`);
        break;
      case 'cancelYear':
        if (g.cancelYear !== undefined) parts.push(`${label}: ${g.cancelYear}`);
        else if (showBlank) parts.push(`${label}: (blank)`);
        break;
      case 'status':
        if (g.status) parts.push(`${label}: ${codedText(g.status)}`);
        else if (showBlank) parts.push(`${label}: (blank)`);
        break;
      case 'airworthinessClass':
        if (g.airworthinessClass) parts.push(`${label}: ${codedText(g.airworthinessClass)}`);
        else if (showBlank) parts.push(`${label}: (blank)`);
        break;
      case 'yearManufactured':
        if (g.yearManufactured !== undefined) parts.push(`${label}: ${g.yearManufactured}`);
        else if (showBlank) parts.push(`${label}: (blank)`);
        break;
      case 'manufacturerModelCode': {
        const makeModel = [g.make, g.model].filter(Boolean).join(' ');
        if (g.manufacturerModelCode) {
          parts.push(
            makeModel
              ? `${label}: ${escapeMarkdownInline(g.manufacturerModelCode)} (${escapeMarkdownInline(makeModel)})`
              : `${label}: ${escapeMarkdownInline(g.manufacturerModelCode)}`,
          );
          if (g.make) rendered.add('make');
          if (g.model) rendered.add('model');
        } else if (showBlank) {
          parts.push(`${label}: (blank)`);
        }
        break;
      }
    }
  };

  for (const dim of groupBy ?? []) renderDim(dim, true);
  for (const dim of CANCELLATION_GROUP_BY_DIMENSIONS) {
    if (!rendered.has(dim)) renderDim(dim, false);
  }
  if (g.make && !rendered.has('make')) parts.push(`Make: ${escapeMarkdownInline(g.make)}`);
  if (g.model && !rendered.has('model')) parts.push(`Model: ${escapeMarkdownInline(g.model)}`);
  parts.push(`Count: ${g.count}`);
  return `- ${parts.join(' | ')}`;
}

function buildCancellationNoMatchNotice(exportCountryMiss: ExportCountryMiss | undefined): string {
  if (exportCountryMiss) {
    const { input: countryInput, suggestions } = exportCountryMiss;
    return suggestions.length > 0
      ? `No stored export country starts with "${countryInput}". Stored FAA spellings sharing a word: ${suggestions.join(', ')}. Retry with one of those spellings or a shorter prefix.`
      : `No stored export country starts with "${countryInput}". The FAA abbreviates country names to 18 characters (for example, "KOREA REP OF (S)" or "COTE D'IVOIRE"); try a shorter prefix or alternate FAA spelling.`;
  }
  return 'No cancellation rows matched the supplied filters. Check the serial number exactly as the FAA records it, leading zeros, dashes and spaces included; pass only the first five manufacturerModelCode characters to include every series, or look up the code with faa_search_aircraft_types; shorten exportCountry to a prefix such as "korea"; widen the cancel-date range; or remove a filter.';
}

export const searchCancellationsTool = tool('faa_search_cancellations', {
  title: 'faa-aircraft-registry-mcp-server: search cancellations',
  description:
    'Search FAA cancellation (deregistration) records by serial number, manufacturer/model code, export country, or cancel-date range to trace an airframe across the N-numbers it has carried and where it was exported, or aggregate matches into counts with groupBy (1–2 distinct dimensions). Filters are AND-combined, a blank value is unset, and at least one filter is required. Rows come newest cancelDate first with undated rows last, then by N-number. Serial numbers repeat across builders, so treat matches as candidates and corroborate them with manufacturerModelCode. Pass a row nNumber to faa_get_registration_status for the current state of that mark. Owner names and addresses are never returned or matched. Responses report totalCount across all pages (and groupCount when grouped) and return nextOffset when more matches remain.',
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
        'Case-insensitive prefix of the FAA export-destination spelling, trimmed; blank is unset. The FAA stores export country names at up to 18 characters, so inputs longer than 18 characters are sliced to 18 characters (e.g. "United Arab Emirates" matches UNITED ARAB EMIRAT). FAA country names are also abbreviated, so "china" matches CHINA PEOPLES REP and "korea" matches both Koreas. Rows with no export country never match, and the registrant address country is never matched.',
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
    groupBy: z
      .array(cancellationGroupByDimensionSchema)
      .min(1)
      .max(2)
      .optional()
      .describe(
        'Group matching cancellations and return counts instead of individual rows. Accepts 1 or 2 distinct dimensions (exportCountry, cancelYear, status, airworthinessClass, yearManufactured, manufacturerModelCode). Filters apply before grouping and at least one filter is still required; results sort by count descending then requested dimensions ascending with missing values last, and limit/offset page over groups.',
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
        'Matching cancellation rows for this page (up to limit), newest cancelDate first with undated rows last; empty when groupBy is supplied.',
      ),
    groupBy: z
      .array(cancellationGroupByDimensionSchema)
      .optional()
      .describe('Dimensions used to group results; present only when groupBy was supplied.'),
    groups: z
      .array(cancellationGroupSchema)
      .optional()
      .describe(
        'Grouped cancellation counts for this page (up to limit), ordered by count descending then requested dimensions ascending with missing values last; present only when groupBy was supplied.',
      ),
  }),

  enrichment: groupedSearchEnrichment,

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
      reason: 'invalid_group_by',
      thrownBy: 'service',
      code: JsonRpcErrorCode.ValidationError,
      when: 'groupBy contains duplicate dimensions.',
      recovery:
        'Pass 1 or 2 distinct dimensions in groupBy from exportCountry, cancelYear, status, airworthinessClass, yearManufactured, or manufacturerModelCode.',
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
    const filters = compact<CancellationSearchFilters>({
      serialNumber: input.serialNumber,
      manufacturerModelCode: input.manufacturerModelCode,
      exportCountry: input.exportCountry,
      cancelDateFrom: input.cancelDateFrom,
      cancelDateTo: input.cancelDateTo,
      limit,
      offset: input.offset,
    });
    let dataAsOf: string | undefined;

    if (input.groupBy) {
      const page = await getRegistryService().searchCancellationGroups(
        { ...filters, groupBy: input.groupBy },
        ctx,
        (snapshot) => {
          dataAsOf = snapshot.dataAsOf;
        },
      );
      enrichGroupedSearchPage(
        ctx,
        'faa_search_cancellations',
        page,
        input.offset,
        dataAsOf,
        notice,
        buildCancellationNoMatchNotice(page.exportCountryMiss),
      );
      return { cancellations: [], groupBy: input.groupBy, groups: page.items };
    }

    // The service trims each filter, treats blank as unset, and validates before reading.
    const page = await getRegistryService().searchCancellations(filters, ctx, (snapshot) => {
      dataAsOf = snapshot.dataAsOf;
    });

    enrichSearchPage(
      ctx,
      'faa_search_cancellations',
      page,
      input.offset,
      dataAsOf,
      notice,
      buildCancellationNoMatchNotice(page.exportCountryMiss),
    );

    return { cancellations: page.items };
  },

  format: (result) => {
    const lines: string[] = [];
    if (result.cancellations.length > 0) {
      for (const c of result.cancellations) {
        const aircraft = [c.yearManufactured?.toString(), c.make, c.model]
          .filter(Boolean)
          .join(' ');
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
    }
    if (result.groupBy || result.groups) {
      if (result.groupBy && result.groupBy.length > 0) {
        lines.push(`### Grouped by ${result.groupBy.map(escapeMarkdownInline).join(', ')}`);
      }
      if (!result.groups || result.groups.length === 0) {
        lines.push('No matching groups.');
      } else {
        for (const g of result.groups) {
          lines.push(formatCancellationGroup(g, result.groupBy));
        }
      }
    }
    if (lines.length === 0) {
      return [{ type: 'text', text: 'No matching cancellations.' }];
    }
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
