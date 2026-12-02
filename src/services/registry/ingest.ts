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

import { conflict } from '@cyanheads/mcp-ts-core/errors';
import type {
  MirrorRow,
  SqliteHandle,
  SyncContext,
  SyncLease,
  SyncPage,
} from '@cyanheads/mcp-ts-core/mirror';
import { logger } from '@cyanheads/mcp-ts-core/utils';
import { type CsvRow, parseCsv } from './csv.js';
import { cleanField, normalizeNNumber, parseFaaDate, parseIntField } from './normalize.js';
import {
  AIRCRAFT_REF_FTS,
  AIRCRAFT_REF_TABLE,
  addCancellationSearchIndexes,
  DEREG_TABLE,
  dropCancellationSearchIndexes,
  ENGINE_REF_TABLE,
  REGISTRATION_TABLE,
  REGISTRY_CLASSIFICATION_TABLE,
  REGISTRY_GENERATION_TABLE,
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
/**
 * The rule set registrant classification applies, written to the classification
 * record with each rebuild. Bump it with any change to what classification
 * withholds or publishes: an index whose record names another rule withholds
 * builder-certification 1/2 names and models until this release rebuilds it.
 */
export const CLASSIFICATION_RULE = 3;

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
interface AircraftRef {
  aircraftTypeCode: string | undefined;
  builderCertCode: string | undefined;
  engineTypeCode: string | undefined;
  manufacturerMatch?: 'owner' | 'organization';
  mfr: string | undefined;
  model: string | undefined;
  /** A registrant, co-owner or DEREG name on the code has every core word in the model. */
  modelNamesRegistrant?: true;
}

type WriteBatch = (write: () => void) => void;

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
  return (write) => {
    signal.throwIfAborted();
    handle.transaction(() => {
      if (!held.get(lease.owner, lease.generation)) {
        throw conflict('FAA registry rebuild lost its sync lease.', { reason: 'sync_lease_lost' });
      }
      write();
      signal.throwIfAborted();
      renew.run(Date.now() + lease.ttlMs, lease.owner, lease.generation);
    }, 'immediate');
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
function ingestBatched<T>(
  writeBatch: WriteBatch,
  rows: Iterable<T>,
  onRow: (row: T) => void,
): void {
  let batch: T[] = [];
  const flush = (): void => {
    if (batch.length === 0) return;
    writeBatch(() => {
      for (const row of batch) onRow(row);
    });
    batch = [];
    reclaimMemory();
  };
  for (const row of rows) {
    batch.push(row);
    if (batch.length >= PAGE_SIZE) flush();
  }
  flush();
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
): void {
  writeBatch(() => {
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
    ]) {
      handle.exec(`DELETE FROM ${table};`);
    }
  });
}

/** Parse ENGINE.txt into an in-memory map and populate the engine_ref table. */
function ingestEngines(
  handle: SqliteHandle,
  writeBatch: WriteBatch,
  content: Buffer | undefined,
): Map<string, EngineRef> {
  const map = new Map<string, EngineRef>();
  if (!content) return map;
  const insert = handle.prepare(
    `INSERT OR REPLACE INTO ${ENGINE_REF_TABLE}
       (code, mfr, model, engine_type_code, horsepower, thrust)
       VALUES (?, ?, ?, ?, ?, ?)`,
  );
  ingestBatched(writeBatch, parseCsv(content), (row) => {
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
function ingestAircraftRef(
  handle: SqliteHandle,
  writeBatch: WriteBatch,
  content: Buffer | undefined,
): Map<string, AircraftRef> {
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
  ingestBatched(writeBatch, parseCsv(content), (row) => {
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
function ingestDereg(
  handle: SqliteHandle,
  writeBatch: WriteBatch,
  content: Buffer | undefined,
  aircraftRefs: Map<string, AircraftRef>,
): number {
  if (!content) return 0;
  const insert = handle.prepare(
    `INSERT INTO ${DEREG_TABLE}
       (n_number, serial_number, mfr_mdl_code, status_code, cancel_date, mode_s_code_hex,
        owner_name, street, street2, city, state, zip,
        physical_address, physical_address2, physical_city, physical_state,
        physical_zip, physical_county, physical_country, export_country, year_mfr)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  let count = 0;
  ingestBatched(writeBatch, parseCsv(content), (row) => {
    const nRaw = pick(row, 'N-NUMBER', 'N NUMBER');
    if (!cleanField(nRaw)) return;
    const nNumber = normalizeNNumber(nRaw ?? '');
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
    );
    count++;
  });
  return count;
}

/** Parse RESERVED.txt and populate the reserved table. */
function ingestReserved(
  handle: SqliteHandle,
  writeBatch: WriteBatch,
  content: Buffer | undefined,
): number {
  if (!content) return 0;
  const insert = handle.prepare(
    `INSERT INTO ${RESERVED_TABLE}
       (n_number, registrant, street, street2, city, state, zip,
        type_reservation_code, reserve_date, expiration_notice_date, purge_date, n_number_for_change)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  let count = 0;
  ingestBatched(writeBatch, parseCsv(content), (row) => {
    const nRaw = pick(row, 'N-NUMBER', 'N NUMBER');
    if (!cleanField(nRaw)) return;
    const nNumber = normalizeNNumber(nRaw ?? '');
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
      cleanField(pick(row, 'N-NUM-CHG', 'N NUM CHG', 'N-NUMBER-FOR-CHANGE')) ?? null,
    );
    count++;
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

const OTHER_NAME_HEADERS = Array.from({ length: 5 }, (_, index) => {
  const i = index + 1;
  return [`OTHER NAMES(${i})`, `OTHER-NAMES(${i})`, `OTHER NAMES ${i}`, `OTHER-NAMES-${i}`];
});
/** Corporation, government, LLC and non-citizen corporation registrants. */
const ORGANIZATION_TYPES = new Set(['3', '5', '7', '8']);
/**
 * Individual, partnership, co-owned and non-citizen co-owned registrants: the
 * only names that may contain, or be contained in, a builder name. DEREG and
 * co-owner names carry no registrant type, and containment against them matches
 * manufacturer and institution names.
 */
const CONTAINMENT_TYPES = new Set(['1', '2', '4', '9']);
const NAME_SUFFIXES = new Set(['JR', 'SR', 'II', 'III', 'IV']);
/** Last words that make a name a company's. */
const COMPANY_SUFFIXES = new Set(['INC', 'CO', 'CORP', 'LLC', 'LTD', 'COMPANY', 'CORPORATION']);
const INITIAL = /^[A-Z]$/;

/**
 * A name reduced to the words classification compares: uppercase, split on every
 * run of characters other than A–Z and 0–9, as a set. `core` drops single-letter
 * initials and generational suffixes. Keys join the sorted distinct words, so two
 * names with the same set have the same key. `company` is whether the last word
 * as written is a company suffix.
 */
interface NameWords {
  company: boolean;
  core: readonly string[];
  coreKey: string;
  key: string;
}

type BuilderParts = readonly [NameWords, ...NameWords[]];

function nameWords(name: string | undefined): NameWords | undefined {
  if (!name) return;
  const written = name
    .toUpperCase()
    .split(/[^A-Z0-9]+/)
    .filter(Boolean);
  const last = written.at(-1);
  if (last === undefined) return;
  const words = [...new Set(written)].sort();
  const core = words.filter((word) => !INITIAL.test(word) && !NAME_SUFFIXES.has(word));
  return {
    key: words.join(' '),
    core,
    coreKey: core.join(' '),
    company: COMPANY_SUFFIXES.has(last),
  };
}

/** The whole builder name, then each part around `/`, `&` or `+` when it names several. */
function builderNameParts(mfr: string | undefined): BuilderParts | undefined {
  const whole = nameWords(mfr);
  if (!mfr || !whole) return;
  const parts = mfr.split(/[/&+]/).flatMap((part) => nameWords(part) ?? []);
  return parts.length > 1 ? [whole, ...parts] : [whole];
}

/**
 * Whether a builder part names the person `name` names: the same words, or the
 * same two or more core words. With `containment`, also two or more shared core
 * words where one core set contains the other.
 */
function namesPerson(
  parts: readonly NameWords[],
  name: string | undefined,
  containment: boolean,
): boolean {
  const person = nameWords(name);
  if (!person) return false;
  return parts.some((part) => {
    if (part.key === person.key || (part.core.length >= 2 && part.coreKey === person.coreKey)) {
      return true;
    }
    if (!containment) return false;
    const [small, large] =
      part.core.length <= person.core.length ? [part.core, person.core] : [person.core, part.core];
    return small.length >= 2 && small.every((word) => large.includes(word));
  });
}

/**
 * Classify a non-type-certificated code against the names on one MASTER or DEREG
 * row that references it: its builder name, then its model. Only a MASTER row
 * carries a registrant type.
 */
function classifyRegistrantNames(ref: AircraftRef, row: CsvRow, master: boolean): void {
  if (ref.builderCertCode !== '1' && ref.builderCertCode !== '2') return;
  const type = master ? cleanField(pick(row, 'TYPE REGISTRANT', 'TYPE-REGISTRANT')) : undefined;
  classifyManufacturer(ref, row, master, type);
  classifyModel(ref, row, master, type);
}

/**
 * Record only the evidence outcome for a builder name: `owner` when a registrant
 * or co-owner name on a row for the code names the same person as the builder,
 * and `organization` (which wins permanently) when a MASTER organization
 * registrant has the same words as the whole builder name. A name with no
 * registrant type (a DEREG registrant, any co-owner) matches a builder part only
 * with the same words, so on a company builder name it can only name a company:
 * it counts only against the parts of a company builder name that are not
 * company names themselves. The builder's words are derived per row rather than
 * kept on every reference: held for the whole rebuild, they grow the heap each
 * batch-boundary collection walks.
 */
function classifyManufacturer(
  ref: AircraftRef,
  row: CsvRow,
  master: boolean,
  type: string | undefined,
): void {
  if (ref.manufacturerMatch === 'organization') return;
  const organization = type !== undefined && ORGANIZATION_TYPES.has(type);
  if (ref.manufacturerMatch === 'owner' && !organization) return;
  const parts = builderNameParts(ref.mfr);
  if (!parts) return;
  const untypedParts = parts[0].company ? parts.filter((part) => !part.company) : parts;
  if (organization) {
    if (nameWords(row.NAME)?.key === parts[0].key) {
      ref.manufacturerMatch = 'organization';
      return;
    }
  } else if (
    namesPerson(
      master ? parts : untypedParts,
      row.NAME,
      type !== undefined && CONTAINMENT_TYPES.has(type),
    )
  ) {
    ref.manufacturerMatch = 'owner';
    return;
  }
  if (
    ref.manufacturerMatch !== 'owner' &&
    OTHER_NAME_HEADERS.some((headers) => namesPerson(untypedParts, pick(row, ...headers), false))
  ) {
    ref.manufacturerMatch = 'owner';
  }
}

/**
 * Record whether the model names a person on the row: a co-owner, the DEREG
 * registrant, or a MASTER registrant of a type that may name a person (individual,
 * partnership, co-owned). It does when the model holds every core word of that
 * name and the name has two or more. The model's words are derived per row, as
 * the builder's are.
 */
function classifyModel(
  ref: AircraftRef,
  row: CsvRow,
  master: boolean,
  type: string | undefined,
): void {
  if (ref.modelNamesRegistrant) return;
  const model = nameWords(ref.model);
  if (!model) return;
  const registrant = !master || (type !== undefined && CONTAINMENT_TYPES.has(type));
  const names = OTHER_NAME_HEADERS.map((headers) => pick(row, ...headers));
  if (registrant) names.push(row.NAME);
  const named = names.some((name) => {
    const person = nameWords(name);
    return (
      person !== undefined &&
      person.core.length >= 2 &&
      person.core.every((word) => model.core.includes(word))
    );
  });
  if (named) ref.modelNamesRegistrant = true;
}

/**
 * Whether a builder-certification 1/2 model is withheld: it names a registrant
 * ({@link classifyModel}), or the builder name is withheld and the model shares a
 * core word with it. A company builder name the company rule publishes is never
 * withheld, so its product models stay public.
 */
function modelWithheld(ref: AircraftRef): boolean {
  if (ref.builderCertCode !== '1' && ref.builderCertCode !== '2') return false;
  if (ref.modelNamesRegistrant) return true;
  if (ref.manufacturerMatch !== 'owner') return false;
  const builder = nameWords(ref.mfr)?.core ?? [];
  return nameWords(ref.model)?.core.some((word) => builder.includes(word)) ?? false;
}

/** Collect the 1–5 OTHER NAMES columns into a JSON array string (or null). */
function collectOtherNames(row: CsvRow): string | null {
  const names: string[] = [];
  for (const headers of OTHER_NAME_HEADERS) {
    const value = cleanField(pick(row, ...headers));
    if (value) names.push(value);
  }
  return names.length > 0 ? JSON.stringify(names) : null;
}

/** Map one MASTER row to a pre-joined `registration` mirror row, or null if no N-number. */
function masterRowToRecord(
  row: CsvRow,
  aircraftRefs: Map<string, AircraftRef>,
  engineRefs: Map<string, EngineRef>,
): MirrorRow | null {
  const nRaw = pick(row, 'N-NUMBER', 'N NUMBER');
  if (!cleanField(nRaw)) return null;
  const nNumber = normalizeNNumber(nRaw ?? '');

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
    aircraft_type_code: aircraftRef?.aircraftTypeCode ?? null,
    engine_type_code: engineRef?.engineTypeCode ?? aircraftRef?.engineTypeCode ?? null,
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

/** Download the FAA ZIP into a buffer. */
async function downloadZip(url: string, signal: AbortSignal): Promise<Buffer> {
  logger.info(`Downloading FAA registry archive from ${url}`);
  const response = await fetch(url, {
    signal,
    headers: { 'User-Agent': DOWNLOAD_USER_AGENT, Accept: '*/*' },
  });
  if (!response.ok) {
    throw new Error(
      `FAA registry download failed: HTTP ${response.status} from ${url}. ` +
        'The FAA endpoint rejects requests without an identifying User-Agent; if this persists ' +
        'the registry URL or its access policy may have changed (override with FAA_DATABASE_URL).',
    );
  }
  const arrayBuffer = await response.arrayBuffer();
  return Buffer.from(arrayBuffer);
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

    const handle = await getHandle();
    const writeBatch = fencedWriter(handle, lease, signal);
    wipeTables(handle, writeBatch, lease, dataAsOf);

    // Each reference/status entry is inflated on demand, consumed, then dropped
    // before the next is read — so at most one decompressed file (plus the small
    // in-memory ref maps) is resident, and peak scales with the largest file.
    const engineRefs = ingestEngines(handle, writeBatch, archive.readEntry('ENGINE.txt'));
    logger.info(`Ingested ${engineRefs.size} engine reference rows`);

    const aircraftRefs = ingestAircraftRef(handle, writeBatch, archive.readEntry('ACFTREF.txt'));
    logger.info(`Ingested ${aircraftRefs.size} aircraft reference rows`);

    const deregCount = ingestDereg(
      handle,
      writeBatch,
      archive.readEntry('DEREG.txt'),
      aircraftRefs,
    );
    writeBatch(() => addCancellationSearchIndexes(handle));
    logger.info(`Ingested ${deregCount} deregistered rows`);

    const reservedCount = ingestReserved(handle, writeBatch, archive.readEntry('RESERVED.txt'));
    logger.info(`Ingested ${reservedCount} reserved rows`);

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
          signal.throwIfAborted();
          page = [];
          reclaimMemory();
        }
      }
    }

    if (page.length > 0) {
      totalRecords += page.length;
      yield { records: page };
    }

    const classify = handle.prepare(
      `UPDATE ${AIRCRAFT_REF_TABLE} SET manufacturer_redacted = ?, model_redacted = ? WHERE code = ?`,
    );
    ingestBatched(writeBatch, aircraftRefs, ([code, ref]) => {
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
    writeBatch(() => {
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
