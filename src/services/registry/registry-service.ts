/**
 * @fileoverview Registry service — the read path over the on-disk FAA SQLite
 * mirror. Reads lookup, status and search results in one SQLite snapshot per
 * request, applying manufacturer, model and owner redaction before results are
 * exposed.
 * @module services/registry/registry-service
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { validationError } from '@cyanheads/mcp-ts-core/errors';
import type { Mirror, SqliteHandle } from '@cyanheads/mcp-ts-core/mirror';
import { lookupAviationCases } from '@/services/ntsb/ntsb-service.js';
import {
  decodeAircraftCategory,
  decodeAirworthinessClass,
  decodeApprovedOperations,
  decodeBuilderCert,
  decodeDocumentType,
  decodeFractionalOwner,
  decodeRegion,
  decodeStatusCode,
  decodeTypeAircraft,
  decodeTypeEngine,
  decodeTypeRegistrant,
  decodeTypeReservation,
  decodeWeightClass,
} from './decode.js';
import {
  type EngineTypeSearchFilters,
  type EngineTypeSearchPage,
  readEngineTypes,
} from './engine-search.js';
import {
  cleanField,
  displayNNumber,
  isValidAircraftCode,
  isValidNNumber,
  normalizeNNumber,
} from './normalize.js';
import { readPart135Listings } from './part135-listings.js';
import { createRegistryMirror } from './registry-mirror.js';
import {
  CANCELLATION_SOURCE,
  cancellationColumns,
  cancellationConditions,
  findExportCountryMiss,
  normalizeExportCountry,
  REGISTRATION_REFERENCE_JOIN,
  readAircraftTypes,
  readCancellationGroups,
  readCancellations,
  readRegistrationGroups,
  readRegistrations,
  validateGroupBy,
  visibleKitManufacturer,
  visibleKitModel,
  visibleManufacturer,
  visibleModel,
} from './registry-search.js';
import { type RegistrySnapshot, withRegistrySnapshot } from './registry-snapshot.js';
import {
  AIRCRAFT_REF_TABLE,
  DOC_INDEX_TABLE,
  ENGINE_REF_TABLE,
  REGISTRATION_TABLE,
  REGISTRY_DOC_INDEX_TABLE,
  REGISTRY_GENERATION_TABLE,
  RESERVED_TABLE,
} from './schema.js';
import {
  type AircraftTypeRecord,
  type AircraftTypeSearchFilters,
  type AircraftTypeSummary,
  type CancellationGroup,
  type CancellationGroupByDimension,
  type CancellationRecord,
  type CancellationSearchFilters,
  type CancellationSearchPage,
  type CancellationSummary,
  type CodedValue,
  compact,
  type GroupedSearchPage,
  type OwnerDetail,
  type PendingNNumberChange,
  type RecentDocumentRecord,
  type RegistrationGroup,
  type RegistrationGroupByDimension,
  type RegistrationRecord,
  type RegistrationSearchFilters,
  type RegistrationStatusResult,
  type RegistrationSummary,
  type Row,
  type SearchPage,
} from './types.js';

/** Server config slice the registry service needs. */
export interface RegistryServiceOptions {
  databaseUrl: string;
  mirrorPath: string;
  ntsbApiKey?: string | undefined;
  redactOwnerPii: boolean;
}

type SnapshotObserver = (snapshot: RegistrySnapshot) => void;

/** Build a `CodedValue` from a raw code + decoder, omitting absent codes. */
function coded(
  code: string | null | undefined,
  decoder: (c?: string | null) => string | undefined,
): CodedValue | undefined {
  const cleaned = cleanField(code ?? undefined);
  if (!cleaned) return;
  const label = decoder(cleaned);
  return label ? { code: cleaned, label } : { code: cleaned };
}

/** Read a string column from a raw row, normalized to `string | undefined`. */
function str(row: Row, key: string): string | undefined {
  const value = row[key];
  return typeof value === 'string' ? cleanField(value) : undefined;
}

/** Read a numeric column from a raw row. */
function num(row: Row, key: string): number | undefined {
  const value = row[key];
  return typeof value === 'number' ? value : undefined;
}

/**
 * Read a numeric FAA spec column where the FAA encodes a blank/unknown value as
 * `0` — cruise speed, year manufactured, seats. Maps that `0` to `undefined` so a
 * permissible blank renders as absent, never as a fabricated real value (e.g. a
 * "0 mph" cruise or a "year 0" aircraft). NOT for `num_engines`, where `0` is a
 * legitimate value on unpowered aircraft (gliders, balloons) — use {@link num}.
 */
function numZeroAsBlank(row: Row, key: string): number | undefined {
  const value = num(row, key);
  return value === 0 ? undefined : value;
}

/** The first five characters of a code — manufacturer and model, any series. */
const MANUFACTURER_MODEL_PREFIX = /^[0-9A-Z]{5}$/;

export class RegistryService {
  readonly #ntsbApiKey: string | undefined;
  private readonly mirror: Mirror;
  private readonly redactOwnerPii: boolean;

  constructor(options: RegistryServiceOptions) {
    this.redactOwnerPii = options.redactOwnerPii;
    this.#ntsbApiKey = options.ntsbApiKey;
    this.mirror = createRegistryMirror({
      mirrorPath: options.mirrorPath,
      databaseUrl: options.databaseUrl,
    });
  }

  /** Whether owner-name search is permitted (false when PII is redacted). */
  get ownerSearchEnabled(): boolean {
    return !this.redactOwnerPii;
  }

  /** The underlying mirror — exposed for the lifecycle CLI and scheduler. */
  get mirrorInstance(): Mirror {
    return this.mirror;
  }

  private async read<T>(
    query: (handle: SqliteHandle) => T,
    onSnapshot: SnapshotObserver | undefined,
  ): Promise<T> {
    const handle = await this.mirror.raw();
    return withRegistrySnapshot(handle, (snapshot) => {
      const result = query(handle);
      onSnapshot?.(snapshot);
      return result;
    });
  }

  /**
   * Reject a malformed N-number before it becomes a misleading not-found/unknown
   * answer. Shared by lookupRegistration + getRegistrationStatus (and, through
   * lookupRegistration, the resource). Carries the contract `reason` on the wire;
   * the framework fills the declaring tool's or resource's `recovery` hint.
   */
  private failInvalidNNumber(input: string): never {
    throw validationError(
      `"${input}" is not a valid US N-number. Expected 1–5 characters after an optional leading "N" or "N-": a leading digit 1–9, then digits, optionally ending in one or two letters (I and O are not used). Example: N172SP.`,
      { reason: 'invalid_n_number' },
    );
  }

  /** Reject a malformed manufacturer/model/series code before querying. */
  private failInvalidCode(
    input: string,
    expected = '6–7 uppercase alphanumeric characters (e.g. "2072714")',
  ): never {
    throw validationError(
      `"${input}" is not a valid manufacturer/model/series code. Expected ${expected}. Discover codes with faa_search_aircraft_types.`,
      { reason: 'invalid_code' },
    );
  }

  /** Lookup one active registration by N-number, fully decoded and joined. */
  lookupRegistration(
    nNumberInput: string,
    ctx: Context,
    onSnapshot?: SnapshotObserver,
  ): Promise<RegistrationRecord | undefined> {
    return this.read((handle) => {
      const nNumber = normalizeNNumber(nNumberInput);
      if (!isValidNNumber(nNumber)) this.failInvalidNNumber(nNumberInput);
      ctx.log.debug('Looking up registration', { nNumber });
      const row = handle
        .prepare<Row>(
          `SELECT r.*, ${visibleManufacturer('r.make', this.redactOwnerPii)} AS visible_make,
                ${visibleModel('r.model', this.redactOwnerPii)} AS visible_model,
                ${visibleKitManufacturer(this.redactOwnerPii)} AS visible_kit_mfr,
                ${visibleKitModel(this.redactOwnerPii)} AS visible_kit_model,
                engine.horsepower, engine.thrust
           FROM ${REGISTRATION_TABLE} AS r ${REGISTRATION_REFERENCE_JOIN}
           LEFT JOIN ${ENGINE_REF_TABLE} AS engine ON engine.code = r.eng_mfr_mdl_code
          WHERE r.n_number = ?`,
        )
        .get(nNumber);
      if (!row) return;
      const pendingNNumberChange = this.readPendingNNumberChange(handle, nNumber);
      return this.toRegistrationRecord(row, pendingNNumberChange);
    }, onSnapshot);
  }

  /** Decode a 6–7-character manufacturer/model/series code to aircraft specs. */
  getAircraftType(
    codeInput: string,
    ctx: Context,
    onSnapshot?: SnapshotObserver,
  ): Promise<AircraftTypeRecord | undefined> {
    return this.read((handle) => {
      const code = codeInput.trim().toUpperCase();
      if (!isValidAircraftCode(code)) this.failInvalidCode(codeInput);
      ctx.log.debug('Looking up aircraft type', { code });
      const row = handle
        .prepare<Row>(
          `SELECT ref.*, ${visibleManufacturer('ref.mfr', this.redactOwnerPii)} AS visible_make,
                ${visibleModel('ref.model', this.redactOwnerPii)} AS visible_model
           FROM ${AIRCRAFT_REF_TABLE} AS ref WHERE ref.code = ?`,
        )
        .get(code);
      return row ? this.toAircraftTypeRecord(row) : undefined;
    }, onSnapshot);
  }

  /** Search active registrations by owner/make-model/state/type/Mode S code. */
  searchRegistrations(
    filters: RegistrationSearchFilters,
    ctx: Context,
    onSnapshot?: SnapshotObserver,
  ): Promise<SearchPage<RegistrationSummary>> {
    return this.read((handle) => {
      const code = filters.manufacturerModelCode?.trim().toUpperCase();
      if (code && !isValidAircraftCode(code)) this.failInvalidCode(code);
      ctx.log.debug('Searching registrations', { limit: filters.limit, offset: filters.offset });
      const page = readRegistrations(handle, filters, this.redactOwnerPii, code);
      return { ...page, items: page.items.map((row) => this.toRegistrationSummary(row)) };
    }, onSnapshot);
  }

  /** Group and count active registrations matching the supplied filters. */
  searchRegistrationGroups(
    filters: RegistrationSearchFilters & { groupBy: readonly RegistrationGroupByDimension[] },
    ctx: Context,
    onSnapshot?: SnapshotObserver,
  ): Promise<GroupedSearchPage<RegistrationGroup>> {
    return this.read((handle) => {
      const code = filters.manufacturerModelCode?.trim().toUpperCase();
      if (code && !isValidAircraftCode(code)) this.failInvalidCode(code);
      ctx.log.debug('Grouping registrations', {
        groupBy: filters.groupBy,
        limit: filters.limit,
        offset: filters.offset,
      });
      const page = readRegistrationGroups(handle, filters, this.redactOwnerPii, code);
      return { ...page, items: page.items.map((row) => this.toRegistrationGroup(row)) };
    }, onSnapshot);
  }

  /** Search the aircraft reference table via its FTS index + optional filters. */
  searchAircraftTypes(
    filters: AircraftTypeSearchFilters,
    ctx: Context,
    onSnapshot?: SnapshotObserver,
  ): Promise<SearchPage<AircraftTypeSummary>> {
    return this.read((handle) => {
      ctx.log.debug('Searching aircraft types', { limit: filters.limit, offset: filters.offset });
      const page = readAircraftTypes(handle, filters, this.redactOwnerPii);
      return { ...page, items: page.items.map((row) => this.toAircraftTypeSummary(row)) };
    }, onSnapshot);
  }

  /** Search the engine reference table by model and optional manufacturer, ranked by active registrations. */
  searchEngineTypes(
    filters: EngineTypeSearchFilters,
    ctx: Context,
    onSnapshot?: SnapshotObserver,
  ): Promise<EngineTypeSearchPage> {
    return this.read((handle) => {
      ctx.log.debug('Searching engine types', { limit: filters.limit, offset: filters.offset });
      return readEngineTypes(handle, filters);
    }, onSnapshot);
  }

  /** Validate and normalize cancellation filters before reading the mirror. */
  private prepareCancellationSearch(filters: CancellationSearchFilters) {
    const code = filters.manufacturerModelCode?.trim().toUpperCase() || undefined;
    if (code && !isValidAircraftCode(code) && !MANUFACTURER_MODEL_PREFIX.test(code)) {
      this.failInvalidCode(
        code,
        '5 uppercase alphanumeric characters for every series of one manufacturer and model (e.g. "20727"), or 6–7 for one exact code (e.g. "2072714")',
      );
    }
    return {
      exportCountry: normalizeExportCountry(filters.exportCountry),
      match: cancellationConditions(filters, code),
    };
  }

  /**
   * Search DEREG cancellation rows by serial number, manufacturer/model code,
   * export country or cancel-date range, newest first. Filters are AND-combined
   * and blank is unset. Caller-input errors (`invalid_code`, `invalid_date`,
   * `no_filters`, `invalid_date_range`) are raised before the mirror is read.
   */
  async searchCancellations(
    filters: CancellationSearchFilters,
    ctx: Context,
    onSnapshot?: SnapshotObserver,
  ): Promise<CancellationSearchPage> {
    const { exportCountry, match } = this.prepareCancellationSearch(filters);
    return await this.read((handle) => {
      ctx.log.debug('Searching cancellations', { limit: filters.limit, offset: filters.offset });
      const page = readCancellations(handle, match, this.redactOwnerPii, filters);
      const items = page.items.map((row) => this.toCancellationSummary(row));
      if (page.totalCount === 0 && exportCountry) {
        const exportCountryMiss = findExportCountryMiss(handle, exportCountry);
        if (exportCountryMiss) return { ...page, items, exportCountryMiss };
      }
      return { ...page, items };
    }, onSnapshot);
  }

  /**
   * Group and count DEREG cancellation rows matching the supplied filters.
   * Caller-input errors (`invalid_code`, `invalid_date`, `no_filters`,
   * `invalid_date_range`, `invalid_group_by`) are raised before the mirror is read.
   */
  async searchCancellationGroups(
    filters: CancellationSearchFilters & { groupBy: readonly CancellationGroupByDimension[] },
    ctx: Context,
    onSnapshot?: SnapshotObserver,
  ): Promise<GroupedSearchPage<CancellationGroup>> {
    const { exportCountry, match } = this.prepareCancellationSearch(filters);
    validateGroupBy(filters.groupBy);
    return await this.read((handle) => {
      ctx.log.debug('Grouping cancellations', {
        groupBy: filters.groupBy,
        limit: filters.limit,
        offset: filters.offset,
      });
      const page = readCancellationGroups(
        handle,
        match,
        filters.groupBy,
        this.redactOwnerPii,
        filters,
      );
      const items = page.items.map((row) => this.toCancellationGroup(row));
      if (page.totalCount === 0 && exportCountry) {
        const exportCountryMiss = findExportCountryMiss(handle, exportCountry);
        if (exportCountryMiss) return { ...page, items, exportCountryMiss };
      }
      return { ...page, items };
    }, onSnapshot);
  }

  /**
   * Resolve registration + airworthiness status across all three status files in
   * priority order — active (MASTER), reserved, then deregistered.
   * Returns a discriminated `recordType`; an unmatched number is a valid
   * `'unknown'` answer. Cancellation history follows the number across assignments.
   */
  async getRegistrationStatus(
    nNumberInput: string,
    ctx: Context,
    onSnapshot?: SnapshotObserver,
    includeAccidents = false,
  ): Promise<RegistrationStatusResult> {
    const { status, active } = await this.read((handle) => {
      const nNumber = normalizeNNumber(nNumberInput);
      if (!isValidNNumber(nNumber)) this.failInvalidNNumber(nNumberInput);
      ctx.log.debug('Resolving registration status', { nNumber });
      const status = this.readRegistrationStatus(handle, nNumber);
      if (!includeAccidents || !this.#ntsbApiKey || status.recordType !== 'active')
        return { status };
      const row = handle
        .prepare<Row>(
          `SELECT r.serial_number, ${visibleManufacturer('r.make', this.redactOwnerPii)} AS visible_make,
                ${visibleModel('r.model', this.redactOwnerPii)} AS visible_model
         FROM ${REGISTRATION_TABLE} AS r ${REGISTRATION_REFERENCE_JOIN} WHERE r.n_number = ?`,
        )
        .get(nNumber);
      const active =
        row &&
        compact<CancellationRecord>({
          serialNumber: str(row, 'serial_number'),
          make: str(row, 'visible_make'),
          model: str(row, 'visible_model'),
        });
      return { status, active };
    }, onSnapshot);
    if (!includeAccidents) return status;
    // The read transaction is closed before waiting on NTSB.
    const cases = await lookupAviationCases(
      {
        active,
        cancellations: status.cancellations,
        nNumber: status.nNumber,
        redact: this.redactOwnerPii,
      },
      this.#ntsbApiKey,
      ctx,
    );
    return { ...status, ...cases };
  }

  /**
   * Look up a reservation whose `n_number_for_change` targets this active mark.
   * Selects only non-PII reservation fields so registrant/address never leak in
   * either redaction mode.
   */
  private readPendingNNumberChange(
    handle: SqliteHandle,
    nNumber: string,
  ): PendingNNumberChange | undefined {
    const row = handle
      .prepare<Row>(
        `SELECT n_number, type_reservation_code, reserve_date
         FROM ${RESERVED_TABLE}
         WHERE n_number_for_change = ?
         ORDER BY reserve_date DESC, rowid
         LIMIT 1`,
      )
      .get(nNumber);
    const reservedNumber = row ? str(row, 'n_number') : undefined;
    if (!row || !reservedNumber) return;
    return compact<PendingNNumberChange>({
      nNumber: displayNNumber(reservedNumber),
      typeReservation: coded(str(row, 'type_reservation_code'), decodeTypeReservation),
      reserveDate: str(row, 'reserve_date'),
    });
  }

  /**
   * Read recently filed Type 1 DOCINDEX documents for `nNumber` when `doc_index`
   * was loaded for the served generation; returns `undefined` otherwise so
   * pre-refresh, DOCINDEX-free, or older-release mirrors omit the field.
   */
  private readRecentDocuments(
    handle: SqliteHandle,
    nNumber: string,
  ): RecentDocumentRecord[] | undefined {
    const loaded = handle
      .prepare(
        `SELECT 1
         FROM ${REGISTRY_DOC_INDEX_TABLE} AS d
         JOIN ${REGISTRY_GENERATION_TABLE} AS g
           ON g.id = 1 AND g.generation = d.generation
         WHERE d.id = 1`,
      )
      .get();
    if (!loaded) return;
    const rows = handle
      .prepare<Row>(
        `SELECT doc_id, doc_type_code, received_date, processing_date
         FROM ${DOC_INDEX_TABLE}
         WHERE n_number = ?
         ORDER BY NULLIF(received_date, '') DESC, NULLIF(processing_date, '') DESC, doc_type_code, doc_id`,
      )
      .all(nNumber);
    return rows.map((row) =>
      compact<RecentDocumentRecord>({
        documentId: str(row, 'doc_id'),
        documentType: coded(str(row, 'doc_type_code'), decodeDocumentType),
        receivedDate: str(row, 'received_date'),
        processingDate: str(row, 'processing_date'),
      }),
    );
  }

  private readRegistrationStatus(handle: SqliteHandle, nNumber: string): RegistrationStatusResult {
    const history = handle
      .prepare<Row>(
        `SELECT ${cancellationColumns(this.redactOwnerPii)} FROM ${CANCELLATION_SOURCE}
        WHERE d.n_number = ?
        ORDER BY NULLIF(d.cancel_date, '') DESC, d.rowid`,
      )
      .all(nNumber);
    const cancellations = history.map((row) => this.toCancellationRecord(row));
    const recentDocuments = this.readRecentDocuments(handle, nNumber);
    const current = {
      ...readPart135Listings(handle, nNumber, this.redactOwnerPii),
      nNumber,
      nNumberDisplay: displayNNumber(nNumber),
      cancellations: cancellations.length > 0 ? cancellations : undefined,
      recentDocuments,
    };

    const active = handle
      .prepare<Row>(
        `SELECT status_code, airworthiness_class_code, cert_issue_date, expiration_date, airworthiness_date
         FROM ${REGISTRATION_TABLE} WHERE n_number = ?`,
      )
      .get(nNumber);
    if (active) {
      return compact<Extract<RegistrationStatusResult, { recordType: 'active' }>>({
        ...current,
        recordType: 'active',
        status: coded(str(active, 'status_code'), decodeStatusCode),
        airworthinessClass: coded(
          str(active, 'airworthiness_class_code'),
          decodeAirworthinessClass,
        ),
        certIssueDate: str(active, 'cert_issue_date'),
        expirationDate: str(active, 'expiration_date'),
        airworthinessDate: str(active, 'airworthiness_date'),
        pendingNNumberChange: this.readPendingNNumberChange(handle, nNumber),
      });
    }

    const reserved = handle
      .prepare<Row>(
        `SELECT type_reservation_code, reserve_date, expiration_notice_date, purge_date, n_number_for_change
         FROM ${RESERVED_TABLE} WHERE n_number = ? ORDER BY reserve_date DESC, rowid LIMIT 1`,
      )
      .get(nNumber);
    if (reserved) {
      return compact<Extract<RegistrationStatusResult, { recordType: 'reserved' }>>({
        ...current,
        recordType: 'reserved',
        typeReservation: coded(str(reserved, 'type_reservation_code'), decodeTypeReservation),
        reserveDate: str(reserved, 'reserve_date'),
        expirationNoticeDate: str(reserved, 'expiration_notice_date'),
        purgeDate: str(reserved, 'purge_date'),
        nNumberForChange: str(reserved, 'n_number_for_change'),
      });
    }

    const latest = history[0];
    if (latest) {
      const { airworthinessClass, airworthinessDate, certIssueDate, ...latestStatus } =
        this.toCancellationRecord(latest);
      return compact<Extract<RegistrationStatusResult, { recordType: 'deregistered' }>>({
        ...current,
        ...latestStatus,
        recordType: 'deregistered',
        modeSCodeHex: str(latest, 'mode_s_code_hex'),
        yearManufactured: numZeroAsBlank(latest, 'year_mfr'),
      });
    }

    return compact<Extract<RegistrationStatusResult, { recordType: 'unknown' }>>({
      ...current,
      recordType: 'unknown',
    });
  }

  // --- Row → domain mappers ---

  /**
   * Map a `registration` row to a full decoded record, redacting owner PII.
   * Make, model, kit manufacturer, and kit model arrive pre-gated through the
   * shared SQL visibility projections in `registry-search.ts`.
   */
  private toRegistrationRecord(
    row: Row,
    pendingNNumberChange?: PendingNNumberChange,
  ): RegistrationRecord {
    const nNumber = String(row.n_number);
    const make = str(row, 'visible_make');
    const model = str(row, 'visible_model');
    const classCode = str(row, 'airworthiness_class_code');
    const rawOperations = row.approved_operations_raw;
    return compact<RegistrationRecord>({
      nNumber,
      nNumberDisplay: displayNNumber(nNumber),
      ownerRedacted: this.redactOwnerPii,
      fractionalOwner: decodeFractionalOwner(str(row, 'fractional_owner')),
      serialNumber: str(row, 'serial_number'),
      manufacturerModelCode: str(row, 'mfr_mdl_code'),
      engineManufacturerModelCode: str(row, 'eng_mfr_mdl_code'),
      make,
      model,
      aircraftType: coded(str(row, 'aircraft_type_code'), decodeTypeAircraft),
      engineType: coded(str(row, 'engine_type_code'), decodeTypeEngine),
      engineMake: str(row, 'engine_make'),
      engineModel: str(row, 'engine_model'),
      engineHorsepower: numZeroAsBlank(row, 'horsepower'),
      engineThrustLbs: numZeroAsBlank(row, 'thrust'),
      yearManufactured: numZeroAsBlank(row, 'year_mfr'),
      region: coded(str(row, 'region_code'), decodeRegion),
      // Public on search summaries in both modes; only the owner block is PII.
      state: str(row, 'state'),
      lastActionDate: str(row, 'last_action_date'),
      certIssueDate: str(row, 'cert_issue_date'),
      airworthinessClass: coded(classCode, decodeAirworthinessClass),
      approvedOperations: decodeApprovedOperations(
        classCode,
        typeof rawOperations === 'string' ? rawOperations : undefined,
      ),
      approvedOperationsRaw: str(row, 'approved_operations_raw'),
      status: coded(str(row, 'status_code'), decodeStatusCode),
      airworthinessDate: str(row, 'airworthiness_date'),
      expirationDate: str(row, 'expiration_date'),
      modeSCodeOctal: str(row, 'mode_s_code_octal'),
      modeSCodeHex: str(row, 'mode_s_code_hex'),
      uniqueId: str(row, 'unique_id'),
      kitManufacturer: str(row, 'visible_kit_mfr'),
      kitModel: str(row, 'visible_kit_model'),
      pendingNNumberChange,
      owner: this.redactOwnerPii ? undefined : this.buildOwnerDetail(row),
    });
  }

  /** Build the owner block from a registration row (PII — caller gates this). */
  private buildOwnerDetail(row: Row): OwnerDetail | undefined {
    const otherNames = this.parseOtherNames(str(row, 'other_names'));
    const detail = compact<OwnerDetail>({
      name: str(row, 'owner_name'),
      street: str(row, 'street'),
      street2: str(row, 'street2'),
      city: str(row, 'city'),
      state: str(row, 'state'),
      zip: str(row, 'zip'),
      county: str(row, 'county'),
      country: str(row, 'country'),
      typeRegistrant: coded(str(row, 'type_registrant_code'), decodeTypeRegistrant),
      otherNames: otherNames.length > 0 ? otherNames : undefined,
    });
    return Object.keys(detail).length > 0 ? detail : undefined;
  }

  /** Parse the JSON `other_names` column into a string array. */
  private parseOtherNames(value: string | undefined): string[] {
    if (!value) return [];
    try {
      const parsed: unknown = JSON.parse(value);
      return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [];
    } catch {
      return [];
    }
  }

  /** Map a `registration` row to a search summary, redacting owner name. */
  private toRegistrationSummary(row: Row): RegistrationSummary {
    const nNumber = String(row.n_number);
    return compact<RegistrationSummary>({
      nNumber,
      nNumberDisplay: displayNNumber(nNumber),
      ownerRedacted: this.redactOwnerPii,
      make: str(row, 'visible_make'),
      manufacturerModelCode: str(row, 'mfr_mdl_code'),
      model: str(row, 'visible_model'),
      yearManufactured: numZeroAsBlank(row, 'year_mfr'),
      state: str(row, 'state'),
      aircraftType: coded(str(row, 'aircraft_type_code'), decodeTypeAircraft),
      status: coded(str(row, 'status_code'), decodeStatusCode),
      modeSCodeHex: str(row, 'mode_s_code_hex'),
      serialNumber: str(row, 'serial_number'),
      engineManufacturerModelCode: str(row, 'eng_mfr_mdl_code'),
      airworthinessClass: coded(str(row, 'airworthiness_class_code'), decodeAirworthinessClass),
      certIssueDate: str(row, 'cert_issue_date'),
      expirationDate: str(row, 'expiration_date'),
      kitManufacturer: str(row, 'visible_kit_mfr'),
      kitModel: str(row, 'visible_kit_model'),
      ownerName: this.redactOwnerPii ? undefined : str(row, 'owner_name'),
    });
  }

  /** Map an `aircraft_ref` row to a full decoded record. */
  private toAircraftTypeRecord(row: Row): AircraftTypeRecord {
    return compact<AircraftTypeRecord>({
      code: String(row.code),
      manufacturer: str(row, 'visible_make'),
      model: str(row, 'visible_model'),
      aircraftType: coded(str(row, 'aircraft_type_code'), decodeTypeAircraft),
      engineType: coded(str(row, 'engine_type_code'), decodeTypeEngine),
      category: coded(str(row, 'category_code'), decodeAircraftCategory),
      builderCertification: coded(str(row, 'builder_cert_code'), decodeBuilderCert),
      // num_engines keeps a literal 0 — a real value for unpowered aircraft (gliders, balloons), not a blank sentinel.
      numberOfEngines: num(row, 'num_engines'),
      numberOfSeats: numZeroAsBlank(row, 'num_seats'),
      weightClass: str(row, 'weight_class'),
      weightClassLabel: decodeWeightClass(str(row, 'weight_class')),
      cruiseSpeedMph: numZeroAsBlank(row, 'cruise_speed'),
      typeCertificateDataSheet: str(row, 'tc_data_sheet'),
      typeCertificateDataHolder: str(row, 'tc_data_holder'),
    });
  }

  /** Map an `aircraft_ref` row to a search summary. */
  private toAircraftTypeSummary(row: Row): AircraftTypeSummary {
    return compact<AircraftTypeSummary>({
      code: String(row.code),
      manufacturer: str(row, 'visible_make'),
      model: str(row, 'visible_model'),
      aircraftType: coded(str(row, 'aircraft_type_code'), decodeTypeAircraft),
      category: coded(str(row, 'category_code'), decodeAircraftCategory),
      // num_engines keeps a literal 0 — a real value for unpowered aircraft (gliders, balloons), not a blank sentinel.
      numberOfEngines: num(row, 'num_engines'),
      numberOfSeats: numZeroAsBlank(row, 'num_seats'),
    });
  }

  /** Map a `cancellationColumns` row to one status-history entry. */
  private toCancellationRecord(row: Row): CancellationRecord {
    return compact<CancellationRecord>({
      airworthinessClass: coded(str(row, 'airworthiness_class_code'), decodeAirworthinessClass),
      airworthinessDate: str(row, 'airworthiness_date'),
      cancelDate: str(row, 'cancel_date'),
      certIssueDate: str(row, 'cert_issue_date'),
      serialNumber: str(row, 'serial_number'),
      manufacturerModelCode: str(row, 'mfr_mdl_code'),
      make: str(row, 'visible_make'),
      model: str(row, 'visible_model'),
      exportCountry: str(row, 'export_country'),
      status: coded(str(row, 'status_code'), decodeStatusCode),
    });
  }

  /** Map a `cancellationColumns` row to a search result: its history entry plus its mark. */
  private toCancellationSummary(row: Row): CancellationSummary {
    const nNumber = String(row.n_number);
    return compact<CancellationSummary>({
      nNumber,
      nNumberDisplay: displayNNumber(nNumber),
      ...this.toCancellationRecord(row),
      yearManufactured: numZeroAsBlank(row, 'year_mfr'),
      modeSCodeHex: str(row, 'mode_s_code_hex'),
    });
  }

  /** Map one grouped registration row, decoding coded dimensions and omitting missing ones. */
  private toRegistrationGroup(row: Row): RegistrationGroup {
    return compact<RegistrationGroup>({
      state: str(row, 'state'),
      status: coded(str(row, 'status'), decodeStatusCode),
      aircraftType: coded(str(row, 'aircraftType'), decodeTypeAircraft),
      airworthinessClass: coded(str(row, 'airworthinessClass'), decodeAirworthinessClass),
      yearManufactured: num(row, 'yearManufactured'),
      manufacturerModelCode: str(row, 'manufacturerModelCode'),
      make: str(row, 'visible_make'),
      model: str(row, 'visible_model'),
      engineManufacturerModelCode: str(row, 'engineManufacturerModelCode'),
      count: num(row, 'count') ?? 0,
    });
  }

  /** Map one grouped cancellation row, decoding coded dimensions and omitting missing ones. */
  private toCancellationGroup(row: Row): CancellationGroup {
    return compact<CancellationGroup>({
      exportCountry: str(row, 'exportCountry'),
      cancelYear: num(row, 'cancelYear'),
      status: coded(str(row, 'status'), decodeStatusCode),
      airworthinessClass: coded(str(row, 'airworthinessClass'), decodeAirworthinessClass),
      yearManufactured: num(row, 'yearManufactured'),
      manufacturerModelCode: str(row, 'manufacturerModelCode'),
      make: str(row, 'visible_make'),
      model: str(row, 'visible_model'),
      count: num(row, 'count') ?? 0,
    });
  }
}

// --- Init/accessor pattern ---

let _service: RegistryService | undefined;

/** Initialize the registry service. Call once in `createApp`'s `setup()`. */
export function initRegistryService(options: RegistryServiceOptions): RegistryService {
  _service = new RegistryService(options);
  return _service;
}

/** Access the initialized registry service. */
export function getRegistryService(): RegistryService {
  if (!_service) {
    throw new Error('RegistryService not initialized — call initRegistryService() in setup().');
  }
  return _service;
}

/** Reset the singleton — test-only. */
export function resetRegistryService(): void {
  _service = undefined;
}
