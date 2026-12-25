/**
 * @fileoverview FAA dictionary decoder coverage.
 * @module tests/services/decode.test
 */
import { describe, expect, it } from 'vitest';
import {
  AIRCRAFT_TYPE_CODE_LIST,
  decodeApprovedOperations,
  decodeDocumentType,
  decodeStatusCode,
  decodeTypeAircraft,
  decodeWeightClass,
  isValidStatusCode,
  NON_VALID_STATUS_CODES,
  nonValidStatusNotice,
  STATUS_CODE,
} from '@/services/registry/decode.js';

describe('aircraft type code list', () => {
  /** FAA ardata.pdf (rev. 2025-05-08), MASTER/ACFTREF "Type Aircraft", in code order. */
  const faaTypes = [
    ['1', 'Glider'],
    ['2', 'Balloon'],
    ['3', 'Blimp/Dirigible'],
    ['4', 'Fixed-wing single-engine'],
    ['5', 'Fixed-wing multi-engine'],
    ['6', 'Rotorcraft'],
    ['7', 'Weight-shift-control'],
    ['8', 'Powered Parachute'],
    ['9', 'Gyroplane'],
    ['H', 'Hybrid Lift'],
    ['O', 'Other'],
  ] as const;

  it('names every code with its label in code order', () => {
    expect(AIRCRAFT_TYPE_CODE_LIST).toBe(
      faaTypes.map(([code, label]) => `${code} ${label}`).join(', '),
    );
  });

  it.each(faaTypes)('lists the label the decoder returns for %s', (code, label) => {
    expect(decodeTypeAircraft(code)).toBe(label);
    expect(AIRCRAFT_TYPE_CODE_LIST).toContain(`${code} ${label}`);
  });
});

describe('approved operations decoder', () => {
  it('decodes multiple Standard operations and preserves unknown fragments', () => {
    expect(decodeApprovedOperations('1', 'NU?')).toEqual([
      { code: 'N', label: 'Normal' },
      { code: 'U', label: 'Utility' },
      { code: '?' },
    ]);
  });

  it('uses the Experimental table for the same digits that occur under Multiple', () => {
    expect(decodeApprovedOperations('4', '1318')).toEqual([
      { code: '1', label: 'Research and Development' },
      { code: '3', label: 'Exhibition' },
      { code: '1', label: 'Research and Development' },
      { code: '8' },
    ]);
  });

  it('keeps significant spaces when reading Multiple positions', () => {
    expect(decodeApprovedOperations('6', ' 31')).toEqual([
      { code: '3', label: 'Restricted' },
      { code: '1', label: 'Agriculture and Pest Control' },
    ]);
    expect(decodeApprovedOperations('6', '1 3')).toEqual([
      { code: '1', label: 'Standard' },
      { code: '3', label: 'Aerial Advertising' },
    ]);
  });

  it('leaves codes unlabeled for an unknown class and omits blank operations', () => {
    expect(decodeApprovedOperations('Z', 'N')).toEqual([{ code: 'N' }]);
    expect(decodeApprovedOperations('4', ' ')).toBeUndefined();
    expect(decodeApprovedOperations('4', undefined)).toBeUndefined();
  });
});

describe('status decoder compatibility', () => {
  it.each([
    ['1', 'Triennial Aircraft Registration form returned by the Post Office as undeliverable'],
    ['2', 'N-Number assigned but not yet registered'],
    ['3', 'N-Number assigned as a Non Type Certificated aircraft but not yet registered'],
    ['4', 'N-Number assigned as import but not yet registered'],
    ['5', 'Reserved N-Number'],
    ['6', 'Administratively canceled'],
    ['7', 'Sale reported'],
    [
      '8',
      'Second attempt mailing a Triennial Aircraft Registration form to the owner with no response',
    ],
    ['9', 'Certificate of Registration revoked'],
    ['10', 'N-Number assigned, not registered, pending cancellation'],
    [
      '11',
      'N-Number assigned as Non Type Certificated (Amateur), not registered, pending cancellation',
    ],
    ['12', 'N-Number assigned as import, not registered, pending cancellation'],
    ['13', 'Registration Expired'],
    ['14', 'First Notice for Re-Registration/Renewal'],
    ['15', 'Second Notice for Re-Registration/Renewal'],
    ['16', 'Registration Expired – Pending Cancellation'],
    ['17', 'Sale Reported – Pending Cancellation'],
    ['18', 'Sale Reported – Canceled'],
    ['19', 'Registration Pending – Pending Cancellation'],
    ['20', 'Registration Pending – Canceled'],
    ['21', 'Revoked – Pending Cancellation'],
    ['22', 'Revoked – Canceled'],
    ['23', 'Expired Dealer (Pending Cancellation)'],
    ['24', 'Third Notice for Re-Registration/Renewal'],
    ['25', 'First Notice for Registration Renewal'],
    ['26', 'Second Notice for Registration Renewal'],
    ['27', 'Registration Expired'],
    ['28', 'Third Notice for Registration Renewal'],
    ['29', 'Registration Expired – Pending Cancellation'],
  ])('decodes FAA numeric status %s', (code, label) => {
    expect(decodeStatusCode(` ${code} `)).toBe(label);
  });
  it('normalizes letter codes and preserves unknown and absent labels', () => {
    expect(decodeStatusCode(' v ')).toBe('Valid registration');
    for (const code of ['', ' ', 'B', 'C', '30', null, undefined]) {
      expect(decodeStatusCode(code)).toBeUndefined();
    }
  });
});

describe('weight decoder', () => {
  it.each([
    ['CLASS 1', 'Maximum gross takeoff weight up to 12,499 lb'],
    ['CLASS 2', 'Maximum gross takeoff weight 12,500–19,999 lb'],
    ['CLASS 3', 'Maximum gross takeoff weight 20,000 lb and over'],
    ['CLASS 4', 'Maximum gross takeoff weight: UAV up to 55 lb'],
  ])('decodes %s after normalization', (code, label) => {
    expect(decodeWeightClass(` ${code.toLowerCase()} `)).toBe(label);
  });

  it('omits labels for unknown, blank and absent classes', () => {
    for (const value of ['CLASS 5', 'ODD CLASS', '', ' ', null, undefined]) {
      expect(decodeWeightClass(value)).toBeUndefined();
    }
  });
});

describe('status code partition and non-valid status notice (#58)', () => {
  const noticeCodes = [
    '2',
    '3',
    '4',
    '5',
    '6',
    '7',
    '9',
    '10',
    '11',
    '12',
    '13',
    '16',
    '17',
    '18',
    '19',
    '20',
    '21',
    '22',
    '23',
    '27',
    '29',
    'D',
    'E',
    'R',
    'W',
    'Z',
  ] as const;
  const noNoticeCodes = [
    'V',
    'M',
    'T',
    'N',
    'A',
    'S',
    'X',
    '1',
    '8',
    '14',
    '15',
    '24',
    '25',
    '26',
    '28',
  ] as const;

  it('partitions all 41 STATUS_CODE entries into 26 notice codes and 15 no-notice codes with zero overlap', () => {
    const allCodes = Object.keys(STATUS_CODE);
    expect(allCodes).toHaveLength(41);
    expect(NON_VALID_STATUS_CODES.size).toBe(26);
    expect(noticeCodes).toHaveLength(26);
    expect(noNoticeCodes).toHaveLength(15);

    const noticeSet = new Set<string>(noticeCodes);
    const noNoticeSet = new Set<string>(noNoticeCodes);
    expect([...NON_VALID_STATUS_CODES].sort()).toEqual([...noticeSet].sort());
    for (const code of noticeSet) expect(noNoticeSet.has(code)).toBe(false);
    expect([...noticeSet, ...noNoticeSet].sort()).toEqual([...allCodes].sort());
  });

  it.each(noticeCodes)('emits exact notice for non-valid status code %s', (code) => {
    const label = decodeStatusCode(code);
    expect(label).toBeDefined();
    expect(nonValidStatusNotice(` ${code.toLowerCase()} `)).toBe(
      `The FAA's status for this mark is ${label} (${code}), not a valid registration.`,
    );
    expect(isValidStatusCode(` ${code.toLowerCase()} `)).toBe(true);
  });

  it.each(noNoticeCodes)('emits no notice for valid/notice status code %s', (code) => {
    expect(nonValidStatusNotice(code)).toBeUndefined();
    expect(isValidStatusCode(code)).toBe(true);
  });

  it('rejects unknown, blank, and prototype-property keys in isValidStatusCode and nonValidStatusNotice', () => {
    for (const code of ['', ' ', 'B', 'C', '30', 'toString', 'constructor', null, undefined]) {
      expect(isValidStatusCode(code)).toBe(false);
      expect(nonValidStatusNotice(code)).toBeUndefined();
    }
  });
});

describe('document type decoder (#62)', () => {
  it.each([
    ['BOS', 'Evidence of Ownership'],
    ['S/A', 'Security Conveyance'],
    ['REL', 'Lien Release'],
    ['DIS', 'Disclaimer'],
    ['CSC', 'Evidence of Ownership with Lien'],
    ['CRT', 'Court Documents'],
    ['REP', 'Repossession'],
  ])('decodes FAA DOC-TYPE %s', (code, label) => {
    expect(decodeDocumentType(` ${code.toLowerCase()} `)).toBe(label);
  });

  it('omits labels for unknown, blank, and absent document types', () => {
    for (const value of ['UNKNOWN', 'ZZZ', '', ' ', 'constructor', null, undefined]) {
      expect(decodeDocumentType(value)).toBeUndefined();
    }
  });
});
