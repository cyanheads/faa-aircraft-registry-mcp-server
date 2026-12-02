/**
 * @fileoverview Linear-time check for `normalizeCancelDate`, which runs the
 * cancel-date grammar over caller-sized `cancelDateFrom` / `cancelDateTo` text.
 * CPU time of this thread, least of several measurements, with the 5k baseline
 * re-timed beside each larger size; the input doubles from 5k to 320k characters
 * and each size is checked before the next is built.
 * @module tests/services/cancel-date-timing.test
 */

import { McpError } from '@cyanheads/mcp-ts-core/errors';
import { describe, expect, it } from 'vitest';
import { normalizeCancelDate } from '@/services/registry/registry-search.js';

const cpuMs = () => {
  const { user, system } = process.threadCpuUsage();
  return (user + system) / 1000;
};

/** Least per-call CPU ms; a small input runs in a batch so its time is above the timer's resolution. */
const leastPerCall = (run: () => void) => {
  let batch = 1;
  for (;;) {
    const start = cpuMs();
    for (let i = 0; i < batch; i++) run();
    if (cpuMs() - start >= 2 || batch >= 4096) break;
    batch *= 4;
  }
  let least = Number.POSITIVE_INFINITY;
  for (let r = 0; r < 3; r++) {
    const start = cpuMs();
    for (let i = 0; i < batch; i++) run();
    least = Math.min(least, (cpuMs() - start) / batch);
  }
  return least;
};

/** The normalized bound, `blank` when unset, or the reason of the expected rejection. */
const outcome = (input: string): string => {
  try {
    return normalizeCancelDate(input, 'cancelDateFrom') ?? 'blank';
  } catch (error) {
    if (error instanceof McpError && error.data?.reason === 'invalid_date') return 'invalid_date';
    throw error;
  }
};

/** A whitespace run after one calendar date of each branch of the date grammar. */
const afterDate = (date: string) => (n: number) => `${date}${' '.repeat(n)}x`;

describe('normalizeCancelDate scan cost', () => {
  const base = 5_000;

  it.each([
    [
      'one long line ending in a break',
      (n: number) => `${'§1 x'.repeat(n / 4)}\ny`,
      'invalid_date',
    ],
    ['breaks throughout', (n: number) => '  \r\n'.repeat(n / 4), 'blank'],
    [
      'breaks throughout, then a letter',
      (n: number) => `${'  \r\n'.repeat(n / 4)}x`,
      'invalid_date',
    ],
    ['a space run, then a letter', (n: number) => `${' '.repeat(n)}x`, 'invalid_date'],
    [
      'spaces on both sides of a date, then a letter',
      (n: number) => `${' '.repeat(n / 2)}2024-02-29${' '.repeat(n / 2)}x`,
      'invalid_date',
    ],
    [
      'a date padded with breaks',
      (n: number) => `2024-02-29${'  \r\n'.repeat(n / 4)}`,
      '2024-02-29',
    ],
    ['a 31-day-month date, then spaces and a letter', afterDate('2024-01-31'), 'invalid_date'],
    ['a 30-day-month date, then spaces and a letter', afterDate('2024-04-30'), 'invalid_date'],
    ['a February 1–28 date, then spaces and a letter', afterDate('2023-02-28'), 'invalid_date'],
    ['a leap-year February 29, then spaces and a letter', afterDate('2024-02-29'), 'invalid_date'],
    [
      'a leap-century February 29, then spaces and a letter',
      afterDate('2000-02-29'),
      'invalid_date',
    ],
    ['a digit run', (n: number) => '1'.repeat(n), 'invalid_date'],
    ['repeated dates', (n: number) => '2024-01-01'.repeat(n / 10), 'invalid_date'],
  ] as const)('scans %s in linear time', { timeout: 0 }, (_, make, expected) => {
    const small = make(base);
    expect(outcome(small)).toBe(expected);
    for (let size = base * 2; size <= base * 64; size *= 2) {
      const input = make(size);
      expect(outcome(input), `${size} characters`).toBe(expected);
      let growth = Number.POSITIVE_INFINITY;
      let perCall = Number.POSITIVE_INFINITY;
      for (let pair = 0; pair < 3; pair++) {
        const baseline = leastPerCall(() => outcome(small));
        const large = leastPerCall(() => outcome(input));
        perCall = Math.min(perCall, large);
        growth = Math.min(growth, large / baseline);
      }
      expect(growth, `${size} characters`).toBeLessThan((size / base) * 4);
      expect(perCall, `${size} characters, CPU ms`).toBeLessThan(size / 1000);
    }
  });
});
