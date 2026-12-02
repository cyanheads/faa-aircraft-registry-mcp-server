/** @fileoverview Indexed registry search and shared manufacturer visibility policy. */

import { validationError } from '@cyanheads/mcp-ts-core/errors';
import type { SqliteHandle, SqlValue } from '@cyanheads/mcp-ts-core/mirror';
import { CLASSIFICATION_RULE } from './ingest.js';
import { cleanField, normalizeExactFilter, toFtsMatch } from './normalize.js';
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
  CancellationSearchFilters,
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

/** Project a manufacturer through the same gate used for matching and ordering. */
export function visibleManufacturer(column: 'r.make' | 'ref.mfr', redact: boolean): string {
  return redact ? `CASE WHEN ${MANUFACTURER_PUBLIC} THEN ${column} END` : column;
}

/** Project a model through the same gate used for matching and ordering. */
export function visibleModel(column: 'r.model' | 'ref.model', redact: boolean): string {
  return redact ? `CASE WHEN ${MODEL_PUBLIC} THEN ${column} END` : column;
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

/** Read a registration page and its exact total from the current snapshot. */
export function readRegistrations(
  handle: SqliteHandle,
  filters: RegistrationSearchFilters,
  redact: boolean,
  manufacturerModelCode: string | undefined,
): SearchPage<Row> {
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
  const { yearManufacturedMin: minYear, yearManufacturedMax: maxYear } = filters;
  if (minYear !== undefined && maxYear !== undefined && minYear > maxYear) {
    throw validationError(
      `Invalid year range: yearManufacturedMin ${minYear} is later than yearManufacturedMax ${maxYear}.`,
      { reason: 'invalid_year_range' },
    );
  }
  const exact: [string, string | undefined][] = [
    ['r.state = ?', state],
    ['r.mfr_mdl_code = ?', manufacturerModelCode],
    ['r.aircraft_type_code = ?', aircraftType],
    ['r.mode_s_code_hex = ?', modeSCode],
    serialNumberMatch('r.serial_number', filters.serialNumber),
    ['r.eng_mfr_mdl_code = ?', engineCode],
    ['r.airworthiness_class_code = ?', airworthinessClass],
  ];
  for (const [condition, value] of exact) {
    if (value) {
      conditions.push(condition);
      params.push(value);
    }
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
  const ownerName = redact ? undefined : filters.ownerName;
  const makeModelMatch = filters.makeModel
    ? toFtsMatch(filters.makeModel, MAKE_MODEL_FTS_COLUMNS, 'designator')
    : undefined;
  const ownerMatch = ownerName ? toFtsMatch(ownerName, OWNER_FTS_COLUMNS, 'whole') : undefined;
  if ((filters.makeModel && !makeModelMatch) || (ownerName && !ownerMatch)) {
    conditions.push('0');
  } else {
    const match = [makeModelMatch, ownerMatch].filter(Boolean).join(' AND ');
    if (match) addMatch(conditions, params, 'registrations', match, redact);
  }

  const base = `${REGISTRATION_TABLE} AS r`;
  const source = redact ? `${base} ${REGISTRATION_REFERENCE_JOIN}` : base;
  return readPage(
    handle,
    {
      select: `r.*, ${visibleManufacturer('r.make', redact)} AS visible_make,
        ${visibleModel('r.model', redact)} AS visible_model`,
      rowSource: source,
      countSource: makeModelMatch ? source : base,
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
  return [`${column} = ? COLLATE NOCASE`, cleanField(input)];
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

/** One Gregorian calendar date as YYYY-MM-DD, leap days included. */
const CALENDAR_DATE =
  '(?:[0-9]{4}-(?:(?:0[13578]|1[02])-(?:0[1-9]|[12][0-9]|3[01])|(?:0[469]|11)-(?:0[1-9]|[12][0-9]|30)|02-(?:0[1-9]|1[0-9]|2[0-8]))|(?:[0-9]{2}(?:0[48]|[2468][048]|[13579][26])|(?:[02468][048]|[13579][26])00)-02-29)';

/**
 * A cancel-date filter value: blank or whitespace (unset), or one calendar date
 * as YYYY-MM-DD with optional surrounding whitespace. Impossible dates such as
 * 2023-02-29 never match. The search accepts exactly what this matches; the tool
 * schema advertises only the date format, so a bad date fails here as the typed
 * `invalid_date`. Linear in the input length.
 */
export const CANCEL_DATE_PATTERN = new RegExp(String.raw`^\s*(?:${CALENDAR_DATE}\s*)?$`);

/**
 * Normalize a cancel-date filter to YYYY-MM-DD, or `undefined` when blank.
 * Throws `invalid_date` for anything {@link CANCEL_DATE_PATTERN} does not match.
 */
export function normalizeCancelDate(
  input: string | undefined,
  field: 'cancelDateFrom' | 'cancelDateTo',
): string | undefined {
  if (input === undefined) return;
  if (!CANCEL_DATE_PATTERN.test(input)) {
    throw validationError(
      `Invalid ${field}. Expected a calendar date as YYYY-MM-DD, such as 2019-07-04.`,
      { reason: 'invalid_date' },
    );
  }
  return input.trim() || undefined;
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
  const exportCountry = cleanField(filters.exportCountry);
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
