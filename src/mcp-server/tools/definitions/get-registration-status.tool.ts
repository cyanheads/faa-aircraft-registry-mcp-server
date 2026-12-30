/**
 * @fileoverview faa_get_registration_status — resolve registration + airworthiness
 * status for an N-number across all three status files (active MASTER,
 * reserved RESERVED, deregistered DEREG) in priority order, returning a
 * discriminated recordType. Unlike faa_lookup_registration, a known-but-inactive
 * number resolves to a definitive deregistered/reserved answer rather than a
 * not-found; a never-issued number is a valid "unknown" result, not an error.
 *
 * The output is a single object keyed on `recordType` (the tool `output` contract
 * requires a ZodObject, not a top-level discriminated union); branch-specific
 * fields are optional and populated per record type. `format()` renders only the
 * fields relevant to the resolved type.
 * @module mcp-server/tools/definitions/get-registration-status.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import { nonValidStatusNotice } from '@/services/registry/decode.js';
import { getRegistryService } from '@/services/registry/registry-service.js';
import { mirrorLoadingError } from '../../_mirror-errors.js';
import { enrichSnapshot, snapshotEnrichment } from './_response-metadata.js';
import {
  cancellationSchema,
  codedValueSchema,
  formatPendingNNumberChange,
  pendingNNumberChangeSchema,
  renderCoded,
} from './_schemas.js';

const recentDocumentSchema = z
  .object({
    documentId: z
      .string()
      .optional()
      .describe('FAA document identifier, omitted when blank on the filing.'),
    documentType: codedValueSchema
      .optional()
      .describe(
        'Document type (BOS Evidence of Ownership, S/A Security Conveyance, REL Lien Release, DIS Disclaimer, CSC Evidence of Ownership with Lien, CRT Court Documents, REP Repossession) as code + label.',
      ),
    receivedDate: z
      .string()
      .optional()
      .describe('Date the filing was received by the FAA, YYYY-MM-DD.'),
    processingDate: z
      .string()
      .optional()
      .describe('Date the filing was processed by the FAA, YYYY-MM-DD.'),
  })
  .describe('One recently filed aircraft ownership or lien document from DOCINDEX.txt.');

export const getRegistrationStatusTool = tool('faa_get_registration_status', {
  title: 'faa-aircraft-registry-mcp-server: get registration status',
  description:
    'Resolve which FAA file holds a US civil aircraft N-number — active (in the active registry file, MASTER), reserved, deregistered, or unknown. Being in the active registry file does not guarantee a valid registration: check status for valid, pending, expired, sold, or revoked states. Includes airworthiness status, any pending N-number change, cancellation history, and, when indexed, recently filed ownership/lien documents and weekly Part 135 charter listings. Reassigned numbers can refer to different aircraft. Accepts "N12345", "N-12345" or "12345". Set includeAccidents to true to send the normalized mark to NTSB for a live accident and incident lookup.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },

  input: z.object({
    includeAccidents: z
      .boolean()
      .optional()
      .describe(
        'Send the normalized N-number to NTSB for accidents and incidents. Off by default. Requires an operator-configured NTSB_API_KEY.',
      ),
    nNumber: z
      .string()
      .min(1)
      .describe(
        'US registration N-number to resolve. Accepts "N12345", "N-12345" or "12345": an optional leading N or N-, then 1–5 characters — a leading digit 1–9, then digits, optionally ending in 1–2 letters (I and O are unused).',
      ),
  }),

  output: z.object({
    recordType: z
      .enum(['active', 'deregistered', 'reserved', 'unknown'])
      .describe(
        'Which FAA registry file holds this mark: active (in the active registry file, MASTER — check status because sold, revoked, expired, pending, and unregistered marks also live there), reserved (RESERVED), deregistered (DEREG), or unknown.',
      ),
    nNumber: z.string().describe('Normalized N-number without the leading "N".'),
    nNumberDisplay: z.string().describe('N-number with the leading "N" for display.'),
    status: codedValueSchema
      .optional()
      .describe(
        'Registration/cancellation status as code + label (records in the active registry file and deregistered records).',
      ),
    airworthinessClass: codedValueSchema
      .optional()
      .describe(
        'Airworthiness classification as code + label (records in the active registry file).',
      ),
    certIssueDate: z
      .string()
      .optional()
      .describe('Certificate issue date, YYYY-MM-DD (records in the active registry file).'),
    expirationDate: z
      .string()
      .optional()
      .describe('Registration expiration date, YYYY-MM-DD (records in the active registry file).'),
    airworthinessDate: z
      .string()
      .optional()
      .describe(
        'Airworthiness certificate date, YYYY-MM-DD (records in the active registry file).',
      ),
    pendingNNumberChange: pendingNNumberChangeSchema
      .optional()
      .describe(
        'Pending N-number change reservation referencing this mark (records in the active registry file). Report typeReservation because CE indicates an expired change.',
      ),
    cancelDate: z
      .string()
      .optional()
      .describe('Cancellation date, YYYY-MM-DD (deregistered records).'),
    serialNumber: z
      .string()
      .optional()
      .describe('Manufacturer serial number (deregistered records).'),
    manufacturerModelCode: z
      .string()
      .optional()
      .describe('6–7-character manufacturer/model/series code (deregistered records).'),
    modeSCodeHex: z
      .string()
      .optional()
      .describe('Mode S code in hex / ICAO 24-bit address (deregistered records).'),
    make: z.string().optional().describe('Aircraft manufacturer name (deregistered records).'),
    model: z.string().optional().describe('Aircraft model name (deregistered records).'),
    exportCountry: z
      .string()
      .optional()
      .describe('FAA export destination country (deregistered records).'),
    yearManufactured: z.number().optional().describe('Manufacture year (deregistered records).'),
    cancellations: z
      .array(cancellationSchema)
      .optional()
      .describe('Cancellation records for this N-number, newest first with undated records last.'),
    typeReservation: codedValueSchema
      .optional()
      .describe('Type of reservation as code + label (reserved records).'),
    reserveDate: z
      .string()
      .optional()
      .describe('Date the number was reserved, YYYY-MM-DD (reserved records).'),
    expirationNoticeDate: z
      .string()
      .optional()
      .describe('Reservation expiration date (FAA EXP DATE), YYYY-MM-DD (reserved records).'),
    purgeDate: z
      .string()
      .optional()
      .describe('Scheduled purge date, YYYY-MM-DD (reserved records).'),
    nNumberForChange: z
      .string()
      .optional()
      .describe('The N-number this reservation changes to/from (reserved records).'),
    accidents: z
      .array(
        z
          .object({
            ntsbNumber: z.string().optional().describe('NTSB case identifier.'),
            eventType: z
              .string()
              .optional()
              .describe('NTSB event type, including Accident or Incident.'),
            eventDate: z.string().optional().describe('NTSB event date, YYYY-MM-DD.'),
            city: z.string().optional().describe('Event city.'),
            state: z.string().optional().describe('Event state or region.'),
            highestInjury: z
              .string()
              .optional()
              .describe('Highest injury level across the case, including any other aircraft.'),
            make: z
              .string()
              .optional()
              .describe('Reported aircraft make, subject to builder redaction.'),
            model: z
              .string()
              .optional()
              .describe('Reported aircraft model, subject to builder redaction.'),
            damage: z.string().optional().describe('Damage level for this aircraft.'),
            probableCause: z
              .string()
              .optional()
              .describe('NTSB probable cause associated with this aircraft.'),
            airframe: z
              .enum(['current', 'earlier', 'unknown'])
              .describe(
                'Serial match to the current MASTER entry or an earlier cancellation. Unknown when missing, unmatched or ambiguous.',
              ),
          })
          .describe('One NTSB event under this registration mark.'),
      )
      .optional()
      .describe(
        'Live NTSB accidents and incidents by mark. Empty means none listed. Omitted when not requested or unavailable.',
      ),
    part135ListAsOf: z.iso
      .date()
      .optional()
      .describe('FAA Part 135 workbook Last-Modified date, independent of the registry date.'),
    part135Listings: z
      .array(
        z
          .object({
            certificateDesignator: z
              .string()
              .describe('FAA operator certificate designator (DSGN).'),
            cfrPart: z
              .string()
              .describe('Operating rules as listed, including dual 121/135 entries.'),
            districtOffice: z
              .string()
              .optional()
              .describe('Certificate-holding district office (CHDO).'),
            holderName: z
              .string()
              .optional()
              .describe('Certificate holder, omitted under owner redaction.'),
            listedModel: z
              .string()
              .optional()
              .describe('Listed aircraft M/M/S, subject to builder redaction.'),
            listedSerialNumber: z
              .string()
              .optional()
              .describe(
                'Serial as listed. Compare with the registration before identifying the aircraft.',
              ),
            qualifier: z
              .string()
              .optional()
              .describe('Registration qualifier such as Exclusive Use.'),
          })
          .describe('One FAA Part 135 certificate listing for this mark.'),
      )
      .optional()
      .describe(
        'Weekly FAA Part 135 listings by mark. Omitted when unavailable. An empty list cannot establish illegal charter. Check with the local Flight Standards District Office.',
      ),
    recentDocuments: z
      .array(recentDocumentSchema)
      .optional()
      .describe(
        'Recently filed aircraft ownership and lien documents from the FAA DOCINDEX.txt rolling ~1-month window, newest first (present across all record types when indexed; omitted when DOCINDEX.txt was not loaded for this snapshot). Not a complete title history: a filing may already have been acted on, an empty array ([]) does not mean clear title, S/A or CSC does not prove a lien remains outstanding, and REL does not name which lien it released.',
      ),
  }),

  enrichment: {
    ...snapshotEnrichment,
    notice: snapshotEnrichment.notice.describe(
      'FAA snapshot freshness, registration status, Part 135 coverage and NTSB availability or coverage guidance.',
    ),
  },

  errors: [
    mirrorLoadingError,
    {
      reason: 'invalid_n_number',
      // Raised in registry-service's shared N-number gate, not in this handler.
      thrownBy: 'service',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The input is not a structurally valid N-number (after an optional leading "N" or "N-": 1–5 characters, a leading digit 1–9, then digits, optionally 1–2 trailing letters; I and O are unused).',
      recovery:
        'Supply a valid N-number such as "N172SP", "N-172SP" or "N12345" (leading N or N- optional), or use faa_search_registrations to find one by make/model, state, or Mode S code.',
    },
  ],

  async handler(input, ctx) {
    const service = getRegistryService();
    let dataAsOf: string | undefined;
    const { ntsbNotice, ...result } = await service.getRegistrationStatus(
      input.nNumber,
      ctx,
      (snapshot) => {
        dataAsOf = snapshot.dataAsOf;
      },
      input.includeAccidents,
    );
    // The service returns a discriminated union; flatten to the object output.
    const statusNotice =
      result.recordType === 'active' ? nonValidStatusNotice(result.status?.code) : undefined;
    const charterNotice =
      result.part135Listings?.length === 0
        ? 'Absence from the FAA Part 135 list cannot establish illegal charter. Check with the local Flight Standards District Office.'
        : undefined;
    enrichSnapshot(ctx, dataAsOf, statusNotice, charterNotice, ntsbNotice);
    return result;
  },

  format: (r) => {
    /**
     * Fields render linearly (not switch-gated on recordType) so every terminal
     * field satisfies format-parity — for real data only the resolved branch
     * carries values, so unrelated lines stay absent.
     */
    const label: Record<typeof r.recordType, string> = {
      active: 'In the active registry file',
      deregistered: 'Deregistered (cancelled)',
      reserved: 'Reserved N-number',
      unknown:
        'Unknown — not found in the active, deregistered, or reserved files. It may never have been issued.',
    };
    const lines: string[] = [
      `## ${escapeMarkdownInline(r.nNumberDisplay)} (N-number: ${escapeMarkdownInline(r.nNumber)})`,
      `**Record type:** ${label[r.recordType]}`,
    ];
    const push = (line?: string) => {
      if (line) lines.push(line);
    };
    push(
      renderCoded(
        r.recordType === 'deregistered' ? 'Status recorded at cancellation' : 'Status',
        r.status,
      ),
    );
    push(renderCoded('Airworthiness class', r.airworthinessClass));
    if (r.certIssueDate) push(`**Certificate issued:** ${escapeMarkdownInline(r.certIssueDate)}`);
    if (r.airworthinessDate)
      push(`**Airworthiness date:** ${escapeMarkdownInline(r.airworthinessDate)}`);
    if (r.expirationDate) push(`**Expires:** ${escapeMarkdownInline(r.expirationDate)}`);
    for (const line of formatPendingNNumberChange(r.pendingNNumberChange)) push(line);
    if (r.cancelDate) push(`**Cancelled:** ${escapeMarkdownInline(r.cancelDate)}`);
    if (r.serialNumber) push(`**Serial number:** ${escapeMarkdownInline(r.serialNumber)}`);
    if (r.manufacturerModelCode)
      push(`**Mfr/model code:** ${escapeMarkdownInline(r.manufacturerModelCode)}`);
    if (r.modeSCodeHex) push(`**Mode S (hex):** ${escapeMarkdownInline(r.modeSCodeHex)}`);
    if (r.make) push(`**Make:** ${escapeMarkdownInline(r.make)}`);
    if (r.model) push(`**Model:** ${escapeMarkdownInline(r.model)}`);
    if (r.exportCountry) push(`**Export country:** ${escapeMarkdownInline(r.exportCountry)}`);
    if (r.yearManufactured !== undefined) push(`**Year manufactured:** ${r.yearManufactured}`);
    push(renderCoded('Reservation type', r.typeReservation));
    if (r.reserveDate) push(`**Reserved:** ${escapeMarkdownInline(r.reserveDate)}`);
    if (r.expirationNoticeDate)
      push(`**Reservation expiration:** ${escapeMarkdownInline(r.expirationNoticeDate)}`);
    if (r.purgeDate) push(`**Purge date:** ${escapeMarkdownInline(r.purgeDate)}`);
    if (r.nNumberForChange)
      push(`**N-number for change:** ${escapeMarkdownInline(r.nNumberForChange)}`);
    if (r.cancellations?.length) {
      lines.push('', '### Cancellation history for this N-number');
      for (const [index, row] of r.cancellations.entries()) {
        lines.push('', `#### Cancellation ${index + 1}`);
        if (row.cancelDate) push(`**Cancelled:** ${escapeMarkdownInline(row.cancelDate)}`);
        if (row.certIssueDate)
          push(`**Certificate issued:** ${escapeMarkdownInline(row.certIssueDate)}`);
        if (row.airworthinessDate)
          push(`**Airworthiness date:** ${escapeMarkdownInline(row.airworthinessDate)}`);
        push(renderCoded('Airworthiness class', row.airworthinessClass));
        if (row.serialNumber) push(`**Serial number:** ${escapeMarkdownInline(row.serialNumber)}`);
        if (row.manufacturerModelCode)
          push(`**Mfr/model code:** ${escapeMarkdownInline(row.manufacturerModelCode)}`);
        if (row.make) push(`**Make:** ${escapeMarkdownInline(row.make)}`);
        if (row.model) push(`**Model:** ${escapeMarkdownInline(row.model)}`);
        if (row.exportCountry)
          push(`**Export country:** ${escapeMarkdownInline(row.exportCountry)}`);
        push(renderCoded('Status recorded at cancellation', row.status));
      }
    }
    if (r.part135ListAsOf)
      push(`**Part 135 list as of:** ${escapeMarkdownInline(r.part135ListAsOf)}`);
    if (r.part135Listings !== undefined) {
      if (!r.part135Listings.length) push('No FAA Part 135 listings for this N-number.');
      for (const row of r.part135Listings) {
        lines.push(
          '',
          `### Part 135 certificate ${escapeMarkdownInline(row.certificateDesignator)}`,
        );
        push(`**CFR part:** ${escapeMarkdownInline(row.cfrPart)}`);
        if (row.districtOffice)
          push(`**District office:** ${escapeMarkdownInline(row.districtOffice)}`);
        if (row.holderName) push(`**Certificate holder:** ${escapeMarkdownInline(row.holderName)}`);
        if (row.listedModel) push(`**Listed model:** ${escapeMarkdownInline(row.listedModel)}`);
        if (row.listedSerialNumber)
          push(`**Listed serial number:** ${escapeMarkdownInline(row.listedSerialNumber)}`);
        if (row.qualifier) push(`**Qualifier:** ${escapeMarkdownInline(row.qualifier)}`);
      }
    }
    if (r.recentDocuments !== undefined) {
      lines.push('', '### Recently filed documents (DOCINDEX rolling ~1-month window)');
      if (r.recentDocuments.length === 0) {
        lines.push(
          'No recently filed ownership or lien documents in the current DOCINDEX window (does not indicate clear title).',
        );
      } else {
        for (const [index, doc] of r.recentDocuments.entries()) {
          lines.push('', `#### Document ${index + 1}`);
          push(renderCoded('Document type', doc.documentType));
          if (doc.documentId) push(`**Document ID:** ${escapeMarkdownInline(doc.documentId)}`);
          if (doc.receivedDate) push(`**Received:** ${escapeMarkdownInline(doc.receivedDate)}`);
          if (doc.processingDate)
            push(`**Processed:** ${escapeMarkdownInline(doc.processingDate)}`);
        }
      }
    }
    if (r.accidents !== undefined) {
      lines.push('', '### NTSB accidents and incidents');
      if (!r.accidents.length) push('No NTSB events listed under this mark.');
      for (const [index, event] of r.accidents.entries()) {
        lines.push('', `#### Event ${index + 1}`);
        if (event.ntsbNumber) push(`**NTSB number:** ${escapeMarkdownInline(event.ntsbNumber)}`);
        if (event.eventType) push(`**Event type:** ${escapeMarkdownInline(event.eventType)}`);
        if (event.eventDate) push(`**Event date:** ${escapeMarkdownInline(event.eventDate)}`);
        if (event.city) push(`**City:** ${escapeMarkdownInline(event.city)}`);
        if (event.state) push(`**State or region:** ${escapeMarkdownInline(event.state)}`);
        if (event.highestInjury)
          push(`**Highest injury in case:** ${escapeMarkdownInline(event.highestInjury)}`);
        push(`**Airframe:** ${event.airframe}`);
        if (event.make) push(`**Make:** ${escapeMarkdownInline(event.make)}`);
        if (event.model) push(`**Model:** ${escapeMarkdownInline(event.model)}`);
        if (event.damage) push(`**Damage:** ${escapeMarkdownInline(event.damage)}`);
        if (event.probableCause)
          push(`**Probable cause:** ${escapeMarkdownInline(event.probableCause)}`);
      }
    }
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
