/**
 * @fileoverview Mirror-schema tests. Covers the auxiliary-table migration
 * against the framework's own runner rather than the hand-applied path the
 * fixture builder uses: the runner applies `up()` on a freshly created database
 * as well as on upgrade, so the reference/status tables and the aircraft_ref FTS
 * index must exist the moment a cold mirror opens.
 * @module tests/services/schema.test
 */

import { type SqliteHandle, sqliteMirrorStore } from '@cyanheads/mcp-ts-core/mirror';
import { afterEach, describe, expect, it } from 'vitest';
import { visibleManufacturer, visibleModel } from '@/services/registry/registry-search.js';
import { withRegistrySnapshot } from '@/services/registry/registry-snapshot.js';
import {
  AIRCRAFT_REF_FTS,
  AIRCRAFT_REF_TABLE,
  DEREG_TABLE,
  ENGINE_REF_TABLE,
  REGISTRATION_TABLE,
  RESERVED_TABLE,
  registrationStoreSpec,
} from '@/services/registry/schema.js';
import { markClassificationCurrent, tempDbPath } from '../fixtures/build-fixture-db.js';
import { explainQueryPlan } from '../helpers/sqlite-plan.js';

/** Table/index names present in `sqlite_master` after a fresh open. */
async function objectNames(store: ReturnType<typeof sqliteMirrorStore>): Promise<Set<string>> {
  const handle = await store.raw();
  const rows = handle
    .prepare<{ name: string }>(`SELECT name FROM sqlite_master WHERE type IN ('table', 'index')`)
    .all();
  return new Set(rows.map((row) => row.name));
}

describe('auxiliaryTablesMigration — fresh-database build', () => {
  let store: ReturnType<typeof sqliteMirrorStore> | undefined;

  afterEach(async () => {
    await store?.close();
    store = undefined;
  });

  it('creates every auxiliary table and index on a database that never existed', async () => {
    store = sqliteMirrorStore(registrationStoreSpec(tempDbPath()));
    const names = await objectNames(store);

    // The MirrorService primary table comes from the declarative spec…
    expect(names).toContain(REGISTRATION_TABLE);
    // …and everything below exists only because the migration ran on creation.
    for (const table of [AIRCRAFT_REF_TABLE, ENGINE_REF_TABLE, DEREG_TABLE, RESERVED_TABLE]) {
      expect(names).toContain(table);
    }
    expect(names).toContain(AIRCRAFT_REF_FTS);
    for (const index of [
      'idx_aircraft_ref_type',
      'idx_aircraft_ref_category',
      'idx_dereg_n_number',
      'idx_reserved_n_number',
    ]) {
      expect(names).toContain(index);
    }
  });

  it('leaves the auxiliary tables queryable and empty, not merely declared', async () => {
    store = sqliteMirrorStore(registrationStoreSpec(tempDbPath()));
    const handle = await store.raw();

    for (const table of [AIRCRAFT_REF_TABLE, ENGINE_REF_TABLE, DEREG_TABLE, RESERVED_TABLE]) {
      const row = handle.prepare<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`).get();
      expect(row?.n).toBe(0);
    }
    // The FTS5 virtual table is created inside the runner's transaction — prove
    // it is a working index, not just a name in sqlite_master.
    handle
      .prepare(`INSERT INTO ${AIRCRAFT_REF_FTS} (code, mfr, model) VALUES (?, ?, ?)`)
      .run('2072714', 'CESSNA', '172S');
    const hit = handle
      .prepare<{ code: string }>(
        `SELECT code FROM ${AIRCRAFT_REF_FTS} WHERE ${AIRCRAFT_REF_FTS} MATCH ?`,
      )
      .get('cessna');
    expect(hit?.code).toBe('2072714');
  });

  it('upgrades version 5 cancellation rows without fabricating certificate or airworthiness data', async () => {
    const spec = registrationStoreSpec(tempDbPath());
    const legacy = sqliteMirrorStore({
      ...spec,
      version: 5,
      migrations: spec.migrations?.filter(({ version }) => version <= 5) ?? [],
    });
    const before = await legacy.raw();
    before.exec("INSERT INTO dereg (n_number, cancel_date) VALUES ('610DR', '2019-03-04')");
    await legacy.close();

    store = sqliteMirrorStore(spec);
    const after = await store.raw();
    expect(
      after
        .prepare(
          'SELECT n_number, cancel_date, cert_issue_date, airworthiness_date, airworthiness_class_code FROM dereg',
        )
        .get(),
    ).toEqual({
      n_number: '610DR',
      cancel_date: '2019-03-04',
      cert_issue_date: null,
      airworthiness_date: null,
      airworthiness_class_code: null,
    });
  });

  it('is idempotent — a second open of the same database re-runs nothing and still holds data', async () => {
    const path = tempDbPath();
    const first = sqliteMirrorStore(registrationStoreSpec(path));
    const firstHandle = await first.raw();
    firstHandle
      .prepare(`INSERT INTO ${ENGINE_REF_TABLE} (code, mfr, model) VALUES (?, ?, ?)`)
      .run('41514', 'LYCOMING', 'IO-360-L2A');
    await first.close();

    store = sqliteMirrorStore(registrationStoreSpec(path));
    const handle = await store.raw();
    const row = handle
      .prepare<{ n: number }>(`SELECT COUNT(*) AS n FROM ${ENGINE_REF_TABLE}`)
      .get();
    expect(row?.n).toBe(1);
  });

  it('preserves v1 rows and leaves their new fields unknown until a rebuild', async () => {
    const path = tempDbPath();
    const spec = registrationStoreSpec(path);
    const legacy = sqliteMirrorStore({
      ...spec,
      version: 1,
      migrations: spec.migrations?.filter((migration) => migration.version === 1) ?? [],
    });
    const old = await legacy.raw();
    old.exec(`
      INSERT INTO aircraft_ref (code, mfr, builder_cert_code) VALUES ('2072714', 'LEGACY NAME', '1');
      INSERT INTO registration (n_number, serial_number, mfr_mdl_code) VALUES ('12345', '00Ab-C', '2072714');
      INSERT INTO dereg (n_number, cancel_date) VALUES ('12345', '2026-01-01');
      UPDATE mirror_sync_state SET status = 'complete', completed_at = '2026-11-09T00:00:00Z' WHERE id = 1;
    `);
    await legacy.close();

    store = sqliteMirrorStore(spec);
    const handle = await store.raw();
    expect(withRegistrySnapshot(handle, (snapshot) => snapshot)).toEqual({});
    expect(handle.prepare('SELECT mfr, manufacturer_redacted FROM aircraft_ref').get()).toEqual({
      mfr: 'LEGACY NAME',
      manufacturer_redacted: null,
    });
    expect(handle.prepare('SELECT cancel_date, export_country, year_mfr FROM dereg').get()).toEqual(
      {
        cancel_date: '2026-01-01',
        export_country: null,
        year_mfr: null,
      },
    );
    expect(
      handle
        .prepare('SELECT serial_number FROM registration WHERE serial_number = ? COLLATE NOCASE')
        .get('00ab-c'),
    ).toEqual({
      serial_number: '00Ab-C',
    });
    expect(
      handle
        .prepare<{ detail: string }>(
          'EXPLAIN QUERY PLAN SELECT n_number FROM registration WHERE serial_number = ? COLLATE NOCASE',
        )
        .get('00ab-c')?.detail,
    ).toContain('idx_registration_serial_nocase');
  });

  it('pins date, readiness and row queries while another connection commits a replacement', async () => {
    const spec = registrationStoreSpec(tempDbPath());
    store = sqliteMirrorStore(spec);
    const reader = await store.raw();
    const writerStore = sqliteMirrorStore(spec);
    try {
      const writer = await writerStore.raw();
      writer.exec(`
        INSERT INTO registration(n_number) VALUES ('11111');
        INSERT INTO registry_generation VALUES (1, 'fixture', 1, 0, '2026-11-09');
      `);
      const readRows = () => reader.prepare('SELECT n_number FROM registration').all();
      const old = withRegistrySnapshot(reader, (snapshot) => {
        writer.transaction(() => {
          writer.exec(`
            DELETE FROM registration;
            INSERT INTO registration(n_number) VALUES ('22222'), ('33333');
            UPDATE registry_generation SET data_as_of = '2026-11-10';
          `);
        }, 'immediate');
        return { ...snapshot, rows: readRows() };
      });
      expect(old).toEqual({ dataAsOf: '2026-11-09', rows: [{ n_number: '11111' }] });
      expect(
        withRegistrySnapshot(reader, (snapshot) => ({ ...snapshot, rows: readRows() })),
      ).toEqual({
        dataAsOf: '2026-11-10',
        rows: [{ n_number: '22222' }, { n_number: '33333' }],
      });
    } finally {
      await writerStore.close();
    }
  });

  it('upgrades a stamped cold v1 store whose auxiliary tables were never created', async () => {
    const spec = registrationStoreSpec(tempDbPath());
    const oldStore = sqliteMirrorStore({ ...spec, version: 1, migrations: [] });
    await oldStore.raw();
    await oldStore.close();

    store = sqliteMirrorStore(spec);
    const handle = await store.raw();
    expect(handle.prepare('SELECT manufacturer_redacted FROM aircraft_ref').all()).toEqual([]);
    expect(() => withRegistrySnapshot(handle, () => undefined)).toThrow(
      expect.objectContaining({ data: { reason: 'mirror_not_ready' } }),
    );
  });
});

describe('registration search-filter indexes on an existing store', () => {
  const filterColumns = new Set(['eng_mfr_mdl_code', 'airworthiness_class_code', 'year_mfr']);
  const filterIndexes = [
    'registration_eng_mfr_mdl_code_idx',
    'registration_airworthiness_class_code_idx',
    'registration_year_mfr_idx',
  ];
  const indexNames = (handle: SqliteHandle) =>
    handle
      .prepare<{ name: string }>(`SELECT name FROM sqlite_master WHERE type = 'index'`)
      .all()
      .map(({ name }) => name);
  const schemaVersion = (handle: SqliteHandle) =>
    handle.prepare<{ v: number }>('SELECT MAX(version) AS v FROM schema_version').get()?.v;

  it('creates the engine, class and year indexes at the next open without a version change', async () => {
    const spec = registrationStoreSpec(tempDbPath());
    const older = sqliteMirrorStore({
      ...spec,
      indexes: (spec.indexes ?? []).filter(
        ({ columns }) => !columns.some((c) => filterColumns.has(c)),
      ),
    });
    const before = await older.raw();
    before.exec(`
      INSERT INTO registration (n_number, eng_mfr_mdl_code, airworthiness_class_code, year_mfr)
      VALUES ('12345', '01234', '4', 1975);
    `);
    const version = schemaVersion(before);
    expect(version).toBe(spec.version);
    for (const name of filterIndexes) expect(indexNames(before)).not.toContain(name);
    await older.close();

    const upgraded = sqliteMirrorStore(spec);
    try {
      const handle = await upgraded.raw();
      expect(indexNames(handle)).toEqual(expect.arrayContaining(filterIndexes));
      expect(schemaVersion(handle)).toBe(version);
      expect(
        handle
          .prepare('SELECT n_number FROM registration WHERE eng_mfr_mdl_code = ? AND year_mfr >= ?')
          .all('01234', 1975),
      ).toEqual([{ n_number: '12345' }]);
    } finally {
      await upgraded.close();
    }
  });
});

describe('builder classification reset on upgrade from version 2', () => {
  const classification = (handle: SqliteHandle) =>
    handle
      .prepare<{ code: string; flag: number | null; make: string | null }>(
        `SELECT code, manufacturer_redacted AS flag, ${visibleManufacturer('ref.mfr', true)} AS make
           FROM aircraft_ref AS ref ORDER BY code`,
      )
      .all();
  const version = (handle: SqliteHandle) =>
    handle.prepare<{ v: number }>('SELECT MAX(version) AS v FROM schema_version').get()?.v;

  it('withholds every non-type-certificated name a version 2 store classified', async () => {
    const spec = registrationStoreSpec(tempDbPath());
    const v2 = sqliteMirrorStore({
      ...spec,
      version: 2,
      migrations: spec.migrations?.filter((migration) => migration.version <= 2) ?? [],
    });
    const old = await v2.raw();
    old.exec(`
      INSERT INTO aircraft_ref (code, mfr, builder_cert_code, manufacturer_redacted) VALUES
        ('3230000', 'CERTIFIED MAKER', '0', 0),
        ('3230001', 'JOHN A SMITH', '1', 0),
        ('3230002', 'PUBLIC KIT WORKS', '2', 0),
        ('3230003', 'DOE JANE', '1', 1),
        ('3230004', 'UNCODED MAKER', NULL, NULL);
    `);
    expect(version(old)).toBe(2);
    await v2.close();

    const upgraded = sqliteMirrorStore(spec);
    try {
      const handle = await upgraded.raw();
      expect(version(handle)).toBe(spec.version);
      expect(classification(handle)).toEqual([
        { code: '3230000', flag: 0, make: 'CERTIFIED MAKER' },
        { code: '3230001', flag: null, make: null },
        { code: '3230002', flag: null, make: null },
        { code: '3230003', flag: null, make: null },
        { code: '3230004', flag: null, make: null },
      ]);
    } finally {
      await upgraded.close();
    }
  });

  it('keeps a current classification across reopen', async () => {
    const path = tempDbPath();
    const first = sqliteMirrorStore(registrationStoreSpec(path));
    const firstHandle = await first.raw();
    firstHandle.exec(`
      INSERT INTO aircraft_ref (code, mfr, builder_cert_code, manufacturer_redacted)
      VALUES ('3230001', 'PUBLIC KIT WORKS', '1', 0);
    `);
    markClassificationCurrent(firstHandle);
    await first.close();

    const reopened = sqliteMirrorStore(registrationStoreSpec(path));
    try {
      expect(classification(await reopened.raw())).toEqual([
        { code: '3230001', flag: 0, make: 'PUBLIC KIT WORKS' },
      ]);
    } finally {
      await reopened.close();
    }
  });
});

describe('classification record on upgrade from version 3', () => {
  it('starts with no record, so names a version 3 store classified stay withheld until a rebuild', async () => {
    const spec = registrationStoreSpec(tempDbPath());
    const v3 = sqliteMirrorStore({
      ...spec,
      version: 3,
      migrations: spec.migrations?.filter((migration) => migration.version <= 3) ?? [],
    });
    const old = await v3.raw();
    old.exec(`
      INSERT INTO aircraft_ref (code, mfr, builder_cert_code, manufacturer_redacted) VALUES
        ('3240000', 'CERTIFIED MAKER', '0', 0),
        ('3240001', 'PUBLIC KIT WORKS', '1', 0),
        ('3240002', 'PUBLIC BALLOON WORKS', '2', 0),
        ('3240003', 'JOHN A SMITH', '1', 1);
      INSERT INTO registry_generation (id, owner, generation, loading, data_as_of)
        VALUES (1, 'version-3-release', 7, 0, '2026-11-30');
    `);
    await v3.close();

    const upgraded = sqliteMirrorStore(spec);
    try {
      const handle = await upgraded.raw();
      expect(
        handle.prepare<{ v: number }>('SELECT MAX(version) AS v FROM schema_version').get()?.v,
      ).toBe(spec.version);
      expect(handle.prepare('SELECT * FROM registry_classification').all()).toEqual([]);
      expect(
        handle
          .prepare(
            `SELECT code, ${visibleManufacturer('ref.mfr', true)} AS make
               FROM aircraft_ref AS ref ORDER BY code`,
          )
          .all(),
      ).toEqual([
        { code: '3240000', make: 'CERTIFIED MAKER' },
        { code: '3240001', make: null },
        { code: '3240002', make: null },
        { code: '3240003', make: null },
      ]);
    } finally {
      await upgraded.close();
    }
  });
});

describe('model classification column', () => {
  const models = (handle: SqliteHandle) =>
    handle
      .prepare<{ code: string; flag: number | null; model: string | null }>(
        `SELECT code, model_redacted AS flag, ${visibleModel('ref.model', true)} AS model
           FROM aircraft_ref AS ref ORDER BY code`,
      )
      .all();

  it('creates the column on a database that never existed, unclassified until a rebuild', async () => {
    const store = sqliteMirrorStore(registrationStoreSpec(tempDbPath()));
    try {
      const handle = await store.raw();
      handle.exec(
        "INSERT INTO aircraft_ref (code, model, builder_cert_code) VALUES ('3270001', 'JANE DOE SPECIAL', '1')",
      );
      markClassificationCurrent(handle);
      expect(models(handle)).toEqual([{ code: '3270001', flag: null, model: null }]);
    } finally {
      await store.close();
    }
  });

  it('withholds the models a version 3 store held until a rebuild, keeping type-certificated ones', async () => {
    const spec = registrationStoreSpec(tempDbPath());
    const v3 = sqliteMirrorStore({
      ...spec,
      version: 3,
      migrations: spec.migrations?.filter((migration) => migration.version <= 3) ?? [],
    });
    const old = await v3.raw();
    old.exec(`
      INSERT INTO aircraft_ref (code, model, builder_cert_code, manufacturer_redacted) VALUES
        ('3270000', 'CM-1', '0', 0),
        ('3270001', 'JANE DOE SPECIAL', '1', 1),
        ('3270002', 'PK-1', '2', 0),
        ('3270003', 'UM-3', NULL, NULL);
      INSERT INTO registry_generation (id, owner, generation, loading, data_as_of)
        VALUES (1, 'version-3-release', 7, 0, '2026-11-30');
    `);
    await v3.close();

    const upgraded = sqliteMirrorStore(spec);
    try {
      expect(models(await upgraded.raw())).toEqual([
        { code: '3270000', flag: null, model: 'CM-1' },
        { code: '3270001', flag: null, model: null },
        { code: '3270002', flag: null, model: null },
        { code: '3270003', flag: null, model: 'UM-3' },
      ]);
    } finally {
      await upgraded.close();
    }
  });

  it('reopens a store whose recorded version was set back below 4, keeping the column', async () => {
    const path = tempDbPath();
    const spec = registrationStoreSpec(path);
    const first = sqliteMirrorStore({
      ...spec,
      version: 4,
      migrations: spec.migrations?.filter(({ version }) => version <= 4) ?? [],
    });
    const handle = await first.raw();
    handle.exec(`
      INSERT INTO aircraft_ref (code, model, builder_cert_code, model_redacted)
        VALUES ('3270002', 'PK-1', '2', 0);
      DELETE FROM schema_version;
      INSERT INTO schema_version (version, applied_at) VALUES (3, '2026-11-30T00:00:00Z');
    `);
    await first.close();

    const reopened = sqliteMirrorStore(spec);
    try {
      const again = await reopened.raw();
      expect(again.prepare('SELECT MAX(version) AS v FROM schema_version').get()).toEqual({
        v: 7,
      });
      expect(again.prepare('SELECT code, model_redacted FROM aircraft_ref').all()).toEqual([
        { code: '3270002', model_redacted: 0 },
      ]);
    } finally {
      await reopened.close();
    }
  });
});

describe('cancellation-search indexes', () => {
  const cancellationIndexes = [
    'idx_dereg_serial_nocase',
    'idx_dereg_mfr_mdl_code',
    'idx_dereg_export_country',
    'idx_dereg_cancel_date',
  ];
  const indexNames = (handle: SqliteHandle) =>
    handle
      .prepare<{ name: string }>(`SELECT name FROM sqlite_master WHERE type = 'index'`)
      .all()
      .map(({ name }) => name);
  const version = (handle: SqliteHandle) =>
    handle.prepare<{ v: number }>('SELECT MAX(version) AS v FROM schema_version').get()?.v;
  const plan = (handle: SqliteHandle, sql: string, ...params: string[]) =>
    explainQueryPlan(handle.prepare.bind(handle), sql, params);

  it('creates every cancellation-search index on a database that never existed', async () => {
    const store = sqliteMirrorStore(registrationStoreSpec(tempDbPath()));
    try {
      const handle = await store.raw();
      expect(version(handle)).toBe(7);
      expect(indexNames(handle)).toEqual(expect.arrayContaining(cancellationIndexes));
    } finally {
      await store.close();
    }
  });

  it('adds them to a version 3 store at its next open, keeping its rows', async () => {
    const spec = registrationStoreSpec(tempDbPath());
    const v3 = sqliteMirrorStore({
      ...spec,
      version: 3,
      migrations: spec.migrations?.filter((migration) => migration.version <= 3) ?? [],
    });
    const old = await v3.raw();
    old.exec(`
      INSERT INTO dereg (n_number, serial_number, mfr_mdl_code, cancel_date, export_country)
      VALUES ('610DR', '172S9001', '2072714', '2019-03-04', 'CANADA'),
             ('611DR', '172s9001', '2072715', NULL, NULL);
    `);
    expect(version(old)).toBe(3);
    for (const name of cancellationIndexes) expect(indexNames(old)).not.toContain(name);
    await v3.close();

    const upgraded = sqliteMirrorStore(spec);
    try {
      const handle = await upgraded.raw();
      expect(version(handle)).toBe(7);
      expect(indexNames(handle)).toEqual(expect.arrayContaining(cancellationIndexes));
      const serial =
        'SELECT n_number FROM dereg WHERE serial_number = ? COLLATE NOCASE ORDER BY rowid';
      expect(handle.prepare(serial).all('172S9001')).toEqual([
        { n_number: '610DR' },
        { n_number: '611DR' },
      ]);
      expect(plan(handle, serial, '172S9001')).toContain('idx_dereg_serial_nocase');
      expect(
        plan(
          handle,
          'SELECT n_number FROM dereg WHERE cancel_date <= ? ORDER BY cancel_date DESC',
          '2020-01-01',
        ),
      ).toContain('idx_dereg_cancel_date');
    } finally {
      await upgraded.close();
    }
  });
});

describe('version 7 migration — doc_index, pending change, kit_mfr, and status_code indexes', () => {
  const objectNamesFromHandle = (handle: SqliteHandle) =>
    new Set(
      handle
        .prepare<{ name: string }>(
          `SELECT name FROM sqlite_master WHERE type IN ('table', 'index')`,
        )
        .all()
        .map(({ name }) => name),
    );
  const version = (handle: SqliteHandle) =>
    handle.prepare<{ v: number }>('SELECT MAX(version) AS v FROM schema_version').get()?.v;

  it('creates doc_index, registry_doc_index, and the v7/status_code indexes on a fresh store', async () => {
    const store = sqliteMirrorStore(registrationStoreSpec(tempDbPath()));
    try {
      const handle = await store.raw();
      expect(version(handle)).toBe(7);
      const names = objectNamesFromHandle(handle);
      for (const expected of [
        'doc_index',
        'idx_doc_index_n_number',
        'registry_doc_index',
        'idx_reserved_n_number_for_change',
        'idx_registration_kit_mfr_nocase',
        'registration_status_code_idx',
      ]) {
        expect(names, expected).toContain(expected);
      }
      const columns = handle
        .prepare<{ name: string }>(`SELECT name FROM pragma_table_info('doc_index')`)
        .all()
        .map(({ name }) => name);
      expect(columns).toEqual([
        'n_number',
        'doc_id',
        'received_date',
        'processing_date',
        'doc_type_code',
      ]);
      expect(columns).not.toContain('party');
    } finally {
      await store.close();
    }
  });

  it('upgrades a version 6 store in place without losing rows and uses the new lookup indexes', async () => {
    const spec = registrationStoreSpec(tempDbPath());
    const v6 = sqliteMirrorStore({
      ...spec,
      version: 6,
      indexes: (spec.indexes ?? []).filter(({ columns }) => !columns.includes('status_code')),
      migrations: spec.migrations?.filter((migration) => migration.version <= 6) ?? [],
    });
    const before = await v6.raw();
    before.exec(`
      INSERT INTO registration (n_number, status_code, kit_mfr) VALUES ('1WB', 'V', 'VANS AIRCRAFT');
      INSERT INTO reserved (n_number, type_reservation_code, reserve_date, n_number_for_change)
        VALUES ('100FZ', 'NC', '2026-12-03', '1WB');
    `);
    expect(version(before)).toBe(6);
    await v6.close();

    const upgraded = sqliteMirrorStore(spec);
    try {
      const handle = await upgraded.raw();
      expect(version(handle)).toBe(7);
      expect(handle.prepare('SELECT n_number, n_number_for_change FROM reserved').all()).toEqual([
        { n_number: '100FZ', n_number_for_change: '1WB' },
      ]);
      expect(handle.prepare('SELECT * FROM registry_doc_index').all()).toEqual([]);
      const prepare = handle.prepare.bind(handle);
      expect(
        explainQueryPlan(
          prepare,
          'SELECT n_number FROM reserved WHERE n_number_for_change = ? ORDER BY reserve_date DESC, rowid LIMIT 1',
          ['1WB'],
        ),
      ).toContain('idx_reserved_n_number_for_change');
      expect(
        explainQueryPlan(
          prepare,
          'SELECT n_number FROM registration WHERE kit_mfr = ? COLLATE NOCASE',
          ['vans aircraft'],
        ),
      ).toContain('idx_registration_kit_mfr_nocase');
      expect(
        explainQueryPlan(prepare, 'SELECT n_number FROM registration WHERE status_code = ?', ['7']),
      ).toContain('registration_status_code_idx');
      expect(
        explainQueryPlan(
          prepare,
          'SELECT doc_id FROM doc_index WHERE n_number = ? ORDER BY received_date DESC',
          ['100MA'],
        ),
      ).toContain('idx_doc_index_n_number');
    } finally {
      await upgraded.close();
    }
  });
});
