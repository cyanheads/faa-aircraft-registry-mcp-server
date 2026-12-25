/** @fileoverview Query behavior over a synthetic registry mirror. */

import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { openSqliteHandle, type SqliteHandle } from '@cyanheads/mcp-ts-core/mirror';
import { createMockContext, getEnrichment } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { searchCancellationsTool } from '@/mcp-server/tools/definitions/search-cancellations.tool.js';
import { searchRegistrationsTool } from '@/mcp-server/tools/definitions/search-registrations.tool.js';
import { CLASSIFICATION_RULE } from '@/services/registry/builder-classification.js';
import { STATUS_CODE } from '@/services/registry/decode.js';
import {
  DESIGNATOR_SPELLING_BUDGET,
  type FtsTermMatch,
  toFtsMatch,
} from '@/services/registry/normalize.js';
import { visibleManufacturer, visibleModel } from '@/services/registry/registry-search.js';
import {
  initRegistryService,
  RegistryService,
  resetRegistryService,
} from '@/services/registry/registry-service.js';
import { REGISTRY_GENERATION_TABLE } from '@/services/registry/schema.js';
import type { RegistrationSearchFilters } from '@/services/registry/types.js';
import {
  buildFixtureDb,
  markClassificationCurrent,
  tempDbPath,
} from '../fixtures/build-fixture-db.js';
import { capturePreparedQueries } from '../helpers/sqlite-plan.js';

const ctx = createMockContext();
const page = { limit: 25, offset: 0 };
const openService = (mirrorPath: string, redactOwnerPii: boolean) =>
  new RegistryService({
    mirrorPath,
    databaseUrl: 'https://example.invalid/unused.zip',
    redactOwnerPii,
  });

describe('registry queries', () => {
  let path: string;
  let service: RegistryService;

  beforeEach(async () => {
    path = tempDbPath();
    await buildFixtureDb(path);
    service = openService(path, true);
  });

  afterEach(async () => {
    await service.mirrorInstance.close();
  });

  it('keeps insertion-order registration paging and active precedence', async () => {
    const handle = await service.mirrorInstance.raw();
    handle.exec(`
      INSERT INTO dereg (n_number, serial_number, cancel_date) VALUES ('12345', 'OLD', '2026-01-01');
      INSERT INTO reserved (n_number, type_reservation_code) VALUES ('12345', 'HD');
    `);
    const first = await service.searchRegistrations({ state: 'WA', limit: 1, offset: 0 }, ctx);
    const second = await service.searchRegistrations({ state: 'WA', limit: 1, offset: 1 }, ctx);
    expect(first.items.map((item) => item.nNumber)).toEqual(['12345']);
    expect(second.items.map((item) => item.nNumber)).toEqual(['5RP']);
    expect(await service.getRegistrationStatus('N12345', ctx)).toMatchObject({
      recordType: 'active',
    });
  });

  it('checks RESERVED before same-date cancellations', async () => {
    const handle = await service.mirrorInstance.raw();
    handle.exec(`
      INSERT INTO dereg (n_number, cancel_date) VALUES ('777RZ', '2026-01-01');
      UPDATE reserved SET type_reservation_code = 'HD' WHERE n_number = '777RZ';
    `);
    expect(await service.getRegistrationStatus('N777RZ', ctx)).toMatchObject({
      recordType: 'reserved',
      typeReservation: { code: 'HD' },
      cancellations: [{ cancelDate: '2026-01-01' }],
    });
  });

  it('keeps latest deregistered fields and excludes registrant PII in both modes', async () => {
    const handle = await service.mirrorInstance.raw();
    handle.exec(`
      UPDATE aircraft_ref SET manufacturer_redacted = 1 WHERE code = '1234567';
      INSERT INTO dereg
        (n_number, serial_number, mfr_mdl_code, cancel_date, export_country, year_mfr, status_code, owner_name, street)
      VALUES ('404ER', 'LATEST', '1234567', '2026-02-03', 'CANADA', 2020, '99', 'PRIVATE BUILDER', '1 PRIVATE WAY');
    `);
    const hidden = await service.getRegistrationStatus('N404ER', ctx);
    expect(hidden).toMatchObject({
      recordType: 'deregistered',
      serialNumber: 'LATEST',
      manufacturerModelCode: '1234567',
      cancelDate: '2026-02-03',
      exportCountry: 'CANADA',
      yearManufactured: 2020,
      status: { code: '99' },
      model: 'MODEL X',
    });
    expect(hidden).not.toHaveProperty('make');
    expect(hidden.cancellations?.[0]).toEqual({
      serialNumber: 'LATEST',
      manufacturerModelCode: '1234567',
      cancelDate: '2026-02-03',
      exportCountry: 'CANADA',
      status: { code: '99' },
      model: 'MODEL X',
    });
    const open = openService(path, false);
    try {
      const status = await open.getRegistrationStatus('N404ER', ctx);
      expect(status).toMatchObject({
        make: 'SPARSE AERO',
        cancellations: [{ make: 'SPARSE AERO' }, {}],
      });
      expect(JSON.stringify(status)).not.toMatch(/PRIVATE BUILDER|PRIVATE WAY/);
    } finally {
      await open.mirrorInstance.close();
    }
  });

  it('returns complete ordered history even after a number is reassigned', async () => {
    const handle = await service.mirrorInstance.raw();
    handle.exec(`
      UPDATE aircraft_ref SET manufacturer_redacted = NULL WHERE code = '1234567';
      INSERT INTO dereg (n_number, serial_number, mfr_mdl_code, cancel_date, owner_name, street)
      VALUES ('12345', 'UNDATED', '7654321', NULL, 'PRIVATE BUILDER', '1 PRIVATE WAY'),
             ('12345', 'FIRST', '2072714', '2020-05-05', 'PRIVATE BUILDER', '1 PRIVATE WAY'),
             ('12345', 'SECOND', '1234567', '2020-05-05', 'PRIVATE BUILDER', '1 PRIVATE WAY'),
             ('12345', 'LATEST', '2072714', '2021-06-06', 'PRIVATE BUILDER', '1 PRIVATE WAY');
    `);
    const status = await service.getRegistrationStatus('N12345', ctx);
    expect(status).toMatchObject({ recordType: 'active' });
    expect(status.cancellations).toEqual([
      {
        serialNumber: 'LATEST',
        manufacturerModelCode: '2072714',
        cancelDate: '2021-06-06',
        make: 'CESSNA',
        model: '172S',
      },
      {
        serialNumber: 'FIRST',
        manufacturerModelCode: '2072714',
        cancelDate: '2020-05-05',
        make: 'CESSNA',
        model: '172S',
      },
      {
        serialNumber: 'SECOND',
        manufacturerModelCode: '1234567',
        cancelDate: '2020-05-05',
        model: 'MODEL X',
      },
      { serialNumber: 'UNDATED', manufacturerModelCode: '7654321' },
    ]);
  });

  it('filters flagged make tokens before counting and ignores hidden names when sorting', async () => {
    const handle = await service.mirrorInstance.raw();
    handle.exec(`
      UPDATE aircraft_ref SET manufacturer_redacted = 1, mfr = 'ZED PRIVATE' WHERE code = '1234567';
      UPDATE aircraft_ref_fts SET mfr = 'ZED PRIVATE' WHERE code = '1234567';
      INSERT INTO aircraft_ref (code, mfr, model, manufacturer_redacted) VALUES
        ('7654321', 'ALPHA PRIVATE', 'MODEL Z', 1),
        ('4567890', 'PUBLIC COMPANY', 'MODEL A', 0);
      INSERT INTO aircraft_ref_fts (code, mfr, model) VALUES
        ('7654321', 'ALPHA PRIVATE', 'MODEL Z'),
        ('4567890', 'PUBLIC COMPANY', 'MODEL A');
      UPDATE registration SET make = 'ZED PRIVATE', model = 'MODEL X', kit_mfr = 'PUBLIC KIT CO'
        WHERE n_number = '99SP';
    `);
    expect(await service.lookupRegistration('N99SP', ctx)).toMatchObject({
      kitManufacturer: 'PUBLIC KIT CO',
    });
    for (const text of ['zed', 'private model']) {
      expect((await service.searchAircraftTypes({ ...page, query: text }, ctx)).totalCount).toBe(0);
      expect(
        (await service.searchRegistrations({ ...page, makeModel: text }, ctx)).totalCount,
      ).toBe(0);
    }
    const summary = await service.searchRegistrations({ ...page, makeModel: 'mode' }, ctx);
    expect(summary.items.map(({ nNumber, make }) => [nNumber, make])).toEqual([
      ['99SP', undefined],
    ]);
    const filters = { query: 'mode', limit: 1 };
    const first = await service.searchAircraftTypes({ ...filters, offset: 0 }, ctx);
    const second = await service.searchAircraftTypes({ ...filters, offset: 1 }, ctx);
    const last = await service.searchAircraftTypes({ ...filters, offset: 2 }, ctx);
    const pastEnd = await service.searchAircraftTypes({ ...filters, offset: 3 }, ctx);
    expect([first, second, last, pastEnd].map(({ totalCount }) => totalCount)).toEqual([
      3, 3, 3, 3,
    ]);
    expect(
      [first, second, last].flatMap(({ items }) =>
        items.map(({ code, manufacturer }) => [code, manufacturer]),
      ),
    ).toEqual([
      ['4567890', 'PUBLIC COMPANY'],
      ['1234567', undefined],
      ['7654321', undefined],
    ]);
    expect(pastEnd).toMatchObject({ items: [], truncated: false });
  });

  /**
   * A browse under redaction lists every named manufacturer before any withheld
   * one; within the withheld group only model and code order, so a hidden name
   * cannot move a row. The offset walk reproduces the single-call order.
   */
  it('lists named manufacturers before withheld ones across page boundaries', async () => {
    const handle = await service.mirrorInstance.raw();
    handle.exec(`
      INSERT INTO aircraft_ref (code, mfr, model, aircraft_type_code, manufacturer_redacted) VALUES
        ('0590001', 'AARDVARK HOMEBUILDER', '#1 BUSH', '4', 1),
        ('0590002', 'ZULU HOMEBUILDER', '#1 BUSH', '4', 1),
        ('0590003', 'MIDDLE HOMEBUILDER', 'ZEPHYR', '4', 1),
        ('0590004', 'ZENITH PUBLIC', 'AAA', '4', 0);
    `);
    const filters = { aircraftType: '4', limit: 3 };
    const whole = await service.searchAircraftTypes({ ...filters, limit: 25, offset: 0 }, ctx);
    const order = whole.items.map(({ code, manufacturer }) => [code, manufacturer]);
    expect(order).toEqual([
      ['2072714', 'CESSNA'],
      ['2072715', 'CESSNA'],
      ['2072716', 'CESSNA'],
      ['0590004', 'ZENITH PUBLIC'],
      ['0590001', undefined],
      ['0590002', undefined],
      ['0590003', undefined],
    ]);
    const walked: string[] = [];
    for (let offset = 0; offset < whole.totalCount; offset += filters.limit) {
      const page = await service.searchAircraftTypes({ ...filters, offset }, ctx);
      expect(page.totalCount).toBe(7);
      expect(page.truncated).toBe(offset + filters.limit < 7);
      walked.push(...page.items.map(({ code }) => code));
    }
    expect(walked).toEqual(order.map(([code]) => code));

    const open = openService(path, false);
    try {
      const unredacted = await open.searchAircraftTypes({ ...filters, limit: 25, offset: 0 }, ctx);
      expect(unredacted.items.map(({ code }) => code)).toEqual([
        '0590001',
        '2072714',
        '2072715',
        '2072716',
        '0590003',
        '0590004',
        '0590002',
      ]);
    } finally {
      await open.mirrorInstance.close();
    }
  });

  it('hides unresolved legacy builder names and matching kit aliases', async () => {
    const handle = await service.mirrorInstance.raw();
    handle.exec(`
      UPDATE aircraft_ref SET manufacturer_redacted = NULL WHERE code = '1234567';
      UPDATE registration SET make = 'SPARSE AERO', model = 'MODEL X', kit_mfr = 'sparse aero'
      WHERE n_number = '99SP';
    `);
    const record = await service.lookupRegistration('N99SP', ctx);
    expect(record?.make).toBeUndefined();
    expect(record?.kitManufacturer).toBeUndefined();
    expect((await service.getAircraftType('1234567', ctx))?.manufacturer).toBeUndefined();
    expect(
      (await service.searchRegistrations({ ...page, makeModel: 'SPARSE' }, ctx)).totalCount,
    ).toBe(0);
    expect((await service.searchAircraftTypes({ ...page, query: 'SPARSE' }, ctx)).totalCount).toBe(
      0,
    );
    expect(
      (await service.searchRegistrations({ ...page, makeModel: 'MODEL' }, ctx)).items,
    ).toMatchObject([{ nNumber: '99SP', model: 'MODEL X' }]);
    expect(
      (await service.searchRegistrations({ ...page, manufacturerModelCode: '1234567' }, ctx)).items,
    ).toMatchObject([{ nNumber: '99SP', model: 'MODEL X' }]);
  });

  it('keeps owner terms whole-token when combining owner and make filters', async () => {
    const handle = await service.mirrorInstance.raw();
    handle.exec(`
      UPDATE registration SET owner_name = 'SMITHSON' WHERE n_number = '12345';
      UPDATE registration SET owner_name = 'SMITH' WHERE n_number = '5RP';
    `);
    const open = openService(path, false);
    try {
      const result = await open.searchRegistrations(
        { ...page, ownerName: 'SMITH', makeModel: 'cess 172' },
        ctx,
      );
      expect(result.items.map(({ nNumber }) => nNumber)).toEqual(['5RP']);
    } finally {
      await open.mirrorInstance.close();
    }
  });

  it('matches make and model prefixes together in both searches', async () => {
    const handle = await service.mirrorInstance.raw();
    handle.exec(`
      INSERT INTO aircraft_ref (code, mfr, model, builder_cert_code) VALUES
        ('2072717', 'CESSNA', '172', '0'),
        ('2072718', 'CESSNA', '172RG', '0');
      INSERT INTO aircraft_ref_fts (code, mfr, model) VALUES
        ('2072717', 'CESSNA', '172'),
        ('2072718', 'CESSNA', '172RG');
      INSERT INTO registration (n_number, mfr_mdl_code, make, model, state) VALUES
        ('1A', '2072717', 'CESSNA', '172', 'WA'),
        ('2A', '2072718', 'CESSNA', '172RG', 'WA'),
        ('3A', '2072718', 'CESSNA', '172RG', 'OR');
    `);
    expect(
      (
        await service.searchRegistrations({ ...page, makeModel: 'cess 172', state: 'WA' }, ctx)
      ).items.map(({ nNumber }) => nNumber),
    ).toEqual(['12345', '5RP', '1A', '2A']);
    expect(
      (await service.searchAircraftTypes({ ...page, query: 'cess 172' }, ctx)).items.map(
        (item) => item.code,
      ),
    ).toEqual(['2072717', '2072718', '2072714', '2072715']);
  });

  it('keeps an invalid FTS string a validation error after moving to raw SQL', async () => {
    const error = { code: JsonRpcErrorCode.ValidationError, data: { field: 'match' } };
    await expect(
      service.searchRegistrations({ ...page, makeModel: 'ce\0ss' }, ctx),
    ).rejects.toMatchObject(error);
    await expect(
      service.searchAircraftTypes({ ...page, query: 'ce\0ss' }, ctx),
    ).rejects.toMatchObject(error);
  });

  it('matches exact serials without dropping zeros, punctuation or spaces', async () => {
    const handle = await service.mirrorInstance.raw();
    handle.exec(`
      UPDATE registration SET serial_number = '001-a B' WHERE n_number IN ('12345', '105HH');
      UPDATE registration SET serial_number = '001-aB' WHERE n_number = '5RP';
    `);
    const filter = { limit: 1, offset: 0, serialNumber: ' 001-A b ' };
    expect(await service.searchRegistrations(filter, ctx)).toMatchObject({
      cap: 1,
      totalCount: 2,
      truncated: true,
      items: [{ nNumber: '12345', serialNumber: '001-a B' }],
    });
    expect(await service.searchRegistrations({ ...filter, offset: 1 }, ctx)).toMatchObject({
      cap: 1,
      totalCount: 2,
      truncated: false,
      items: [{ nNumber: '105HH', serialNumber: '001-a B' }],
    });
    expect(await service.searchRegistrations({ ...filter, offset: 2 }, ctx)).toMatchObject({
      cap: 1,
      totalCount: 2,
      truncated: false,
      items: [],
    });
    expect(
      (await service.searchRegistrations({ ...filter, manufacturerModelCode: '2072714' }, ctx))
        .totalCount,
    ).toBe(1);
    expect(
      (await service.searchRegistrations({ ...filter, serialNumber: '001-a' }, ctx)).totalCount,
    ).toBe(0);
    expect(
      (await service.searchRegistrations({ ...filter, serialNumber: '1-a B' }, ctx)).totalCount,
    ).toBe(0);
  });

  it('returns class-specific operations and per-engine ratings', async () => {
    const handle = await service.mirrorInstance.raw();
    handle.exec(`
      UPDATE registration SET airworthiness_class_code = '4', approved_operations_raw = '9A9C34'
      WHERE n_number = '12345';
      UPDATE registration SET airworthiness_class_code = '6', approved_operations_raw = '131',
        eng_mfr_mdl_code = '99999' WHERE n_number = '5RP';
      INSERT INTO engine_ref (code, horsepower, thrust) VALUES ('99999', 0, 1200);
    `);
    expect(await service.lookupRegistration('N12345', ctx)).toMatchObject({
      engineHorsepower: 180,
      approvedOperationsRaw: '9A9C34',
      approvedOperations: [
        { code: '9A', label: 'Unmanned Aircraft - Research and Development' },
        { code: '9C', label: 'Unmanned Aircraft - Crew Training' },
        { code: '3', label: 'Exhibition' },
        { code: '4', label: 'Racing' },
      ],
    });
    const thrust = await service.lookupRegistration('N5RP', ctx);
    expect(thrust).toMatchObject({
      engineThrustLbs: 1200,
      approvedOperations: [
        { code: '1', label: 'Standard' },
        { code: '3', label: 'Restricted' },
        { code: '1', label: 'Agriculture and Pest Control' },
      ],
    });
    expect(thrust?.engineHorsepower).toBeUndefined();
    const sparse = await service.lookupRegistration('N99SP', ctx);
    expect(sparse).not.toHaveProperty('engineHorsepower');
    expect(sparse).not.toHaveProperty('engineThrustLbs');
    expect(sparse).not.toHaveProperty('approvedOperations');
  });

  it('pins results and date while another connection publishes a new generation', async () => {
    const writer = await openSqliteHandle(path, { busyTimeoutMs: 5000 });
    try {
      writer.exec(`
        INSERT INTO ${REGISTRY_GENERATION_TABLE} (id, owner, generation, loading, data_as_of)
        VALUES (1, 'fixture', 1, 0, '2026-11-09');
      `);
      const replace = {
        ...ctx,
        log: {
          ...ctx.log,
          debug() {
            writer.transaction(() => {
              writer.exec(`
                UPDATE registration SET state = 'OR' WHERE n_number = '12345';
                UPDATE ${REGISTRY_GENERATION_TABLE} SET generation = 2, data_as_of = '2026-11-10';
              `);
            }, 'immediate');
          },
        },
      };
      const dates: (string | undefined)[] = [];
      const old = await service.searchRegistrations(
        { ...page, state: 'WA' },
        replace,
        (snapshot) => {
          dates.push(snapshot.dataAsOf);
        },
      );
      const updated = await service.searchRegistrations(
        { ...page, state: 'WA' },
        ctx,
        (snapshot) => {
          dates.push(snapshot.dataAsOf);
        },
      );
      expect(dates).toEqual(['2026-11-09', '2026-11-10']);
      expect(old.totalCount).toBe(2);
      expect(old.items.map(({ nNumber }) => nNumber)).toEqual(['12345', '5RP']);
      expect(updated.totalCount).toBe(1);
      expect(updated.items.map(({ nNumber }) => nNumber)).toEqual(['5RP']);
    } finally {
      writer.close();
    }
  });
});

/**
 * Engine code, airworthiness class and manufacture-year filters. Fixture rows:
 * N12345 (engine 41514, class 1, 2008, WA) and N5RP (41514, class 1, 2015, WA);
 * N99SP stores a NULL year and N105HH the FAA's blank 0. Each test gives those
 * two a leading-zero engine code and class 4.
 */
describe('registration engine, airworthiness and year filters', () => {
  let service: RegistryService;

  beforeEach(async () => {
    const path = tempDbPath();
    await buildFixtureDb(path);
    service = openService(path, true);
    const handle = await service.mirrorInstance.raw();
    handle.exec(`
      UPDATE registration SET eng_mfr_mdl_code = '01234', airworthiness_class_code = '4'
      WHERE n_number IN ('99SP', '105HH');
    `);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await service.mirrorInstance.close();
  });

  type Filters = Omit<RegistrationSearchFilters, 'limit' | 'offset'>;
  const search = (filters: Filters, limit = 25, offset = 0) =>
    service.searchRegistrations({ ...filters, limit, offset }, ctx);
  const numbers = async (filters: Filters) =>
    (await search(filters)).items.map(({ nNumber }) => nNumber);
  const invalid = (reason: string) => ({
    code: JsonRpcErrorCode.ValidationError,
    data: { reason },
  });

  it('matches an exact engine code, keeping leading zeros and trimming padding', async () => {
    expect(await numbers({ engineManufacturerModelCode: ' 41514 ' })).toEqual(['12345', '5RP']);
    expect(await numbers({ engineManufacturerModelCode: '01234' })).toEqual(['99SP', '105HH']);
    expect(await numbers({ engineManufacturerModelCode: '17026' })).toEqual([]);
    expect(await numbers({ engineManufacturerModelCode: ' ', state: 'WA' })).toEqual([
      '12345',
      '5RP',
    ]);
  });

  it.each(['1702', 'O-320', 'IO520', '170260', '1702A'])(
    'rejects engine code %j alongside a valid filter',
    async (engineManufacturerModelCode) => {
      await expect(search({ engineManufacturerModelCode, state: 'WA' })).rejects.toMatchObject(
        invalid('invalid_engine_code'),
      );
    },
  );

  it('matches an exact airworthiness class alone and beside a state', async () => {
    expect(await numbers({ airworthinessClass: ' 4 ' })).toEqual(['99SP', '105HH']);
    expect(await numbers({ airworthinessClass: '1', state: ' wa ' })).toEqual(['12345', '5RP']);
    expect(await numbers({ airworthinessClass: '9' })).toEqual([]);
    expect(await numbers({ airworthinessClass: '', state: 'WA' })).toEqual(['12345', '5RP']);
  });

  it.each(['0', 'X', '10', '4E'])(
    'rejects airworthiness class %j alongside a valid filter',
    async (airworthinessClass) => {
      await expect(search({ airworthinessClass, state: 'WA' })).rejects.toMatchObject(
        invalid('invalid_airworthiness_class'),
      );
    },
  );

  it('bounds the manufacture year inclusively and never matches a blank year', async () => {
    expect(await numbers({ yearManufacturedMin: 2008, yearManufacturedMax: 2015 })).toEqual([
      '12345',
      '5RP',
    ]);
    expect(await numbers({ yearManufacturedMin: 2008, yearManufacturedMax: 2008 })).toEqual([
      '12345',
    ]);
    expect(await numbers({ yearManufacturedMin: 2015, yearManufacturedMax: 2015 })).toEqual([
      '5RP',
    ]);
    expect(await numbers({ yearManufacturedMin: 2009 })).toEqual(['5RP']);
    expect(await numbers({ yearManufacturedMin: 1000 })).toEqual(['12345', '5RP']);
    // Max-only: neither N105HH's stored 0 nor N99SP's NULL is a year.
    expect(await numbers({ yearManufacturedMax: 2010 })).toEqual(['12345']);
    expect(await numbers({ yearManufacturedMax: 9999 })).toEqual(['12345', '5RP']);
    expect(await numbers({ yearManufacturedMax: 2007 })).toEqual([]);
  });

  it('rejects a minimum year after the maximum', async () => {
    await expect(
      search({ yearManufacturedMin: 2015, yearManufacturedMax: 2008 }),
    ).rejects.toMatchObject(invalid('invalid_year_range'));
  });

  it('agrees on totals and page boundaries with the rows, alone and beside a make/model term', async () => {
    // A make/model term counts against the reference join; the others count the bare table.
    for (const filters of [
      { engineManufacturerModelCode: '41514' },
      { airworthinessClass: '4' },
      { yearManufacturedMin: 2000 },
      { yearManufacturedMax: 2020 },
      { engineManufacturerModelCode: '41514', makeModel: 'cessna' },
      { airworthinessClass: '4', makeModel: 'uh' },
      { yearManufacturedMax: 2010, makeModel: 'cessna' },
      { yearManufacturedMin: 2008, yearManufacturedMax: 2015, makeModel: '172' },
    ] satisfies Filters[]) {
      const whole = await search(filters);
      expect(whole.totalCount, JSON.stringify(filters)).toBeGreaterThan(0);
      expect(whole.totalCount, JSON.stringify(filters)).toBe(whole.items.length);
      const walked: string[] = [];
      for (let offset = 0; offset <= whole.totalCount; offset++) {
        const one = await search(filters, 1, offset);
        expect(one.totalCount).toBe(whole.totalCount);
        expect(one.truncated).toBe(offset + 1 < whole.totalCount);
        walked.push(...one.items.map(({ nNumber }) => nNumber));
      }
      expect(walked).toEqual(whole.items.map(({ nNumber }) => nNumber));
    }
    expect(
      await numbers({ yearManufacturedMax: 2010, makeModel: 'cessna' }),
      'combined filters narrow each other',
    ).toEqual(['12345']);
  });

  it('summarizes the engine code and airworthiness class only where the FAA stored them', async () => {
    const handle = await service.mirrorInstance.raw();
    handle.exec(`
      UPDATE registration SET airworthiness_class_code = '0' WHERE n_number = '105HH';
      UPDATE registration SET eng_mfr_mdl_code = NULL, airworthiness_class_code = NULL
      WHERE n_number = '99SP';
    `);
    const only = async (modeSCode: string) => (await search({ modeSCode })).items[0];
    expect(await only('A4E2D9')).toMatchObject({
      engineManufacturerModelCode: '41514',
      airworthinessClass: { code: '1', label: 'Standard' },
    });
    // The FAA's undocumented class 0 is reported as stored, with no invented label.
    const undocumented = await only('105ACE');
    expect(undocumented?.engineManufacturerModelCode).toBe('01234');
    expect(undocumented?.airworthinessClass).toEqual({ code: '0' });
    await expect(search({ airworthinessClass: '0' })).rejects.toMatchObject(
      invalid('invalid_airworthiness_class'),
    );
    const sparse = await only('99FACE');
    expect(sparse).not.toHaveProperty('engineManufacturerModelCode');
    expect(sparse).not.toHaveProperty('airworthinessClass');
  });

  it('serves each filter alone from its own index in the statements the search issues', async () => {
    const handle = await service.mirrorInstance.raw();
    const { issued, plan } = capturePreparedQueries(handle, (sql) =>
      sql.includes('FROM registration AS r'),
    );
    for (const [filters, index] of [
      [{ engineManufacturerModelCode: '41514' }, 'registration_eng_mfr_mdl_code_idx'],
      [{ airworthinessClass: '4' }, 'registration_airworthiness_class_code_idx'],
      [{ yearManufacturedMin: 2000, yearManufacturedMax: 2020 }, 'registration_year_mfr_idx'],
      [{ yearManufacturedMax: 2020 }, 'registration_year_mfr_idx'],
    ] as const) {
      issued.length = 0;
      await search(filters);
      // One count and one page statement per call.
      expect(issued.map(({ sql }) => sql.startsWith('SELECT count(*)'))).toEqual([true, false]);
      for (const stmt of issued) {
        expect(plan(stmt), stmt.sql).toContain(index);
      }
    }
  });
});

const MAKE_MODEL = ['make', 'model'] as const;
const OWNER = ['owner_name', 'other_names'] as const;
const designator = (input: string) => toFtsMatch(input, MAKE_MODEL, 'designator');
const whole = (input: string) => toFtsMatch(input, OWNER, 'whole');

describe('toFtsMatch terms', () => {
  it('keeps the expression for terms with no boundary or more than four, and for owner names', () => {
    expect(designator('cessna 172')).toBe(
      '{make model} : (("cessna"* AND "172"*) OR ("cessna172"*))',
    );
    expect(designator(' "skyhawk" ')).toBe('{make model} : ("skyhawk"*)');
    expect(designator('A1B2C3')).toBe('{make model} : ("A1B2C3"*)');
    expect(designator('DC-3A-S1C3G')).toBe('{make model} : ("DC-3A-S1C3G"*)');
    expect(designator('"""')).toBeUndefined();
    expect(whole('JOHN Q PUBLIC')).toBe('{owner_name other_names} : ("JOHN" AND "Q" AND "PUBLIC")');
    expect(whole('SMITH-JONES PA28')).toBe('{owner_name other_names} : ("SMITH-JONES" AND "PA28")');
  });

  it('matches every join/split spelling of a designator, the term as typed first', () => {
    expect(designator('PA28')).toBe('{make model} : (("PA28"* OR "PA 28"*))');
    expect(designator('PA-32R')).toBe(
      '{make model} : (("PA-32R"* OR "PA32R"* OR "PA32 R"* OR "PA 32 R"*))',
    );
    expect(designator('-PA28-')).toBe('{make model} : (("-PA28-"* OR "PA 28"*))');
    expect(designator('piper PA-28-181')).toBe(
      '{make model} : (("piper"* AND ("PA-28-181"* OR "PA28181"* OR "PA28 181"* OR "PA 28181"*)) OR ("piperPA-28-181"*))',
    );
    const fourBoundaries = designator('PA-32R-301T')?.match(/"[^"]*"\*/g);
    expect(fourBoundaries).toHaveLength(16);
    expect(fourBoundaries?.[0]).toBe('"PA-32R-301T"*');
    expect(fourBoundaries).toEqual(
      expect.arrayContaining(['"PA32R301T"*', '"PA 32 R 301 T"*', '"PA32R 301T"*']),
    );
    // The spelling that splits where the typed term does is the typed term itself.
    expect(fourBoundaries).not.toContain('"PA 32R 301T"*');
  });

  it('drops terms with no letter or digit in both modes', () => {
    expect(designator('cessna - 172')).toBe(
      '{make model} : (("cessna"* AND "172"*) OR ("cessna172"*))',
    );
    for (const input of ['-', '- – / ..', '" - "']) {
      expect(designator(input), input).toBeUndefined();
      expect(whole(input), input).toBeUndefined();
    }
    expect(whole('JOHNSON & JOHNSON')).toBe('{owner_name other_names} : ("JOHNSON")');
  });

  it('matches a repeated term once, a designator in any of its spellings', () => {
    expect(designator('cessna CESSNA Cessna')).toBe(
      '{make model} : (("cessna"*) OR ("cessnaCESSNA"*))',
    );
    expect(designator('UH-1H uh1h UH_1-H')).toBe(
      '{make model} : ((("UH-1H"* OR "UH1H"* OR "UH1 H"* OR "UH 1 H"*)) OR ("UH-1Huh1h"*) OR ("uh1hUH_1-H"*))',
    );
    expect(whole('SMITH smith')).toBe('{owner_name other_names} : ("SMITH")');
  });

  /** The budget bounds how many spellings one search adds; a term past it builds today's phrase. */
  it('stops adding spellings at the budget, counted after repeats are dropped', () => {
    const terms = Array.from({ length: DESIGNATOR_SPELLING_BUDGET + 2 }, (_, i) => `x${i + 1}`);
    const groups = designator(terms.join(' '))?.slice('{make model} : ('.length, -1).split(' AND ');
    expect(groups).toHaveLength(terms.length);
    terms.forEach((term, i) => {
      expect(groups?.[i]).toBe(
        i < DESIGNATOR_SPELLING_BUDGET ? `("${term}"* OR "x ${i + 1}"*)` : `"${term}"*`,
      );
    });
    // A term whose spellings exceed what remains matches as typed; a later one that fits still expands.
    const filler = terms.slice(0, DESIGNATOR_SPELLING_BUDGET - 10);
    const tail = designator([...filler, 'PA-32R-301T', 'y1'].join(' '))?.split(' AND ');
    expect(tail?.at(-2)).toBe('"PA-32R-301T"*');
    expect(tail?.at(-1)).toBe('("y1"* OR "y 1"*))');
    // x1 uses 1 of budget (2 phrases), PA-32R-301T uses 15 (16 phrases), leaving 4 budget for the adjacent join x1PA-32R-301T (1 phrase).
    const repeated = designator(`${'x1 '.repeat(50)}PA-32R-301T`);
    expect(repeated?.match(/"[^"]*"\*/g)).toHaveLength(2 + 16 + 1);
  });

  it('keeps rejecting a null character', () => {
    expect(() => designator('pa\u000028')).toThrow(/null character/);
    expect(() => whole('sm\u0000ith')).toThrow(/null character/);
  });

  /**
   * Random text from FTS5 syntax, separators, quotes, non-ASCII letters, combining
   * marks and code points the tokenizer and JS classify differently. Every output
   * must parse as a MATCH (alone and under the redaction rescope) and contain only
   * quoted alternatives, each term's typed form first.
   */
  it('builds only parseable, fully quoted expressions from arbitrary text', async () => {
    const handle = await openSqliteHandle(tempDbPath());
    try {
      handle.exec(`
        CREATE VIRTUAL TABLE fz USING fts5(owner_name, make, model, other_names, city,
          tokenize = 'unicode61 remove_diacritics 2');
        INSERT INTO fz VALUES ('JOHN Q PUBLIC', 'PIPER', 'PA-28-181', NULL, 'SEATTLE'),
          ('PA28 FLYERS LLC', 'CESSNA', '172S', 'JANE ROE', 'TACOMA');
      `);
      const count = handle.prepare<{ n: number }>('SELECT count(*) AS n FROM fz WHERE fz MATCH ?');
      // The last line: NBSP, é, a New Tai Lue vowel sign, an unassigned and a private-use point.
      const pieces = [
        ...'PA 28 R 1 a Z 0 172S - _ . / " "" * : ^ { } ( ) + , & NEAR AND OR NOT'.split(' '),
        ...[' ', '  ', '\t', '\n', "'", 'ß', 'Ω', '中', `e${String.fromCodePoint(0x301)}`],
        ...[0xa0, 0xe9, 0x19b0, 0x378, 0xe000].map((point) => String.fromCodePoint(point)),
      ];
      let seed = 0x35;
      const next = () => {
        seed = (seed + 0x6d2b79f5) | 0;
        let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
      };
      const phrase = '"[^"]*[\\p{L}\\p{N}\\p{Co}][^"]*"';
      const termExpr = `(?:${phrase}\\*|\\(${phrase}\\*(?: OR ${phrase}\\*)+\\))`;
      const branchExpr = `\\(${termExpr}(?: AND ${termExpr})*\\)`;
      const shape = {
        designator: new RegExp(
          `^\\{make model\\} : (?:${branchExpr}|\\(${branchExpr}(?: OR ${branchExpr})+\\))$`,
          'u',
        ),
        whole: new RegExp(
          `^\\{owner_name other_names\\} : \\(${phrase}(?: AND ${phrase})*\\)$`,
          'u',
        ),
      };
      const tokenChar = /[\p{L}\p{N}\p{Co}]/u;
      const trimLeftNonToken = (s: string) => s.replace(/^[^\p{L}\p{N}\p{Co}]+/u, '');
      const trimRightNonToken = (s: string) => s.replace(/[^\p{L}\p{N}\p{Co}]+$/u, '');
      // A generated spelling can hold the word AND, so terms are found by their quoted phrases.
      const quotedTerms = /\("[^"]*"\*(?: OR "[^"]*"\*)+\)|"[^"]*"\*?/g;
      let built = 0;
      for (let i = 0; i < 600; i++) {
        const input = Array.from(
          { length: Math.floor(next() * 12) },
          () => pieces[Math.floor(next() * pieces.length)],
        ).join('');
        const rawTokens = input
          .trim()
          .split(/\s+/)
          .map((term) => term.replace(/"/g, ''));
        const typed = new Set(rawTokens);
        const usable = rawTokens.filter((term) => tokenChar.test(term));
        const allowedDesignator = new Set(typed);
        for (let j = 0; j < usable.length - 1; j++) {
          allowedDesignator.add(
            trimRightNonToken(usable[j] as string) + trimLeftNonToken(usable[j + 1] as string),
          );
        }
        for (const mode of ['designator', 'whole'] as const satisfies FtsTermMatch[]) {
          const expression = toFtsMatch(input, mode === 'whole' ? OWNER : MAKE_MODEL, mode);
          if (!expression) continue;
          built++;
          expect(expression, JSON.stringify(input)).toMatch(shape[mode]);
          const allowed = mode === 'designator' ? allowedDesignator : typed;
          for (const term of expression.match(quotedTerms) ?? []) {
            const first = /"([^"]*)"/.exec(term)?.[1];
            expect(allowed.has(first ?? ''), `${JSON.stringify(input)} → ${term}`).toBe(true);
          }
          expect(() => count.get(expression), JSON.stringify(input)).not.toThrow();
          expect(() => count.get(`model : (${expression})`), JSON.stringify(input)).not.toThrow();
        }
      }
      expect(built).toBeGreaterThan(600);
    } finally {
      handle.close();
    }
  });
});

/**
 * Linear-time scan of caller-sized text in both modes. CPU time of this thread,
 * least of several measurements, with the 5k baseline re-timed beside each larger
 * size; the input doubles and each size is checked before the next is built.
 */
describe('toFtsMatch scan cost', () => {
  const cpuMs = () => {
    const { user, system } = process.threadCpuUsage();
    return (user + system) / 1000;
  };
  /** Least per-call CPU ms; a small input runs in a batch so its time is above the timer's resolution. */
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

  it.each([
    ['one long line', 'designator', (n: number) => `${'§1 x'.repeat(n / 4)}\ny`],
    ['one long line', 'whole', (n: number) => `${'§1 x'.repeat(n / 4)}\ny`],
    ['breaks throughout', 'designator', (n: number) => '  \r\n'.repeat(n / 4)],
    ['breaks throughout', 'whole', (n: number) => '  \r\n'.repeat(n / 4)],
    ['a digit run', 'designator', (n: number) => '1'.repeat(n)],
    ['a separator run', 'designator', (n: number) => '-'.repeat(n)],
    ['a separator run', 'whole', (n: number) => '-'.repeat(n)],
    [
      'distinct designators',
      'designator',
      (n: number) =>
        Array.from({ length: n / 4 }, (_, i) => `PA-${i}`)
          .join(' ')
          .slice(0, n),
    ],
  ] as const)('scans %s in %s mode in linear time', { timeout: 0 }, (_, mode, make) => {
    const columns = mode === 'whole' ? OWNER : MAKE_MODEL;
    const small = make(base);
    for (let size = base * 2; size <= base * 64; size *= 2) {
      const input = make(size);
      let growth = Number.POSITIVE_INFINITY;
      let perCall = Number.POSITIVE_INFINITY;
      for (let pair = 0; pair < 3; pair++) {
        const baseline = leastPerCall(() => toFtsMatch(small, columns, mode));
        const large = leastPerCall(() => toFtsMatch(input, columns, mode));
        perCall = Math.min(perCall, large);
        growth = Math.min(growth, large / baseline);
      }
      expect(growth, `${size} characters`).toBeLessThan((size / base) * 4);
      expect(perCall, `${size} characters, CPU ms`).toBeLessThan(size / 1000);
    }
  });
});

/**
 * Both searches over designator rows inserted per test. Codes 71010xx are public
 * manufacturers; 0560008 is a builder withheld by redaction, beside a public
 * 0560009 with the same model.
 */
describe('designator spellings in both searches', () => {
  let path: string;
  let service: RegistryService;

  beforeEach(async () => {
    path = tempDbPath();
    await buildFixtureDb(path);
    service = openService(path, true);
    const handle = await service.mirrorInstance.raw();
    markClassificationCurrent(handle);
    handle.exec(`
      INSERT INTO aircraft_ref
        (code, mfr, model, builder_cert_code, manufacturer_redacted, model_redacted) VALUES
        ('7101001', 'PIPER', 'PA-28-181', '0', 0, 0),
        ('7101002', 'PIPER', 'PA-28R-201', '0', 0, 0),
        ('7101003', 'PIPER', 'PA-32R-301', '0', 0, 0),
        ('7101004', 'CIRRUS', 'SR22', '0', 0, 0),
        ('7101005', 'CIRRUS', 'SR-22', '0', 0, 0),
        ('7101006', 'ROBINSON', 'R44 II', '0', 0, 0),
        ('7101007', 'DE HAVILLAND', 'DHC-6-300', '0', 0, 0),
        ('7101008', 'BELL', 'UH-1H', '0', 0, 0),
        ('7101009', 'BELL', 'UH-1B', '0', 0, 0),
        ('7101010', 'VOUGHT', 'F4U-1', '0', 0, 0),
        ('7101011', 'VOUGHT', 'F4U-1D', '0', 0, 0),
        ('0560008', 'JOHN SMITH', 'RV-8', '1', 1, 0),
        ('0560009', 'VANS AIRCRAFT', 'RV-8', '1', 0, 0);
      INSERT INTO aircraft_ref_fts (code, mfr, model) SELECT code, mfr, model FROM aircraft_ref
        WHERE code GLOB '71010*' OR code GLOB '056000*';
      INSERT INTO registration (n_number, mfr_mdl_code, make, model, owner_name) VALUES
        ('D01', '7101001', 'PIPER', 'PA-28-181', 'PA28 FLYERS LLC'),
        ('D02', '7101002', 'PIPER', 'PA-28R-201', 'SMITHSON AVIATION'),
        ('D03', '7101003', 'PIPER', 'PA-32R-301', 'JOHNSON & JOHNSON INC'),
        ('D04', '7101004', 'CIRRUS', 'SR22', NULL),
        ('D05', '7101005', 'CIRRUS', 'SR-22', NULL),
        ('D06', '7101006', 'ROBINSON', 'R44 II', 'SMITH FAMILY TRUST'),
        ('D07', '7101007', 'DE HAVILLAND', 'DHC-6-300', NULL),
        ('D08', '7101008', 'BELL', 'UH-1H', NULL),
        ('D09', '7101009', 'BELL', 'UH-1B', NULL),
        ('D10', '7101010', 'VOUGHT', 'F4U-1', NULL),
        ('D11', '7101011', 'VOUGHT', 'F4U-1D', NULL),
        ('V08', '0560008', 'JOHN SMITH', 'RV-8', NULL),
        ('V09', '0560009', 'VANS AIRCRAFT', 'RV-8', NULL);
    `);
  });

  afterEach(async () => {
    await service.mirrorInstance.close();
  });

  const registrations = async (makeModel: string, on = service) =>
    (await on.searchRegistrations({ ...page, makeModel }, ctx)).items.map(({ nNumber }) => nNumber);
  const types = async (query: string) =>
    (await service.searchAircraftTypes({ ...page, query }, ctx)).items.map(({ code }) => code);
  const unredacted = () => openService(path, false);

  it.each([
    ['PA28', 'PA-28', ['D01', 'D02'], ['7101001', '7101002']],
    ['PA32R', 'PA-32R', ['D03'], ['7101003']],
    ['PA28-181', 'PA-28-181', ['D01'], ['7101001']],
    ['SR-22', 'SR22', ['D04', 'D05'], ['7101005', '7101004']],
    ['R-44', 'R44', ['D06'], ['7101006']],
    ['DHC6', 'DHC-6', ['D07'], ['7101007']],
  ])('matches %s and %s to the same rows in both searches', async (one, other, rows, codes) => {
    expect(await registrations(one)).toEqual(rows);
    expect(await registrations(other)).toEqual(rows);
    expect(await types(one)).toEqual(codes);
    expect(await types(other)).toEqual(codes);
  });

  it('keeps every row a term matched as typed', async () => {
    expect(await registrations('UH-1H')).toEqual(['D08']);
    expect(await registrations('PA-32R')).toEqual(['D03']);
    expect(await registrations('F4U-1')).toEqual(['D10', 'D11']);
    expect(await types('UH-1H')).toEqual(['7101008']);
    expect(await types('F4U-1')).toEqual(['7101010', '7101011']);
  });

  it('ignores a separator-only term and returns an empty page for no usable term', async () => {
    expect(await registrations('cessna - 172')).toEqual(['12345', '5RP']);
    expect(await registrations('cessna - 172')).toEqual(await registrations('cessna 172'));
    expect(await types('cessna - 172')).toEqual(await types('cessna 172'));
    for (const text of ['-', '"""', '- /']) {
      expect(await service.searchRegistrations({ ...page, makeModel: text }, ctx)).toMatchObject({
        totalCount: 0,
        items: [],
        truncated: false,
      });
      expect(await service.searchAircraftTypes({ ...page, query: text }, ctx)).toMatchObject({
        totalCount: 0,
        items: [],
      });
    }
  });

  it('never matches a withheld builder name through an expanded designator', async () => {
    expect(await registrations('smith RV8')).toEqual([]);
    expect(await registrations('john RV-8')).toEqual([]);
    expect(await types('smith RV8')).toEqual([]);
    expect(await registrations('vans RV8')).toEqual(['V09']);
    expect(await registrations('RV8')).toEqual(['V08', 'V09']);
    expect(await types('RV8')).toEqual(['0560009', '0560008']);
    const walked: string[] = [];
    for (let offset = 0; offset <= 2; offset++) {
      const one = await service.searchRegistrations({ makeModel: 'RV8', limit: 1, offset }, ctx);
      expect(one.totalCount).toBe(2);
      expect(one.truncated).toBe(offset + 1 < 2);
      walked.push(...one.items.map(({ nNumber, make }) => `${nNumber}:${make ?? ''}`));
    }
    expect(walked).toEqual(['V08:', 'V09:VANS AIRCRAFT']);
    const open = unredacted();
    try {
      expect(await registrations('smith RV8', open)).toEqual(['V08']);
    } finally {
      await open.mirrorInstance.close();
    }
  });

  it('matches owner names as whole tokens, never expanded, ignoring separator-only terms', async () => {
    const open = unredacted();
    const owners = async (ownerName: string) =>
      (await open.searchRegistrations({ ...page, ownerName }, ctx)).items.map(
        ({ nNumber }) => nNumber,
      );
    try {
      expect(await owners('SMITH')).toEqual(['D06']);
      expect(await owners('PA28')).toEqual(['D01']);
      expect(await owners('PA-28')).toEqual([]);
      expect(await owners('JOHNSON & JOHNSON')).toEqual(['D03']);
      expect(await owners('&')).toEqual([]);
    } finally {
      await open.mirrorInstance.close();
    }
  });
});

/**
 * Stored builder classification is trusted only while the classification record
 * names this release's rule and the generation being served; a builder-certification
 * 1/2 model's classification is trusted on the same terms. Codes 05800xx:
 * 01 builder-certification 1 public (type 4, sorts before CESSNA), 02 certification 2
 * public, 03 certification 1 withheld, 04 type certificated, 05 type certificated
 * and unclassified, 06 uncoded and classified public.
 */
describe('classification currency', () => {
  let path: string;
  let service: RegistryService;
  let handle: SqliteHandle;

  const states: Record<string, () => void> = {
    current: () => markClassificationCurrent(handle),
    'a newer generation': () => {
      markClassificationCurrent(handle);
      handle.exec(`UPDATE ${REGISTRY_GENERATION_TABLE} SET generation = generation + 1`);
    },
    'another rule': () => markClassificationCurrent(handle, CLASSIFICATION_RULE + 1),
    'no record': () => {
      markClassificationCurrent(handle);
      handle.exec('DELETE FROM registry_classification');
    },
    'no generation marker': () => {
      markClassificationCurrent(handle);
      handle.exec(`DELETE FROM ${REGISTRY_GENERATION_TABLE}`);
    },
  };
  const named = [
    ['0580001', 'AARDVARK BUILDER'],
    ['0580002', 'KIT WORKS'],
    ['0580003', 'PRIVATE BUILDER'],
    ['0580004', 'TYPE MAKER'],
    ['0580005', 'OLD TYPE MAKER'],
    ['0580006', 'UNCODED MAKER'],
  ];
  const gate = (redact: boolean) =>
    handle
      .prepare<{ code: string; make: string | null }>(
        `SELECT code, ${visibleManufacturer('ref.mfr', redact)} AS make
           FROM aircraft_ref AS ref WHERE code GLOB '05800*' ORDER BY code`,
      )
      .all()
      .map(({ code, make }) => [code, make]);

  beforeEach(async () => {
    path = tempDbPath();
    await buildFixtureDb(path);
    service = openService(path, true);
    handle = await service.mirrorInstance.raw();
    handle.exec(`
      INSERT INTO aircraft_ref
        (code, mfr, model, aircraft_type_code, builder_cert_code, manufacturer_redacted, model_redacted) VALUES
        ('0580001', 'AARDVARK BUILDER', 'AB-1', '4', '1', 0, 0),
        ('0580002', 'KIT WORKS', 'KW-2', '6', '2', 0, 0),
        ('0580003', 'PRIVATE BUILDER', 'PB-3', '6', '1', 1, 0),
        ('0580004', 'TYPE MAKER', 'TM-4', '6', '0', 0, 0),
        ('0580005', 'OLD TYPE MAKER', 'TM-5', '6', '0', NULL, NULL),
        ('0580006', 'UNCODED MAKER', 'UM-6', '6', NULL, 0, NULL);
      INSERT INTO aircraft_ref_fts (code, mfr, model)
        SELECT code, mfr, model FROM aircraft_ref WHERE code GLOB '05800*';
      INSERT INTO registration (n_number, mfr_mdl_code, make, model, kit_mfr, state) VALUES
        ('58A', '0580001', 'AARDVARK BUILDER', 'AB-1', 'aardvark builder', 'WA');
      INSERT INTO dereg (n_number, mfr_mdl_code, cancel_date) VALUES ('58B', '0580001', '2021-01-01');
    `);
  });

  afterEach(async () => {
    await service.mirrorInstance.close();
  });

  it.each([
    ['current', ['0580001', '0580002', '0580004', '0580005', '0580006']],
    ['a newer generation', ['0580004', '0580005', '0580006']],
    ['another rule', ['0580004', '0580005', '0580006']],
    ['no record', ['0580004', '0580005', '0580006']],
    ['no generation marker', ['0580004', '0580005', '0580006']],
  ])('with %s, the gate publishes %j and redaction off publishes every name', (state, visible) => {
    states[state]?.();
    expect(gate(true)).toEqual(
      named.map(([code, name]) => [code, visible.includes(String(code)) ? name : null]),
    );
    expect(gate(false)).toEqual(named);
  });

  const surfaces = async (on: RegistryService) => ({
    lookup: await on.lookupRegistration('N58A', ctx),
    type: (await on.getAircraftType('0580001', ctx))?.manufacturer,
    status: await on.getRegistrationStatus('N58B', ctx),
    byName: await on.searchRegistrations({ ...page, makeModel: 'aardvark' }, ctx),
    byModel: await on.searchRegistrations({ ...page, makeModel: 'ab-1' }, ctx),
    typesByName: (await on.searchAircraftTypes({ ...page, query: 'aardvark builder' }, ctx))
      .totalCount,
    browse: (await on.searchAircraftTypes({ ...page, aircraftType: '4' }, ctx)).items.map(
      ({ code, manufacturer }) => [code, manufacturer],
    ),
  });

  it('shows, matches and sorts a classified builder name on every surface while current', async () => {
    states.current?.();
    const shown = await surfaces(service);
    expect(shown.lookup).toMatchObject({
      make: 'AARDVARK BUILDER',
      kitManufacturer: 'aardvark builder',
    });
    expect(shown.type).toBe('AARDVARK BUILDER');
    expect(shown.status).toMatchObject({
      make: 'AARDVARK BUILDER',
      cancellations: [{ make: 'AARDVARK BUILDER' }],
    });
    expect(shown.byName.items).toMatchObject([{ nNumber: '58A', make: 'AARDVARK BUILDER' }]);
    expect(shown.byModel.items).toMatchObject([{ nNumber: '58A', make: 'AARDVARK BUILDER' }]);
    expect(shown.typesByName).toBe(1);
    expect(shown.browse).toEqual([
      ['0580001', 'AARDVARK BUILDER'],
      ['2072714', 'CESSNA'],
      ['2072715', 'CESSNA'],
      ['2072716', 'CESSNA'],
    ]);
  });

  it('withholds the name and model from output, matching, counts and ordering once the generation moves on', async () => {
    states['a newer generation']?.();
    const hidden = await surfaces(service);
    expect(hidden.lookup).toMatchObject({ nNumber: '58A', manufacturerModelCode: '0580001' });
    expect(hidden.lookup).not.toHaveProperty('make');
    expect(hidden.lookup).not.toHaveProperty('model');
    expect(hidden.lookup).not.toHaveProperty('kitManufacturer');
    expect(hidden.type).toBeUndefined();
    expect(hidden.status).toMatchObject({
      recordType: 'deregistered',
      manufacturerModelCode: '0580001',
    });
    expect(hidden.status).not.toHaveProperty('make');
    expect(hidden.status).not.toHaveProperty('model');
    expect(hidden.status.cancellations?.[0]).not.toHaveProperty('make');
    expect(hidden.status.cancellations?.[0]).not.toHaveProperty('model');
    expect(hidden.byName).toMatchObject({ totalCount: 0, items: [] });
    expect(hidden.byModel).toMatchObject({ totalCount: 0, items: [] });
    expect(hidden.typesByName).toBe(0);
    expect(hidden.browse).toEqual([
      ['2072714', 'CESSNA'],
      ['2072715', 'CESSNA'],
      ['2072716', 'CESSNA'],
      ['0580001', undefined],
    ]);
    expect(JSON.stringify(hidden)).not.toMatch(/AARDVARK|AB-1/i);

    const open = openService(path, false);
    try {
      const unredacted = await surfaces(open);
      expect(unredacted.lookup).toMatchObject({
        make: 'AARDVARK BUILDER',
        kitManufacturer: 'aardvark builder',
      });
      expect(unredacted.byName.totalCount).toBe(1);
      expect(unredacted.browse[0]).toEqual(['0580001', 'AARDVARK BUILDER']);
    } finally {
      await open.mirrorInstance.close();
    }
  });
});

/**
 * The aircraft model gate, under a current classification unless a case says
 * otherwise. Codes 05901xx, all aircraft type 9:
 * 01 public builder, withheld model · 02 withheld builder, public model ·
 * 03 both withheld · 04 both public · 05 type certificated, never classified ·
 * 06 builder certification 1, model never classified · 07–09 one public builder
 * whose withheld models (07, 08) would sort before or after its public one (09).
 */
describe('aircraft model gate', () => {
  let path: string;
  let service: RegistryService;
  let handle: SqliteHandle;
  const models = [
    ['0590101', 'DOE SPECIAL'],
    ['0590102', 'PB-2'],
    ['0590103', 'HIDDEN MODEL'],
    ['0590104', 'OM-4'],
    ['0590105', 'TM-5'],
    ['0590106', 'OK-6'],
    ['0590107', 'ZZ DOE'],
    ['0590108', 'AA DOE'],
    ['0590109', 'MM'],
  ];

  beforeEach(async () => {
    path = tempDbPath();
    await buildFixtureDb(path);
    service = openService(path, true);
    handle = await service.mirrorInstance.raw();
    markClassificationCurrent(handle);
    handle.exec(`
      INSERT INTO aircraft_ref
        (code, mfr, model, aircraft_type_code, builder_cert_code, manufacturer_redacted, model_redacted) VALUES
        ('0590101', 'OPEN BUILDER', 'DOE SPECIAL', '9', '1', 0, 1),
        ('0590102', 'PRIVATE PERSON', 'PB-2', '9', '1', 1, 0),
        ('0590103', 'HIDDEN NAME', 'HIDDEN MODEL', '9', '2', 1, 1),
        ('0590104', 'OPEN MAKER', 'OM-4', '9', '2', 0, 0),
        ('0590105', 'TYPE MAKER', 'TM-5', '9', '0', NULL, NULL),
        ('0590106', 'OLD KIT MAKER', 'OK-6', '9', '1', 0, NULL),
        ('0590107', 'SAME KIT', 'ZZ DOE', '9', '1', 0, 1),
        ('0590108', 'SAME KIT', 'AA DOE', '9', '1', 0, 1),
        ('0590109', 'SAME KIT', 'MM', '9', '1', 0, 0);
      INSERT INTO aircraft_ref_fts (code, mfr, model)
        SELECT code, mfr, model FROM aircraft_ref WHERE code GLOB '05901*' ORDER BY code;
      INSERT INTO registration (n_number, serial_number, mfr_mdl_code, make, model, state)
        SELECT '59' || substr(code, 6) || 'G', 'SN-' || substr(code, 6), code, mfr, model, 'WA'
          FROM aircraft_ref WHERE code GLOB '05901*' ORDER BY code;
      UPDATE registration SET kit_model = 'doe special' WHERE n_number = '5901G';
      UPDATE registration SET kit_model = 'PB-2' WHERE n_number = '5902G';
      UPDATE registration SET kit_model = 'OTHER KIT' WHERE n_number = '5903G';
      INSERT INTO dereg (n_number, mfr_mdl_code, cancel_date, owner_name) VALUES
        ('5951G', '0590101', '2021-01-01', 'DOE JANE'),
        ('5954G', '0590104', '2020-01-01', 'OPEN OWNER');
    `);
  });

  afterEach(async () => {
    await service.mirrorInstance.close();
  });

  const states: Record<string, () => void> = {
    current: () => undefined,
    'a newer generation': () =>
      handle.exec(`UPDATE ${REGISTRY_GENERATION_TABLE} SET generation = generation + 1`),
    'another rule': () => markClassificationCurrent(handle, CLASSIFICATION_RULE + 1),
    'no record': () => handle.exec('DELETE FROM registry_classification'),
    'no generation marker': () => handle.exec(`DELETE FROM ${REGISTRY_GENERATION_TABLE}`),
  };
  const gate = (redact: boolean) =>
    handle
      .prepare<{ code: string; model: string | null }>(
        `SELECT code, ${visibleModel('ref.model', redact)} AS model
           FROM aircraft_ref AS ref WHERE code GLOB '05901*' ORDER BY code`,
      )
      .all()
      .map(({ code, model }) => [code, model]);
  const typeCertificatedOnly = ['0590105'];

  it.each([
    ['current', ['0590102', '0590104', '0590105', '0590109']],
    ['a newer generation', typeCertificatedOnly],
    ['another rule', typeCertificatedOnly],
    ['no record', typeCertificatedOnly],
    ['no generation marker', typeCertificatedOnly],
  ])('with %s, the gate publishes %j and redaction off publishes every model', (state, visible) => {
    states[state]?.();
    expect(gate(true)).toEqual(
      models.map(([code, model]) => [code, visible.includes(String(code)) ? model : null]),
    );
    expect(gate(false)).toEqual(models);
  });

  const registrations = async (makeModel: string, on = service) => {
    const result = await on.searchRegistrations({ ...page, makeModel }, ctx);
    expect(result.totalCount).toBe(result.items.length);
    return result.items.map(({ nNumber }) => nNumber);
  };
  const types = async (query: string, on = service) => {
    const result = await on.searchAircraftTypes({ ...page, query }, ctx);
    expect(result.totalCount).toBe(result.items.length);
    return result.items.map(({ code }) => code);
  };

  it.each([
    ['open builder', ['5901G'], ['0590101'], 'a public builder name beside a withheld model'],
    ['old kit maker', ['5906G'], ['0590106'], 'a public builder name, unclassified model'],
    ['doe', [], [], 'a withheld model alone'],
    ['open doe', [], [], 'a public builder name with a withheld model term'],
    ['ok-6', [], [], 'an unclassified builder-certification 1 model'],
    ['pb-2', ['5902G'], ['0590102'], 'a public model beside a withheld builder name'],
    ['private pb-2', [], [], 'a public model with a withheld builder term'],
    ['hidden', [], [], 'a builder name and model both withheld'],
    ['open om-4', ['5904G'], ['0590104'], 'a public builder name and model together'],
    ['tm-5', ['5905G'], ['0590105'], 'a type-certificated model'],
  ])('matches %j to %j and %j: %s', async (text, rows, codes) => {
    expect(await registrations(text)).toEqual(rows);
    expect(await types(text)).toEqual(codes);
  });

  it('matches every model and builder name with redaction off', async () => {
    const open = openService(path, false);
    try {
      expect(await registrations('doe', open)).toEqual(['5901G', '5907G', '5908G']);
      expect(await types('doe', open)).toEqual(['0590101', '0590108', '0590107']);
      expect(await registrations('hidden', open)).toEqual(['5903G']);
      expect(await registrations('ok-6', open)).toEqual(['5906G']);
    } finally {
      await open.mirrorInstance.close();
    }
  });

  it('orders a type browse without letting a withheld model decide a position', async () => {
    const browse = async (on: RegistryService, limit: number, offset: number) =>
      (await on.searchAircraftTypes({ aircraftType: '9', limit, offset }, ctx)).items.map(
        ({ code, model }) => [code, model],
      );
    const whole = await browse(service, 25, 0);
    expect(whole).toEqual([
      ['0590106', undefined],
      ['0590101', undefined],
      ['0590104', 'OM-4'],
      ['0590107', undefined],
      ['0590108', undefined],
      ['0590109', 'MM'],
      ['0590105', 'TM-5'],
      ['0590103', undefined],
      ['0590102', 'PB-2'],
    ]);
    const walked: (string | undefined)[][] = [];
    for (let offset = 0; offset <= whole.length; offset += 2) {
      walked.push(...(await browse(service, 2, offset)));
    }
    expect(walked).toEqual(whole);
    expect(await browse(service, 2, whole.length)).toEqual([]);
    const open = openService(path, false);
    try {
      expect((await browse(open, 25, 0)).map(([code]) => code)).toEqual([
        '0590103',
        '0590106',
        '0590101',
        '0590104',
        '0590102',
        '0590108',
        '0590109',
        '0590107',
        '0590105',
      ]);
    } finally {
      await open.mirrorInstance.close();
    }
  });

  it('keeps exact filters and the type lookup returning the record without its model', async () => {
    for (const filters of [{ manufacturerModelCode: '0590101' }, { serialNumber: 'sn-01' }]) {
      const { totalCount, items } = await service.searchRegistrations({ ...page, ...filters }, ctx);
      expect(totalCount).toBe(1);
      expect(items[0]).toMatchObject({ nNumber: '5901G', make: 'OPEN BUILDER' });
      expect(items[0]).not.toHaveProperty('model');
    }
    const type = await service.getAircraftType('0590101', ctx);
    expect(type).toMatchObject({ code: '0590101', manufacturer: 'OPEN BUILDER' });
    expect(type).not.toHaveProperty('model');
  });

  it('withholds a kit model only where it repeats a withheld model', async () => {
    const record = async (nNumber: string, on = service) => {
      const found = await on.lookupRegistration(nNumber, ctx);
      return [found?.model, found?.kitModel];
    };
    expect(await record('5901G')).toEqual([undefined, undefined]);
    expect(await record('5902G')).toEqual(['PB-2', 'PB-2']);
    expect(await record('5903G')).toEqual([undefined, 'OTHER KIT']);
    const open = openService(path, false);
    try {
      expect(await record('5901G', open)).toEqual(['DOE SPECIAL', 'doe special']);
    } finally {
      await open.mirrorInstance.close();
    }
  });

  it('withholds the model from status cancellation rows and the cancellation search', async () => {
    const open = openService(path, false);
    try {
      for (const [mode, reader] of [
        ['redacted', service],
        ['open', open],
      ] as const) {
        const shown = mode === 'open' ? 'DOE SPECIAL' : undefined;
        const status = await reader.getRegistrationStatus('5951G', ctx);
        if (status.recordType !== 'deregistered')
          throw new Error(`${mode}: 5951G not deregistered`);
        expect([status.make, status.model], mode).toEqual(['OPEN BUILDER', shown]);
        expect(
          status.cancellations?.map(({ model }) => model),
          mode,
        ).toEqual([shown]);
        const page = await reader.searchCancellations(
          { manufacturerModelCode: '05901', limit: 25, offset: 0 },
          ctx,
        );
        expect(
          page.items.map(({ nNumber, make, model }) => [nNumber, make, model]),
          mode,
        ).toEqual([
          ['5951G', 'OPEN BUILDER', shown],
          ['5954G', 'OPEN MAKER', 'OM-4'],
        ]);
        expect(JSON.stringify(page), mode).not.toMatch(/DOE JANE|OPEN OWNER/);
      }
    } finally {
      await open.mirrorInstance.close();
    }
  });
});

/**
 * Cancellation search over the fixture's DEREG rows (build-fixture-db.ts):
 * serial 172S9001 under 610DR–613DR, SPX-1 on code 1234567, the 2020-01-01 group
 * 619DR–621DR with two 620DR rows that tie on N-number and date, the undated
 * CANADA export 622DR, and the original 404ER.
 */
describe('cancellation search', () => {
  type Filters = Omit<Parameters<RegistryService['searchCancellations']>[0], 'limit' | 'offset'>;
  let path: string;
  let service: RegistryService;

  beforeEach(async () => {
    path = tempDbPath();
    await buildFixtureDb(path);
    service = openService(path, true);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await service.mirrorInstance.close();
  });

  const search = (filters: Filters, limit = 25, offset = 0) =>
    service.searchCancellations({ ...filters, limit, offset }, ctx);
  const rows = async (filters: Filters) =>
    (await search(filters)).items.map(({ nNumber, serialNumber }) => `${nNumber} ${serialNumber}`);
  const ownerData =
    /DEREG OWNER|PRIVATE LANE|PHYSICAL LANE|PRIVATE CITY|PRIVATE COUNTY|UNIT 4|97001|FORMER OWNER|OLD RAMP|PHYSICAL RAMP|98057/;

  it('finds a padded lowercase serial as its stored form, newest first and undated last', async () => {
    const stored = await rows({ serialNumber: '172S9001' });
    expect(stored).toEqual([
      '611DR 172S9001',
      '610DR 172S9001',
      '613DR 172S9001',
      '612DR 172S9001',
    ]);
    expect(await rows({ serialNumber: ' 172s9001 ' })).toEqual(stored);
    expect(await rows({ serialNumber: '172S900' })).toEqual([]);
  });

  it('keeps every series of a five-character code and only the exact code at six or seven', async () => {
    expect(await rows({ serialNumber: '172S9001', manufacturerModelCode: ' 20727 ' })).toEqual([
      '611DR 172S9001',
      '610DR 172S9001',
      '612DR 172S9001',
    ]);
    expect(await rows({ serialNumber: '172S9001', manufacturerModelCode: '2072714' })).toEqual([
      '610DR 172S9001',
    ]);
    expect(await rows({ manufacturerModelCode: '2072714' })).toEqual([
      '404ER DEREG-SN',
      '610DR 172S9001',
    ]);
    expect(await rows({ manufacturerModelCode: '207271' })).toEqual([]);
    const handle = await service.mirrorInstance.raw();
    handle.exec(`
      INSERT INTO dereg (n_number, serial_number, mfr_mdl_code, cancel_date)
      VALUES ('630DR', 'SHORT-1', '207271', '2015-01-01'), ('631DR', 'NEXT-1', '20728', '2015-01-01');
    `);
    expect(await rows({ manufacturerModelCode: '207271' })).toEqual(['630DR SHORT-1']);
    const five = await rows({ manufacturerModelCode: '20727' });
    expect(five).toContain('630DR SHORT-1');
    expect(five).not.toContain('631DR NEXT-1');
    expect(await rows({ manufacturerModelCode: '20728' })).toEqual(['631DR NEXT-1']);
  });

  it("matches the export country as a case-insensitive prefix, never the owner's country", async () => {
    const canada = [
      '619DR TIE-3',
      '620DR TIE-1',
      '620DR TIE-2',
      '610DR 172S9001',
      '622DR UNDATED-1',
    ];
    expect(await rows({ exportCountry: 'CANADA' })).toEqual(canada);
    expect(await rows({ exportCountry: ' can ' })).toEqual(canada);
    const china = await search({ exportCountry: 'china' });
    expect(china.items.map(({ nNumber, exportCountry }) => [nNumber, exportCountry])).toEqual([
      ['613DR', 'CHINA PEOPLES REP'],
    ]);
    expect(await rows({ exportCountry: 'korea rep of (s)' })).toEqual(['614DR SPX-1']);
    // LIKE wildcards in the input are literal characters, not patterns.
    for (const exportCountry of ['C%', '_ANADA', '%', 'CANADA_']) {
      expect(await rows({ exportCountry }), exportCountry).toEqual([]);
    }
    // 621DR's owner lives in CANADA (physical_country) but no export country is recorded.
    expect(await rows({ exportCountry: 'US' })).toEqual([]);
  });

  it('bounds cancel dates inclusively and never matches an undated row', async () => {
    expect(await rows({ cancelDateFrom: '2019-03-04', cancelDateTo: '2020-01-01' })).toEqual([
      '619DR TIE-3',
      '620DR TIE-1',
      '620DR TIE-2',
      '621DR TIE-4',
      '610DR 172S9001',
    ]);
    expect(await rows({ cancelDateFrom: '2022-07-15' })).toEqual(['611DR 172S9001']);
    expect(await rows({ cancelDateTo: ' 2017-05-05 ' })).toEqual(['614DR SPX-1']);
    expect(await rows({ cancelDateFrom: '2020-01-02', cancelDateTo: '2020-06-14' })).toEqual([]);
    expect(await rows({ cancelDateFrom: '2020-01-01', cancelDateTo: '2020-01-01' })).toHaveLength(
      4,
    );
    for (const bounds of [
      { cancelDateFrom: '0000-01-01' },
      { cancelDateTo: '9999-12-31' },
      { cancelDateFrom: '0000-01-01', cancelDateTo: '9999-12-31' },
    ]) {
      const all = await search(bounds);
      expect(all.totalCount, JSON.stringify(bounds)).toBe(9);
      const numbers = all.items.map(({ nNumber }) => nNumber);
      expect(numbers).not.toContain('612DR');
      expect(numbers).not.toContain('622DR');
      expect(all.items.every(({ cancelDate }) => cancelDate !== undefined)).toBe(true);
    }
  });

  it('pages an unchanged snapshot without repeating or skipping tied rows', async () => {
    const pages = await Promise.all(
      [0, 2, 4, 6].map((offset) => search({ exportCountry: 'canada' }, 2, offset)),
    );
    expect(
      pages.map(({ items }) =>
        items.map(({ nNumber, serialNumber }) => `${nNumber} ${serialNumber}`),
      ),
    ).toEqual([
      ['619DR TIE-3', '620DR TIE-1'],
      ['620DR TIE-2', '610DR 172S9001'],
      ['622DR UNDATED-1'],
      [],
    ]);
    expect(pages.map(({ totalCount, truncated, cap }) => [totalCount, truncated, cap])).toEqual([
      [5, true, 2],
      [5, true, 2],
      [5, false, 2],
      [5, false, 2],
    ]);
    for (const filters of [
      { manufacturerModelCode: '20727' },
      { cancelDateTo: '2030-01-01' },
      { serialNumber: '172S9001' },
    ] satisfies Filters[]) {
      const whole = await search(filters);
      const walked: string[] = [];
      for (let offset = 0; offset <= whole.totalCount; offset++) {
        const one = await search(filters, 1, offset);
        expect(one.totalCount).toBe(whole.totalCount);
        expect(one.truncated).toBe(offset + 1 < whole.totalCount);
        walked.push(...one.items.map(({ nNumber, serialNumber }) => `${nNumber} ${serialNumber}`));
      }
      expect(walked, JSON.stringify(filters)).toEqual(
        whole.items.map(({ nNumber, serialNumber }) => `${nNumber} ${serialNumber}`),
      );
      expect(new Set(walked).size).toBe(walked.length);
    }
  });

  it('maps every result field, blanking the FAA zero year and absent reference names', async () => {
    const { items } = await search({ serialNumber: '172S9001' });
    expect(items).toEqual([
      {
        nNumber: '611DR',
        nNumberDisplay: 'N611DR',
        cancelDate: '2022-07-15',
        serialNumber: '172S9001',
        manufacturerModelCode: '2072715',
        make: 'CESSNA',
        model: '172S',
        status: { code: '16', label: 'Registration Expired – Pending Cancellation' },
        modeSCodeHex: 'A81D2E',
      },
      {
        nNumber: '610DR',
        nNumberDisplay: 'N610DR',
        cancelDate: '2019-03-04',
        serialNumber: '172S9001',
        manufacturerModelCode: '2072714',
        make: 'CESSNA',
        model: '172S',
        status: { code: 'V', label: 'Valid registration' },
        exportCountry: 'CANADA',
        yearManufactured: 2001,
        modeSCodeHex: 'A80B1C',
      },
      {
        nNumber: '613DR',
        nNumberDisplay: 'N613DR',
        cancelDate: '2018-01-01',
        serialNumber: '172S9001',
        manufacturerModelCode: '1500021',
        make: 'SCHLEICHER',
        model: 'ASK 21',
        status: { code: 'A', label: 'Triennial form mailed, not returned by USPS' },
        exportCountry: 'CHINA PEOPLES REP',
        yearManufactured: 1990,
        modeSCodeHex: 'A84142',
      },
      {
        nNumber: '612DR',
        nNumberDisplay: 'N612DR',
        serialNumber: '172S9001',
        manufacturerModelCode: '2072799',
        status: { code: '29', label: 'Registration Expired – Pending Cancellation' },
        modeSCodeHex: 'A82F30',
      },
    ]);
  });

  it('withholds the builder name the status tool withholds and never returns or matches owner data', async () => {
    const handle = await service.mirrorInstance.raw();
    handle.exec("UPDATE aircraft_ref SET manufacturer_redacted = 1 WHERE code = '1234567'");
    const broad: Filters[] = [
      { cancelDateTo: '9999-12-31' },
      { manufacturerModelCode: '20727' },
      { exportCountry: 'c' },
      { serialNumber: '172S9001' },
      { serialNumber: 'SPX-1' },
    ];
    const open = openService(path, false);
    try {
      for (const [mode, reader] of [
        ['redacted', service],
        ['open', open],
      ] as const) {
        const [row] = (
          await reader.searchCancellations({ serialNumber: 'spx-1', limit: 25, offset: 0 }, ctx)
        ).items;
        if (!row) throw new Error(`${mode}: SPX-1 not found`);
        expect(row.model, mode).toBe('MODEL X');
        expect(row.make, mode).toBe(mode === 'open' ? 'SPARSE AERO' : undefined);
        // The status history row is the search row without the mark and airframe fields.
        const {
          nNumber: _nNumber,
          nNumberDisplay: _display,
          yearManufactured: _year,
          modeSCodeHex: _modeS,
          ...record
        } = row;
        const status = await reader.getRegistrationStatus('N614DR', ctx);
        expect(status.cancellations, mode).toEqual([record]);
        for (const filters of broad) {
          const page = await reader.searchCancellations({ ...filters, limit: 200, offset: 0 }, ctx);
          expect(page.totalCount, `${mode} ${JSON.stringify(filters)}`).toBeGreaterThan(0);
          expect(JSON.stringify(page), mode).not.toMatch(ownerData);
        }
        for (const filters of [
          { serialNumber: 'DEREG OWNER ONE' },
          { exportCountry: 'PRIVATE' },
          { exportCountry: 'DEREG' },
          { exportCountry: 'OR' },
        ] satisfies Filters[]) {
          const page = await reader.searchCancellations({ ...filters, limit: 25, offset: 0 }, ctx);
          expect(page.totalCount, `${mode} ${JSON.stringify(filters)}`).toBe(0);
        }
      }
    } finally {
      await open.mirrorInstance.close();
    }
  });

  /**
   * Byte-level pins of the status tool's cancellation rows taken from the code
   * before the cancellation search shared its projection: key order, the
   * withheld make, the ungated model, a missing reference row, and tied rows.
   */
  it('keeps the status cancellation rows byte-identical in both modes', async () => {
    const handle = await service.mirrorInstance.raw();
    handle.exec("UPDATE aircraft_ref SET manufacturer_redacted = 1 WHERE code = '1234567'");
    const open = openService(path, false);
    try {
      const statusJson = async (reader: RegistryService, nNumber: string) =>
        JSON.stringify(await reader.getRegistrationStatus(nNumber, ctx));
      expect(await statusJson(service, '614DR')).toBe(
        '{"nNumber":"614DR","nNumberDisplay":"N614DR","cancellations":[{"cancelDate":"2017-05-05","serialNumber":"SPX-1","manufacturerModelCode":"1234567","model":"MODEL X","exportCountry":"KOREA REP OF (S)","status":{"code":"V","label":"Valid registration"}}],"cancelDate":"2017-05-05","serialNumber":"SPX-1","manufacturerModelCode":"1234567","model":"MODEL X","exportCountry":"KOREA REP OF (S)","status":{"code":"V","label":"Valid registration"},"recordType":"deregistered","modeSCodeHex":"A85354","yearManufactured":2010}',
      );
      expect(await statusJson(open, '614DR')).toBe(
        '{"nNumber":"614DR","nNumberDisplay":"N614DR","cancellations":[{"cancelDate":"2017-05-05","serialNumber":"SPX-1","manufacturerModelCode":"1234567","make":"SPARSE AERO","model":"MODEL X","exportCountry":"KOREA REP OF (S)","status":{"code":"V","label":"Valid registration"}}],"cancelDate":"2017-05-05","serialNumber":"SPX-1","manufacturerModelCode":"1234567","make":"SPARSE AERO","model":"MODEL X","exportCountry":"KOREA REP OF (S)","status":{"code":"V","label":"Valid registration"},"recordType":"deregistered","modeSCodeHex":"A85354","yearManufactured":2010}',
      );
      expect(await statusJson(service, '620DR')).toBe(
        '{"nNumber":"620DR","nNumberDisplay":"N620DR","cancellations":[{"cancelDate":"2020-01-01","serialNumber":"TIE-1","manufacturerModelCode":"2072716","make":"CESSNA","model":"182T","exportCountry":"CANADA","status":{"code":"V","label":"Valid registration"}},{"cancelDate":"2020-01-01","serialNumber":"TIE-2","manufacturerModelCode":"2072716","make":"CESSNA","model":"182T","exportCountry":"CANADA","status":{"code":"V","label":"Valid registration"}}],"cancelDate":"2020-01-01","serialNumber":"TIE-1","manufacturerModelCode":"2072716","make":"CESSNA","model":"182T","exportCountry":"CANADA","status":{"code":"V","label":"Valid registration"},"recordType":"deregistered","modeSCodeHex":"A86566","yearManufactured":2005}',
      );
      expect(await statusJson(open, '612DR')).toBe(
        '{"nNumber":"612DR","nNumberDisplay":"N612DR","cancellations":[{"serialNumber":"172S9001","manufacturerModelCode":"2072799","status":{"code":"29","label":"Registration Expired – Pending Cancellation"}}],"serialNumber":"172S9001","manufacturerModelCode":"2072799","status":{"code":"29","label":"Registration Expired – Pending Cancellation"},"recordType":"deregistered","modeSCodeHex":"A82F30"}',
      );
      expect(await statusJson(service, '611DR')).toBe(
        '{"nNumber":"611DR","nNumberDisplay":"N611DR","cancellations":[{"cancelDate":"2022-07-15","serialNumber":"172S9001","manufacturerModelCode":"2072715","make":"CESSNA","model":"172S","status":{"code":"16","label":"Registration Expired – Pending Cancellation"}}],"cancelDate":"2022-07-15","serialNumber":"172S9001","manufacturerModelCode":"2072715","make":"CESSNA","model":"172S","status":{"code":"16","label":"Registration Expired – Pending Cancellation"},"recordType":"deregistered","modeSCodeHex":"A81D2E"}',
      );
    } finally {
      await open.mirrorInstance.close();
    }
  });

  it('pins the count, page and date while another connection publishes a new generation', async () => {
    const writer = await openSqliteHandle(path, { busyTimeoutMs: 5000 });
    try {
      writer.exec(`
        INSERT INTO ${REGISTRY_GENERATION_TABLE} (id, owner, generation, loading, data_as_of)
        VALUES (1, 'fixture', 1, 0, '2026-11-09');
      `);
      const replace = {
        ...ctx,
        log: {
          ...ctx.log,
          debug() {
            writer.transaction(() => {
              writer.exec(`
                DELETE FROM dereg WHERE n_number = '619DR';
                UPDATE ${REGISTRY_GENERATION_TABLE} SET generation = 2, data_as_of = '2026-11-10';
              `);
            }, 'immediate');
          },
        },
      };
      const dates: (string | undefined)[] = [];
      const record = (snapshot: { dataAsOf?: string }) => {
        dates.push(snapshot.dataAsOf);
      };
      const filters = { exportCountry: 'CANADA', limit: 2, offset: 0 };
      const old = await service.searchCancellations(filters, replace, record);
      const updated = await service.searchCancellations(filters, ctx, record);
      expect(dates).toEqual(['2026-11-09', '2026-11-10']);
      expect(old.totalCount).toBe(5);
      expect(old.items.map(({ nNumber }) => nNumber)).toEqual(['619DR', '620DR']);
      expect(updated.totalCount).toBe(4);
      expect(updated.items.map(({ serialNumber }) => serialNumber)).toEqual(['TIE-1', 'TIE-2']);
    } finally {
      writer.close();
    }
  });

  it('serves each filter and the result order from its index in the statements the search issues', async () => {
    const handle = await service.mirrorInstance.raw();
    const { issued, plan } = capturePreparedQueries(handle, (sql) =>
      sql.includes('FROM dereg AS d'),
    );
    for (const [filters, index, ordered] of [
      [{ serialNumber: '172s9001' }, 'idx_dereg_serial_nocase', false],
      [{ manufacturerModelCode: '2072716' }, 'idx_dereg_mfr_mdl_code', true],
      [{ manufacturerModelCode: '20727' }, 'idx_dereg_mfr_mdl_code', false],
      [{ exportCountry: 'canada' }, 'idx_dereg_export_country', false],
      [{ cancelDateFrom: '2019-01-01', cancelDateTo: '2020-12-31' }, 'idx_dereg_cancel_date', true],
      [{ cancelDateFrom: '2019-01-01' }, 'idx_dereg_cancel_date', true],
      [{ cancelDateTo: '2020-12-31' }, 'idx_dereg_cancel_date', true],
      // Beside another filter, that filter's index finds the rows, not a date-order walk.
      [
        { exportCountry: 'canada', cancelDateFrom: '2019-01-01' },
        'idx_dereg_export_country',
        false,
      ],
      [
        { manufacturerModelCode: '2072716', cancelDateTo: '2020-12-31' },
        'idx_dereg_mfr_mdl_code',
        false,
      ],
      [
        { serialNumber: '172S9001', cancelDateFrom: '2019-01-01' },
        'idx_dereg_serial_nocase',
        false,
      ],
    ] as const) {
      issued.length = 0;
      const page = await search(filters);
      expect(page.totalCount, JSON.stringify(filters)).toBeGreaterThan(0);
      // A count, the page of keys in result order, then those rows with their reference names.
      const [count, keys, rowsRead, ...rest] = issued;
      expect(rest).toEqual([]);
      if (!count || !keys || !rowsRead) throw new Error('expected three statements');
      expect(count.sql).toMatch(/^SELECT count\(\*\)/);
      for (const statement of [count, keys]) {
        expect(plan(statement), `${JSON.stringify(filters)}\n${statement.sql}`).toContain(index);
      }
      if (ordered) expect(plan(keys), JSON.stringify(filters)).not.toContain('TEMP B-TREE');
      expect(plan(rowsRead)).toContain('INTEGER PRIMARY KEY');
      for (const statement of issued) expect(plan(statement)).not.toMatch(/SCAN d\b/);
    }
  });
});

describe('cancellation exportCountry 18-char slice and miss suggestions (#61)', () => {
  let path: string;
  let service: RegistryService;

  beforeEach(async () => {
    path = tempDbPath();
    await buildFixtureDb(path);
    service = openService(path, true);
    const handle = await service.mirrorInstance.raw();
    handle.exec(`
      INSERT INTO dereg (n_number, serial_number, mfr_mdl_code, status_code, cancel_date, export_country) VALUES
        ('701EX', 'UAE-1', '2072714', 'V', '2023-01-01', 'UNITED ARAB EMIRAT'),
        ('702EX', 'TCI-1', '2072714', 'V', '2023-01-02', 'TURKS & CAICOS ISL'),
        ('703EX', 'ANT-1', '2072714', 'V', '2023-01-03', 'NETHERLANDS ANTILL'),
        ('704EX', 'TT-1', '2072714', 'V', '2023-01-04', 'TRINIDAD & TOBAGO'),
        ('705EX', 'KP-1', '2072714', 'V', '2023-01-05', 'KOREA NORTH'),
        ('706EX', 'ZA-1', '2072714', 'V', '2023-01-06', 'SOUTH AFRICA'),
        ('707EX', 'IE-1', '2072714', 'V', '2023-01-07', 'IRELAND'),
        ('708EX', 'IM-1', '2072714', 'V', '2023-01-08', 'ISLE OF MAN'),
        ('709EX', 'CD-1', '2072714', 'V', '2023-01-09', 'CONGO DEM REP(NZ)'),
        ('710EX', 'CG-1', '2072714', 'V', '2023-01-10', 'CONGO REPUBLIC OF'),
        ('711EX', 'CF-1', '2072714', 'V', '2023-01-11', 'CENTRL AFRICAN REP'),
        ('712EX', 'KN-1', '2072714', 'V', '2023-01-12', 'ST KITTS & NEVIS'),
        ('713EX', 'CI-1', '2072714', 'V', '2023-01-13', 'COTE D''IVOIRE'),
        ('714EX', 'GB-1', '2072714', 'V', '2023-01-14', 'UNITED KINGDOM'),
        ('715EX', 'US-1', '2072714', 'V', '2023-01-15', 'UNITED STATES'),
        ('716EX', 'VG-1', '2072714', 'V', '2023-01-16', 'BRITISH VIRGIN IS'),
        ('717EX', 'VI-1', '2072714', 'V', '2023-01-17', 'VIRGIN ISLANDS USA'),
        ('718EX', 'KY-1', '2072714', 'V', '2023-01-18', 'CAYMAN ISLANDS'),
        ('719EX', 'DO-1', '2072714', 'V', '2023-01-19', 'DOMINICAN REPUBLIC'),
        ('720EX', 'CZ-1', '2072714', 'V', '2023-01-20', 'CZECH REPUBLIC'),
        ('721EX', 'SK-1', '2072714', 'V', '2023-01-21', 'SLOVAK REPUBLIC'),
        ('722EX', 'A1-1', '2072714', 'V', '2023-01-22', 'ALPHA BETA GAMMA'),
        ('723EX', 'A2-1', '2072714', 'V', '2023-01-23', 'ALPHA DELTA'),
        ('724EX', 'A3-1', '2072714', 'V', '2023-01-24', 'ALPHA EPSILON'),
        ('725EX', 'A4-1', '2072714', 'V', '2023-01-25', 'ALPHA ZETA'),
        ('726EX', 'A5-1', '2072714', 'V', '2023-01-26', 'ALPHA ETA'),
        ('727EX', 'A6-1', '2072714', 'V', '2023-01-27', 'ALPHA THETA');
    `);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    resetRegistryService();
    await service.mirrorInstance.close();
  });

  it('slices inputs longer than 18 characters (trimming trailing space at cut) while preserving shorter prefixes', async () => {
    for (const [exportCountry, expectedNNumber] of [
      ['United Arab Emirates', '701EX'],
      ['Turks & Caicos Islands', '702EX'],
      ['Netherlands Antilles', '703EX'],
      // 18th char is space: "Trinidad & Tobago " trims to "Trinidad & Tobago".
      ['Trinidad & Tobago Republic', '704EX'],
      // Typographic space + >18 chars.
      ['United\u00A0Arab\u202FEmirates', '701EX'],
      // Shorter prefixes unchanged.
      ['china', '613DR'],
      ['korea', '705EX'],
    ] as const) {
      const res = await service.searchCancellations({ exportCountry, ...page }, ctx);
      expect(res.totalCount, exportCountry).toBeGreaterThan(0);
      expect(
        res.items.map((r) => r.nNumber),
        exportCountry,
      ).toContain(expectedNNumber);
      expect(res).not.toHaveProperty('exportCountryMiss');
    }
  });

  it('suggests stored spellings sharing distinctive words (capped at 5, overlap DESC then alpha) or falls back on zero overlap', async () => {
    for (const [exportCountry, expected] of [
      ['South Korea', ['KOREA NORTH', 'KOREA REP OF (S)']],
      ['Republic of Ireland', ['IRELAND']],
      ['Democratic Republic of the Congo', ['CONGO DEM REP(NZ)', 'CONGO REPUBLIC OF']],
      ['Central African Republic', ['CENTRL AFRICAN REP']],
      ['Saint Kitts', ['ST KITTS & NEVIS']],
      ['Ivory Coast', []],
      ['UAE', []],
    ] as const) {
      const res = await service.searchCancellations({ exportCountry, ...page }, ctx);
      expect(res.totalCount, exportCountry).toBe(0);
      expect(res.exportCountryMiss, exportCountry).toEqual({
        input: exportCountry,
        suggestions: [...expected],
      });
    }

    // Ranking: overlap count DESC, then alphabetically, capped at 5.
    const ranked = await service.searchCancellations(
      { exportCountry: 'Zzz Alpha Beta Gamma', ...page },
      ctx,
    );
    expect(ranked.exportCountryMiss?.suggestions).toEqual([
      'ALPHA BETA GAMMA',
      'ALPHA DELTA',
      'ALPHA EPSILON',
      'ALPHA ETA',
      'ALPHA THETA',
    ]);
  });

  it('keeps the standard filter-broadening notice when the exportCountry prefix exists but another filter empties the page', async () => {
    const res = await service.searchCancellations(
      { exportCountry: 'United Arab Emirates', serialNumber: 'NO-SUCH-SN', ...page },
      ctx,
    );
    expect(res.totalCount).toBe(0);
    expect(res).not.toHaveProperty('exportCountryMiss');
  });

  it('uses idx_dereg_export_country for the prefix-existence check on empty results', async () => {
    const handle = await service.mirrorInstance.raw();
    const { issued, plan } = capturePreparedQueries(handle, (sql) =>
      sql.includes('SELECT 1 FROM dereg'),
    );

    await service.searchCancellations({ exportCountry: 'South Korea', ...page }, ctx);
    expect(issued).toHaveLength(1);
    const check = issued[0];
    if (!check) throw new Error('expected prefix check statement');
    expect(plan(check)).toContain('idx_dereg_export_country');
  });

  it('surfaces miss suggestions and abbreviation fallback through faa_search_cancellations tool notice and documents 18-char width', async () => {
    initRegistryService({
      mirrorPath: path,
      databaseUrl: 'https://example.invalid/unused.zip',
      redactOwnerPii: true,
    });
    expect(searchCancellationsTool.input.shape.exportCountry.description).toMatch(/18/);

    const run = async (input: { exportCountry: string; serialNumber?: string }) => {
      const toolCtx = createMockContext({ errors: searchCancellationsTool.errors });
      const out = await searchCancellationsTool.handler(
        { ...input, limit: 25, offset: 0 },
        toolCtx,
      );
      const text = searchCancellationsTool.format?.(out)[0];
      return {
        out,
        notice: String(getEnrichment(toolCtx)?.notice ?? ''),
        text: text?.type === 'text' ? text.text : '',
      };
    };

    const sk = await run({ exportCountry: 'South Korea' });
    expect(sk.out.cancellations).toEqual([]);
    expect(sk.text).toBe('No matching cancellations.');
    expect(sk.notice).toContain('No stored export country starts with "South Korea".');
    expect(sk.notice).toContain(
      'Stored FAA spellings sharing a word: KOREA NORTH, KOREA REP OF (S)',
    );
    expect(sk.notice).not.toContain('SOUTH AFRICA');

    const uae = await run({ exportCountry: 'UAE' });
    expect(uae.notice).toContain('No stored export country starts with "UAE".');
    expect(uae.notice).toMatch(/abbreviat/i);

    const otherFilter = await run({
      exportCountry: 'United Arab Emirates',
      serialNumber: 'NO-SUCH-SN',
    });
    expect(otherFilter.notice).toContain('No cancellation rows matched the supplied filters.');
    expect(otherFilter.notice).not.toContain('No stored export country starts with');
  });
});

describe('registration status filter (#63)', () => {
  let path: string;
  let service: RegistryService;

  beforeEach(async () => {
    path = tempDbPath();
    await buildFixtureDb(path);
    service = openService(path, true);
    const handle = await service.mirrorInstance.raw();
    handle.exec(`
      UPDATE registration SET status_code = '7', state = 'TX', aircraft_type_code = '4', year_mfr = 2012
        WHERE n_number = '5RP';
      UPDATE registration SET status_code = '25', state = 'TX', aircraft_type_code = '6'
        WHERE n_number = '105HH';
    `);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    resetRegistryService();
    await service.mirrorInstance.close();
  });

  const search = (
    filters: Omit<RegistrationSearchFilters, 'limit' | 'offset'>,
    limit = 25,
    offset = 0,
  ) => service.searchRegistrations({ ...filters, limit, offset }, ctx);

  it('filters by exact status code (trimmed, case-insensitive) and accepts all 41 STATUS_CODE keys', async () => {
    expect((await search({ status: ' 7 ' })).items.map((r) => r.nNumber)).toEqual(['5RP']);
    expect((await search({ status: '25' })).items.map((r) => r.nNumber)).toEqual(['105HH']);
    expect((await search({ status: ' v ' })).items.map((r) => r.nNumber)).toEqual([
      '12345',
      '99SP',
    ]);
    // Blank status is unset alongside another filter.
    expect((await search({ status: '  ', state: 'TX' })).items.map((r) => r.nNumber)).toEqual([
      '5RP',
      '105HH',
    ]);
    // Every one of the 41 STATUS_CODE keys is accepted (zero-row codes return empty page).
    expect(Object.keys(STATUS_CODE)).toHaveLength(41);
    for (const code of Object.keys(STATUS_CODE)) {
      const res = await search({ status: code.toLowerCase() });
      expect(res.totalCount, code).toBeGreaterThanOrEqual(0);
    }
    expect(await search({ status: 'Z' })).toMatchObject({ totalCount: 0, items: [] });
  });

  it.each(['valid', '99', '0', '30', 'VV', 'Sale reported'])(
    'rejects unknown status %j with ValidationError reason invalid_status',
    async (status) => {
      await expect(search({ status, state: 'WA' })).rejects.toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: { reason: 'invalid_status' },
      });
    },
  );

  it('uses registration_status_code_idx selectively and suppresses it with unary + when appropriate', async () => {
    const handle = await service.mirrorInstance.raw();
    const { issued, plan: planOf } = capturePreparedQueries(handle, (sql) =>
      sql.includes('FROM registration AS r'),
    );

    for (const [filters, expectedIndex, expectUnaryPlus] of [
      [{ status: '7' }, 'registration_status_code_idx', false],
      [{ status: 'V' }, 'registration_status_code_idx', false],
      [{ status: '7', aircraftType: '4' }, 'registration_status_code_idx', false],
      [{ status: '7', yearManufacturedMin: 2000 }, 'registration_status_code_idx', false],
      [{ status: '7', state: 'TX' }, 'registration_status_code_idx', false],
      [{ status: 'V', manufacturerModelCode: '2072714' }, 'registration_mfr_mdl_code_idx', true],
      [{ status: 'V', state: 'WA' }, 'registration_state_idx', true],
      [{ status: 'V', serialNumber: '172S0001' }, 'idx_registration_serial_nocase', true],
      [{ status: 'V', makeModel: 'cessna' }, 'registration_fts', true],
      [{ status: '7', manufacturerModelCode: '2072714' }, 'registration_mfr_mdl_code_idx', true],
      [{ status: '7', serialNumber: 'SN-5RP' }, 'idx_registration_serial_nocase', true],
    ] as const) {
      issued.length = 0;
      await search(filters);
      expect(issued.length, JSON.stringify(filters)).toBeGreaterThanOrEqual(1);
      for (const stmt of issued) {
        if (expectUnaryPlus)
          expect(stmt.sql, JSON.stringify(filters)).toContain('+r.status_code = ?');
        else expect(stmt.sql, JSON.stringify(filters)).not.toContain('+r.status_code = ?');
        expect(planOf(stmt), `${JSON.stringify(filters)}\n${stmt.sql}`).toContain(expectedIndex);
      }
    }
  });

  it('wires status through faa_search_registrations tool, recoveries, and #58 active-file wording', async () => {
    initRegistryService({
      mirrorPath: path,
      databaseUrl: 'https://example.invalid/unused.zip',
      redactOwnerPii: true,
    });
    const toolCtx = createMockContext({ errors: searchRegistrationsTool.errors });
    const out = await searchRegistrationsTool.handler(
      { status: ' 7 ', limit: 25, offset: 0 },
      toolCtx,
    );
    expect(out.registrations.map((r) => r.nNumber)).toEqual(['5RP']);
    const block = searchRegistrationsTool.format?.(out)[0];
    expect(block?.type === 'text' ? block.text : '').toContain('Status: Sale reported (7)');

    await expect(
      searchRegistrationsTool.handler({ status: '   ', limit: 25, offset: 0 }, toolCtx),
    ).rejects.toMatchObject({ data: { reason: 'no_filters' } });

    await expect(
      searchRegistrationsTool.handler({ status: 'valid', limit: 25, offset: 0 }, toolCtx),
    ).rejects.toMatchObject({ data: { reason: 'invalid_status' } });

    const invalidStatusContract = searchRegistrationsTool.errors?.find(
      (e) => e.reason === 'invalid_status',
    );
    expect(invalidStatusContract?.thrownBy).toBe('service');
    expect(invalidStatusContract?.recovery).toMatch(/1–29/);
    expect(invalidStatusContract?.recovery).toMatch(/25/);

    const noFiltersContract = searchRegistrationsTool.errors?.find(
      (e) => e.reason === 'no_filters',
    );
    const ownerDisabledContract = searchRegistrationsTool.errors?.find(
      (e) => e.reason === 'owner_search_disabled',
    );
    expect(noFiltersContract?.recovery).toContain('status');
    expect(ownerDisabledContract?.recovery).toContain('status');
    expect(searchRegistrationsTool.description).toMatch(/active.*registry file/i);
    expect(searchRegistrationsTool.description).toMatch(/pending|sold|revoked/i);
  });
});

describe('registration kitManufacturer filter, kit fields, and shared redaction (#65)', () => {
  let path: string;
  let service: RegistryService;
  let handle: SqliteHandle;

  beforeEach(async () => {
    path = tempDbPath();
    await buildFixtureDb(path);
    service = openService(path, true);
    handle = await service.mirrorInstance.raw();
    markClassificationCurrent(handle);
    handle.exec(`
      INSERT INTO aircraft_ref
        (code, mfr, model, aircraft_type_code, builder_cert_code, manufacturer_redacted, model_redacted) VALUES
        ('0650001', 'PRIVATE BUILDER ONE', 'RV-7', '4', '1', 1, 0),
        ('0650002', 'PRIVATE BUILDER TWO', 'RV-7A', '4', '1', 1, 0),
        ('0650003', 'PRIVATE BUILDER THREE', 'CH 750', '4', '1', 1, 0),
        ('0650004', 'HIDDEN SELF KIT', 'DOE MODEL', '4', '1', 1, 1),
        ('0650005', 'STALE BUILDER', 'STALE MODEL', '4', '1', 0, 0),
        ('0650006', 'O''CONNOR BUILDER', 'OC-1', '4', '1', 1, 0),
        ('0650007', 'PAUL BUILDER', 'UL-1', '4', '1', 1, 0),
        ('0650008', 'LONG KIT BUILDER', 'LK-1', '4', '1', 1, 0);
      INSERT INTO registration
        (n_number, mfr_mdl_code, make, model, state, status_code, kit_mfr, kit_model) VALUES
        ('65A', '0650001', 'PRIVATE BUILDER ONE', 'RV-7', 'WA', 'V', 'VANS AIRCRAFT INC', 'RV-7'),
        ('65B', '0650002', 'PRIVATE BUILDER TWO', 'RV-7A', 'OR', '7', 'VANS ACFT INC', 'RV-7A'),
        ('65C', '0650003', 'PRIVATE BUILDER THREE', 'CH 750', 'WA', 'V', 'ZENITH AIRCRAFT CO', 'CH 750'),
        ('65D', '0650003', 'PRIVATE BUILDER THREE', 'CH 750', 'WA', 'V', 'ZENITH ACFT CO', 'CH 750'),
        ('65E', '0650003', 'PRIVATE BUILDER THREE', 'CH 750', 'WA', 'V', 'ZENITH AIRCRAFT', 'CH 750'),
        ('65F', '0650003', 'PRIVATE BUILDER THREE', 'CH 750', 'WA', 'V', 'ZENITH AIRCRAFT COMPANY', 'CH 750'),
        ('65G', '0650004', 'HIDDEN SELF KIT', 'DOE MODEL', 'WA', 'V', 'hidden self kit', 'doe model'),
        ('65H', '0650004', 'HIDDEN SELF KIT', 'DOE MODEL', 'WA', 'V', 'PUBLIC KIT BRAND', 'OTHER KIT MODEL'),
        ('65N', '0650005', 'STALE BUILDER', 'STALE MODEL', 'WA', 'V', 'stale builder', 'stale model'),
        ('65J', '0650006', 'O''CONNOR BUILDER', 'OC-1', 'WA', 'V', 'O''CONNOR BUILDER', 'OC-1'),
        ('65K', '0650007', 'PAUL BUILDER', 'UL-1', 'TX', 'V', 'OCONNOR KIT CO', 'OC-1'),
        ('65L', '0650007', 'PAUL BUILDER', 'UL-1', 'TX', 'V', 'PAUL''S AIRCRAFT & ULTRALIGHT', 'UL-1'),
        ('65M', '0650008', 'LONG KIT BUILDER', 'LK-1', 'WA', 'V', 'QUAD CITY ULTRALIGHT ACFT CORP', 'CHALLENGER');
    `);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    resetRegistryService();
    await service.mirrorInstance.close();
  });

  const search = (
    filters: Omit<RegistrationSearchFilters, 'limit' | 'offset'>,
    on = service,
    limit = 25,
    offset = 0,
  ) => on.searchRegistrations({ ...filters, limit, offset }, ctx);

  it('matches kitManufacturer prefixes, slices >30-char input, and handles apostrophe fallback safely', async () => {
    const vans = await search({ kitManufacturer: 'vans' });
    expect(vans.totalCount).toBe(2);
    expect(vans.items.map((r) => [r.nNumber, r.kitManufacturer, r.kitModel])).toEqual([
      ['65A', 'VANS AIRCRAFT INC', 'RV-7'],
      ['65B', 'VANS ACFT INC', 'RV-7A'],
    ]);

    const zenith = await search({ kitManufacturer: 'zenith' });
    expect(zenith.items.map((r) => r.nNumber)).toEqual(['65C', '65D', '65E', '65F']);

    // >30-char input slices to 30 chars (FAA KIT MFR width).
    const longKit = await search({
      kitManufacturer: 'Quad City Ultralight Acft Corp Extra Suffix',
    });
    expect(longKit.items.map((r) => r.nNumber)).toEqual(['65M']);

    // Van's and Van’s fall back to Vans.
    expect((await search({ kitManufacturer: "Van's" })).items.map((r) => r.nNumber)).toEqual([
      '65A',
      '65B',
    ]);
    expect((await search({ kitManufacturer: 'Van\u2019s' })).items.map((r) => r.nNumber)).toEqual([
      '65A',
      '65B',
    ]);

    // Paul's matches PAUL'S AIRCRAFT & ULTRALIGHT and does NOT fall back when another filter empties the page.
    expect((await search({ kitManufacturer: "Paul's" })).items.map((r) => r.nNumber)).toEqual([
      '65L',
    ]);
    handle.exec(`
      INSERT INTO registration (n_number, mfr_mdl_code, make, model, state, status_code, kit_mfr)
      VALUES ('65P', '0650007', 'PAUL BUILDER', 'UL-1', 'AK', 'V', 'PAULS KIT CO');
    `);
    expect((await search({ kitManufacturer: "Paul's", state: 'AK' })).totalCount).toBe(0);

    // Apostrophe-only input returns 0 rows (never all kit rows).
    expect((await search({ kitManufacturer: "'" })).totalCount).toBe(0);
    expect((await search({ kitManufacturer: "'''" })).totalCount).toBe(0);

    // Combined filters: kitManufacturer + makeModel + status.
    const combined = await search({ kitManufacturer: "Van's", makeModel: 'RV-7', status: '7' });
    expect(combined.totalCount).toBe(1);
    expect(combined.items.map((r) => r.nNumber)).toEqual(['65B']);
  });

  it('enforces the shared kit redaction invariant under classified-withheld and stale/missing classification', async () => {
    // 65G: kit_mfr repeats withheld make, kit_model repeats withheld model -> hidden everywhere.
    expect((await search({ kitManufacturer: 'hidden self' })).totalCount).toBe(0);
    const hiddenRow = (await search({ manufacturerModelCode: '0650004' })).items;
    expect(hiddenRow.find((r) => r.nNumber === '65G')).not.toHaveProperty('kitManufacturer');
    expect(hiddenRow.find((r) => r.nNumber === '65G')).not.toHaveProperty('kitModel');
    // 65H: public kit brand + non-matching kit model under same withheld builder -> visible!
    expect(hiddenRow.find((r) => r.nNumber === '65H')).toMatchObject({
      kitManufacturer: 'PUBLIC KIT BRAND',
      kitModel: 'OTHER KIT MODEL',
    });
    expect(await service.lookupRegistration('N65G', ctx)).not.toHaveProperty('kitManufacturer');
    expect(await service.lookupRegistration('N65G', ctx)).not.toHaveProperty('kitModel');

    // Hidden apostrophe kit_mfr ('O''CONNOR BUILDER') must NOT block fallback to visible 'OCONNOR KIT CO'.
    const oconnor = await search({ kitManufacturer: "O'Connor" });
    expect(oconnor.totalCount).toBe(1);
    expect(oconnor.items.map((r) => r.nNumber)).toEqual(['65K']);

    // Current classification: 65N is visible.
    expect((await search({ kitManufacturer: 'stale builder' })).totalCount).toBe(1);
    expect((await search({ manufacturerModelCode: '0650005' })).items[0]).toMatchObject({
      kitManufacturer: 'stale builder',
      kitModel: 'stale model',
    });

    // Stale classification (generation moved on): 65N fails closed on lookup, search rows, WHERE, and totalCount!
    handle.exec(`UPDATE ${REGISTRY_GENERATION_TABLE} SET generation = generation + 1`);
    expect((await search({ kitManufacturer: 'stale builder' })).totalCount).toBe(0);
    const staleSummary = (await search({ manufacturerModelCode: '0650005' })).items[0];
    expect(staleSummary).not.toHaveProperty('kitManufacturer');
    expect(staleSummary).not.toHaveProperty('kitModel');
    const staleLookup = await service.lookupRegistration('N65N', ctx);
    expect(staleLookup).not.toHaveProperty('kitManufacturer');
    expect(staleLookup).not.toHaveProperty('kitModel');

    // Missing classification record: 65N also fails closed on every surface.
    handle.exec('DELETE FROM registry_classification');
    expect((await search({ kitManufacturer: 'stale builder' })).totalCount).toBe(0);
    expect(await service.lookupRegistration('N65N', ctx)).not.toHaveProperty('kitManufacturer');

    // Public kit_mfr ('VANS AIRCRAFT INC') under private builder remains searchable even with missing classification!
    expect((await search({ kitManufacturer: 'vans' })).totalCount).toBe(2);

    // With redaction OFF, everything is visible and searchable.
    const open = openService(path, false);
    try {
      expect((await search({ kitManufacturer: 'hidden self' }, open)).totalCount).toBe(1);
      expect((await search({ kitManufacturer: 'stale builder' }, open)).totalCount).toBe(1);
      expect(
        (await search({ kitManufacturer: "O'Connor" }, open)).items.map((r) => r.nNumber),
      ).toEqual(['65J']);
    } finally {
      await open.mirrorInstance.close();
    }
  });

  it('uses idx_registration_kit_mfr_nocase for kitManufacturer queries', async () => {
    const { issued, plan } = capturePreparedQueries(handle, (sql) =>
      sql.includes('FROM registration AS r'),
    );

    await search({ kitManufacturer: 'vans' });
    expect(issued.map(({ sql }) => sql.startsWith('SELECT count(*)'))).toEqual([true, false]);
    for (const stmt of issued) {
      expect(plan(stmt), stmt.sql).toContain('idx_registration_kit_mfr_nocase');
    }
  });

  it('wires kitManufacturer, kit fields, format(), and #59/#65 descriptions through faa_search_registrations', async () => {
    initRegistryService({
      mirrorPath: path,
      databaseUrl: 'https://example.invalid/unused.zip',
      redactOwnerPii: true,
    });
    const toolCtx = createMockContext({ errors: searchRegistrationsTool.errors });
    const out = await searchRegistrationsTool.handler(
      { kitManufacturer: "Van's", limit: 25, offset: 0 },
      toolCtx,
    );
    expect(out.registrations).toHaveLength(2);
    expect(out.registrations[0]).toMatchObject({
      nNumber: '65A',
      kitManufacturer: 'VANS AIRCRAFT INC',
      kitModel: 'RV-7',
    });
    const effectiveSchema = searchRegistrationsTool.output.extend(
      searchRegistrationsTool.enrichment ?? {},
    );
    expect(() => effectiveSchema.parse({ ...out, ...getEnrichment(toolCtx) })).not.toThrow();
    const block = searchRegistrationsTool.format?.(out)[0];
    const text = block?.type === 'text' ? block.text : '';
    expect(text).toContain('Kit: VANS AIRCRAFT INC RV-7');

    // Blank kitManufacturer fails no_filters.
    await expect(
      searchRegistrationsTool.handler({ kitManufacturer: '  ', limit: 25, offset: 0 }, toolCtx),
    ).rejects.toMatchObject({ data: { reason: 'no_filters' } });

    // Descriptions & recoveries.
    const makeModelDesc = searchRegistrationsTool.input.shape.makeModel.description ?? '';
    expect(makeModelDesc).toMatch(/SR 22|adjacent/i);
    expect(makeModelDesc).toMatch(/kitManufacturer/);
    const noFiltersContract = searchRegistrationsTool.errors?.find(
      (e) => e.reason === 'no_filters',
    );
    const ownerDisabledContract = searchRegistrationsTool.errors?.find(
      (e) => e.reason === 'owner_search_disabled',
    );
    expect(noFiltersContract?.recovery).toContain('kitManufacturer');
    expect(ownerDisabledContract?.recovery).toContain('kitManufacturer');
  });
});
