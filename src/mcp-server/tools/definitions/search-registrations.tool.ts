/**
 * @fileoverview faa_search_registrations — search the active registry file
 * (MASTER) by owner name, make/model, kit manufacturer, exact manufacturer/model
 * or engine code, serial number, state, aircraft type, airworthiness class,
 * status code, manufacture year, or Mode S code. FTS5 over the local on-disk
 * index; results are decoded summaries carrying N-numbers for follow-up
 * faa_lookup_registration calls. Free-text terms are column-scoped, so makeModel
 * matches make/model only and never owner or city. Owner-name search is disabled
 * when owner-PII redaction is on (so the search input can't be used to confirm a
 * person↔aircraft link). Discloses the total match count and pages via offset.
 * @module mcp-server/tools/definitions/search-registrations.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import { AIRCRAFT_TYPE_CODE_LIST } from '@/services/registry/decode.js';
import { decodeModeSCode } from '@/services/registry/mode-s.js';
import {
  DESIGNATOR_SPELLING_BUDGET,
  displayNNumber,
  normalizeExactFilter,
} from '@/services/registry/normalize.js';
import { getRegistryService } from '@/services/registry/registry-service.js';
import {
  compact,
  REGISTRATION_GROUP_BY_DIMENSIONS,
  type RegistrationGroupByDimension,
  type RegistrationSearchFilters,
} from '@/services/registry/types.js';
import { mirrorLoadingError } from '../../_mirror-errors.js';
import { codedText, codedValueSchema } from './_schemas.js';
import {
  applySearchLimit,
  enrichGroupedSearchPage,
  enrichSearchPage,
  groupedSearchEnrichment,
  searchLimitSchema,
} from './_search-page.js';

const registrationSummarySchema = z
  .object({
    nNumber: z.string().describe('Normalized N-number without the leading "N".'),
    nNumberDisplay: z.string().describe('N-number with the leading "N" for display.'),
    serialNumber: z
      .string()
      .optional()
      .describe('Manufacturer serial number as stored by the FAA.'),
    make: z.string().optional().describe('Aircraft manufacturer name.'),
    manufacturerModelCode: z
      .string()
      .optional()
      .describe(
        'FAA manufacturer/model/series code (6–7 characters); use with faa_get_aircraft_type for specs or manufacturerModelCode to find registrations of the same type.',
      ),
    model: z.string().optional().describe('Aircraft model name.'),
    yearManufactured: z.number().optional().describe('Year manufactured; often blank.'),
    state: z.string().optional().describe('Registrant state/territory abbreviation.'),
    aircraftType: codedValueSchema.optional().describe('Aircraft type as code + label.'),
    status: codedValueSchema.optional().describe('Registration status as code + label.'),
    certIssueDate: z
      .string()
      .optional()
      .describe('Issue date of the registration certificate (YYYY-MM-DD).'),
    expirationDate: z.string().optional().describe('Registration expiration date (YYYY-MM-DD).'),
    modeSCodeHex: z.string().optional().describe('Mode S code in hex (ICAO 24-bit address).'),
    engineManufacturerModelCode: z
      .string()
      .optional()
      .describe(
        'FAA engine manufacturer/model code (five digits); pass it as engineManufacturerModelCode to find registrations with the same engine.',
      ),
    airworthinessClass: codedValueSchema
      .optional()
      .describe('Airworthiness class (Standard, Experimental, …) as code + label.'),
    kitManufacturer: z
      .string()
      .optional()
      .describe('Kit manufacturer (amateur-built aircraft); often blank.'),
    kitModel: z.string().optional().describe('Kit model (amateur-built aircraft); often blank.'),
    ownerName: z
      .string()
      .optional()
      .describe('Registrant name; present only when owner-PII redaction is off.'),
    ownerRedacted: z.boolean().describe('True when owner name was withheld by the redaction gate.'),
  })
  .describe(
    'A decoded registration summary; use nNumber with faa_lookup_registration for full detail.',
  );

const registrationGroupByDimensionSchema = z
  .enum(REGISTRATION_GROUP_BY_DIMENSIONS)
  .describe('Registration dimension to group matching records by.');

const registrationGroupSchema = z
  .object({
    state: z
      .string()
      .optional()
      .describe('Registrant state/territory abbreviation; omitted when blank.'),
    status: codedValueSchema
      .optional()
      .describe('Registration status as code + label; omitted when blank.'),
    aircraftType: codedValueSchema
      .optional()
      .describe('Aircraft type as code + label; omitted when blank.'),
    airworthinessClass: codedValueSchema
      .optional()
      .describe('Airworthiness class as code + label; raw "0" keeps no label; omitted when blank.'),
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
    engineManufacturerModelCode: z
      .string()
      .optional()
      .describe('FAA engine manufacturer/model code; omitted when blank.'),
    count: z.number().int().min(0).describe('Number of matching registrations in this group.'),
  })
  .describe(
    'One grouped count bucket from a grouped registration search; omitted dimension keys indicate missing or blank values.',
  );

const REGISTRATION_GROUP_LABEL: Record<RegistrationGroupByDimension, string> = {
  state: 'State',
  status: 'Status',
  aircraftType: 'Type',
  airworthinessClass: 'Airworthiness class',
  yearManufactured: 'Year',
  manufacturerModelCode: 'Mfr/model code',
  engineManufacturerModelCode: 'Engine mfr/model code',
};

function formatRegistrationGroup(
  g: z.infer<typeof registrationGroupSchema>,
  groupBy: readonly RegistrationGroupByDimension[] | undefined,
): string {
  const rendered = new Set<string>();
  const parts: string[] = [];

  const renderDim = (dim: RegistrationGroupByDimension, showBlank: boolean): void => {
    rendered.add(dim);
    const label = REGISTRATION_GROUP_LABEL[dim];
    switch (dim) {
      case 'state':
        if (g.state) parts.push(`${label}: ${escapeMarkdownInline(g.state)}`);
        else if (showBlank) parts.push(`${label}: (blank)`);
        break;
      case 'status':
        if (g.status) parts.push(`${label}: ${codedText(g.status)}`);
        else if (showBlank) parts.push(`${label}: (blank)`);
        break;
      case 'aircraftType':
        if (g.aircraftType) parts.push(`${label}: ${codedText(g.aircraftType)}`);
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
      case 'engineManufacturerModelCode':
        if (g.engineManufacturerModelCode) {
          parts.push(`${label}: ${escapeMarkdownInline(g.engineManufacturerModelCode)}`);
        } else if (showBlank) {
          parts.push(`${label}: (blank)`);
        }
        break;
    }
  };

  for (const dim of groupBy ?? []) renderDim(dim, true);
  for (const dim of REGISTRATION_GROUP_BY_DIMENSIONS) {
    if (!rendered.has(dim)) renderDim(dim, false);
  }
  if (g.make && !rendered.has('make')) parts.push(`Make: ${escapeMarkdownInline(g.make)}`);
  if (g.model && !rendered.has('model')) parts.push(`Model: ${escapeMarkdownInline(g.model)}`);
  parts.push(`Count: ${g.count}`);
  return `- ${parts.join(' | ')}`;
}

/**
 * The sentence an unmatched Mode S search adds to its notice, and the N-number
 * the code encodes when it encodes one. It states only the address mapping, so
 * it stays true whichever filter emptied the page.
 */
function describeUnmatchedModeS(code: string): { sentence: string; encodedNNumber?: string } {
  const decoded = decodeModeSCode(code);
  switch (decoded.kind) {
    case 'n_number': {
      const nNumber = displayNNumber(decoded.nNumber);
      return {
        sentence: `Mode S code ${code} encodes ${nNumber}. Call faa_get_registration_status with ${nNumber} for its current state and cancellation history.`,
        encodedNNumber: nNumber,
      };
    }
    case 'us_unmapped':
      return {
        sentence: `Mode S code ${code} is in the US allocation (A00000–AFFFFF) but encodes no N-number.`,
      };
    case 'non_us':
      return {
        sentence: `Mode S code ${code} is outside the US allocation (A00000–AFFFFF) and encodes no N-number.`,
      };
  }
}

export const searchRegistrationsTool = tool('faa_search_registrations', {
  title: 'faa-aircraft-registry-mcp-server: search registrations',
  description:
    'Search the active US civil aircraft registry file (MASTER) by owner name, make/model, kit manufacturer, exact manufacturerModelCode or engineManufacturerModelCode, serial number, state, aircraft type, airworthiness class, status, manufacture-year range, or Mode S (hex) code, or aggregate matches into counts with groupBy (1–2 distinct dimensions). The active registry file also holds pending, sold, expired, revoked, and unregistered marks — filter by or inspect status to tell them apart. Discover aircraft codes with faa_search_aircraft_types, engine codes with faa_search_engine_types, and full records with faa_lookup_registration. Filters are AND-combined and at least one is required. Owner-name search is available on deployments that expose owner PII. Responses report totalCount across all pages (and groupCount when grouped) and return nextOffset when more matches remain.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },

  input: z.object({
    ownerName: z
      .string()
      .optional()
      .describe('Registrant name to match (full-text). Rejected when owner-PII redaction is on.'),
    makeModel: z
      .string()
      .optional()
      .describe(
        `Aircraft make or model. Each search term matches a token prefix, such as 172 matching 172S, hyphenated and joined designators match each other, such as PA28 and PA-28, and adjacent space-separated terms also match their joined spelling, such as SR 22 matching SR22 or de Havilland matching DEHAVILLAND. A search adds up to ${DESIGNATOR_SPELLING_BUDGET} spelling variants across intra-term expansions and adjacent-pair joins, in term order; variants that exceed what remains are skipped. Amateur-built aircraft are listed under their individual builder rather than the kit maker — use kitManufacturer to find kit aircraft.`,
      ),
    kitManufacturer: z
      .string()
      .optional()
      .describe(
        'Case-insensitive prefix of the FAA kit manufacturer spelling (amateur-built aircraft), trimmed and sliced to the 30-character FAA field width; blank is unset. Use this instead of makeModel to find kit aircraft such as Van\'s RV or Zenith (amateur-built make/model records list the individual builder). Falls back to stripping apostrophes when no stored spelling matches with one (e.g. "Van\'s" matches VANS AIRCRAFT INC).',
      ),
    serialNumber: z
      .string()
      .optional()
      .describe(
        'Exact manufacturer serial number, trimmed and matched case-insensitively. Leading zeros, punctuation, and internal spaces are significant. Blank is unset. Use manufacturerModelCode or makeModel to narrow duplicate serials.',
      ),
    manufacturerModelCode: z
      .string()
      .optional()
      .describe(
        'Exact FAA manufacturer/model/series code: 6–7 alphanumeric characters, trimmed and uppercased; blank is unset. Discover codes with faa_search_aircraft_types. AND-combined with other filters.',
      ),
    state: z
      .string()
      .optional()
      .describe(
        'Two ASCII letters for a state, territory or military postal code (e.g. WA, GU, AE, AP; exact match). Trimmed and uppercased; blank is unset.',
      ),
    aircraftType: z
      .string()
      .optional()
      .describe(
        `FAA aircraft type code, exact match: ${AIRCRAFT_TYPE_CODE_LIST}. Trimmed and uppercased; blank is unset.`,
      ),
    modeSCode: z
      .string()
      .optional()
      .describe(
        'Six hexadecimal characters for the Mode S code (ICAO 24-bit address), exact match. Trimmed and uppercased; blank is unset. When nothing matches, the notice says which N-number a US address encodes and encodedNNumber carries it for faa_get_registration_status.',
      ),
    engineManufacturerModelCode: z
      .string()
      .optional()
      .describe(
        'Exact FAA engine manufacturer/model code: five digits such as 17026, trimmed; blank is unset. Leading zeros are significant. Discover codes with faa_search_engine_types or take one from faa_lookup_registration or a search result.',
      ),
    airworthinessClass: z
      .string()
      .optional()
      .describe(
        'FAA airworthiness class code, exact match: 1 Standard, 2 Limited, 3 Restricted, 4 Experimental, 5 Provisional, 6 Multiple, 7 Primary, 8 Special Flight Permit, 9 Light Sport. Trimmed; blank is unset.',
      ),
    status: z
      .string()
      .optional()
      .describe(
        'FAA registration status code, exact match (1–29 or A, D, E, M, N, R, S, T, V, W, X, Z). Common active-file codes: V valid, R pending, M manufacturer, 7 sale reported, 25/26 renewal notices, 2 unassigned, 10 pending cancellation, N non-citizen. Trimmed and uppercased; blank is unset.',
      ),
    yearManufacturedMin: z
      .number()
      .int()
      .min(1000)
      .max(9999)
      .optional()
      .describe(
        'Earliest year manufactured, inclusive (four-digit year). Registrations with no recorded year never match.',
      ),
    yearManufacturedMax: z
      .number()
      .int()
      .min(1000)
      .max(9999)
      .optional()
      .describe(
        'Latest year manufactured, inclusive (four-digit year). Registrations with no recorded year never match.',
      ),
    groupBy: z
      .array(registrationGroupByDimensionSchema)
      .min(1)
      .max(2)
      .optional()
      .describe(
        'Group matching registrations and return counts instead of individual rows. Accepts 1 or 2 distinct dimensions (state, status, aircraftType, airworthinessClass, yearManufactured, manufacturerModelCode, engineManufacturerModelCode). Filters apply before grouping and at least one filter is still required; results sort by count descending then requested dimensions ascending with missing values last, and limit/offset page over groups.',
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
    registrations: z
      .array(registrationSummarySchema)
      .describe(
        'Matching registration summaries for this page (up to limit); empty when groupBy is supplied.',
      ),
    groupBy: z
      .array(registrationGroupByDimensionSchema)
      .optional()
      .describe('Dimensions used to group results; present only when groupBy was supplied.'),
    groups: z
      .array(registrationGroupSchema)
      .optional()
      .describe(
        'Grouped registration counts for this page (up to limit), ordered by count descending then requested dimensions ascending with missing values last; present only when groupBy was supplied.',
      ),
  }),

  enrichment: {
    ...groupedSearchEnrichment,
    encodedNNumber: z
      .string()
      .optional()
      .describe(
        'N-number the searched modeSCode encodes, such as N399WM. Present only when nothing matched and the code is a US address from A00001 to ADF7C7; check it with faa_get_registration_status.',
      ),
  },

  errors: [
    mirrorLoadingError,
    {
      reason: 'invalid_code',
      thrownBy: 'service',
      code: JsonRpcErrorCode.ValidationError,
      when: 'manufacturerModelCode is not 6–7 alphanumeric characters after normalization.',
      recovery:
        'Use faa_search_aircraft_types to discover a 6–7-character manufacturer/model/series code, then pass it as manufacturerModelCode.',
    },
    {
      reason: 'invalid_state',
      thrownBy: 'service',
      code: JsonRpcErrorCode.ValidationError,
      when: 'state is not two ASCII letters.',
      recovery:
        'Provide a two-letter state, territory or military postal code such as WA, GU, AE or AP.',
    },
    {
      reason: 'invalid_mode_s_code',
      thrownBy: 'service',
      code: JsonRpcErrorCode.ValidationError,
      when: 'modeSCode is not six hexadecimal characters.',
      recovery: 'Provide a six-character hexadecimal Mode S code such as A4E2D9.',
    },
    {
      reason: 'invalid_aircraft_type',
      thrownBy: 'service',
      code: JsonRpcErrorCode.ValidationError,
      when: 'aircraftType is not 1–9, H or O.',
      recovery: `Provide aircraftType as one code: ${AIRCRAFT_TYPE_CODE_LIST}.`,
    },
    {
      reason: 'invalid_engine_code',
      thrownBy: 'service',
      code: JsonRpcErrorCode.ValidationError,
      when: 'engineManufacturerModelCode is not five digits after trimming.',
      recovery:
        'Use faa_search_engine_types to discover a five-digit engineManufacturerModelCode such as 17026, or take it from faa_lookup_registration or a search result, not an engine model name.',
    },
    {
      reason: 'invalid_airworthiness_class',
      thrownBy: 'service',
      code: JsonRpcErrorCode.ValidationError,
      when: 'airworthinessClass is not one digit from 1 to 9.',
      recovery:
        'Provide airworthinessClass as 1 Standard, 2 Limited, 3 Restricted, 4 Experimental, 5 Provisional, 6 Multiple, 7 Primary, 8 Special Flight Permit, or 9 Light Sport.',
    },
    {
      reason: 'invalid_status',
      thrownBy: 'service',
      code: JsonRpcErrorCode.ValidationError,
      when: 'status is not one of the 41 known FAA status codes (1–29 or A, D, E, M, N, R, S, T, V, W, X, Z).',
      recovery:
        'Provide status as one FAA status code from 1–29 or A, D, E, M, N, R, S, T, V, W, X, Z (common active codes: V valid, R pending, M manufacturer, 7 sale reported, 25/26 renewal notices, 2 unassigned, 10 pending cancellation, N non-citizen).',
    },
    {
      reason: 'invalid_year_range',
      thrownBy: 'service',
      code: JsonRpcErrorCode.ValidationError,
      when: 'yearManufacturedMin is later than yearManufacturedMax.',
      recovery:
        'Set yearManufacturedMin no later than yearManufacturedMax, or pass only one of the two bounds.',
    },
    {
      reason: 'invalid_group_by',
      thrownBy: 'service',
      code: JsonRpcErrorCode.ValidationError,
      when: 'groupBy contains duplicate dimensions.',
      recovery:
        'Pass 1 or 2 distinct dimensions in groupBy from state, status, aircraftType, airworthinessClass, yearManufactured, manufacturerModelCode, or engineManufacturerModelCode.',
    },
    {
      reason: 'owner_search_disabled',
      code: JsonRpcErrorCode.ValidationError,
      when: 'ownerName was supplied while owner-PII redaction is enabled on this deployment.',
      recovery:
        'Drop the ownerName filter. Search by makeModel, kitManufacturer, manufacturerModelCode, engineManufacturerModelCode, serialNumber, state, aircraftType, airworthinessClass, status, yearManufacturedMin, yearManufacturedMax, or modeSCode.',
    },
    {
      reason: 'no_filters',
      code: JsonRpcErrorCode.ValidationError,
      when: 'No search filter was supplied.',
      recovery:
        'Provide at least one of makeModel, kitManufacturer, manufacturerModelCode, engineManufacturerModelCode, serialNumber, state, aircraftType, airworthinessClass, status, yearManufacturedMin, yearManufacturedMax, or modeSCode (or ownerName when owner PII is unredacted).',
    },
  ],

  async handler(input, ctx) {
    const service = getRegistryService();

    const ownerName = input.ownerName?.trim() || undefined;
    if (ownerName && !service.ownerSearchEnabled) {
      throw ctx.fail('owner_search_disabled', 'Owner-name search is disabled on this deployment.');
    }

    const makeModel = input.makeModel?.trim() || undefined;
    const kitManufacturer = input.kitManufacturer?.trim() || undefined;
    const manufacturerModelCode = input.manufacturerModelCode?.trim() || undefined;
    const serialNumber = input.serialNumber?.trim() || undefined;
    const state = input.state?.trim() || undefined;
    const aircraftType = input.aircraftType?.trim() || undefined;
    const modeSCode = input.modeSCode?.trim() || undefined;
    const engineManufacturerModelCode = input.engineManufacturerModelCode?.trim() || undefined;
    const airworthinessClass = input.airworthinessClass?.trim() || undefined;
    const status = input.status?.trim() || undefined;
    const { yearManufacturedMin, yearManufacturedMax } = input;

    if (
      !ownerName &&
      !makeModel &&
      !kitManufacturer &&
      !manufacturerModelCode &&
      !serialNumber &&
      !state &&
      !aircraftType &&
      !modeSCode &&
      !engineManufacturerModelCode &&
      !airworthinessClass &&
      !status &&
      yearManufacturedMin === undefined &&
      yearManufacturedMax === undefined
    ) {
      throw ctx.fail('no_filters', 'At least one search filter is required.');
    }

    const { limit, notice } = applySearchLimit(ctx, 'faa_search_registrations', input.limit);
    const filters = compact<RegistrationSearchFilters>({
      ownerName,
      makeModel,
      kitManufacturer,
      manufacturerModelCode,
      serialNumber,
      state,
      aircraftType,
      modeSCode,
      engineManufacturerModelCode,
      airworthinessClass,
      status,
      yearManufacturedMin,
      yearManufacturedMax,
      limit,
      offset: input.offset,
    });

    const noMatches =
      'No registrations matched the supplied filters. Broaden the make/model or kitManufacturer terms, discover manufacturerModelCode with faa_search_aircraft_types, verify the state, status, or Mode S code, or remove a filter.';
    // The search already validated modeSCode; normalizing again yields the uppercase form.
    const resolveModeSMiss = (totalCount: number) => {
      const unmatchedModeS =
        totalCount === 0 ? normalizeExactFilter(modeSCode, 'modeSCode') : undefined;
      return unmatchedModeS ? describeUnmatchedModeS(unmatchedModeS) : undefined;
    };
    let dataAsOf: string | undefined;

    if (input.groupBy) {
      const page = await service.searchRegistrationGroups(
        { ...filters, groupBy: input.groupBy },
        ctx,
        (snapshot) => {
          dataAsOf = snapshot.dataAsOf;
        },
      );
      const modeS = resolveModeSMiss(page.totalCount);
      enrichGroupedSearchPage(
        ctx,
        'faa_search_registrations',
        page,
        input.offset,
        dataAsOf,
        notice,
        modeS ? `${noMatches} ${modeS.sentence}` : noMatches,
      );
      if (modeS?.encodedNNumber) ctx.enrich({ encodedNNumber: modeS.encodedNNumber });
      return { registrations: [], groupBy: input.groupBy, groups: page.items };
    }

    const page = await service.searchRegistrations(filters, ctx, (snapshot) => {
      dataAsOf = snapshot.dataAsOf;
    });
    const modeS = resolveModeSMiss(page.totalCount);
    enrichSearchPage(
      ctx,
      'faa_search_registrations',
      page,
      input.offset,
      dataAsOf,
      notice,
      modeS ? `${noMatches} ${modeS.sentence}` : noMatches,
    );
    if (modeS?.encodedNNumber) ctx.enrich({ encodedNNumber: modeS.encodedNNumber });

    return { registrations: page.items };
  },

  format: (result) => {
    const lines: string[] = [];
    if (result.registrations.length > 0) {
      for (const r of result.registrations) {
        const makeModel = [r.yearManufactured?.toString(), r.make, r.model]
          .filter(Boolean)
          .join(' ');
        lines.push(
          `### ${escapeMarkdownInline(r.nNumberDisplay)} (N-number: ${escapeMarkdownInline(r.nNumber)})${makeModel ? ` — ${escapeMarkdownInline(makeModel)}` : ''}`,
        );
        const facts: string[] = [];
        if (r.serialNumber) facts.push(`Serial: ${escapeMarkdownInline(r.serialNumber)}`);
        if (r.manufacturerModelCode)
          facts.push(`Mfr/model code: ${escapeMarkdownInline(r.manufacturerModelCode)}`);
        if (r.engineManufacturerModelCode)
          facts.push(
            `Engine mfr/model code: ${escapeMarkdownInline(r.engineManufacturerModelCode)}`,
          );
        if (r.aircraftType) facts.push(`Type: ${codedText(r.aircraftType)}`);
        if (r.airworthinessClass)
          facts.push(`Airworthiness class: ${codedText(r.airworthinessClass)}`);
        if (r.status) facts.push(`Status: ${codedText(r.status)}`);
        if (r.certIssueDate)
          facts.push(`Certificate issued: ${escapeMarkdownInline(r.certIssueDate)}`);
        if (r.expirationDate) facts.push(`Expires: ${escapeMarkdownInline(r.expirationDate)}`);
        if (r.state) facts.push(`State: ${escapeMarkdownInline(r.state)}`);
        if (r.modeSCodeHex) facts.push(`Mode S: ${escapeMarkdownInline(r.modeSCodeHex)}`);
        if (r.kitManufacturer || r.kitModel) {
          facts.push(
            `Kit: ${escapeMarkdownInline([r.kitManufacturer, r.kitModel].filter(Boolean).join(' '))}`,
          );
        }
        if (facts.length > 0) lines.push(facts.join(' | '));
        lines.push(`Owner redacted (ownerRedacted): ${r.ownerRedacted ? 'yes' : 'no'}`);
        if (r.ownerName) lines.push(`Owner: ${escapeMarkdownInline(r.ownerName)}`);
        else if (r.ownerRedacted) lines.push('_Owner: redacted on this deployment_');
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
          lines.push(formatRegistrationGroup(g, result.groupBy));
        }
      }
    }
    if (lines.length === 0) {
      return [{ type: 'text', text: 'No matching registrations.' }];
    }
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
