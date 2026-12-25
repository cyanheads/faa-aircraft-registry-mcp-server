/**
 * @fileoverview faa_lookup_registration — the 80% tool. Decodes one N-number to
 * its full pre-joined active record: aircraft make/model, engine, year,
 * registration + airworthiness status, Mode S code, registrant state, and (when
 * redaction is off) registered owner. One call resolves the MASTER→ACFTREF→ENGINE
 * join and decodes every coded field. A known-but-inactive number not-founds here
 * with a pointer to faa_get_registration_status.
 * @module mcp-server/tools/definitions/lookup-registration.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { nonValidStatusNotice } from '@/services/registry/decode.js';
import { getRegistryService } from '@/services/registry/registry-service.js';
import { mirrorLoadingError } from '../../_mirror-errors.js';
import { enrichSnapshot, snapshotEnrichment } from './_response-metadata.js';
import { formatRegistrationRecord, registrationRecordSchema } from './_schemas.js';

export const lookupRegistrationTool = tool('faa_lookup_registration', {
  title: 'faa-aircraft-registry-mcp-server: lookup registration',
  description:
    'Decode one US civil aircraft N-number from the active registry file (MASTER) to its full registration record — aircraft make/model, engine, year manufactured, airworthiness, registration status, any pending N-number change, Mode S (ICAO 24-bit) code, registrant state, and registered owner (when owner-PII redaction is off). The active registry file also holds pending, sold, expired, revoked, and unregistered marks; check status to verify whether the registration is valid. Accepts "N12345", "N-12345" or "12345" (the leading N or N- is optional). Returns ownerRedacted: true when owner details were withheld; the registrant state is returned either way. A number not in the active registry file (deregistered or reserved) is not found here — use faa_get_registration_status for its current state.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },

  input: z.object({
    nNumber: z
      .string()
      .min(1)
      .describe(
        'US registration N-number to decode. Accepts "N12345", "N-12345" or "12345": an optional leading N or N-, then 1–5 characters — a leading digit 1–9, then digits, optionally ending in 1–2 letters (I and O are unused).',
      ),
  }),

  output: registrationRecordSchema,

  enrichment: snapshotEnrichment,

  errors: [
    mirrorLoadingError,
    {
      reason: 'not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'The N-number is well-formed but is not in the active registry file.',
      recovery:
        'Call faa_get_registration_status to check whether the number is deregistered or reserved, or faa_search_registrations to find the right N-number.',
    },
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
    const record = await service.lookupRegistration(input.nNumber, ctx, (snapshot) => {
      dataAsOf = snapshot.dataAsOf;
    });
    if (!record) {
      throw ctx.fail(
        'not_found',
        `N-number "${input.nNumber}" is not in the active registry file.`,
      );
    }
    enrichSnapshot(ctx, dataAsOf, nonValidStatusNotice(record.status?.code));
    return record;
  },

  format: (result) => [{ type: 'text', text: formatRegistrationRecord(result) }],
});
