/**
 * @fileoverview NTSB case interpretation across mark reassignments and sparse legacy records.
 * @module tests/services/ntsb.test
 */

import { describe, expect, it } from 'vitest';
import { type Assignments, parseAviationCases } from '@/services/ntsb/aviation-cases.js';

const records: Assignments = {
  nNumber: '18HB',
  active: { serialNumber: '30912', make: 'CESSNA', model: '180' },
  cancellations: [
    { serialNumber: '0634', make: 'ROBINSON', model: 'R44', cancelDate: '2010-01-01' },
  ],
  redact: true,
};

const plane = {
  aircraftRegistrationNumber: 'N18HB',
  aircraftNumber: 2,
  aircraftSerialNumber: '0634',
  aircraftAmateurBuilt: false,
  aircraftMake: 'Robinson',
  aircraftModel: 'R44',
};

describe('NTSB airframe evidence', () => {
  it('keeps unknown serials separate from earlier assignments and never infers from dates', () => {
    const cases = [
      {
        ntsbNumber: 'ATL87LA151',
        eventDate: '1987-01-01',
        aircrafts: [{ ...plane, aircraftSerialNumber: 'EA 230' }],
      },
      { ntsbNumber: 'MIA08FA044', aircrafts: [plane] },
      {
        eventDate: '1984-02-01',
        aircrafts: [{ aircraftRegistrationNumber: '18HB', aircraftSerialNumber: ' 30912 ' }],
      },
    ];
    expect(parseAviationCases({ data: cases }, records)).toEqual([
      { ntsbNumber: 'ATL87LA151', eventDate: '1987-01-01', airframe: 'unknown' },
      { ntsbNumber: 'MIA08FA044', make: 'Robinson', model: 'R44', airframe: 'earlier' },
      { eventDate: '1984-02-01', airframe: 'current' },
    ]);
  });

  it.each([
    undefined,
    null,
    '',
    '  ',
    'n – 18hb',
    '18HB',
    'N18HB',
    'UNK',
    'UNKNOWN',
    'NOT GIVE',
    'N/A',
    'None',
    '0000',
    'X',
    '--',
  ])('does not assign a placeholder serial %j even if FAA repeats it', (serial) => {
    const payload = {
      data: [{ eventType: 'Incident', aircrafts: [{ ...plane, aircraftSerialNumber: serial }] }],
    };
    expect(
      parseAviationCases(payload, { ...records, active: { serialNumber: serial ?? 'UNKNOWN' } }),
    ).toEqual([{ eventType: 'Incident', airframe: 'unknown' }]);
  });

  it('withholds attribution on simultaneous MASTER/DEREG and duplicate cancellation matches', () => {
    const payload = { data: [{ eventType: 'Incident', aircrafts: [plane] }] };
    for (const options of [
      { active: { serialNumber: '0634' } },
      { cancellations: [{ serialNumber: '0634' }, { serialNumber: '0634' }] },
    ]) {
      expect(parseAviationCases(payload, { ...records, ...options })).toEqual([
        { eventType: 'Incident', airframe: 'unknown' },
      ]);
    }
  });

  it.each([undefined, null, true])(
    'does not expose a potential builder when amateur-built is %j',
    (aircraftAmateurBuilt) => {
      const payload = {
        data: [{ eventType: 'Accident', aircrafts: [{ ...plane, aircraftAmateurBuilt }] }],
      };
      expect(parseAviationCases(payload, records)).toEqual([
        { eventType: 'Accident', airframe: 'earlier' },
      ]);
      expect(parseAviationCases(payload, { ...records, redact: false })).toEqual([
        { eventType: 'Accident', airframe: 'earlier', make: 'Robinson', model: 'R44' },
      ]);
    },
  );

  it('does not borrow narratives from aircraft one or assume missing numbers match', () => {
    const other = { aircraftNumber: 1, aircraftRegistrationNumber: 'N952DB' };
    const narratives = [
      { aircraftNumber: 1, probableCause: 'OTHER' },
      { probableCause: 'UNNUMBERED' },
    ];
    const data = [
      { eventType: 'Accident', aircrafts: [other, plane], narratives },
      { eventType: 'Accident', aircrafts: [other, { ...plane, aircraftNumber: 1 }], narratives },
      { eventType: 'Accident', aircrafts: [{ ...plane, aircraftNumber: null }], narratives },
    ];
    expect(parseAviationCases({ data }, { ...records, cancellations: undefined })).toEqual([
      { eventType: 'Accident', airframe: 'unknown' },
      { eventType: 'Accident', airframe: 'unknown' },
      { eventType: 'Accident', airframe: 'unknown' },
    ]);
  });

  it.each([
    null,
    {},
    { data: null },
    { data: [{}] },
    { data: [{ aircrafts: [] }] },
    { data: [{ aircrafts: [{ aircraftRegistrationNumber: 'N99' }] }] },
    { data: [{ aircrafts: [plane, plane] }] },
    { data: [{ aircrafts: [plane] }, { aircrafts: [] }] },
  ])('refuses unusable or partially unrelated data %j', (input) => {
    expect(parseAviationCases(input, records)).toBeUndefined();
  });
});
