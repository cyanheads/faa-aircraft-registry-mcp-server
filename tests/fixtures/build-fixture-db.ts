/**
 * @fileoverview Build a small synthetic FAA registry SQLite fixture for tests —
 * a handful of registration rows plus reference (ACFTREF/ENGINE) and status
 * (DEREG/RESERVED) rows, exercising the query/join/decode/redaction path without
 * the multi-hundred-MB real corpus. Writes the same schema the production mirror
 * uses (including its migrations) and
 * marks the sync state complete so `mirror.ready()` returns true.
 * @module tests/fixtures/build-fixture-db
 */

import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type SqliteHandle, sqliteMirrorStore } from '@cyanheads/mcp-ts-core/mirror';
import { CLASSIFICATION_RULE } from '@/services/registry/builder-classification.js';
import {
  REGISTRY_CLASSIFICATION_TABLE,
  REGISTRY_GENERATION_TABLE,
  registrationStoreSpec,
} from '@/services/registry/schema.js';

/** Create a temp DB path under the OS temp dir (unique per call). */
export function tempDbPath(): string {
  const dir = mkdtempSync(join(tmpdir(), 'faa-fixture-'));
  return join(dir, 'faa-registry.db');
}

/**
 * Build the fixture database at `path`. Seeds:
 * - N12345 (12345): active Cessna 172S, Lycoming IO-360, individual owner.
 * - N5RP (5RP): active record with a co-owner and LLC registrant.
 * - N99SP (99SP): active but deliberately sparse (year/owner/specs stored as NULL).
 * - N105HH (105HH): active Hiller UH-12D with year_mfr = 0 — the FAA zero-sentinel blank.
 * - N404ER (404ER): deregistered only.
 * - N777RZ (777RZ): reserved only.
 * Plus ACFTREF 2072714 / 2072715 (both Cessna 172S — an intentional mfr+model tie),
 * 2072716 (Cessna 182T), 1234567 (sparse/NULL), 1370737 (Boeing 737: cruise_speed = 0 and
 * num_seats = 0 blanked, num_engines = 2 preserved), 1500021 (Schleicher glider: num_engines = 0
 * preserved as a real value, cruise_speed = 0 blanked), ENGINE 41514 (Lycoming).
 */
export async function buildFixtureDb(path: string): Promise<void> {
  const store = sqliteMirrorStore(registrationStoreSpec(path));
  const handle = await store.raw();

  handle.transaction(() => {
    const reg = handle.prepare(
      `INSERT INTO registration (
        n_number, serial_number, mfr_mdl_code, eng_mfr_mdl_code, make, model,
        aircraft_type_code, engine_type_code, engine_make, engine_model, year_mfr,
        type_registrant_code, owner_name, street, street2, city, state, zip,
        region_code, county, country, last_action_date, cert_issue_date,
        airworthiness_class_code, approved_operations_raw, status_code,
        mode_s_code_octal, mode_s_code_hex, fractional_owner, airworthiness_date,
        other_names, expiration_date, unique_id, kit_mfr, kit_model
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );

    // N12345 — full active record. Dates ISO-formatted, as the ingester writes them.
    reg.run(
      '12345',
      '172S0001',
      '2072714',
      '41514',
      'CESSNA',
      '172S',
      '4',
      '1',
      'LYCOMING',
      'IO-360-L2A',
      2008,
      '1',
      'JOHN Q PUBLIC',
      '123 RUNWAY RD',
      null,
      'SEATTLE',
      'WA',
      '98101',
      'S',
      'KING',
      'US',
      '2023-01-15',
      '2008-06-01',
      '1',
      'NAGT',
      'V',
      '50314521',
      'A4E2D9',
      null,
      '2008-06-01',
      null,
      '2026-01-31',
      '1001',
      null,
      null,
    );

    // N5RP — active with co-owners + LLC registrant.
    reg.run(
      '5RP',
      'SN-5RP',
      '2072714',
      '41514',
      'CESSNA',
      '172S',
      '4',
      '1',
      'LYCOMING',
      'IO-360-L2A',
      2015,
      '7',
      'SKYHIGH AVIATION LLC',
      '1 HANGAR WAY',
      'SUITE 2',
      'BELLEVUE',
      'WA',
      '98004',
      'S',
      'KING',
      'US',
      '2022-01-01',
      '2015-03-01',
      '1',
      'N',
      'V',
      '00000123',
      'C0FFEE',
      'Y',
      '2015-03-01',
      JSON.stringify(['JANE ROE', 'RICHARD POE']),
      '2027-12-31',
      '1002',
      null,
      null,
    );

    // N99SP — sparse active record: no year, no owner name, no cruise data.
    reg.run(
      '99SP',
      null,
      '1234567',
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      'V',
      null,
      '99FACE',
      null,
      null,
      null,
      null,
      '1003',
      null,
      null,
    );

    // N105HH — Hiller UH-12D with year_mfr = 0, the FAA zero-sentinel for a blank
    // year (mirrors the real N105HH). yearManufactured must come back undefined and
    // the formatted headline must omit the year, not render "0 HILLER UH-12D".
    reg.run(
      '105HH',
      null,
      '5130003',
      null,
      'HILLER',
      'UH-12D',
      '6',
      '1',
      null,
      null,
      0,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      'V',
      null,
      '105ACE',
      null,
      null,
      null,
      null,
      '1004',
      null,
      null,
    );

    handle
      .prepare(
        `INSERT INTO aircraft_ref (
          code, mfr, model, aircraft_type_code, engine_type_code, category_code,
          builder_cert_code, num_engines, num_seats, weight_class, cruise_speed,
          tc_data_sheet, tc_data_holder
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        '2072714',
        'CESSNA',
        '172S',
        '4',
        '1',
        '1',
        '0',
        1,
        4,
        'CLASS 1',
        124,
        '3A12',
        'CESSNA AIRCRAFT CO',
      );
    handle
      .prepare(
        `INSERT INTO aircraft_ref (
          code, mfr, model, aircraft_type_code, engine_type_code, category_code,
          builder_cert_code, num_engines, num_seats, weight_class, cruise_speed,
          tc_data_sheet, tc_data_holder
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        '1234567',
        'SPARSE AERO',
        'MODEL X',
        null,
        null,
        null,
        null,
        null,
        null,
        null,
        null,
        null,
        null,
      );

    /**
     * Two more CESSNA reference rows so aircraft-type search has enough matches
     * to page through. 2072715 deliberately shares 2072714's exact mfr+model:
     * `ORDER BY mfr, model` alone leaves that pair's relative order unspecified,
     * so paged calls could repeat or skip a row — the `code` tiebreaker is what
     * makes the walk stable, and this pair is what proves it.
     */
    const refRow = handle.prepare(
      `INSERT INTO aircraft_ref (
          code, mfr, model, aircraft_type_code, engine_type_code, category_code,
          builder_cert_code, num_engines, num_seats, weight_class, cruise_speed,
          tc_data_sheet, tc_data_holder
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    refRow.run('2072715', 'CESSNA', '172S', '4', '1', '1', '0', 1, 4, 'CLASS 1', 126, '3A12', null);
    refRow.run('2072716', 'CESSNA', '182T', '4', '1', '1', '0', 1, 4, 'CLASS 1', 145, '3A13', null);

    /**
     * Zero-sentinel reference rows (issue #1). 1370737: a powered fixed-wing with
     * cruise_speed = 0 and num_seats = 0 (both FAA blanks → undefined) but a real
     * num_engines = 2 (preserved). 1500021: an unpowered glider whose num_engines = 0
     * is a genuine value (must survive), alongside cruise_speed = 0 (a blank → undefined) —
     * the pair proves the coercion is field-scoped, never blanket.
     */
    refRow.run(
      '1370737',
      'BOEING',
      '737-200',
      '5',
      '5',
      '1',
      '0',
      2,
      0,
      'CLASS 3',
      0,
      'A16WE',
      'BOEING',
    );
    refRow.run(
      '1500021',
      'SCHLEICHER',
      'ASK 21',
      '1',
      '0',
      '1',
      '0',
      0,
      2,
      'CLASS 1',
      0,
      null,
      null,
    );

    const refFts = handle.prepare(
      `INSERT INTO aircraft_ref_fts (code, mfr, model) VALUES (?, ?, ?)`,
    );
    refFts.run('2072714', 'CESSNA', '172S');
    refFts.run('1234567', 'SPARSE AERO', 'MODEL X');
    refFts.run('2072715', 'CESSNA', '172S');
    refFts.run('2072716', 'CESSNA', '182T');
    refFts.run('1370737', 'BOEING', '737-200');
    refFts.run('1500021', 'SCHLEICHER', 'ASK 21');

    handle
      .prepare(
        `INSERT INTO engine_ref (code, mfr, model, engine_type_code, horsepower, thrust) VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run('41514', 'LYCOMING', 'IO-360-L2A', '1', 180, null);

    // N404ER — deregistered (with both address blocks populated for redaction tests).
    handle
      .prepare(
        `INSERT INTO dereg (
          n_number, serial_number, mfr_mdl_code, status_code, cancel_date, mode_s_code_hex,
          owner_name, street, street2, city, state, zip,
          physical_address, physical_address2, physical_city, physical_state,
          physical_zip, physical_county, physical_country
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        // Dates stored ISO-formatted, exactly as the ingester writes them (parseFaaDate at ingest).
        '404ER',
        'DEREG-SN',
        '2072714',
        '22',
        '2020-06-15',
        'DEADBE',
        'FORMER OWNER INC',
        '500 OLD RAMP',
        null,
        'RENTON',
        'WA',
        '98057',
        '500 PHYSICAL RAMP',
        'BLDG 9',
        'RENTON',
        'WA',
        '98057',
        'KING',
        'US',
      );

    // N777RZ — reserved.
    handle
      .prepare(
        `INSERT INTO reserved (
          n_number, registrant, street, street2, city, state, zip,
          type_reservation_code, reserve_date, expiration_notice_date, purge_date, n_number_for_change
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        '777RZ',
        'RESERVER LLC',
        '9 FUTURE LN',
        null,
        'TACOMA',
        'WA',
        '98402',
        'FP',
        '2026-01-01',
        null,
        '2026-07-01',
        null,
      );

    // These synthetic aircraft reference names and models are public in the complete fixture.
    handle.exec('UPDATE aircraft_ref SET manufacturer_redacted = 0, model_redacted = 0');

    /**
     * Cancellation-search rows, in this insertion (ingestion) order. Serial
     * 172S9001 is one airframe under four marks: 2072714 exported to CANADA,
     * 2072715 (same five-character manufacturer + model, another series, FAA
     * blank year 0), an undated row under 2072799 (no reference row, so no
     * make/model), and 1500021, a different builder's code. SPX-1 sits on
     * 1234567; a test that needs its builder name withheld marks that code
     * itself, since every fixture name is public here. 619DR–621DR share 2020-01-01 and
     * 620DR holds two rows that tie on N-number and date; 621DR's owner lives in
     * CANADA but it records no export country; 622DR is an undated CANADA export.
     * Every row carries owner name and address PII that must never surface.
     */
    const owner = (name: string, country = 'US') =>
      `'DEREG OWNER ${name}', '9 PRIVATE LANE', 'UNIT 4', 'PRIVATE CITY', 'OR', '97001', '10 PHYSICAL LANE', NULL, 'PRIVATE CITY', 'OR', '97001', 'PRIVATE COUNTY', '${country}'`;
    handle.exec(`
      INSERT INTO dereg (
        n_number, serial_number, mfr_mdl_code, status_code, cancel_date, mode_s_code_hex,
        export_country, year_mfr, owner_name, street, street2, city, state, zip,
        physical_address, physical_address2, physical_city, physical_state,
        physical_zip, physical_county, physical_country
      ) VALUES
        ('610DR', '172S9001', '2072714', 'V', '2019-03-04', 'A80B1C', 'CANADA', 2001, ${owner('ONE')}),
        ('611DR', '172S9001', '2072715', '16', '2022-07-15', 'A81D2E', NULL, 0, ${owner('TWO')}),
        ('612DR', '172S9001', '2072799', '29', NULL, 'A82F30', NULL, NULL, ${owner('THREE')}),
        ('613DR', '172S9001', '1500021', 'A', '2018-01-01', 'A84142', 'CHINA PEOPLES REP', 1990, ${owner('FOUR')}),
        ('614DR', 'SPX-1', '1234567', 'V', '2017-05-05', 'A85354', 'KOREA REP OF (S)', 2010, ${owner('FIVE')}),
        ('620DR', 'TIE-1', '2072716', 'V', '2020-01-01', 'A86566', 'CANADA', 2005, ${owner('SIX')}),
        ('620DR', 'TIE-2', '2072716', 'V', '2020-01-01', 'A86566', 'CANADA', 2005, ${owner('SIX')}),
        ('619DR', 'TIE-3', '2072716', 'V', '2020-01-01', 'A87778', 'CANADA', 2006, ${owner('SEVEN')}),
        ('621DR', 'TIE-4', '2072716', '16', '2020-01-01', 'A8898A', NULL, 2007, ${owner('EIGHT', 'CANADA')}),
        ('622DR', 'UNDATED-1', '2072716', '29', NULL, 'A89B9C', 'CANADA', NULL, ${owner('NINE')});
    `);

    // Mark the mirror complete so ready() is true (total = registration row count).
    handle
      .prepare(
        `INSERT INTO mirror_sync_state (id, status, completed_at, total, started_at)
         VALUES (1, 'complete', ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET status='complete', completed_at=excluded.completed_at, total=excluded.total`,
      )
      .run(new Date().toISOString(), 4, new Date().toISOString());
  });

  await store.close();
}

/**
 * Mark an index's stored classification as this release's, for the generation it
 * serves: a published generation marker (kept when one exists) and a matching
 * classification record. Pass `rule` to record another rule instead.
 */
export function markClassificationCurrent(handle: SqliteHandle, rule = CLASSIFICATION_RULE): void {
  handle.exec(`
    INSERT INTO ${REGISTRY_GENERATION_TABLE} (id, owner, generation, loading)
    VALUES (1, 'fixture', 1, 0) ON CONFLICT(id) DO NOTHING;
  `);
  handle
    .prepare(
      `INSERT INTO ${REGISTRY_CLASSIFICATION_TABLE} (id, rule, generation)
       SELECT 1, ?, generation FROM ${REGISTRY_GENERATION_TABLE} WHERE id = 1
       ON CONFLICT(id) DO UPDATE SET rule = excluded.rule, generation = excluded.generation`,
    )
    .run(rule);
}
