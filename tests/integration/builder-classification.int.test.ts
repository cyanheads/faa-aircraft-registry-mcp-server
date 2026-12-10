/** @fileoverview Verify builder attribution from FAA CSV rows through the MCP response. */

import { createMockContext, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { registrationResource } from '@/mcp-server/resources/definitions/registration.resource.js';
import { getAircraftTypeTool } from '@/mcp-server/tools/definitions/get-aircraft-type.tool.js';
import { getRegistrationStatusTool } from '@/mcp-server/tools/definitions/get-registration-status.tool.js';
import { lookupRegistrationTool } from '@/mcp-server/tools/definitions/lookup-registration.tool.js';
import { searchAircraftTypesTool } from '@/mcp-server/tools/definitions/search-aircraft-types.tool.js';
import { searchCancellationsTool } from '@/mcp-server/tools/definitions/search-cancellations.tool.js';
import { searchRegistrationsTool } from '@/mcp-server/tools/definitions/search-registrations.tool.js';
import {
  getRegistryService,
  initRegistryService,
  resetRegistryService,
} from '@/services/registry/registry-service.js';
import { tempDbPath } from '../fixtures/build-fixture-db.js';
import { makeZip } from '../fixtures/make-zip.js';

describe('multipart builder model classification', () => {
  beforeAll(async () => {
    initRegistryService({
      databaseUrl: 'https://example.invalid/registry.zip',
      mirrorPath: tempDbPath(),
      redactOwnerPii: true,
    });
    const entries = {
      'ENGINE.txt': ['CODE,MFR,MODEL'],
      'RESERVED.txt': ['N-NUMBER'],
      'ACFTREF.txt': [
        'CODE,MFR,MODEL,TYPE-ACFT,BUILD-CERT-IND',
        '056TST1,JANE Q DOE / TESTBRAND,TESTBRAND SPORT,4,1',
        '056TST2,JANE Q DOE & TESTBRAND,TESTBRAND ULTRA,4,2',
        '056TST3,JANE Q DOE + TESTBRAND,TESTBRAND CLASSIC,4,1',
        '056TST4,JANE Q DOE / TESTBRAND,TESTBRAND MINI,4,1',
        '056TST5,JANE Q DOE / TESTBRAND,TESTBRAND XL,4,1',
        '056TST6,JANE Q DOE / TESTBRAND INC,DOE SPECIAL,4,1',
        '056TST7,JANE Q DOE / TESTBRAND INC,TESTBRAND ULTRALIGHT,4,1',
        '056TST8,JANE Q DOE / TESTBRAND INC,TESTBRAND BIPLANE,4,1',
        '056TST9,JANE Q DOE / TESTBRAND,TESTBRAND HYBRID,4,1',
        '056TSTA,JANE Q DOE / RICHARD ROE,ROE SPORT,4,1',
        '056TSTB,JANE Q DOE / TESTBRAND,TESTBRAND TRAINER,4,1',
      ],
      'MASTER.txt': [
        'N-NUMBER,MFR MDL CODE,NAME,TYPE REGISTRANT,OTHER NAMES(5),KIT MODEL',
        '901ZZ,056TST1,DOE JANE Q,1,,TESTBRAND SPORT',
        '902ZZ,056TST2,EXAMPLE CLUB,3,DOE JANE Q,',
        '903ZZ,056TST3,EXAMPLE CLUB,3,,',
        '904ZZ,056TST4,EXAMPLE CLUB,3,,',
        '905ZZ,056TST5,DOE JANE TESTBRAND,1,,TESTBRAND XL',
        '906ZZ,056TST6,DOE JANE Q,1,,DOE SPECIAL',
        '907ZZ,056TST7,DOE JANE Q,1,,',
        '908ZZ,056TST8,JANE Q DOE TESTBRAND INC,3,,',
        '909ZZ,056TST9,DOE JANE Q,1,HYBRID TESTBRAND,',
        '910ZZ,056TSTA,ROE RICHARD,1,,',
        '911ZZ,056TSTB,EXAMPLE CLUB,3,,',
      ],
      'DEREG.txt': [
        'N-NUMBER,MFR-MDL-CODE,NAME,OTHER-NAMES(5),CANCEL-DATE',
        '921ZZ,056TST3,DOE JANE Q,,20200101',
        '922ZZ,056TST4,EXAMPLE CLUB,DOE JANE Q,20200101',
        '923ZZ,056TST7,TESTBRAND INC,,20200101',
        '924ZZ,056TST8,DOE JANE Q,BIPLANE TESTBRAND,20200101',
        '925ZZ,056TSTA,DOE JANE Q,,20200101',
        '926ZZ,056TSTB,DOE JANE Q TESTBRAND,,20200101',
      ],
    };
    const zip = makeZip(
      Object.entries(entries).map(([name, rows]) => ({ name, data: Buffer.from(rows.join('\n')) })),
    );
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(zip));
    try {
      await getRegistryService().mirrorInstance.runSync({ mode: 'init' });
    } finally {
      fetch.mockRestore();
    }
  });

  afterAll(async () => {
    await getRegistryService().mirrorInstance.close();
    resetRegistryService();
  });

  it('withholds personal overlap, whole-name evidence and full identity matches', async () => {
    for (const [code, hiddenModel] of [
      ['056TST5', 'TESTBRAND XL'],
      ['056TST6', 'DOE SPECIAL'],
      ['056TST8', 'TESTBRAND BIPLANE'],
      ['056TST9', 'TESTBRAND HYBRID'],
      ['056TSTA', 'ROE SPORT'],
      ['056TSTB', 'TESTBRAND TRAINER'],
    ] as const) {
      const result = await runToolContract(getAircraftTypeTool, { code });
      expect(result.structuredContent).toMatchObject({ code });
      expect(result.structuredContent).not.toHaveProperty('model');
      expect(JSON.stringify(result.content)).not.toContain(hiddenModel);
    }
    const org = await runToolContract(getAircraftTypeTool, { code: '056TST8' });
    expect(org.structuredContent).toMatchObject({ manufacturer: 'JANE Q DOE / TESTBRAND INC' });
  });

  it('keeps kit-brand-only models visible while keeping personal builder names private', async () => {
    const registration = await runToolContract(lookupRegistrationTool, { nNumber: '901ZZ' });
    expect(registration.structuredContent).toMatchObject({
      model: 'TESTBRAND SPORT',
      kitModel: 'TESTBRAND SPORT',
    });
    expect(registration.structuredContent).not.toHaveProperty('make');
    expect(JSON.stringify(registration.content)).toContain('TESTBRAND SPORT');
    expect(JSON.stringify(registration.content)).not.toMatch(/JANE|DOE/);
    const resource = await registrationResource.handler(
      { nNumber: '901ZZ' },
      createMockContext({ errors: registrationResource.errors }),
    );
    expect(registrationResource.output?.parse(resource)).toMatchObject({
      model: 'TESTBRAND SPORT',
    });
    expect(resource).not.toHaveProperty('make');
    const matching = await runToolContract(searchRegistrationsTool, {
      manufacturerModelCode: '056TST1',
      makeModel: 'doe',
    });
    expect(matching.structuredContent).toMatchObject({ totalCount: 0, registrations: [] });
    const restored = await runToolContract(searchRegistrationsTool, {
      makeModel: 'testbrand sport',
    });
    expect(restored.structuredContent).toMatchObject({
      totalCount: 1,
      registrations: [{ nNumber: '901ZZ', model: 'TESTBRAND SPORT' }],
    });
    expect(JSON.stringify(restored.content)).toContain('TESTBRAND SPORT');
    for (const [code, model] of [
      ['056TST2', 'TESTBRAND ULTRA'],
      ['056TST3', 'TESTBRAND CLASSIC'],
      ['056TST4', 'TESTBRAND MINI'],
      ['056TST7', 'TESTBRAND ULTRALIGHT'],
    ] as const) {
      const type = await runToolContract(getAircraftTypeTool, { code });
      expect(type.structuredContent).toMatchObject({ code, model });
      expect(type.structuredContent).not.toHaveProperty('manufacturer');
      expect(JSON.stringify(type.content)).toContain(model);
      expect(JSON.stringify(type.content)).not.toMatch(/JANE|DOE/);
    }
  });

  it('restores the kit model on cancellation history and cancellation search', async () => {
    const status = await runToolContract(getRegistrationStatusTool, { nNumber: '921ZZ' });
    expect(status.structuredContent).toMatchObject({
      recordType: 'deregistered',
      model: 'TESTBRAND CLASSIC',
      cancellations: [{ manufacturerModelCode: '056TST3', model: 'TESTBRAND CLASSIC' }],
    });
    expect(status.structuredContent).not.toHaveProperty('make');
    const history = await runToolContract(searchCancellationsTool, {
      manufacturerModelCode: '056TST3',
    });
    expect(history.structuredContent).toMatchObject({
      totalCount: 1,
      cancellations: [{ nNumber: '921ZZ', model: 'TESTBRAND CLASSIC' }],
    });
    for (const result of [status, history]) {
      expect(JSON.stringify(result.content)).toContain('TESTBRAND CLASSIC');
      expect(JSON.stringify([result.structuredContent, result.content])).not.toMatch(/JANE|DOE/);
    }
  });

  it('paginates restored models on both surfaces and preserves search recovery', async () => {
    const filters = { query: 'testbrand', limit: 2 };
    const first = await runToolContract(searchAircraftTypesTool, filters);
    expect(first.structuredContent).toMatchObject({ totalCount: 6, cap: 2, nextOffset: 2 });
    const second = await runToolContract(searchAircraftTypesTool, { ...filters, offset: 2 });
    expect(second.structuredContent).toMatchObject({
      totalCount: 6,
      nextOffset: 4,
      aircraftTypes: [{ model: 'TESTBRAND MINI' }, { model: 'TESTBRAND SPORT' }],
    });
    expect(JSON.stringify(second.content)).toContain('TESTBRAND SPORT');
    const last = await runToolContract(searchAircraftTypesTool, { ...filters, offset: 4 });
    expect(last.structuredContent).not.toHaveProperty('nextOffset');
    expect(last.structuredContent).toMatchObject({
      aircraftTypes: [{ model: 'TESTBRAND ULTRA' }, { model: 'TESTBRAND ULTRALIGHT' }],
    });
    const past = await runToolContract(searchAircraftTypesTool, { ...filters, offset: 6 });
    expect(past.structuredContent).toMatchObject({ totalCount: 6, aircraftTypes: [] });
    expect(JSON.stringify(past.content)).toContain('Offset 6 is past the end');
    const empty = await runToolContract(searchAircraftTypesTool, { query: 'missing-brand' });
    expect(empty.structuredContent).toMatchObject({ totalCount: 0, aircraftTypes: [] });
    expect(JSON.stringify(empty.content)).toContain('No matching aircraft types.');
    const invalid = await runToolContract(searchAircraftTypesTool, {
      ...filters,
      aircraftType: '?',
    });
    expect(invalid.structuredContent).toMatchObject({
      error: { data: { reason: 'invalid_aircraft_type', recovery: { hint: expect.any(String) } } },
    });
    expect(JSON.stringify(invalid.content)).toContain('Provide aircraftType as one code');
  });
});
