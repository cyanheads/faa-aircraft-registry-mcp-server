/**
 * @fileoverview End-to-end regression guard for the FAA ingester over a small,
 * synthetic ZIP at the download boundary. It
 * exercises the whole rebuild path the memory fix touches: lazy per-entry
 * decompression, streaming line parsing straight from the entry buffers, the
 * chunked auxiliary inserts, and the MASTER → ACFTREF/ENGINE join. The MASTER and
 * DEREG fixtures deliberately exceed the ingester's 5000-row page/batch size so
 * the multi-page and multi-transaction paths run, and a row referencing an unknown
 * type code proves the join fabricates nothing for a missing reference.
 * @module tests/services/ingest.test
 */

import { type Mirror, sqliteMirrorStore } from '@cyanheads/mcp-ts-core/mirror';
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { CLASSIFICATION_RULE } from '@/services/registry/builder-classification.js';
import { createRegistryMirror } from '@/services/registry/registry-mirror.js';
import { RegistryService } from '@/services/registry/registry-service.js';
import { withRegistrySnapshot } from '@/services/registry/registry-snapshot.js';
import { registrationStoreSpec } from '@/services/registry/schema.js';
import { buildFixtureDb, tempDbPath } from '../fixtures/build-fixture-db.js';
import { makeZip, type ZipInput } from '../fixtures/make-zip.js';

/** Rows beyond one page — forces the MASTER paging / DEREG batching to loop. */
const OVER_ONE_PAGE = 5003;

const engineTxt = 'CODE,MFR,MODEL,TYPE,HORSEPOWER\n41514,LYCOMING,IO-360,1,180\n';
const acftrefTxt =
  'CODE,MFR,MODEL,TYPE-ACFT,TYPE-ENG,NO-ENG,NO-SEATS\n2072714,CESSNA,172S,4,1,1,4\n';

/** MASTER with a known-good row, an unknown-type-code row, then filler past a page. */
function masterTxt(): string {
  const header = 'N-NUMBER,MFR MDL CODE,ENG MFR MDL,NAME,STATUS CODE,MODE S CODE HEX,YEAR MFR';
  const rows = [
    '10000,2072714,41514,OWNER GOOD,V,A00000,2010', // joins CESSNA/172S/LYCOMING
    '10001,9999999,41514,OWNER ORPHAN,V,A00001,2011', // unknown aircraft code → make null
  ];
  for (let i = rows.length; i < OVER_ONE_PAGE; i++) {
    rows.push(`${20000 + i},2072714,41514,FILLER ${i},V,B${String(i).padStart(5, '0')},2000`);
  }
  return `${header}\n${rows.join('\n')}\n`;
}

/** DEREG with a known row, then filler past a batch. */
function deregTxt(): string {
  const header =
    'N-NUMBER,SERIAL NUMBER,MFR MDL CODE,STATUS CODE,CANCEL DATE,MODE S CODE HEX,NAME,CITY,STATE,CERT-ISSUE-DATE,AIR-WORTH-DATE,CERTIFICATION';
  const rows = [
    '90001,DSN1,2072714,22,20200615,DEAD01,FORMER OWNER,RENTON,WA,20190305,20181203,1T',
    '89999,SPARSE,2072714,22,20200615,DEAD02,FORMER OWNER,RENTON,WA,,20181020,0',
  ];
  for (let i = rows.length; i < OVER_ONE_PAGE - 1; i++) {
    rows.push(
      `${90000 + i},DSN${i},2072714,22,20200615,C${String(i).padStart(5, '0')},GONE ${i},KENT,WA`,
    );
  }
  return `${header}\n${rows.join('\n')}\n`;
}

const reservedTxt =
  'N-NUMBER,REGISTRANT,CITY,STATE,TR,RSV DATE\n70001,RESERVER LLC,TACOMA,WA,FP,20260101\n70002,SKY HOLD,OLYMPIA,WA,FP,20260201\n';

let restoreFetch: () => void;
let mirror: Mirror;

beforeAll(async () => {
  const zip = makeZip([
    { name: 'ENGINE.txt', data: Buffer.from(engineTxt, 'latin1') },
    { name: 'ACFTREF.txt', data: Buffer.from(acftrefTxt, 'latin1') },
    { name: 'MASTER.txt', data: Buffer.from(masterTxt(), 'latin1') },
    { name: 'DEREG.txt', data: Buffer.from(deregTxt(), 'latin1') },
    { name: 'RESERVED.txt', data: Buffer.from(reservedTxt, 'latin1') },
    { name: 'DEALER.txt', data: Buffer.from('X,Y\n1,2\n', 'latin1') }, // present but never read
  ]);

  const fetchZip = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(zip));
  restoreFetch = () => fetchZip.mockRestore();
  const url = 'https://example.invalid/ReleasableAircraft.zip';

  mirror = createRegistryMirror({ mirrorPath: tempDbPath(), databaseUrl: url });
  await mirror.runSync({ mode: 'init', signal: AbortSignal.timeout(60_000) });
}, 60_000);

afterAll(async () => {
  await mirror?.close();
  restoreFetch?.();
});

describe('FAA mirror rebuild', () => {
  async function count(table: string): Promise<number> {
    const handle = await mirror.raw();
    return handle.prepare<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`).get()?.n ?? -1;
  }

  it('ingests every table across page/batch boundaries', async () => {
    expect(await count('registration')).toBe(OVER_ONE_PAGE);
    expect(await count('dereg')).toBe(OVER_ONE_PAGE - 1);
    expect(await count('reserved')).toBe(2);
    expect(await count('aircraft_ref')).toBe(1);
    expect(await count('engine_ref')).toBe(1);
  });

  it('joins MASTER → ACFTREF/ENGINE with decoded make/model/engine', async () => {
    const [row] = await mirror.getByIds(['10000']);
    expect(row?.make).toBe('CESSNA');
    expect(row?.model).toBe('172S');
    expect(row?.engine_make).toBe('LYCOMING');
    expect(row?.aircraft_type_code).toBe('4');
    expect(row?.mode_s_code_hex).toBe('A00000');
    expect(row?.year_mfr).toBe(2010);
  });

  it('fabricates nothing when a MASTER row references an unknown type code', async () => {
    const [row] = await mirror.getByIds(['10001']);
    expect(row?.make).toBeNull();
    expect(row?.model).toBeNull();
    // The engine code is known, so the engine join still resolves.
    expect(row?.engine_make).toBe('LYCOMING');
  });

  it('populates the dereg table with parsed + normalized fields', async () => {
    const handle = await mirror.raw();
    const row = handle
      .prepare<{ cancel_date: string; owner_name: string }>(
        'SELECT cancel_date, owner_name FROM dereg WHERE n_number = ?',
      )
      .get('90001');
    expect(row?.owner_name).toBe('FORMER OWNER');
    expect(row?.cancel_date).toBe('2020-06-15'); // FAA YYYYMMDD → ISO
  });

  it('ingests cancellation dates and the class from the published DEREG headers', async () => {
    const handle = await mirror.raw();
    const read = handle.prepare(
      'SELECT cert_issue_date, airworthiness_date, airworthiness_class_code FROM dereg WHERE n_number = ?',
    );
    expect(read.get('90001')).toEqual({
      cert_issue_date: '2019-03-05',
      airworthiness_date: '2018-12-03',
      airworthiness_class_code: '1',
    });
    expect(read.get('89999')).toEqual({
      cert_issue_date: null,
      airworthiness_date: '2018-10-20',
      airworthiness_class_code: '0',
    });
    expect(read.get('95001')).toEqual({
      cert_issue_date: null,
      airworthiness_date: null,
      airworthiness_class_code: null,
    });
  });

  it('leaves the cancellation search indexes on dereg after an init and a refresh', async () => {
    const handle = await mirror.raw();
    const indexes = () =>
      Object.fromEntries(
        handle
          .prepare<{ name: string; sql: string }>(
            `SELECT name, sql FROM sqlite_master
              WHERE type = 'index' AND tbl_name = 'dereg' AND name GLOB 'idx_dereg_*'
              ORDER BY name`,
          )
          .all()
          .map(({ name, sql }) => [name, sql.replace(/\s+/g, ' ').replace(/^.* ON dereg /, '')]),
      );
    const expected = {
      idx_dereg_cancel_date: '(cancel_date DESC, n_number)',
      idx_dereg_export_country: '(export_country COLLATE NOCASE, cancel_date DESC, n_number)',
      idx_dereg_mfr_mdl_code: '(mfr_mdl_code, cancel_date DESC, n_number)',
      idx_dereg_n_number: '(n_number)',
      idx_dereg_serial_nocase: '(serial_number COLLATE NOCASE)',
    };
    expect(indexes()).toEqual(expected);
    await mirror.runSync({ mode: 'refresh', signal: AbortSignal.timeout(60_000) });
    expect(await count('dereg')).toBe(OVER_ONE_PAGE - 1);
    expect(indexes()).toEqual(expected);
  }, 60_000);
});

/** Run the real ingest generator against a private seeded store and synthetic ZIP. */
async function manifestProbe(
  entries: ZipInput[],
  expectedError?: string,
  corruptFirst = false,
  dataAsOf?: string,
): Promise<void> {
  const path = tempDbPath();
  await buildFixtureDb(path);
  const mirror = createRegistryMirror({
    mirrorPath: path,
    databaseUrl: 'https://example.invalid/fixture.zip',
  });
  const handle = await mirror.raw();
  const zip = makeZip(entries);
  if (corruptFirst) zip.writeUInt32LE(0, 0);
  const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(zip));
  try {
    const run = mirror.runSync({ mode: 'init', signal: AbortSignal.timeout(5000) });
    if (expectedError) {
      await expect(run).rejects.toThrow(new RegExp(expectedError, 'i'));
      expect(withRegistrySnapshot(handle, (snapshot) => snapshot)).toEqual({});
      for (const [table, total] of [
        ['registration', 4],
        ['aircraft_ref', 6],
        ['engine_ref', 1],
        ['dereg', 11],
        ['reserved', 1],
      ] as const) {
        expect(handle.prepare<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`).get()?.n).toBe(
          total,
        );
      }
      expect(
        handle.prepare('SELECT * FROM registration WHERE n_number = ?').get('12345'),
      ).toBeDefined();
    } else {
      await run;
      expect(handle.prepare('SELECT n_number FROM registration').all()).toEqual([
        { n_number: '10000' },
      ]);
      expect(withRegistrySnapshot(handle, (snapshot) => snapshot.dataAsOf)).toBe(dataAsOf);
    }
  } finally {
    fetch.mockRestore();
    await mirror.close();
  }
}

const auxiliaryEntries: ZipInput[] = [
  { name: 'ENGINE.txt', data: Buffer.from(engineTxt) },
  { name: 'ACFTREF.txt', data: Buffer.from(acftrefTxt) },
  { name: 'DEREG.txt', data: Buffer.from(deregTxt()) },
  { name: 'RESERVED.txt', data: Buffer.from(reservedTxt) },
];
const oneMaster = Buffer.from('N-NUMBER,MFR MDL CODE\n10000,2072714\n');
const nov9 = ((2026 - 1980) << 9) | (11 << 5) | 9;

describe('archive manifest', () => {
  it.each(['ENGINE.txt', 'ACFTREF.txt', 'DEREG.txt', 'RESERVED.txt'])(
    'rejects missing %s without wiping any table',
    async (missing) => {
      await manifestProbe(
        [
          ...auxiliaryEntries.filter((entry) => entry.name !== missing),
          { name: 'MASTER.txt', data: oneMaster },
        ],
        missing,
      );
    },
  );

  it('rejects a partial split even when a legacy MASTER is present', async () => {
    await manifestProbe(
      [
        ...auxiliaryEntries,
        { name: 'MASTER-1.txt', data: oneMaster },
        { name: 'MASTER.txt', data: oneMaster },
      ],
      'MASTER-2.txt',
    );
  });

  it.each(['MASTER-0.txt', 'MASTER-10.txt', 'MASTER-01.txt'])(
    'rejects unexpected %s without falling back to legacy',
    async (name) => {
      await manifestProbe(
        [...auxiliaryEntries, { name: 'MASTER.txt', data: oneMaster }, { name, data: oneMaster }],
        name.toUpperCase(),
      );
    },
  );

  it('rejects an archive with no MASTER without wiping', async () => {
    await manifestProbe(auxiliaryEntries, 'MASTER.txt');
  });

  it('rejects a sole MASTER part before inflating its corrupt body', async () => {
    const entry = { name: 'MASTER-1.txt', data: oneMaster };
    await manifestProbe([entry], 'ACFTREF.txt', true);
  });

  it('accepts all nine split parts and ignores legacy when parts are present', async () => {
    await manifestProbe(
      [
        ...auxiliaryEntries,
        ...Array.from({ length: 9 }, (_, i) => ({
          name: `folder/MASTER-${i + 1}.TXT`,
          data: i === 0 ? oneMaster : Buffer.from('N-NUMBER\n'),
          dosDate: nov9 + i,
        })),
        { name: 'MASTER.txt', data: Buffer.from('N-NUMBER\n90000\n'), dosDate: nov9 + 1 },
      ],
      undefined,
      false,
      '2026-11-09',
    );
  });
  it('accepts complete legacy archives using case-insensitive nested basenames', async () => {
    await manifestProbe(
      [...auxiliaryEntries, { name: 'MASTER.txt', data: oneMaster, dosDate: nov9 }].map(
        (entry) => ({
          ...entry,
          name: `folder/nested/${entry.name.toLowerCase()}`,
        }),
      ),
      undefined,
      false,
      '2026-11-09',
    );
  });
});

describe('generation publication', () => {
  const databaseUrl = 'https://example.invalid/registry.zip';
  const smallAuxiliaryEntries: ZipInput[] = auxiliaryEntries.map((entry) =>
    entry.name === 'DEREG.txt' ? { ...entry, data: Buffer.from('N-NUMBER\n') } : entry,
  );
  const fixtureArchive = (number: string, dosDate: number): Buffer =>
    makeZip([
      ...smallAuxiliaryEntries,
      { name: 'MASTER.txt', dosDate, data: Buffer.from(`N-NUMBER\n${number}\n`) },
    ]);

  it('blocks a separate reader during and after an abort that leaves one page committed', async () => {
    const mirrorPath = tempDbPath();
    const mirror = createRegistryMirror({ mirrorPath, databaseUrl });
    const reader = sqliteMirrorStore(registrationStoreSpec(mirrorPath));
    const stop = new AbortController();
    const abortedArchive = makeZip([
      ...smallAuxiliaryEntries,
      {
        name: 'MASTER.txt',
        dosDate: nov9 + 1,
        data: Buffer.from(
          `N-NUMBER\n${Array.from({ length: 5001 }, (_, i) => 10000 + i).join('\n')}\n`,
        ),
      },
    ]);
    const fetch = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementationOnce(async () => new Response(fixtureArchive('99991', nov9)))
      .mockImplementationOnce(async () => new Response(abortedArchive))
      .mockImplementationOnce(async () => new Response(fixtureArchive('99992', nov9 + 2)));
    try {
      await mirror.runSync({ mode: 'init' });
      const handle = await reader.raw();
      const readDate = () => withRegistrySnapshot(handle, (snapshot) => snapshot.dataAsOf);
      const loading = expect.objectContaining({
        data: { reason: 'mirror_loading', retryable: true },
      });
      expect(readDate()).toBe('2026-11-09');
      await expect(
        mirror.runSync({
          mode: 'refresh',
          signal: stop.signal,
          onProgress(progress) {
            expect(progress.records).toBe(5000);
            expect(readDate).toThrow(loading);
            stop.abort(new Error('Stopped after first page'));
          },
        }),
      ).rejects.toThrow('Stopped after first page');
      expect(await reader.count()).toBe(5000);
      expect(readDate).toThrow(loading);
      await mirror.runSync({ mode: 'refresh' });
      expect(readDate()).toBe('2026-11-11');
      expect(await reader.count()).toBe(1);
    } finally {
      fetch.mockRestore();
      await Promise.all([mirror.close(), reader.close()]);
    }
  });

  it('keeps the old date and data when the download fails before the wipe', async () => {
    const mirror = createRegistryMirror({ mirrorPath: tempDbPath(), databaseUrl });
    const fetch = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementationOnce(async () => new Response(fixtureArchive('12345', nov9)))
      .mockImplementationOnce(async () => new Response(null, { status: 503 }));
    try {
      await mirror.runSync({ mode: 'init' });
      await expect(mirror.runSync({ mode: 'refresh' })).rejects.toThrow('HTTP 503');
      const handle = await mirror.raw();
      expect(
        withRegistrySnapshot(handle, (snapshot) => ({
          ...snapshot,
          rows: handle.prepare('SELECT n_number FROM registration').all(),
        })),
      ).toEqual({ dataAsOf: '2026-11-09', rows: [{ n_number: '12345' }] });
    } finally {
      fetch.mockRestore();
      await mirror.close();
    }
  });

  it('rejects an expired writer before it can wipe the takeover generation', async () => {
    const mirrorPath = tempDbPath();
    const stale = createRegistryMirror({ mirrorPath, databaseUrl });
    const fresh = createRegistryMirror({ mirrorPath, databaseUrl });
    const entered = Promise.withResolvers<void>();
    const first = Promise.withResolvers<Response>();
    const fetch = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementationOnce(() => {
        entered.resolve();
        return first.promise;
      })
      .mockImplementationOnce(async () => new Response(fixtureArchive('20002', nov9 + 1)));
    const staleRun = stale.runSync({ mode: 'refresh' });
    // Attach the rejection assertion before unblocking the async download.
    const rejected = expect(staleRun).rejects.toMatchObject({
      data: { reason: 'sync_lease_lost' },
    });
    try {
      await entered.promise;
      await expect(stale.runSync({ mode: 'refresh' })).rejects.toMatchObject({
        data: { reason: 'sync_locked' },
      });
      const handle = await fresh.raw();
      handle.exec('UPDATE mirror_sync_lease SET expires_at = 0');
      await fresh.runSync({ mode: 'refresh' });
      first.resolve(new Response(fixtureArchive('10001', nov9)));
      await rejected;
      expect(
        withRegistrySnapshot(handle, (snapshot) => ({
          ...snapshot,
          rows: handle.prepare('SELECT n_number FROM registration').all(),
        })),
      ).toEqual({ dataAsOf: '2026-11-10', rows: [{ n_number: '20002' }] });
    } finally {
      first.resolve(new Response(null, { status: 503 }));
      await Promise.allSettled([staleRun, rejected]);
      fetch.mockRestore();
      await Promise.all([stale.close(), fresh.close()]);
    }
  });

  it('keeps the generation loading when the terminal state transaction fails', async () => {
    const mirror = createRegistryMirror({ mirrorPath: tempDbPath(), databaseUrl });
    const fetch = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () => new Response(fixtureArchive('12345', nov9)));
    try {
      const handle = await mirror.raw();
      handle.exec(`
        CREATE TRIGGER reject_terminal BEFORE UPDATE OF status ON mirror_sync_state
        WHEN NEW.status = 'complete'
        BEGIN SELECT RAISE(ABORT, 'terminal commit failed'); END;
      `);
      await expect(mirror.runSync({ mode: 'init' })).rejects.toThrow('terminal commit failed');
      expect(await mirror.store.count()).toBe(1);
      expect(() => withRegistrySnapshot(handle, () => undefined)).toThrow(
        expect.objectContaining({ data: { reason: 'mirror_loading', retryable: true } }),
      );
      handle.exec('DROP TRIGGER reject_terminal');
      await mirror.runSync({ mode: 'refresh' });
      expect(withRegistrySnapshot(handle, (snapshot) => snapshot)).toEqual({
        dataAsOf: '2026-11-09',
      });
    } finally {
      fetch.mockRestore();
      await mirror.close();
    }
  });
});

describe('manufacturer classification and cancellation fields', () => {
  it('considers primary and co-owners in both files, preferring MASTER organizations', async () => {
    const mirror = createRegistryMirror({
      mirrorPath: tempDbPath(),
      databaseUrl: 'https://example.invalid/registry.zip',
    });
    const zip = makeZip([
      { name: 'ENGINE.txt', data: Buffer.from(engineTxt) },
      { name: 'RESERVED.txt', data: Buffer.from(reservedTxt) },
      {
        name: 'ACFTREF.txt',
        data: Buffer.from(
          [
            'CODE,MFR,MODEL,BUILD-CERT-IND',
            '1000001,MASTER PRIMARY,MX,1',
            '1000002,MASTER OTHER,MX,2',
            '1000003,DEREG PRIMARY,MX,1',
            '1000004,DEREG OTHER,MX,2',
            '1000005,ORGANIZATION,MX,2',
            '1000006,CERTIFIED,MX,0',
            '1000007,UNMATCHED,MX,1',
            '1000008,UNKNOWN,MX,',
          ].join('\n'),
        ),
      },
      {
        name: 'DEREG.txt',
        data: Buffer.from(
          [
            'N-NUMBER,MFR-MDL-CODE,NAME,OTHER-NAMES(5),EXP-COUNTRY,YEAR-MFR',
            '44441,1000003, dereg primary ,,CANADA,1987',
            '44442,1000004,OTHER OWNER,DEREG OTHER,,',
            '44443,1000005,ORGANIZATION,,,',
          ].join('\n'),
        ),
      },
      {
        name: 'MASTER.txt',
        data: Buffer.from(
          [
            'N-NUMBER,MFR MDL CODE,NAME,OTHER NAMES(5),TYPE REGISTRANT,CERTIFICATION',
            '11111,1000001, master primary ,,1,6  A  ',
            '22222,1000002,OTHER OWNER,MASTER OTHER,1,',
            '33333,1000005,ORGANIZATION,,7,',
            '44444,1000006,CERTIFIED,,1,',
          ].join('\n'),
        ),
      },
    ]);
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(zip));
    try {
      await mirror.runSync({ mode: 'init' });
      const handle = await mirror.raw();
      const flags = handle
        .prepare<{ manufacturer_redacted: number | null }>(
          'SELECT manufacturer_redacted FROM aircraft_ref ORDER BY code',
        )
        .all();
      expect(flags.map((row) => row.manufacturer_redacted)).toEqual([1, 1, 1, 1, 0, 0, 0, null]);
      expect(
        handle
          .prepare('SELECT export_country, year_mfr FROM dereg ORDER BY n_number LIMIT 2')
          .all(),
      ).toEqual([
        { export_country: 'CANADA', year_mfr: 1987 },
        { export_country: null, year_mfr: null },
      ]);
      expect(
        handle
          .prepare('SELECT approved_operations_raw FROM registration WHERE n_number = ?')
          .get('11111'),
      ).toEqual({
        approved_operations_raw: '  A',
      });
      const persistedDereg = handle.prepare('SELECT * FROM dereg WHERE n_number = ?').get('44442');
      expect(JSON.stringify(persistedDereg)).not.toContain('DEREG OTHER');
    } finally {
      fetch.mockRestore();
      await mirror.close();
    }
  });
});

/**
 * Builder names compared as word sets. Each ACFTREF code carries one case; the
 * MASTER and DEREG rows reference it with the registrant evidence the case needs.
 */
describe('builder names that reorder or abbreviate a registrant name', () => {
  const acftref = [
    'CODE,MFR,MODEL,BUILD-CERT-IND',
    '3210001,JOHN A SMITH,MX,1',
    '3210002,JANE DOE,MX,1',
    '3210003,RICHARD K ROE,MX,2',
    '3210004,PAUL D CANNON,MX,1',
    '3210005,PETER ADAMS/MARIA LOPEZ,MX,1',
    '3210006,WILLIAM SMITH JR,MX,1',
    '3210007,MARY K JONES,MX,1',
    '3210008,CHARLES PERRY THOMAS,MX,1',
    '3210009,ANN LEE & TOM LEE,MX,2',
    '3210020,NORTH STAR,MX,1',
    '3210021,BLUE SKY BALLOONS,MX,2',
    '3210022,K-TWO AIRCRAFT INC,MX,1',
    '3210023,JOHN A SMITH,MX,0',
    '3210024,SMITH,MX,1',
    '3210025,ROBERT LEE GREEN,MX,1',
    '3210026,OAK RIVER FLYERS,MX,1',
    '3210027,EAGLE GLIDER CLUB NO 3,MX,1',
    '3210028,---,MX,1',
  ];
  const master = [
    'N-NUMBER,MFR MDL CODE,NAME,OTHER NAMES(1),TYPE REGISTRANT',
    '32001,3210001,SMITH JOHN A,,1',
    '32002,3210002,DOE JANE M,,1',
    '32003,3210003,ROE RICHARD,,1',
    '32004,3210004,CANNON PAUL DOUGLAS,,4',
    '32005,3210005,LOPEZ MARIA T,,1',
    '32007,3210007,UNRELATED PILOT,JONES MARY K,1',
    '32008,3210008,THOMAS CHARLES P,,2',
    '32021,3210021,UNRELATED PILOT,BLUE SKY BALLOONS INTL,1',
    '32022,3210022,K TWO AIRCRAFT INC,,3',
    '32023,3210023,SMITH JOHN A,,1',
    '32024,3210024,SMITH JOHN A,,1',
    '32025,3210025,GREEN ROBERT,,',
    '32026,3210026,OAK RIVER FLYERS LLC,,7',
  ];
  const dereg = [
    'N-NUMBER,MFR-MDL-CODE,NAME,OTHER-NAMES(1)',
    '42006,3210006,SMITH WILLIAM,',
    '42009,3210009,UNRELATED PILOT,LEE TOM',
    '42020,3210020,NORTH STAR AVIATION INC,',
    '42022,3210022,K-TWO AIRCRAFT INC,',
    '42027,3210027,EAGLE GLIDER CLUB NO 4,',
    '42028,3210028,---,',
  ];
  let flags: Map<string, number | null>;

  beforeAll(async () => {
    const mirror = createRegistryMirror({
      mirrorPath: tempDbPath(),
      databaseUrl: 'https://example.invalid/registry.zip',
    });
    const zip = makeZip([
      { name: 'ENGINE.txt', data: Buffer.from(engineTxt) },
      { name: 'RESERVED.txt', data: Buffer.from(reservedTxt) },
      { name: 'ACFTREF.txt', data: Buffer.from(acftref.join('\n')) },
      { name: 'DEREG.txt', data: Buffer.from(dereg.join('\n')) },
      { name: 'MASTER.txt', data: Buffer.from(master.join('\n')) },
    ]);
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(zip));
    try {
      await mirror.runSync({ mode: 'init' });
      const handle = await mirror.raw();
      const rows = handle
        .prepare<{ code: string; manufacturer_redacted: number | null }>(
          'SELECT code, manufacturer_redacted FROM aircraft_ref',
        )
        .all();
      flags = new Map(rows.map((row) => [row.code, row.manufacturer_redacted]));
    } finally {
      fetch.mockRestore();
      await mirror.close();
    }
  });

  it.each([
    ['3210001', 'a reordered registrant name'],
    ['3210002', 'a builder missing the registrant middle initial'],
    ['3210003', 'a builder adding a middle initial'],
    ['3210004', 'an initial against a full middle name (co-owned registrant)'],
    ['3210005', 'one person in a /-joined builder pair'],
    ['3210006', 'a DEREG registrant with the same core words'],
    ['3210007', 'a MASTER co-owner with the same words'],
    ['3210008', 'a partnership registrant whose core words the builder contains'],
    ['3210009', 'one person in an &-joined pair against a DEREG co-owner'],
  ])('withholds %s: %s', (code) => {
    expect(flags.get(code)).toBe(1);
  });

  it.each([
    ['3210020', 'a builder name a DEREG registrant name merely contains'],
    ['3210021', 'a builder name a co-owner name merely contains'],
    ['3210023', 'a type-certificated manufacturer'],
    ['3210024', 'a one-word builder name'],
    ['3210025', 'a builder containing an untyped MASTER registrant name'],
    ['3210026', 'a builder an organization registrant name contains'],
    ['3210027', 'a club differing only by its number'],
  ])('keeps %s public: %s', (code) => {
    expect(flags.get(code)).toBe(0);
  });

  it('keeps a name public when an organization registrant has the same words, despite a DEREG match', () => {
    expect(flags.get('3210022')).toBe(0);
  });

  it('never matches a builder name without letters or digits', () => {
    expect(flags.get('3210028')).toBe(0);
  });
});

describe('index built before word-set classification', () => {
  it('withholds every non-type-certificated name until a refresh classifies it again', async () => {
    const mirrorPath = tempDbPath();
    const databaseUrl = 'https://example.invalid/registry.zip';
    const zip = makeZip([
      { name: 'ENGINE.txt', data: Buffer.from(engineTxt) },
      { name: 'RESERVED.txt', data: Buffer.from(reservedTxt) },
      {
        name: 'ACFTREF.txt',
        data: Buffer.from(
          [
            'CODE,MFR,MODEL,BUILD-CERT-IND',
            '3220001,JOHN A SMITH,MX,1',
            '3220002,PUBLIC KIT WORKS,MX,2',
            '3220003,CERTIFIED MAKER,MX,0',
          ].join('\n'),
        ),
      },
      { name: 'DEREG.txt', data: Buffer.from('N-NUMBER\n') },
      {
        name: 'MASTER.txt',
        data: Buffer.from(
          'N-NUMBER,MFR MDL CODE,NAME,TYPE REGISTRANT\n32201,3220001,SMITH JOHN A,1\n',
        ),
      },
    ]);
    const readFlags = (handle: Awaited<ReturnType<Mirror['raw']>>) =>
      handle
        .prepare<{ manufacturer_redacted: number | null }>(
          'SELECT manufacturer_redacted FROM aircraft_ref ORDER BY code',
        )
        .all()
        .map((row) => row.manufacturer_redacted);
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(zip));
    try {
      const builder = createRegistryMirror({ mirrorPath, databaseUrl });
      await builder.runSync({ mode: 'init' });
      // Recreate what a 0.2.0 rebuild left behind: every name classified public
      // by exact string comparison, at schema version 2.
      const old = await builder.raw();
      old.exec(`
        UPDATE aircraft_ref SET manufacturer_redacted = 0;
        ALTER TABLE dereg DROP COLUMN cert_issue_date;
        ALTER TABLE dereg DROP COLUMN airworthiness_date;
        ALTER TABLE dereg DROP COLUMN airworthiness_class_code;
        DELETE FROM schema_version;
        INSERT INTO schema_version (version, applied_at) VALUES (2, '2026-11-13T00:00:00Z');
      `);
      await builder.close();

      const upgraded = createRegistryMirror({ mirrorPath, databaseUrl });
      try {
        const handle = await upgraded.raw();
        expect(readFlags(handle)).toEqual([null, null, 0]);
        await upgraded.runSync({ mode: 'refresh' });
        expect(readFlags(handle)).toEqual([1, 0, 0]);
      } finally {
        await upgraded.close();
      }
    } finally {
      fetch.mockRestore();
    }
  });
});

/**
 * Each rebuild records the rule it classified by and the generation it built.
 * A release that predates the record rewrites the classification and the
 * generation but leaves the record alone, so its rebuild is never trusted.
 */
describe('classification written by another release', () => {
  const databaseUrl = 'https://example.invalid/registry.zip';
  const ctx = createMockContext();
  const zip = makeZip([
    { name: 'ENGINE.txt', data: Buffer.from(engineTxt) },
    { name: 'RESERVED.txt', data: Buffer.from(reservedTxt) },
    {
      name: 'ACFTREF.txt',
      data: Buffer.from(
        [
          'CODE,MFR,MODEL,TYPE-ACFT,BUILD-CERT-IND',
          '3240001,JOHN A SMITH,JS-1,4,1',
          '3240002,PUBLIC KIT WORKS,PK-1,4,2',
          '3240003,CERTIFIED MAKER,CM-1,4,0',
        ].join('\n'),
      ),
    },
    { name: 'DEREG.txt', data: Buffer.from('N-NUMBER\n') },
    {
      name: 'MASTER.txt',
      data: Buffer.from(
        [
          'N-NUMBER,MFR MDL CODE,NAME,TYPE REGISTRANT',
          '32401,3240001,SMITH JOHN A,1',
          '32402,3240002,KIT OWNER,1',
          '32403,3240003,CERT OWNER,1',
        ].join('\n'),
      ),
    },
  ]);
  const manufacturers = (service: RegistryService) =>
    Promise.all(
      ['3240001', '3240002', '3240003'].map(
        async (code) => (await service.getAircraftType(code, ctx))?.manufacturer,
      ),
    );
  const openService = (mirrorPath: string, redactOwnerPii: boolean) =>
    new RegistryService({ mirrorPath, databaseUrl, redactOwnerPii });

  it('records the rule and the generation of every completed rebuild', async () => {
    const mirror = createRegistryMirror({ mirrorPath: tempDbPath(), databaseUrl });
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(zip));
    const record = (handle: Awaited<ReturnType<Mirror['raw']>>) =>
      handle
        .prepare<{ rule: number; generation: number; served: number }>(
          `SELECT c.rule, c.generation, g.generation AS served
             FROM registry_classification AS c, registry_generation AS g`,
        )
        .get();
    try {
      await mirror.runSync({ mode: 'init' });
      const handle = await mirror.raw();
      const first = record(handle);
      expect(first).toEqual({
        rule: CLASSIFICATION_RULE,
        generation: expect.any(Number),
        served: expect.any(Number),
      });
      expect(first?.generation).toBe(first?.served);
      await mirror.runSync({ mode: 'refresh' });
      expect(record(handle)).toEqual({
        rule: CLASSIFICATION_RULE,
        generation: Number(first?.generation) + 1,
        served: Number(first?.generation) + 1,
      });
    } finally {
      fetch.mockRestore();
      await mirror.close();
    }
  });

  it('withholds builder-certification 1/2 names an older release classified until this release rebuilds', async () => {
    const mirrorPath = tempDbPath();
    const builder = createRegistryMirror({ mirrorPath, databaseUrl });
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(zip));
    const redacted = openService(mirrorPath, true);
    const open = openService(mirrorPath, false);
    try {
      await builder.runSync({ mode: 'init' });
      expect(await manufacturers(redacted)).toEqual([
        undefined,
        'PUBLIC KIT WORKS',
        'CERTIFIED MAKER',
      ]);
      // An older release's refresh: it claims the lease, rewrites the generation
      // marker and every classification flag, and never writes the record.
      (await builder.raw()).exec(`
        UPDATE mirror_sync_lease SET generation = generation + 1;
        UPDATE registry_generation SET owner = 'older-release', generation = generation + 1;
        UPDATE aircraft_ref SET manufacturer_redacted = 0;
      `);
      expect(await manufacturers(redacted)).toEqual([undefined, undefined, 'CERTIFIED MAKER']);
      for (const makeModel of ['smith john', 'public kit works']) {
        expect(
          (await redacted.searchRegistrations({ makeModel, limit: 25, offset: 0 }, ctx)).totalCount,
        ).toBe(0);
      }
      expect(await manufacturers(open)).toEqual([
        'JOHN A SMITH',
        'PUBLIC KIT WORKS',
        'CERTIFIED MAKER',
      ]);

      await builder.runSync({ mode: 'refresh' });
      expect(await manufacturers(redacted)).toEqual([
        undefined,
        'PUBLIC KIT WORKS',
        'CERTIFIED MAKER',
      ]);
      expect(
        (
          await redacted.searchRegistrations(
            { makeModel: 'public kit works', limit: 25, offset: 0 },
            ctx,
          )
        ).items.map(({ nNumber, make }) => [nNumber, make]),
      ).toEqual([['32402', 'PUBLIC KIT WORKS']]);
    } finally {
      fetch.mockRestore();
      await Promise.all([
        builder.close(),
        redacted.mirrorInstance.close(),
        open.mirrorInstance.close(),
      ]);
    }
  });
});

/**
 * Builder names whose last word marks a company. A DEREG or co-owner name has no
 * registrant type, and it matches only with the same words, so a match on such a
 * name is itself a company name; only a MASTER primary registrant outside the
 * organization types still withholds it. Each ACFTREF code carries one case.
 */
describe('company builder names matched only by untyped names', () => {
  const databaseUrl = 'https://example.invalid/registry.zip';
  const ctx = createMockContext();
  const acftref = [
    'CODE,MFR,MODEL,TYPE-ACFT,BUILD-CERT-IND',
    '3250001,CESSNA AIRCRAFT CO,162,4,2',
    '3250002,SONEX LTD,WAIEX,4,1',
    '3250003,EUROPA AVIATION INC,XS,4,1',
    '3250004,SMITH AERO LLC,SA-1,4,1',
    '3250005,ACME AERO INC,AA-1,4,1',
    '3250006,JOHN SMITH,JS-6,4,1',
    '3250007,OTHER WORKS,OW-7,4,1',
    '3250008,PAT DOE/DOE AERO LLC,PD-8,4,1',
    '3250009,KIM LEE/LEE AERO LLC,KL-9,4,1',
  ];
  const master = [
    'N-NUMBER,MFR MDL CODE,NAME,OTHER NAMES(1),TYPE REGISTRANT',
    '32501,3250001,LIGHT SPORT OWNER,,1',
    '32502,3250002,UNRELATED PILOT,SONEX LTD,1',
    '32504,3250004,SMITH AERO LLC,,1',
    '32505,3250005,ACME AERO INC,,',
    '32507,3250007,JOHN SMITH,,7',
  ];
  const dereg = [
    'N-NUMBER,MFR-MDL-CODE,NAME,OTHER-NAMES(1)',
    '42501,3250001,CESSNA AIRCRAFT CO,',
    '42511,3250001,CESSNA AIRCRAFT CO,',
    '42503,3250003,UNRELATED OWNER,EUROPA AVIATION INC',
    '42506,3250006,SMITH JOHN,',
    '42508,3250008,DOE PAT,',
    '42509,3250009,LEE AERO LLC,',
  ];
  const mirrorPath = tempDbPath();
  let flags: Map<string, number | null>;

  beforeAll(async () => {
    const mirror = createRegistryMirror({ mirrorPath, databaseUrl });
    const zip = makeZip([
      { name: 'ENGINE.txt', data: Buffer.from(engineTxt) },
      { name: 'RESERVED.txt', data: Buffer.from(reservedTxt) },
      { name: 'ACFTREF.txt', data: Buffer.from(acftref.join('\n')) },
      { name: 'DEREG.txt', data: Buffer.from(dereg.join('\n')) },
      { name: 'MASTER.txt', data: Buffer.from(master.join('\n')) },
    ]);
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(zip));
    try {
      await mirror.runSync({ mode: 'init' });
      const rows = (await mirror.raw())
        .prepare<{ code: string; manufacturer_redacted: number | null }>(
          'SELECT code, manufacturer_redacted FROM aircraft_ref',
        )
        .all();
      flags = new Map(rows.map((row) => [row.code, row.manufacturer_redacted]));
    } finally {
      fetch.mockRestore();
      await mirror.close();
    }
  });

  it.each([
    ['3250001', 'a company name matched only by DEREG registrants'],
    ['3250002', 'a company name matched only by a MASTER co-owner'],
    ['3250003', 'a company name matched only by a DEREG co-owner'],
    ['3250009', 'the company half of a company pair matched by a DEREG registrant'],
  ])('publishes %s: %s', (code) => {
    expect(flags.get(code)).toBe(0);
  });

  it.each([
    ['3250004', 'a company name an individual MASTER registrant on the code has'],
    ['3250005', 'a company name a MASTER registrant with no registrant type has'],
    [
      '3250006',
      'a personal name matched only by a DEREG registrant, beside an organization elsewhere',
    ],
    ['3250008', 'the person in a company pair matched by a DEREG registrant'],
  ])('withholds %s: %s', (code) => {
    expect(flags.get(code)).toBe(1);
  });

  it('shows and matches the published company name with redaction on', async () => {
    const service = new RegistryService({ mirrorPath, databaseUrl, redactOwnerPii: true });
    try {
      expect((await service.getAircraftType('3250001', ctx))?.manufacturer).toBe(
        'CESSNA AIRCRAFT CO',
      );
      const types = await service.searchAircraftTypes(
        { query: 'cessna aircraft co 162', limit: 25, offset: 0 },
        ctx,
      );
      expect(types.items.map(({ code, manufacturer }) => [code, manufacturer])).toEqual([
        ['3250001', 'CESSNA AIRCRAFT CO'],
      ]);
      const registrations = await service.searchRegistrations(
        { makeModel: 'cessna aircraft co', limit: 25, offset: 0 },
        ctx,
      );
      expect(registrations.items.map(({ nNumber, make }) => [nNumber, make])).toEqual([
        ['32501', 'CESSNA AIRCRAFT CO'],
      ]);
    } finally {
      await service.mirrorInstance.close();
    }
  });
});

/**
 * Models that carry a registrant's name. A builder-certification 1/2 model is
 * withheld when its builder name is withheld and shares a core word with it, or
 * when it holds every core word (two or more) of a type 1/2/4/9 registrant, a
 * co-owner, or a DEREG name on the code. Each ACFTREF code carries one case.
 */
describe('aircraft models that name a registrant', () => {
  const databaseUrl = 'https://example.invalid/registry.zip';
  const ctx = createMockContext();
  const acftref = [
    'CODE,MFR,MODEL,TYPE-ACFT,BUILD-CERT-IND',
    '3260001,JANE Q DOE,JANE DOE SPECIAL,4,1',
    '3260002,JANE Q DOE,DOE ONE,4,1',
    '3260003,PUBLIC KIT WORKS,PK-1 SPECIAL,4,1',
    '3260004,JOHN A SMITH,RV-7,4,1',
    '3260005,ACME AERO INC,ACME 100,4,1',
    '3260006,KIT WORKS,ROE RICHARD SPECIAL,4,2',
    '3260007,KIT WORKS TWO,MARY JONES 1,4,1',
    '3260008,KIT WORKS THREE,PAT LEE II,4,1',
    '3260009,KIT WORKS FOUR,SAM GREEN X,4,1',
    '3260010,KIT WORKS FIVE,SMITH SPECIAL,4,1',
    '3260011,KIT WORKS SIX,BLUE SKY FLYERS,4,1',
    '3260012,CERTIFIED MAKER,TOM BAKER,4,0',
    '3260013,KIT WORKS SEVEN,ANN WHITE,4,1',
  ];
  const master = [
    'N-NUMBER,MFR MDL CODE,NAME,OTHER NAMES(1),TYPE REGISTRANT,KIT MODEL',
    '33001,3260001,DOE JANE Q,,1,JANE DOE SPECIAL',
    '33011,3260001,DOE JANE Q,,1,jane doe special',
    '33021,3260001,DOE JANE Q,,1,RV-7',
    '33002,3260002,DOE JANE Q,,1,',
    '33003,3260003,PUBLIC OWNER,,1,PK-1 SPECIAL',
    '33004,3260004,SMITH JOHN A,,1,',
    '33005,3260005,PILOT PRIVATE,,1,',
    '33006,3260006,ROE RICHARD,,1,',
    '33007,3260007,SKY CLUB LLC,JONES MARY K,7,',
    '33010,3260010,SMITH,,1,',
    '33013,3260011,BLUE SKY FLYERS,,3,',
    '33012,3260012,BAKER TOM,,1,',
    '33014,3260013,WHITE ANN,,,',
  ];
  const dereg = [
    'N-NUMBER,MFR-MDL-CODE,NAME,OTHER-NAMES(1),CANCEL-DATE',
    '43001,3260001,EARLIER OWNER,,20190101',
    '43005,3260005,ACME AERO INC,,20200101',
    '43008,3260008,LEE PAT,,20200101',
    '43009,3260009,UNRELATED PERSON,GREEN SAM,20200101',
  ];
  const mirrorPath = tempDbPath();
  const models = Object.fromEntries(
    acftref.slice(1).map((line) => {
      const [code, , model] = line.split(',');
      return [String(code), String(model)];
    }),
  );
  const visibleModels = async (service: RegistryService) =>
    Object.fromEntries(
      await Promise.all(
        Object.keys(models).map(async (code) => [
          code,
          (await service.getAircraftType(code, ctx))?.model,
        ]),
      ),
    );

  beforeAll(async () => {
    const mirror = createRegistryMirror({ mirrorPath, databaseUrl });
    const zip = makeZip([
      { name: 'ENGINE.txt', data: Buffer.from(engineTxt) },
      { name: 'RESERVED.txt', data: Buffer.from(reservedTxt) },
      { name: 'ACFTREF.txt', data: Buffer.from(acftref.join('\n')) },
      { name: 'DEREG.txt', data: Buffer.from(dereg.join('\n')) },
      { name: 'MASTER.txt', data: Buffer.from(master.join('\n')) },
    ]);
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(zip));
    try {
      await mirror.runSync({ mode: 'init' });
    } finally {
      fetch.mockRestore();
      await mirror.close();
    }
  });

  const withheld = [
    ['3260001', 'a withheld builder name sharing a core word, also naming the registrant'],
    ['3260002', 'a withheld builder name sharing one core word'],
    ['3260006', 'every core word of an individual MASTER registrant under a public builder'],
    ['3260007', 'every core word of a MASTER co-owner beside an organization registrant'],
    ['3260008', 'every core word of a DEREG registrant'],
    ['3260009', 'every core word of a DEREG co-owner'],
  ] as const;
  const kept = [
    ['3260003', 'a model naming no registrant'],
    ['3260004', 'a withheld builder name sharing no word with the model'],
    ['3260005', "a company's product model, its name published despite a DEREG match"],
    ['3260010', 'a registrant name with one core word'],
    ['3260011', 'an organization registrant name'],
    ['3260012', 'a type-certificated model'],
    ['3260013', 'a MASTER registrant with no registrant type'],
  ] as const;

  it.each(withheld)('withholds %s with redaction on: %s', async (code) => {
    const service = new RegistryService({ mirrorPath, databaseUrl, redactOwnerPii: true });
    try {
      const type = await service.getAircraftType(code, ctx);
      expect(type).toMatchObject({ code });
      expect(type).not.toHaveProperty('model');
    } finally {
      await service.mirrorInstance.close();
    }
  });

  it.each(kept)('keeps %s with redaction on: %s', async (code) => {
    const service = new RegistryService({ mirrorPath, databaseUrl, redactOwnerPii: true });
    try {
      expect((await service.getAircraftType(code, ctx))?.model).toBe(models[code]);
    } finally {
      await service.mirrorInstance.close();
    }
  });

  it('stores the classification for every type-certificated and amateur-built code', async () => {
    const mirror = createRegistryMirror({ mirrorPath, databaseUrl });
    try {
      const rows = (await mirror.raw())
        .prepare<{ code: string; model_redacted: number | null }>(
          'SELECT code, model_redacted FROM aircraft_ref ORDER BY code',
        )
        .all();
      expect(
        Object.fromEntries(rows.map(({ code, model_redacted }) => [code, model_redacted])),
      ).toEqual(
        Object.fromEntries(
          Object.keys(models).map((code) => [
            code,
            withheld.some(([hidden]) => hidden === code) ? 1 : 0,
          ]),
        ),
      );
    } finally {
      await mirror.close();
    }
  });

  it('outputs every model with redaction off', async () => {
    const service = new RegistryService({ mirrorPath, databaseUrl, redactOwnerPii: false });
    try {
      expect(await visibleModels(service)).toEqual(models);
    } finally {
      await service.mirrorInstance.close();
    }
  });

  it('withholds a kit model repeating a withheld model, in any case, and keeps a different one', async () => {
    const redacted = new RegistryService({ mirrorPath, databaseUrl, redactOwnerPii: true });
    const open = new RegistryService({ mirrorPath, databaseUrl, redactOwnerPii: false });
    const kit = async (service: RegistryService, nNumber: string) =>
      (await service.lookupRegistration(nNumber, ctx))?.kitModel;
    try {
      expect(await kit(redacted, '33001')).toBeUndefined();
      expect(await kit(redacted, '33011')).toBeUndefined();
      expect(await kit(redacted, '33021')).toBe('RV-7');
      expect(await kit(redacted, '33003')).toBe('PK-1 SPECIAL');
      expect(await kit(open, '33001')).toBe('JANE DOE SPECIAL');
      expect(await kit(open, '33011')).toBe('jane doe special');
    } finally {
      await Promise.all([redacted.mirrorInstance.close(), open.mirrorInstance.close()]);
    }
  });
});
