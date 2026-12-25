/**
 * @fileoverview Behavior tests for the registry service over a synthetic fixture
 * DB — N-number normalization, the owner-PII redaction gate in both modes
 * (including owner-search disablement), the active/deregistered/reserved/unknown
 * status split, capped-search truncation disclosure, and sparse-record handling.
 * @module tests/services/registry-service.test
 */

import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { RegistryService } from '@/services/registry/registry-service.js';
import { buildFixtureDb, tempDbPath } from '../fixtures/build-fixture-db.js';

const ctx = createMockContext();

/** Build a service pointed at a freshly-seeded fixture DB. */
async function makeService(redactOwnerPii: boolean): Promise<RegistryService> {
  const path = tempDbPath();
  await buildFixtureDb(path);
  return new RegistryService({
    redactOwnerPii,
    mirrorPath: path,
    databaseUrl: 'https://example.invalid/never-downloaded.zip',
  });
}

describe('RegistryService — N-number normalization', () => {
  let service: RegistryService;
  beforeEach(async () => {
    service = await makeService(false);
  });
  afterEach(async () => {
    await service.mirrorInstance.close();
  });

  it('resolves the same record for N12345, 12345, and n12345', async () => {
    const withN = await service.lookupRegistration('N12345', ctx);
    const without = await service.lookupRegistration('12345', ctx);
    const lower = await service.lookupRegistration('n12345', ctx);
    expect(withN?.nNumber).toBe('12345');
    expect(without?.nNumber).toBe('12345');
    expect(lower?.nNumber).toBe('12345');
    expect(withN?.nNumberDisplay).toBe('N12345');
  });

  it('joins MASTER → ACFTREF → ENGINE and decodes coded fields', async () => {
    const r = await service.lookupRegistration('N12345', ctx);
    expect(r?.make).toBe('CESSNA');
    expect(r?.model).toBe('172S');
    expect(r?.engineMake).toBe('LYCOMING');
    expect(r?.aircraftType).toEqual({ code: '4', label: 'Fixed-wing single-engine' });
    expect(r?.engineType).toEqual({ code: '1', label: 'Reciprocating' });
    expect(r?.status).toEqual({ code: 'V', label: 'Valid registration' });
    expect(r?.modeSCodeHex).toBe('A4E2D9');
    expect(r?.yearManufactured).toBe(2008);
  });

  it('returns undefined for a well-formed but unknown N-number', async () => {
    // N99999 is shape-valid but absent from the fixture (N00000 would now be
    // rejected as malformed — a real N-number never starts with 0).
    expect(await service.lookupRegistration('N99999', ctx)).toBeUndefined();
  });
});

describe('RegistryService — owner-PII redaction gate', () => {
  it('exposes owner detail when redaction is OFF', async () => {
    const service = await makeService(false);
    const r = await service.lookupRegistration('N12345', ctx);
    expect(r?.ownerRedacted).toBe(false);
    expect(r?.owner?.name).toBe('JOHN Q PUBLIC');
    expect(r?.owner?.street).toBe('123 RUNWAY RD');
    expect(r?.owner?.typeRegistrant).toEqual({ code: '1', label: 'Individual' });
    await service.mirrorInstance.close();
  });

  it('surfaces co-owner names when redaction is OFF', async () => {
    const service = await makeService(false);
    const r = await service.lookupRegistration('N5RP', ctx);
    expect(r?.owner?.otherNames).toEqual(['JANE ROE', 'RICHARD POE']);
    expect(r?.owner?.typeRegistrant).toEqual({ code: '7', label: 'LLC' });
    await service.mirrorInstance.close();
  });

  it('drops all owner fields and flags ownerRedacted when redaction is ON', async () => {
    const service = await makeService(true);
    const r = await service.lookupRegistration('N12345', ctx);
    expect(r?.ownerRedacted).toBe(true);
    expect(r?.owner).toBeUndefined();
    // Aircraft facts still flow.
    expect(r?.make).toBe('CESSNA');
    expect(r?.modeSCodeHex).toBe('A4E2D9');
    await service.mirrorInstance.close();
  });

  it('omits ownerName from search summaries when redaction is ON', async () => {
    const service = await makeService(true);
    const page = await service.searchRegistrations(
      { makeModel: 'cessna', limit: 25, offset: 0 },
      ctx,
    );
    expect(page.items.length).toBeGreaterThan(0);
    for (const item of page.items) {
      expect(item.ownerRedacted).toBe(true);
      expect(item.ownerName).toBeUndefined();
    }
    await service.mirrorInstance.close();
  });

  it('reports owner-search disabled when redaction is ON, enabled when OFF', async () => {
    const redacted = await makeService(true);
    const open = await makeService(false);
    expect(redacted.ownerSearchEnabled).toBe(false);
    expect(open.ownerSearchEnabled).toBe(true);
    await redacted.mirrorInstance.close();
    await open.mirrorInstance.close();
  });

  it('ignores an ownerName filter under redaction (no owner-search leak via probing)', async () => {
    const service = await makeService(true);
    // The service drops the ownerName term when redaction is on; a probe for a
    // known owner must not narrow to that owner's aircraft.
    const probed = await service.searchRegistrations(
      { ownerName: 'JOHN Q PUBLIC', makeModel: 'cessna', limit: 25, offset: 0 },
      ctx,
    );
    const plain = await service.searchRegistrations(
      { makeModel: 'cessna', limit: 25, offset: 0 },
      ctx,
    );
    expect(probed.items.length).toBe(plain.items.length);
    await service.mirrorInstance.close();
  });
});

describe('RegistryService — registration status resolution', () => {
  let service: RegistryService;
  beforeEach(async () => {
    service = await makeService(true);
  });
  afterEach(async () => {
    await service.mirrorInstance.close();
  });

  it('resolves an active number to recordType active', async () => {
    const s = await service.getRegistrationStatus('N12345', ctx);
    expect(s.recordType).toBe('active');
    if (s.recordType === 'active') {
      expect(s.status).toEqual({ code: 'V', label: 'Valid registration' });
      expect(s.airworthinessClass).toEqual({ code: '1', label: 'Standard' });
    }
  });

  it('resolves a cancelled number to recordType deregistered', async () => {
    const s = await service.getRegistrationStatus('N404ER', ctx);
    expect(s.recordType).toBe('deregistered');
    if (s.recordType === 'deregistered') {
      expect(s.cancelDate).toBe('2020-06-15');
      expect(s.status).toEqual({ code: '22', label: 'Revoked – Canceled' });
      expect(s.modeSCodeHex).toBe('DEADBE');
    }
  });

  it('resolves a reserved number to recordType reserved', async () => {
    const s = await service.getRegistrationStatus('N777RZ', ctx);
    expect(s.recordType).toBe('reserved');
    if (s.recordType === 'reserved') {
      expect(s.typeReservation).toEqual({ code: 'FP', label: 'Fee paid' });
      expect(s.reserveDate).toBe('2026-01-01');
      expect(s.purgeDate).toBe('2026-07-01');
    }
  });

  it('resolves a never-issued number to recordType unknown (not an error)', async () => {
    // N99999: shape-valid but never issued. (N00000 is now a validation error.)
    const s = await service.getRegistrationStatus('N99999', ctx);
    expect(s.recordType).toBe('unknown');
    expect(s.nNumberDisplay).toBe('N99999');
  });
});

describe('RegistryService — search truncation disclosure', () => {
  let service: RegistryService;
  beforeEach(async () => {
    service = await makeService(true);
  });
  afterEach(async () => {
    await service.mirrorInstance.close();
  });

  it('normalizes padded exact filters and accepts absent military/territory combinations', async () => {
    const matched = await service.searchRegistrations(
      { state: ' wa ', modeSCode: ' a4e2d9 ', aircraftType: ' 4 ', limit: 25, offset: 0 },
      ctx,
    );
    expect(matched.items.map((r) => r.nNumber)).toEqual(['12345']);
    for (const state of ['AE', 'AP', 'GU', 'PR', 'ZZ']) {
      expect(
        (await service.searchRegistrations({ state, limit: 25, offset: 0 }, ctx)).items,
      ).toEqual([]);
    }
    expect(
      (
        await service.searchAircraftTypes(
          { aircraftType: ' h ', category: ' 3 ', limit: 25, offset: 0 },
          ctx,
        )
      ).items,
    ).toEqual([]);
  });

  it.each([
    ['state', 'Washington', 'invalid_state'],
    ['state', 'W1', 'invalid_state'],
    ['state', 'éA', 'invalid_state'],
    ['modeSCode', 'NOTHEX', 'invalid_mode_s_code'],
    ['modeSCode', 'A4E2D', 'invalid_mode_s_code'],
    ['aircraftType', '99', 'invalid_aircraft_type'],
    ['aircraftType', '0', 'invalid_aircraft_type'],
  ])('rejects malformed registration %s alongside a valid filter', async (field, value, reason) => {
    await expect(
      service.searchRegistrations(
        { makeModel: 'cessna', [field]: value, limit: 25, offset: 0 },
        ctx,
      ),
    ).rejects.toMatchObject({ code: JsonRpcErrorCode.ValidationError, data: { reason } });
  });

  it.each([
    ['aircraftType', '99', 'invalid_aircraft_type'],
    ['category', '9', 'invalid_category'],
    ['category', 'Land', 'invalid_category'],
  ])('rejects malformed aircraft %s even with unmatchable text', async (field, value, reason) => {
    await expect(
      service.searchAircraftTypes({ query: '"""', [field]: value, limit: 25, offset: 0 }, ctx),
    ).rejects.toMatchObject({ code: JsonRpcErrorCode.ValidationError, data: { reason } });
  });

  it('flags truncated=true when the cap is hit', async () => {
    // Two Cessnas in the fixture; a limit of 1 must disclose truncation.
    const page = await service.searchRegistrations(
      { makeModel: 'cessna', limit: 1, offset: 0 },
      ctx,
    );
    expect(page.items).toHaveLength(1);
    expect(page.truncated).toBe(true);
    expect(page.cap).toBe(1);
  });

  it('flags truncated=false when the result set fits under the cap', async () => {
    const page = await service.searchRegistrations(
      { makeModel: 'cessna', limit: 25, offset: 0 },
      ctx,
    );
    expect(page.truncated).toBe(false);
  });

  it('broad name search includes registrations with distinct same-name reference codes', async () => {
    const handle = await service.mirrorInstance.raw();
    handle
      .prepare('UPDATE registration SET mfr_mdl_code = ? WHERE n_number = ?')
      .run('2072715', '5RP');
    const page = await service.searchRegistrations(
      { makeModel: 'cessna 172s', limit: 25, offset: 0 },
      ctx,
    );
    expect(page.items.map((r) => r.nNumber)).toEqual(['12345', '5RP']);
  });

  it('selects an exact aircraft code independently of shared names', async () => {
    const handle = await service.mirrorInstance.raw();
    handle
      .prepare('UPDATE registration SET mfr_mdl_code = ? WHERE n_number = ?')
      .run('2072715', '5RP');
    const page = await service.searchRegistrations(
      { manufacturerModelCode: ' 2072714 ', limit: 25, offset: 0 },
      ctx,
    );
    expect(page.items.map((r) => r.nNumber)).toEqual(['12345']);
    expect(page.items[0]?.manufacturerModelCode).toBe('2072714');
    expect(
      (
        await service.searchRegistrations(
          { manufacturerModelCode: '2072714', state: 'AK', limit: 25, offset: 0 },
          ctx,
        )
      ).items,
    ).toEqual([]);
  });

  it('rejects a malformed aircraft code even alongside valid filters', async () => {
    await expect(
      service.searchRegistrations(
        { manufacturerModelCode: 'ABC', state: 'WA', limit: 25, offset: 0 },
        ctx,
      ),
    ).rejects.toMatchObject({ data: { reason: 'invalid_code' } });
  });
});

/**
 * Pagination is proven by reconstruction: walking a result set one page at a
 * time must reproduce the single-call result exactly, in order. A merely
 * "different-looking" page 2 is equally consistent with a correct walk and one
 * that silently skips rows, so every assertion here is on row identity.
 */
describe('RegistryService — pagination', () => {
  let service: RegistryService;
  beforeEach(async () => {
    service = await makeService(true);
  });
  afterEach(async () => {
    await service.mirrorInstance.close();
  });

  it('reports the full match total on every page, not the page size', async () => {
    const page = await service.searchRegistrations(
      { makeModel: 'cessna', limit: 1, offset: 0 },
      ctx,
    );
    expect(page.items).toHaveLength(1);
    expect(page.totalCount).toBe(2);
    expect(page.truncated).toBe(true);
  });

  it('reconstructs the whole registration result set from sequential pages', async () => {
    const whole = await service.searchRegistrations(
      { makeModel: 'cessna', limit: 2, offset: 0 },
      ctx,
    );
    const first = await service.searchRegistrations(
      { makeModel: 'cessna', limit: 1, offset: 0 },
      ctx,
    );
    const second = await service.searchRegistrations(
      { makeModel: 'cessna', limit: 1, offset: 1 },
      ctx,
    );
    expect([...first.items, ...second.items].map((i) => i.nNumber)).toEqual(
      whole.items.map((i) => i.nNumber),
    );
    expect(second.truncated).toBe(false);
  });

  it('returns an empty page — with the total intact — past the end of the matches', async () => {
    const page = await service.searchRegistrations(
      { makeModel: 'cessna', limit: 25, offset: 99 },
      ctx,
    );
    expect(page.items).toHaveLength(0);
    expect(page.totalCount).toBe(2);
    expect(page.truncated).toBe(false);
  });

  it('reconstructs the whole aircraft-type result set from sequential pages', async () => {
    // Three CESSNA rows, two sharing an identical mfr+model — a walk is only
    // stable if the ORDER BY carries a unique tiebreaker.
    const whole = await service.searchAircraftTypes({ query: 'cessna', limit: 25, offset: 0 }, ctx);
    expect(whole.totalCount).toBe(3);

    const walked: string[] = [];
    for (let offset = 0; offset < whole.totalCount; offset++) {
      const page = await service.searchAircraftTypes({ query: 'cessna', limit: 1, offset }, ctx);
      walked.push(...page.items.map((i) => i.code));
    }
    expect(walked).toEqual(whole.items.map((i) => i.code));
    expect(new Set(walked).size).toBe(3);
  });

  it('flags the last aircraft-type page as complete and reports the true total', async () => {
    const last = await service.searchAircraftTypes({ query: 'cessna', limit: 2, offset: 2 }, ctx);
    expect(last.items).toHaveLength(1);
    expect(last.totalCount).toBe(3);
    expect(last.truncated).toBe(false);
  });
});

/**
 * Free-text filters must match only the columns their name promises. The bug:
 * makeModel/ownerName built one unqualified FTS expression, so both matched
 * every indexed column — owner_name, other_names and city included — returning
 * false positives and letting search probe the fields redaction withholds.
 * Fixture anchor: N12345 has city = SEATTLE and no "SEATTLE" in make/model.
 */
describe('RegistryService — free-text filters are column-scoped', () => {
  let service: RegistryService;
  beforeEach(async () => {
    service = await makeService(true);
  });
  afterEach(async () => {
    await service.mirrorInstance.close();
  });

  it('does not match a city name through makeModel', async () => {
    const page = await service.searchRegistrations(
      { makeModel: 'SEATTLE', limit: 25, offset: 0 },
      ctx,
    );
    expect(page.items).toHaveLength(0);
    expect(page.totalCount).toBe(0);
  });

  it('still matches genuine make/model terms (no false negative from scoping)', async () => {
    const page = await service.searchRegistrations(
      { makeModel: 'cessna', limit: 25, offset: 0 },
      ctx,
    );
    expect(page.items.map((i) => i.nNumber).sort()).toEqual(['12345', '5RP']);
  });

  /**
   * The scope must cover every term, not just the first. `:` binds tighter than
   * `AND`, so an unparenthesized `{make model} : "a" AND "b"` scopes only "a"
   * and lets "b" match any column — city included.
   */
  it('scopes every term of a multi-term makeModel, not just the first', async () => {
    const page = await service.searchRegistrations(
      { makeModel: 'cessna SEATTLE', limit: 25, offset: 0 },
      ctx,
    );
    expect(page.items).toHaveLength(0);
  });

  it('does not match a city name through ownerName when owner search is enabled', async () => {
    const open = await makeService(false);
    const page = await open.searchRegistrations(
      { ownerName: 'SEATTLE', limit: 25, offset: 0 },
      ctx,
    );
    expect(page.items).toHaveLength(0);
    await open.mirrorInstance.close();
  });

  it('matches registrant and co-owner names through ownerName', async () => {
    const open = await makeService(false);
    const owner = await open.searchRegistrations(
      { ownerName: 'public', limit: 25, offset: 0 },
      ctx,
    );
    expect(owner.items.map((i) => i.nNumber)).toEqual(['12345']);
    // JANE ROE is an other_names (co-owner) entry on N5RP.
    const coOwner = await open.searchRegistrations(
      { ownerName: 'JANE ROE', limit: 25, offset: 0 },
      ctx,
    );
    expect(coOwner.items.map((i) => i.nNumber)).toEqual(['5RP']);
    await open.mirrorInstance.close();
  });

  it('neutralizes FTS operators rather than letting them escape the column scope', async () => {
    // Each is an attempt to close the column filter and re-open on city.
    for (const makeModel of [
      '") OR {city} : ("SEATTLE',
      'SEATTLE"} : ("SEATTLE',
      '{city} : SEATTLE',
      'city : SEATTLE',
      '-SEATTLE',
      'SEATTLE*',
    ]) {
      const page = await service.searchRegistrations({ makeModel, limit: 25, offset: 0 }, ctx);
      expect(page.items, `leaked via makeModel=${makeModel}`).toHaveLength(0);
    }
  });

  it('treats a filter that escapes to no tokens as unmatchable, not as no filter', async () => {
    const page = await service.searchRegistrations({ makeModel: '"""', limit: 25, offset: 0 }, ctx);
    expect(page.items).toHaveLength(0);
    expect(page.totalCount).toBe(0);
  });
});

describe('RegistryService — sparse records and aircraft types', () => {
  let service: RegistryService;
  beforeEach(async () => {
    service = await makeService(false);
  });
  afterEach(async () => {
    await service.mirrorInstance.close();
  });

  it('handles a sparse active record without fabricating blank fields', async () => {
    const r = await service.lookupRegistration('N99SP', ctx);
    expect(r).toBeDefined();
    expect(r?.yearManufactured).toBeUndefined();
    expect(r?.make).toBeUndefined();
    expect(r?.owner).toBeUndefined(); // no owner_name on the record
    expect(r?.status).toEqual({ code: 'V', label: 'Valid registration' });
    expect(r?.fractionalOwner).toBe(false);
  });

  it('decodes a full aircraft type record', async () => {
    const a = await service.getAircraftType('2072714', ctx);
    expect(a?.manufacturer).toBe('CESSNA');
    expect(a?.category).toEqual({ code: '1', label: 'Land' });
    expect(a?.builderCertification).toEqual({ code: '0', label: 'Type Certificated' });
    expect(a?.numberOfEngines).toBe(1);
    expect(a?.numberOfSeats).toBe(4);
    expect(a?.weightClass).toBe('CLASS 1');
    expect(a?.cruiseSpeedMph).toBe(124);
  });

  it('preserves blanks on a sparse aircraft type record', async () => {
    const a = await service.getAircraftType('1234567', ctx);
    expect(a?.manufacturer).toBe('SPARSE AERO');
    expect(a?.numberOfEngines).toBeUndefined();
    expect(a?.cruiseSpeedMph).toBeUndefined();
    expect(a?.category).toBeUndefined();
  });

  it('finds aircraft types by name via FTS', async () => {
    const page = await service.searchAircraftTypes({ query: 'cessna', limit: 25, offset: 0 }, ctx);
    expect(page.items.some((i) => i.code === '2072714')).toBe(true);
  });

  it('returns undefined for an unknown aircraft type code', async () => {
    // 0000000 is shape-valid (a leading 0 is legitimate for aircraft codes) but absent.
    expect(await service.getAircraftType('0000000', ctx)).toBeUndefined();
  });
});

/**
 * The FAA encodes a blank/unknown value as literal `0` in several numeric spec
 * columns. Those must render as absent, not as fabricated values (a "0 mph" cruise
 * or a "year 0" aircraft) — except num_engines, where 0 is a real value for
 * unpowered aircraft. The fixture's NULL rows (N99SP / code 1234567) exercise the
 * already-correct NULL path; these rows exercise the literal-0 path specifically.
 */
describe('RegistryService — FAA zero-sentinel numeric fields (issue #1)', () => {
  let service: RegistryService;
  beforeEach(async () => {
    service = await makeService(false);
  });
  afterEach(async () => {
    await service.mirrorInstance.close();
  });

  it('maps year_mfr = 0 to an absent yearManufactured on a full record', async () => {
    const r = await service.lookupRegistration('N105HH', ctx);
    expect(r?.make).toBe('HILLER');
    expect(r?.model).toBe('UH-12D');
    expect(r?.yearManufactured).toBeUndefined();
  });

  it('blanks cruise_speed = 0 and num_seats = 0 but preserves a real num_engines', async () => {
    const a = await service.getAircraftType('1370737', ctx);
    expect(a?.numberOfEngines).toBe(2); // a real value — never a sentinel
    expect(a?.cruiseSpeedMph).toBeUndefined();
    expect(a?.numberOfSeats).toBeUndefined();
  });

  it('preserves num_engines = 0 on an unpowered aircraft while still blanking cruise_speed = 0', async () => {
    const a = await service.getAircraftType('1500021', ctx);
    expect(a?.aircraftType).toEqual({ code: '1', label: 'Glider' });
    expect(a?.numberOfEngines).toBe(0); // 0 is real here — the LEAVE verdict, field-scoped coercion
    expect(a?.numberOfSeats).toBe(2);
    expect(a?.cruiseSpeedMph).toBeUndefined();
  });

  it('applies the coercion in search summaries too (year + seats blanked, engines preserved)', async () => {
    const regs = await service.searchRegistrations(
      { makeModel: 'hiller', limit: 25, offset: 0 },
      ctx,
    );
    expect(regs.items.map((i) => i.nNumber)).toEqual(['105HH']);
    expect(regs.items[0]?.yearManufactured).toBeUndefined();

    const boeing = await service.searchAircraftTypes(
      { query: 'boeing', limit: 25, offset: 0 },
      ctx,
    );
    expect(boeing.items[0]?.numberOfSeats).toBeUndefined();
    expect(boeing.items[0]?.numberOfEngines).toBe(2);

    const glider = await service.searchAircraftTypes(
      { query: 'schleicher', limit: 25, offset: 0 },
      ctx,
    );
    expect(glider.items[0]?.numberOfEngines).toBe(0);
  });
});

/**
 * Malformed identifiers must be rejected as validation errors before a lookup
 * turns them into a misleading not-found/unknown answer. Shape is checked in the
 * service (shared by tools + the resource); the check happens before any DB read,
 * so no fixture data is involved.
 */
describe('RegistryService — malformed identifier rejection (issue #5)', () => {
  let service: RegistryService;
  beforeEach(async () => {
    service = await makeService(true);
  });
  afterEach(async () => {
    await service.mirrorInstance.close();
  });

  it('rejects a malformed N-number from lookupRegistration with ValidationError', async () => {
    await expect(service.lookupRegistration('BANANA', ctx)).rejects.toBeInstanceOf(McpError);
    await expect(service.lookupRegistration('BANANA', ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'invalid_n_number' },
    });
  });

  it('rejects a malformed N-number from getRegistrationStatus (not a silent unknown)', async () => {
    await expect(service.getRegistrationStatus('NBANANA', ctx)).rejects.toMatchObject({
      data: { reason: 'invalid_n_number' },
    });
  });

  it('rejects an N-number starting with 0 (a real registration never does)', async () => {
    await expect(service.lookupRegistration('00000', ctx)).rejects.toMatchObject({
      data: { reason: 'invalid_n_number' },
    });
  });

  it('rejects a malformed aircraft code from getAircraftType', async () => {
    await expect(service.getAircraftType('ABC', ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'invalid_code' },
    });
  });

  it('accepts a shape-valid 6-character code — a real short code must not be over-rejected', async () => {
    // Shape-valid but absent from the fixture → not-found (undefined), never a validation error.
    expect(await service.getAircraftType('123456', ctx)).toBeUndefined();
  });
});

/**
 * An interrupted rebuild wipes the primary `registration` table before reloading
 * it, so a crash/OOM mid-rebuild leaves it empty while the prior sync's completion
 * marker keeps `mirror.ready()` true. Every query must then fail loud with
 * ServiceUnavailable rather than serve empty results as if healthy — including the
 * aircraft-type tools, so a mid-rebuild mirror never answers partially. The
 * durable atomic-rebuild fix belongs in the framework (cyanheads/mcp-ts-core#286);
 * this guards the server side. Precondition is reproduced by dropping every
 * registration row while leaving sync_state untouched.
 */
describe('RegistryService — empty-but-ready mirror (issue #7)', () => {
  let service: RegistryService;
  beforeEach(async () => {
    service = await makeService(true);
    const handle = await service.mirrorInstance.raw();
    handle.exec('DELETE FROM registration');
  });
  afterEach(async () => {
    await service.mirrorInstance.close();
  });

  it('still reports ready() true over an empty table — the state the guard must catch', async () => {
    expect(await service.mirrorInstance.ready()).toBe(true);
    expect(await service.mirrorInstance.store.count()).toBe(0);
  });

  it('fails lookupRegistration with ServiceUnavailable, not an empty result', async () => {
    await expect(service.lookupRegistration('N12345', ctx)).rejects.toBeInstanceOf(McpError);
    await expect(service.lookupRegistration('N12345', ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: { reason: 'mirror_empty' },
    });
  });

  it('fails searchRegistrations loud instead of returning an empty page', async () => {
    await expect(
      service.searchRegistrations({ makeModel: 'cessna', limit: 25, offset: 0 }, ctx),
    ).rejects.toMatchObject({ data: { reason: 'mirror_empty' } });
  });

  it('fails getRegistrationStatus loud instead of a silent unknown', async () => {
    await expect(service.getRegistrationStatus('N12345', ctx)).rejects.toMatchObject({
      data: { reason: 'mirror_empty' },
    });
  });

  it('fails the aircraft-type tools too — no partial success on a mid-rebuild mirror', async () => {
    await expect(service.getAircraftType('2072714', ctx)).rejects.toMatchObject({
      data: { reason: 'mirror_empty' },
    });
    await expect(
      service.searchAircraftTypes({ query: 'cessna', limit: 25, offset: 0 }, ctx),
    ).rejects.toMatchObject({ data: { reason: 'mirror_empty' } });
  });
});

const { normalizeCancelDate } = await import('@/services/registry/registry-search.js');

/** The normalized bound, `blank` when unset, or `invalid_date`; any other failure rethrows. */
function cancelDateOutcome(input: string): string {
  try {
    return normalizeCancelDate(input, 'cancelDateFrom') ?? 'blank';
  } catch (error) {
    if (error instanceof McpError && error.data?.reason === 'invalid_date') return 'invalid_date';
    throw error;
  }
}

/** Gregorian calendar validity, computed arithmetically and independent of the grammar. */
function isCalendarDate(year: number, month: number, day: number): boolean {
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
  return days !== undefined && day >= 1 && day <= days;
}

const isoDate = (year: number, month: number, day: number) =>
  `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;

describe('RegistryService — cancellation search validation', () => {
  type Filters = Parameters<RegistryService['searchCancellations']>[0];
  let service: RegistryService;
  beforeEach(async () => {
    service = await makeService(true);
  });
  afterEach(async () => {
    await service.mirrorInstance.close();
  });

  const search = (filters: Omit<Filters, 'limit' | 'offset'>) =>
    service.searchCancellations({ ...filters, limit: 25, offset: 0 }, ctx);
  const reason = (value: string) => ({
    code: JsonRpcErrorCode.ValidationError,
    data: { reason: value },
  });

  it('fails no_filters when every filter is absent, empty, or whitespace', async () => {
    for (const filters of [
      {},
      {
        serialNumber: '',
        manufacturerModelCode: ' ',
        exportCountry: '\t',
        cancelDateFrom: '  ',
        cancelDateTo: '\n',
      },
    ]) {
      await expect(search(filters), JSON.stringify(filters)).rejects.toMatchObject(
        reason('no_filters'),
      );
    }
  });

  it('treats a blank filter as unset beside a real one', async () => {
    const blanks = {
      manufacturerModelCode: ' ',
      exportCountry: '',
      cancelDateFrom: ' ',
      cancelDateTo: '',
    };
    const only = await search({ serialNumber: '172S9001' });
    expect(only.totalCount).toBe(4);
    expect(await search({ ...blanks, serialNumber: '172S9001' })).toEqual(only);
  });

  it.each(['2072', '20727145', 'ABC-1', '2072 7', '2072714X', 'ÄBCDE'])(
    'fails invalid_code for manufacturerModelCode %j',
    async (manufacturerModelCode) => {
      await expect(
        search({ manufacturerModelCode, serialNumber: '172S9001' }),
      ).rejects.toMatchObject(reason('invalid_code'));
    },
  );

  it('accepts a five-character or 6–7-character code in any case, trimmed', async () => {
    expect((await search({ manufacturerModelCode: ' 20727 ' })).totalCount).toBe(9);
    expect((await search({ manufacturerModelCode: '2072714' })).totalCount).toBe(2);
    expect((await search({ manufacturerModelCode: '207271' })).totalCount).toBe(0);
    await expect(search({ manufacturerModelCode: 'zz9zz' })).resolves.toMatchObject({
      totalCount: 0,
    });
  });

  it.each([
    '2023-02-29',
    '1900-02-29',
    '2024-02-30',
    '2024-04-31',
    '2024-13-01',
    '2024-00-10',
    '2024-01-00',
    '2024-1-01',
    '20240101',
    '2024-01-01T00:00',
    '2024/01/01',
    'yesterday',
    '２０２４-01-01',
  ])('fails invalid_date for %j on either bound', async (date) => {
    for (const field of ['cancelDateFrom', 'cancelDateTo'] as const) {
      await expect(search({ [field]: date })).rejects.toMatchObject(reason('invalid_date'));
    }
  });

  it('accepts leap days, padded dates, and equal bounds', async () => {
    for (const filters of [
      { cancelDateFrom: '2024-02-29' },
      { cancelDateFrom: '2000-02-29' },
      { cancelDateTo: ' 2020-01-01 ' },
      { cancelDateFrom: '2020-01-01', cancelDateTo: '2020-01-01' },
    ]) {
      await expect(search(filters), JSON.stringify(filters)).resolves.toMatchObject({
        cap: 25,
      });
    }
  });

  it('fails invalid_date_range when cancelDateFrom is after cancelDateTo', async () => {
    await expect(
      search({ cancelDateFrom: '2021-01-01', cancelDateTo: '2020-12-31' }),
    ).rejects.toMatchObject(reason('invalid_date_range'));
  });

  it('rejects caller input before reading an empty-but-ready mirror', async () => {
    const handle = await service.mirrorInstance.raw();
    handle.exec('DELETE FROM registration');
    await expect(search({})).rejects.toMatchObject(reason('no_filters'));
    await expect(search({ manufacturerModelCode: 'X' })).rejects.toMatchObject(
      reason('invalid_code'),
    );
    await expect(search({ cancelDateFrom: '2023-02-29' })).rejects.toMatchObject(
      reason('invalid_date'),
    );
    await expect(search({ serialNumber: '172S9001' })).rejects.toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: { reason: 'mirror_empty' },
    });
  });
});

describe('cancel-date grammar', () => {
  it('matches exactly the Gregorian calendar dates of every year, leap days included', () => {
    const mismatches: string[] = [];
    const check = (year: number, month: number, day: number) => {
      const date = isoDate(year, month, day);
      const expected = isCalendarDate(year, month, day) ? date : 'invalid_date';
      if (cancelDateOutcome(date) !== expected) mismatches.push(date);
    };
    for (let year = 0; year <= 9999; year++) {
      for (const day of [28, 29, 30]) check(year, 2, day);
    }
    for (const year of [0, 1, 4, 100, 400, 1900, 1999, 2000, 2023, 2024, 2100, 2400, 9996, 9999]) {
      for (let month = 0; month <= 13; month++) {
        for (let day = 0; day <= 32; day++) check(year, month, day);
      }
    }
    expect(mismatches).toEqual([]);
  });

  it('treats a blank value as unset and trims a padded date', () => {
    for (const [input, outcome] of [
      ['', 'blank'],
      ['   ', 'blank'],
      ['  \r\n  \r\n', 'blank'],
      [' \t2024-02-29\n', '2024-02-29'],
      ['2024-02-29  \r\n  \r\n', '2024-02-29'],
      ['2019-07-04', '2019-07-04'],
    ] as const) {
      expect(cancelDateOutcome(input), JSON.stringify(input)).toBe(outcome);
    }
    expect(normalizeCancelDate(undefined, 'cancelDateTo')).toBeUndefined();
    for (const input of [
      '2024-02-29 x',
      '2024-02-292',
      'x2024-02-29',
      '2024 -02-29',
      '2024-01-012024-01-01',
      `${' '.repeat(64)}x`,
    ]) {
      expect(cancelDateOutcome(input), JSON.stringify(input)).toBe('invalid_date');
    }
  });
});

describe('RegistryService — pending N-number change (#57)', () => {
  it.each([
    ['NC', 'N-Number change in process'],
    ['NN', 'N-Number change, expiry notice sent'],
    ['CN', 'N-Number change, expire notice sent'],
    ['CE', 'N-Number change expired'],
  ])(
    'surfaces pendingNNumberChange for reservation type %s on lookup and status',
    async (tr, label) => {
      const service = await makeService(true);
      try {
        const handle = await service.mirrorInstance.raw();
        handle
          .prepare(
            `INSERT INTO reserved (
            n_number, registrant, street, city, state, zip,
            type_reservation_code, reserve_date, n_number_for_change
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            '100FZ',
            'PRIVATE RESERVER NAME',
            '99 SECRET AVE',
            'PRIVATEVILLE',
            'WA',
            '98101',
            tr,
            '2026-12-03',
            '12345',
          );

        const lookup = await service.lookupRegistration('N12345', ctx);
        const status = await service.getRegistrationStatus('N12345', ctx);
        const expected = {
          nNumber: 'N100FZ',
          typeReservation: { code: tr, label },
          reserveDate: '2026-12-03',
        };
        expect(lookup?.pendingNNumberChange).toEqual(expected);
        expect(status.recordType).toBe('active');
        if (status.recordType === 'active') {
          expect(status.pendingNNumberChange).toEqual(expected);
        }
        // Zero registrant/address PII from reserved in either redaction mode.
        const serialized = `${JSON.stringify(lookup)}\n${JSON.stringify(status)}`;
        expect(serialized).not.toContain('PRIVATE RESERVER');
        expect(serialized).not.toContain('99 SECRET AVE');
        expect(serialized).not.toContain('PRIVATEVILLE');
      } finally {
        await service.mirrorInstance.close();
      }
    },
  );

  it('omits pendingNNumberChange when unreferenced and breaks ties by latest reserve_date then lowest rowid', async () => {
    const service = await makeService(false);
    try {
      // Unreferenced active mark omits pendingNNumberChange.
      expect(await service.lookupRegistration('N5RP', ctx)).not.toHaveProperty(
        'pendingNNumberChange',
      );
      expect(await service.getRegistrationStatus('N5RP', ctx)).not.toHaveProperty(
        'pendingNNumberChange',
      );

      const handle = await service.mirrorInstance.raw();
      const insert = handle.prepare(
        `INSERT INTO reserved (n_number, registrant, street, type_reservation_code, reserve_date, n_number_for_change)
         VALUES (?, 'SECRET RESERVER', '1 SECRET WAY', ?, ?, '12345')`,
      );
      insert.run('100AA', 'NC', '2026-11-01');
      insert.run('100BB', 'NC', '2026-12-03');
      insert.run('100CC', 'CE', '2026-12-03');

      // Latest reserve_date (2026-12-03) wins, and among ties the lowest rowid (100BB) wins.
      const lookup = await service.lookupRegistration('N12345', ctx);
      expect(lookup?.pendingNNumberChange).toEqual({
        nNumber: 'N100BB',
        typeReservation: { code: 'NC', label: 'N-Number change in process' },
        reserveDate: '2026-12-03',
      });
      // Even with redactOwnerPii = false, reserved registrant/address must NOT leak into pendingNNumberChange.
      expect(JSON.stringify(lookup?.pendingNNumberChange)).not.toContain('SECRET');
    } finally {
      await service.mirrorInstance.close();
    }
  });
});

describe('RegistryService — recentDocuments generation gate (#62)', () => {
  it('omits recentDocuments pre-refresh and returns ordered filings across all four record types once loaded', async () => {
    const service = await makeService(true);
    try {
      // Pre-refresh (no registry_doc_index row): omitted for all four record types.
      for (const nNumber of ['N12345', 'N404ER', 'N777RZ', 'N99999']) {
        expect(await service.getRegistrationStatus(nNumber, ctx)).not.toHaveProperty(
          'recentDocuments',
        );
      }

      const handle = await service.mirrorInstance.raw();
      handle.exec(`
        INSERT INTO registry_generation (id, owner, generation, loading, data_as_of)
          VALUES (1, 'fixture', 5, 0, '2026-12-22')
          ON CONFLICT(id) DO UPDATE SET generation = 5, loading = 0;
        INSERT INTO registry_doc_index (id, generation) VALUES (1, 5);
        INSERT INTO doc_index (n_number, doc_id, received_date, processing_date, doc_type_code) VALUES
          ('12345', '', '', '2026-12-01', 'DIS'),
          ('12345', 'ID-2', '2026-12-18', '2026-12-18', 'BOS'),
          ('12345', 'ID-1', '2026-12-18', '2026-12-19', 'REL'),
          ('12345', 'ID-0', '2026-12-10', NULL, 'CSC');
      `);

      const active = await service.getRegistrationStatus('N12345', ctx);
      expect(active.recentDocuments).toEqual([
        {
          documentId: 'ID-1',
          documentType: { code: 'REL', label: 'Lien Release' },
          receivedDate: '2026-12-18',
          processingDate: '2026-12-19',
        },
        {
          documentId: 'ID-2',
          documentType: { code: 'BOS', label: 'Evidence of Ownership' },
          receivedDate: '2026-12-18',
          processingDate: '2026-12-18',
        },
        {
          documentId: 'ID-0',
          documentType: { code: 'CSC', label: 'Evidence of Ownership with Lien' },
          receivedDate: '2026-12-10',
        },
        // Undated receivedDate sorts last and omits receivedDate & documentId.
        {
          documentType: { code: 'DIS', label: 'Disclaimer' },
          processingDate: '2026-12-01',
        },
      ]);

      // Marks with no filings return [] across deregistered, reserved, and unknown.
      for (const nNumber of ['N404ER', 'N777RZ', 'N99999']) {
        const res = await service.getRegistrationStatus(nNumber, ctx);
        expect(res.recentDocuments).toEqual([]);
      }
    } finally {
      await service.mirrorInstance.close();
    }
  });
});
