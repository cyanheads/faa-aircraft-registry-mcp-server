/**
 * @fileoverview Service and wire-contract tests for `groupBy` aggregation on
 * `faa_search_registrations` and `faa_search_cancellations`: all 7 registration
 * dimensions, all 6 cancellation dimensions (1-dim and 2-dim), NULL+0 year
 * merging, cancelYear extraction, blank sorting and formatting, raw
 * airworthiness class `'0'`, builder redaction + fail-closed classification on
 * `manufacturerModelCode`, validation (`invalid_group_by`, schema boundaries,
 * `no_filters`), paging/past-end/0-match/Mode S/exportCountryMiss, and
 * backwards compatibility when `groupBy` is omitted.
 * @module tests/services/group-by.test
 */

import { rmSync } from 'node:fs';
import { dirname } from 'node:path';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, getEnrichment, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { searchCancellationsTool } from '@/mcp-server/tools/definitions/search-cancellations.tool.js';
import { searchRegistrationsTool } from '@/mcp-server/tools/definitions/search-registrations.tool.js';
import {
  getRegistryService,
  initRegistryService,
  RegistryService,
  resetRegistryService,
} from '@/services/registry/registry-service.js';
import {
  buildFixtureDb,
  markClassificationCurrent,
  tempDbPath,
} from '../fixtures/build-fixture-db.js';

const openService = (mirrorPath: string, redactOwnerPii: boolean) =>
  new RegistryService({
    mirrorPath,
    databaseUrl: 'https://example.invalid/unused.zip',
    redactOwnerPii,
  });

const surfaces = (result: { structuredContent?: unknown; content: unknown }) =>
  JSON.stringify([result.structuredContent, result.content]);

describe('groupBy on faa_search_registrations and faa_search_cancellations (#66)', () => {
  let dbPath: string;

  beforeAll(async () => {
    dbPath = tempDbPath();
    await buildFixtureDb(dbPath);
    initRegistryService({
      redactOwnerPii: true,
      mirrorPath: dbPath,
      databaseUrl: 'https://example.invalid/unused.zip',
    });
    const handle = await getRegistryService().mirrorInstance.raw();
    markClassificationCurrent(handle);

    // Seed extra rows covering all 7 registration dimensions and 6 cancellation dimensions,
    // including NULL/0 years, blank strings, raw airworthiness '0', builder redaction, and ties.
    handle.transaction(() => {
      handle.exec(`
        INSERT INTO aircraft_ref
          (code, mfr, model, aircraft_type_code, builder_cert_code, manufacturer_redacted, model_redacted)
        VALUES
          ('056HID1', 'PRIVATE BUILDER', 'PRIVATE MODEL', '4', '1', 1, 1),
          ('056PUB1', 'PUBLIC KIT INC', 'PK-2', '4', '1', 0, 0);
        INSERT INTO aircraft_ref_fts (code, mfr, model) VALUES
          ('056HID1', 'PRIVATE BUILDER', 'PRIVATE MODEL'),
          ('056PUB1', 'PUBLIC KIT INC', 'PK-2');

        INSERT INTO registration (
          n_number, serial_number, mfr_mdl_code, eng_mfr_mdl_code, make, model,
          aircraft_type_code, year_mfr, state, airworthiness_class_code, status_code, kit_mfr
        ) VALUES
          ('201GB', 'GB-1', '2072714', '41514', 'CESSNA', '172S', '4', 2008, 'TX', '1', 'V', NULL),
          ('202GB', 'GB-2', '2072714', '41514', 'CESSNA', '172S', '4', 2008, 'TX', '0', 'V', NULL),
          ('203GB', 'GB-3', '2072714', '41514', 'CESSNA', '172S', '4', 0, '  ', '4', '7', NULL),
          ('204GB', 'GB-4', '2072714', '', 'CESSNA', '172S', '4', NULL, '', '', '7', NULL),
          ('205GB', 'GB-5', '056HID1', '41514', 'PRIVATE BUILDER', 'PRIVATE MODEL', '4', 2020, 'OR', '4', 'V', 'PRIVATE BUILDER'),
          ('206GB', 'GB-6', '056PUB1', '41514', 'PUBLIC KIT INC', 'PK-2', '4', 2020, 'OR', '4', 'V', 'PUBLIC KIT INC'),
          ('207GB', 'GB-7', '9999999', NULL, NULL, NULL, '6', 2010, 'AK', '1', 'V', NULL);

        INSERT INTO dereg (
          n_number, serial_number, mfr_mdl_code, status_code, cancel_date,
          export_country, year_mfr, airworthiness_class_code,
          owner_name, street, city, state, zip
        ) VALUES
          ('701GB', 'GB-C1', '2072714', 'V', '2021-04-01', 'CANADA', 2008, '1', 'SECRET DEREG OWNER', '1 SECRET WAY', 'HIDDEN', 'WA', '98001'),
          ('702GB', 'GB-C2', '2072714', 'V', '2021-09-15', 'CANADA', 0, '0', 'SECRET DEREG OWNER', '1 SECRET WAY', 'HIDDEN', 'WA', '98001'),
          ('703GB', 'GB-C3', '056HID1', '16', '2021-10-20', '  ', NULL, '', 'SECRET DEREG OWNER', '1 SECRET WAY', 'HIDDEN', 'WA', '98001'),
          ('704GB', 'GB-C4', '056PUB1', '16', '2022-03-10', 'MEXICO', 2015, '4', 'SECRET DEREG OWNER', '1 SECRET WAY', 'HIDDEN', 'WA', '98001'),
          ('705GB', 'GB-C5', '056PUB1', 'V', NULL, NULL, 2015, NULL, 'SECRET DEREG OWNER', '1 SECRET WAY', 'HIDDEN', 'WA', '98001'),
          ('706GB', 'GB-C6', '056PUB1', 'V', '    ', 'MEXICO', 2015, '4', 'SECRET DEREG OWNER', '1 SECRET WAY', 'HIDDEN', 'WA', '98001');
      `);
    });
  });

  afterAll(async () => {
    await getRegistryService().mirrorInstance.close();
    resetRegistryService();
    rmSync(dirname(dbPath), { recursive: true, force: true });
  });

  describe('registration groupBy — all 7 dimensions and 2-dim combinations', () => {
    it('groups by state (merging blank/whitespace/NULL, sorting blank last, rendering (blank))', async () => {
      const result = await runToolContract(searchRegistrationsTool, {
        manufacturerModelCode: '2072714',
        groupBy: ['state'],
      });
      expect(result.isError, surfaces(result)).not.toBe(true);
      expect(result.structuredContent).toMatchObject({
        registrations: [],
        groupBy: ['state'],
        totalCount: 6,
        groupCount: 3,
        groups: [{ state: 'TX', count: 2 }, { state: 'WA', count: 2 }, { count: 2 }],
      });
      const blankGroup = (result.structuredContent as { groups: Record<string, unknown>[] })
        .groups[2];
      expect(blankGroup).not.toHaveProperty('state');
      const text = result.content.map((c) => (c.type === 'text' ? c.text : '')).join('\n');
      expect(text).toContain('TX');
      expect(text).toContain('WA');
      expect(text).toContain('(blank)');
    });

    it('groups by yearManufactured merging NULL and 0 into one omitted-key group sorted last', async () => {
      const result = await runToolContract(searchRegistrationsTool, {
        manufacturerModelCode: '2072714',
        groupBy: ['yearManufactured'],
      });
      expect(result.isError, surfaces(result)).not.toBe(true);
      expect(result.structuredContent).toMatchObject({
        registrations: [],
        groupBy: ['yearManufactured'],
        totalCount: 6,
        groupCount: 3,
        groups: [
          { yearManufactured: 2008, count: 3 },
          { count: 2 },
          { yearManufactured: 2015, count: 1 },
        ],
      });
      const missingGroup = (result.structuredContent as { groups: Record<string, unknown>[] })
        .groups[1];
      expect(missingGroup).not.toHaveProperty('yearManufactured');
    });

    it('groups by airworthinessClass preserving raw "0" without label and omitting blank', async () => {
      const result = await runToolContract(searchRegistrationsTool, {
        manufacturerModelCode: '2072714',
        groupBy: ['airworthinessClass'],
      });
      expect(result.isError, surfaces(result)).not.toBe(true);
      expect(result.structuredContent).toMatchObject({
        totalCount: 6,
        groupCount: 4,
        groups: [
          { airworthinessClass: { code: '1', label: 'Standard' }, count: 3 },
          { airworthinessClass: { code: '0' }, count: 1 },
          { airworthinessClass: { code: '4', label: 'Experimental' }, count: 1 },
          { count: 1 },
        ],
      });
      const zeroGroup = (
        result.structuredContent as { groups: { airworthinessClass?: Record<string, unknown> }[] }
      ).groups[1];
      expect(zeroGroup?.airworthinessClass).toEqual({ code: '0' });
      expect(zeroGroup?.airworthinessClass).not.toHaveProperty('label');
    });

    it('groups by status, aircraftType, and engineManufacturerModelCode', async () => {
      const byStatus = await runToolContract(searchRegistrationsTool, {
        manufacturerModelCode: '2072714',
        groupBy: ['status'],
      });
      expect(byStatus.structuredContent).toMatchObject({
        totalCount: 6,
        groupCount: 2,
        groups: [
          { status: { code: 'V', label: 'Valid registration' }, count: 4 },
          { status: { code: '7', label: 'Sale reported' }, count: 2 },
        ],
      });

      const byAircraftType = await runToolContract(searchRegistrationsTool, {
        status: 'V',
        groupBy: ['aircraftType'],
      });
      expect(byAircraftType.isError, surfaces(byAircraftType)).not.toBe(true);
      const acBody = byAircraftType.structuredContent as {
        totalCount: number;
        groupCount: number;
        groups: { aircraftType?: { code: string; label?: string }; count: number }[];
      };
      expect(acBody.groups.reduce((acc, g) => acc + g.count, 0)).toBe(acBody.totalCount);
      expect(acBody.groups).toEqual([
        { aircraftType: { code: '4', label: 'Fixed-wing single-engine' }, count: 6 },
        { aircraftType: { code: '6', label: 'Rotorcraft' }, count: 2 },
        { count: 1 },
      ]);

      const byEngine = await runToolContract(searchRegistrationsTool, {
        manufacturerModelCode: '2072714',
        groupBy: ['engineManufacturerModelCode'],
      });
      expect(byEngine.structuredContent).toMatchObject({
        totalCount: 6,
        groupCount: 2,
        groups: [{ engineManufacturerModelCode: '41514', count: 5 }, { count: 1 }],
      });
    });

    it('groups by manufacturerModelCode joining aircraft_ref on paged slice with redaction and 2-dim tie-breaking', async () => {
      const result = await runToolContract(searchRegistrationsTool, {
        state: 'OR',
        groupBy: ['manufacturerModelCode', 'status'],
      });
      expect(result.isError, surfaces(result)).not.toBe(true);
      expect(result.structuredContent).toMatchObject({
        totalCount: 2,
        groupCount: 2,
        groups: [
          // 056HID1 sorts before 056PUB1 on equal count (1), with make/model redacted on 056HID1.
          {
            manufacturerModelCode: '056HID1',
            status: { code: 'V', label: 'Valid registration' },
            count: 1,
          },
          {
            manufacturerModelCode: '056PUB1',
            make: 'PUBLIC KIT INC',
            model: 'PK-2',
            status: { code: 'V', label: 'Valid registration' },
            count: 1,
          },
        ],
      });
      const hidden = (result.structuredContent as { groups: Record<string, unknown>[] }).groups[0];
      expect(hidden).not.toHaveProperty('make');
      expect(hidden).not.toHaveProperty('model');
      expect(surfaces(result)).not.toContain('PRIVATE BUILDER');
      expect(surfaces(result)).not.toContain('PRIVATE MODEL');
    });

    it('fails closed on builder-cert 1/2 make/model when registry_classification is missing or stale', async () => {
      const handle = await getRegistryService().mirrorInstance.raw();
      const assertFailClosed = async () => {
        const regRes = await runToolContract(searchRegistrationsTool, {
          state: 'OR',
          groupBy: ['manufacturerModelCode'],
        });
        const cancelRes = await runToolContract(searchCancellationsTool, {
          cancelDateFrom: '2021-01-01',
          cancelDateTo: '2022-04-01',
          groupBy: ['manufacturerModelCode'],
        });
        for (const result of [regRes, cancelRes]) {
          expect(result.isError, surfaces(result)).not.toBe(true);
          const groups = (result.structuredContent as { groups: Record<string, unknown>[] }).groups;
          for (const group of groups) {
            if (
              group.manufacturerModelCode === '056HID1' ||
              group.manufacturerModelCode === '056PUB1'
            ) {
              expect(group).not.toHaveProperty('make');
              expect(group).not.toHaveProperty('model');
            }
          }
          expect(surfaces(result)).not.toContain('PUBLIC KIT INC');
          expect(surfaces(result)).not.toContain('PK-2');
        }
      };

      try {
        // Missing classification record
        handle.exec('DELETE FROM registry_classification');
        await assertFailClosed();

        // Stale classification rule
        markClassificationCurrent(handle, 0);
        await assertFailClosed();

        // Stale classification generation (served generation moved past classified generation)
        markClassificationCurrent(handle);
        handle.exec('UPDATE registry_classification SET generation = generation + 99 WHERE id = 1');
        await assertFailClosed();
      } finally {
        markClassificationCurrent(handle);
      }
    });

    it('shows builder-cert make/model on manufacturerModelCode groups when redaction is off while keeping DEREG PII absent', async () => {
      const open = openService(dbPath, false);
      const ctx = createMockContext();
      try {
        const regPage = await open.searchRegistrationGroups(
          { state: 'OR', groupBy: ['manufacturerModelCode'], limit: 25, offset: 0 },
          ctx,
        );
        expect(regPage.items).toEqual([
          {
            manufacturerModelCode: '056HID1',
            make: 'PRIVATE BUILDER',
            model: 'PRIVATE MODEL',
            count: 1,
          },
          {
            manufacturerModelCode: '056PUB1',
            make: 'PUBLIC KIT INC',
            model: 'PK-2',
            count: 1,
          },
        ]);

        const cancelPage = await open.searchCancellationGroups(
          {
            cancelDateFrom: '2021-01-01',
            cancelDateTo: '2022-04-01',
            groupBy: ['manufacturerModelCode'],
            limit: 25,
            offset: 0,
          },
          ctx,
        );
        expect(cancelPage.items).toEqual([
          { manufacturerModelCode: '2072714', make: 'CESSNA', model: '172S', count: 2 },
          {
            manufacturerModelCode: '056HID1',
            make: 'PRIVATE BUILDER',
            model: 'PRIVATE MODEL',
            count: 1,
          },
          {
            manufacturerModelCode: '056PUB1',
            make: 'PUBLIC KIT INC',
            model: 'PK-2',
            count: 1,
          },
        ]);
        expect(JSON.stringify(cancelPage)).not.toContain('SECRET DEREG OWNER');
        expect(JSON.stringify(cancelPage)).not.toContain('1 SECRET WAY');
      } finally {
        await open.mirrorInstance.close();
      }
    });

    it('gates makeModel and kitManufacturer under redaction BEFORE grouping', async () => {
      const hiddenMakeModel = await runToolContract(searchRegistrationsTool, {
        makeModel: 'PRIVATE',
        groupBy: ['state'],
      });
      expect(hiddenMakeModel.structuredContent).toMatchObject({
        registrations: [],
        groupBy: ['state'],
        groups: [],
        totalCount: 0,
        groupCount: 0,
      });

      const hiddenKit = await runToolContract(searchRegistrationsTool, {
        kitManufacturer: 'PRIVATE',
        groupBy: ['state'],
      });
      expect(hiddenKit.structuredContent).toMatchObject({
        registrations: [],
        groupBy: ['state'],
        groups: [],
        totalCount: 0,
        groupCount: 0,
      });

      const publicKit = await runToolContract(searchRegistrationsTool, {
        kitManufacturer: 'PUBLIC KIT',
        groupBy: ['state'],
      });
      expect(publicKit.structuredContent).toMatchObject({
        totalCount: 1,
        groupCount: 1,
        groups: [{ state: 'OR', count: 1 }],
      });
    });
  });

  describe('cancellation groupBy — all 6 dimensions, 2-dim, redaction, and no PII', () => {
    it('groups by exportCountry + cancelYear (4-digit int, undated/blank omitted, no owner PII)', async () => {
      const result = await runToolContract(searchCancellationsTool, {
        cancelDateFrom: '2021-01-01',
        groupBy: ['exportCountry', 'cancelYear'],
      });
      expect(result.isError, surfaces(result)).not.toBe(true);
      expect(result.structuredContent).toMatchObject({
        cancellations: [],
        groupBy: ['exportCountry', 'cancelYear'],
        totalCount: 5,
        groupCount: 4,
        groups: [
          { exportCountry: 'CANADA', cancelYear: 2021, count: 2 },
          { exportCountry: 'MEXICO', cancelYear: 2022, count: 1 },
          { cancelYear: 2021, count: 1 },
          { cancelYear: 2022, count: 1 },
        ],
      });
      expect(surfaces(result)).not.toContain('SECRET DEREG OWNER');
      expect(surfaces(result)).not.toContain('1 SECRET WAY');
    });

    it('groups by cancelYear omitting NULL and whitespace-only cancel_date, and groups by yearManufactured merging 0+NULL', async () => {
      const byCancelYear = await runToolContract(searchCancellationsTool, {
        manufacturerModelCode: '056PUB1',
        groupBy: ['cancelYear'],
      });
      expect(byCancelYear.isError, surfaces(byCancelYear)).not.toBe(true);
      expect(byCancelYear.structuredContent).toMatchObject({
        totalCount: 3,
        groupCount: 2,
        groups: [{ count: 2 }, { cancelYear: 2022, count: 1 }],
      });
      expect(
        (byCancelYear.structuredContent as { groups: Record<string, unknown>[] }).groups[0],
      ).not.toHaveProperty('cancelYear');

      const byYearMfr = await runToolContract(searchCancellationsTool, {
        cancelDateFrom: '2021-01-01',
        cancelDateTo: '2021-12-31',
        groupBy: ['yearManufactured'],
      });
      expect(byYearMfr.structuredContent).toMatchObject({
        totalCount: 3,
        groupCount: 2,
        groups: [{ count: 2 }, { yearManufactured: 2008, count: 1 }],
      });
    });

    it('groups cancellations by status, airworthinessClass (raw "0" without label), and manufacturerModelCode (redacted)', async () => {
      const byClass = await runToolContract(searchCancellationsTool, {
        cancelDateFrom: '2021-01-01',
        cancelDateTo: '2021-12-31',
        groupBy: ['airworthinessClass'],
      });
      expect(byClass.structuredContent).toMatchObject({
        totalCount: 3,
        groupCount: 3,
        groups: [
          { airworthinessClass: { code: '0' }, count: 1 },
          { airworthinessClass: { code: '1', label: 'Standard' }, count: 1 },
          { count: 1 },
        ],
      });
      expect(
        (
          byClass.structuredContent as {
            groups: { airworthinessClass?: Record<string, unknown> }[];
          }
        ).groups[0]?.airworthinessClass,
      ).toEqual({ code: '0' });

      const byStatus = await runToolContract(searchCancellationsTool, {
        cancelDateFrom: '2021-01-01',
        cancelDateTo: '2021-12-31',
        groupBy: ['status'],
      });
      expect(byStatus.structuredContent).toMatchObject({
        totalCount: 3,
        groupCount: 2,
        groups: [
          { status: { code: 'V', label: 'Valid registration' }, count: 2 },
          {
            status: { code: '16', label: 'Registration Expired – Pending Cancellation' },
            count: 1,
          },
        ],
      });

      const byMfr = await runToolContract(searchCancellationsTool, {
        cancelDateFrom: '2021-01-01',
        cancelDateTo: '2022-04-01',
        groupBy: ['manufacturerModelCode'],
      });
      expect(byMfr.structuredContent).toMatchObject({
        totalCount: 4,
        groupCount: 3,
        groups: [
          { manufacturerModelCode: '2072714', make: 'CESSNA', model: '172S', count: 2 },
          { manufacturerModelCode: '056HID1', count: 1 },
          { manufacturerModelCode: '056PUB1', make: 'PUBLIC KIT INC', model: 'PK-2', count: 1 },
        ],
      });
      expect(surfaces(byMfr)).not.toContain('PRIVATE BUILDER');
      expect(surfaces(byMfr)).not.toContain('PRIVATE MODEL');
      expect(surfaces(byMfr)).not.toContain('SECRET DEREG OWNER');
    });
  });

  describe('validation, paging, 0-match notices, and ungrouped parity', () => {
    it('rejects empty, >2, and unknown groupBy at schema boundary, and duplicates as invalid_group_by', async () => {
      for (const [tool, filter, dup, bad] of [
        [searchRegistrationsTool, { state: 'WA' }, ['state', 'state'], 'exportCountry'],
        [
          searchCancellationsTool,
          { exportCountry: 'CANADA' },
          ['exportCountry', 'exportCountry'],
          'state',
        ],
      ] as const) {
        for (const invalid of [
          [],
          ['status', 'yearManufactured', 'manufacturerModelCode'],
          [bad],
        ]) {
          const res = await runToolContract(tool, {
            ...filter,
            groupBy: invalid as unknown as never,
          });
          expect(res.isError).toBe(true);
          expect(res.structuredContent).toMatchObject({
            error: {
              code: JsonRpcErrorCode.InvalidParams,
              data: { reason: 'invalid_arguments' },
            },
          });
        }

        const dupRes = await runToolContract(tool, {
          ...filter,
          groupBy: dup as unknown as never,
        });
        expect(dupRes.isError).toBe(true);
        expect(dupRes.structuredContent).toMatchObject({
          error: {
            code: JsonRpcErrorCode.ValidationError,
            data: {
              reason: 'invalid_group_by',
              recovery: { hint: expect.stringContaining('distinct dimensions') },
            },
          },
        });
      }
    });

    it('still rejects groupBy alone with no_filters on both tools', async () => {
      const regRes = await runToolContract(searchRegistrationsTool, { groupBy: ['state'] });
      expect(regRes.isError).toBe(true);
      expect(regRes.structuredContent).toMatchObject({
        error: { code: JsonRpcErrorCode.ValidationError, data: { reason: 'no_filters' } },
      });

      const cancelRes = await runToolContract(searchCancellationsTool, {
        groupBy: ['exportCountry'],
      });
      expect(cancelRes.isError).toBe(true);
      expect(cancelRes.structuredContent).toMatchObject({
        error: { code: JsonRpcErrorCode.ValidationError, data: { reason: 'no_filters' } },
      });
    });

    it('pages over groups with groupCount, nextOffset, truncated, past-end notice, and totalCount sum', async () => {
      const p1 = await runToolContract(searchRegistrationsTool, {
        manufacturerModelCode: '2072714',
        groupBy: ['state'],
        limit: 2,
        offset: 0,
      });
      expect(p1.structuredContent).toMatchObject({
        totalCount: 6,
        groupCount: 3,
        nextOffset: 2,
        shown: 2,
        cap: 2,
        truncated: true,
        notice: expect.stringContaining('Showing 2 of 3 groups (6 matching records)'),
      });

      const p2 = await runToolContract(searchRegistrationsTool, {
        manufacturerModelCode: '2072714',
        groupBy: ['state'],
        limit: 2,
        offset: 2,
      });
      expect(p2.structuredContent).toMatchObject({
        totalCount: 6,
        groupCount: 3,
        groups: [{ count: 2 }],
      });
      expect(p2.structuredContent).not.toHaveProperty('nextOffset');
      expect(p2.structuredContent).not.toHaveProperty('truncated');

      const past = await runToolContract(searchRegistrationsTool, {
        manufacturerModelCode: '2072714',
        groupBy: ['state'],
        limit: 2,
        offset: 5,
      });
      expect(past.structuredContent).toMatchObject({
        registrations: [],
        groupBy: ['state'],
        groups: [],
        totalCount: 6,
        groupCount: 3,
        notice: expect.stringContaining('past the end'),
      });
      const pastNotice = (past.structuredContent as { notice: string }).notice;
      expect(pastNotice).toContain('3 groups');
      expect(pastNotice).toContain('6 matching records');
    });

    it('preserves encodedNNumber + Mode S notice and exportCountryMiss when totalCount === 0 with groupBy', async () => {
      const modeS = await runToolContract(searchRegistrationsTool, {
        modeSCode: 'A4A638',
        groupBy: ['state'],
      });
      expect(modeS.isError, surfaces(modeS)).not.toBe(true);
      expect(modeS.structuredContent).toMatchObject({
        registrations: [],
        groupBy: ['state'],
        groups: [],
        totalCount: 0,
        groupCount: 0,
        encodedNNumber: 'N399WM',
        notice: expect.stringContaining('Mode S code A4A638 encodes N399WM'),
      });

      const countryMiss = await runToolContract(searchCancellationsTool, {
        exportCountry: 'SOUTH KOREA',
        groupBy: ['cancelYear'],
      });
      expect(countryMiss.isError, surfaces(countryMiss)).not.toBe(true);
      expect(countryMiss.structuredContent).toMatchObject({
        cancellations: [],
        groupBy: ['cancelYear'],
        groups: [],
        totalCount: 0,
        groupCount: 0,
        notice: expect.stringContaining('KOREA REP OF (S)'),
      });
    });

    it('omits groupBy, groups, and groupCount completely when groupBy is not passed', async () => {
      const regCtx = createMockContext({ errors: searchRegistrationsTool.errors });
      const regOut = await searchRegistrationsTool.handler(
        { state: 'WA', limit: 25, offset: 0 },
        regCtx,
      );
      expect(regOut).not.toHaveProperty('groupBy');
      expect(regOut).not.toHaveProperty('groups');
      expect(getEnrichment(regCtx)).not.toHaveProperty('groupCount');

      const cancelCtx = createMockContext({ errors: searchCancellationsTool.errors });
      const cancelOut = await searchCancellationsTool.handler(
        { exportCountry: 'CANADA', limit: 25, offset: 0 },
        cancelCtx,
      );
      expect(cancelOut).not.toHaveProperty('groupBy');
      expect(cancelOut).not.toHaveProperty('groups');
      expect(getEnrichment(cancelCtx)).not.toHaveProperty('groupCount');
    });
  });
});
