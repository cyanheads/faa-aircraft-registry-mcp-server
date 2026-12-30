/**
 * @fileoverview The FAA registry ingester — the one irreducibly per-source part
 * of the mirror. Downloads `ReleasableAircraft.zip`, opens the archive, and reads
 * each entry on demand — one decompressed file resident at a time — parsing the
 * reference files (ACFTREF/ENGINE) and the status files (DEREG/RESERVED), then
 * streaming the pre-joined `registration` rows (MASTER-1…MASTER-9, or a single
 * legacy MASTER.txt) as mirror pages with decoded make/model/engine labels
 * resolved from the reference maps.
 *
 * Peak memory is bounded by the largest single file, not the sum of all of them.
 * Four levers, in order of measured impact: entries are inflated lazily (one file
 * resident at a time), with zlib's output sized to the known length so it never
 * transiently doubles its buffer; a synchronous GC hint runs on each batch
 * boundary so the parse churn doesn't ratchet the heap (and thus RSS) up toward
 * the total processed size; each file is parsed as a line stream (never a
 * whole-file decode); and the auxiliary inserts are chunked into bounded
 * transactions. Together they keep the rebuild within a fixed budget as the
 * dataset grows.
 *
 * The FAA daily ZIP is a full snapshot, not a delta — so both `init` and
 * `refresh` perform a full rebuild. The ingester wipes the primary and auxiliary
 * tables at the start of a run (via the raw handle) so a record that disappeared
 * from MASTER (e.g. deregistered) does not linger, then repopulates everything.
 * @module services/registry/ingest
 */

import { setImmediate } from 'node:timers/promises';
import { promisify } from 'node:util';
import { brotliDecompress, gunzip, inflate, inflateRaw, zstdDecompress } from 'node:zlib';
import {
  conflict,
  JsonRpcErrorCode,
  McpError,
  serviceUnavailable,
} from '@cyanheads/mcp-ts-core/errors';
import type {
  MirrorRow,
  SqliteHandle,
  SyncContext,
  SyncLease,
  SyncPage,
} from '@cyanheads/mcp-ts-core/mirror';
import { httpStatusToErrorCode, logger, requestContextService } from '@cyanheads/mcp-ts-core/utils';
import { DEFAULT_DATABASE_URL } from '@/config/server-config.js';
import {
  type BuilderClassification,
  CLASSIFICATION_RULE,
  classifyRegistrantNames,
  coOwnerNames,
  modelWithheld,
} from './builder-classification.js';
import { type CsvRow, parseCsv } from './csv.js';
import { cleanField, normalizeNNumber, parseFaaDate, parseIntField } from './normalize.js';
import { loadPart135Workbook } from './part135-workbook.js';
import {
  AIRCRAFT_REF_FTS,
  AIRCRAFT_REF_TABLE,
  addCancellationSearchIndexes,
  DEREG_TABLE,
  DOC_INDEX_TABLE,
  dropCancellationSearchIndexes,
  ENGINE_REF_TABLE,
  PART135_TABLE,
  REGISTRATION_TABLE,
  REGISTRY_CLASSIFICATION_TABLE,
  REGISTRY_DOC_INDEX_TABLE,
  REGISTRY_GENERATION_TABLE,
  REGISTRY_PART135_TABLE,
  RESERVED_TABLE,
} from './schema.js';
import { openZipArchive, type ZipArchive } from './zip.js';

/** The FAA splits the registration master across nine files. */
const MASTER_PARTS = [
  'MASTER-1.TXT',
  ...Array.from({ length: 8 }, (_, i) => `MASTER-${i + 2}.TXT`),
] as const;
/** Rows per yielded mirror page — bounds the per-transaction batch. */
const PAGE_SIZE = 5000;

/** Reject incomplete snapshot layouts from directory metadata before any database writes. */
function validateArchiveManifest(archive: ZipArchive): readonly [string, ...string[]] {
  const names = new Set(
    archive.entryNames.map((name) => name.slice(name.lastIndexOf('/') + 1).toUpperCase()),
  );
  const splitParts = [...names].filter((name) => /^MASTER-\d+\.TXT$/.test(name));
  const masterParts = splitParts.length > 0 ? MASTER_PARTS : (['MASTER.TXT'] as const);
  const required = ['ACFTREF.TXT', 'ENGINE.TXT', 'DEREG.TXT', 'RESERVED.TXT', ...masterParts];
  const missing = required.filter((name) => !names.has(name));
  const unexpected = splitParts.filter((name) => !MASTER_PARTS.includes(name));
  if (missing.length > 0 || unexpected.length > 0) {
    throw new Error(
      `Incomplete FAA archive manifest. Missing: ${missing.join(', ') || 'none'}. Unexpected numbered MASTER files: ${unexpected.join(', ') || 'none'}. The existing registry tables were not changed.`,
    );
  }
  return masterParts;
}

/** A minimal engine reference, kept in memory for the MASTER join. */
interface EngineRef {
  engineTypeCode: string | undefined;
  mfr: string | undefined;
  model: string | undefined;
}

/** A minimal aircraft reference, kept in memory for the MASTER join. */
interface AircraftRef extends BuilderClassification {
  aircraftTypeCode: string | undefined;
  engineTypeCode: string | undefined;
}

type WriteBatch = (write: () => void) => Promise<void>;

/** Allow process signals and timeout callbacks to run between SQLite transactions. */
async function checkInterruption(signal: AbortSignal): Promise<void> {
  await setImmediate();
  signal.throwIfAborted();
}

/** Fence every raw mutation using the same owner and generation as the core runner. */
function fencedWriter(handle: SqliteHandle, lease: SyncLease, signal: AbortSignal): WriteBatch {
  // Core owns this table. Match the lease commit/renew fence from the SQLite
  // store under the same immediate transaction as each server-specific write.
  const held = handle.prepare(
    'SELECT 1 FROM mirror_sync_lease WHERE id = 1 AND owner = ? AND generation = ?',
  );
  const renew = handle.prepare(
    'UPDATE mirror_sync_lease SET expires_at = ? WHERE id = 1 AND owner = ? AND generation = ?',
  );
  return async (write) => {
    signal.throwIfAborted();
    handle.transaction(() => {
      if (!held.get(lease.owner, lease.generation)) {
        throw conflict('FAA registry rebuild lost its sync lease.', { reason: 'sync_lease_lost' });
      }
      write();
      signal.throwIfAborted();
      renew.run(Date.now() + lease.ttlMs, lease.owner, lease.generation);
    }, 'immediate');
    await checkInterruption(signal);
  };
}

/**
 * Best-effort synchronous full-GC hint, called on each insert-batch and MASTER-page
 * boundary. The rebuild churns through ~1 GB of short-lived parse garbage; a long
 * synchronous ingest loop never yields for the runtime's own collector, so the JSC
 * heap — and thus RSS, a high-water mark that never shrinks back — otherwise
 * ratchets up toward the *total* processed size rather than the live working set.
 * Collecting at each batch boundary caps the high-water near the live set (the
 * single largest lever on peak RSS, alongside sizing the inflate to avoid zlib's
 * doubling transient). A no-op when the runtime exposes no GC hook — correctness
 * never depends on it, only the memory ceiling does. Bun exposes `Bun.gc`; Node
 * exposes `global.gc` only under `--expose-gc`.
 */
const reclaimMemory: () => void = (() => {
  const runtime = globalThis as { Bun?: { gc(synchronous: boolean): void }; gc?: () => void };
  if (runtime.Bun) return () => runtime.Bun?.gc(true);
  if (runtime.gc) return () => runtime.gc?.();
  return () => {};
})();

/**
 * Apply `onRow` to every parsed row of `content`, committing every {@link PAGE_SIZE}
 * rows in a bounded transaction — mirroring the MASTER pass's paging so no single
 * auxiliary-table transaction spans an entire large file (which grows the WAL by
 * the whole table before one checkpoint). The pending batch is itself capped at
 * {@link PAGE_SIZE} rows, so it adds only a small, fixed transient.
 */
async function ingestBatched<T>(
  writeBatch: WriteBatch,
  rows: Iterable<T>,
  onRow: (row: T) => void,
): Promise<void> {
  let batch: T[] = [];
  const flush = async (): Promise<void> => {
    if (batch.length === 0) return;
    await writeBatch(() => {
      for (const row of batch) onRow(row);
    });
    batch = [];
    reclaimMemory();
  };
  for (const row of rows) {
    batch.push(row);
    if (batch.length >= PAGE_SIZE) await flush();
  }
  await flush();
}

/** Pick the first present value across candidate header keys (FAA naming drift). */
function pick(row: CsvRow, ...keys: string[]): string | undefined {
  for (const key of keys) {
    if (key in row) return row[key];
  }
  return;
}

/** Truncate the primary and auxiliary tables for a clean full rebuild. */
function wipeTables(
  handle: SqliteHandle,
  writeBatch: WriteBatch,
  lease: SyncLease,
  dataAsOf: string | undefined,
): Promise<void> {
  return writeBatch(() => {
    handle
      .prepare(`
      INSERT INTO ${REGISTRY_GENERATION_TABLE} (id, owner, generation, loading, data_as_of)
      VALUES (1, ?, ?, 1, ?)
      ON CONFLICT(id) DO UPDATE SET owner = excluded.owner, generation = excluded.generation,
        loading = 1, data_as_of = excluded.data_as_of
    `)
      .run(lease.owner, lease.generation, dataAsOf ?? null);
    dropCancellationSearchIndexes(handle);
    for (const table of [
      REGISTRATION_TABLE,
      AIRCRAFT_REF_TABLE,
      AIRCRAFT_REF_FTS,
      ENGINE_REF_TABLE,
      DEREG_TABLE,
      RESERVED_TABLE,
      DOC_INDEX_TABLE,
      REGISTRY_DOC_INDEX_TABLE,
      PART135_TABLE,
      REGISTRY_PART135_TABLE,
    ]) {
      handle.exec(`DELETE FROM ${table};`);
    }
  });
}

/** Parse ENGINE.txt into an in-memory map and populate the engine_ref table. */
async function ingestEngines(
  handle: SqliteHandle,
  writeBatch: WriteBatch,
  content: Buffer | undefined,
): Promise<Map<string, EngineRef>> {
  const map = new Map<string, EngineRef>();
  if (!content) return map;
  const insert = handle.prepare(
    `INSERT OR REPLACE INTO ${ENGINE_REF_TABLE}
       (code, mfr, model, engine_type_code, horsepower, thrust)
       VALUES (?, ?, ?, ?, ?, ?)`,
  );
  await ingestBatched(writeBatch, parseCsv(content), (row) => {
    const code = cleanField(pick(row, 'CODE'));
    if (!code) return;
    const mfr = cleanField(pick(row, 'MFR', 'MANUFACTURER'));
    const model = cleanField(pick(row, 'MODEL'));
    const engineTypeCode = cleanField(pick(row, 'TYPE', 'TYPE-ENG', 'TYPE ENG'));
    map.set(code, { mfr, model, engineTypeCode });
    insert.run(
      code,
      mfr ?? null,
      model ?? null,
      engineTypeCode ?? null,
      parseIntField(pick(row, 'HORSEPOWER', 'HP')) ?? null,
      parseIntField(pick(row, 'THRUST')) ?? null,
    );
  });
  return map;
}

/** Parse ACFTREF.txt into an in-memory map and populate aircraft_ref + its FTS. */
async function ingestAircraftRef(
  handle: SqliteHandle,
  writeBatch: WriteBatch,
  content: Buffer | undefined,
): Promise<Map<string, AircraftRef>> {
  const map = new Map<string, AircraftRef>();
  if (!content) return map;
  const insert = handle.prepare(
    `INSERT OR REPLACE INTO ${AIRCRAFT_REF_TABLE}
       (code, mfr, model, aircraft_type_code, engine_type_code, category_code,
        builder_cert_code, num_engines, num_seats, weight_class, cruise_speed,
        tc_data_sheet, tc_data_holder)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const insertFts = handle.prepare(
    `INSERT INTO ${AIRCRAFT_REF_FTS} (code, mfr, model) VALUES (?, ?, ?)`,
  );
  await ingestBatched(writeBatch, parseCsv(content), (row) => {
    const code = cleanField(pick(row, 'CODE'));
    if (!code) return;
    const mfr = cleanField(pick(row, 'MFR', 'MANUFACTURER'));
    const model = cleanField(pick(row, 'MODEL'));
    const aircraftTypeCode = cleanField(pick(row, 'TYPE-ACFT', 'TYPE ACFT', 'TYPE-AIRCRAFT'));
    const engineTypeCode = cleanField(pick(row, 'TYPE-ENG', 'TYPE ENG', 'TYPE-ENGINE'));
    const builderCertCode = cleanField(pick(row, 'BUILD-CERT-IND', 'BUILD CERT IND'));
    map.set(code, { mfr, model, aircraftTypeCode, engineTypeCode, builderCertCode });
    insert.run(
      code,
      mfr ?? null,
      model ?? null,
      aircraftTypeCode ?? null,
      engineTypeCode ?? null,
      cleanField(pick(row, 'AC-CAT', 'AC CAT')) ?? null,
      builderCertCode ?? null,
      parseIntField(pick(row, 'NO-ENG', 'NO ENG')) ?? null,
      parseIntField(pick(row, 'NO-SEATS', 'NO SEATS')) ?? null,
      cleanField(pick(row, 'AC-WEIGHT', 'AC WEIGHT')) ?? null,
      parseIntField(pick(row, 'SPEED')) ?? null,
      cleanField(pick(row, 'TC-DATA-SHEET', 'TC DATA SHEET')) ?? null,
      cleanField(pick(row, 'TC-DATA-HOLDER', 'TC DATA HOLDER')) ?? null,
    );
    insertFts.run(code, mfr ?? '', model ?? '');
  });
  return map;
}

/** Parse DEREG.txt and populate the dereg table (both address blocks retained). */
async function ingestDereg(
  handle: SqliteHandle,
  writeBatch: WriteBatch,
  content: Buffer | undefined,
  aircraftRefs: Map<string, AircraftRef>,
): Promise<number> {
  if (!content) return 0;
  const insert = handle.prepare(
    `INSERT INTO ${DEREG_TABLE}
       (n_number, serial_number, mfr_mdl_code, status_code, cancel_date, mode_s_code_hex,
        owner_name, street, street2, city, state, zip,
        physical_address, physical_address2, physical_city, physical_state,
        physical_zip, physical_county, physical_country, export_country, year_mfr,
        cert_issue_date, airworthiness_date, airworthiness_class_code)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  let count = 0;
  await ingestBatched(writeBatch, parseCsv(content), (row) => {
    const nRaw = cleanField(pick(row, 'N-NUMBER', 'N NUMBER'));
    if (nRaw === undefined) return;
    const nNumber = normalizeNNumber(nRaw);
    const code = cleanField(pick(row, 'MFR-MDL-CODE', 'MFR MDL CODE'));
    const ref = code ? aircraftRefs.get(code) : undefined;
    if (ref) classifyRegistrantNames(ref, row, false);
    insert.run(
      nNumber,
      cleanField(pick(row, 'SERIAL-NUMBER', 'SERIAL NUMBER')) ?? null,
      code ?? null,
      cleanField(pick(row, 'STATUS-CODE', 'STATUS CODE')) ?? null,
      parseFaaDate(pick(row, 'CANCEL-DATE', 'CANCEL DATE')) ?? null,
      cleanField(pick(row, 'MODE S CODE HEX', 'MODE-S-CODE-HEX')) ?? null,
      cleanField(pick(row, 'NAME')) ?? null,
      cleanField(pick(row, 'STREET-MAIL', 'STREET')) ?? null,
      cleanField(pick(row, 'STREET2-MAIL', 'STREET2', 'STREET 2')) ?? null,
      cleanField(pick(row, 'CITY-MAIL', 'CITY')) ?? null,
      cleanField(pick(row, 'STATE-ABBREV-MAIL', 'STATE')) ?? null,
      cleanField(pick(row, 'ZIP-CODE-MAIL', 'ZIP CODE', 'ZIP')) ?? null,
      cleanField(pick(row, 'STREET-PHYSICAL', 'PHYSICAL ADDRESS', 'PHYSICAL-ADDRESS')) ?? null,
      cleanField(pick(row, 'STREET2-PHYSICAL', '2ND PHYSICAL ADDRESS', 'PHYSICAL ADDRESS2')) ??
        null,
      cleanField(pick(row, 'CITY-PHYSICAL', 'PHYSICAL CITY', 'PHYSICAL-CITY')) ?? null,
      cleanField(pick(row, 'STATE-ABBREV-PHYSICAL', 'PHYSICAL STATE', 'PHYSICAL-STATE')) ?? null,
      cleanField(pick(row, 'ZIP-CODE-PHYSICAL', 'PHYSICAL ZIP', 'PHYSICAL-ZIP')) ?? null,
      cleanField(pick(row, 'COUNTY-PHYSICAL', 'PHYSICAL COUNTY', 'PHYSICAL-COUNTY')) ?? null,
      cleanField(pick(row, 'COUNTRY-PHYSICAL', 'PHYSICAL COUNTRY', 'PHYSICAL-COUNTRY')) ?? null,
      cleanField(pick(row, 'EXP-COUNTRY', 'EXP COUNTRY')) ?? null,
      parseIntField(pick(row, 'YEAR-MFR', 'YEAR MFR')) ?? null,
      parseFaaDate(pick(row, 'CERT-ISSUE-DATE', 'CERT ISSUE DATE')) ?? null,
      parseFaaDate(pick(row, 'AIR-WORTH-DATE', 'AIR WORTH DATE')) ?? null,
      splitCertification(pick(row, 'CERTIFICATION')).airworthinessClass ?? null,
    );
    count++;
  });
  return count;
}

/** Parse RESERVED.txt and populate the reserved table. */
async function ingestReserved(
  handle: SqliteHandle,
  writeBatch: WriteBatch,
  content: Buffer | undefined,
): Promise<number> {
  if (!content) return 0;
  const insert = handle.prepare(
    `INSERT INTO ${RESERVED_TABLE}
       (n_number, registrant, street, street2, city, state, zip,
        type_reservation_code, reserve_date, expiration_notice_date, purge_date, n_number_for_change)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  let count = 0;
  await ingestBatched(writeBatch, parseCsv(content), (row) => {
    const nRaw = cleanField(pick(row, 'N-NUMBER', 'N NUMBER'));
    if (nRaw === undefined) return;
    const nNumber = normalizeNNumber(nRaw);
    const nNumChgRaw = cleanField(pick(row, 'N-NUM-CHG', 'N NUM CHG', 'N-NUMBER-FOR-CHANGE'));
    const nNumberForChange = nNumChgRaw ? (cleanField(normalizeNNumber(nNumChgRaw)) ?? null) : null;
    insert.run(
      nNumber,
      cleanField(pick(row, 'REGISTRANT', 'NAME')) ?? null,
      cleanField(pick(row, 'STREET')) ?? null,
      cleanField(pick(row, 'STREET2', 'STREET 2')) ?? null,
      cleanField(pick(row, 'CITY')) ?? null,
      cleanField(pick(row, 'STATE')) ?? null,
      cleanField(pick(row, 'ZIP CODE', 'ZIP')) ?? null,
      cleanField(pick(row, 'TR', 'TYPE RESERVATION', 'TYPE-RESERVATION')) ?? null,
      parseFaaDate(pick(row, 'RSV DATE', 'RSV-DATE', 'RESERVE DATE')) ?? null,
      parseFaaDate(pick(row, 'EXP DATE', 'EXP-DATE', 'EXPIRATION DATE')) ?? null,
      parseFaaDate(pick(row, 'PURGE DATE', 'PURGE-DATE')) ?? null,
      nNumberForChange,
    );
    count++;
  });
  return count;
}

/**
 * Parse optional DOCINDEX.txt Type 1 (aircraft) rows into `doc_index` and stamp
 * `registry_doc_index` for this generation. Uses `COLLATERAL` as the N-number
 * (never `SERIAL-ID`), ignores `PARTY`, and deduplicates on
 * `(n_number, doc_id, received_date, doc_type_code)` keeping the latest non-null
 * `processing_date`. Returns `undefined` when the archive omits DOCINDEX.txt.
 */
async function ingestDocIndex(
  handle: SqliteHandle,
  writeBatch: WriteBatch,
  lease: SyncLease,
  content: Buffer | undefined,
): Promise<number | undefined> {
  if (!content) return undefined;
  const insert = handle.prepare(
    `INSERT INTO ${DOC_INDEX_TABLE}
       (n_number, doc_id, received_date, processing_date, doc_type_code)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(n_number, doc_id, received_date, doc_type_code) DO UPDATE SET
       processing_date = CASE
         WHEN excluded.processing_date IS NOT NULL
           AND (doc_index.processing_date IS NULL OR excluded.processing_date > doc_index.processing_date)
         THEN excluded.processing_date
         ELSE doc_index.processing_date
       END`,
  );
  let count = 0;
  await ingestBatched(writeBatch, parseCsv(content), (row) => {
    if (cleanField(pick(row, 'TYPE-COLLATERAL', 'TYPE COLLATERAL')) !== '1') return;
    const collateralRaw = cleanField(pick(row, 'COLLATERAL'));
    if (!collateralRaw) return;
    const nNumber = cleanField(normalizeNNumber(collateralRaw));
    if (!nNumber) return;
    insert.run(
      nNumber,
      cleanField(pick(row, 'DOC-ID', 'DOC ID')) ?? '',
      parseFaaDate(pick(row, 'DRDATE', 'DOC-RECEIVED-DATE', 'RECEIVED-DATE', 'RECEIVED DATE')) ??
        '',
      parseFaaDate(pick(row, 'PROCESSING-DATE', 'PROCESSING DATE')) ?? null,
      cleanField(pick(row, 'DOC-TYPE', 'DOC TYPE')) ?? '',
    );
    count++;
  });
  await writeBatch(() => {
    handle
      .prepare(`
        INSERT INTO ${REGISTRY_DOC_INDEX_TABLE} (id, generation) VALUES (1, ?)
        ON CONFLICT(id) DO UPDATE SET generation = excluded.generation
      `)
      .run(lease.generation);
  });
  return count;
}

/**
 * The CERTIFICATION field is a 10-char compound: char 1 is the airworthiness
 * class, chars 2–10 are class-dependent approved-operation sub-codes. Split it
 * into the class char and the raw operations string.
 */
function splitCertification(raw: string | undefined): {
  airworthinessClass?: string;
  approvedOperationsRaw?: string;
} {
  const cleaned = cleanField(raw);
  if (!cleaned) return {};
  const airworthinessClass = cleaned.slice(0, 1);
  // Class 6 uses positions, including leading blank slots.
  const operations = cleaned.slice(1);
  const approvedOperationsRaw = airworthinessClass === '6' ? operations : cleanField(operations);
  return {
    ...(airworthinessClass ? { airworthinessClass } : {}),
    ...(approvedOperationsRaw ? { approvedOperationsRaw } : {}),
  };
}

/** Collect the 1–5 OTHER NAMES columns into a JSON array string (or null). */
function collectOtherNames(row: CsvRow): string | null {
  const names = [...coOwnerNames(row)];
  return names.length > 0 ? JSON.stringify(names) : null;
}

/** Map one MASTER row to a pre-joined `registration` mirror row, or null if no N-number. */
function masterRowToRecord(
  row: CsvRow,
  aircraftRefs: Map<string, AircraftRef>,
  engineRefs: Map<string, EngineRef>,
): MirrorRow | null {
  const nRaw = cleanField(pick(row, 'N-NUMBER', 'N NUMBER'));
  if (nRaw === undefined) return null;
  const nNumber = normalizeNNumber(nRaw);

  const mfrMdlCode = cleanField(pick(row, 'MFR MDL CODE', 'MFR-MDL-CODE'));
  const engMfrMdlCode = cleanField(pick(row, 'ENG MFR MDL', 'ENG-MFR-MDL', 'ENG MFR MDL CODE'));
  const aircraftRef = mfrMdlCode ? aircraftRefs.get(mfrMdlCode) : undefined;
  if (aircraftRef) classifyRegistrantNames(aircraftRef, row, true);
  const engineRef = engMfrMdlCode ? engineRefs.get(engMfrMdlCode) : undefined;

  const cert = splitCertification(pick(row, 'CERTIFICATION', 'CERT'));

  return {
    n_number: nNumber,
    serial_number: cleanField(pick(row, 'SERIAL NUMBER', 'SERIAL-NUMBER')) ?? null,
    mfr_mdl_code: mfrMdlCode ?? null,
    eng_mfr_mdl_code: engMfrMdlCode ?? null,
    make: aircraftRef?.mfr ?? null,
    model: aircraftRef?.model ?? null,
    aircraft_type_code:
      cleanField(pick(row, 'TYPE AIRCRAFT', 'TYPE-AIRCRAFT')) ??
      aircraftRef?.aircraftTypeCode ??
      null,
    engine_type_code:
      cleanField(pick(row, 'TYPE ENGINE', 'TYPE-ENGINE')) ??
      engineRef?.engineTypeCode ??
      aircraftRef?.engineTypeCode ??
      null,
    engine_make: engineRef?.mfr ?? null,
    engine_model: engineRef?.model ?? null,
    year_mfr: parseIntField(pick(row, 'YEAR MFR', 'YEAR-MFR')) ?? null,
    type_registrant_code: cleanField(pick(row, 'TYPE REGISTRANT', 'TYPE-REGISTRANT')) ?? null,
    owner_name: cleanField(pick(row, 'NAME')) ?? null,
    street: cleanField(pick(row, 'STREET')) ?? null,
    street2: cleanField(pick(row, 'STREET2', 'STREET 2')) ?? null,
    city: cleanField(pick(row, 'CITY')) ?? null,
    state: cleanField(pick(row, 'STATE')) ?? null,
    zip: cleanField(pick(row, 'ZIP CODE', 'ZIP')) ?? null,
    region_code: cleanField(pick(row, 'REGION')) ?? null,
    county: cleanField(pick(row, 'COUNTY')) ?? null,
    country: cleanField(pick(row, 'COUNTRY')) ?? null,
    last_action_date: parseFaaDate(pick(row, 'LAST ACTION DATE', 'LAST-ACTION-DATE')) ?? null,
    cert_issue_date: parseFaaDate(pick(row, 'CERT ISSUE DATE', 'CERT-ISSUE-DATE')) ?? null,
    airworthiness_class_code: cert.airworthinessClass ?? null,
    approved_operations_raw: cert.approvedOperationsRaw ?? null,
    status_code: cleanField(pick(row, 'STATUS CODE', 'STATUS-CODE')) ?? null,
    mode_s_code_octal: cleanField(pick(row, 'MODE S CODE', 'MODE-S-CODE')) ?? null,
    mode_s_code_hex: cleanField(pick(row, 'MODE S CODE HEX', 'MODE-S-CODE-HEX')) ?? null,
    fractional_owner: cleanField(pick(row, 'FRACT OWNER', 'FRACT-OWNER')) ?? null,
    airworthiness_date: parseFaaDate(pick(row, 'AIR WORTH DATE', 'AIR-WORTH-DATE')) ?? null,
    other_names: collectOtherNames(row),
    expiration_date: parseFaaDate(pick(row, 'EXPIRATION DATE', 'EXPIRATION-DATE')) ?? null,
    unique_id: cleanField(pick(row, 'UNIQUE ID', 'UNIQUE-ID')) ?? null,
    kit_mfr: cleanField(pick(row, 'KIT MFR', 'KIT-MFR')) ?? null,
    kit_model: cleanField(pick(row, 'KIT MODEL', 'KIT-MODEL')) ?? null,
  };
}

/**
 * Identifying User-Agent for the FAA download. The registry endpoint (Akamai-
 * fronted) returns 403 to requests sent with no User-Agent or a generic `curl/*`
 * agent, so a plain identifying agent is required for the bulk ZIP to download at
 * all. Names the project (no parenthetical/URL — the WAF rejects those) so the FAA
 * can attribute the traffic; the runtime default `fetch` sends no UA and is blocked.
 */
const DOWNLOAD_USER_AGENT = 'faa-aircraft-registry-mcp-server';

/**
 * The ZIP needs no transport compression. If a source sends it anyway, check
 * the complete stream on Bun 1.5, whose native decoding accepts a cut trailer.
 * Node fetch always performs its own decoding.
 */
async function archiveBytes(response: Response): Promise<Buffer> {
  const bytes = Buffer.from(await response.arrayBuffer());
  if (!process.versions.bun) return bytes;
  const encodings = response.headers
    .get('content-encoding')
    ?.toLowerCase()
    .split(',')
    .map((value) => value.trim())
    .filter((value) => value && value !== 'identity');
  switch (encodings?.join(',')) {
    case 'gzip':
    case 'x-gzip':
      return promisify(gunzip)(bytes);
    case 'br':
      return promisify(brotliDecompress)(bytes);
    case 'zstd':
      return promisify(zstdDecompress)(bytes);
    case 'deflate':
      // Some mirrors omit the zlib wrapper. A zlib header starts with method 8.
      return promisify(((bytes[0] ?? 0) & 15) === 8 ? inflate : inflateRaw)(bytes);
    default:
      // Native fetch passes unfamiliar encodings through to the ZIP reader.
      return bytes;
  }
}

/** Download the FAA ZIP without logging credentials from a custom source URL. */
async function downloadZip(url: string, signal: AbortSignal): Promise<Buffer> {
  logger.info(
    'Downloading FAA registry archive',
    requestContextService.createRequestContext({ operation: 'downloadFaaArchive' }),
  );
  const init = {
    signal: AbortSignal.any([signal, AbortSignal.timeout(3_600_000)]),
    headers: { 'User-Agent': DOWNLOAD_USER_AGENT, Accept: '*/*', 'Accept-Encoding': 'identity' },
    decompress: false,
  };
  try {
    const response = await fetch(url, init);
    if (!response.ok) {
      // A diagnostic body can stall for the entire archive download deadline.
      await response.body?.cancel();
      throw new McpError(
        httpStatusToErrorCode(response.status) ?? JsonRpcErrorCode.ServiceUnavailable,
        `FAA registry download failed: HTTP ${response.status}. Check the source URL and access policy or set FAA_DATABASE_URL to a cached mirror.`,
        { status: response.status },
      );
    }
    const bytes = await archiveBytes(response);
    init.signal.throwIfAborted();
    return bytes;
  } catch (error) {
    // The CLI uses the original interruption reason to choose its exit code.
    init.signal.throwIfAborted();
    if (error instanceof McpError || (error instanceof Error && error.name === 'AbortError'))
      throw error;
    throw serviceUnavailable(
      'FAA registry download failed. Check FAA_DATABASE_URL and retry the rebuild.',
    );
  }
}

/**
 * Yield each MASTER source buffer one at a time — the split parts
 * (MASTER-1.txt…MASTER-9.txt) when the archive ships them, else the single legacy
 * MASTER.txt. Each buffer is inflated on demand as the generator advances, so only
 * one MASTER file is decompressed and resident at a time.
 */
function* masterSources(archive: ZipArchive, names: readonly string[]): Generator<Buffer> {
  for (const name of names) {
    const content = archive.readEntry(name);
    if (!content) throw new Error(`Required FAA archive entry disappeared: ${name}`);
    yield content;
  }
}

/**
 * Build the FAA registry ingester. The returned generator wipes the tables, loads
 * the reference + status files, streams pre-joined `registration` pages from the
 * MASTER file(s), then writes builder-name and model classification and the
 * classification record naming {@link CLASSIFICATION_RULE} and the lease
 * generation. It closes over a `getHandle` accessor so it can populate the
 * auxiliary tables (which the framework's `query()` does not manage).
 *
 * @param getHandle - Accessor for the mirror's opened raw SQLite handle.
 * @param sourceUrl - URL of `ReleasableAircraft.zip`.
 */
export function createFaaIngester(
  getHandle: () => Promise<SqliteHandle>,
  sourceUrl: string,
  lease: SyncLease,
): (ctx: SyncContext) => AsyncGenerator<SyncPage> {
  return async function* sync({ mode, signal }: SyncContext): AsyncGenerator<SyncPage> {
    const buffer = await downloadZip(sourceUrl, signal);
    const archive = openZipArchive(buffer);
    const masterParts = validateArchiveManifest(archive);
    const dataAsOf = archive.entryDate(masterParts[0]);
    logger.info(`FAA archive opened: ${archive.entryNames.length} entries (mode: ${mode})`);

    // A custom archive may be a fully offline or historical snapshot.
    const workbook =
      sourceUrl === DEFAULT_DATABASE_URL
        ? await loadPart135Workbook(signal, DOWNLOAD_USER_AGENT)
        : undefined;

    const handle = await getHandle();
    const writeBatch = fencedWriter(handle, lease, signal);
    await checkInterruption(signal);
    await wipeTables(handle, writeBatch, lease, dataAsOf);

    if (workbook) {
      const insert = handle.prepare(
        `INSERT INTO ${PART135_TABLE}
           (n_number, certificate, cfr_part, district_office, holder_name, listed_model, listed_serial, qualifier)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      await ingestBatched(writeBatch, workbook.rows, (row) => {
        insert.run(
          row.nNumber,
          row.certificateDesignator,
          row.cfrPart,
          row.districtOffice ?? null,
          row.holderName ?? null,
          row.listedModel ?? null,
          row.listedSerialNumber ?? null,
          row.qualifier ?? null,
        );
      });
      await writeBatch(() => {
        handle
          .prepare(
            `INSERT INTO ${REGISTRY_PART135_TABLE} (id, generation, list_as_of) VALUES (1, ?, ?)`,
          )
          .run(lease.generation, workbook.asOf ?? null);
      });
      logger.info(`Ingested ${workbook.rows.length} FAA Part 135 listings`);
    }

    // Each reference/status entry is inflated on demand, consumed, then dropped
    // before the next is read — so at most one decompressed file (plus the small
    // in-memory ref maps) is resident, and peak scales with the largest file.
    const engineRefs = await ingestEngines(handle, writeBatch, archive.readEntry('ENGINE.txt'));
    logger.info(`Ingested ${engineRefs.size} engine reference rows`);

    const aircraftRefs = await ingestAircraftRef(
      handle,
      writeBatch,
      archive.readEntry('ACFTREF.txt'),
    );
    logger.info(`Ingested ${aircraftRefs.size} aircraft reference rows`);

    const deregCount = await ingestDereg(
      handle,
      writeBatch,
      archive.readEntry('DEREG.txt'),
      aircraftRefs,
    );
    await writeBatch(() => addCancellationSearchIndexes(handle));
    logger.info(`Ingested ${deregCount} deregistered rows`);

    const reservedCount = await ingestReserved(
      handle,
      writeBatch,
      archive.readEntry('RESERVED.txt'),
    );
    logger.info(`Ingested ${reservedCount} reserved rows`);

    const docIndexCount = await ingestDocIndex(
      handle,
      writeBatch,
      lease,
      archive.readEntry('DOCINDEX.txt'),
    );
    if (docIndexCount !== undefined) {
      logger.info(`Ingested ${docIndexCount} Type 1 DOCINDEX rows`);
    }

    // Stream the MASTER file(s) as registration pages — the split parts if the
    // archive ships them, else the single legacy MASTER.txt (see masterSources).
    // At least one must be present, or the rebuild produced an empty primary table.
    let page: MirrorRow[] = [];
    let totalRecords = 0;

    for (const content of masterSources(archive, masterParts)) {
      signal.throwIfAborted();
      for (const row of parseCsv(content)) {
        const record = masterRowToRecord(row, aircraftRefs, engineRefs);
        if (!record) continue;
        page.push(record);
        if (page.length >= PAGE_SIZE) {
          totalRecords += page.length;
          yield { records: page };
          await checkInterruption(signal);
          page = [];
          reclaimMemory();
        }
      }
    }

    if (page.length > 0) {
      totalRecords += page.length;
      yield { records: page };
      await checkInterruption(signal);
    }

    const classify = handle.prepare(
      `UPDATE ${AIRCRAFT_REF_TABLE} SET manufacturer_redacted = ?, model_redacted = ? WHERE code = ?`,
    );
    await ingestBatched(writeBatch, aircraftRefs, ([code, ref]) => {
      if (
        ref.builderCertCode === '0' ||
        ref.builderCertCode === '1' ||
        ref.builderCertCode === '2'
      ) {
        classify.run(ref.manufacturerMatch === 'owner' ? 1 : 0, modelWithheld(ref) ? 1 : 0, code);
      }
    });
    // Only after every classification write: the record vouches for this
    // generation's classification, and readers see it once the terminal commit
    // publishes the generation.
    await writeBatch(() => {
      handle
        .prepare(`
          INSERT INTO ${REGISTRY_CLASSIFICATION_TABLE} (id, rule, generation) VALUES (1, ?, ?)
          ON CONFLICT(id) DO UPDATE SET rule = excluded.rule, generation = excluded.generation
        `)
        .run(CLASSIFICATION_RULE, lease.generation);
    });
    logger.info(
      `FAA registration ingest complete: ${totalRecords} records across ${masterParts.length} MASTER part(s)`,
    );
  };
}
