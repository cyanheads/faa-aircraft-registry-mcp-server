---
name: faa-aircraft-registry-guide
description: Use the faa_* tools to resolve aircraft models, engine codes, kit builders, or serial numbers to US civil aircraft registrations, run grouped counts, interpret status, pending N-number changes, recent filings and cancellation history, trace an airframe across marks, or check Part 135 listings and NTSB events.
license: Apache-2.0
metadata:
  author: "cyanheads"
  version: "1.3"
---

## Scope

Use the FAA civil registry for registration records, aircraft and engine type references, cancellation history, and recently filed ownership/lien documents (rolling ~1-month `DOCINDEX.txt` window). Report a named owner as the registered owner in the snapshot. The registry cannot establish beneficial ownership, clear title, or live flight eligibility.

## Identifiers

- Take the aircraft model-series `code` from `faa_search_aircraft_types` (or `manufacturerModelCode` from a registration) and pass it to `faa_get_aircraft_type` for reference specs or to `faa_search_registrations` as an exact model filter. `aircraftType` classifies the kind of aircraft; the six-digit hex `modeSCode` is the ICAO 24-bit address.
- Discover five-digit engine codes with `faa_search_engine_types` (required `model` substring, optional `make` prefix sliced to 10 chars; strips spaces/punctuation and folds `O` to `0` on both sides; sorted by `activeRegistrations` descending) or read `engineManufacturerModelCode` from a lookup or search row, then pass it as a string to `faa_search_registrations`; leading zeros count. On a registration, `engineType` reflects `MASTER` and can differ from `ENGINE.txt`'s reference type.
- Take the N-number to `faa_lookup_registration` or `faa_get_registration_status`. `recordType: "active"` means the mark is in the active registry file (`MASTER`), which also holds pending, sold, expired, revoked, and unregistered marks — always check `status` and any non-valid status notice. Check `pendingNNumberChange` on active records and report `typeReservation` (`CE` means the change expired).
- Use `kitManufacturer` (30-character prefix with apostrophe fallback) to find amateur-built kit aircraft rather than `makeModel`, which lists individual builders. `status` accepts any of the 41 FAA status codes (`1`–`29` or `A, D, E, M, N, R, S, T, V, W, X, Z`); `airworthinessClass` accepts `1`–`9`; year bounds are inclusive and never match blank or `0`.
- Keep `serialNumber` exact as a string (leading zeros, punctuation, internal spaces significant). Typographic dashes, curly apostrophes, and non-breaking spaces fold to ASCII on exact filters. Pair a serial with a 5-character `manufacturerModelCode` in `faa_search_cancellations` to keep every series across re-registrations.

## Gates

- Check `dataAsOf` and any notice before making a current-state claim. With a stale or undated snapshot, qualify freshness. If the mirror returns `mirror_loading` or unavailable, retry as directed or report that the registry could not be checked.
- Treat `unknown` as absence from the queried snapshot, not proof that a mark was never issued or is available. When `faa_search_registrations` with `modeSCode` returns 0 matches, the notice names the N-number a US address encodes (`encodedNNumber`) — check it with `faa_get_registration_status`.
- Treat `recentDocuments` on `faa_get_registration_status` as a rolling ~1-month `DOCINDEX.txt` filing window (present across all four `recordType`s when indexed; omitted when unindexed), never a title history: a filing may already have been acted on, `[]` does not mean clear title, `S/A` or `CSC` does not prove a lien remains outstanding, and `REL` does not name which lien it released.
- When owner search is disabled, use non-owner identifiers. A withheld or blank owner field provides no evidence of ownership. Withheld builder names matching the personal name of a current or former registrant, and models naming one (plus repeated kit aliases) can prevent `makeModel` or `kitManufacturer` matches — use `manufacturerModelCode` or `serialNumber` when available.

## Workflows

### Find registrations, engines, or grouped counts

Start with `faa_search_aircraft_types` for aircraft codes or `faa_search_engine_types` for five-digit engine codes (if a `make` filter misses, check the notice's available makes). Make/model queries require every term to match a token prefix, match intra-term join/split designators (`PA-28`/`PA28`), and match single adjacent-pair joins (`SR 22` → `SR22`, `de Havilland` → `DEHAVILLAND`) within a shared 20-variant budget; two joins (`SR 22 T`) stay out of scope. Boolean operators, wildcards, and quotes do not act as syntax; owner-name search matches whole tokens.

For fleet or cancellation breakdowns, pass `groupBy` (1–2 distinct dimensions) to `faa_search_registrations` or `faa_search_cancellations` instead of paging rows. Groups sort by `count` descending then dimensions ascending with blank/zero values merged and sorted last; read `groupCount` alongside `totalCount`. When fetching rows, `limit` defaults to 25 and allows up to 1,000 (a full 1,000-row registration page is ~850 KB combined); keep `limit` small unless bulk rows are needed. Follow `nextOffset` with identical filters, and restart if `dataAsOf` changes mid-paging.

### Trace a registration mark through reassignment

Call `faa_get_registration_status` and inspect `recordType`, `status`, `pendingNNumberChange`, `cancellations`, and `recentDocuments`. Active records and reservations can coexist with older cancellations; a cancellation's `status` describes that historical row, not the cause of cancellation. For an active mark, call `faa_lookup_registration` and compare `serialNumber` and `manufacturerModelCode` against `cancellations` before attributing prior rows to the same airframe.

### Check charter listings and accident history

Use `faa_get_registration_status` for the mark. Compare each Part 135 `listedSerialNumber` with the serial from `faa_lookup_registration`. Serials can have different prefixes, marks can change hands, and several certificates can list one aircraft. Quote `part135ListAsOf` separately from `dataAsOf`. If the list is missing or empty, refer charter questions to the local Flight Standards District Office.

For accidents or incidents, `includeAccidents: true` sends the normalized mark to NTSB when the operator has enabled access. Separate `current` serial matches from `earlier` and `unknown` events. A cancellation date alone cannot identify the aircraft. A missing `accidents` field means the check did not complete or was never requested. An empty array covers only this mark. Check earlier marks separately and avoid inferring a damage-free history.

### Trace an airframe across marks

Start from `serialNumber` and `manufacturerModelCode` (from `faa_lookup_registration` or a cancellation row) and call `faa_search_cancellations` with the serial and the 5-character model prefix to cover every series. Treat matches as candidates and corroborate them because serials repeat across builders and DEREG manufacture years often disagree with `MASTER`. Pass a row's `nNumber` to `faa_get_registration_status` for current state. `exportCountry` compares up to 18 characters (if zero matches return with no stored prefix match, use the notice's suggested FAA spellings); rows without an export country or cancel date never match those filters.
