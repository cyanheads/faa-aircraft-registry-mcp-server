/**
 * @fileoverview Weekly Part 135 workbook through the lease-fenced rebuild and status response.
 * @module tests/integration/part135.int.test
 */

import { sqliteMirrorStore } from '@cyanheads/mcp-ts-core/mirror';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { type CellValue, writeXlsx } from 'hucre/xlsx';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_DATABASE_URL } from '@/config/server-config.js';
import { getRegistrationStatusTool } from '@/mcp-server/tools/definitions/get-registration-status.tool.js';
import { loadPart135Workbook } from '@/services/registry/part135-workbook.js';
import {
  getRegistryService,
  initRegistryService,
  resetRegistryService,
} from '@/services/registry/registry-service.js';
import { registrationStoreSpec } from '@/services/registry/schema.js';
import { openZipArchive } from '@/services/registry/zip.js';
import { tempDbPath } from '../fixtures/build-fixture-db.js';
import { makeZip } from '../fixtures/make-zip.js';
import { explainQueryPlan } from '../helpers/sqlite-plan.js';

const archive = makeZip([
  {
    name: 'MASTER.txt',
    dosDate: ((2026 - 1980) << 9) | (11 << 5) | 30,
    data: Buffer.from(
      'N-NUMBER,MFR MDL CODE,NAME,STATUS CODE\n564BR,1111111,OWNER,V\n325CT,2222222,DOE JANE,V\n123,1111111,OWNER,E\n',
    ),
  },
  {
    name: 'DEREG.txt',
    data: Buffer.from('N-NUMBER,MFR-MDL-CODE,NAME\n4827K,1111111,OWNER\n716WL,2222222,DOE JANE\n'),
  },
  { name: 'RESERVED.txt', data: Buffer.from('N-NUMBER,TR\n119WG,FP\n') },
  { name: 'DOCINDEX.txt', data: Buffer.from('TYPE-COLLATERAL,COLLATERAL,DOC-ID\n1,564BR,DOC1\n') },
  {
    name: 'ACFTREF.txt',
    data: Buffer.from(
      'CODE,MFR,MODEL,BUILD-CERT-IND\n1111111,PUBLIC,MODEL,0\n2222222,JANE DOE,DOE SPECIAL,1\n',
    ),
  },
  { name: 'ENGINE.txt', data: Buffer.from('CODE,MFR,MODEL\n') },
]);

// Reordered columns catch positional reads.
const headers = ['DSGN', 'CFR', 'Name', 'CHDO', 'Registration No.', 'Serial No.', 'Aircraft M/M/S'];
const listed = ['K5BA', 135, 'PRIVATE HOLDER', 'CE05', 'N564BR', '257122/NA0287', 'HS-125-700A'];
const lastModified = 'Tue, 29 Dec 2026 14:45:13 GMT';

async function workbook(rows: CellValue[][], modified = lastModified) {
  const bytes = await writeXlsx({ sheets: [{ name: 'Operators', rows }] });
  return new Response(Buffer.from(bytes), { headers: { 'Last-Modified': modified } });
}

/** Repack edited XML with correct ZIP metadata so malformed cell tests reach the parser. */
async function editedWorkbook(edit: (name: string, xml: string) => string) {
  const input = await workbook([headers, listed, ['ABC', 135, null, null, 'N905FE', '0005']]);
  const source = openZipArchive(Buffer.from(await input.arrayBuffer()));
  const entries = source.entryNames.map((name) => {
    const data = source.readEntry(name.slice(name.lastIndexOf('/') + 1));
    if (!data) throw new Error('Missing workbook fixture part');
    return { name, data: Buffer.from(edit(name, data.toString())) };
  });
  return makeZip(entries);
}

const status = (nNumber: string) => runToolContract(getRegistrationStatusTool, { nNumber });
const mirror = () => getRegistryService().mirrorInstance;
const download = (getWorkbook: () => Promise<Response>) =>
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
    if (String(url) === DEFAULT_DATABASE_URL) return new Response(archive);
    expect(String(url)).toBe(
      'https://www.faa.gov/about/officeorg/headquartersoffices/avs/faa-certificated-aircraft-operators-legal-part-135-holders.xlsx',
    );
    return getWorkbook();
  });

describe('FAA Part 135 listings', () => {
  let mirrorPath: string;
  beforeEach(() => {
    mirrorPath = tempDbPath();
    initRegistryService({ mirrorPath, databaseUrl: DEFAULT_DATABASE_URL, redactOwnerPii: true });
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await mirror().close();
    resetRegistryService();
  });

  it('upgrades a ready version 7 store without inventing coverage', async () => {
    const spec = registrationStoreSpec(mirrorPath);
    const old = sqliteMirrorStore({
      ...spec,
      version: 7,
      migrations: spec.migrations?.filter(({ version }) => version <= 7) ?? [],
    });
    const db = await old.raw();
    db.exec(`
      INSERT INTO registration(n_number) VALUES ('564BR');
      INSERT INTO registry_generation VALUES (1,'old',1,0,'2026-11-30');
      INSERT INTO registry_doc_index VALUES (1,1);
    `);
    await old.close();
    const result = await status('N564BR');
    expect(result.structuredContent).toMatchObject({ recordType: 'active', recentDocuments: [] });
    expect(result.structuredContent).not.toHaveProperty('part135Listings');
    expect(result.structuredContent).not.toHaveProperty('part135ListAsOf');
    expect(JSON.stringify(result.content)).not.toContain('Part 135');
    const upgraded = await mirror().raw();
    expect(
      explainQueryPlan(
        upgraded.prepare.bind(upgraded),
        'SELECT certificate FROM part135_listing WHERE n_number = ?',
        ['564BR'],
      ),
    ).toContain('idx_part135_n_number');
  });

  it('preserves serials, office, qualifier and certificate multiplicity across all record types', async () => {
    const fetch = download(() =>
      workbook([
        headers,
        listed,
        ['DUAL', '121/135', null, null, 'n716WL', '00071', 'DOE SPECIAL'],
        ['SAFE', '135', null, null, 'N-4827K', 42.277, 'MODEL'],
        ['THIRD', '135', null, null, '119wg'],
        ['FOUR', '135', null, null, 'N325CT Exclusive Use', 5401, 'JANE DOE'],
        ['A', '135', null, null, 'N5375H'],
        ['B', '135', null, null, '5375H'],
        ['C', '135', null, null, 'n5375h'],
        ...['121', '91K', '1350'].map((part) => ['NO', part, null, null, 'N123']),
        ...['', 'C-FHQB', 'FA3A4RTXWR', 'N123 arbitrary', 'N123/USA'].map((mark) => [
          'NO',
          135,
          null,
          null,
          mark,
        ]),
      ]),
    );
    await mirror().runSync({ mode: 'init' });
    const result = await status('n – 564br');
    expect(result.structuredContent).toMatchObject({
      recordType: 'active',
      dataAsOf: '2026-11-30',
      part135ListAsOf: '2026-12-29',
      recentDocuments: [{ documentId: 'DOC1' }],
      part135Listings: [
        {
          certificateDesignator: 'K5BA',
          cfrPart: '135',
          districtOffice: 'CE05',
          listedSerialNumber: '257122/NA0287',
          listedModel: 'HS-125-700A',
        },
      ],
    });
    for (const literal of ['2026-12-29', 'K5BA', 'CE05', '257122/NA0287', 'HS-125-700A']) {
      expect(JSON.stringify(result.content)).toContain(literal);
    }
    expect(JSON.stringify(result)).not.toContain('PRIVATE HOLDER');
    const dual = await status('716wl');
    expect(dual.structuredContent).toMatchObject({
      recordType: 'deregistered',
      part135Listings: [{ cfrPart: '121/135', listedSerialNumber: '00071' }],
    });
    expect(JSON.stringify(dual)).not.toContain('DOE SPECIAL');
    for (const literal of ['121/135', '00071'])
      expect(JSON.stringify(dual.content)).toContain(literal);
    expect((await status('4827K')).structuredContent).toMatchObject({
      part135Listings: [{ listedSerialNumber: '42.277', listedModel: 'MODEL' }],
    });
    expect((await status('119WG')).structuredContent).toMatchObject({
      recordType: 'reserved',
      part135Listings: [{ certificateDesignator: 'THIRD' }],
    });
    const exclusive = await status('325ct');
    expect(exclusive.structuredContent).toMatchObject({
      part135Listings: [{ qualifier: 'Exclusive Use', listedSerialNumber: '5401' }],
    });
    expect(JSON.stringify(exclusive)).not.toContain('JANE DOE');
    expect(JSON.stringify(exclusive.content)).toContain('Exclusive Use');
    const unknown = await status('N5375H');
    expect(unknown.structuredContent).toMatchObject({
      recordType: 'unknown',
      part135Listings: ['A', 'B', 'C'].map((certificateDesignator) => ({ certificateDesignator })),
    });
    for (const cert of ['A', 'B', 'C'])
      expect(JSON.stringify(unknown.content)).toContain(`certificate ${cert}`);
    const empty = await status('N123');
    expect(empty.structuredContent).toMatchObject({
      part135Listings: [],
      part135ListAsOf: '2026-12-29',
    });
    for (const surface of [empty.structuredContent, empty.content]) {
      expect(JSON.stringify(surface)).toContain('cannot establish illegal charter');
      expect(JSON.stringify(surface)).toContain('Flight Standards District Office');
    }
    expect(fetch).toHaveBeenCalledTimes(2);
    await mirror().close();
    initRegistryService({ mirrorPath, databaseUrl: DEFAULT_DATABASE_URL, redactOwnerPii: false });
    const visible = await status('564BR');
    for (const surface of [visible.structuredContent, visible.content])
      expect(JSON.stringify(surface)).toContain('PRIVATE HOLDER');
    expect(JSON.stringify((await status('325CT')).content)).toContain('JANE DOE');
    const db = await mirror().raw();
    db.exec('UPDATE registry_generation SET generation = generation + 1');
    const stale = await status('564BR');
    expect(stale.structuredContent).not.toHaveProperty('part135ListAsOf');
    expect(stale.structuredContent).not.toHaveProperty('part135Listings');
    expect(JSON.stringify(stale.content)).not.toContain('Part 135');
  });

  it('clears stale coverage on an unavailable or invalid workbook, retaining DOCINDEX', async () => {
    const responses = [
      () => workbook([headers, listed]),
      async () => new Response(null, { status: 503 }),
      async () => new Response('invalid ZIP'),
      async () => {
        const bytes = Buffer.from(await (await workbook([headers, listed])).arrayBuffer());
        return new Response(bytes.subarray(0, bytes.length - 32));
      },
      async () => {
        const bytes = Buffer.from(await (await workbook([headers, listed])).arrayBuffer());
        const name = 'xl/worksheets/sheet1.xml';
        const start = bytes.indexOf(name);
        expect(start).toBeGreaterThan(30);
        bytes[start + name.length + bytes.readUInt16LE(start - 2)] = 7;
        return new Response(bytes);
      },
      async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.error(new TypeError('connection lost'));
            },
          }),
        ),
      () => workbook([headers]),
      () => workbook([headers.slice(1), listed]),
      () => workbook([headers, ['A', '121', null, null, 'N123']]),
      () => workbook([headers, listed, [null, 135, null, null, 'N123']]),
    ];
    const fetch = download(async () => {
      const next = responses.shift();
      if (!next) throw new Error('Unexpected fetch');
      return next();
    });
    await mirror().runSync({ mode: 'init' });
    expect((await status('564BR')).structuredContent).toHaveProperty('part135Listings');
    while (responses.length) {
      await mirror().runSync({ mode: 'refresh' });
      const result = await status('564BR');
      expect(result.structuredContent).toMatchObject({ recentDocuments: [{ documentId: 'DOC1' }] });
      expect(result.structuredContent).not.toHaveProperty('part135Listings');
      expect(result.structuredContent).not.toHaveProperty('part135ListAsOf');
      expect(JSON.stringify(result.content)).not.toContain('Part 135');
    }
    expect(fetch).toHaveBeenCalledTimes(20);
  });

  it.each([
    ['sheet1.xml', '</sheetData>', ''],
    ['sheet1.xml', '</worksheet>', ''],
    ['sheet1.xml', '<v>14</v>', '<v>9999</v>'],
    ['sheet1.xml', '<v>14</v>', '<v>abc</v>'],
    ['sheet1.xml', '<v>14</v>', '<v>14x</v>'],
    ['sheet1.xml', '<v>14</v>', '<v>1<x/>4</v>'],
    ['sheet1.xml', 'A1:G3', 'A1:G4'],
    ['sheet1.xml', '<v>14</v>', ''],
    ['sheet1.xml', 'r="E3"', 'r="E4"'],
    ['sheet1.xml', 'r="E3"', 'r="B3"'],
    ['sheet1.xml', 'r="E3"', ''],
    ['sharedStrings.xml', '</sst>', ''],
    ['sharedStrings.xml', '<si><t>N905FE</t></si>', ''],
    ['sharedStrings.xml', '<t>N905FE</t>', '<t>N905FE</x>'],
    ['sharedStrings.xml', '<t>N905FE</t>', '<t>N&copy;905FE</t>'],
    ['workbook.xml.rels', 'worksheets/sheet1.xml', 'worksheets/missing.xml'],
  ])('omits malformed %s with %s changed to %s', async (file, original, replacement) => {
    const bytes = await editedWorkbook((name, xml) => {
      if (!name.endsWith(file)) return xml;
      expect(xml).toContain(original);
      return xml.replace(original, replacement);
    });
    download(async () => new Response(bytes));
    await mirror().runSync({ mode: 'init' });
    const result = await status('905FE');
    expect(result.structuredContent).toMatchObject({ recordType: 'unknown' });
    expect(result.structuredContent).not.toHaveProperty('part135Listings');
    expect(JSON.stringify(result.content)).not.toContain('Part 135');
  });

  it('joins rich-text runs and preserves inline strings and numeric serials', async () => {
    const bytes = await editedWorkbook((_, xml) =>
      xml
        .replace('<t>N905FE</t>', '<r><t>N90</t></r><r><t>5FE</t></r>')
        .replace('r="F3" t="s"><v>15</v>', 'r="F3" t="inlineStr"><is><t>0005</t></is>')
        .replace('r="F2" t="s"><v>11</v>', 'r="F2"><v>42.277000000000001</v>'),
    );
    download(async () => new Response(bytes));
    await mirror().runSync({ mode: 'init' });
    for (const [mark, serial] of [
      ['905FE', '0005'],
      ['564BR', '42.277'],
    ] as const) {
      const result = await status(mark);
      expect(result.structuredContent).toMatchObject({
        part135Listings: [{ listedSerialNumber: serial }],
      });
      expect(JSON.stringify(result.content)).toContain(serial);
    }
  });

  it('keeps a valid refresh without substituting a date for invalid Last-Modified', async () => {
    download(() => workbook([headers, listed], 'Sun, 31 Feb 2026 00:00:00 GMT'));
    await mirror().runSync({ mode: 'refresh' });
    const result = await status('564BR');
    expect(result.structuredContent).toHaveProperty('part135Listings');
    expect(result.structuredContent).not.toHaveProperty('part135ListAsOf');
    expect(JSON.stringify(result.content)).not.toContain('Part 135 list as of');
  });

  it('does not contact the FAA when an operator provides a custom archive', async () => {
    await mirror().close();
    initRegistryService({
      mirrorPath,
      databaseUrl: 'https://example.invalid/archive',
      redactOwnerPii: true,
    });
    const fetch = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () => new Response(archive));
    await mirror().runSync({ mode: 'init' });
    expect((await status('564BR')).structuredContent).not.toHaveProperty('part135Listings');
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('bounds a stalled workbook body even after headers arrive', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const aborted = vi.fn();
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (_, options) => {
        const body = new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array([80, 75]));
            options?.signal?.addEventListener('abort', () => {
              aborted();
              controller.error(options.signal?.reason);
            });
          },
        });
        return new Response(body);
      });
      const pending = loadPart135Workbook(new AbortController().signal, 'fixture');
      await vi.advanceTimersByTimeAsync(15_000);
      await expect(pending).resolves.toBeUndefined();
      expect(aborted).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it('propagates cancellation before the wipe', async () => {
    const controller = new AbortController();
    download(async () => {
      controller.abort(new Error('Stopped by operator'));
      return new Response(null, { status: 503 });
    });
    await expect(mirror().runSync({ mode: 'init', signal: controller.signal })).rejects.toThrow(
      'Stopped by operator',
    );
    expect((await mirror().raw()).prepare('SELECT * FROM registry_generation').all()).toEqual([]);
  });

  it('propagates storage failure without publishing a partial list', async () => {
    download(() => workbook([headers, listed]));
    const db = await mirror().raw();
    db.exec(
      "CREATE TRIGGER reject_listing BEFORE INSERT ON part135_listing BEGIN SELECT RAISE(ABORT,'write rejected'); END;",
    );
    await expect(mirror().runSync({ mode: 'init' })).rejects.toThrow('write rejected');
    expect(db.prepare('SELECT * FROM registry_part135').all()).toEqual([]);
  });
});
