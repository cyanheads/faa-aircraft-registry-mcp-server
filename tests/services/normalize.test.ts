/**
 * @fileoverview Normalization tables for the shared N-number canonicalizer and the
 * aircraft-type exact filter. Every N-number entry point (lookup, status, the
 * registration resource) runs `normalizeNNumber` then `isValidNNumber`, so the
 * accepted and rejected forms are tabled here once; tool tests prove the wiring.
 * @module tests/services/normalize.test
 */

import { describe, expect, it } from 'vitest';
import {
  isValidNNumber,
  normalizeExactFilter,
  normalizeNNumber,
} from '@/services/registry/normalize.js';

describe('normalizeNNumber', () => {
  it.each([
    ['N12345', '12345'],
    ['n12345', '12345'],
    ['12345', '12345'],
    [' N172SP ', '172SP'],
    ['N 917 PJ', '917PJ'],
    ['n\t917pj', '917PJ'],
  ])('keeps the canonical form of %j as %j', (input, canonical) => {
    expect(normalizeNNumber(input)).toBe(canonical);
    expect(isValidNNumber(normalizeNNumber(input))).toBe(true);
  });

  it.each([
    ['N-917PJ', '917PJ'],
    ['n-917pj', '917PJ'],
    ['N - 917PJ', '917PJ'],
    [' N-12345 ', '12345'],
    ['N-1', '1'],
  ])('drops one hyphen after the leading N in %j', (input, canonical) => {
    expect(normalizeNNumber(input)).toBe(canonical);
    expect(isValidNNumber(normalizeNNumber(input))).toBe(true);
  });

  it.each([
    'N-',
    '-917PJ',
    'N--917',
    'N917-PJ',
    '917-PJ',
    'N-0123',
    'NN-917',
    'N–917PJ',
    'N‑917PJ',
    'BANANA',
  ])('still rejects %j', (input) => {
    expect(isValidNNumber(normalizeNNumber(input))).toBe(false);
  });
});

describe('aircraftType exact filter', () => {
  it.each([
    ['6', '6'],
    [' h ', 'H'],
    ['o', 'O'],
  ])('normalizes %j to %j', (input, code) => {
    expect(normalizeExactFilter(input, 'aircraftType')).toBe(code);
  });

  it.each(['Rotorcraft', 'helicopter', '0', '99'])(
    'rejects %j with a message naming every code and label',
    (input) => {
      expect(() => normalizeExactFilter(input, 'aircraftType')).toThrowError(
        expect.objectContaining({
          message:
            'Invalid aircraftType. Expected one FAA aircraft type code: 1 Glider, 2 Balloon, 3 Blimp/Dirigible, 4 Fixed-wing single-engine, 5 Fixed-wing multi-engine, 6 Rotorcraft, 7 Weight-shift-control, 8 Powered Parachute, 9 Gyroplane, H Hybrid Lift, O Other.',
          data: { reason: 'invalid_aircraft_type' },
        }),
      );
    },
  );
});
