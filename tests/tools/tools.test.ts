/**
 * @fileoverview Tool + resource handler tests — error contracts (not_found,
 * owner_search_disabled, no_filters), success payloads, and the redaction flag on
 * the wire. Drives handlers through the initialized service singleton pointed at a
 * fixture DB.
 * @module tests/tools/tools.test
 */

import { McpError } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, getEnrichment, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { registrationResource } from '@/mcp-server/resources/definitions/registration.resource.js';
import { getAircraftTypeTool } from '@/mcp-server/tools/definitions/get-aircraft-type.tool.js';
import { getRegistrationStatusTool } from '@/mcp-server/tools/definitions/get-registration-status.tool.js';
import { lookupRegistrationTool } from '@/mcp-server/tools/definitions/lookup-registration.tool.js';
import { searchAircraftTypesTool } from '@/mcp-server/tools/definitions/search-aircraft-types.tool.js';
import { searchRegistrationsTool } from '@/mcp-server/tools/definitions/search-registrations.tool.js';
import {
  getRegistryService,
  initRegistryService,
  resetRegistryService,
} from '@/services/registry/registry-service.js';
import { buildFixtureDb, tempDbPath } from '../fixtures/build-fixture-db.js';

/** A mock context carrying a tool's own error contract so `ctx.fail` is typed/wired. */
const lookupCtx = createMockContext({ errors: lookupRegistrationTool.errors });
const searchCtx = createMockContext({ errors: searchRegistrationsTool.errors });
const aircraftTypeCtx = createMockContext({ errors: getAircraftTypeTool.errors });
const statusCtx = createMockContext({ errors: getRegistrationStatusTool.errors });
const resourceCtx = createMockContext({ errors: registrationResource.errors });

/** Point the service singleton at a fresh fixture DB with the given redaction mode. */
async function initService(redactOwnerPii: boolean): Promise<void> {
  resetRegistryService();
  const path = tempDbPath();
  await buildFixtureDb(path);
  initRegistryService({
    redactOwnerPii,
    mirrorPath: path,
    databaseUrl: 'https://example.invalid/never-downloaded.zip',
  });
}

describe('faa_lookup_registration', () => {
  beforeAll(() => initService(false));
  afterAll(() => resetRegistryService());

  it('returns a decoded record for a known N-number', async () => {
    const out = await lookupRegistrationTool.handler({ nNumber: 'N12345' }, lookupCtx);
    expect(out.make).toBe('CESSNA');
    expect(out.owner?.name).toBe('JOHN Q PUBLIC');
    const content = lookupRegistrationTool.format?.(out) ?? [];
    expect(content[0]?.type).toBe('text');
  });

  it('throws not_found (NotFound) for a well-formed but unknown N-number', async () => {
    // N99999 is shape-valid but absent; a malformed number now fails validation first.
    await expect(
      lookupRegistrationTool.handler({ nNumber: 'N99999' }, lookupCtx),
    ).rejects.toBeInstanceOf(McpError);
    await expect(
      lookupRegistrationTool.handler({ nNumber: 'N99999' }, lookupCtx),
    ).rejects.toMatchObject({
      data: { reason: 'not_found' },
    });
  });

  it('throws invalid_n_number (ValidationError) for a malformed N-number', async () => {
    await expect(
      lookupRegistrationTool.handler({ nNumber: 'BANANA' }, lookupCtx),
    ).rejects.toMatchObject({ data: { reason: 'invalid_n_number' } });
  });

  it('resolves the N- form like N12345', async () => {
    const out = await lookupRegistrationTool.handler({ nNumber: 'n-12345' }, lookupCtx);
    expect(out.nNumber).toBe('12345');
  });

  it('rejects a hyphen anywhere else, naming the accepted N- prefix', async () => {
    await expect(
      lookupRegistrationTool.handler({ nNumber: 'N12-345' }, lookupCtx),
    ).rejects.toMatchObject({
      data: { reason: 'invalid_n_number' },
      message: expect.stringContaining('after an optional leading "N" or "N-":'),
    });
  });

  it('carries the declared recovery hint for a malformed N-number on the wire', async () => {
    const result = await runToolContract(lookupRegistrationTool, { nNumber: 'BANANA' });
    expect(result.isError).toBe(true);
    const error = (result.structuredContent as { error: Record<string, unknown> }).error;
    expect(error.data).toMatchObject({
      reason: 'invalid_n_number',
      recovery: { hint: expect.stringContaining('N172SP') },
    });
  });

  it('omits a year_mfr = 0 from the record and the formatted headline', async () => {
    const out = await lookupRegistrationTool.handler({ nNumber: 'N105HH' }, lookupCtx);
    expect(out.yearManufactured).toBeUndefined();
    const content = lookupRegistrationTool.format?.(out)[0];
    const text = content?.type === 'text' ? content.text : '';
    // Headline must read "HILLER UH-12D", never "0 HILLER UH-12D".
    expect(text).toContain('HILLER UH-12D');
    expect(text).not.toContain('0 HILLER');
  });
});

/**
 * The resolved redaction flag has to reach BOTH client surfaces — a client
 * reading `content[]` (Claude Desktop) must be told the owner block is withheld
 * rather than silently see a record with no owner. `server-config.test.ts`
 * covers how the flag itself resolves; this covers what the caller then sees.
 */
describe('owner-PII redaction — format() surface', () => {
  afterAll(() => resetRegistryService());

  const renderedRecord = async (): Promise<string> => {
    const out = await lookupRegistrationTool.handler({ nNumber: 'N12345' }, lookupCtx);
    const block = lookupRegistrationTool.format?.(out)[0];
    return block?.type === 'text' ? block.text : '';
  };

  it('states that the owner block is withheld and prints no PII when redaction is ON', async () => {
    await initService(true);
    const text = await renderedRecord();
    expect(text).toContain('ownerRedacted=true');
    expect(text).toContain('withheld');
    expect(text).not.toContain('JOHN Q PUBLIC');
    expect(text).not.toContain('123 RUNWAY RD');
  });

  it('prints the registrant block when redaction is OFF', async () => {
    await initService(false);
    const text = await renderedRecord();
    expect(text).toContain('ownerRedacted=false');
    expect(text).toContain('JOHN Q PUBLIC');
  });
});

/**
 * Search summaries return the registrant's state in both redaction modes, so the
 * full record carries it too, beside the owner block rather than inside it.
 */
describe('registrant state on the registration record', () => {
  afterAll(() => resetRegistryService());

  const lookup = async (nNumber: string) => {
    const out = await lookupRegistrationTool.handler({ nNumber }, lookupCtx);
    const block = lookupRegistrationTool.format?.(out)[0];
    return { out, text: block?.type === 'text' ? block.text : '' };
  };

  it('returns the state on the tool and the resource while the owner block stays withheld', async () => {
    await initService(true);
    const { out, text } = await lookup('N12345');
    expect(out).toMatchObject({ state: 'WA', ownerRedacted: true });
    expect(out).not.toHaveProperty('owner');
    expect(text).toContain('**Registrant state:** WA');
    for (const withheld of ['JOHN Q PUBLIC', '123 RUNWAY RD', 'SEATTLE', '98101', 'KING']) {
      expect(text).not.toContain(withheld);
    }
    const resource = await registrationResource.handler(
      { nNumber: 'N12345' },
      { ...resourceCtx, uri: new URL('faa://registration/N12345') },
    );
    expect(resource).toMatchObject({ state: 'WA', ownerRedacted: true });
    expect(resource).not.toHaveProperty('owner');
  });

  it('equals owner.state when redaction is off', async () => {
    await initService(false);
    const { out, text } = await lookup('N12345');
    expect(out.state).toBe('WA');
    expect(out.owner?.state).toBe('WA');
    expect(text).toContain('**Registrant state:** WA');
  });

  it('omits the field on both surfaces when no state is stored', async () => {
    await initService(true);
    const { out, text } = await lookup('N99SP');
    expect(out).not.toHaveProperty('state');
    expect(text).not.toContain('Registrant state');
  });
});

describe('faa_search_registrations — redaction-gated owner search', () => {
  it('throws owner_search_disabled when redaction is ON and ownerName is supplied', async () => {
    await initService(true);
    await expect(
      searchRegistrationsTool.handler(
        { ownerName: 'JOHN Q PUBLIC', limit: 25, offset: 0 },
        searchCtx,
      ),
    ).rejects.toMatchObject({ data: { reason: 'owner_search_disabled' } });
  });

  it('allows owner search when redaction is OFF', async () => {
    await initService(false);
    const out = await searchRegistrationsTool.handler(
      { ownerName: 'public', limit: 25, offset: 0 },
      searchCtx,
    );
    expect(out.registrations.some((r) => r.nNumber === '12345')).toBe(true);
  });

  it('throws no_filters when no filter is supplied', async () => {
    await initService(true);
    await expect(
      searchRegistrationsTool.handler({ limit: 25, offset: 0 }, searchCtx),
    ).rejects.toMatchObject({
      data: { reason: 'no_filters' },
    });
  });
});

/**
 * Engine code, airworthiness class and year bounds each satisfy the
 * at-least-one-filter rule alone, and blank strings stay unset. Value
 * validation is tabled at the service seam in registry-query.test.ts.
 */
describe('faa_search_registrations — engine, airworthiness and year filters', () => {
  beforeAll(() => initService(true));
  afterAll(() => resetRegistryService());

  it.each([
    { engineManufacturerModelCode: ' 41514 ' },
    { airworthinessClass: ' 1 ' },
    { yearManufacturedMin: 2008 },
    { yearManufacturedMax: 2015 },
  ])('runs with %j as the only filter', async (filter) => {
    const out = await searchRegistrationsTool.handler(
      { ...filter, limit: 25, offset: 0 },
      searchCtx,
    );
    expect(out.registrations.map(({ nNumber }) => nNumber)).toEqual(['12345', '5RP']);
  });

  it('treats blank engine and class strings as unset', async () => {
    await expect(
      searchRegistrationsTool.handler(
        { engineManufacturerModelCode: ' ', airworthinessClass: '', limit: 25, offset: 0 },
        searchCtx,
      ),
    ).rejects.toMatchObject({ data: { reason: 'no_filters' } });
  });

  it('renders the stored engine code and class in effective output and text', async () => {
    const enrichCtx = createMockContext({ errors: searchRegistrationsTool.errors });
    const out = await searchRegistrationsTool.handler(
      { yearManufacturedMax: 2010, limit: 25, offset: 0 },
      enrichCtx,
    );
    expect(out.registrations).toEqual([
      expect.objectContaining({
        nNumber: '12345',
        yearManufactured: 2008,
        engineManufacturerModelCode: '41514',
        airworthinessClass: { code: '1', label: 'Standard' },
      }),
    ]);
    const effectiveSchema = searchRegistrationsTool.output.extend(
      searchRegistrationsTool.enrichment ?? {},
    );
    expect(() => effectiveSchema.parse({ ...out, ...getEnrichment(enrichCtx) })).not.toThrow();
    const block = searchRegistrationsTool.format?.(out)[0];
    const text = block?.type === 'text' ? block.text : '';
    expect(text).toContain('Engine mfr/model code: 41514');
    expect(text).toContain('Airworthiness class: Standard (1)');
  });
});

/**
 * The effective output a client receives is `output.extend(enrichment-shape)`,
 * parsed by the framework. A non-truncated result must satisfy it — the original
 * bug declared truncated/shown/cap as required but only populated them when the
 * cap was hit, so every under-cap result (the common case) failed the parse with
 * a SerializationError. Direct `.handler()` calls bypass that parse, so we
 * reconstruct it here from `output` + the accumulated enrichment.
 */
describe('faa_search_registrations — enrichment / effective-output parity', () => {
  const effectiveSchema = searchRegistrationsTool.output.extend(
    searchRegistrationsTool.enrichment ?? {},
  );

  /** A fresh enrichment-collecting context for the search tool. */
  const freshCtx = () =>
    createMockContext({
      errors: searchRegistrationsTool.errors,
    });

  it('produces effective output that parses when the result set is NOT truncated', async () => {
    await initService(true);
    const enrichCtx = freshCtx();
    const out = await searchRegistrationsTool.handler(
      { makeModel: 'cessna', limit: 25, offset: 0 },
      enrichCtx,
    );
    const effective = { ...out, ...getEnrichment(enrichCtx) };
    expect(() => effectiveSchema.parse(effective)).not.toThrow();
    // Truncation fields stay absent (optional) when the cap was not hit.
    expect(effective).not.toHaveProperty('truncated');
    // nextOffset is optional and must stay absent when no page follows.
    expect(effective).not.toHaveProperty('nextOffset');
    // totalCount is required — it must be present even here.
    expect(effective).toMatchObject({ totalCount: 2 });
  });

  it('produces effective output that parses on an empty result (notice only)', async () => {
    await initService(true);
    const enrichCtx = freshCtx();
    const out = await searchRegistrationsTool.handler(
      { makeModel: 'zzzznotarealmake', limit: 25, offset: 0 },
      enrichCtx,
    );
    expect(out.registrations).toHaveLength(0);
    const effective = { ...out, ...getEnrichment(enrichCtx) };
    // The required totalCount must survive the zero-result path — the failure
    // mode this describe block exists to catch.
    expect(() => effectiveSchema.parse(effective)).not.toThrow();
    expect(effective).toHaveProperty('notice');
    expect(effective).toMatchObject({ totalCount: 0 });
  });

  it('populates truncated/shown/cap and nextOffset when the cap IS hit', async () => {
    await initService(true);
    const enrichCtx = freshCtx();
    const out = await searchRegistrationsTool.handler(
      { makeModel: 'cessna', limit: 1, offset: 0 },
      enrichCtx,
    );
    const effective = { ...out, ...getEnrichment(enrichCtx) };
    expect(() => effectiveSchema.parse(effective)).not.toThrow();
    expect(effective).toMatchObject({
      truncated: true,
      shown: 1,
      cap: 1,
      totalCount: 2,
      nextOffset: 1,
    });
  });

  /**
   * The truncation notice is guidance the agent will act on literally, so it
   * must name the offset that actually retrieves the next page — not advise
   * raising a limit that may already be at its maximum.
   */
  it('points the truncation notice at the next-page offset, and that offset works', async () => {
    await initService(true);
    const firstCtx = freshCtx();
    const first = await searchRegistrationsTool.handler(
      { makeModel: 'cessna', limit: 1, offset: 0 },
      firstCtx,
    );
    const enrichment = getEnrichment(firstCtx);
    expect(enrichment.notice).toContain('offset: 1');
    expect(enrichment.notice).not.toMatch(/raise the cap/i);

    // Follow the emitted guidance literally: it must return a new row.
    const secondCtx = freshCtx();
    const second = await searchRegistrationsTool.handler(
      { makeModel: 'cessna', limit: 1, offset: enrichment.nextOffset as number },
      secondCtx,
    );
    expect(second.registrations).toHaveLength(1);
    expect(second.registrations[0]?.nNumber).not.toBe(first.registrations[0]?.nNumber);
    // End of the set — no further page advertised.
    expect(getEnrichment(secondCtx)).not.toHaveProperty('nextOffset');
  });

  it('reports the real total, not the page size, when offset runs past the end', async () => {
    await initService(true);
    const enrichCtx = freshCtx();
    const out = await searchRegistrationsTool.handler(
      { makeModel: 'cessna', limit: 25, offset: 99 },
      enrichCtx,
    );
    expect(out.registrations).toHaveLength(0);
    const effective = { ...out, ...getEnrichment(enrichCtx) };
    expect(() => effectiveSchema.parse(effective)).not.toThrow();
    expect(effective).toMatchObject({ totalCount: 2 });
    // The empty-result notice must not claim nothing matched when 2 rows do.
    expect(getEnrichment(enrichCtx)).toMatchObject({
      notice: expect.stringContaining('past the end'),
    });
  });
});

/**
 * faa_search_aircraft_types has the same required-totalCount enrichment contract
 * as faa_search_registrations, so it carries the same SerializationError risk: a
 * required enrichment field that isn't populated on every success path fails the
 * effective-output parse. This mirrors the search-registrations parity block for
 * the aircraft-types surface, which had no tool-level guard.
 */
describe('faa_search_aircraft_types — enrichment / effective-output parity', () => {
  const effectiveSchema = searchAircraftTypesTool.output.extend(
    searchAircraftTypesTool.enrichment ?? {},
  );

  const freshCtx = () =>
    createMockContext({
      errors: searchAircraftTypesTool.errors,
    });

  it('produces effective output that parses when the result set is NOT truncated', async () => {
    await initService(true);
    const enrichCtx = freshCtx();
    const out = await searchAircraftTypesTool.handler(
      { query: 'cessna', limit: 25, offset: 0 },
      enrichCtx,
    );
    const effective = { ...out, ...getEnrichment(enrichCtx) };
    expect(() => effectiveSchema.parse(effective)).not.toThrow();
    expect(effective).not.toHaveProperty('truncated');
    expect(effective).not.toHaveProperty('nextOffset');
    // totalCount is required — it must survive the common under-cap path.
    expect(effective).toMatchObject({ totalCount: 3 });
  });

  it('produces effective output that parses on an empty result (notice only)', async () => {
    await initService(true);
    const enrichCtx = freshCtx();
    const out = await searchAircraftTypesTool.handler(
      { query: 'zzzznotarealmodel', limit: 25, offset: 0 },
      enrichCtx,
    );
    expect(out.aircraftTypes).toHaveLength(0);
    const effective = { ...out, ...getEnrichment(enrichCtx) };
    // The required totalCount must survive the zero-result path — the SerializationError guard.
    expect(() => effectiveSchema.parse(effective)).not.toThrow();
    expect(effective).toHaveProperty('notice');
    expect(effective).toMatchObject({ totalCount: 0 });
  });

  it('populates truncated/shown/cap and nextOffset when the cap IS hit', async () => {
    await initService(true);
    const enrichCtx = freshCtx();
    const out = await searchAircraftTypesTool.handler(
      { query: 'cessna', limit: 1, offset: 0 },
      enrichCtx,
    );
    const effective = { ...out, ...getEnrichment(enrichCtx) };
    expect(() => effectiveSchema.parse(effective)).not.toThrow();
    expect(effective).toMatchObject({
      truncated: true,
      shown: 1,
      cap: 1,
      totalCount: 3,
      nextOffset: 1,
    });
  });
});

describe('faa_get_aircraft_type', () => {
  beforeAll(() => initService(true));
  afterAll(() => resetRegistryService());

  it('throws not_found for a well-formed but unknown code', async () => {
    // 0000000 is shape-valid (leading 0 is legitimate for aircraft codes) but absent.
    await expect(
      getAircraftTypeTool.handler({ code: '0000000' }, aircraftTypeCtx),
    ).rejects.toMatchObject({
      data: { reason: 'not_found' },
    });
  });

  it('throws invalid_code for a malformed code', async () => {
    await expect(
      getAircraftTypeTool.handler({ code: 'ABC' }, aircraftTypeCtx),
    ).rejects.toMatchObject({ data: { reason: 'invalid_code' } });
  });

  it('omits zero-sentinel cruise/seats from output and text, keeping a real engine count', async () => {
    const out = await getAircraftTypeTool.handler({ code: '1370737' }, aircraftTypeCtx);
    expect(out.numberOfEngines).toBe(2);
    expect(out.cruiseSpeedMph).toBeUndefined();
    expect(out.numberOfSeats).toBeUndefined();
    const content = getAircraftTypeTool.format?.(out)[0];
    const text = content?.type === 'text' ? content.text : '';
    expect(text).toContain('**Engines:** 2');
    expect(text).not.toContain('Cruise speed');
    expect(text).not.toContain('Seats:');
  });
});

describe('faa_get_registration_status — flat discriminated output', () => {
  beforeAll(() => initService(true));
  afterAll(() => resetRegistryService());

  it('returns recordType for each file and renders content', async () => {
    const active = await getRegistrationStatusTool.handler({ nNumber: '12345' }, statusCtx);
    expect(active.recordType).toBe('active');
    const dereg = await getRegistrationStatusTool.handler({ nNumber: '404ER' }, statusCtx);
    expect(dereg.recordType).toBe('deregistered');
    const reserved = await getRegistrationStatusTool.handler({ nNumber: '777RZ' }, statusCtx);
    expect(reserved.recordType).toBe('reserved');
    // 99999 is shape-valid but never issued → unknown (00000 is now a validation error).
    const unknown = await getRegistrationStatusTool.handler({ nNumber: '99999' }, statusCtx);
    expect(unknown.recordType).toBe('unknown');
    expect(getRegistrationStatusTool.format?.(reserved)[0]?.type).toBe('text');
  });

  it('throws invalid_n_number for a malformed number instead of a silent unknown', async () => {
    await expect(
      getRegistrationStatusTool.handler({ nNumber: 'BANANA' }, statusCtx),
    ).rejects.toMatchObject({ data: { reason: 'invalid_n_number' } });
  });

  it('resolves the N- form and rejects a hyphen after the first digit', async () => {
    const active = await getRegistrationStatusTool.handler({ nNumber: 'N - 12345' }, statusCtx);
    expect(active).toMatchObject({ recordType: 'active', nNumber: '12345' });
    await expect(
      getRegistrationStatusTool.handler({ nNumber: '12-345' }, statusCtx),
    ).rejects.toMatchObject({ data: { reason: 'invalid_n_number' } });
  });
});

describe('nNumber descriptions', () => {
  it.each([
    ['faa_lookup_registration', lookupRegistrationTool.input.shape.nNumber.description],
    ['faa_get_registration_status', getRegistrationStatusTool.input.shape.nNumber.description],
    ['faa://registration/{nNumber}', registrationResource.params?.shape.nNumber.description],
  ])('%s names the optional N or N- before the 1–5 characters', (_, description) => {
    expect(description).toContain('"N-12345"');
    expect(description).toContain('an optional leading N or N-, then 1–5 characters');
  });
});

/**
 * RESERVED's EXP DATE is the date the reservation lapses, often still ahead —
 * not the date an expiration notice went out.
 */
describe('faa_get_registration_status — reservation expiration date', () => {
  beforeAll(() => initService(true));
  afterAll(() => resetRegistryService());

  it('describes expirationNoticeDate as the reservation expiration date', () => {
    const { description } = getRegistrationStatusTool.output.shape.expirationNoticeDate;
    expect(description).toContain('Reservation expiration date');
    expect(description).toContain('EXP DATE');
    expect(description).not.toMatch(/notice (was )?sent/i);
  });

  it('renders EXP DATE as the reservation expiration on both surfaces', async () => {
    const handle = await getRegistryService().mirrorInstance.raw();
    const setDate = handle.prepare(
      'UPDATE reserved SET expiration_notice_date = ? WHERE n_number = ?',
    );
    setDate.run('2027-02-28', '777RZ');
    try {
      const result = await runToolContract(getRegistrationStatusTool, { nNumber: 'N777RZ' });
      expect(result.isError, JSON.stringify(result.structuredContent)).not.toBe(true);
      expect(result.structuredContent).toMatchObject({
        recordType: 'reserved',
        expirationNoticeDate: '2027-02-28',
      });
      const content = JSON.stringify(result.content);
      expect(content).toContain('**Reservation expiration:** 2027-02-28');
      expect(content).not.toMatch(/notice (was )?sent/i);
    } finally {
      setDate.run(null, '777RZ');
    }
  });

  it('renders no expiration line for a reservation without EXP DATE', async () => {
    const result = await runToolContract(getRegistrationStatusTool, { nNumber: 'N777RZ' });
    expect(result.isError, JSON.stringify(result.structuredContent)).not.toBe(true);
    expect(result.structuredContent).toMatchObject({ recordType: 'reserved' });
    expect(result.structuredContent).not.toHaveProperty('expirationNoticeDate');
    expect(JSON.stringify(result.content)).not.toMatch(/expiration/i);
  });
});

describe('faa://registration/{nNumber} resource', () => {
  beforeAll(() => initService(true));
  afterAll(() => resetRegistryService());

  it('returns the redacted record for a known N-number', async () => {
    const out = await registrationResource.handler(
      { nNumber: 'N12345' },
      { ...resourceCtx, uri: new URL('faa://registration/N12345') },
    );
    expect(out.ownerRedacted).toBe(true);
    expect(out.owner).toBeUndefined();
    expect(out.make).toBe('CESSNA');
  });

  it('throws not_found for a well-formed but unknown N-number', async () => {
    await expect(
      registrationResource.handler(
        { nNumber: 'N99999' },
        { ...resourceCtx, uri: new URL('faa://registration/N99999') },
      ),
    ).rejects.toMatchObject({ data: { reason: 'not_found' } });
  });

  it('throws invalid_n_number for a malformed N-number', async () => {
    await expect(
      registrationResource.handler(
        { nNumber: 'BANANA' },
        { ...resourceCtx, uri: new URL('faa://registration/BANANA') },
      ),
    ).rejects.toMatchObject({ data: { reason: 'invalid_n_number' } });
  });

  it('resolves the N- form and rejects a doubled hyphen', async () => {
    const out = await registrationResource.handler(
      { nNumber: 'N-12345' },
      { ...resourceCtx, uri: new URL('faa://registration/N-12345') },
    );
    expect(out.nNumber).toBe('12345');
    await expect(
      registrationResource.handler(
        { nNumber: 'N--12345' },
        { ...resourceCtx, uri: new URL('faa://registration/N--12345') },
      ),
    ).rejects.toMatchObject({ data: { reason: 'invalid_n_number' } });
  });
});

const { searchCancellationsTool } = await import(
  '@/mcp-server/tools/definitions/search-cancellations.tool.js'
);
const { markClassificationCurrent } = await import('../fixtures/build-fixture-db.js');

/**
 * faa_search_cancellations through its handler and format(). The matching rules
 * are tabled at the service seam; these prove the wiring: filters reach the
 * service as sent, every row field reaches both surfaces, owner data reaches
 * neither, and a row withholds the builder name exactly where
 * faa_get_registration_status withholds it for the same cancellation.
 */
describe('faa_search_cancellations', () => {
  type Filters = Omit<Parameters<typeof searchCancellationsTool.handler>[0], 'limit' | 'offset'>;
  afterAll(() => resetRegistryService());

  const search = async (filters: Filters) => {
    const ctx = createMockContext({ errors: searchCancellationsTool.errors });
    const out = await searchCancellationsTool.handler({ ...filters, limit: 25, offset: 0 }, ctx);
    const block = searchCancellationsTool.format?.(out)[0];
    return { out, enrichment: getEnrichment(ctx), text: block?.type === 'text' ? block.text : '' };
  };

  it('passes a padded lowercase serial to the service and renders every row field', async () => {
    await initService(true);
    const { out, enrichment, text } = await search({ serialNumber: ' 172s9001 ' });
    expect(enrichment).toMatchObject({ totalCount: 4 });
    expect(out.cancellations.map(({ nNumber }) => nNumber)).toEqual([
      '611DR',
      '610DR',
      '613DR',
      '612DR',
    ]);
    expect(out.cancellations[1]).toEqual({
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
    });
    expect(text).toContain('### N610DR (N-number: 610DR) — 2001 CESSNA 172S');
    for (const rendered of [
      'Cancelled: 2019-03-04',
      'Serial: 172S9001',
      'Mfr/model code: 2072714',
      'Export country: CANADA',
      'Status recorded at cancellation: Valid registration (V)',
      'Mode S: A80B1C',
    ]) {
      expect(text).toContain(rendered);
    }
    // FAA blank year 0 and an unreferenced code stay absent rather than rendered.
    expect(out.cancellations[0]).not.toHaveProperty('yearManufactured');
    expect(text).toContain('### N611DR (N-number: 611DR) — CESSNA 172S\n');
    expect(out.cancellations[3]).not.toHaveProperty('cancelDate');
    expect(out.cancellations[3]).not.toHaveProperty('make');
    expect(text).toContain('### N612DR (N-number: 612DR)\n');
  });

  it('renders each row status as faa_get_registration_status renders the same cancellation', async () => {
    await initService(true);
    const { out, text } = await search({ serialNumber: '172S9001' });
    expect(out.cancellations).toHaveLength(4);
    for (const row of out.cancellations) {
      const status = await getRegistrationStatusTool.handler(
        { nNumber: row.nNumberDisplay },
        statusCtx,
      );
      const block = getRegistrationStatusTool.format?.(status)[0];
      const statusText = block?.type === 'text' ? block.text : '';
      const line = statusText
        .split('\n')
        .find((l) => l.startsWith('**Status recorded at cancellation:** '));
      expect(line, row.nNumber).toBeDefined();
      const value = line?.slice('**Status recorded at cancellation:** '.length) ?? '';
      expect(value, row.nNumber).not.toBe('');
      expect(text, row.nNumber).toContain(`Status recorded at cancellation: ${value}`);
    }
    expect(text).toContain('Status recorded at cancellation: Valid registration (V)');
  });

  it('lets the service reject a call whose filters are all blank', async () => {
    await initService(true);
    await expect(
      search({ serialNumber: ' ', exportCountry: '', cancelDateFrom: '\t' }),
    ).rejects.toMatchObject({ data: { reason: 'no_filters' } });
  });

  it.each([true, false])(
    'returns and renders no owner name or address with redaction %s',
    async (redact) => {
      await initService(redact);
      for (const filters of [
        { serialNumber: '172S9001' },
        { exportCountry: 'canada' },
        { manufacturerModelCode: '20727' },
        { cancelDateTo: '2030-01-01' },
      ]) {
        const { out, text } = await search(filters);
        expect(out.cancellations.length, JSON.stringify(filters)).toBeGreaterThan(0);
        const surfaces = `${JSON.stringify(out)}\n${text}`;
        for (const pii of [
          'OWNER',
          'PRIVATE',
          'PHYSICAL',
          'OLD RAMP',
          'UNIT 4',
          'BLDG 9',
          'RENTON',
          '97001',
          '98057',
        ]) {
          expect(surfaces, `${JSON.stringify(filters)} → ${pii}`).not.toContain(pii);
        }
      }
    },
  );

  it.each([
    { redact: true, current: false, shown: false },
    { redact: true, current: true, shown: true },
    { redact: false, current: false, shown: true },
  ])(
    'withholds a builder name exactly where the status tool does: %j',
    async ({ redact, current, shown }) => {
      await initService(redact);
      const handle = await getRegistryService().mirrorInstance.raw();
      handle.exec("UPDATE aircraft_ref SET builder_cert_code = '1' WHERE code = '1234567'");
      if (current) markClassificationCurrent(handle);

      const { out, text } = await search({ serialNumber: 'SPX-1' });
      const status = await getRegistrationStatusTool.handler({ nNumber: 'N614DR' }, statusCtx);
      const block = getRegistrationStatusTool.format?.(status)[0];
      const statusText = block?.type === 'text' ? block.text : '';
      const [row] = out.cancellations;
      const [history] = status.cancellations ?? [];
      expect(row).toMatchObject({ nNumber: '614DR', serialNumber: 'SPX-1' });
      expect({ make: row?.make, model: row?.model }).toEqual({
        make: history?.make,
        model: history?.model,
      });
      expect(row?.make === 'SPARSE AERO').toBe(shown);
      expect(text.includes('SPARSE AERO')).toBe(shown);
      expect(statusText.includes('SPARSE AERO')).toBe(shown);
    },
  );
});
