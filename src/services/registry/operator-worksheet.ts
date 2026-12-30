/**
 * @fileoverview Strict reader for the FAA's single-sheet operator workbook.
 * @module services/registry/operator-worksheet
 */

import { setImmediate } from 'node:timers/promises';
import { parser, type SAXParser } from 'sax';
import { InvalidZip, openZipArchive } from './zip.js';

const MAX_ENTRY_BYTES = 32 * 1024 * 1024;
const CHUNK_BYTES = 64 * 1024;

/** No row is publishable when a workbook part or reference is incomplete. */
export class InvalidWorkbook extends Error {}

function invalid(): never {
  throw new InvalidWorkbook('Invalid FAA operator workbook.');
}

/** Chunk even a single long XML line to admit cancellation and lease renewal. */
async function parseXml(
  bytes: Buffer | undefined,
  root: string,
  signal: AbortSignal,
  handlers: (xml: SAXParser) => void,
): Promise<void> {
  if (!bytes) invalid();
  const xml = parser(true, { strictEntities: true, maxTagDepth: 64 });
  handlers(xml);
  const open = xml.onopentag;
  xml.onopentag = (tag) => {
    if (xml.tags.length === 1 && tag.name !== root) invalid();
    open?.call(xml, tag);
  };
  xml.onerror = invalid;
  xml.ondoctype = invalid;
  xml.onsgmldeclaration = invalid;
  const decoder = new TextDecoder('utf-8', { fatal: true });
  for (let start = 0; start < bytes.length; start += CHUNK_BYTES) {
    await setImmediate();
    signal.throwIfAborted();
    let chunk: string;
    try {
      chunk = decoder.decode(bytes.subarray(start, start + CHUNK_BYTES), {
        stream: start + CHUNK_BYTES < bytes.length,
      });
    } catch (error) {
      if (!(error instanceof TypeError)) throw error;
      invalid();
    }
    xml.write(chunk);
  }
  xml.close();
}

function cellValue(type: string, text: string | undefined, strings: string[]): string | undefined {
  if (type === 's') {
    if (!text || !/^\d+$/.test(text)) invalid();
    return strings[Number(text)] ?? invalid();
  }
  if (type === 'inlineStr' || type === 'str') return text ?? invalid();
  if (type !== 'n') invalid();
  if (text === undefined) return;
  // Excel stores doubles with up to 17 digits. Only numeric cells take this path.
  if (!/^[+-]?\d+(?:\.\d*)?(?:[eE][+-]?\d+)?$/.test(text) || !Number.isFinite(Number(text)))
    invalid();
  return String(Number(text));
}

/** Consume rows provisionally. Discard the entire result on any XML, ZIP, or reference error. */
export async function readOperatorWorksheet(
  bytes: Buffer,
  signal: AbortSignal,
  onRow: (cells: (string | undefined)[]) => void,
): Promise<void> {
  const archive = openZipArchive(bytes);
  const part = (name: string) => archive.readVerifiedEntry(`xl/${name}`, MAX_ENTRY_BYTES);
  let sheetId: string | undefined;
  await parseXml(part('workbook.xml'), 'workbook', signal, (xml) => {
    xml.onopentag = ({ name, attributes }) => {
      if (name !== 'sheet') return;
      if (sheetId || !attributes['r:id']) invalid();
      sheetId = attributes['r:id'];
    };
  });
  let sheetFound = false;
  let hasStrings = false;
  await parseXml(part('_rels/workbook.xml.rels'), 'Relationships', signal, (xml) => {
    xml.onopentag = ({ name, attributes }) => {
      if (name !== 'Relationship') return;
      const { Id, Type, Target } = attributes;
      if (Type?.endsWith('/worksheet')) {
        if (sheetFound || !Id || Id !== sheetId || Target !== 'worksheets/sheet1.xml') invalid();
        sheetFound = true;
      } else if (Type?.endsWith('/sharedStrings')) {
        if (hasStrings || Target !== 'sharedStrings.xml') invalid();
        hasStrings = true;
      }
    };
  });
  if (!sheetFound) invalid();

  const strings: string[] = [];
  let expectedStrings: string | undefined;
  let expectedUses: string | undefined;
  let text: string | undefined;
  if (hasStrings) {
    await parseXml(part('sharedStrings.xml'), 'sst', signal, (xml) => {
      xml.onopentag = ({ name, attributes }) => {
        if (name === 'sst') {
          expectedStrings = attributes.uniqueCount;
          expectedUses = attributes.count;
        } else if (name === 'si') {
          if (xml.tags.length !== 2) invalid();
          text = undefined;
        } else if (name === 't') {
          const parent = xml.tags.at(-2)?.name;
          if (parent !== 'si' && parent !== 'r') invalid();
          text ??= '';
        }
      };
      xml.ontext = (chunk) => {
        if (xml.tag?.name === 't') text = (text ?? '') + chunk;
      };
      xml.oncdata = xml.ontext;
      xml.onclosetag = (name) => {
        if (name === 'si') strings.push(text ?? invalid());
      };
    });
    if (expectedStrings !== undefined && Number(expectedStrings) !== strings.length) invalid();
  }

  let uses = 0;
  let row = 0;
  let column = -1;
  let cells: (string | undefined)[] = [];
  let type = '';
  let lastRow: number | undefined;
  let seenData = false;
  await parseXml(part('worksheets/sheet1.xml'), 'worksheet', signal, (xml) => {
    xml.onopentag = ({ name, attributes }) => {
      const parent = xml.tags.at(-2)?.name;
      if (name === 'dimension') {
        const end = attributes.ref?.split(':').at(-1);
        lastRow = Number(end?.match(/^[A-Z]{1,3}(\d+)$/)?.[1]);
      } else if (name === 'sheetData') {
        if (seenData || parent !== 'worksheet') invalid();
        seenData = true;
      } else if (name === 'row') {
        row++;
        if (parent !== 'sheetData' || attributes.r !== String(row)) invalid();
        cells = [];
        column = -1;
      } else if (name === 'c') {
        const ref = attributes.r?.match(/^([A-Z]{1,3})([1-9]\d*)$/);
        if (parent !== 'row' || !ref?.[1] || ref[2] !== String(row)) invalid();
        let next = 0;
        for (const char of ref[1]) next = next * 26 + char.charCodeAt(0) - 64;
        if (next > 16384 || next - 1 <= column) invalid();
        column = next - 1;
        type = attributes.t ?? 'n';
        text = undefined;
      } else if (name === 'v') {
        if (parent !== 'c' || text !== undefined || type === 'inlineStr') invalid();
        text = '';
      } else if (name === 'is') {
        if (parent !== 'c' || type !== 'inlineStr' || text !== undefined) invalid();
      } else if (name === 't' && type === 'inlineStr') {
        if (parent !== 'is' && parent !== 'r') invalid();
        text ??= '';
      } else if (name === 'f' || parent === 'v' || parent === 'c') invalid();
    };
    xml.ontext = (chunk) => {
      if (xml.tag?.name === 'v' || (xml.tag?.name === 't' && type === 'inlineStr')) {
        text = (text ?? '') + chunk;
      }
    };
    xml.oncdata = xml.ontext;
    xml.onclosetag = (name) => {
      if (name === 'c') {
        if (type === 's') uses++;
        cells[column] = cellValue(type, text, strings);
      }
      if (name === 'row') onRow(cells);
    };
  });
  if (!seenData || (lastRow !== undefined && lastRow !== row)) invalid();
  // Some writers repeat uniqueCount in count even when cells reuse a string.
  if (
    expectedUses !== undefined &&
    expectedUses !== expectedStrings &&
    Number(expectedUses) !== uses
  )
    invalid();
}

/** Errors confined to decoding the untrusted ZIP and its XML parts. */
export function invalidWorkbook(error: unknown): boolean {
  if (error instanceof InvalidWorkbook || error instanceof InvalidZip) return true;
  return (
    error instanceof Error &&
    'code' in error &&
    [
      'ERR_OUT_OF_RANGE',
      'ERR_BUFFER_OUT_OF_BOUNDS',
      'ERR_BUFFER_TOO_LARGE',
      'Z_DATA_ERROR',
      'Z_BUF_ERROR',
    ].includes(String(error.code))
  );
}
