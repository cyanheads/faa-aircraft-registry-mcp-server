/**
 * @fileoverview Domain types for the FAA registry service — the decoded,
 * redaction-aware shapes returned to tool handlers. Raw single-char codes are
 * preserved alongside their decoded labels so an agent gets human-readable
 * values without losing the canonical code. Permissible (often-blank) fields are
 * optional and never fabricated from a blank upstream field.
 * @module services/registry/types
 */

import type { SqlValue } from '@cyanheads/mcp-ts-core/mirror';
import type { AviationEvent } from '@/services/ntsb/aviation-cases.js';

/** A coded field surfaced as both its raw code and decoded label. */
export interface CodedValue {
  /** The raw code as stored in the registry. */
  code: string;
  /** The decoded human-readable label, omitted when the code is unknown. */
  label?: string;
}

/** Owner / registrant block — present only when PII redaction is off. */
export interface OwnerDetail {
  city?: string;
  country?: string;
  county?: string;
  name?: string;
  /** Co-owner names (1–5), only when PII is unredacted. */
  otherNames?: string[];
  state?: string;
  street?: string;
  street2?: string;
  /** Registrant type (Individual / LLC / Corporation / …). */
  typeRegistrant?: CodedValue;
  zip?: string;
}

/** A reservation referencing this active mark as the source of a pending N-number change. */
export interface PendingNNumberChange {
  /** Reserved replacement N-number in conventional display form with the leading `N` (e.g. `N100FZ`). */
  nNumber: string;
  /** Date the reservation was made, YYYY-MM-DD. */
  reserveDate?: string;
  /** Reservation type (NC, NN, CN, or CE — CE means the change expired). */
  typeReservation?: CodedValue;
}

/** One recently filed aircraft ownership or lien document from DOCINDEX.txt. */
export interface RecentDocumentRecord {
  /** FAA document ID, omitted when blank on the filing. */
  documentId?: string;
  /** Document type (BOS, S/A, REL, DIS, CSC, CRT, REP) as code + label. */
  documentType?: CodedValue;
  /** Date the filing was processed, YYYY-MM-DD. */
  processingDate?: string;
  /** Date the filing was received by the FAA, YYYY-MM-DD. */
  receivedDate?: string;
}

/** A full active-registration record (MASTER, pre-joined with ACFTREF/ENGINE). */
export interface RegistrationRecord {
  aircraftType?: CodedValue;
  airworthinessClass?: CodedValue;
  airworthinessDate?: string;
  approvedOperations?: CodedValue[];
  /** Raw approved-operations sub-code string (chars 2–10 of CERTIFICATION). */
  approvedOperationsRaw?: string;
  certIssueDate?: string;
  /** Rated horsepower per engine. */
  engineHorsepower?: number;
  engineMake?: string;
  engineManufacturerModelCode?: string;
  engineModel?: string;
  /** Rated thrust per engine, in pounds. */
  engineThrustLbs?: number;
  engineType?: CodedValue;
  expirationDate?: string;
  /** Always set (defaults to false) — the registry's fractional-ownership flag. */
  fractionalOwner: boolean;
  kitManufacturer?: string;
  kitModel?: string;
  lastActionDate?: string;
  make?: string;
  manufacturerModelCode?: string;
  model?: string;
  /** ICAO 24-bit address (hex) — the key opensky uses for live flight data. */
  modeSCodeHex?: string;
  modeSCodeOctal?: string;
  /** Normalized N-number without the leading `N`. */
  nNumber: string;
  /** With the conventional leading `N`, for display. */
  nNumberDisplay: string;
  /** Owner block — present only when redaction is off. */
  owner?: OwnerDetail;
  /** True when owner PII was withheld from this payload by the redaction gate. */
  ownerRedacted: boolean;
  /** Pending N-number change reservation pointing at this active mark, if any. */
  pendingNNumberChange?: PendingNNumberChange;
  region?: CodedValue;
  serialNumber?: string;
  /** Registrant state/territory abbreviation — returned in both redaction modes. */
  state?: string;
  status?: CodedValue;
  uniqueId?: string;
  yearManufactured?: number;
}

/** An aircraft reference record (ACFTREF), decoded. */
export interface AircraftTypeRecord {
  aircraftType?: CodedValue;
  builderCertification?: CodedValue;
  category?: CodedValue;
  /** 6–7-character manufacturer/model/series code. */
  code: string;
  cruiseSpeedMph?: number;
  engineType?: CodedValue;
  manufacturer?: string;
  model?: string;
  numberOfEngines?: number;
  numberOfSeats?: number;
  typeCertificateDataHolder?: string;
  typeCertificateDataSheet?: string;
  /** Literal weight class string (e.g. `CLASS 1`). */
  weightClass?: string;
  /** Maximum gross takeoff weight range, omitted when the raw class is unknown. */
  weightClassLabel?: string;
}

/** A summary row from a registration search (decoded, redaction-aware). */
export interface RegistrationSummary {
  aircraftType?: CodedValue;
  airworthinessClass?: CodedValue;
  certIssueDate?: string;
  engineManufacturerModelCode?: string;
  expirationDate?: string;
  kitManufacturer?: string;
  kitModel?: string;
  make?: string;
  manufacturerModelCode?: string;
  model?: string;
  modeSCodeHex?: string;
  nNumber: string;
  nNumberDisplay: string;
  /** Registrant name — present only when redaction is off. */
  ownerName?: string;
  ownerRedacted: boolean;
  serialNumber?: string;
  state?: string;
  status?: CodedValue;
  yearManufactured?: number;
}

/** A summary row from an aircraft-type search. */
export interface AircraftTypeSummary {
  aircraftType?: CodedValue;
  category?: CodedValue;
  code: string;
  manufacturer?: string;
  model?: string;
  numberOfEngines?: number;
  numberOfSeats?: number;
}

/** One historical DEREG entry for an N-number, which may have been reassigned. */
export interface CancellationRecord {
  airworthinessClass?: CodedValue;
  airworthinessDate?: string;
  cancelDate?: string;
  certIssueDate?: string;
  exportCountry?: string;
  make?: string;
  manufacturerModelCode?: string;
  model?: string;
  serialNumber?: string;
  status?: CodedValue;
}

/** One DEREG row from a cancellation search: its history fields plus the mark it was under. */
export interface CancellationSummary extends CancellationRecord {
  /** The ICAO 24-bit address (hex) of the mark, not of the airframe. */
  modeSCodeHex?: string;
  /** Normalized N-number without the leading `N`. */
  nNumber: string;
  nNumberDisplay: string;
  yearManufactured?: number;
}

/** One FAA operator certificate listing for this mark, independent of registry status. */
export interface Part135Listing {
  certificateDesignator: string;
  cfrPart: string;
  districtOffice?: string;
  holderName?: string;
  listedModel?: string;
  listedSerialNumber?: string;
  qualifier?: string;
}

/** Discriminated registration-status resolution across all three status files. */
export type RegistrationStatusResult = {
  /** Available only on a requested, successful NTSB search. */
  accidents?: AviationEvent[];
  /** Merged into snapshot notices at the tool boundary. */
  ntsbNotice?: string;
  /** All cancellations for this N-number, newest first and undated last. */
  cancellations?: CancellationRecord[];
  /** Weekly workbook Last-Modified date, independent of the registry source date. */
  part135ListAsOf?: string;
  /** An empty array requires a complete workbook for this generation. */
  part135Listings?: Part135Listing[];
  /**
   * Recently filed aircraft ownership/lien documents from DOCINDEX.txt, newest first.
   * Present (including `[]`) only when DOCINDEX.txt was loaded for the served generation.
   */
  recentDocuments?: RecentDocumentRecord[];
} & (
  | {
      recordType: 'active';
      nNumber: string;
      nNumberDisplay: string;
      status?: CodedValue;
      airworthinessClass?: CodedValue;
      certIssueDate?: string;
      expirationDate?: string;
      airworthinessDate?: string;
      pendingNNumberChange?: PendingNNumberChange;
    }
  | (Omit<CancellationRecord, 'airworthinessClass' | 'airworthinessDate' | 'certIssueDate'> & {
      recordType: 'deregistered';
      nNumber: string;
      nNumberDisplay: string;
      modeSCodeHex?: string;
      yearManufactured?: number;
    })
  | {
      recordType: 'reserved';
      nNumber: string;
      nNumberDisplay: string;
      typeReservation?: CodedValue;
      reserveDate?: string;
      expirationNoticeDate?: string;
      purgeDate?: string;
      nNumberForChange?: string;
    }
  | {
      recordType: 'unknown';
      nNumber: string;
      nNumberDisplay: string;
    }
);

/** Dimensions supported by `groupBy` on `faa_search_registrations`. */
export const REGISTRATION_GROUP_BY_DIMENSIONS = [
  'state',
  'status',
  'aircraftType',
  'airworthinessClass',
  'yearManufactured',
  'manufacturerModelCode',
  'engineManufacturerModelCode',
] as const;

export type RegistrationGroupByDimension = (typeof REGISTRATION_GROUP_BY_DIMENSIONS)[number];

/** Dimensions supported by `groupBy` on `faa_search_cancellations`. */
export const CANCELLATION_GROUP_BY_DIMENSIONS = [
  'exportCountry',
  'cancelYear',
  'status',
  'airworthinessClass',
  'yearManufactured',
  'manufacturerModelCode',
] as const;

export type CancellationGroupByDimension = (typeof CANCELLATION_GROUP_BY_DIMENSIONS)[number];

/** One grouped count bucket from a grouped registration search. */
export interface RegistrationGroup {
  aircraftType?: CodedValue;
  airworthinessClass?: CodedValue;
  count: number;
  engineManufacturerModelCode?: string;
  make?: string;
  manufacturerModelCode?: string;
  model?: string;
  state?: string;
  status?: CodedValue;
  yearManufactured?: number;
}

/** One grouped count bucket from a grouped cancellation search. */
export interface CancellationGroup {
  airworthinessClass?: CodedValue;
  cancelYear?: number;
  count: number;
  exportCountry?: string;
  make?: string;
  manufacturerModelCode?: string;
  model?: string;
  status?: CodedValue;
  yearManufactured?: number;
}

/** Search filters for {@link RegistryService.searchRegistrations}. */
export interface RegistrationSearchFilters {
  aircraftType?: string;
  airworthinessClass?: string;
  engineManufacturerModelCode?: string;
  groupBy?: readonly RegistrationGroupByDimension[];
  kitManufacturer?: string;
  limit: number;
  makeModel?: string;
  manufacturerModelCode?: string;
  modeSCode?: string;
  /** Zero-based index of the first row to return. */
  offset: number;
  ownerName?: string;
  serialNumber?: string;
  state?: string;
  status?: string;
  /** Latest year manufactured, inclusive. A blank (NULL or 0) year never matches. */
  yearManufacturedMax?: number;
  /** Earliest year manufactured, inclusive. A blank (NULL or 0) year never matches. */
  yearManufacturedMin?: number;
}

/** Search filters for {@link RegistryService.searchAircraftTypes}. */
export interface AircraftTypeSearchFilters {
  aircraftType?: string;
  category?: string;
  limit: number;
  /** Zero-based index of the first row to return. */
  offset: number;
  query?: string;
}

/**
 * Search filters for {@link RegistryService.searchCancellations}, AND-combined.
 * A blank or whitespace-only string is unset; at least one filter is required.
 */
export interface CancellationSearchFilters {
  /** Earliest cancel date, YYYY-MM-DD, inclusive. An undated row never matches a bound. */
  cancelDateFrom?: string;
  /** Latest cancel date, YYYY-MM-DD, inclusive. An undated row never matches a bound. */
  cancelDateTo?: string;
  /** Case-insensitive prefix of the FAA's export-country spelling. */
  exportCountry?: string;
  groupBy?: readonly CancellationGroupByDimension[];
  limit: number;
  /** Five characters (manufacturer + model) match every series; 6–7 match one code exactly. */
  manufacturerModelCode?: string;
  /** Zero-based index of the first row to return. */
  offset: number;
  /** Exact serial number, trimmed and matched case-insensitively. */
  serialNumber?: string;
}

/** Stored-country miss diagnostics when an exportCountry search matches nothing. */
export interface ExportCountryMiss {
  /** The trimmed, typographically folded exportCountry value that matched no stored prefix. */
  input: string;
  /** Up to 5 stored FAA export_country spellings sharing a distinctive word, ranked by overlap then alphabetically. */
  suggestions: string[];
}

/** A cancellation search page with optional exportCountry miss diagnostics. */
export interface CancellationSearchPage extends SearchPage<CancellationSummary> {
  /** Present only when totalCount is 0 and no stored export_country starts with the searched prefix. */
  exportCountryMiss?: ExportCountryMiss;
}

/** A result page that discloses truncation and the total against the requested cap. */
export interface SearchPage<T> {
  /** The limit applied. */
  cap: number;
  items: T[];
  /** Total matches for the filters, across all pages (before limit/offset). */
  totalCount: number;
  /** True when rows remain beyond this page — i.e. `offset + items.length < totalCount`. */
  truncated: boolean;
}

/** A paged grouped-count result carrying both matching-record total and distinct-group count. */
export interface GroupedSearchPage<T> {
  /** The limit applied to groups. */
  cap: number;
  /** Present only on grouped cancellation searches when totalCount is 0 and exportCountry matched no stored prefix. */
  exportCountryMiss?: ExportCountryMiss;
  /** Total distinct groups across all pages (before limit/offset). */
  groupCount: number;
  items: T[];
  /** Total matching records across all groups (before limit/offset). */
  totalCount: number;
  /** True when groups remain beyond this page — i.e. `offset + items.length < groupCount`. */
  truncated: boolean;
}

/** A raw mirror row keyed by declared column. */
export type Row = Record<string, SqlValue>;

/**
 * Strip keys whose value is `undefined`, returning a value that satisfies
 * `exactOptionalPropertyTypes` (an absent optional property, not one set to
 * `undefined`). Lets a mapper assemble a flat object with `field: value ?? undefined`
 * and drop the blanks in one pass instead of dozens of conditional spreads.
 */
export function compact<T extends object>(obj: { [K in keyof T]: T[K] | undefined }): T {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value !== undefined) out[key] = value;
  }
  return out as T;
}
