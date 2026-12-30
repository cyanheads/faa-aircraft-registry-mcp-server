/**
 * @fileoverview Opt-in NTSB aviation search. Only the canonical mark leaves the registry.
 * @module services/ntsb/ntsb-service
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError, serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import { httpErrorFromResponse, withRetry } from '@cyanheads/mcp-ts-core/utils';
import { displayNNumber } from '@/services/registry/normalize.js';
import { type Assignments, type AviationEvent, parseAviationCases } from './aviation-cases.js';

const ENDPOINT = 'https://api.ntsb.gov/public/api/Aviation/v1/GetAviationCasesFiltered/';
const COVERAGE =
  'NTSB events cover only this mark. Check other marks separately. Damage may go unreported.';
const UNUSABLE = 'NTSB returned unusable aviation case data. Event history is unknown.';

async function fetchCases(url: URL, apiKey: string, signal: AbortSignal) {
  let response: Response;
  try {
    // Never forward the subscription header to a redirect target.
    response = await fetch(url, {
      headers: { 'Ocp-Apim-Subscription-Key': apiKey, 'Accept-Encoding': 'identity' },
      redirect: 'manual',
      signal,
    });
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof Error && error.name === 'AbortError') throw error;
    // Fetch errors can quote header values. Keep them out of retry logs.
    throw serviceUnavailable('NTSB request failed.');
  }
  if (response.status === 204) return { data: [] };
  if (response.status !== 200) {
    await response.body?.cancel();
    throw await httpErrorFromResponse(response, { captureBody: false, service: 'NTSB' });
  }
  try {
    const body: unknown = await response.json();
    return body;
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof Error && error.name === 'AbortError') throw error;
    if (error instanceof SyntaxError) return;
    throw serviceUnavailable('NTSB response interrupted.');
  }
}

/** Unavailable events leave FAA data usable. Caller cancellation still ends the request. */
export async function lookupAviationCases(
  assignments: Assignments,
  apiKey: string | undefined,
  ctx: Context,
): Promise<{ accidents?: AviationEvent[]; ntsbNotice: string }> {
  ctx.signal.throwIfAborted();
  if (!apiKey)
    return { ntsbNotice: 'NTSB lookup unavailable. The operator must configure NTSB_API_KEY.' };
  const url = new URL(ENDPOINT);
  url.searchParams.set('aircraftRegistrationNumber', displayNNumber(assignments.nNumber));
  let payload: unknown;
  try {
    payload = await withRetry(({ signal }) => fetchCases(url, apiKey, signal), {
      operation: 'NTSB aviation cases',
      context: ctx,
      signal: ctx.signal,
      deadlineMs: 15_000,
      maxRetries: 1,
    });
  } catch (error) {
    ctx.signal.throwIfAborted();
    if (!(error instanceof McpError)) throw error;
    const status = error.data?.status;
    if (status === 401 || status === 403)
      return { ntsbNotice: 'NTSB denied access. Ask the operator to check NTSB_API_KEY.' };
    if (error.code === JsonRpcErrorCode.Timeout)
      return { ntsbNotice: 'NTSB lookup timed out. Retry later.' };
    const detail = typeof status === 'number' ? ` (HTTP ${status})` : '';
    return { ntsbNotice: `NTSB lookup failed${detail}. Event history is unknown. Retry later.` };
  }
  ctx.signal.throwIfAborted();
  const accidents = parseAviationCases(payload, assignments);
  return accidents ? { accidents, ntsbNotice: COVERAGE } : { ntsbNotice: UNUSABLE };
}
