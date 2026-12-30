/**
 * @fileoverview Optional NTSB requests through both registration-status surfaces.
 * @module tests/integration/ntsb.int.test
 */

import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getRegistrationStatusTool as tool } from '@/mcp-server/tools/definitions/get-registration-status.tool.js';
import {
  getRegistryService,
  initRegistryService,
  resetRegistryService,
} from '@/services/registry/registry-service.js';
import { buildFixtureDb, tempDbPath } from '../fixtures/build-fixture-db.js';

const request = { nNumber: ' n – 12345 ', includeAccidents: true };
const fetchCases = vi.fn<typeof fetch>();

beforeEach(async () => {
  vi.stubGlobal('fetch', fetchCases);
  const mirrorPath = tempDbPath();
  await buildFixtureDb(mirrorPath);
  initRegistryService({
    mirrorPath,
    databaseUrl: 'https://example.invalid/',
    redactOwnerPii: true,
    ntsbApiKey: 'operator-key',
  });
});

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  fetchCases.mockReset();
  await getRegistryService().mirrorInstance.close();
  resetRegistryService();
});

describe('NTSB aviation cases', () => {
  it('returns FAA status without disclosing the mark by default', async () => {
    const result = await runToolContract(tool, { nNumber: request.nNumber });
    expect(result.structuredContent).toMatchObject({
      nNumberDisplay: 'N12345',
      recordType: 'active',
    });
    expect(result.structuredContent).not.toHaveProperty('accidents');
    expect(JSON.stringify(result)).not.toMatch(/172S0001|NTSB/);
    expect(fetchCases).not.toHaveBeenCalled();
  });

  it('sends only the canonical mark and selects the correct aircraft and narrative', async () => {
    fetchCases.mockResolvedValueOnce(
      Response.json({
        data: [
          {
            ntsbNumber: 'CEN19MA141',
            eventType: 'Accident',
            eventDate: '2019-05-13',
            eventCity: 'Ketchikan',
            eventStateOrRegion: 'AK',
            highestInjuryLevel: 'Fatal',
            aircrafts: [
              {
                aircraftRegistrationNumber: 'N952DB',
                aircraftNumber: 1,
                aircraftAccidents: [{ damageLevel: 'Destroyed' }],
              },
              {
                aircraftRegistrationNumber: 'n-12345',
                aircraftNumber: 2,
                aircraftSerialNumber: '172s0001',
                aircraftMake: 'Cessna',
                aircraftModel: '172S',
                aircraftAmateurBuilt: false,
                aircraftAccidents: [{ damageLevel: 'Substantial' }],
                ownerName: 'PRIVATE',
              },
            ],
            narratives: [
              { aircraftNumber: 1, probableCause: 'PRIVATE' },
              { aircraftNumber: 2, probableCause: 'Icing', narrative: 'PRIVATE' },
            ],
          },
        ],
      }),
    );
    const result = await runToolContract(tool, request);
    const expected = {
      ntsbNumber: 'CEN19MA141',
      eventType: 'Accident',
      eventDate: '2019-05-13',
      city: 'Ketchikan',
      state: 'AK',
      highestInjury: 'Fatal',
      airframe: 'current',
      make: 'Cessna',
      model: '172S',
      damage: 'Substantial',
      probableCause: 'Icing',
    };
    expect(result.structuredContent).toMatchObject({ accidents: [expected] });
    const text = JSON.stringify(result.content);
    for (const value of Object.values(expected)) expect(text).toContain(value);
    expect(JSON.stringify(result)).not.toMatch(/PRIVATE|Destroyed|172S0001|operator-key/i);
    expect(fetchCases).toHaveBeenCalledTimes(1);
    const [url, init] = fetchCases.mock.calls[0] ?? [];
    expect(String(url)).toBe(
      'https://api.ntsb.gov/public/api/Aviation/v1/GetAviationCasesFiltered/?aircraftRegistrationNumber=N12345',
    );
    expect(init?.redirect).toBe('manual');
    expect(new Headers(init?.headers).get('Ocp-Apim-Subscription-Key')).toBe('operator-key');
    expect(tool.annotations?.openWorldHint).toBe(true);
  });

  it('never sends an invalid mark, a declined lookup, or a mark from a loading snapshot', async () => {
    const invalid = await runToolContract(tool, { ...request, nNumber: 'N0001' });
    expect(invalid.structuredContent).toMatchObject({
      error: { data: { reason: 'invalid_n_number' } },
    });
    expect(JSON.stringify(invalid.content)).toContain('N172SP');
    const declined = await runToolContract(tool, { ...request, includeAccidents: false });
    expect(declined.structuredContent).toMatchObject({ recordType: 'active' });
    expect(JSON.stringify(declined)).not.toContain('NTSB');
    const handle = await getRegistryService().mirrorInstance.raw();
    handle.exec("INSERT INTO registry_generation VALUES (1, 'fixture', 1, 1, NULL)");
    const loading = await runToolContract(tool, request);
    expect(loading.structuredContent).toMatchObject({
      error: { data: { reason: 'mirror_loading' } },
    });
    expect(JSON.stringify(loading.content)).toContain('loading');
    expect(fetchCases).not.toHaveBeenCalled();
  });

  it('does not require a key to serve the local record', async () => {
    await getRegistryService().mirrorInstance.close();
    const mirrorPath = tempDbPath();
    await buildFixtureDb(mirrorPath);
    initRegistryService({
      mirrorPath,
      databaseUrl: 'https://example.invalid/',
      redactOwnerPii: true,
    });
    const result = await runToolContract(tool, request);
    expect(result.structuredContent).toMatchObject({
      recordType: 'active',
      notice: expect.stringContaining('NTSB_API_KEY'),
    });
    expect(result.structuredContent).not.toHaveProperty('accidents');
    expect(JSON.stringify(result.content)).toContain('NTSB');
    expect(fetchCases).not.toHaveBeenCalled();
  });

  it('combines an upstream refusal with registration, charter and snapshot notices', async () => {
    const handle = await getRegistryService().mirrorInstance.raw();
    handle.exec(`
      UPDATE registration SET status_code='E' WHERE n_number='12345';
      INSERT INTO registry_generation VALUES (1, 'fixture', 1, 0, '2001-04-01');
      INSERT INTO registry_part135 VALUES (1, 1, '2001-03-28');
      INSERT INTO registry_doc_index VALUES (1, 1);
    `);
    fetchCases.mockResolvedValueOnce(new Response('PRIVATE operator-key', { status: 401 }));
    const result = await runToolContract(tool, request);
    expect(result.structuredContent).toMatchObject({
      part135Listings: [],
      recentDocuments: [],
      part135ListAsOf: '2001-03-28',
      dataAsOf: '2001-04-01',
      recordType: 'active',
      status: { code: 'E' },
    });
    expect(result.structuredContent).not.toHaveProperty('accidents');
    for (const surface of [result.structuredContent, result.content]) {
      const value = JSON.stringify(surface);
      expect(value).not.toMatch(/PRIVATE|operator-key/);
      for (const part of [
        'NTSB denied access',
        'not a valid registration',
        'illegal charter',
        'seven days old',
        '2001-03-28',
        '2001-04-01',
      ]) {
        expect(value).toContain(part);
      }
    }
    expect(fetchCases).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['N99999', 'unknown'],
    ['777RZ', 'reserved'],
    ['n-404er', 'deregistered'],
  ])(
    'looks up incidents for %s independently of active registration',
    async (nNumber, recordType) => {
      fetchCases.mockResolvedValueOnce(
        Response.json({
          data: [
            {
              eventType: 'Incident',
              aircrafts: [
                { aircraftRegistrationNumber: nNumber, aircraftSerialNumber: 'DEREG-SN' },
              ],
            },
          ],
        }),
      );
      const result = await runToolContract(tool, { ...request, nNumber });
      const airframe = recordType === 'deregistered' ? 'earlier' : 'unknown';
      expect(result.structuredContent).toMatchObject({
        recordType,
        accidents: [{ eventType: 'Incident', airframe }],
      });
      expect(JSON.stringify(result.content)).toContain('Incident');
      expect(JSON.stringify(result.content)).toContain(airframe);
    },
  );

  it('uses the served serial even when a later generation starts during the lookup', async () => {
    const handle = await getRegistryService().mirrorInstance.raw();
    fetchCases.mockImplementationOnce(async () => {
      handle.exec(
        "BEGIN; UPDATE registration SET serial_number='OTHER' WHERE n_number='12345'; COMMIT;",
      );
      return Response.json({
        data: [
          {
            eventType: 'Accident',
            aircrafts: [{ aircraftRegistrationNumber: 'N12345', aircraftSerialNumber: '172S0001' }],
          },
        ],
      });
    });
    const result = await runToolContract(tool, request);
    expect(result.structuredContent).toMatchObject({ accidents: [{ airframe: 'current' }] });
  });

  it('honors FAA builder privacy even for an explicit non-amateur flag', async () => {
    const handle = await getRegistryService().mirrorInstance.raw();
    handle.exec("UPDATE aircraft_ref SET manufacturer_redacted=1 WHERE code='2072714'");
    fetchCases.mockResolvedValueOnce(
      Response.json({
        data: [
          {
            eventType: 'Accident',
            aircrafts: [
              {
                aircraftRegistrationNumber: 'N12345',
                aircraftSerialNumber: '172S0001',
                aircraftAmateurBuilt: false,
                aircraftMake: 'PRIVATE',
                aircraftModel: 'PRIVATE',
              },
            ],
          },
        ],
      }),
    );
    const result = await runToolContract(tool, request);
    expect(result.structuredContent).toMatchObject({ accidents: [{ airframe: 'current' }] });
    expect(JSON.stringify(result)).not.toContain('PRIVATE');
  });

  it.each([204, 200])(
    'distinguishes HTTP %i with no cases from an unavailable lookup',
    async (status) => {
      fetchCases.mockResolvedValueOnce(
        status === 204 ? new Response(null, { status }) : Response.json({ data: [] }),
      );
      const result = await runToolContract(tool, request);
      expect(result.structuredContent).toMatchObject({ accidents: [] });
      expect(JSON.stringify(result.content)).toContain('No NTSB events listed under this mark');
      for (const surface of [result.structuredContent, result.content]) {
        expect(JSON.stringify(surface)).toContain('Damage may go unreported');
        expect(JSON.stringify(surface)).toContain('other marks');
      }
    },
  );

  it.each([
    [302, 'HTTP 302'],
    [200, 'unusable'],
    [403, 'denied access'],
    [429, 'HTTP 429'],
  ] as const)(
    'leaves history unknown on HTTP %i with no usable response',
    async (status, reason) => {
      fetchCases.mockResolvedValueOnce(
        new Response('PRIVATE', {
          status,
          headers: { Location: 'https://example.invalid/', 'Retry-After': '99' },
        }),
      );
      const result = await runToolContract(tool, request);
      expect(result.structuredContent).not.toHaveProperty('accidents');
      for (const surface of [result.structuredContent, result.content]) {
        expect(JSON.stringify(surface)).toContain(reason);
        expect(JSON.stringify(surface)).not.toContain('PRIVATE');
      }
      expect(fetchCases).toHaveBeenCalledTimes(1);
    },
  );

  it('retries a transient failure once under the original deadline', async () => {
    vi.useFakeTimers();
    const started = Promise.withResolvers<void>();
    fetchCases
      .mockImplementationOnce(async () => {
        started.resolve();
        throw new TypeError('PRIVATE');
      })
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    const pending = runToolContract(tool, request);
    await started.promise;
    await vi.advanceTimersByTimeAsync(2000);
    const result = await pending;
    expect(result.structuredContent).toMatchObject({ accidents: [] });
    expect(fetchCases).toHaveBeenCalledTimes(2);
    expect(fetchCases.mock.calls[0]?.[1]?.signal).toBe(fetchCases.mock.calls[1]?.[1]?.signal);
  });

  it.each(['deadline', 'caller'])('stops a pending request on %s cancellation', async (kind) => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const started = Promise.withResolvers<void>();
    fetchCases.mockImplementationOnce(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
          started.resolve();
        }),
    );
    const pending = runToolContract(tool, request, { context: { signal: controller.signal } });
    await started.promise;
    if (kind === 'caller') controller.abort();
    else await vi.advanceTimersByTimeAsync(15_000);
    const result = await pending;
    expect(fetchCases).toHaveBeenCalledTimes(1);
    if (kind === 'caller') {
      expect(result.structuredContent).toMatchObject({
        error: { code: JsonRpcErrorCode.RequestCancelled },
      });
      expect(JSON.stringify(result.content)).toMatch(/abort/i);
    } else {
      expect(result.structuredContent).toMatchObject({
        recordType: 'active',
        notice: expect.stringContaining('timed out'),
      });
      expect(result.structuredContent).not.toHaveProperty('accidents');
      expect(JSON.stringify(result.content)).toContain('timed out');
    }
  });
});
