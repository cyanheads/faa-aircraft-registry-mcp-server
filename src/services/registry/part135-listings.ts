/**
 * @fileoverview Generation-scoped FAA charter listings for a registration mark.
 * @module services/registry/part135-listings
 */

import type { SqliteHandle } from '@cyanheads/mcp-ts-core/mirror';
import { visibleManufacturer, visibleModel } from './registry-search.js';
import {
  AIRCRAFT_REF_TABLE,
  DEREG_TABLE,
  PART135_TABLE,
  REGISTRATION_TABLE,
  REGISTRY_GENERATION_TABLE,
  REGISTRY_PART135_TABLE,
} from './schema.js';
import { compact, type Part135Listing, type RegistrationStatusResult } from './types.js';

/**
 * M/M/S combines make and model in a single free-text alias. Serials can differ
 * between sources, so a private builder on any assignment of the mark vetoes it.
 */
const REDACTED_MODEL = `CASE WHEN trim(listed_model) != trim(coalesce(holder_name, '')) COLLATE NOCASE
  AND NOT EXISTS (
    SELECT 1 FROM (
      SELECT mfr_mdl_code FROM ${REGISTRATION_TABLE} WHERE n_number = listing.n_number
      UNION ALL
      SELECT mfr_mdl_code FROM ${DEREG_TABLE} WHERE n_number = listing.n_number
    ) AS assignments
    JOIN ${AIRCRAFT_REF_TABLE} AS ref ON ref.code = assignments.mfr_mdl_code
    WHERE (ref.mfr IS NOT NULL AND ${visibleManufacturer('ref.mfr', true)} IS NULL)
       OR (ref.model IS NOT NULL AND ${visibleModel('ref.model', true)} IS NULL)
  ) THEN listed_model END`;

/** Read inside the registration snapshot. No matching marker means unknown coverage. */
export function readPart135Listings(
  handle: SqliteHandle,
  nNumber: string,
  redact: boolean,
): Pick<RegistrationStatusResult, 'part135ListAsOf' | 'part135Listings'> {
  const loaded = handle
    .prepare<{ list_as_of: string | null }>(
      `SELECT p.list_as_of FROM ${REGISTRY_PART135_TABLE} AS p
       JOIN ${REGISTRY_GENERATION_TABLE} AS g ON g.id = p.id AND g.generation = p.generation
       WHERE p.id = 1`,
    )
    .get();
  if (!loaded) return {};
  const rows = handle
    .prepare<{
      certificate: string;
      cfr_part: string;
      district_office: string | null;
      holder_name: string | null;
      model: string | null;
      listed_serial: string | null;
      qualifier: string | null;
    }>(
      `SELECT certificate, cfr_part, district_office, listed_serial, qualifier,
        ${redact ? 'NULL' : 'holder_name'} AS holder_name,
        ${redact ? REDACTED_MODEL : 'listed_model'} AS model
       FROM ${PART135_TABLE} AS listing WHERE n_number = ? ORDER BY rowid`,
    )
    .all(nNumber);
  return {
    ...(loaded.list_as_of && { part135ListAsOf: loaded.list_as_of }),
    part135Listings: rows.map((row) =>
      compact<Part135Listing>({
        certificateDesignator: row.certificate,
        cfrPart: row.cfr_part,
        districtOffice: row.district_office ?? undefined,
        holderName: row.holder_name ?? undefined,
        listedModel: row.model ?? undefined,
        listedSerialNumber: row.listed_serial ?? undefined,
        qualifier: row.qualifier ?? undefined,
      }),
    ),
  };
}
