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

const TYPOGRAPHIC_PUNCTUATION = /[\u2010-\u2015\u2212\u2018\u2019\u00A0\u202F]/g;

/**
 * Fold copy-pasted typographic punctuation to ASCII (`U+2010`–`U+2015` and
 * `U+2212` → `-`, `U+2018`–`U+2019` → `'`, `U+00A0` and `U+202F` → ` `) so
 * exact-match FAA filters accept PDF and web punctuation without loosening
 * significant punctuation.
 */
export function foldTypographic(value: string): string {
  return value.replace(TYPOGRAPHIC_PUNCTUATION, (char) => {
    if (char === '\u2018' || char === '\u2019') return "'";
    if (char === '\u00A0' || char === '\u202F') return ' ';
    return '-';
  });
}

/**
 * Canonicalize an N-number to the registry's storage form: uppercase, no
 * whitespace, no leading `N` or `N-`. Accepts `N12345`, `n12345`, `N-12345`,
 * `N - 12345`, `N–12345` (typographic dashes folded before stripping), or
 * `12345`; only the one hyphen directly after the leading `N` (once whitespace
 * is removed) is dropped, so a hyphen anywhere else stays and fails
 * {@link isValidNNumber}. The FAA stores numbers without the leading N; lookups
 * normalize before hitting the index.
 */
export function normalizeNNumber(input: string): string {
  return foldTypographic(input).toUpperCase().replace(/\s+/g, '').replace(/^N-?/, '');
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

/** Trim non-token characters from the left edge of `term` in O(k) time. */
function trimLeadingNonToken(term: string): string {
  let start = 0;
  while (start < term.length) {
    const unit = term.charCodeAt(start);
    const step =
      unit >= 0xd800 &&
      unit <= 0xdbff &&
      start + 1 < term.length &&
      term.charCodeAt(start + 1) >= 0xdc00 &&
      term.charCodeAt(start + 1) <= 0xdfff
        ? 2
        : 1;
    if (TOKEN_CHARACTER.test(term.slice(start, start + step))) break;
    start += step;
  }
  return term.slice(start);
}

/** Trim non-token characters from the right edge of `term` in O(k) time. */
function trimTrailingNonToken(term: string): string {
  let end = term.length;
  while (end > 0) {
    const unit = term.charCodeAt(end - 1);
    const step =
      unit >= 0xdc00 &&
      unit <= 0xdfff &&
      end >= 2 &&
      term.charCodeAt(end - 2) >= 0xd800 &&
      term.charCodeAt(end - 2) <= 0xdbff
        ? 2
        : 1;
    if (TOKEN_CHARACTER.test(term.slice(end - step, end))) break;
    end -= step;
  }
  return term.slice(0, end);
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
 * expression. Generated intra-term spellings hold only letters, digits and spaces.
 *
 * Terms are AND-ed. A term with no letter or digit is dropped (it would tokenize to
 * an empty phrase that matches nothing), and a repeated term is matched once — AND
 * is idempotent, so both only ever widen a result. In `designator` mode a term with
 * one to {@link MAX_DESIGNATOR_BOUNDARIES} boundaries becomes `("as typed"* OR
 * "<other spelling>"* …)`, and each adjacent pair of typed terms is also OR-ed in
 * as a single joined quoted prefix phrase (`SR 22` → `(("SR"* AND "22"*) OR
 * ("SR22"*))`) with non-token characters stripped at the join boundary (`SR- 22` →
 * `"SR22"*`). Adjacency is computed before deduplication so non-adjacent terms are
 * never paired, duplicate branches and already-present spellings are skipped, and
 * joined pairs are not re-expanded. FTS5 applies `*` to a phrase's last token,
 * keeping every spelling a token-prefix match. Both intra-term expansion and
 * adjacent-pair branches share {@link DESIGNATOR_SPELLING_BUDGET}, counted by added
 * FTS phrases.
 *
 * The outer parentheses around the full expression are load-bearing, not cosmetic:
 * `:` binds tighter than `AND` and `OR`, so `{make model} : ("A"* AND "B"*) OR
 * ("AB"*)` would parse the second branch outside the column scope and defeat
 * single-column redaction rescopes (`make : (...)`, `model : (...)`). Wrapping the
 * entire expression in `{cols} : ((...) OR (...))` keeps every branch scoped.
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
  const scope = `{${columns.join(' ')}}`;
  if (match === 'whole') {
    const seen = new Set<string>();
    const terms: string[] = [];
    for (const raw of input.trim().split(/\s+/)) {
      const term = raw.replaceAll('"', '');
      const key = term.toLowerCase();
      if (!TOKEN_CHARACTER.test(term) || seen.has(key)) continue;
      seen.add(key);
      terms.push(`"${term}"`);
    }
    if (terms.length === 0) return;
    return `${scope} : (${terms.join(' AND ')})`;
  }

  const seen = new Set<string>();
  const existingSpellings = new Set<string>();
  const rawTerms: { term: string; key: string }[] = [];
  const baseTerms: { key: string; expr: string; phrases: number }[] = [];
  let budget = DESIGNATOR_SPELLING_BUDGET;
  let basePhraseTotal = 0;

  for (const raw of input.trim().split(/\s+/)) {
    const term = raw.replaceAll('"', '');
    const designator = designatorSpellings(term);
    if (!designator) continue;
    rawTerms.push({ term, key: designator.key });
    if (seen.has(designator.key)) continue;
    seen.add(designator.key);
    const added = designator.spellings.length - 1;
    if (added === 0 || added > budget) {
      existingSpellings.add(term.toLowerCase());
      baseTerms.push({ key: designator.key, expr: `"${term}"*`, phrases: 1 });
      basePhraseTotal += 1;
      continue;
    }
    budget -= added;
    for (const spelling of designator.spellings) {
      existingSpellings.add(spelling.toLowerCase());
    }
    const phrases = designator.spellings.length;
    baseTerms.push({
      key: designator.key,
      expr: `(${designator.spellings.map((spelling) => `"${spelling}"*`).join(' OR ')})`,
      phrases,
    });
    basePhraseTotal += phrases;
  }
  if (baseTerms.length === 0) return;

  const baseBranch = `(${baseTerms.map((t) => t.expr).join(' AND ')})`;
  const joinedBranches: string[] = [];

  // Every joined branch removes at most two base terms and adds one joined phrase,
  // so at least (baseTerms.length - 1) phrases are needed; skip the scan in O(1)
  // when even the smallest branch exceeds the remaining budget.
  if (rawTerms.length >= 2 && budget > 0 && baseTerms.length - 1 <= budget) {
    const baseByKey = new Map(baseTerms.map((t) => [t.key, t]));
    const seenPairs = new Set<string>();
    const seenBranches = new Set<string>();
    for (let i = 0; i < rawTerms.length - 1 && budget > 0; i++) {
      const left = rawTerms[i];
      const right = rawTerms[i + 1];
      if (!left || !right) continue;
      const pairKey = `${left.term}\0${right.term}`;
      if (seenPairs.has(pairKey)) continue;
      seenPairs.add(pairKey);

      const joined = trimTrailingNonToken(left.term) + trimLeadingNonToken(right.term);
      const joinedLower = joined.toLowerCase();
      if (existingSpellings.has(joinedLower)) continue;

      const leftBase = baseByKey.get(left.key);
      const rightBase = baseByKey.get(right.key);
      const removedPhrases =
        left.key === right.key
          ? (leftBase?.phrases ?? 0)
          : (leftBase?.phrases ?? 0) + (rightBase?.phrases ?? 0);
      const branchPhrases = basePhraseTotal - removedPhrases + 1;
      if (branchPhrases > budget) continue;

      const remainingKeys: string[] = [];
      const branchParts: string[] = [];
      let inserted = false;
      for (const base of baseTerms) {
        if (base.key === left.key || base.key === right.key) {
          if (!inserted) {
            branchParts.push(`"${joined}"*`);
            inserted = true;
          }
          continue;
        }
        remainingKeys.push(base.key);
        branchParts.push(base.expr);
      }
      remainingKeys.sort();
      const branchKey = `${joinedLower}\0${remainingKeys.join('\0')}`;
      if (seenBranches.has(branchKey)) continue;
      seenBranches.add(branchKey);
      budget -= branchPhrases;
      joinedBranches.push(`(${branchParts.join(' AND ')})`);
    }
  }

  if (joinedBranches.length === 0) return `${scope} : ${baseBranch}`;
  return `${scope} : (${[baseBranch, ...joinedBranches].join(' OR ')})`;
}
