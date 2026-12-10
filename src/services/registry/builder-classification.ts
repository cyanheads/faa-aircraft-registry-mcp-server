/** @fileoverview Attribute aircraft builder and model words to same-code registrants. */

import type { CsvRow } from './csv.js';
import { cleanField } from './normalize.js';

/** Classification written to the lease generation after ingest completes. */
export const CLASSIFICATION_RULE = 4;

/** Evidence accumulated across MASTER and DEREG for one aircraft-reference code. */
export interface BuilderClassification {
  builderCertCode: string | undefined;
  manufacturerMatch?: 'owner' | 'organization';
  mfr: string | undefined;
  model: string | undefined;
  modelNamesRegistrant?: true;
  modelSharesPrivateBuilderWords?: true;
}

const OTHER_NAME_HEADERS = Array.from({ length: 5 }, (_, index) => {
  const i = index + 1;
  return [`OTHER NAMES(${i})`, `OTHER-NAMES(${i})`, `OTHER NAMES ${i}`, `OTHER-NAMES-${i}`];
});
const ORGANIZATION_TYPES = new Set(['3', '5', '7', '8']);
const CONTAINMENT_TYPES = new Set(['1', '2', '4', '9']);
const NAME_SUFFIXES = new Set(['JR', 'SR', 'II', 'III', 'IV']);
const COMPANY_SUFFIXES = new Set(['INC', 'CO', 'CORP', 'LLC', 'LTD', 'COMPANY', 'CORPORATION']);
const INITIAL = /^[A-Z]$/;

/** Read the first present spelling of each FAA co-owner column. */
export function* coOwnerNames(row: CsvRow): Generator<string> {
  for (const headers of OTHER_NAME_HEADERS) {
    const header = headers.find((key) => key in row);
    const name = header === undefined ? undefined : cleanField(row[header]);
    if (name !== undefined) yield name;
  }
}

interface NameWords {
  company: boolean;
  core: readonly string[];
  coreKey: string;
  key: string;
}

/** A name's word sets ignore order. Core words exclude initials and generational suffixes. */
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

function namesPerson(builder: NameWords, person: NameWords, containment: boolean): boolean {
  if (
    builder.key === person.key ||
    (builder.core.length >= 2 && builder.coreKey === person.coreKey)
  ) {
    return true;
  }
  if (!containment) return false;
  const [small, large] =
    builder.core.length <= person.core.length
      ? [builder.core, person.core]
      : [person.core, builder.core];
  return small.length >= 2 && small.every((word) => large.includes(word));
}

function recordBuilderMatch(
  ref: BuilderClassification,
  whole: NameWords,
  parts: readonly NameWords[],
  owner: NameWords,
  masterPrimary: boolean,
  containment: boolean,
  model: readonly string[],
): void {
  const eligible = (part: NameWords) => masterPrimary || !whole.company || !part.company;
  const wholeMatches = eligible(whole) && namesPerson(whole, owner, containment);
  const matchedParts = parts.filter(
    (part) => eligible(part) && namesPerson(part, owner, containment),
  );
  if (!wholeMatches && matchedParts.length === 0) return;
  ref.manufacturerMatch = 'owner';
  if (ref.modelSharesPrivateBuilderWords) return;

  const attributed = new Set(matchedParts.flatMap((part) => part.core));
  // Preserve whole-name evidence when the split leaves shared owner words unattributed.
  const useWhole =
    wholeMatches &&
    (matchedParts.length === 0 ||
      whole.core.some((word) => owner.core.includes(word) && !attributed.has(word)));
  if (model.some((word) => (useWhole ? whole.core.includes(word) : attributed.has(word)))) {
    ref.modelSharesPrivateBuilderWords = true;
  }
}

/** Record same-code builder and model evidence from one MASTER or DEREG row. */
export function classifyRegistrantNames(
  ref: BuilderClassification,
  row: CsvRow,
  master: boolean,
): void {
  if (ref.builderCertCode !== '1' && ref.builderCertCode !== '2') return;
  const type = master ? cleanField(row['TYPE REGISTRANT'] ?? row['TYPE-REGISTRANT']) : undefined;
  const organization = type !== undefined && ORGANIZATION_TYPES.has(type);
  const containment = type !== undefined && CONTAINMENT_TYPES.has(type);
  const primary = nameWords(row.NAME);
  // An exact whole-name MASTER organization match still wins. Otherwise, keep
  // collecting evidence after an owner match until the model's overlap is settled.
  const assessBuilder =
    ref.manufacturerMatch !== 'organization' &&
    (organization || ref.manufacturerMatch !== 'owner' || !ref.modelSharesPrivateBuilderWords);
  const builder = assessBuilder ? ref.mfr : undefined;
  const whole = nameWords(builder);
  if (organization && primary && primary.key === whole?.key) {
    ref.manufacturerMatch = 'organization';
  }
  const model = ref.modelNamesRegistrant ? [] : (nameWords(ref.model)?.core ?? []);
  const pieces =
    builder && whole && ref.manufacturerMatch !== 'organization'
      ? builder.split(/[/&+]/).flatMap((piece) => nameWords(piece) ?? [])
      : [];
  const parts = pieces.length > 1 ? pieces : [];
  const observe = (
    owner: NameWords,
    masterPrimary: boolean,
    allowContainment: boolean,
    modelIdentity: boolean,
  ) => {
    if (
      modelIdentity &&
      owner.core.length >= 2 &&
      owner.core.every((word) => model.includes(word))
    ) {
      ref.modelNamesRegistrant = true;
    }
    if (whole && ref.manufacturerMatch !== 'organization') {
      recordBuilderMatch(ref, whole, parts, owner, masterPrimary, allowContainment, model);
    }
  };
  if (primary && !organization) observe(primary, master, containment, !master || containment);
  for (const coOwner of coOwnerNames(row)) {
    const owner = nameWords(coOwner);
    if (owner) observe(owner, false, false, true);
  }
}

/** Full model identity evidence is independent of the manufacturer decision. */
export function modelWithheld(ref: BuilderClassification): boolean {
  return (
    ref.modelNamesRegistrant === true ||
    (ref.manufacturerMatch === 'owner' && ref.modelSharesPrivateBuilderWords === true)
  );
}
