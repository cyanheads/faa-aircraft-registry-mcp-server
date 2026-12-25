/**
 * @fileoverview Normalization tables for the shared N-number canonicalizer and the
 * aircraft-type exact filter. Every N-number entry point (lookup, status, the
 * registration resource) runs `normalizeNNumber` then `isValidNNumber`, so the
 * accepted and rejected forms are tabled here once; tool tests prove the wiring.
 * @module tests/services/normalize.test
 */

import { openSqliteHandle } from '@cyanheads/mcp-ts-core/mirror';
import { describe, expect, it } from 'vitest';
import {
  DESIGNATOR_SPELLING_BUDGET,
  foldTypographic,
  isValidNNumber,
  normalizeExactFilter,
  normalizeNNumber,
  toFtsMatch,
} from '@/services/registry/normalize.js';
import {
  cancellationConditions,
  normalizeCancelDate,
} from '@/services/registry/registry-search.js';
import { tempDbPath } from '../fixtures/build-fixture-db.js';

describe('normalizeNNumber', () => {
  it.each([
    ['N12345', '12345'],
    ['n12345', '12345'],
    ['12345', '12345'],
    [' N172SP ', '172SP'],
    ['N 917 PJ', '917PJ'],
    ['n\t917pj', '917PJ'],
  ])('keeps the canonical form of %j as %j', (input, canonical) => {
    expect(normalizeNNumber(input)).toBe(canonical);
    expect(isValidNNumber(normalizeNNumber(input))).toBe(true);
  });

  it.each([
    ['N-917PJ', '917PJ'],
    ['n-917pj', '917PJ'],
    ['N - 917PJ', '917PJ'],
    [' N-12345 ', '12345'],
    ['N-1', '1'],
    ['N\u2010917PJ', '917PJ'],
    ['N\u2011917PJ', '917PJ'],
    ['N\u2012917PJ', '917PJ'],
    ['N\u2013704AL', '704AL'],
    ['N\u2014917PJ', '917PJ'],
    ['N\u2015917PJ', '917PJ'],
    ['N\u2212917PJ', '917PJ'],
    ['\u00A0n\u00A0\u2013\u202F704al\u202F', '704AL'],
  ])('drops one hyphen after the leading N in %j', (input, canonical) => {
    expect(normalizeNNumber(input)).toBe(canonical);
    expect(isValidNNumber(normalizeNNumber(input))).toBe(true);
  });

  it.each([
    'N-',
    '-917PJ',
    'N--917',
    'N917-PJ',
    '917-PJ',
    'N-0123',
    'NN-917',
    'N704\u2013AL',
    '704\u2014AL',
    'N\u2013\u2013917',
    '\u2013917PJ',
    'N704\u2019AL',
    'BANANA',
  ])('still rejects %j', (input) => {
    expect(isValidNNumber(normalizeNNumber(input))).toBe(false);
  });
});

describe('aircraftType exact filter', () => {
  it.each([
    ['6', '6'],
    [' h ', 'H'],
    ['o', 'O'],
  ])('normalizes %j to %j', (input, code) => {
    expect(normalizeExactFilter(input, 'aircraftType')).toBe(code);
  });

  it.each(['Rotorcraft', 'helicopter', '0', '99'])(
    'rejects %j with a message naming every code and label',
    (input) => {
      expect(() => normalizeExactFilter(input, 'aircraftType')).toThrowError(
        expect.objectContaining({
          message:
            'Invalid aircraftType. Expected one FAA aircraft type code: 1 Glider, 2 Balloon, 3 Blimp/Dirigible, 4 Fixed-wing single-engine, 5 Fixed-wing multi-engine, 6 Rotorcraft, 7 Weight-shift-control, 8 Powered Parachute, 9 Gyroplane, H Hybrid Lift, O Other.',
          data: { reason: 'invalid_aircraft_type' },
        }),
      );
    },
  );
});

describe('pre-change characterization: cancel dates, cancellation filters, and FTS5 modes', () => {
  it('accepts valid ASCII calendar dates and rejects impossible dates in normalizeCancelDate', () => {
    expect(normalizeCancelDate('2019-07-04', 'cancelDateFrom')).toBe('2019-07-04');
    expect(normalizeCancelDate(' 2020-02-29 ', 'cancelDateTo')).toBe('2020-02-29');
    expect(normalizeCancelDate(undefined, 'cancelDateFrom')).toBeUndefined();
    expect(normalizeCancelDate('   ', 'cancelDateFrom')).toBeUndefined();
    for (const bad of ['2023-02-29', '2019-13-01', '2019-07-32', 'not-a-date']) {
      expect(() => normalizeCancelDate(bad, 'cancelDateFrom'), bad).toThrowError(
        expect.objectContaining({ data: { reason: 'invalid_date' } }),
      );
    }
  });

  it('preserves ASCII serial punctuation/zeros/spaces and exportCountry prefix bounds', () => {
    const page = { limit: 25, offset: 0 };
    expect(cancellationConditions({ ...page, serialNumber: ' 001-a B ' }, undefined)).toEqual({
      conditions: ['d.serial_number = ? COLLATE NOCASE'],
      params: ['001-a B'],
    });
    expect(
      cancellationConditions({ ...page, exportCountry: " cote d'ivoire " }, undefined),
    ).toEqual({
      conditions: ['d.export_country >= ? COLLATE NOCASE AND d.export_country < ? COLLATE NOCASE'],
      params: ["cote d'ivoire", "cote d'ivoire\u{10FFFF}"],
    });
    expect(
      cancellationConditions({ ...page, exportCountry: 'UNITED KINGDOM' }, undefined).params,
    ).toEqual(['UNITED KINGDOM', 'UNITED KINGDOM\u{10FFFF}']);
    expect(() =>
      cancellationConditions(
        { ...page, cancelDateFrom: '2020-01-02', cancelDateTo: '2020-01-01' },
        undefined,
      ),
    ).toThrowError(expect.objectContaining({ data: { reason: 'invalid_date_range' } }));
    expect(() => cancellationConditions({ ...page }, undefined)).toThrowError(
      expect.objectContaining({ data: { reason: 'no_filters' } }),
    );
  });

  it('preserves single-term designators, whole-mode owner matching, and NUL/separator guards', () => {
    const makeModel = ['make', 'model'] as const;
    const owner = ['owner_name', 'other_names'] as const;
    expect(toFtsMatch('skyhawk', makeModel, 'designator')).toBe('{make model} : ("skyhawk"*)');
    expect(toFtsMatch('PA28', makeModel, 'designator')).toBe(
      '{make model} : (("PA28"* OR "PA 28"*))',
    );
    expect(toFtsMatch('DC-3A-S1C3G', makeModel, 'designator')).toBe(
      '{make model} : ("DC-3A-S1C3G"*)',
    );
    expect(toFtsMatch('SR 22', owner, 'whole')).toBe('{owner_name other_names} : ("SR" AND "22")');
    expect(toFtsMatch('SMITH-JONES PA28', owner, 'whole')).toBe(
      '{owner_name other_names} : ("SMITH-JONES" AND "PA28")',
    );
    expect(toFtsMatch('- /', makeModel, 'designator')).toBeUndefined();
    expect(toFtsMatch('- /', owner, 'whole')).toBeUndefined();
    expect(() => toFtsMatch('pa\u000028', makeModel, 'designator')).toThrow(/null character/);
    expect(() => toFtsMatch('sm\u0000ith', owner, 'whole')).toThrow(/null character/);
  });
});

describe('foldTypographic (#60)', () => {
  it.each([
    ['U+2010 hyphen', '\u2010', '-'],
    ['U+2011 non-breaking hyphen', '\u2011', '-'],
    ['U+2012 figure dash', '\u2012', '-'],
    ['U+2013 en dash', '\u2013', '-'],
    ['U+2014 em dash', '\u2014', '-'],
    ['U+2015 horizontal bar', '\u2015', '-'],
    ['U+2212 minus sign', '\u2212', '-'],
    ['U+2018 left single quote', '\u2018', "'"],
    ['U+2019 right single quote', '\u2019', "'"],
    ['U+00A0 no-break space', '\u00A0', ' '],
    ['U+202F narrow no-break space', '\u202F', ' '],
  ])('maps %s to %j', (_label, input, expected) => {
    expect(foldTypographic(input)).toBe(expected);
  });

  it('folds mixed typographic sequences and leaves unmapped characters untouched', () => {
    expect(foldTypographic('cote\u00A0d\u2019ivoire\u20132019\u221207\u202F04')).toBe(
      "cote d'ivoire-2019-07 04",
    );
    expect(foldTypographic('')).toBe('');
    // Unmapped punctuation (curly double quotes, soft hyphen, em space, backtick, acute) stays untouched.
    const unmapped = "\u201Cquoted\u201D\u00AD\u2003`\u00B4- ' ";
    expect(foldTypographic(unmapped)).toBe(unmapped);
  });
});

describe('typographic folding in cancel dates and cancellation filters (#60)', () => {
  it.each([
    ['U+2010 hyphen', '2019\u201007\u201004'],
    ['U+2011 non-breaking hyphen', '2019\u201107\u201104'],
    ['U+2012 figure dash', '2019\u201207\u201204'],
    ['U+2013 en dash', '2019\u201307\u201304'],
    ['U+2014 em dash', '2019\u201407\u201404'],
    ['U+2015 horizontal bar', '2019\u201507\u201504'],
    ['U+2212 minus sign', '2019\u221207\u221204'],
    ['surrounding NBSP and NNBSP', '\u00A02019\u201307\u221204\u202F'],
  ])('folds %s in normalizeCancelDate', (_label, input) => {
    expect(normalizeCancelDate(input, 'cancelDateFrom')).toBe('2019-07-04');
  });

  it('treats typographic-space-only dates as unset and still rejects impossible folded dates', () => {
    expect(normalizeCancelDate('\u00A0\u202F', 'cancelDateFrom')).toBeUndefined();
    for (const bad of ['2023\u201302\u201329', '2019\u201413\u221201', '2019\u201302\u201330']) {
      expect(() => normalizeCancelDate(bad, 'cancelDateFrom'), bad).toThrowError(
        expect.objectContaining({ data: { reason: 'invalid_date' } }),
      );
    }
  });

  it('folds typographic dashes, apostrophes, and spaces in cancellationConditions without dropping significant chars', () => {
    const page = { limit: 25, offset: 0 };
    expect(
      cancellationConditions({ ...page, serialNumber: '28\u20137890027' }, undefined).params,
    ).toEqual(['28-7890027']);
    expect(
      cancellationConditions({ ...page, serialNumber: ' 001\u2212a\u00A0B\u202F' }, undefined)
        .params,
    ).toEqual(['001-a B']);
    expect(
      cancellationConditions({ ...page, serialNumber: '287890186' }, undefined).params,
    ).toEqual(['287890186']);
    expect(
      cancellationConditions({ ...page, exportCountry: 'cote d\u2019ivoire' }, undefined).params,
    ).toEqual(["cote d'ivoire", "cote d'ivoire\u{10FFFF}"]);
    expect(
      cancellationConditions({ ...page, exportCountry: 'cote d\u2018ivoire' }, undefined).params,
    ).toEqual(["cote d'ivoire", "cote d'ivoire\u{10FFFF}"]);
    expect(
      cancellationConditions({ ...page, exportCountry: 'UNITED\u00A0KINGDOM' }, undefined).params,
    ).toEqual(['UNITED KINGDOM', 'UNITED KINGDOM\u{10FFFF}']);
    expect(
      cancellationConditions({ ...page, exportCountry: 'UNITED\u202FKINGDOM' }, undefined).params,
    ).toEqual(['UNITED KINGDOM', 'UNITED KINGDOM\u{10FFFF}']);
    expect(
      cancellationConditions({ ...page, exportCountry: 'GUINEA\u2013BISSAU' }, undefined).params,
    ).toEqual(['GUINEA-BISSAU', 'GUINEA-BISSAU\u{10FFFF}']);
    expect(() =>
      cancellationConditions(
        { ...page, serialNumber: '\u00A0\u202F', exportCountry: '\u00A0' },
        undefined,
      ),
    ).toThrowError(expect.objectContaining({ data: { reason: 'no_filters' } }));
  });
});

describe('toFtsMatch adjacent-pair joining (#59)', () => {
  const MAKE_MODEL = ['make', 'model'] as const;
  const OWNER = ['owner_name', 'other_names'] as const;
  const designator = (input: string) => toFtsMatch(input, MAKE_MODEL, 'designator');
  const whole = (input: string) => toFtsMatch(input, OWNER, 'whole');

  it('ORs the typed query with single adjacent-pair joins inside outer column-scoping parens', () => {
    expect(designator('SR 22')).toBe('{make model} : (("SR"* AND "22"*) OR ("SR22"*))');
    expect(designator('cirrus SR 22')).toBe(
      '{make model} : (("cirrus"* AND "SR"* AND "22"*) OR ("cirrusSR"* AND "22"*) OR ("cirrus"* AND "SR22"*))',
    );
    expect(designator('de Havilland')).toBe(
      '{make model} : (("de"* AND "Havilland"*) OR ("deHavilland"*))',
    );
    expect(designator('Lear jet')).toBe('{make model} : (("Lear"* AND "jet"*) OR ("Learjet"*))');
    expect(designator('cessna 172')).toBe(
      '{make model} : (("cessna"* AND "172"*) OR ("cessna172"*))',
    );
  });

  it('combines intra-term designator expansion with adjacent-pair joining without re-expanding joined pairs', () => {
    expect(designator('A 320-232')).toBe(
      '{make model} : (("A"* AND ("320-232"* OR "320232"*)) OR ("A320-232"*))',
    );
    expect(designator('PA 28-181')).toBe(
      '{make model} : (("PA"* AND ("28-181"* OR "28181"*)) OR ("PA28-181"*))',
    );
  });

  it('strips non-token characters at the join boundary', () => {
    expect(designator('SR- 22')).toBe('{make model} : (("SR-"* AND "22"*) OR ("SR22"*))');
    expect(designator('SR -22')).toBe('{make model} : (("SR"* AND "-22"*) OR ("SR22"*))');
    expect(designator('SR- -22')).toBe('{make model} : (("SR-"* AND "-22"*) OR ("SR22"*))');
    expect(designator('SR - 22')).toBe('{make model} : (("SR"* AND "22"*) OR ("SR22"*))');
  });

  it('skips duplicate branches, skips existing terms, and computes adjacency before deduplication', () => {
    expect(designator('A A A')).toBe('{make model} : (("A"*) OR ("AA"*))');
    expect(designator('SR 22 SR 22')).toBe(
      '{make model} : (("SR"* AND "22"*) OR ("SR22"*) OR ("22SR"*))',
    );
    // SR22 is already an existing term, so the SR+22 join is skipped instead of duplicating it.
    expect(designator('SR 22 SR22')).toBe(
      '{make model} : (("SR"* AND "22"* AND ("SR22"* OR "SR 22"*)) OR ("SR"* AND "22SR22"*))',
    );
    // Non-adjacent terms after deduplication (b and c in "a b a c") are never paired.
    const abac = designator('a b a c');
    expect(abac).toContain('"ab"*');
    expect(abac).toContain('"ba"*');
    expect(abac).toContain('"ac"*');
    expect(abac).not.toContain('"bc"*');
  });

  it('keeps whole mode (ownerName) unchanged', () => {
    expect(whole('SR 22')).toBe('{owner_name other_names} : ("SR" AND "22")');
    expect(whole('de Havilland')).toBe('{owner_name other_names} : ("de" AND "Havilland")');
  });

  it('enforces DESIGNATOR_SPELLING_BUDGET across intra-term expansion and adjacent-pair joins', () => {
    // 22 distinct terms: every joined branch would add 21 phrases (> budget 20), so none are added.
    const many = Array.from({ length: DESIGNATOR_SPELLING_BUDGET + 2 }, (_, i) => `t${i + 1}`);
    const manyExpr = designator(many.join(' '));
    expect(manyExpr).not.toContain(' OR (');

    // Intra-term PA-32R-301T spends 15 of 20 budget (5 left).
    // Pair (PA-32R-301T, SR) + "22"* costs 2 phrases (fits, 3 left);
    // Pair (SR, 22) + 16-phrase PA-32R-301T costs 17 phrases (exceeds 3, skipped).
    const mixed = designator('PA-32R-301T SR 22');
    expect(mixed).toContain('"PA-32R-301TSR"*');
    expect(mixed).not.toContain('"SR22"*');

    // Total added phrases never exceed DESIGNATOR_SPELLING_BUDGET on a long chain of simple words.
    const words = Array.from({ length: 8 }, (_, i) => `word${String.fromCharCode(65 + i)}`);
    const wordsExpr = designator(words.join(' ')) ?? '';
    const totalPhrases = wordsExpr.match(/"[^"]*"\*/g)?.length ?? 0;
    expect(totalPhrases - words.length).toBeLessThanOrEqual(DESIGNATOR_SPELLING_BUDGET);
  });

  it('quotes FTS5 operators formed by joining and holds redaction rescopes on every branch', async () => {
    const handle = await openSqliteHandle(tempDbPath());
    try {
      handle.exec(`
        CREATE VIRTUAL TABLE fts USING fts5(make, model, tokenize = 'unicode61 remove_diacritics 2');
        INSERT INTO fts VALUES
          ('HIDDEN22', 'RV8'),
          ('PUBLIC', 'HIDDEN22'),
          ('OPEN', 'DOE22'),
          ('CIRRUS', 'SR22'),
          ('AIRBUS', 'A320-232'),
          ('PIPER', 'PA-28-181'),
          ('NORTH', 'ORION');
      `);
      const query = (match: string) =>
        handle
          .prepare<{ make: string; model: string }>('SELECT make, model FROM fts WHERE fts MATCH ?')
          .all(match);

      // Operators formed by joining adjacent tokens remain double-quoted string literals.
      for (const opInput of ['O R', 'N OT', 'A ND', 'NE AR']) {
        const expr = designator(opInput);
        expect(expr).toBeDefined();
        if (!expr) continue;
        expect(() => query(expr), opInput).not.toThrow();
        expect(() => query(`model : (${expr})`), opInput).not.toThrow();
      }
      expect(designator('O R')).toBe('{make model} : (("O"* AND "R"*) OR ("OR"*))');
      expect(designator('N OT')).toBe('{make model} : (("N"* AND "OT"*) OR ("NOT"*))');

      // Redaction rescopes exclude withheld make/model even through a joined pair.
      const hiddenMake = designator('HIDDEN 22');
      expect(hiddenMake).toBeDefined();
      if (!hiddenMake) throw new Error('expected match');
      expect(query(hiddenMake)).toEqual([
        { make: 'HIDDEN22', model: 'RV8' },
        { make: 'PUBLIC', model: 'HIDDEN22' },
      ]);
      expect(query(`model : (${hiddenMake})`)).toEqual([{ make: 'PUBLIC', model: 'HIDDEN22' }]);
      expect(query(`make : (${hiddenMake})`)).toEqual([{ make: 'HIDDEN22', model: 'RV8' }]);

      const hiddenModel = designator('DOE 22');
      expect(hiddenModel).toBeDefined();
      if (!hiddenModel) throw new Error('expected match');
      expect(query(`make : (${hiddenModel})`)).toEqual([]);
      expect(query(`model : (${hiddenModel})`)).toEqual([{ make: 'OPEN', model: 'DOE22' }]);

      // Real aircraft examples match under both unrescoped and model-only rescopes.
      expect(query(`model : (${designator('SR 22')})`)).toEqual([
        { make: 'CIRRUS', model: 'SR22' },
      ]);
      expect(query(`model : (${designator('A 320-232')})`)).toEqual([
        { make: 'AIRBUS', model: 'A320-232' },
      ]);
      expect(query(`model : (${designator('PA 28-181')})`)).toEqual([
        { make: 'PIPER', model: 'PA-28-181' },
      ]);

      // Surrogate-pair token characters at join boundaries are preserved intact.
      expect(designator('-\u{1D400}- -\u{1D401}-')).toBe(
        '{make model} : (("-\u{1D400}-"* AND "-\u{1D401}-"*) OR ("-\u{1D400}\u{1D401}-"*))',
      );
    } finally {
      handle.close();
    }
  });
});

describe('linear-time scan cost for typographic folding and adjacent-pair joining', () => {
  const cpuMs = () => {
    const { user, system } = process.threadCpuUsage();
    return (user + system) / 1000;
  };
  const leastPerCall = (run: () => void) => {
    let batch = 1;
    for (;;) {
      const start = cpuMs();
      for (let i = 0; i < batch; i++) run();
      if (cpuMs() - start >= 2 || batch >= 4096) break;
      batch *= 4;
    }
    let least = Number.POSITIVE_INFINITY;
    for (let r = 0; r < 3; r++) {
      const start = cpuMs();
      for (let i = 0; i < batch; i++) run();
      least = Math.min(least, (cpuMs() - start) / batch);
    }
    return least;
  };
  const base = 5_000;
  const MAKE_MODEL = ['make', 'model'] as const;

  it.each([
    [
      'foldTypographic mixed dashes and line breaks',
      (n: number) => '28\u20137890\r\n'.repeat(n / 10),
      (s: string) => foldTypographic(s),
    ],
    [
      'toFtsMatch leading and trailing boundary dashes',
      (n: number) => `${'-'.repeat(n / 2 - 2)}a b${'-'.repeat(n / 2 - 2)}`,
      (s: string) => toFtsMatch(s, MAKE_MODEL, 'designator'),
    ],
    [
      'toFtsMatch repeated adjacent pairs with line breaks',
      (n: number) => 'SR-\r\n-22 '.repeat(n / 8),
      (s: string) => toFtsMatch(s, MAKE_MODEL, 'designator'),
    ],
    [
      'toFtsMatch distinct designators past budget',
      (n: number) =>
        Array.from({ length: n / 4 }, (_, i) => `PA-${i}`)
          .join(' ')
          .slice(0, n),
      (s: string) => toFtsMatch(s, MAKE_MODEL, 'designator'),
    ],
  ] as const)('scans %s in linear time (5k → 320k)', { timeout: 0 }, (_label, make, run) => {
    const small = make(base);
    for (let size = base * 2; size <= base * 64; size *= 2) {
      const input = make(size);
      let growth = Number.POSITIVE_INFINITY;
      let perCall = Number.POSITIVE_INFINITY;
      for (let pair = 0; pair < 3; pair++) {
        const baseline = leastPerCall(() => run(small));
        const large = leastPerCall(() => run(input));
        perCall = Math.min(perCall, large);
        growth = Math.min(growth, large / baseline);
      }
      expect(growth, `${size} characters`).toBeLessThan((size / base) * 4);
      expect(perCall, `${size} characters, CPU ms`).toBeLessThan(size / 1000);
    }
  });
});
