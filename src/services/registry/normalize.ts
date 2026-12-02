/**
 * @fileoverview Field-level normalization helpers shared by the ingester and the
 * query layer — N-number canonicalization, FAA row-field cleaning, integer/date
 * coercion, and FTS5 match-expression building. Pure functions, no I/O.
 * @module services/registry/normalize
 */

import { validationError } from '@cyanheads/mcp-ts-core/errors';
import { AIRCRAFT_TYPE_CODE_LIST } from './decode.js';

const EXACT_FILTER_RULES = {
  state: {
    pattern: /^[A-Z]{2}$/,
    reason: 'invalid_state',
    expected:
      'two ASCII letters, including territory and military postal codes such as GU, AE or AP',
  },
  modeSCode: {
    pattern: /^[0-9A-F]{6}$/,
    reason: 'invalid_mode_s_code',
    expected: 'six hexadecimal characters, such as A4E2D9',
  },
  aircraftType: {
    pattern: /^[1-9HO]$/,
    reason: 'invalid_aircraft_type',
    expected: `one FAA aircraft type code: ${AIRCRAFT_TYPE_CODE_LIST}`,
  },
  category: {
    pattern: /^[1-3]$/,
    reason: 'invalid_category',
    expected: 'one FAA category code: 1 (Land), 2 (Sea) or 3 (Amphibian)',
  },
  // Every stored and ENGINE code is five digits; leading zeros are significant.
  engineManufacturerModelCode: {
    pattern: /^[0-9]{5}$/,
    reason: 'invalid_engine_code',
    expected: 'a five-digit FAA engine manufacturer/model code, such as 17026',
  },
  airworthinessClass: {
    pattern: /^[1-9]$/,
    reason: 'invalid_airworthiness_class',
    expected: 'one FAA airworthiness class code from 1 to 9, such as 4 (Experimental)',
  },
};

/** Normalize an exact FAA search key and reject malformed nonblank values. */
export function normalizeExactFilter(
  input: string | undefined,
  field: keyof typeof EXACT_FILTER_RULES,
): string | undefined {
  const value = input?.trim().toUpperCase();
  if (!value) return;
  const rule = EXACT_FILTER_RULES[field];
  if (!rule.pattern.test(value)) {
    throw validationError(`Invalid ${field}. Expected ${rule.expected}.`, { reason: rule.reason });
  }
  return value;
}

/**
 * Canonicalize an N-number to the registry's storage form: uppercase, no
 * whitespace, no leading `N` or `N-`. Accepts `N12345`, `n12345`, `N-12345`,
 * `N - 12345`, or `12345`; only the one hyphen directly after the leading `N`
 * (once whitespace is removed) is dropped, so a hyphen anywhere else stays and
 * fails {@link isValidNNumber}. The FAA stores numbers without the leading N;
 * lookups normalize before hitting the index.
 */
export function normalizeNNumber(input: string): string {
  return input.toUpperCase().replace(/\s+/g, '').replace(/^N-?/, '');
}

/** Render the conventional display form with the leading `N`. */
export function displayNNumber(normalized: string): string {
  return `N${normalized}`;
}

/**
 * The US registration N-number grammar, on the canonical form produced by
 * {@link normalizeNNumber} (uppercase, no leading `N`, no whitespace): a leading
 * digit 1–9, then more digits, optionally ending in one or two letters — `I` and
 * `O` are never used and a real number never starts with `0`. Overall length is
 * 1–5. Validated against every `n_number` in the active/deregistered/reserved
 * corpus (zero rejections), so it rejects only genuinely malformed input.
 */
const N_NUMBER_SHAPE = /^[1-9]\d{0,4}$|^[1-9]\d{0,3}[A-HJ-NP-Z]$|^[1-9]\d{0,2}[A-HJ-NP-Z]{2}$/;

/**
 * Whether `normalized` is a structurally valid N-number. Pass the output of
 * {@link normalizeNNumber}; a malformed identifier is rejected before a lookup
 * turns it into a misleading `not_found`/`unknown` answer.
 */
export function isValidNNumber(normalized: string): boolean {
  return N_NUMBER_SHAPE.test(normalized);
}

/**
 * The manufacturer/model/series code grammar: 6–7 uppercase alphanumeric
 * characters, no positional sub-structure. Validated against every
 * `aircraft_ref.code` in the corpus (zero rejections). Length 6 is rare but real
 * (an amateur-built reference row), so a strict length-7 rule would 404 a genuine
 * aircraft; leading `0` and the letters `I`/`O` are all legitimate here, unlike
 * N-numbers.
 */
const AIRCRAFT_CODE_SHAPE = /^[0-9A-Z]{6,7}$/;

/**
 * Whether `code` is a structurally valid aircraft reference code. Pass the
 * trimmed, uppercased form (as `getAircraftType` builds it before querying).
 */
export function isValidAircraftCode(code: string): boolean {
  return AIRCRAFT_CODE_SHAPE.test(code);
}

/**
 * Clean a raw FAA field: trim surrounding whitespace and return `undefined` for
 * empty values. Permissible fields are legitimately blank on many records, so an
 * empty field is absence (unknown), never a fabricated value.
 */
export function cleanField(value: string | undefined): string | undefined {
  if (value === undefined) return;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

/** Parse an integer FAA field; `undefined` when blank or non-numeric. */
export function parseIntField(value: string | undefined): number | undefined {
  const cleaned = cleanField(value);
  if (cleaned === undefined) return;
  const n = Number.parseInt(cleaned, 10);
  return Number.isNaN(n) ? undefined : n;
}

/**
 * Parse an FAA date field (`YYYYMMDD`) to an ISO `YYYY-MM-DD` string. The FAA
 * ships dates as 8-digit strings; `undefined` for blank or malformed.
 */
export function parseFaaDate(value: string | undefined): string | undefined {
  const cleaned = cleanField(value);
  if (cleaned === undefined) return;
  if (!/^\d{8}$/.test(cleaned)) return;
  return `${cleaned.slice(0, 4)}-${cleaned.slice(4, 6)}-${cleaned.slice(6, 8)}`;
}

/**
 * How {@link toFtsMatch} matches each search term: `whole` matches whole tokens as
 * typed (names); `designator` matches token prefixes and also the other join/split
 * spellings of a model designator, so `PA28` and `PA-28` find the same rows.
 */
export type FtsTermMatch = 'whole' | 'designator';

/** Most boundaries a designator term is expanded across: at most 2⁴ = 16 spellings. */
const MAX_DESIGNATOR_BOUNDARIES = 4;

/**
 * Spelling variants one search may add beyond its terms as typed. Each variant is
 * another FTS phrase every statement of the search evaluates, so this bounds the
 * expansion's added query cost; a term whose variants exceed what is left matches
 * as typed, exactly as it would without expansion.
 */
export const DESIGNATOR_SPELLING_BUDGET = 20;

/** The token characters of the FTS tokenizer (`unicode61`): letters, digits, private use. */
const TOKEN_CHARACTER = /[\p{L}\p{N}\p{Co}]/u;

/**
 * A maximal letter or digit run. Runs meet at a boundary: a separator the tokenizer
 * splits on (`PA-28`) or a letter/digit change it keeps in one token (`PA28`).
 */
const DESIGNATOR_RUN = /\p{N}+|[\p{L}\p{Co}]+/gu;

/**
 * Every join/split spelling of a designator term, the term as typed first and
 * verbatim, keyed by its case-folded runs. Every split pattern of the same runs
 * yields the same spellings, so terms sharing a key are one OR group. A term with
 * no boundary keeps only its typed form; so does one with more than
 * {@link MAX_DESIGNATOR_BOUNDARIES}, keyed by the term itself since its split
 * pattern then matters. Returns `undefined` for a term with no token character.
 */
function designatorSpellings(term: string): { key: string; spellings: string[] } | undefined {
  const runs: string[] = [];
  let typedSplits = 0;
  let end = 0;
  for (const run of term.matchAll(DESIGNATOR_RUN)) {
    if (runs.length > MAX_DESIGNATOR_BOUNDARIES) {
      return { key: term.toLowerCase(), spellings: [term] };
    }
    if (runs.length > 0) typedSplits = (typedSplits << 1) | (run.index > end ? 1 : 0);
    runs.push(run[0]);
    end = run.index + run[0].length;
  }
  if (runs.length === 0) return;
  const spellings = [term];
  const boundaries = runs.length - 1;
  for (let splits = 0; splits < 1 << boundaries; splits++) {
    // The typed term already stands for the spelling that splits where it does.
    if (splits === typedSplits) continue;
    let spelling = runs[0] as string;
    for (let i = 1; i < runs.length; i++) {
      spelling += (splits >> (boundaries - i)) & 1 ? ` ${runs[i]}` : runs[i];
    }
    spellings.push(spelling);
  }
  return { key: runs.join(' ').toLowerCase(), spellings };
}

/**
 * Build a column-scoped FTS5 `MATCH` expression from user-supplied free text.
 * Escaping and scoping are deliberately co-located — a caller cannot obtain an
 * unscoped match expression, so a search term can never reach an FTS column the
 * caller did not name.
 *
 * Each whitespace-separated term is stripped of `"` and re-wrapped in double
 * quotes, making it an FTS5 string literal; that neutralizes every operator (`-`,
 * `*`, `:`, `^`, `{`, `}`, `NEAR`, `AND`, …) so free text cannot break out of the
 * expression. Generated spellings hold only letters, digits and spaces.
 *
 * Terms are AND-ed. A term with no letter or digit is dropped (it would tokenize to
 * an empty phrase that matches nothing), and a repeated term is matched once — AND
 * is idempotent, so both only ever widen a result. In `designator` mode a term with
 * one to {@link MAX_DESIGNATOR_BOUNDARIES} boundaries becomes `("as typed"* OR
 * "<other spelling>"* …)`; the typed form is always an alternative, so no row the
 * term matched as typed is lost. FTS5 applies `*` to a phrase's last token, keeping
 * every spelling a token-prefix match. Expansion stops adding spellings at
 * {@link DESIGNATOR_SPELLING_BUDGET}.
 *
 * The parentheses around the AND-joined terms are load-bearing, not cosmetic:
 * `:` binds tighter than `AND`, so `{make model} : "A" AND "B"` parses as
 * `({make model} : "A") AND "B"` and the second term silently matches every
 * indexed column. `{make model} : ("A" AND "B")` scopes the whole expression.
 *
 * Returns `undefined` when the input yields no usable terms — emitting
 * `{cols} : ()` is an FTS5 syntax error, so the caller decides what an
 * unmatchable filter means rather than this helper widening it away.
 *
 * @param input - Raw user text.
 * @param columns - The FTS5 columns the match is confined to.
 * @param match - Whole-token terms, or token-prefix terms with designator spellings.
 */
export function toFtsMatch(
  input: string,
  columns: readonly string[],
  match: FtsTermMatch,
): string | undefined {
  // SQLite's FTS parser treats NUL as a terminator, even inside a quoted token.
  if (input.includes('\0')) {
    throw validationError('Search text contains a null character. Remove it and retry.', {
      field: 'match',
    });
  }
  const seen = new Set<string>();
  const terms: string[] = [];
  let budget = DESIGNATOR_SPELLING_BUDGET;
  for (const raw of input.trim().split(/\s+/)) {
    const term = raw.replace(/"/g, '');
    if (match === 'whole') {
      const key = term.toLowerCase();
      if (!TOKEN_CHARACTER.test(term) || seen.has(key)) continue;
      seen.add(key);
      terms.push(`"${term}"`);
      continue;
    }
    const designator = designatorSpellings(term);
    if (!designator || seen.has(designator.key)) continue;
    seen.add(designator.key);
    const added = designator.spellings.length - 1;
    if (added === 0 || added > budget) {
      terms.push(`"${term}"*`);
      continue;
    }
    budget -= added;
    terms.push(`(${designator.spellings.map((spelling) => `"${spelling}"*`).join(' OR ')})`);
  }
  if (terms.length === 0) return;
  return `{${columns.join(' ')}} : (${terms.join(' AND ')})`;
}
