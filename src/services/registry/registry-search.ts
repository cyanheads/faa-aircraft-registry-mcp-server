/** @fileoverview Indexed registry search and shared manufacturer visibility policy. */

import { validationError } from '@cyanheads/mcp-ts-core/errors';
import type { SqliteHandle, SqlValue } from '@cyanheads/mcp-ts-core/mirror';
import { CLASSIFICATION_RULE } from './builder-classification.js';
import { isValidStatusCode } from './decode.js';
import { cleanField, foldTypographic, normalizeExactFilter, toFtsMatch } from './normalize.js';
import {
  AIRCRAFT_REF_FTS,
  AIRCRAFT_REF_FTS_COLUMNS,
  AIRCRAFT_REF_TABLE,
  DEREG_TABLE,
  MAKE_MODEL_FTS_COLUMNS,
  OWNER_FTS_COLUMNS,
  REGISTRATION_TABLE,
  REGISTRY_CLASSIFICATION_TABLE,
  REGISTRY_GENERATION_TABLE,
} from './schema.js';
import type {
  AircraftTypeSearchFilters,
  CancellationGroupByDimension,
  CancellationSearchFilters,
  ExportCountryMiss,
  GroupedSearchPage,
  RegistrationGroupByDimension,
  RegistrationSearchFilters,
  Row,
  SearchPage,
} from './types.js';

const REGISTRATION_FTS = `${REGISTRATION_TABLE}_fts`;

/**
 * Whether stored classification is this release's: the classification record
 * names {@link CLASSIFICATION_RULE} and the generation being served. A rebuild
 * by a release that predates the record moves the generation past it, and an
 * index with no record or no generation marker is never current. Evaluated
 * inside the query, so it reads the same snapshot as the rows it gates.
 */
const CLASSIFICATION_CURRENT = `EXISTS (
  SELECT 1 FROM ${REGISTRY_CLASSIFICATION_TABLE} AS classification
  JOIN ${REGISTRY_GENERATION_TABLE} AS served
    ON served.id = 1 AND served.generation = classification.generation
  WHERE classification.id = 1 AND classification.rule = ${CLASSIFICATION_RULE})`;

/**
 * Explicit classification wins, and the only legacy permission is type
 * certification. Builder-certification 1/2 names are classified against
 * registrants, so their classification counts only while it is current.
 */
const MANUFACTURER_PUBLIC = `(CASE WHEN ref.builder_cert_code IN ('1', '2')
  THEN ref.manufacturer_redacted = 0 AND ${CLASSIFICATION_CURRENT}
  ELSE ref.manufacturer_redacted = 0 OR (ref.manufacturer_redacted IS NULL AND ref.builder_cert_code = '0')
END)`;

/**
 * A builder-certification 1/2 model is classified against registrants beside its
 * builder name and trusted on the same terms; no other model is classified.
 */
const MODEL_PUBLIC = `(CASE WHEN ref.builder_cert_code IN ('1', '2')
  THEN ref.model_redacted = 0 AND ${CLASSIFICATION_CURRENT}
  ELSE 1
END)`;

/**
 * A kit manufacturer is public when the aircraft's make is public or when it
 * does not repeat a withheld make (checked against both `r.make` and `ref.mfr`).
 * Using CASE avoids SQL three-valued NULL pitfalls when `MANUFACTURER_PUBLIC` is NULL.
 */
const KIT_MANUFACTURER_PUBLIC = `(CASE WHEN ${MANUFACTURER_PUBLIC} THEN 1
  ELSE (r.make IS NULL OR trim(r.kit_mfr) != trim(r.make) COLLATE NOCASE)
   AND (ref.mfr IS NULL OR trim(r.kit_mfr) != trim(ref.mfr) COLLATE NOCASE)
END)`;

/**
 * A kit model is public when the aircraft's model is public or when it does not
 * repeat a withheld model (checked against both `r.model` and `ref.model`).
 */
const KIT_MODEL_PUBLIC = `(CASE WHEN ${MODEL_PUBLIC} THEN 1
  ELSE (r.model IS NULL OR trim(r.kit_model) != trim(r.model) COLLATE NOCASE)
   AND (ref.model IS NULL OR trim(r.kit_model) != trim(ref.model) COLLATE NOCASE)
END)`;

/** Project a manufacturer through the same gate used for matching and ordering. */
export function visibleManufacturer(column: 'r.make' | 'ref.mfr', redact: boolean): string {
  return redact ? `CASE WHEN ${MANUFACTURER_PUBLIC} THEN ${column} END` : column;
}

/** Project a model through the same gate used for matching and ordering. */
export function visibleModel(column: 'r.model' | 'ref.model', redact: boolean): string {
  return redact ? `CASE WHEN ${MODEL_PUBLIC} THEN ${column} END` : column;
}

/** Project a kit manufacturer through the same gate used for matching and counts. */
export function visibleKitManufacturer(redact: boolean): string {
  return redact ? `CASE WHEN ${KIT_MANUFACTURER_PUBLIC} THEN r.kit_mfr END` : 'r.kit_mfr';
}

/** Project a kit model through the same redaction gate across lookup and search. */
export function visibleKitModel(redact: boolean): string {
  return redact ? `CASE WHEN ${KIT_MODEL_PUBLIC} THEN r.kit_model END` : 'r.kit_model';
}

/** Reference match for a registration whose searchable make/model is prejoined. */
export const REGISTRATION_REFERENCE_JOIN = `LEFT JOIN ${AIRCRAFT_REF_TABLE} AS ref ON ref.code = r.mfr_mdl_code`;

function readPage(
  handle: SqliteHandle,
  {
    select,
    rowSource,
    countSource = rowSource,
    orderBy,
  }: {
    select: string;
    rowSource: string;
    countSource?: string;
    orderBy: string;
  },
  conditions: string[],
  params: SqlValue[],
  { limit, offset }: { limit: number; offset: number },
): SearchPage<Row> {
  const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const count = handle
    .prepare<{ n: number }>(`SELECT count(*) AS n FROM ${countSource} ${where}`)
    .get(...params);
  if (!count) throw new Error('Registry count query returned no result.');
  const totalCount = count.n;
  const items =
    offset >= totalCount
      ? []
      : handle
          .prepare<Row>(
            `SELECT ${select} FROM ${rowSource} ${where} ORDER BY ${orderBy} LIMIT ? OFFSET ?`,
          )
          .all(...params, limit, offset);
  return { items, cap: limit, totalCount, truncated: offset + items.length < totalCount };
}

function addMatch(
  conditions: string[],
  params: SqlValue[],
  kind: 'registrations' | 'types',
  match: string,
  redact: boolean,
): void {
  const [matches, makeColumn] =
    kind === 'registrations'
      ? [
          `r.rowid IN (SELECT rowid FROM ${REGISTRATION_FTS} WHERE ${REGISTRATION_FTS} MATCH ?)`,
          'make',
        ]
      : [
          `ref.code IN (SELECT code FROM ${AIRCRAFT_REF_FTS} WHERE ${AIRCRAFT_REF_FTS} MATCH ?)`,
          'mfr',
        ];
  conditions.push(matches);
  params.push(match);
  if (redact) {
    // First restrict the candidates with the indexed make/model query. Where one
    // of the two is hidden, every term must match the other alone; where both
    // are, nothing qualifies.
    conditions.push(`CASE
      WHEN ${MANUFACTURER_PUBLIC} AND ${MODEL_PUBLIC} THEN 1
      WHEN ${MANUFACTURER_PUBLIC} THEN ${matches}
      WHEN ${MODEL_PUBLIC} THEN ${matches}
      ELSE 0 END`);
    params.push(`${makeColumn} : (${match})`, `model : (${match})`);
  }
}

const KIT_MANUFACTURER_MAX_LENGTH = 30;

/** Validate an optional FAA status code filter against STATUS_CODE (41 codes). */
function normalizeStatusFilter(input: string | undefined): string | undefined {
  const value = input?.trim().toUpperCase();
  if (!value) return;
  if (!isValidStatusCode(value)) {
    throw validationError(
      `Invalid status "${input?.trim()}". Expected one FAA status code (1–29 or A, D, E, M, N, R, S, T, V, W, X, Z), such as V (valid), R (pending), M (manufacturer), 7 (sale reported), or 25/26 (renewal notices).`,
      { reason: 'invalid_status' },
    );
  }
  return value;
}

/** Check whether at least one visible `kit_mfr` in the snapshot starts with `prefix`. */
function hasVisibleKitPrefix(handle: SqliteHandle, prefix: string, redact: boolean): boolean {
  const source = redact
    ? `${REGISTRATION_TABLE} AS r ${REGISTRATION_REFERENCE_JOIN}`
    : `${REGISTRATION_TABLE} AS r`;
  const visibility = redact ? ` AND ${KIT_MANUFACTURER_PUBLIC}` : '';
  const found = handle
    .prepare(
      `SELECT 1 FROM ${source}
       WHERE r.kit_mfr >= ? COLLATE NOCASE AND r.kit_mfr < ? COLLATE NOCASE${visibility}
       LIMIT 1`,
    )
    .get(prefix, `${prefix}${PREFIX_END}`);
  return found !== undefined;
}

/**
 * Normalize `kitManufacturer` to the FAA's 30-character `KIT MFR` prefix width.
 * When the prefix contains an apostrophe and no visible stored `kit_mfr` starts
 * with it (checked independently of other filters under the redaction gate),
 * strip apostrophes from the folded raw input, re-slice to 30 characters, and
 * retry — unless stripping leaves an empty string (`"'"`), which stays on the
 * literal apostrophe prefix and matches 0 rows.
 */
function resolveKitManufacturerPrefix(
  handle: SqliteHandle,
  input: string | undefined,
  redact: boolean,
): string | undefined {
  const raw = input === undefined ? undefined : cleanField(foldTypographic(input));
  if (!raw) return;
  const prefix = cleanField(raw.slice(0, KIT_MANUFACTURER_MAX_LENGTH));
  if (!prefix) return;
  if (prefix.includes("'") && !hasVisibleKitPrefix(handle, prefix, redact)) {
    const strippedRaw = cleanField(raw.replaceAll("'", ''));
    const strippedPrefix = strippedRaw
      ? cleanField(strippedRaw.slice(0, KIT_MANUFACTURER_MAX_LENGTH))
      : undefined;
    if (strippedPrefix) return strippedPrefix;
  }
  return prefix;
}

/** Normalized registration filters as AND-combined conditions over `registration AS r`. */
interface RegistrationConditions {
  conditions: string[];
  /** True when conditions reference `ref.*` and require {@link REGISTRATION_REFERENCE_JOIN}. */
  needsReferenceJoin: boolean;
  params: SqlValue[];
}

/**
 * Shared registration filter-clause builder used by both row and grouped
 * queries so filtering, normalization, and redaction gates never drift.
 */
function registrationConditions(
  handle: SqliteHandle,
  filters: RegistrationSearchFilters,
  redact: boolean,
  manufacturerModelCode: string | undefined,
): RegistrationConditions {
  const conditions: string[] = [];
  const params: SqlValue[] = [];
  const state = normalizeExactFilter(filters.state, 'state');
  const aircraftType = normalizeExactFilter(filters.aircraftType, 'aircraftType');
  const modeSCode = normalizeExactFilter(filters.modeSCode, 'modeSCode');
  const engineCode = normalizeExactFilter(
    filters.engineManufacturerModelCode,
    'engineManufacturerModelCode',
  );
  const airworthinessClass = normalizeExactFilter(filters.airworthinessClass, 'airworthinessClass');
  const status = normalizeStatusFilter(filters.status);
  const { yearManufacturedMin: minYear, yearManufacturedMax: maxYear } = filters;
  if (minYear !== undefined && maxYear !== undefined && minYear > maxYear) {
    throw validationError(
      `Invalid year range: yearManufacturedMin ${minYear} is later than yearManufacturedMax ${maxYear}.`,
      { reason: 'invalid_year_range' },
    );
  }
  const [serialCondition, serialNumber] = serialNumberMatch(
    'r.serial_number',
    filters.serialNumber,
  );
  const kitPrefix = resolveKitManufacturerPrefix(handle, filters.kitManufacturer, redact);
  const ownerName = redact ? undefined : filters.ownerName;
  const makeModelMatch = filters.makeModel
    ? toFtsMatch(filters.makeModel, MAKE_MODEL_FTS_COLUMNS, 'designator')
    : undefined;
  const ownerMatch = ownerName ? toFtsMatch(ownerName, OWNER_FTS_COLUMNS, 'whole') : undefined;

  const exact: [string, string | undefined][] = [
    ['r.state = ?', state],
    ['r.mfr_mdl_code = ?', manufacturerModelCode],
    ['r.aircraft_type_code = ?', aircraftType],
    ['r.mode_s_code_hex = ?', modeSCode],
    [serialCondition, serialNumber],
    ['r.eng_mfr_mdl_code = ?', engineCode],
    ['r.airworthiness_class_code = ?', airworthinessClass],
  ];
  for (const [condition, value] of exact) {
    if (value) {
      conditions.push(condition);
      params.push(value);
    }
  }
  if (status) {
    // Suppress the status index for V beside any other filter (305k+ V rows) or
    // for a non-V status beside a high-selectivity filter; keep the index active
    // for rare codes paired with broad filters (aircraftType, class, state, year).
    const hasHighSelectivity = Boolean(
      serialNumber ||
        modeSCode ||
        manufacturerModelCode ||
        engineCode ||
        makeModelMatch ||
        ownerMatch,
    );
    const hasOtherFilter =
      hasHighSelectivity ||
      Boolean(
        state ||
          aircraftType ||
          airworthinessClass ||
          minYear !== undefined ||
          maxYear !== undefined ||
          kitPrefix,
      );
    const suppressStatusIndex =
      (status === 'V' && hasOtherFilter) || (status !== 'V' && hasHighSelectivity);
    conditions.push(suppressStatusIndex ? '+r.status_code = ?' : 'r.status_code = ?');
    params.push(status);
  }
  if (kitPrefix) {
    conditions.push('r.kit_mfr >= ? COLLATE NOCASE AND r.kit_mfr < ? COLLATE NOCASE');
    params.push(kitPrefix, `${kitPrefix}${PREFIX_END}`);
    if (redact) conditions.push(KIT_MANUFACTURER_PUBLIC);
  }
  if (minYear !== undefined || maxYear !== undefined) {
    // The FAA stores some blank years as 0, so a max-only range still needs a floor.
    conditions.push('r.year_mfr >= ?');
    params.push(minYear ?? 1);
  }
  if (maxYear !== undefined) {
    conditions.push('r.year_mfr <= ?');
    params.push(maxYear);
  }
  if ((filters.makeModel && !makeModelMatch) || (ownerName && !ownerMatch)) {
    conditions.push('0');
  } else {
    const match = [makeModelMatch, ownerMatch].filter(Boolean).join(' AND ');
    if (match) addMatch(conditions, params, 'registrations', match, redact);
  }

  return {
    conditions,
    params,
    needsReferenceJoin: redact && Boolean(makeModelMatch || kitPrefix),
  };
}

/** Read a registration page and its exact total from the current snapshot. */
export function readRegistrations(
  handle: SqliteHandle,
  filters: RegistrationSearchFilters,
  redact: boolean,
  manufacturerModelCode: string | undefined,
): SearchPage<Row> {
  const { conditions, params, needsReferenceJoin } = registrationConditions(
    handle,
    filters,
    redact,
    manufacturerModelCode,
  );

  const base = `${REGISTRATION_TABLE} AS r`;
  const source = redact ? `${base} ${REGISTRATION_REFERENCE_JOIN}` : base;
  return readPage(
    handle,
    {
      select: `r.*, ${visibleManufacturer('r.make', redact)} AS visible_make,
        ${visibleModel('r.model', redact)} AS visible_model,
        ${visibleKitManufacturer(redact)} AS visible_kit_mfr,
        ${visibleKitModel(redact)} AS visible_kit_model`,
      rowSource: source,
      countSource: needsReferenceJoin ? source : base,
      orderBy: 'r.rowid',
    },
    conditions,
    params,
    filters,
  );
}

/**
 * Read a type page: named manufacturers first, then withheld ones, each group in
 * public manufacturer, model and code order. A withheld name or model is NULL
 * here, so it never decides a row's position.
 */
export function readAircraftTypes(
  handle: SqliteHandle,
  filters: AircraftTypeSearchFilters,
  redact: boolean,
): SearchPage<Row> {
  const conditions: string[] = [];
  const params: string[] = [];
  const aircraftType = normalizeExactFilter(filters.aircraftType, 'aircraftType');
  const category = normalizeExactFilter(filters.category, 'category');
  if (aircraftType) {
    conditions.push('ref.aircraft_type_code = ?');
    params.push(aircraftType);
  }
  if (category) {
    conditions.push('ref.category_code = ?');
    params.push(category);
  }
  if (filters.query) {
    const match = toFtsMatch(filters.query, AIRCRAFT_REF_FTS_COLUMNS, 'designator');
    if (match) addMatch(conditions, params, 'types', match, redact);
    else conditions.push('0');
  }

  return readPage(
    handle,
    {
      select: `ref.*, ${visibleManufacturer('ref.mfr', redact)} AS visible_make,
        ${visibleModel('ref.model', redact)} AS visible_model`,
      rowSource: `${AIRCRAFT_REF_TABLE} AS ref`,
      orderBy: 'visible_make IS NULL, visible_make, visible_model, ref.code',
    },
    conditions,
    params,
    filters,
  );
}

/**
 * Exact serial match shared by the registration and cancellation searches:
 * trimmed, blank unset, case-insensitive for ASCII letters, every other
 * character (leading zeros, punctuation, internal spaces) significant.
 */
function serialNumberMatch(
  column: 'r.serial_number' | 'd.serial_number',
  input: string | undefined,
): [condition: string, value: string | undefined] {
  return [
    `${column} = ? COLLATE NOCASE`,
    input === undefined ? undefined : cleanField(foldTypographic(input)),
  ];
}

// --- Cancellation search ---

/**
 * The DEREG row projection shared by the status history and the cancellation
 * search, so every make and model gate applies to both. Owner name and address
 * columns are never selected.
 */
export function cancellationColumns(redact: boolean): string {
  return `d.n_number, d.cancel_date, d.serial_number, d.mfr_mdl_code, d.status_code,
    d.export_country, d.year_mfr, d.mode_s_code_hex,
    d.cert_issue_date, d.airworthiness_date, d.airworthiness_class_code,
    ${visibleModel('ref.model', redact)} AS visible_model,
    ${visibleManufacturer('ref.mfr', redact)} AS visible_make`;
}

/** DEREG rows joined to the reference row that names their make and model. */
export const CANCELLATION_SOURCE = `${DEREG_TABLE} AS d LEFT JOIN ${AIRCRAFT_REF_TABLE} AS ref ON ref.code = d.mfr_mdl_code`;

/**
 * Newest cancellation first, then N-number, then ingestion order. Ingest writes a
 * blank cancel date as NULL, which sorts last under DESC. `rowid` is ingestion
 * order (DEREG has no INTEGER PRIMARY KEY, ingest appends file rows in order, and
 * nothing renumbers a generation in place), so the order is total within a
 * snapshot and offset paging neither repeats nor skips a row.
 */
const CANCELLATION_ORDER = 'd.cancel_date DESC, d.n_number, d.rowid';

/**
 * Appended to a prefix, the bound below every string that starts with it: UTF-8
 * orders by code point and U+10FFFF is the last one, so `[prefix, prefix + this)`
 * holds exactly the strings that start with `prefix`. FAA text never continues
 * with this noncharacter.
 */
const PREFIX_END = '\u{10FFFF}';

/**
 * One Gregorian calendar date as YYYY-MM-DD, leap days included, so impossible
 * dates such as 2023-02-29 never match. Fixed width: a match attempt reads at most
 * eleven characters, so a long input cannot make it backtrack.
 */
const CALENDAR_DATE =
  /^(?:[0-9]{4}-(?:(?:0[13578]|1[02])-(?:0[1-9]|[12][0-9]|3[01])|(?:0[469]|11)-(?:0[1-9]|[12][0-9]|30)|02-(?:0[1-9]|1[0-9]|2[0-8]))|(?:[0-9]{2}(?:0[48]|[2468][048]|[13579][26])|(?:[02468][048]|[13579][26])00)-02-29)$/;

/**
 * Normalize a cancel-date filter to YYYY-MM-DD, or `undefined` when blank or
 * whitespace. The value is trimmed, then must be one {@link CALENDAR_DATE}. The
 * tool schema advertises only the date format, so a bad date fails here as the
 * typed `invalid_date`.
 */
export function normalizeCancelDate(
  input: string | undefined,
  field: 'cancelDateFrom' | 'cancelDateTo',
): string | undefined {
  const value = input === undefined ? undefined : foldTypographic(input).trim();
  if (!value) return;
  if (!CALENDAR_DATE.test(value)) {
    throw validationError(
      `Invalid ${field}. Expected a calendar date as YYYY-MM-DD, such as 2019-07-04.`,
      { reason: 'invalid_date' },
    );
  }
  return value;
}

const EXPORT_COUNTRY_MAX_LENGTH = 18;
const EXPORT_COUNTRY_SUGGESTION_LIMIT = 5;

/** Generic geographic and political tokens excluded when matching stored FAA country spellings. */
const GENERIC_COUNTRY_TOKENS: ReadonlySet<string> = new Set([
  'OF',
  'THE',
  'AND',
  'IN',
  'DE',
  'LA',
  'DU',
  'ST',
  'SAINT',
  'REP',
  'REPUBLIC',
  'ISLAND',
  'ISLANDS',
  'IS',
  'ISL',
  'DEM',
  'DEMOCRATIC',
  'PEOPLES',
  'FEDERATION',
  'NORTH',
  'SOUTH',
  'EAST',
  'WEST',
  'NEW',
]);

/** Normalized `exportCountry` value: full folded/trimmed raw text and its 18-char FAA prefix. */
export interface NormalizedExportCountry {
  prefix: string;
  raw: string;
}

/**
 * Fold typographic punctuation, trim, and slice to the FAA's 18-character
 * `DEREG.txt` export-country width (trimming any trailing space left at the cut).
 */
export function normalizeExportCountry(
  input: string | undefined,
): NormalizedExportCountry | undefined {
  const raw = input === undefined ? undefined : cleanField(foldTypographic(input));
  if (!raw) return;
  const prefix = cleanField(raw.slice(0, EXPORT_COUNTRY_MAX_LENGTH));
  if (!prefix) return;
  return { raw, prefix };
}

/** Extract uppercase distinctive words (length >= 2, excluding generic tokens). */
function distinctiveCountryTokens(value: string): Set<string> {
  const tokens = new Set<string>();
  for (const match of foldTypographic(value)
    .toUpperCase()
    .matchAll(/[A-Z0-9]+/g)) {
    const token = match[0];
    if (token.length >= 2 && !GENERIC_COUNTRY_TOKENS.has(token)) {
      tokens.add(token);
    }
  }
  return tokens;
}

/**
 * When a cancellation search with `exportCountry` returns 0 rows, check inside
 * the same snapshot whether any stored `export_country` starts with the searched
 * prefix (via `idx_dereg_export_country`). Returns `undefined` when the prefix
 * exists (another filter emptied the page); otherwise returns up to 5 stored
 * spellings sharing a distinctive word, ranked by overlap count descending then
 * alphabetically.
 */
export function findExportCountryMiss(
  handle: SqliteHandle,
  exportCountry: NormalizedExportCountry,
): ExportCountryMiss | undefined {
  const hasPrefix = handle
    .prepare(
      `SELECT 1 FROM ${DEREG_TABLE}
       WHERE export_country >= ? COLLATE NOCASE AND export_country < ? COLLATE NOCASE
       LIMIT 1`,
    )
    .get(exportCountry.prefix, `${exportCountry.prefix}${PREFIX_END}`);
  if (hasPrefix) return;

  const wanted = distinctiveCountryTokens(exportCountry.raw);
  if (wanted.size === 0) return { input: exportCountry.raw, suggestions: [] };

  const stored = handle
    .prepare<{ export_country: string }>(
      `SELECT DISTINCT export_country FROM ${DEREG_TABLE}
       WHERE export_country IS NOT NULL AND export_country != ''`,
    )
    .all();

  const ranked: { country: string; overlap: number }[] = [];
  for (const { export_country: country } of stored) {
    const tokens = distinctiveCountryTokens(country);
    let overlap = 0;
    for (const token of wanted) {
      if (tokens.has(token)) overlap++;
    }
    if (overlap > 0) ranked.push({ country, overlap });
  }
  ranked.sort(
    (a, b) => b.overlap - a.overlap || (a.country < b.country ? -1 : a.country > b.country ? 1 : 0),
  );
  return {
    input: exportCountry.raw,
    suggestions: ranked.slice(0, EXPORT_COUNTRY_SUGGESTION_LIMIT).map((r) => r.country),
  };
}

/** Normalized cancellation filters as AND-combined conditions over `dereg AS d`. */
interface CancellationConditions {
  conditions: string[];
  params: SqlValue[];
}

/**
 * Normalize cancellation filters into conditions. `manufacturerModelCode` arrives
 * trimmed, uppercased and validated: five characters match every series of one
 * manufacturer and model, six or seven one code exactly. Owner name and address
 * columns are never matched. Throws `invalid_date`, `no_filters`, or
 * `invalid_date_range`.
 */
export function cancellationConditions(
  filters: CancellationSearchFilters,
  manufacturerModelCode: string | undefined,
): CancellationConditions {
  const [serialCondition, serialNumber] = serialNumberMatch(
    'd.serial_number',
    filters.serialNumber,
  );
  const exportCountry = normalizeExportCountry(filters.exportCountry)?.prefix;
  const from = normalizeCancelDate(filters.cancelDateFrom, 'cancelDateFrom');
  const to = normalizeCancelDate(filters.cancelDateTo, 'cancelDateTo');
  if (!serialNumber && !manufacturerModelCode && !exportCountry && !from && !to) {
    throw validationError(
      'At least one filter is required: serialNumber, manufacturerModelCode, exportCountry, cancelDateFrom, or cancelDateTo.',
      { reason: 'no_filters' },
    );
  }
  if (from && to && from > to) {
    throw validationError(
      `Invalid date range: cancelDateFrom ${from} is later than cancelDateTo ${to}.`,
      { reason: 'invalid_date_range' },
    );
  }

  const conditions: string[] = [];
  const params: SqlValue[] = [];
  const add = (condition: string, ...values: SqlValue[]) => {
    conditions.push(condition);
    params.push(...values);
  };
  if (serialNumber) add(serialCondition, serialNumber);
  if (manufacturerModelCode?.length === 5) {
    add(
      'd.mfr_mdl_code >= ? AND d.mfr_mdl_code < ?',
      manufacturerModelCode,
      `${manufacturerModelCode}${PREFIX_END}`,
    );
  } else if (manufacturerModelCode) {
    add('d.mfr_mdl_code = ?', manufacturerModelCode);
  }
  if (exportCountry) {
    // NOCASE folds ASCII letters on both sides, so the range is a case-insensitive prefix.
    add(
      'd.export_country >= ? COLLATE NOCASE AND d.export_country < ? COLLATE NOCASE',
      exportCountry,
      `${exportCountry}${PREFIX_END}`,
    );
  }
  // Beside another filter, unary + keeps the date bounds off the date index: that
  // filter's index finds a few thousand rows at most, where a walk of the date index
  // in result order can read every dated row before it fills a deep page.
  const cancelDate =
    serialNumber || manufacturerModelCode || exportCountry ? '+d.cancel_date' : 'd.cancel_date';
  if (from) add(`${cancelDate} >= ?`, from);
  if (to) add(`${cancelDate} <= ?`, to);
  return { conditions, params };
}

/**
 * Read a cancellation page and its exact total from the current snapshot. The
 * page's rowids are counted, ordered and paged from the indexes alone; only the
 * rows on the page are then read and joined to their reference names, so a deep
 * offset never joins the rows it skips.
 */
export function readCancellations(
  handle: SqliteHandle,
  { conditions, params }: CancellationConditions,
  redact: boolean,
  page: { limit: number; offset: number },
): SearchPage<Row> {
  const keys = readPage(
    handle,
    { select: 'd.rowid AS id', rowSource: `${DEREG_TABLE} AS d`, orderBy: CANCELLATION_ORDER },
    conditions,
    params,
    page,
  );
  if (keys.items.length === 0) return keys;
  const items = handle
    .prepare<Row>(
      `SELECT ${cancellationColumns(redact)} FROM ${CANCELLATION_SOURCE}
        WHERE d.rowid IN (SELECT value FROM json_each(?))
        ORDER BY ${CANCELLATION_ORDER}`,
    )
    .all(JSON.stringify(keys.items.map(({ id }) => id)));
  return { ...keys, items };
}

// --- Grouped count queries ---

const REGISTRATION_GROUP_EXPR: Record<RegistrationGroupByDimension, string> = {
  state: "NULLIF(TRIM(r.state), '')",
  status: "NULLIF(TRIM(r.status_code), '')",
  aircraftType: "NULLIF(TRIM(r.aircraft_type_code), '')",
  airworthinessClass: "NULLIF(TRIM(r.airworthiness_class_code), '')",
  yearManufactured: 'NULLIF(r.year_mfr, 0)',
  manufacturerModelCode: "NULLIF(TRIM(r.mfr_mdl_code), '')",
  engineManufacturerModelCode: "NULLIF(TRIM(r.eng_mfr_mdl_code), '')",
};

const CANCELLATION_GROUP_EXPR: Record<CancellationGroupByDimension, string> = {
  exportCountry: "NULLIF(TRIM(d.export_country), '')",
  cancelYear:
    "CASE WHEN TRIM(d.cancel_date) GLOB '[0-9][0-9][0-9][0-9]*' THEN CAST(substr(TRIM(d.cancel_date), 1, 4) AS INTEGER) ELSE NULL END",
  status: "NULLIF(TRIM(d.status_code), '')",
  airworthinessClass: "NULLIF(TRIM(d.airworthiness_class_code), '')",
  yearManufactured: 'NULLIF(d.year_mfr, 0)',
  manufacturerModelCode: "NULLIF(TRIM(d.mfr_mdl_code), '')",
};

/** Reject empty, >2, or duplicate `groupBy` dimensions. */
export function validateGroupBy<D extends string>(groupBy: readonly D[]): void {
  if (groupBy.length === 0 || groupBy.length > 2) {
    throw validationError('groupBy requires 1 or 2 distinct dimensions.', {
      reason: 'invalid_group_by',
    });
  }
  if (groupBy.length === 2 && groupBy[0] === groupBy[1]) {
    throw validationError(
      `Duplicate groupBy dimension "${groupBy[0]}". Each dimension in groupBy must be distinct.`,
      { reason: 'invalid_group_by' },
    );
  }
}

/**
 * Look up redacted `make`/`model` from `aircraft_ref` for the distinct
 * `manufacturerModelCode` values present on a single paged group slice.
 */
function lookupVisibleAircraftRef(
  handle: SqliteHandle,
  codes: readonly string[],
  redact: boolean,
): Map<string, { make?: string; model?: string }> {
  const map = new Map<string, { make?: string; model?: string }>();
  if (codes.length === 0) return map;
  const rows = handle
    .prepare<{ code: string; visible_make: string | null; visible_model: string | null }>(
      `SELECT ref.code,
              ${visibleManufacturer('ref.mfr', redact)} AS visible_make,
              ${visibleModel('ref.model', redact)} AS visible_model
         FROM ${AIRCRAFT_REF_TABLE} AS ref
        WHERE ref.code IN (SELECT value FROM json_each(?))`,
    )
    .all(JSON.stringify(codes));
  for (const row of rows) {
    const make = cleanField(row.visible_make ?? undefined);
    const model = cleanField(row.visible_model ?? undefined);
    map.set(row.code, {
      ...(make ? { make } : {}),
      ...(model ? { model } : {}),
    });
  }
  return map;
}

/**
 * Execute one grouped count query over `source`, returning both total matching
 * records (`totalCount`) and distinct groups (`groupCount`), paged by
 * `count DESC` then requested dimensions ascending with blanks last. When
 * `manufacturerModelCode` is among the requested dimensions, `aircraft_ref` is
 * joined on the paged slice only under the same redaction policy as rows.
 */
function readGroupedPage<D extends string>(
  handle: SqliteHandle,
  {
    source,
    exprs,
    groupBy,
    conditions,
    params,
    redact,
    page,
  }: {
    source: string;
    exprs: Record<D, string>;
    groupBy: readonly D[];
    conditions: string[];
    params: SqlValue[];
    redact: boolean;
    page: { limit: number; offset: number };
  },
): GroupedSearchPage<Row> {
  const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const dimExprs = groupBy.map((dim) => exprs[dim]);
  const selectAliases = groupBy.map((_, i) => `g${i}`);
  const innerSelect = dimExprs.map((expr, i) => `${expr} AS g${i}`).join(', ');
  const groupBySql = dimExprs.join(', ');
  const orderBySql = selectAliases.map((alias) => `${alias} IS NULL ASC, ${alias} ASC`).join(', ');

  const totals = handle
    .prepare<{ group_count: number; total_count: number }>(
      `SELECT COUNT(*) AS group_count, COALESCE(SUM(c), 0) AS total_count
         FROM (SELECT COUNT(*) AS c FROM ${source} ${where} GROUP BY ${groupBySql})`,
    )
    .get(...params);
  if (!totals) throw new Error('Registry group count query returned no result.');
  const { group_count: groupCount, total_count: totalCount } = totals;

  const rawRows =
    page.offset >= groupCount
      ? []
      : handle
          .prepare<Row>(
            `SELECT ${selectAliases.join(', ')}, count
               FROM (
                 SELECT ${innerSelect}, COUNT(*) AS count
                   FROM ${source} ${where}
                  GROUP BY ${groupBySql}
               )
              ORDER BY count DESC, ${orderBySql}
              LIMIT ? OFFSET ?`,
          )
          .all(...params, page.limit, page.offset);

  const mfrIndex = groupBy.indexOf('manufacturerModelCode' as D);
  const mfrLookup =
    mfrIndex >= 0
      ? lookupVisibleAircraftRef(
          handle,
          [
            ...new Set(
              rawRows
                .map((row) => row[`g${mfrIndex}`])
                .filter((v): v is string => typeof v === 'string' && v.length > 0),
            ),
          ],
          redact,
        )
      : undefined;

  const items: Row[] = rawRows.map((row) => {
    const out: Row = { count: row.count ?? 0 };
    for (let i = 0; i < groupBy.length; i++) {
      const dim = groupBy[i];
      if (dim) out[dim] = row[`g${i}`] ?? null;
    }
    if (mfrLookup) {
      const code = out.manufacturerModelCode;
      const ref = typeof code === 'string' ? mfrLookup.get(code) : undefined;
      if (ref?.make) out.visible_make = ref.make;
      if (ref?.model) out.visible_model = ref.model;
    }
    return out;
  });

  return {
    items,
    cap: page.limit,
    totalCount,
    groupCount,
    truncated: page.offset + items.length < groupCount,
  };
}

/** Read a paged grouped count over filtered active registrations in the current snapshot. */
export function readRegistrationGroups(
  handle: SqliteHandle,
  filters: RegistrationSearchFilters & { groupBy: readonly RegistrationGroupByDimension[] },
  redact: boolean,
  manufacturerModelCode: string | undefined,
): GroupedSearchPage<Row> {
  validateGroupBy(filters.groupBy);
  const { conditions, params, needsReferenceJoin } = registrationConditions(
    handle,
    filters,
    redact,
    manufacturerModelCode,
  );
  const base = `${REGISTRATION_TABLE} AS r`;
  const source = needsReferenceJoin ? `${base} ${REGISTRATION_REFERENCE_JOIN}` : base;
  return readGroupedPage(handle, {
    source,
    exprs: REGISTRATION_GROUP_EXPR,
    groupBy: filters.groupBy,
    conditions,
    params,
    redact,
    page: filters,
  });
}

/**
 * Read a paged grouped count over filtered DEREG cancellations in the current
 * snapshot. Never selects or matches DEREG owner or address columns.
 */
export function readCancellationGroups(
  handle: SqliteHandle,
  { conditions, params }: CancellationConditions,
  groupBy: readonly CancellationGroupByDimension[],
  redact: boolean,
  page: { limit: number; offset: number },
): GroupedSearchPage<Row> {
  validateGroupBy(groupBy);
  return readGroupedPage(handle, {
    source: `${DEREG_TABLE} AS d`,
    exprs: CANCELLATION_GROUP_EXPR,
    groupBy,
    conditions,
    params,
    redact,
    page,
  });
}
