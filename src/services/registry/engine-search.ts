/**
 * @fileoverview Engine-reference search and normalization over `engine_ref` and
 * active `registration` counts. Normalizes model and manufacturer strings by
 * stripping non-ASCII-alphanumeric characters and folding `O` to `0`, slicing
 * manufacturer prefixes to `ENGINE.txt`'s 10-character width first so truncated
 * FAA spellings match full names.
 * @module services/registry/engine-search
 */

import { validationError } from '@cyanheads/mcp-ts-core/errors';
import type { SqliteHandle } from '@cyanheads/mcp-ts-core/mirror';
import { decodeTypeEngine } from './decode.js';
import { cleanField, foldTypographic } from './normalize.js';
import { ENGINE_REF_TABLE, REGISTRATION_TABLE } from './schema.js';
import { type CodedValue, compact, type SearchPage } from './types.js';

/** Maximum width of the `MFR` column in FAA `ENGINE.txt`. */
const ENGINE_MAKE_MAX_LENGTH = 10;

/** Maximum distinct makes listed in a make-mismatch page notice. */
const MAX_AVAILABLE_MAKES = 15;

/** Combined active registration count for one distinct engine manufacturer. */
export interface EngineTypeMakeCount {
  activeRegistrations: number;
  make: string;
}

/** A decoded engine-reference summary paired with its active registration count. */
export interface EngineTypeSummary {
  activeRegistrations: number;
  code: string;
  engineType?: CodedValue;
  horsepower?: number;
  make?: string;
  model?: string;
  thrustLbs?: number;
}

/** Search filters for engine-reference lookup. */
export interface EngineTypeSearchFilters {
  limit: number;
  make?: string;
  model: string;
  offset: number;
}

/** A paged engine-type search result, carrying distinct makes on a make mismatch. */
export interface EngineTypeSearchPage extends SearchPage<EngineTypeSummary> {
  availableMakes?: EngineTypeMakeCount[];
  totalAvailableMakes?: number;
}

/** Raw row projection from `engine_ref`. */
interface EngineRefRow {
  code: string;
  engine_type_code: string | null;
  horsepower: number | null;
  mfr: string | null;
  model: string | null;
  thrust: number | null;
}

/** Compare two strings in locale-independent UTF-16 code-unit order. */
function compareCodePoints(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Normalize engine model or manufacturer text: uppercase, strip all
 * non-ASCII-alphanumeric characters (whitespace and punctuation included), and
 * fold the letter `O` to `0`.
 */
export function normalizeEngineText(value: string): string {
  return value
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .replaceAll('O', '0');
}

/**
 * Normalize an engine manufacturer filter: fold copy-pasted typographic
 * punctuation, trim surrounding whitespace, slice to `ENGINE.txt`'s
 * 10-character `MFR` width first, then apply {@link normalizeEngineText}.
 * Slicing before stripping preserves the FAA truncation boundary so
 * `"Rolls-Royce"` slices to `"Rolls-Royc"` → `"R0LLSR0YC"` and matches both
 * `ROLLS-ROYC` and `ROLLS ROYC`.
 */
export function normalizeEngineMake(value: string): string {
  return normalizeEngineText(foldTypographic(value).trim().slice(0, ENGINE_MAKE_MAX_LENGTH));
}

/**
 * Count active registrations per engine code via the covering
 * `registration_eng_mfr_mdl_code_idx` index. Uses `json_each(?)` so broad
 * queries matching thousands of codes stay a single bound parameter and never
 * hit SQLite's bind-parameter limit.
 */
function countActiveRegistrations(
  handle: SqliteHandle,
  codes: readonly string[],
): Map<string, number> {
  const counts = new Map<string, number>();
  if (codes.length === 0) return counts;
  const rows = handle
    .prepare<{ eng_mfr_mdl_code: string; n: number }>(
      `SELECT eng_mfr_mdl_code, COUNT(*) AS n
         FROM ${REGISTRATION_TABLE}
        WHERE eng_mfr_mdl_code IN (SELECT value FROM json_each(?))
        GROUP BY eng_mfr_mdl_code`,
    )
    .all(JSON.stringify(codes));
  for (const row of rows) {
    counts.set(row.eng_mfr_mdl_code, row.n);
  }
  return counts;
}

/** Map one `engine_ref` row and its active count to a public summary. */
function toEngineTypeSummary(row: EngineRefRow, activeRegistrations: number): EngineTypeSummary {
  const engineTypeCode = cleanField(row.engine_type_code ?? undefined);
  let engineType: CodedValue | undefined;
  if (engineTypeCode) {
    const label = decodeTypeEngine(engineTypeCode);
    engineType = label ? { code: engineTypeCode, label } : { code: engineTypeCode };
  }
  return compact<EngineTypeSummary>({
    code: row.code,
    make: cleanField(row.mfr ?? undefined),
    model: cleanField(row.model ?? undefined),
    engineType,
    horsepower:
      typeof row.horsepower === 'number' && row.horsepower > 0 ? row.horsepower : undefined,
    thrustLbs: typeof row.thrust === 'number' && row.thrust > 0 ? row.thrust : undefined,
    activeRegistrations,
  });
}

/**
 * Read a page of matching engine-reference rows ordered by
 * `activeRegistrations DESC, code ASC` inside the caller's snapshot transaction.
 * Throws `ValidationError` (`invalid_model`) when `model` has no ASCII letter
 * or digit after normalization. When `model` matches rows in `engine_ref` but a
 * non-blank `make` matches none, returns an empty page with `availableMakes`
 * (top 15 ordered by combined `activeRegistrations DESC, make ASC`) and
 * `totalAvailableMakes`.
 */
export function readEngineTypes(
  handle: SqliteHandle,
  filters: EngineTypeSearchFilters,
): EngineTypeSearchPage {
  const normalizedModel = normalizeEngineText(filters.model);
  if (normalizedModel.length === 0) {
    throw validationError(
      'Invalid model. Expected an engine model containing at least one ASCII letter or digit.',
      { reason: 'invalid_model' },
    );
  }

  const engineRows = handle
    .prepare<EngineRefRow>(
      `SELECT code, mfr, model, engine_type_code, horsepower, thrust FROM ${ENGINE_REF_TABLE}`,
    )
    .all();

  const modelMatched = engineRows.filter((row) =>
    normalizeEngineText(row.model ?? '').includes(normalizedModel),
  );
  if (modelMatched.length === 0) {
    return { items: [], totalCount: 0, truncated: false, cap: filters.limit };
  }

  let matched = modelMatched;
  const trimmedMake = filters.make ? foldTypographic(filters.make).trim() : '';
  if (trimmedMake.length > 0) {
    const normalizedMake = normalizeEngineMake(trimmedMake);
    const makeMatched =
      normalizedMake.length > 0
        ? modelMatched.filter((row) =>
            normalizeEngineText(row.mfr ?? '').startsWith(normalizedMake),
          )
        : [];
    if (makeMatched.length === 0) {
      const counts = countActiveRegistrations(
        handle,
        modelMatched.map((row) => row.code),
      );
      const byMake = new Map<string, number>();
      for (const row of modelMatched) {
        const make = cleanField(row.mfr ?? undefined);
        if (!make) continue;
        byMake.set(make, (byMake.get(make) ?? 0) + (counts.get(row.code) ?? 0));
      }
      const sortedMakes = [...byMake.entries()]
        .map(([make, activeRegistrations]) => ({ make, activeRegistrations }))
        .sort((a, b) =>
          b.activeRegistrations !== a.activeRegistrations
            ? b.activeRegistrations - a.activeRegistrations
            : compareCodePoints(a.make, b.make),
        );
      return compact<EngineTypeSearchPage>({
        items: [],
        totalCount: 0,
        truncated: false,
        cap: filters.limit,
        availableMakes:
          sortedMakes.length > 0 ? sortedMakes.slice(0, MAX_AVAILABLE_MAKES) : undefined,
        totalAvailableMakes: sortedMakes.length > 0 ? sortedMakes.length : undefined,
      });
    }
    matched = makeMatched;
  }

  const counts = countActiveRegistrations(
    handle,
    matched.map((row) => row.code),
  );
  const sorted = matched
    .map((row) => ({ row, activeRegistrations: counts.get(row.code) ?? 0 }))
    .sort((a, b) =>
      b.activeRegistrations !== a.activeRegistrations
        ? b.activeRegistrations - a.activeRegistrations
        : compareCodePoints(a.row.code, b.row.code),
    );

  const totalCount = sorted.length;
  const slice =
    filters.offset >= totalCount
      ? []
      : sorted.slice(filters.offset, filters.offset + filters.limit);
  const items = slice.map(({ row, activeRegistrations }) =>
    toEngineTypeSummary(row, activeRegistrations),
  );

  return {
    items,
    totalCount,
    truncated: filters.offset + items.length < totalCount,
    cap: filters.limit,
  };
}
