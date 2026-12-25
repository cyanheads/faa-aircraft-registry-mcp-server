/**
 * @fileoverview Unit and contract tests for `engine-search` normalization,
 * SQLite query behavior, pagination, make-mismatch notices, large code-set
 * counting, and `faa_search_engine_types` tool schema/formatting.
 * @module tests/services/engine-search.test
 */

import { rmSync } from 'node:fs';
import { dirname } from 'node:path';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { type SqliteHandle, sqliteMirrorStore } from '@cyanheads/mcp-ts-core/mirror';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { searchEngineTypesTool } from '@/mcp-server/tools/definitions/search-engine-types.tool.js';
import {
  normalizeEngineMake,
  normalizeEngineText,
  readEngineTypes,
} from '@/services/registry/engine-search.js';
import { registrationStoreSpec } from '@/services/registry/schema.js';
import { buildFixtureDb, tempDbPath } from '../fixtures/build-fixture-db.js';

describe('normalizeEngineText and normalizeEngineMake', () => {
  it('folds O to 0 and strips whitespace and punctuation identically across variants', () => {
    const variants = ['O-320', 'O 320', 'O - 320', 'O320', 'o–320', '0-320'];
    for (const v of variants) {
      expect(normalizeEngineText(v)).toBe('0320');
    }
    expect(normalizeEngineText('0-320 SERIES')).toBe('0320SERIES');
    expect(normalizeEngineText('O-320-E2D')).toBe('0320E2D');
    expect(normalizeEngineText('320 SERIES')).toBe('320SERIES');
    expect(normalizeEngineText('6-320-B')).toBe('6320B');
  });

  it('keeps distinct model suffixes separated across spaces and hyphens', () => {
    expect(normalizeEngineText('IO 520 A')).toBe('I0520A');
    expect(normalizeEngineText('IO-520-A')).toBe('I0520A');
    expect(normalizeEngineText('IO-520-BA')).toBe('I0520BA');
    expect(normalizeEngineText('IO-520-BA').includes(normalizeEngineText('IO 520 A'))).toBe(false);

    expect(normalizeEngineText('CFM56 3')).toBe('CFM563');
    expect(normalizeEngineText('CFM56-5B3')).toBe('CFM565B3');
    expect(normalizeEngineText('CFM56-5B3').includes(normalizeEngineText('CFM56 3'))).toBe(false);
  });

  it('slices raw trimmed make to 10 characters BEFORE stripping punctuation so Rolls-Royce matches FAA MFR', () => {
    expect(normalizeEngineMake('Rolls-Royce')).toBe('R0LLSR0YC');
    expect(normalizeEngineMake('Rolls Royce')).toBe('R0LLSR0YC');
    expect(normalizeEngineMake('  Rolls–Royce  ')).toBe('R0LLSR0YC');
    expect(normalizeEngineText('ROLLS-ROYC').startsWith(normalizeEngineMake('Rolls-Royce'))).toBe(
      true,
    );
    expect(normalizeEngineText('ROLLS ROYC').startsWith(normalizeEngineMake('Rolls-Royce'))).toBe(
      true,
    );
    // Normalizing before slicing would yield "R0LLSR0YCE" and miss both FAA rows.
    expect(normalizeEngineMake('Rolls-Royce')).not.toBe('R0LLSR0YCE');
  });

  it('normalizes punctuation-bearing makes like P&W and returns empty for punctuation-only input', () => {
    expect(normalizeEngineMake('P&W')).toBe('PW');
    expect(normalizeEngineText('P&W').startsWith(normalizeEngineMake('P&W'))).toBe(true);
    expect(normalizeEngineText('P & W').startsWith(normalizeEngineMake('P&W'))).toBe(true);
    expect(normalizeEngineText('P&W CANADA').startsWith(normalizeEngineMake('P&W'))).toBe(true);
    expect(normalizeEngineText('   ')).toBe('');
    expect(normalizeEngineText('---')).toBe('');
    expect(normalizeEngineMake('---')).toBe('');
  });
});

describe('readEngineTypes over SQLite fixture', () => {
  let dbPath: string;
  let store: ReturnType<typeof sqliteMirrorStore>;
  let handle: SqliteHandle;

  beforeEach(async () => {
    dbPath = tempDbPath();
    await buildFixtureDb(dbPath);
    store = sqliteMirrorStore(registrationStoreSpec(dbPath));
    handle = await store.raw();

    // Seed real FAA ENGINE.txt sample rows alongside synthetic registrations.
    handle.transaction(() => {
      const insertEngine = handle.prepare(
        `INSERT OR REPLACE INTO engine_ref (code, mfr, model, engine_type_code, horsepower, thrust)
         VALUES (?, ?, ?, ?, ?, ?)`,
      );
      const sampleEngines: [
        string,
        string | null,
        string | null,
        string | null,
        number | null,
        number | null,
      ][] = [
        ['17032', 'CONT MOTOR', 'IO 520 SERIES', '1', 285, 0],
        ['17033', 'CONT MOTOR', 'TSIO-520-C', '1', 285, 0],
        ['17034', 'CONT MOTOR', 'IO-520-A', '1', 285, 0],
        ['17035', 'CONT MOTOR', 'IO-520-BA', '1', 285, 0],
        ['13802', 'CFM INTL.', 'CFM56 SERIES', '5', 2200, 0],
        ['13810', 'CFM INTL.', 'CFM56-5B3', '5', 0, 32000],
        ['13805', 'CFM INTL.', 'CFM56-3B1', '5', 0, 20000],
        ['99999', 'AMA/EXPR', 'UNKNOWN ENG', null, 0, 0],
        ['41508', 'LYCOMING', '0-320 SERIES', '1', 180, 0],
        ['41595', 'LYCOMING', 'O-320-D2J', '1', 160, 0],
        ['09002', 'BARRETT', '320 SERIES', '1', 150, 0],
        ['17073', 'CONT MOTOR', '6-320-B', '1', 320, 0],
        ['54009', 'ROLLS-ROYC', '250-C28', '3', 500, 0],
        ['16187', 'ROLLS ROYC', '250-C28B', '3', 500, 0],
        ['51499', 'P&W CANADA', 'PT6A-140', '2', 867, 0],
        ['51506', 'P & W', 'PW6122A', '5', 0, 22100],
      ];
      for (const row of sampleEngines) insertEngine.run(...row);

      const insertReg = handle.prepare(
        `INSERT INTO registration (n_number, eng_mfr_mdl_code, status_code) VALUES (?, ?, 'V')`,
      );
      // 3 active registrations for 41595, 5 for 41508, 4 for 17032, 2 for 17033, 2 for 17034 (tie).
      for (let i = 1; i <= 5; i++) insertReg.run(`320A${i}`, '41508');
      for (let i = 1; i <= 3; i++) insertReg.run(`320B${i}`, '41595');
      for (let i = 1; i <= 4; i++) insertReg.run(`520A${i}`, '17032');
      for (let i = 1; i <= 2; i++) insertReg.run(`520B${i}`, '17033');
      for (let i = 1; i <= 2; i++) insertReg.run(`520C${i}`, '17034');
      insertReg.run('540A1', '54009');
      insertReg.run('161A1', '16187');
      insertReg.run('161A2', '16187');
      insertReg.run('514A1', '51499');
    });
  });

  afterEach(async () => {
    await store.close();
    rmSync(dirname(dbPath), { recursive: true, force: true });
  });

  it('matches O-320 variants identically without 320 SERIES or 6-320-B false positives', () => {
    const baseline = readEngineTypes(handle, { model: 'O-320', limit: 25, offset: 0 });
    expect(baseline.items.map((item) => item.code)).toEqual(['41508', '41595']);
    expect(baseline.items.map((item) => item.activeRegistrations)).toEqual([5, 3]);
    expect(baseline.totalCount).toBe(2);
    expect(baseline.truncated).toBe(false);

    for (const variant of ['O 320', 'O - 320', 'O320', '  o-320  ']) {
      expect(readEngineTypes(handle, { model: variant, limit: 25, offset: 0 })).toEqual(baseline);
    }
  });

  it('sorts by activeRegistrations DESC then code ASC and includes TSIO-520 under IO-520', () => {
    const page = readEngineTypes(handle, { model: 'IO-520', limit: 25, offset: 0 });
    // 17032 (4), then 17033 (2) before 17034 (2) on code ASC tiebreaker, then 17035 (0).
    expect(page.items.map((item) => [item.code, item.activeRegistrations])).toEqual([
      ['17032', 4],
      ['17033', 2],
      ['17034', 2],
      ['17035', 0],
    ]);
    expect(readEngineTypes(handle, { model: 'IO 520 A', limit: 25, offset: 0 }).items).toEqual([
      expect.objectContaining({ code: '17034', model: 'IO-520-A' }),
    ]);
    expect(readEngineTypes(handle, { model: 'CFM56 3', limit: 25, offset: 0 }).items).toEqual([
      expect.objectContaining({ code: '13805', model: 'CFM56-3B1', thrustLbs: 20000 }),
    ]);
  });

  it('omits zero horsepower, zero thrust, and blank engine_type_code', () => {
    const cfm = readEngineTypes(handle, { model: 'CFM56', limit: 25, offset: 0 });
    const series = cfm.items.find((item) => item.code === '13802');
    const jet = cfm.items.find((item) => item.code === '13810');
    expect(series).toEqual({
      code: '13802',
      make: 'CFM INTL.',
      model: 'CFM56 SERIES',
      engineType: { code: '5', label: 'Turbo-fan' },
      horsepower: 2200,
      activeRegistrations: 0,
    });
    expect(series).not.toHaveProperty('thrustLbs');
    expect(jet).toEqual({
      code: '13810',
      make: 'CFM INTL.',
      model: 'CFM56-5B3',
      engineType: { code: '5', label: 'Turbo-fan' },
      thrustLbs: 32000,
      activeRegistrations: 0,
    });
    expect(jet).not.toHaveProperty('horsepower');

    const unknown = readEngineTypes(handle, { model: 'UNKNOWN ENG', limit: 25, offset: 0 });
    expect(unknown.items).toEqual([
      {
        code: '99999',
        make: 'AMA/EXPR',
        model: 'UNKNOWN ENG',
        activeRegistrations: 0,
      },
    ]);
    expect(unknown.items[0]).not.toHaveProperty('engineType');
    expect(unknown.items[0]).not.toHaveProperty('horsepower');
    expect(unknown.items[0]).not.toHaveProperty('thrustLbs');
  });

  it('matches Rolls-Royce across both ROLLS-ROYC and ROLLS ROYC, P&W across P&W CANADA, and treats blank make as unset', () => {
    const rrHyphen = readEngineTypes(handle, {
      model: '250-C28',
      make: 'Rolls-Royce',
      limit: 25,
      offset: 0,
    });
    const rrSpace = readEngineTypes(handle, {
      model: '250-C28',
      make: 'Rolls Royce',
      limit: 25,
      offset: 0,
    });
    expect(rrHyphen.items.map((item) => [item.code, item.make, item.activeRegistrations])).toEqual([
      ['16187', 'ROLLS ROYC', 2],
      ['54009', 'ROLLS-ROYC', 1],
    ]);
    expect(rrSpace).toEqual(rrHyphen);

    const pw = readEngineTypes(handle, { model: 'PT6A-140', make: 'P&W', limit: 25, offset: 0 });
    expect(pw.items).toEqual([
      expect.objectContaining({ code: '51499', make: 'P&W CANADA', activeRegistrations: 1 }),
    ]);

    const blankMake = readEngineTypes(handle, {
      model: 'O-320',
      make: '   ',
      limit: 25,
      offset: 0,
    });
    expect(blankMake.totalCount).toBe(2);
  });

  it('throws ValidationError with reason invalid_model for whitespace or punctuation-only model', () => {
    for (const bad of ['   ', '---', '!!! / ???']) {
      let caught: unknown;
      try {
        readEngineTypes(handle, { model: bad, limit: 25, offset: 0 });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(McpError);
      expect(caught).toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: { reason: 'invalid_model' },
      });
      // Leave recovery hint to the tool contract so it owns the wire hint.
      expect((caught as McpError).data).not.toHaveProperty('recovery');
    }
  });

  it('returns top 15 availableMakes ordered by combined activeRegistrations DESC, make ASC on make mismatch including "---"', () => {
    handle.transaction(() => {
      const insertEngine = handle.prepare(
        `INSERT INTO engine_ref (code, mfr, model, engine_type_code, horsepower, thrust)
         VALUES (?, ?, ?, '1', 100, 0)`,
      );
      const insertReg = handle.prepare(
        `INSERT INTO registration (n_number, eng_mfr_mdl_code, status_code) VALUES (?, ?, 'V')`,
      );
      // Seed 18 distinct makes all sharing model token "XTEST99", plus one duplicate make to test summing.
      for (let i = 1; i <= 18; i++) {
        const code = `8${String(i).padStart(4, '0')}`;
        const mfr = `MAKE-${String(i).padStart(2, '0')}`;
        insertEngine.run(code, mfr, 'XTEST99');
        // Give higher index more registrations except MAKE-01 & MAKE-02 which tie at 0.
        const regs = i <= 2 ? 0 : i;
        for (let r = 0; r < regs; r++) {
          insertReg.run(`XT${i}R${r}`, code);
        }
      }
      // Second engine row for MAKE-03 adding 20 registrations (total 3 + 20 = 23 → jumps to #1).
      insertEngine.run('80099', 'MAKE-03', 'XTEST99-B');
      for (let r = 0; r < 20; r++) {
        insertReg.run(`X3B${r}`, '80099');
      }
    });

    const mismatch = readEngineTypes(handle, {
      model: 'XTEST99',
      make: 'NO SUCH MAKE',
      limit: 25,
      offset: 0,
    });
    expect(mismatch.items).toEqual([]);
    expect(mismatch.totalCount).toBe(0);
    expect(mismatch.truncated).toBe(false);
    expect(mismatch.totalAvailableMakes).toBe(18);
    expect(mismatch.availableMakes).toHaveLength(15);
    expect(mismatch.availableMakes?.[0]).toEqual({ make: 'MAKE-03', activeRegistrations: 23 });
    expect(mismatch.availableMakes?.[1]).toEqual({ make: 'MAKE-18', activeRegistrations: 18 });
    expect(mismatch.availableMakes?.[14]).toEqual({ make: 'MAKE-05', activeRegistrations: 5 });

    // Punctuation-only make "---" also matches 0 makes and surfaces availableMakes.
    const punctMake = readEngineTypes(handle, {
      model: 'XTEST99',
      make: '---',
      limit: 25,
      offset: 0,
    });
    expect(punctMake).toEqual(mismatch);

    // When model itself matches nothing, availableMakes is omitted.
    const noModel = readEngineTypes(handle, {
      model: 'NONEXISTENT999',
      make: 'LYCOMING',
      limit: 25,
      offset: 0,
    });
    expect(noModel).toEqual({ items: [], totalCount: 0, truncated: false, cap: 25 });
    expect(noModel).not.toHaveProperty('availableMakes');
  });

  it('paginates cleanly across limit, offset, truncated, and past-end offsets', () => {
    const first = readEngineTypes(handle, { model: 'IO-520', limit: 2, offset: 0 });
    expect(first).toMatchObject({ totalCount: 4, truncated: true, cap: 2 });
    expect(first.items.map((item) => item.code)).toEqual(['17032', '17033']);

    const second = readEngineTypes(handle, { model: 'IO-520', limit: 2, offset: 2 });
    expect(second).toMatchObject({ totalCount: 4, truncated: false, cap: 2 });
    expect(second.items.map((item) => item.code)).toEqual(['17034', '17035']);

    const pastEnd = readEngineTypes(handle, { model: 'IO-520', limit: 2, offset: 10 });
    expect(pastEnd).toEqual({ items: [], totalCount: 4, truncated: false, cap: 2 });
  });

  it('counts active registrations across more than 1,000 matching engine codes without hitting bind limits', () => {
    handle.transaction(() => {
      const insertEngine = handle.prepare(
        `INSERT INTO engine_ref (code, mfr, model, engine_type_code, horsepower, thrust)
         VALUES (?, 'BULK MFR', ?, '1', 100, 0)`,
      );
      const insertReg = handle.prepare(
        `INSERT INTO registration (n_number, eng_mfr_mdl_code, status_code) VALUES (?, ?, 'V')`,
      );
      for (let i = 0; i < 1200; i++) {
        const code = `7${String(i).padStart(4, '0')}`;
        insertEngine.run(code, `BULK0-${i}`);
      }
      for (let r = 0; r < 7; r++) {
        insertReg.run(`BK0R${r}`, '70500');
      }
    });

    const page = readEngineTypes(handle, { model: '0', limit: 5, offset: 0 });
    expect(page.totalCount).toBeGreaterThan(1200);
    expect(page.truncated).toBe(true);
    expect(page.items[0]).toMatchObject({
      code: '70500',
      make: 'BULK MFR',
      model: 'BULK0-500',
      activeRegistrations: 7,
    });
  });
});

describe('faa_search_engine_types tool definition and format()', () => {
  it('declares required metadata, annotations, error contract, and input validation', () => {
    expect(searchEngineTypesTool.name).toBe('faa_search_engine_types');
    expect(searchEngineTypesTool.title).toBe(
      'faa-aircraft-registry-mcp-server: search engine types',
    );
    expect(searchEngineTypesTool.annotations).toEqual({
      readOnlyHint: true,
      idempotentHint: true,
      openWorldHint: false,
    });
    expect(searchEngineTypesTool.errors?.map((e) => e.reason)).toEqual([
      'mirror_loading',
      'invalid_model',
    ]);

    // Missing model or make-only must fail schema validation.
    expect(searchEngineTypesTool.input.safeParse({}).success).toBe(false);
    expect(searchEngineTypesTool.input.safeParse({ make: 'Lycoming' }).success).toBe(false);
    expect(searchEngineTypesTool.input.safeParse({ model: '' }).success).toBe(false);
    expect(searchEngineTypesTool.input.safeParse({ model: 'IO-520' }).success).toBe(true);
  });

  it('renders every field in format() for full, thrust-only, sparse, and empty results', () => {
    const empty = searchEngineTypesTool.format?.({ engineTypes: [] }) ?? [];
    expect(empty).toEqual([{ type: 'text', text: 'No matching engine types.' }]);

    const samplePayload = {
      engineTypes: [
        {
          code: '17032',
          make: 'CONT MOTOR',
          model: 'IO 520 SERIES',
          engineType: { code: '1', label: 'Reciprocating' },
          horsepower: 285,
          activeRegistrations: 9488,
        },
        {
          code: '13810',
          make: 'CFM INTL.',
          model: 'CFM56-5B3',
          engineType: { code: '5', label: 'Turbo-fan' },
          thrustLbs: 32000,
          activeRegistrations: 412,
        },
        {
          code: '99999',
          make: 'AMA/EXPR',
          model: 'UNKNOWN ENG',
          activeRegistrations: 0,
        },
        {
          code: '00001',
          activeRegistrations: 0,
        },
      ],
    };
    expect(() => searchEngineTypesTool.output.parse(samplePayload)).not.toThrow();

    const rendered = searchEngineTypesTool.format?.(samplePayload) ?? [];
    const text = rendered[0]?.type === 'text' ? rendered[0].text : '';

    expect(text).toContain('### CONT MOTOR IO 520 SERIES');
    expect(text).toContain('Code: 17032');
    expect(text).toContain('Type: Reciprocating (1)');
    expect(text).toContain('Horsepower: 285 hp');
    expect(text).toContain('Active registrations: 9488');

    expect(text).toContain('### CFM INTL. CFM56-5B3');
    expect(text).toContain('Code: 13810');
    expect(text).toContain('Type: Turbo-fan (5)');
    expect(text).toContain('Thrust: 32000 lb');
    expect(text).toContain('Active registrations: 412');

    expect(text).toContain('### AMA/EXPR UNKNOWN ENG');
    expect(text).toContain('Code: 99999 | Active registrations: 0');
    expect(text).toContain('### 00001\nCode: 00001 | Active registrations: 0');
    expect(text).not.toContain('Horsepower: 0');
    expect(text).not.toContain('Thrust: 0');
  });
});
