/**
 * @fileoverview Fetch and validate the FAA's weekly Part 135 operator workbook.
 * @module services/registry/part135-workbook
 */

import { McpError } from '@cyanheads/mcp-ts-core/errors';
import { fetchWithTimeout, logger, requestContextService } from '@cyanheads/mcp-ts-core/utils';
import { cleanField, isValidNNumber, normalizeNNumber } from './normalize.js';
import { InvalidWorkbook, invalidWorkbook, readOperatorWorksheet } from './operator-worksheet.js';
import { compact, type Part135Listing } from './types.js';

const WORKBOOK_URL =
  'https://www.faa.gov/about/officeorg/headquartersoffices/avs/faa-certificated-aircraft-operators-legal-part-135-holders.xlsx';
const HEADERS = ['CFR', 'CHDO', 'DSGN', 'Name', 'Aircraft M/M/S', 'Registration No.', 'Serial No.'];
const MAX_INPUT_BYTES = 8 * 1024 * 1024;
const EXCLUSIVE_USE = ' Exclusive Use';

type ListingRow = Part135Listing & { nNumber: string };

/** Require the complete HTTP date to round-trip, including valid day and month. */
function sourceDate(header: string | null): string | undefined {
  if (!header) return;
  const date = new Date(header);
  if (Number.isFinite(date.getTime()) && date.toUTCString() === header) {
    return date.toISOString().slice(0, 10);
  }
  return;
}

async function parseRows(bytes: Buffer, signal: AbortSignal): Promise<ListingRow[] | undefined> {
  const rows: ListingRow[] = [];
  let columns: number[] | undefined;
  await readOperatorWorksheet(bytes, signal, (row) => {
    const cells = row.map(cleanField);
    if (!cells.some(Boolean)) return;
    if (!columns) {
      columns = HEADERS.map((name) => cells.indexOf(name));
      if (columns.some((col) => col < 0 || cells.lastIndexOf(cells[col]) !== col)) {
        throw new InvalidWorkbook('Missing or duplicate operator column.');
      }
      return;
    }
    const [
      cfrPart,
      districtOffice,
      certificateDesignator,
      holderName,
      listedModel,
      mark,
      listedSerialNumber,
    ] = columns.map((col) => cells[col]);
    if (!mark) return;
    if (!cfrPart) throw new InvalidWorkbook('Missing operating rule.');
    if (!cfrPart.split('/').some((part) => part.trim() === '135')) return;
    const qualified = mark.endsWith(EXCLUSIVE_USE);
    const nNumber = normalizeNNumber(qualified ? mark.slice(0, -EXCLUSIVE_USE.length) : mark);
    if (!isValidNNumber(nNumber)) return;
    if (!certificateDesignator) throw new InvalidWorkbook('Missing certificate designator.');
    rows.push(
      compact<ListingRow>({
        nNumber,
        cfrPart,
        districtOffice,
        certificateDesignator,
        holderName,
        listedModel,
        listedSerialNumber,
        qualifier: qualified ? EXCLUSIVE_USE.trim() : undefined,
      }),
    );
  });
  return rows.length ? rows : undefined;
}

/** Complete parsing before the wipe. A failed optional download never publishes partial coverage. */
export async function loadPart135Workbook(
  signal: AbortSignal,
  userAgent: string,
): Promise<{ rows: ListingRow[]; asOf: string | undefined } | undefined> {
  const context = requestContextService.createRequestContext({
    operation: 'downloadPart135Workbook',
  });
  try {
    const response = await fetchWithTimeout(WORKBOOK_URL, 15_000, context, {
      signal,
      headers: { 'User-Agent': userAgent },
    });
    if (response.status !== 200 || !response.body) {
      await response.body?.cancel();
      return;
    }
    // A buffered ZIP permits bounded random access even when shared strings follow the sheet.
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.byteLength;
      if (size > MAX_INPUT_BYTES) return;
      chunks.push(chunk);
    }
    const rows = await parseRows(Buffer.concat(chunks), signal);
    if (rows) return { rows, asOf: sourceDate(response.headers.get('last-modified')) };
  } catch (error) {
    signal.throwIfAborted();
    if (!(error instanceof McpError) && !invalidWorkbook(error)) throw error;
  }
  logger.warning(
    'FAA Part 135 workbook unavailable or invalid. Omitting charter listings.',
    context,
  );
  return;
}
