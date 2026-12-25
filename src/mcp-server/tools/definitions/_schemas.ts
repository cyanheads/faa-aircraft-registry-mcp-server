/**
 * @fileoverview Shared Zod schemas and markdown renderers for the FAA registry
 * tools. The full registration-record schema and its `format()` text are reused
 * by `faa_lookup_registration` and the `faa://registration/{nNumber}` resource,
 * so they live here as one source of truth, as does the cancellation row shared
 * by `faa_get_registration_status` and `faa_search_cancellations`. Coded fields
 * surface BOTH the raw code and the decoded label; permissible fields are
 * optional and rendered as absent rather than fabricated.
 * @module mcp-server/tools/definitions/_schemas
 */

import { z } from '@cyanheads/mcp-ts-core';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';

/** A coded field shown as both raw code and decoded label. */
export const codedValueSchema = z
  .object({
    code: z.string().describe('The raw code as stored in the FAA registry.'),
    label: z
      .string()
      .optional()
      .describe('The decoded human-readable label; omitted when the code is unrecognized.'),
  })
  .describe('A coded field surfaced as both its raw FAA code and the decoded label.');

/**
 * One DEREG cancellation row, as `faa_get_registration_status` lists it under
 * `cancellations` and `faa_search_cancellations` extends it with the row's mark.
 */
export const cancellationSchema = z
  .object({
    airworthinessClass: codedValueSchema
      .optional()
      .describe(
        'Airworthiness classification code and available label on the cancellation record.',
      ),
    airworthinessDate: z
      .string()
      .optional()
      .describe('Airworthiness date on the cancellation record (YYYY-MM-DD).'),
    cancelDate: z.string().optional().describe('Cancellation date, YYYY-MM-DD.'),
    certIssueDate: z
      .string()
      .optional()
      .describe(
        'Issue date of the registration certificate on the cancellation record (YYYY-MM-DD).',
      ),
    serialNumber: z.string().optional().describe('Manufacturer serial number.'),
    manufacturerModelCode: z.string().optional().describe('FAA manufacturer/model/series code.'),
    make: z.string().optional().describe('Aircraft manufacturer name.'),
    model: z.string().optional().describe('Aircraft model name.'),
    exportCountry: z.string().optional().describe('FAA export destination country.'),
    status: codedValueSchema.optional().describe('Status recorded on the cancellation row.'),
  })
  .describe('One cancellation record for this N-number.');

/** Owner / registrant block — only present when owner-PII redaction is off. */
export const ownerDetailSchema = z
  .object({
    name: z.string().optional().describe('Registrant name.'),
    street: z.string().optional().describe('Street address line 1.'),
    street2: z.string().optional().describe('Street address line 2.'),
    city: z.string().optional().describe('City.'),
    state: z.string().optional().describe('Two-letter state/territory abbreviation.'),
    zip: z.string().optional().describe('Postal/ZIP code.'),
    county: z.string().optional().describe('County code.'),
    country: z.string().optional().describe('Country code.'),
    typeRegistrant: codedValueSchema
      .optional()
      .describe('Registrant type (Individual, LLC, Corporation, Government, …) as code + label.'),
    otherNames: z
      .array(z.string().describe('A co-owner name.'))
      .optional()
      .describe('Co-owner names (1–5 on record); only present when PII redaction is off.'),
  })
  .describe('Registrant name and address. Present only when FAA_REDACT_OWNER_PII is false.');

/** A pending N-number change reservation referencing an active mark. */
export const pendingNNumberChangeSchema = z
  .object({
    nNumber: z
      .string()
      .describe(
        'Reserved replacement N-number in display form with the leading "N" (e.g. "N100FZ").',
      ),
    typeReservation: codedValueSchema
      .optional()
      .describe(
        'Reservation type as code + label (NC, NN, CN, or CE — CE means the N-number change expired).',
      ),
    reserveDate: z.string().optional().describe('Date the reservation was made, YYYY-MM-DD.'),
  })
  .describe(
    'Pending N-number change reservation referencing this mark, if any. Report typeReservation because CE indicates an expired change.',
  );

/** Full active-registration record schema (lookup tool + resource). */
export const registrationRecordSchema = z.object({
  nNumber: z
    .string()
    .describe('Normalized N-number without the leading "N" (the registry storage form).'),
  nNumberDisplay: z
    .string()
    .describe('N-number in conventional display form, with the leading "N".'),
  serialNumber: z.string().optional().describe('Manufacturer serial number.'),
  manufacturerModelCode: z
    .string()
    .optional()
    .describe('6–7-character manufacturer/model/series code.'),
  engineManufacturerModelCode: z
    .string()
    .optional()
    .describe('5-char engine manufacturer/model code.'),
  make: z.string().optional().describe('Aircraft manufacturer name.'),
  model: z.string().optional().describe('Aircraft model name.'),
  aircraftType: codedValueSchema
    .optional()
    .describe('Aircraft type (e.g. Fixed-wing single-engine) as code + label.'),
  engineType: codedValueSchema
    .optional()
    .describe(
      "Engine type recorded on the registration record (e.g. Reciprocating, Turbo-fan) as code + label. Reflects the MASTER registration record and can differ from the engine model's reference type.",
    ),
  engineMake: z.string().optional().describe('Engine manufacturer name.'),
  engineModel: z.string().optional().describe('Engine model name.'),
  engineHorsepower: z.number().positive().optional().describe('Rated horsepower per engine.'),
  engineThrustLbs: z.number().positive().optional().describe('Rated thrust per engine in pounds.'),
  yearManufactured: z
    .number()
    .optional()
    .describe('Year the aircraft was manufactured; often blank (permissible field).'),
  region: codedValueSchema.optional().describe("Registrant's FAA region as code + label."),
  state: z
    .string()
    .optional()
    .describe(
      "Registrant's state or territory abbreviation, as search summaries return it. Present in both redaction modes whenever the FAA stored one.",
    ),
  lastActionDate: z
    .string()
    .optional()
    .describe('Date of the last registration action (YYYY-MM-DD).'),
  certIssueDate: z.string().optional().describe('Certificate issue date (YYYY-MM-DD).'),
  airworthinessClass: codedValueSchema
    .optional()
    .describe(
      'Airworthiness classification (Standard, Experimental, …) from CERTIFICATION char 1, as code + label.',
    ),
  approvedOperationsRaw: z
    .string()
    .optional()
    .describe(
      'Raw FAA approved-operations sub-code string; interpretation varies by airworthiness class.',
    ),
  approvedOperations: z
    .array(codedValueSchema)
    .optional()
    .describe('Approved operation codes and class-specific labels in FAA record order.'),
  status: codedValueSchema
    .optional()
    .describe('Registration status (e.g. Valid registration) as code + label.'),
  airworthinessDate: z.string().optional().describe('Airworthiness certificate date (YYYY-MM-DD).'),
  expirationDate: z.string().optional().describe('Registration expiration date (YYYY-MM-DD).'),
  modeSCodeOctal: z.string().optional().describe('Mode S transponder code in octal.'),
  modeSCodeHex: z
    .string()
    .optional()
    .describe(
      'Mode S code in hex — the ICAO 24-bit address used to key live flight-tracking data.',
    ),
  fractionalOwner: z.boolean().describe('True when the aircraft is under fractional ownership.'),
  uniqueId: z.string().optional().describe('FAA unique aircraft identifier.'),
  kitManufacturer: z
    .string()
    .optional()
    .describe('Kit manufacturer (amateur-built aircraft); often blank.'),
  kitModel: z.string().optional().describe('Kit model (amateur-built aircraft); often blank.'),
  pendingNNumberChange: pendingNNumberChangeSchema
    .optional()
    .describe(
      'Pending N-number change reservation referencing this mark, if any. Report typeReservation because CE indicates an expired change.',
    ),
  owner: ownerDetailSchema
    .optional()
    .describe('Registrant name/address; present only when redaction is off.'),
  ownerRedacted: z
    .boolean()
    .describe(
      'True when owner name/address were withheld from this payload by the redaction gate.',
    ),
});

export type RegistrationRecordOutput = z.infer<typeof registrationRecordSchema>;

/** A coded value as it appears in tool output (Zod-inferred, exactOptional-friendly). */
export type CodedValueOutput = { code: string; label?: string | undefined };

/** A coded value's markdown text: `Label (CODE)`, or just the code when undecoded. */
export function codedText(value: CodedValueOutput): string {
  return value.label
    ? `${escapeMarkdownInline(value.label)} (${escapeMarkdownInline(value.code)})`
    : escapeMarkdownInline(value.code);
}

/** Render a coded value as a `**Label:** Label (CODE)` line. */
export function renderCoded(label: string, value?: CodedValueOutput): string | undefined {
  if (!value) return;
  return `**${label}:** ${codedText(value)}`;
}

/** Render a pending N-number change reservation, surfacing every present leaf for format-parity. */
export function formatPendingNNumberChange(
  change?: z.infer<typeof pendingNNumberChangeSchema>,
): string[] {
  if (!change) return [];
  const lines: string[] = [`**Pending N-number change:** ${escapeMarkdownInline(change.nNumber)}`];
  const typeLine = renderCoded('Pending change reservation type', change.typeReservation);
  if (typeLine) lines.push(typeLine);
  if (change.reserveDate) {
    lines.push(`**Pending change reserved:** ${escapeMarkdownInline(change.reserveDate)}`);
  }
  return lines;
}

/**
 * Render a full registration record to markdown — every field the LLM needs.
 * Renders each terminal field present in the schema (format-parity: the linter
 * synthesizes a sentinel per leaf and verifies it appears here). Coded values
 * always surface both label and code; the owner block renders whenever present,
 * independent of the redaction flag (which is surfaced by its own key name).
 */
export function formatRegistrationRecord(r: RegistrationRecordOutput): string {
  const lines: string[] = [
    `## ${escapeMarkdownInline(r.nNumberDisplay)}  (N-number: ${escapeMarkdownInline(r.nNumber)})`,
  ];

  const makeModel = [r.make, r.model].filter(Boolean).join(' ');
  const headline = [r.yearManufactured?.toString(), makeModel].filter(Boolean).join(' ');
  if (headline) lines.push(`**Aircraft:** ${escapeMarkdownInline(headline)}`);

  const push = (line?: string) => {
    if (line) lines.push(line);
  };

  push(renderCoded('Aircraft type', r.aircraftType));
  if (r.engineMake || r.engineModel) {
    push(
      `**Engine:** ${escapeMarkdownInline([r.engineMake, r.engineModel].filter(Boolean).join(' '))}`,
    );
  }
  push(renderCoded('Engine type', r.engineType));
  if (r.engineHorsepower !== undefined) push(`**Engine horsepower:** ${r.engineHorsepower} hp`);
  if (r.engineThrustLbs !== undefined) push(`**Engine thrust:** ${r.engineThrustLbs} lb`);
  push(renderCoded('Status', r.status));
  push(renderCoded('Airworthiness class', r.airworthinessClass));
  if (r.approvedOperationsRaw)
    push(`**Approved operations (raw):** ${escapeMarkdownInline(r.approvedOperationsRaw)}`);
  for (const operation of r.approvedOperations ?? [])
    push(renderCoded('Approved operation', operation));
  push(renderCoded('Region', r.region));
  if (r.state) push(`**Registrant state:** ${escapeMarkdownInline(r.state)}`);
  if (r.serialNumber) push(`**Serial number:** ${escapeMarkdownInline(r.serialNumber)}`);
  if (r.manufacturerModelCode)
    push(`**Mfr/model code:** ${escapeMarkdownInline(r.manufacturerModelCode)}`);
  if (r.engineManufacturerModelCode)
    push(`**Engine mfr/model code:** ${escapeMarkdownInline(r.engineManufacturerModelCode)}`);
  if (r.modeSCodeHex)
    push(`**Mode S (hex / ICAO 24-bit):** ${escapeMarkdownInline(r.modeSCodeHex)}`);
  if (r.modeSCodeOctal) push(`**Mode S (octal):** ${escapeMarkdownInline(r.modeSCodeOctal)}`);
  push(`**Fractional ownership (fractionalOwner):** ${r.fractionalOwner ? 'Yes' : 'No'}`);
  if (r.certIssueDate) push(`**Certificate issued:** ${escapeMarkdownInline(r.certIssueDate)}`);
  if (r.airworthinessDate)
    push(`**Airworthiness date:** ${escapeMarkdownInline(r.airworthinessDate)}`);
  if (r.expirationDate) push(`**Expires:** ${escapeMarkdownInline(r.expirationDate)}`);
  if (r.lastActionDate) push(`**Last action:** ${escapeMarkdownInline(r.lastActionDate)}`);
  if (r.uniqueId) push(`**Unique ID:** ${escapeMarkdownInline(r.uniqueId)}`);
  if (r.kitManufacturer || r.kitModel) {
    push(
      `**Kit:** ${escapeMarkdownInline([r.kitManufacturer, r.kitModel].filter(Boolean).join(' '))}`,
    );
  }
  for (const line of formatPendingNNumberChange(r.pendingNNumberChange)) push(line);

  push(
    r.ownerRedacted
      ? '**Owner (ownerRedacted=true):** withheld — owner PII is redacted on this deployment.'
      : '**Owner (ownerRedacted=false):** see registrant details below.',
  );
  if (r.owner) {
    const o = r.owner;
    push('### Registrant');
    if (o.name) push(`**Name:** ${escapeMarkdownInline(o.name)}`);
    push(renderCoded('Registrant type', o.typeRegistrant));
    if (o.street) push(`**Street:** ${escapeMarkdownInline(o.street)}`);
    if (o.street2) push(`**Street 2:** ${escapeMarkdownInline(o.street2)}`);
    if (o.city) push(`**City:** ${escapeMarkdownInline(o.city)}`);
    if (o.state) push(`**State:** ${escapeMarkdownInline(o.state)}`);
    if (o.zip) push(`**ZIP:** ${escapeMarkdownInline(o.zip)}`);
    if (o.county) push(`**County:** ${escapeMarkdownInline(o.county)}`);
    if (o.country) push(`**Country:** ${escapeMarkdownInline(o.country)}`);
    if (o.otherNames && o.otherNames.length > 0)
      push(`**Co-owners:** ${escapeMarkdownInline(o.otherNames.join('; '))}`);
  }

  return lines.join('\n');
}
