/**
 * @fileoverview Match NTSB aviation cases to one registration mark and its FAA assignments.
 * @module services/ntsb/aviation-cases
 */

import { z } from '@cyanheads/mcp-ts-core';
import { normalizeNNumber } from '@/services/registry/normalize.js';
import { type CancellationRecord, compact } from '@/services/registry/types.js';

const text = z
  .string()
  .trim()
  .nullish()
  .transform((value) => value || undefined);
const aircraftNumber = z.number().int().positive().nullish();
const aviationCases = z.object({
  data: z.array(
    z.object({
      ntsbNumber: text,
      eventType: text,
      eventDate: text,
      eventCity: text,
      eventStateOrRegion: text,
      highestInjuryLevel: text,
      aircrafts: z.array(
        z.object({
          aircraftRegistrationNumber: text,
          aircraftNumber,
          aircraftSerialNumber: text,
          aircraftMake: text,
          aircraftModel: text,
          aircraftAmateurBuilt: z.boolean().nullish(),
          aircraftAccidents: z.array(z.object({ damageLevel: text })).nullish(),
        }),
      ),
      narratives: z.array(z.object({ aircraftNumber, probableCause: text })).nullish(),
    }),
  ),
});

/** Public fields only. Injury severity applies to the case, damage to the matched aircraft. */
export interface AviationEvent {
  airframe: 'current' | 'earlier' | 'unknown';
  city?: string;
  damage?: string;
  eventDate?: string;
  eventType?: string;
  highestInjury?: string;
  make?: string;
  model?: string;
  ntsbNumber?: string;
  probableCause?: string;
  state?: string;
}

/** Private matching evidence from a single FAA snapshot, with privacy gates already applied. */
export interface Assignments {
  active: Pick<CancellationRecord, 'serialNumber' | 'make' | 'model'> | undefined;
  cancellations: CancellationRecord[] | undefined;
  nNumber: string;
  redact: boolean;
}

// Historical serial fields include the mark itself and truncated "NOT GIVE".
const NO_SERIAL = /^(?:0+|X+|UNK(?:NOWN)?|NOTGIVEN?|NOTAVAILABLE|NA|NONE|NIL|UNKN|UNAVAILABLE)?$/;

function matchSerial(raw: string | undefined, { active, cancellations, nNumber }: Assignments) {
  const serial = raw?.toUpperCase();
  if (
    !serial ||
    normalizeNNumber(serial) === nNumber ||
    NO_SERIAL.test(serial.replace(/[^A-Z0-9]/g, ''))
  )
    return;
  const current = active?.serialNumber?.toUpperCase() === serial;
  const earlier = cancellations?.filter((row) => row.serialNumber?.toUpperCase() === serial);
  // Serials are not globally unique. A mark can return to the same airframe, too.
  if (earlier?.length) {
    if (current || earlier.length !== 1) return;
    return { airframe: 'earlier', assignment: earlier[0] } as const;
  }
  if (!current) return;
  return { airframe: 'current', assignment: active } as const;
}

/** Ambiguous evidence is unusable even when the first row looks complete. */
function uniqueMatch<T extends object>(
  rows: T[] | null | undefined,
  matches: (row: T) => boolean,
): T | undefined {
  if (!rows) return;
  let match: T | undefined;
  for (const row of rows) {
    if (!matches(row)) continue;
    if (match) return;
    match = row;
  }
  return match;
}

/** Never report an empty search on a malformed or unrelated response. */
export function parseAviationCases(
  payload: unknown,
  assignments: Assignments,
): AviationEvent[] | undefined {
  const parsed = aviationCases.safeParse(payload);
  if (!parsed.success) return;
  const events: AviationEvent[] = [];
  for (const event of parsed.data.data) {
    const plane = uniqueMatch(
      event.aircrafts,
      ({ aircraftRegistrationNumber }) =>
        aircraftRegistrationNumber !== undefined &&
        normalizeNNumber(aircraftRegistrationNumber) === assignments.nNumber,
    );
    if (!plane) return;
    const match = matchSerial(plane.aircraftSerialNumber, assignments);
    const showIdentity =
      !assignments.redact ||
      (plane.aircraftAmateurBuilt === false && match?.assignment?.make && match.assignment.model);
    const number = plane.aircraftNumber;
    const narrative =
      number != null && uniqueMatch(event.aircrafts, (a) => a.aircraftNumber === number)
        ? uniqueMatch(
            event.narratives,
            (n) => n.aircraftNumber === number && n.probableCause !== undefined,
          )
        : undefined;
    const accident = uniqueMatch(plane.aircraftAccidents, (a) => a.damageLevel !== undefined);
    const row = compact<AviationEvent>({
      ntsbNumber: event.ntsbNumber,
      eventType: event.eventType,
      eventDate: event.eventDate,
      city: event.eventCity,
      state: event.eventStateOrRegion,
      highestInjury: event.highestInjuryLevel,
      make: showIdentity ? plane.aircraftMake : undefined,
      model: showIdentity ? plane.aircraftModel : undefined,
      damage: accident?.damageLevel,
      probableCause: narrative?.probableCause,
      airframe: match?.airframe ?? 'unknown',
    });
    if (Object.keys(row).length === 1) return;
    events.push(row);
  }
  return events;
}
