# faa-aircraft-registry-mcp-server — Design

The US civil aircraft registry as an offline lookup server. Decode an N-number to its
aircraft, make/model, engine, pending N-number change, and registered owner; search or group
registrations by owner, type, status, kit manufacturer, or state; search or group cancellations
by serial, model code, export country, or date; search aircraft and engine reference tables;
and resolve active-file, deregistered, and reserved status with recent ownership/lien filings —
all from the FAA's public-domain Releasable Aircraft Database, indexed on disk as SQLite + FTS5.
FAA queries work offline. The mirror can also hold weekly Part 135 listings. An optional live NTSB lookup adds accidents and incidents for a mark.

---

## MCP Surface

### Tools

| Name | Description | Key Inputs | Annotations |
|:-----|:------------|:-----------|:------------|
| `faa_lookup_registration` | The 80% tool. Decode one N-number from the active registry file (`MASTER`) to its full pre-joined record — aircraft make/model, engine (`MASTER` `TYPE ENGINE` with `ENGINE`/`ACFTREF` fallback), year, registrant state, registered owner, airworthiness, registration status, and optional `pendingNNumberChange`. One call resolves the MASTER → ACFTREF → ENGINE join and decodes all coded fields. Emits a notice for non-valid FAA statuses; registrant state is returned in both redaction modes, while the rest of the owner block appears only when unredacted. | `nNumber` (string, "N12345", "N-12345" or "12345") | `readOnlyHint: true`, `openWorldHint: false` |
| `faa_search_registrations` | Search or group (`groupBy`, 1–2 distinct dimensions) records in the active registry file (`MASTER`) by exact serial, manufacturer/model code or engine code, make/model prefixes, kit manufacturer prefix, state, aircraft type, airworthiness class, status, manufacture-year range, Mode S code, or owner when unredacted. Filters are AND-combined; hidden manufacturer names, models, and repeated kit aliases cannot drive matches. Summaries carry serials, model and engine codes, airworthiness class, kit fields, and N-numbers. An unmatched Mode S search also names the N-number a US address encodes and returns it as `encodedNNumber`. | `ownerName?`, `makeModel?`, `kitManufacturer?`, `manufacturerModelCode?`, `engineManufacturerModelCode?`, `serialNumber?`, `state?`, `aircraftType?`, `airworthinessClass?`, `status?`, `yearManufacturedMin?`, `yearManufacturedMax?`, `modeSCode?`, `groupBy?`, `limit?`, `offset?` | `readOnlyHint: true`, `openWorldHint: false` |
| `faa_search_cancellations` | Search or group (`groupBy`, 1–2 distinct dimensions) DEREG cancellation rows by exact serial, manufacturer/model code (5 characters match every series, 6–7 exactly), export-country prefix (18-char FAA width, with spelling suggestions on miss), or cancel-date range, to trace an airframe across the N-numbers it has carried. Filters are AND-combined, blank is unset, at least one is required. Rows come newest cancel date first with undated rows last, then N-number, then ingestion order. Make and model follow the status tool's gates; no owner name or address is returned or matched. | `serialNumber?`, `manufacturerModelCode?`, `exportCountry?`, `cancelDateFrom?`, `cancelDateTo?`, `groupBy?`, `limit?`, `offset?` | `readOnlyHint: true`, `openWorldHint: false` |
| `faa_search_aircraft_types` | Search the aircraft reference table by manufacturer/model name, category, or aircraft type to discover manufacturer-model codes and browse specs. Fills the discovery gap before `faa_get_aircraft_type`. | `query?`, `aircraftType?`, `category?`, `limit?`, `offset?` | `readOnlyHint: true`, `openWorldHint: false` |
| `faa_get_aircraft_type` | Decode a 6–7-character manufacturer/model/series code to aircraft specs — make, model, category, aircraft type, engine type, engine count, seats, weight class, cruise speed, type-certificate data. | `code` (6–7-char alphanumeric) | `readOnlyHint: true`, `openWorldHint: false` |
| `faa_search_engine_types` | Search the engine reference table (`ENGINE.txt`) by required model substring and optional manufacturer prefix (sliced to 10 characters), stripping spaces/punctuation and folding `O` to `0` on both sides, to discover five-digit engine codes, rated horsepower/thrust, and active US registration counts ordered by `activeRegistrations DESC, code ASC`. | `model`, `make?`, `limit?`, `offset?` | `readOnlyHint: true`, `openWorldHint: false` |
| `faa_get_registration_status` | Resolve which FAA file holds a mark in MASTER → RESERVED → DEREG order (`recordType`), with non-valid status notices and `pendingNNumberChange` on active records, available cancellation history, and optional `recentDocuments` (rolling ~1-month `DOCINDEX.txt` window across all four `recordType`s). A cancellation's status describes its historical row. Includes indexed Part 135 listings and optional live NTSB events. | `nNumber` (string, "N12345", "N-12345" or "12345"), `includeAccidents?` (boolean) | `readOnlyHint: true`, `openWorldHint: true` |

All seven tools are read-only. Only the status tool can contact a live source.

### Tool error contracts

Declared inline per tool as `errors: [{ reason, code, when, recovery }]` so `ctx.fail(reason, …)`
is type-checked and capable clients preview failures via `tools/list`. Baseline codes
(`InternalError`, `ServiceUnavailable`, `Timeout`, `ValidationError`, `SerializationError`)
bubble without declaring — the cold-index case below is one shared `ServiceUnavailable` raised
in the service layer, common to every tool.

| Tool | reason | code | when | recovery |
|:-----|:-------|:-----|:-----|:---------|
| `faa_lookup_registration` | `not_found` | `NotFound` | N-number normalized and valid but no active MASTER record | Call `faa_get_registration_status` to check if it is deregistered or reserved, or `faa_search_registrations` to find the right N-number. |
| `faa_lookup_registration` | `invalid_n_number` | `ValidationError` | N-number fails domain validation after normalization | Provide a valid US N-number (1–5 chars after an optional "N" or "N-": leading digit 1–9, then digits, optionally one or two trailing letters; I and O unused). Example: N172SP. |
| `faa_lookup_registration` | `owner_redacted` | *(not an error — `ownerRedacted: true` flag on success)* | — | — |
| `faa_search_registrations` | `owner_search_disabled` | `ValidationError` | `ownerName` supplied while `FAA_REDACT_OWNER_PII` is on | Drop ownerName; search by makeModel, kitManufacturer, manufacturerModelCode, engineManufacturerModelCode, serialNumber, state, aircraftType, airworthinessClass, status, yearManufacturedMin, yearManufacturedMax, or modeSCode. |
| `faa_search_registrations` | `no_filters` | `ValidationError` | No search filter supplied | Provide makeModel, kitManufacturer, manufacturerModelCode, engineManufacturerModelCode, serialNumber, state, aircraftType, airworthinessClass, status, yearManufacturedMin, yearManufacturedMax, or modeSCode (ownerName when PII is unredacted). |
| `faa_search_registrations` | `invalid_code` | `ValidationError` | manufacturerModelCode is malformed | Discover a 6–7-character alphanumeric code with `faa_search_aircraft_types`. |
| `faa_search_registrations` | `invalid_engine_code` | `ValidationError` | engineManufacturerModelCode is not five digits | Use `faa_search_engine_types` to discover a five-digit code, or take it from `faa_lookup_registration` or a search result, not an engine model name. |
| `faa_search_registrations` | `invalid_airworthiness_class` | `ValidationError` | airworthinessClass is not one digit from 1 to 9 | Provide 1 Standard through 9 Light Sport. |
| `faa_search_registrations` | `invalid_status` | `ValidationError` | status is not one of the 41 known FAA status codes | Provide one FAA status code from 1–29 or A, D, E, M, N, R, S, T, V, W, X, Z. |
| `faa_search_registrations` | `invalid_year_range` | `ValidationError` | yearManufacturedMin is later than yearManufacturedMax | Set the minimum no later than the maximum, or pass only one bound. |
| `faa_search_registrations` | `invalid_group_by` | `ValidationError` | groupBy contains duplicate dimensions | Pass 1 or 2 distinct dimensions from state, status, aircraftType, airworthinessClass, yearManufactured, manufacturerModelCode, or engineManufacturerModelCode. |
| `faa_search_cancellations` | `no_filters` | `ValidationError` | No search filter supplied | Provide at least one of serialNumber, manufacturerModelCode, exportCountry, cancelDateFrom, or cancelDateTo. |
| `faa_search_cancellations` | `invalid_code` | `ValidationError` | manufacturerModelCode is not 5 or 6–7 alphanumeric characters | Pass the first five characters of a code to match every series, or a 6–7-character code from `faa_search_aircraft_types` to match one exactly. |
| `faa_search_cancellations` | `invalid_date` | `ValidationError` | cancelDateFrom or cancelDateTo is not a calendar date written as YYYY-MM-DD | Pass each bound as a calendar date in YYYY-MM-DD form, such as 2019-07-04, or leave it blank. |
| `faa_search_cancellations` | `invalid_date_range` | `ValidationError` | cancelDateFrom is later than cancelDateTo | Set cancelDateFrom on or before cancelDateTo, or pass only one bound. |
| `faa_search_cancellations` | `invalid_group_by` | `ValidationError` | groupBy contains duplicate dimensions | Pass 1 or 2 distinct dimensions from exportCountry, cancelYear, status, airworthinessClass, yearManufactured, or manufacturerModelCode. |
| `faa_search_aircraft_types` | `no_filters` | `ValidationError` | No search filter supplied | Provide a query, aircraftType, or category to search the reference table. |
| `faa_get_aircraft_type` | `not_found` | `NotFound` | 6–7-char code well-formed but absent from ACFTREF | Use `faa_search_aircraft_types` to discover valid manufacturer-model codes by name. |
| `faa_get_aircraft_type` | `invalid_code` | `ValidationError` | Code fails domain validation — not 6–7 uppercase alphanumeric characters | Use `faa_search_aircraft_types` to discover valid manufacturer-model codes by name. |
| `faa_search_engine_types` | `invalid_model` | `ValidationError` | model contains no ASCII letters or digits | Provide an engine model containing at least one ASCII letter or digit, such as "IO-520", "O-320", or "CFM56". |
| `faa_get_registration_status` | `invalid_n_number` | `ValidationError` | N-number fails domain validation after normalization | Provide a valid US N-number (see `faa_lookup_registration` above). |
| `faa_get_registration_status` | *(otherwise none — `recordType: 'unknown'` is a valid success)* | — | — | — |
| All seven tools and registration resource | `mirror_loading` | `ServiceUnavailable` (retryable) | The replacement generation has not completed | Retry after the refresh completes; rerun mirror:refresh if the rebuild was interrupted. |

Exact search filters normalize trim/case in the service: `state` is two ASCII letters (including
territories and military postal codes), `modeSCode` is six hex characters, `aircraftType` is
one code from 1 Glider, 2 Balloon, 3 Blimp/Dirigible, 4 Fixed-wing single-engine, 5 Fixed-wing
multi-engine, 6 Rotorcraft, 7 Weight-shift-control, 8 Powered Parachute, 9 Gyroplane, H Hybrid
Lift, O Other, `category` is 1–3, `engineManufacturerModelCode` is five digits (leading zeros
significant), `airworthinessClass` is one digit from 1 to 9, and `status` is one of the 41 FAA
status codes (`1`–`29` or `A, D, E, M, N, R, S, T, V, W, X, Z`). Malformed nonblank values raise
`ValidationError` with `invalid_state`, `invalid_mode_s_code`, `invalid_aircraft_type`,
`invalid_category`, `invalid_engine_code`, `invalid_airworthiness_class`, or `invalid_status` and
recovery guidance; advertised string schemas remain unchanged. Blank filters are unset;
well-shaped absent values return an empty success. `yearManufacturedMin` and
`yearManufacturedMax` are inclusive integers from 1000 to 9999; a minimum later than the maximum
raises `invalid_year_range`. Registrations with a NULL year or the FAA blank `0` never match
any year bound, including a maximum alone.
`manufacturerModelCode` trims and uppercases, reuses the 6–7-character alphanumeric code
grammar, and queries the existing `mfr_mdl_code` index exactly. A code alone is a sufficient
filter. Discover codes with `faa_search_aircraft_types`, search registrations by code, then
use `faa_lookup_registration` for details; names alone can span distinct reference codes.
`kitManufacturer` trims, folds typographic punctuation, and slices to the FAA's 30-character
`KIT MFR` width for a case-insensitive prefix range over `idx_registration_kit_mfr_nocase`;
when the prefix contains an apostrophe and no visible stored `kit_mfr` matches it under the
redaction gate, it retries with apostrophes stripped and re-sliced to 30 characters. Both
`kitManufacturer` and `kitModel` appear on `faa_search_registrations` summaries under the same
redaction gate as `faa_lookup_registration`.

Typographic punctuation — dashes (`U+2010`–`U+2015`, `U+2212`), curly apostrophes
(`U+2018`, `U+2019`), and non-breaking spaces (`U+00A0`, `U+202F`) — folds to ASCII `-`, `'`,
and ` ` on `serialNumber`, `exportCountry`, `nNumber`, `cancelDateFrom`, `cancelDateTo`,
`kitManufacturer`, and `faa_search_engine_types.make`.

`serialNumber` trims surrounding whitespace and compares exactly with NOCASE collation,
using a matching index. It preserves leading zeros, punctuation, and internal spaces; a
serial can belong to multiple manufacturers. Make/model text (`makeModel`, and `query` on
`faa_search_aircraft_types`) uses token prefixes, while owner text keeps whole-token matching as
typed, with no expansion. A make/model term with 1–4 boundaries (a separator, or a letter/digit
change) is also matched under its other join/split spellings, so `PA28` and `PA-28`, `PA-32R` and
`PA32R`, `UH-1H` and `UH1H` find the same rows. Each adjacent pair of space-separated typed terms
is also matched as a single joined prefix phrase (`SR 22` → `SR22`, `de Havilland` → `DEHAVILLAND`,
with boundary non-token characters stripped); joined pairs are not re-expanded, so two joins
(`SR 22 T`) stay out of scope. The term as typed is always one of the
alternatives, so no row the previous matching found is lost; a term with no boundary or more than
four matches as typed, and a joined digit run is never split (`PA28181` does not find
`PA-28-181`). Intra-term expansions and adjacent-pair joins share the 20-variant budget, in term
order; variants that exceed what remains are skipped, while a later term or pair that fits still
expands. In both modes a term with no letter or digit is ignored (`cessna - 172` = `cessna 172`;
owner `JOHNSON & JOHNSON` searches `JOHNSON`) and a repeated term is matched once (in make/model,
any spelling of the same designator is a repeat). Expanded spellings stay inside the
withheld-builder scope: under redaction no withheld builder name is matched through an expanded
designator or joined pair. Where only the builder name or only the model is withheld, make/model
terms must match the visible one alone; where both are, no term matches. Both searches count and
page the same visible matches.

Decision: the expansion is bounded by a variant budget rather than an input limit. Every
realistic search stays fully expanded, it bounds the added query work, and the input schema is
unchanged.

Decision: the aircraft type list in input descriptions, the `invalid_aircraft_type` message, and
both recovery hints is built from the decode table rather than restated, so the advertised text
cannot drift from the decoder. Accepted input is unchanged: a label such as "Rotorcraft" is invalid.

`faa_search_cancellations` filters normalize in the service. `serialNumber` is exact, trimmed, and
NOCASE like the registration search. `manufacturerModelCode` trims and uppercases; five
characters (manufacturer + model) match every series, six or seven match one code exactly.
`exportCountry` folds typographic punctuation, trims, and compares a case-insensitive prefix up to
the FAA's 18-character `DEREG.txt` width (`china` matches `CHINA PEOPLES REP`, `"United Arab
Emirates"` matches `UNITED ARAB EMIRAT`), run as a NOCASE range so `idx_dereg_export_country`
serves it. When a search carrying `exportCountry` returns 0 rows and no stored `export_country`
starts with the searched prefix, the notice lists up to 5 stored FAA spellings sharing a
distinctive word (ranked by overlap count descending then alphabetically), or notes FAA 18-char
abbreviations when none overlap. `cancelDateFrom` and `cancelDateTo` are
inclusive calendar dates, leap days included; a malformed or impossible one raises `invalid_date`,
`from` after `to` raises `invalid_date_range`, and an undated row never matches a bound. The input
schema advertises each bound as blank (`const: ""`) or a `format: date` string, without a calendar
pattern: a client that asserts formats still sends the blank that means unset, and a bad date fails as
the typed `invalid_date`, not a schema error. Rows order by cancel date descending with undated rows last, then
N-number, then DEREG ingestion order, so pages over an unchanged snapshot neither repeat nor skip a
row. The tool shares the status history's row projection, so every make and model gate applies to
both, and it selects and matches no owner or address column in either redaction mode. Serials repeat
across builders and DEREG manufacture years often disagree with the active record, so rows are
candidates for the caller to corroborate.

`groupBy` on `faa_search_registrations` (7 dimensions: `state`, `status`, `aircraftType`,
`airworthinessClass`, `yearManufactured`, `manufacturerModelCode`, `engineManufacturerModelCode`)
and `faa_search_cancellations` (6 dimensions: `exportCountry`, `cancelYear`, `status`,
`airworthinessClass`, `yearManufactured`, `manufacturerModelCode`) aggregates filtered matches
into paged `groups[]` with `groupCount` and `totalCount`, returning `registrations: []` or
`cancellations: []`. It requires 1 or 2 distinct dimensions (duplicates raise `invalid_group_by`)
and still requires at least one filter. `yearManufactured` merges `NULL` and `0` into the missing
bucket; `cancelYear` extracts the four-digit year from `cancel_date`. Groups order by `count DESC`
then requested dimensions ascending with blank/missing values last. When `manufacturerModelCode` is
requested, `aircraft_ref` is joined on the paged slice only under the same redaction gate as row
queries.

`faa_search_engine_types` (`src/services/registry/engine-search.ts`) scans `engine_ref` inside the
request snapshot, normalizing both query and stored strings by uppercasing, stripping all
non-ASCII-alphanumeric characters, and folding `O` to `0` (`"O-320"`, `"O 320"`, `"O320"` match
identically). `model` is a required substring (must contain ≥1 ASCII letter or digit, else
`invalid_model`); optional `make` is trimmed, folded, sliced to `ENGINE.txt`'s 10-character width
before stripping, and prefix-matched. Matched engine codes count active registrations via the
covering `registration_eng_mfr_mdl_code_idx` index (`json_each(?)`) and sort by
`activeRegistrations DESC, code ASC`. When `model` matches rows in `engine_ref` but `make` matches
none, the empty-result notice lists up to 15 available makes ordered by combined active
registrations descending then make ascending.

Non-valid status notices: `recordType` stays `'active' | 'deregistered' | 'reserved' | 'unknown'`,
naming which FAA file holds the mark (`"In the active registry file"` in markdown). Because
`MASTER` also holds pending, sold, expired, revoked, and unregistered marks, the 26 non-valid
status codes (`2`–`7`, `9`–`13`, `16`–`23`, `27`, `29`, `D`, `E`, `R`, `W`, `Z`) emit a notice on
`faa_lookup_registration` and `faa_get_registration_status` (`recordType: 'active'`).

Decision: a five-character code matches every series. A re-registered airframe usually changes
series, so matching only the full code would miss most of the cancellation rows that trace it.

Mode S decode: when a `faa_search_registrations` search carrying `modeSCode` returns
`totalCount` 0, whatever the other filters, the no-match notice gains one sentence from a pure
ICAO 24-bit decoder (`src/services/registry/mode-s.ts`). Three branches: A00001–ADF7C7 map one
to one onto N1–N99999, so the notice names the N-number, points to
`faa_get_registration_status` for its current state and cancellation history, and the result
carries `encodedNNumber`; A00000 and ADF7C8–AFFFFF lie in the US allocation but encode no
N-number; anything outside A00000–AFFFFF is not a US address. The sentence states only the
address mapping, so it holds whichever filter emptied the page.

The cold-mirror case (a never-initialized index) is a service-layer `ServiceUnavailable` with
recovery `Run the mirror:init script to build the local FAA registry index before querying.` —
there is no live API fallback, so it surfaces loudly rather than returning an empty result.

### Resources

| URI Template | Description | Pagination |
|:-------------|:------------|:-----------|
| `faa://registration/{nNumber}` | Full registration record for one N-number. Shares the domain fields from `faa_lookup_registration`; snapshot notices and dates are tool enrichment. | None (single record) |

The published `faa-aircraft-registry-guide` is served as
`skill://faa-aircraft-registry-guide/SKILL.md` through the framework's Skills extension. It
covers identifier chains, query conventions, freshness, and interpreting reassigned N-numbers.

### Prompts

None. This is a data/lookup server with no recurring multi-step interaction pattern worth templating.

---

## Overview

**What it wraps.** The FAA Releasable Aircraft Database — the entire US civil aircraft
registry, published by the FAA Civil Aviation Registry (AFS-750) as a public-domain bulk
download (`https://registry.faa.gov/database/ReleasableAircraft.zip`). The ZIP contains
comma-delimited `.txt` files. **The FAA has shipped the registration master both ways:** split
into nine parts (`MASTER-1.txt` through `MASTER-9.txt`, ~20 MB each, January 2026) and as a
single `MASTER.txt` (November 2026), so the ingestor accepts either layout. Other files: `ACFTREF.txt` (aircraft
make/model/series reference), `ENGINE.txt` (engine reference), `DEREG.txt` (deregistered
aircraft), `RESERVED.txt` (reserved N-numbers), optional `DOCINDEX.txt` (recent ownership and
lien filings; Type 1 aircraft rows only), plus `DEALER.txt` (out of scope). Refreshed daily at 11:30 PM Central.

**The shape of the work.** `MASTER` references `ACFTREF` and `ENGINE` by code; the registry
is a relational join, not a flat lookup. The server pre-joins all three into a single SQLite
index with FTS5 search columns, so a single lookup returns "2008 Cessna 172S, Lycoming
IO-360, valid registration" rather than raw codes. There is **no keyless live FAA JSON API**
— `registry.faa.gov/aircraftinquiry` is a human web portal only (verified read-only) — so the
on-disk index is not just the primary path, it is the *only* viable programmatic path. That
makes the bulk dataset the heart of the server.

**Who it's for.** Aviation journalists and OSINT researchers (jet-tracking, ownership
tracing), enthusiasts and spotters, the aviation/MRO industry, and agents resolving a tail
number or Mode S address seen in live flight data. Composes with `opensky` (live positions
keyed on registration / ICAO 24-bit Mode S address — this server is the decode step),
`ourairports` (base airport), and loosely `nhtsa-vehicle-safety` (the road-vehicle analog).

**US-only by design.** This is the FAA civil registry; other national registries are separate
and mostly not bulk-published. The `faa-` name makes the scope obvious.

---

## Requirements

- **Read-only.** Every tool sets `readOnlyHint: true`. Only `faa_get_registration_status` sets `openWorldHint: true`.
- **Offline by default.** All FAA queries hit the local SQLite + FTS5 index. The NTSB lookup requires both a configured server key and `includeAccidents: true`.
- **N-number normalization.** Accept `N12345`, `N-12345` or `12345`; uppercase, remove whitespace,
  and strip the leading `N` or `N-` before lookup (the registry stores numbers without it, and
  none contains a hyphen). `n-917pj` and `N - 917PJ` resolve like `N917PJ`; a hyphen anywhere else
  is invalid. A known-but-inactive number resolves
  to its deregistered/reserved status, never a bare not-found.
- **Relational decode.** Pre-join `MASTER → ACFTREF → ENGINE` at ingest. Decode every coded
  field at query time using the authoritative `ardata.pdf` value tables (type-registrant,
  status code, type-aircraft, type-engine, region, aircraft category, builder-cert,
  airworthiness class — see Appendix). Surface both the raw code and the decoded label so the
  agent gets human-readable values without losing the canonical code.
- **REQUIRED — env-gated owner-PII redaction, fail-safe.** The registry is releasable public
  record, but `MASTER`, `DEREG`, and `RESERVED` carry registrant **names and physical
  addresses** (DEREG carries both mailing *and* physical address blocks plus five co-owner
  names; see Appendix). The server ships a first-class redaction mode controlled by
  `FAA_REDACT_OWNER_PII`, **redacted by default** — unset, empty, or malformed resolves to
  redacted, so a deployment can never leak PII by omission. When redacted: (a) drop registrant
  name, street/physical address, and all co-owner (`otherNames`) fields from every output, and
  (b) **disable owner-name search** (reject `ownerName` on `faa_search_registrations`) —
  otherwise an agent could confirm "X owns aircraft Y" by probing the search input even with
  output hidden. Builder-identifying manufacturer and model values, and identical kit
  manufacturer and kit model aliases, are also withheld from output, matching, and ordering.
  Aircraft facts and registration status still
  flow, with `ownerRedacted: true` on every affected payload so the agent knows data was
  withheld and why. The registrant's state is not owner identity: `faa_lookup_registration` and the
  registration resource return it as a top-level `state` in both modes, the value search summaries
  already carry, while name, street, city, ZIP, county, and country stay withheld. Full owner detail requires explicitly setting `FAA_REDACT_OWNER_PII=false`
  — fine for local/self-host, never the public hosted endpoint.
- **Public-domain, no licensing blocker.** US Government work, no copyright, no
  anti-redistribution or anti-AI clause. The only consideration is the owner PII above,
  resolved by the redaction feature. The FAA's own privacy provisions (49 U.S.C. § 44114(b)
  withholding requests, the Privacy ICAO Address program) are the upstream precedent — and the
  authoritative basis cited on page 1 of `ardata.pdf`.
- **Hostable with redaction on (DECISION 2026-06-02).** The public endpoint runs at the safe
  (redacted) default and never serves names/addresses; local/self-host installs opt into full
  detail. "Treat public surfaces as fully public" is satisfied by what the endpoint actually
  returns: aircraft identity, not owner PII. Ships to npm for local use either way.
- **Truncation disclosure + pagination.** Search tools accept `limit` and `offset`. Every
  response carries `totalCount` (via `ctx.enrich.total()`) — plus `groupCount` when `groupBy` is
  supplied — so the agent never treats a partial
  result set as complete. When more matches remain, enrichment reports `truncated`, `shown`,
  `cap`, and the `nextOffset` for the next page. Every disclosed
  omission therefore has a retrieval path — the ordering is total and stable across pages
  (`registration.rowid` for registrations; for aircraft types, named manufacturers first, then withheld ones, each by model and code; for engine types, `activeRegistrations DESC, code ASC`; for cancellations, cancel date newest first with undated rows last, then N-number and ingestion order; for grouped queries, `count DESC` then requested dimensions ascending with blank/missing values last),
  so pages over an unchanged snapshot neither repeat nor skip rows. Limits default to 25 and
  clamp to 1,000 with a notice, log, and counter (a full 1,000-row registration page is roughly
  850 KB combined / ~465 KB JSON); `FAA_CLAMP_LIMITS=false` restores strict rejection.
- **Source date.** Successful tool responses carry optional `dataAsOf` from the selected MASTER
  ZIP entry's DOS calendar date. Unknown dates and dates more than seven calendar days old
  get refresh guidance, composed with search notices. The date and rows come from the same
  read snapshot; local build time is never a substitute. The registration resource keeps its
  domain JSON without tool enrichment.
- **No DataCanvas.** This is a decode/search surface (find-the-record-then-drill-in over
  categorical metadata), not an analytical row set an agent would run SQL over. It fails the
  "earns its keep on shape, not size" gate. Inline results only.

---

## Services

| Service | Wraps | Used By |
|:--------|:------|:--------|
| `registry-service` | The on-disk SQLite + FTS5 index built from the FAA Releasable Aircraft Database (`MASTER` or `MASTER-1`…`MASTER-9`, `ACFTREF`, `ENGINE`, `DEREG`, `RESERVED`, and optional `DOCINDEX`). Built via the framework `MirrorService` (`defineMirror` + `sqliteMirrorStore`). The default rebuild also indexes the weekly Part 135 workbook. Owns query, join, decode, and PII redaction. | All 7 tools, the resource |
| NTSB Aviation API | Accidents and incidents for the normalized mark, fetched only on request after the FAA read transaction closes. | `faa_get_registration_status` |

The local mirror remains authoritative for registration. An NTSB outage leaves the FAA result available and adds a notice. The server propagates caller cancellation.

### Backend choice — MirrorService (SQLite + FTS5)

The corpus sits squarely in the embedded-SQLite tier the `MirrorService` targets (10⁴–10⁷
rows): ~300k active `MASTER` rows, ~90k `ACFTREF`, ~5k `ENGINE`, several-hundred-thousand
`DEREG`, plus `RESERVED`. That rules out a pure in-memory index (too large to hold comfortably
and to rebuild per process) and is far below the external-store threshold. SQLite + FTS5 gives
the relational join (`MASTER`→`ACFTREF`→`ENGINE`), full-text owner/make-model search, and
indexed exact lookups (N-number, Mode S code, mfr-model code, serial, engine code, airworthiness class, year, and the cancellation filters) in one embedded file with zero
runtime services. `bun:sqlite` is built into the Bun runtime (the Docker base and dev
runtime). Node uses the production dependency `better-sqlite3`, whose cross-platform
N-API prebuilts are retained in the cleaned MCPB. The mirror is unavailable on Cloudflare Workers (no
SQLite / no persistent FS) — this server targets stdio + Node/Bun HTTP, not Workers.

### Ingest strategy — initialized out-of-band, refreshed daily

The dataset is one ~1M-row corpus that changes daily but is queried far more than it changes.

- **Build the index out-of-band, never on server startup.** A `mirror:init` CLI script
  downloads `ReleasableAircraft.zip`, parses the `.txt` files (MASTER, single or in nine parts,
  + ACFTREF + ENGINE + DEREG + RESERVED + optional DOCINDEX), pre-joins, and writes the SQLite
  file. During the `MASTER` join, `engine_type_code` takes `MASTER` `TYPE ENGINE` (falling back
  to `ENGINE` then `ACFTREF` only when blank; `'0'` preserved — so a registration's `engineType`
  can differ from the engine reference table's type), and `aircraft_type_code` takes `MASTER`
  `TYPE AIRCRAFT` (falling back to `ACFTREF`). When `DOCINDEX.txt` is present, only Type 1
  (aircraft) rows are ingested using `COLLATERAL` as the N-number (`PARTY` is never stored or
  returned) and `registry_doc_index` is stamped with the lease generation. The index is
  created by running the bundled mirror CLI with `mirror:init` before the first query.
  The Docker image provides a writable `.mirror` directory. Use `docker exec` in the
  running container or run the CLI in a one-shot container with the same volume. An
  interrupted initial build restarts with a new generation. Both writer CLIs pass SIGINT and
  SIGTERM to the sync runner. The ingester yields between batches outside its SQLite transactions
  so the runner can record the interruption and release the lease before exit.
- **Refresh on a daily schedule.** Register `mirror:refresh` on a cron via `schedulerService`
  inside `setup()` (gated to HTTP transport so stdio operators run it out-of-band), aligned to
  the FAA's 11:30 PM Central re-release. A refresh rebuilds from the latest ZIP; a
  rebuild is unavailable to readers until successful completion. An interrupted rebuild
  remains unavailable until recovery; the scheduler skips a refresh while another sync owns the lease.
- **Validate archive names before rebuilding.** Require ACFTREF, ENGINE, DEREG and RESERVED
  plus all nine numbered MASTER parts when any numbered part appears; otherwise require
  a single MASTER.txt. Match basenames case-insensitively and reject unexpected numbered parts.
  This metadata-only preflight preserves the last-good tables on manifest rejection without
  inflating entries. A loading marker commits with the wipe; generation ownership fences raw
  auxiliary writes as well as the framework's pages. Successful terminal sync publication
  clears the marker and publishes the source date. Lazy inflation and bounded transactions remain.
- **Read one SQLite snapshot per request.** The loading marker, completion state, row count,
  source date, and all result queries share one synchronous read transaction. Loading raises
  retryable `mirror_loading`; cold and empty mirrors retain their distinct `ServiceUnavailable`
  diagnostics. No read can combine readiness from one generation with rows from another.
- **Manufacturer and model classification.** Rebuilds classify non-type-certificated and light-sport
  (builder certification 1/2) manufacturer names and models against primary and co-owner records
  from MASTER and DEREG. Names compare
  as word sets: uppercase, split on non-alphanumeric characters; the core words drop
  single-letter initials and JR/SR/II/III/IV. The whole builder name and each part split on
  `/`, `&` and `+` are tested, and a name is withheld when a part has the same words, or the same
  two or more core words, as a DEREG name, a MASTER co-owner name, or a MASTER registrant outside
  types 3/5/7/8 on that aircraft code, or shares two or more core words with a MASTER registrant of
  type 1/2/4/9 on that code with one core set containing the other. A MASTER corporate,
  government, LLC or non-citizen-corporate registrant (types 3/5/7/8) with the same words as the
  whole builder name preserves the public manufacturer name. A builder name whose last word is
  `INC`, `CO`, `CORP`, `LLC`, `LTD`, `COMPANY` or `CORPORATION` names a company: DEREG and co-owner
  names, which carry no registrant type, do not withhold it, though they still count against the
  non-company parts of such a name (a part split on `/`, `&` or `+`). Each MASTER or DEREG row is
  compared only with the builder name of the code it references.
  When a builder name is withheld, a model sharing a core word with any matched builder part is
  withheld too. A whole-name match that cannot be fully attributed to those parts retains
  whole-name overlap protection. This allows a model sharing only an unmatched kit brand to
  stay public. Independently, a model holding every core word (two or more) of a MASTER type
  1/2/4/9 registrant, co-owner, or DEREG name on that code is withheld, even if the builder is
  public. A kit model repeating a withheld model is withheld. A different one stays public.
  Each rebuild ends by writing the classification record: the rule number it classified by
  (`CLASSIFICATION_RULE`, bumped with any change to what classification withholds or publishes)
  and the lease generation, under the lease fence after the last classification write. Under
  redaction, builder-certification 1/2 names and models are public only while that record names the
  running release's rule and the generation being served, checked in the same read transaction as
  the rows. With no record, another rule, or another generation, they are withheld until this
  release completes a refresh. Type-certificated names and models are not classified and
  are unaffected.

  Decision: stored classification is trusted only while `registry_classification` is current. The
  migration runner never lowers a stored version, so an older release's refresh rewrites
  `manufacturer_redacted` and `registry_generation` under its own rule while the index stays at the
  newer store version; the record, which older releases never write, is what tells the reader whose
  classification it is reading.

  Decision: untyped names do not withhold a company builder name. A DEREG or co-owner name carries
  no registrant type, so a company that deregistered one of its own aircraft would otherwise be
  withheld as if it were a person.

The `Dockerfile` pre-creates the writable `.mirror` data directory owned by the runtime user
and copies `dist/` into the image, including the compiled lifecycle commands
(`mirror:init`, `mirror:refresh`, `mirror:verify`) and their shared bootstrap under `dist/cli/`.
The npm package and MCPB ship the same compiled modules with relative imports, so the CLI
shares the server's registry implementation without source files or runtime path aliases.

### Index schema (mirror store)

One primary table plus the two reference tables, joined at ingest into a denormalized
registration row for fast single-call lookup, with FTS5 over the searchable text columns.

- **`registration`** (from `MASTER`, pre-joined with decoded `ACFTREF`/`ENGINE` labels):
  `n_number` (PK, normalized, no leading N), `serial_number`, `mfr_mdl_code`, `eng_mfr_mdl_code`,
  `make`, `model`, `aircraft_type_code`, `engine_type_code`, `engine_make`, `engine_model`,
  `year_mfr`, `type_registrant_code`, `owner_name`, `street`, `street2`, `city`, `state`,
  `zip`, `region_code`, `county`, `country`, `last_action_date`, `cert_issue_date`,
  `airworthiness_class_code`, `approved_operations_raw`, `status_code`, `mode_s_code_octal`,
  `mode_s_code_hex`, `fractional_owner`, `airworthiness_date`, `other_names` (JSON array, 1–5),
  `expiration_date`, `unique_id`, `kit_mfr`, `kit_model`.
  - **FTS5 columns:** `owner_name`, `make`, `model`, `other_names`, `city`.
  - **Indexes:** `n_number` (unique), `mode_s_code_hex`, `mfr_mdl_code`, `state`,
    `aircraft_type_code`, `serial_number COLLATE NOCASE`, `eng_mfr_mdl_code`,
    `airworthiness_class_code`, `year_mfr`, `status_code`, and `idx_registration_kit_mfr_nocase`
    (`kit_mfr COLLATE NOCASE`). The declarative entries (`eng_mfr_mdl_code`,
    `airworthiness_class_code`, `year_mfr`, `status_code`) and store v7's
    `idx_registration_kit_mfr_nocase` build on first open after upgrade without a rebuild.
- **`aircraft_ref`** (from `ACFTREF`): `code` (PK, 6–7-char), `mfr`, `model`, `aircraft_type_code`,
  `engine_type_code`, `category_code`, `builder_cert_code`, `num_engines`, `num_seats`,
  `weight_class`, `cruise_speed`, `tc_data_sheet`, `tc_data_holder`, `manufacturer_redacted`, `model_redacted`
  (each `1` hidden, `0` classified public, `NULL` unclassified). For builder certification 1/2 the
  flags are trusted only while `registry_classification` is current; otherwise those names and
  models are withheld under redaction until the next refresh.
  - **FTS5 columns:** `mfr`, `model`. **Index:** `aircraft_type_code`, `category_code`.
- **`engine_ref`** (from `ENGINE`): `code` (PK, 5-char), `mfr`, `model`, `engine_type_code`,
  `horsepower`, `thrust`.
- **`registry_generation`** (one row): the FAA archive generation being served — `owner`,
  `generation`, `loading`, `data_as_of`. Published with the terminal sync commit; readers check it
  with the rows in one read transaction.
- **`registry_classification`** (one row): `rule` and `generation` of the last rebuild's
  classification, written under the lease fence after the classify pass. Releases before store
  version 4 never write it.
- **`dereg`** (from `DEREG`; resolves status and backs `faa_search_cancellations`): `n_number`,
  `serial_number`, `mfr_mdl_code`, `status_code`, `cancel_date`, `mode_s_code_hex`, `export_country`, `year_mfr`,
  `cert_issue_date`, `airworthiness_date`, and `airworthiness_class_code`, plus
  mailing-address fields (`owner_name`, `street`, `street2`, `city`, `state`, `zip`) and a
  separate physical-address block (`physical_address`, `physical_address2`, `physical_city`,
  `physical_state`, `physical_zip`, `physical_county`, `physical_country`) — all
  never returned by the status/history tool. Co-owner fields are consumed for manufacturer
  classification without adding persistent owner data. Owner and address columns are never
  matched by the cancellation search.
  - **Indexes:** `n_number`, `idx_dereg_serial_nocase` (`serial_number COLLATE NOCASE`),
    `idx_dereg_mfr_mdl_code` (`mfr_mdl_code`, `cancel_date DESC`, `n_number`),
    `idx_dereg_export_country` (`export_country COLLATE NOCASE`, `cancel_date DESC`, `n_number`),
    `idx_dereg_cancel_date` (`cancel_date DESC`, `n_number`). The last four come from a store
    migration: an existing index builds them on its first open after upgrade, without a rebuild.
    A rebuild drops them with the table wipe and builds them again once the DEREG rows are
    loaded, which costs less than maintaining them per insert; readers see `mirror_loading`
    until the rebuild completes, so no search runs while they are missing.
- **`reserved`** (from `RESERVED`, status resolution and pending N-number changes): `n_number`
  (indexed), `type_reservation_code`, `reserve_date`, `expiration_notice_date` (RESERVED EXP DATE,
  the reservation's expiration date), `purge_date`, `n_number_for_change` (indexed by
  `idx_reserved_n_number_for_change` in store v7 so active records resolve `pendingNNumberChange`
  directly without selecting PII columns), plus registrant/address fields (redaction-gated).
- **`doc_index`** and **`registry_doc_index`** (store v7, from optional `DOCINDEX.txt`): Type 1
  aircraft rows only — `n_number`, `doc_id`, `received_date`, `processing_date`, `doc_type_code`,
  deduplicated on `(n_number, doc_id, received_date, doc_type_code)` keeping the latest non-null
  `processing_date`, indexed by `idx_doc_index_n_number (n_number, received_date DESC)`. `PARTY`
  is never stored or returned. `registry_doc_index` stamps the lease generation once ingest
  finishes, so `faa_get_registration_status` returns `recentDocuments` (including `[]`) only when
  `doc_index` was loaded for the served generation and omits the field before refresh or when the
  archive lacked `DOCINDEX.txt`.
- **`part135_listing` and `registry_part135`** (store v8). The default rebuild reads the [weekly FAA workbook](https://www.faa.gov/about/officeorg/headquartersoffices/avs/faa-certificated-aircraft-operators-legal-part-135-holders). An index on `n_number` preserves multiple certificates per mark. The completed load stamps the lease generation and the workbook’s Last-Modified date when known. A custom registry ZIP skips the workbook so offline rebuilds stay local. Only a matching generation can return listings or an empty array. An unavailable or unusable workbook leaves both fields absent. Holder names follow the owner redaction setting.

Decode tables (status code, type-registrant, type-aircraft, type-engine, region, category,
builder-cert, airworthiness class, reservation type, weight class, document type) are small static maps in code, applied at
query time — see Appendix. They are not stored in the index.
Approved operations decode using the airworthiness class, preserving order, unknown codes,
and the existing raw field. Lookup joins the engine reference's horsepower and thrust per engine;
zero ratings remain absent. Cancellation history joins aircraft reference data through the same
manufacturer and model visibility rules, shared with the cancellation search, and orders equal
dates by stable ingestion order, with undated rows last.
`faa_get_aircraft_type` preserves raw `weightClass` and adds optional `weightClassLabel`:
maximum gross takeoff weight up to 12,499 lb (CLASS 1), 12,500–19,999 lb (CLASS 2),
20,000 lb and over (CLASS 3), or UAV up to 55 lb (CLASS 4). Unknown raw classes retain
their value without a label; blank or missing classes omit both fields.

---

## Config

| Env Var | Required | Description |
|:--------|:---------|:------------|
| `FAA_REDACT_OWNER_PII` | No (defaults to `true` / redacted) | Fail-safe owner-PII redaction. When `true`/unset/malformed: withhold owner identity and classified builder names and models, and disable owner-name search. Set to `false` only on trusted local/self-host installs to expose full owner detail. Normalize unrecognized values to `true` before `z.stringbool()`. |
| `FAA_CLAMP_LIMITS` | No (defaults to `true`) | Clamp search limits above 1,000 with a notice, log, and counter. `false` restores the advertised and enforced maximum. Parse explicitly with `z.stringbool()`. |
| `FAA_MIRROR_PATH` | No (defaults to `.mirror/faa-registry.db`) | Filesystem path to the SQLite index file. Mount a volume here in production; the Docker image pre-creates the parent dir owned by the runtime user. |
| `FAA_DATABASE_URL` | No (defaults to the FAA registry ZIP URL) | Source URL for `ReleasableAircraft.zip`, used by `mirror:init` / `mirror:refresh`. Overridable for a private/cached mirror; never read at request time. |
| `NTSB_API_KEY` | No | Server-side NTSB Aviation API subscription key for live status lookups with `includeAccidents: true`. |

Goes in `src/config/server-config.ts` as its own Zod schema, lazy-parsed via `parseEnvConfig`
(env-var-named errors). Never merged with core config.

---

## Implementation Order

1. **Config + server setup** — `server-config.ts` (the env vars above); `createApp()`
   with `name`/`title` both set to `faa-aircraft-registry-mcp-server` (machine name on every
   surface — never a Title Case display name) and a short `instructions` string noting the
   offline default, optional NTSB lookup and redaction default.
2. **`registry-service`** — `defineMirror` + `sqliteMirrorStore` schema; the `sync` ingester
   (download ZIP → parse MASTER parts and reference/status files → pre-join → yield rows); decode maps; the
   N-number normalizer; coordinated output and search redaction. `registry-mirror` binds
   ingest writes to the sync lease, and `registry-snapshot` pins each read to one generation.
   Mirror lifecycle CLI scripts (`mirror:init/refresh/verify`) +
   `src/cli/_mirror-context.ts`; compile them to `dist/cli/` for npm, MCPB, and Docker;
   wire daily `mirror:refresh` via `schedulerService` in `setup()`.
3. **Read-only tools** — `faa_lookup_registration`, `faa_get_aircraft_type` (the two exact-key
   lookups) first; then `faa_search_registrations`, `faa_search_aircraft_types` (FTS5), and
   `faa_search_engine_types` (normalized engine reference + active counts); then
   `faa_get_registration_status` (file status, recent filings, Part 135 and optional NTSB events) and `faa_search_cancellations` (indexed
   DEREG search sharing its row projection).
4. **Resource** — `faa://registration/{nNumber}` (shares the registry service and record schema).
5. **Tests** — `createMockContext`; cover N-number normalization (with/without N, lowercase),
   the redaction gate in both modes (default-redacted *and* opt-in full), a known
   active/deregistered/reserved status split, capped-search truncation disclosure, and a sparse
   record (blank permissible fields — `year`, `cruise_speed`, `other_names` all legitimately
   empty).

There are no write tools, no prompts, and no app tools. Each step is independently testable.

---

## Workflow Analysis

`faa_get_registration_status` is the one multi-source tool — it resolves an N-number across
three index tables in priority order, returning a discriminated `recordType` so the agent gets
a definitive answer instead of a not-found for a known-but-inactive number.

| # | Lookup | Purpose | Result |
|:--|:-------|:--------|:-------|
| 1 | `registration` table by `n_number` | Active registration? | `recordType: 'active'` → status + airworthiness + expiry |
| 2 | `reserved` table by `n_number` | Current reservation? | `recordType: 'reserved'` → reservation type + reserve/expiration/purge dates |
| 3 | `dereg` table by `n_number` | Cancellation history only? | `recordType: 'deregistered'` → latest cancellation fields |
| — | none matched | Number absent from this snapshot | `recordType: 'unknown'` (a valid answer) |

The cross-file order matters: an N-number can legitimately appear in `dereg` (cancelled) and
later be re-issued in `reserved` or `registration`; active (MASTER) wins, so it is checked
first (also checking `reserved.n_number_for_change` for `pendingNNumberChange` and emitting a
notice when `status` is one of the 26 non-valid codes), followed by current reservations. Every
branch can carry available `cancellations`, newest first, without changing current-state
precedence, and optional `recentDocuments` from `doc_index` across all four `recordType`s when
loaded for the served generation (rolling ~1-month window — not a complete title history; a filing
may already have been acted on; `[]` does not mean clear title; `S/A` or `CSC` does not prove a
lien remains outstanding; `REL` does not name which lien it released). An N-number can have
belonged to different airframes: history is associated with the number, not presumed to describe
one aircraft.

The weekly list joins by mark across all four states. Keep the listed serial and any qualifier
with each certificate because FAA files may use different serial formats. A missing match
cannot settle charter eligibility. Refer the caller to the local Flight Standards District Office.

NTSB filters by normalized mark. In a multi-aircraft case, take damage from the matching
aircraft and link a probable cause by aircraft number. Case-level injury severity may include
other aircraft. Use an unambiguous serial match to distinguish the current MASTER aircraft
from one in DEREG. Missing, placeholder, unmatched and ambiguous serials leave the
association unknown. A later cancellation can concern a different aircraft. Query earlier
marks separately. Under redaction, return NTSB make and model only with a matched FAA
assignment whose make and model are visible and an explicit `aircraftAmateurBuilt: false`.
The projection excludes owner, operator, crew and all narrative fields except probable cause.

---

## Design Decisions

- **Canonical prefix `faa_`.** Matches the federal-agency-acronym convention already in the
  fleet (`nhtsa_`, `fcc_`, `fema_`) and the self-descriptive server name. "FAA" is an
  unambiguous, well-known acronym for the domain; no descriptive suffix needed on the prefix
  (the `-aircraft-registry` lives in the server name, which gives agents the domain context).
- **Data source = the FAA Releasable Aircraft Database, indexed on disk.** It is the *only*
  programmatic path — the FAA exposes no keyless JSON registry API; `registry.faa.gov` is a
  human web portal (verified read-only). Public domain (US Government work), daily-refreshed
  comma-delimited `.txt` files in one ZIP. The corpus changes daily but is queried far more
  than it changes — textbook "mirror a bulk upstream instead of paginating it live." **Note:**
  the registration master has shipped both as `MASTER-1.txt`…`MASTER-9.txt` (Jan 2026) and as a
  single `MASTER.txt` (Nov 2026); the ingestor reads either, concatenating numbered parts.
- **Backend = MirrorService SQLite + FTS5, not in-memory, not external.** Corpus (~300k active
  + several-hundred-k deregistered + reference tables ≈ 10⁶ rows) is mid-tier: too large for a
  comfortable in-memory rebuild-per-process, far below an external store. SQLite delivers the
  relational join, FTS5 search, and indexed exact lookups in one embedded file with no runtime
  service. Bun uses built-in `bun:sqlite`; Node uses the included `better-sqlite3` dependency
  and its bundled N-API prebuilts. Not Workers-portable (no SQLite there) — acceptable
  because this server targets stdio + Node/Bun HTTP.
- **Ingest = initialized out-of-band, refreshed daily — never on startup.** A full parse+join
  of ~1M rows must not block server start. The operator runs `mirror:init` once against a
  persistent local or Docker-mounted `.mirror` directory; `mirror:refresh` runs on a daily cron
  (`schedulerService` in `setup()`, HTTP-gated) aligned to the FAA's 11:30 PM Central
  re-release. The Docker image ships the mirror CLI and pre-creates the writable `.mirror` dir.
- **Decode/reference-table handling = pre-join codes, decode labels at query time, surface
  both.** `MASTER` stores `mfr_mdl_code` / `eng_mfr_mdl_code` (joined to `ACFTREF`/`ENGINE` at
  ingest for make/model/engine names) and a dozen single-char coded fields (status, type,
  region, etc.). Coded fields decode at query time from small static maps (Appendix), and every
  output carries both the raw code and the decoded label — the label for the agent's reasoning,
  the code so nothing is lost and the agent can cross-reference the FAA spec. Decode maps live
  in code, not the index, so a correction is a code change, not a re-ingest.
- **Owner PII = required, fail-safe redaction; public-domain ≠ "operate a PII-exposure
  service."** `MASTER`/`DEREG`/`RESERVED` carry registrant names and addresses (DEREG the most:
  mailing *and* physical address blocks + 5 co-owner names). `FAA_REDACT_OWNER_PII` defaults to
  redacted; unset/empty/malformed → redacted (so omission never leaks). Redaction both drops
  PII fields *and* disables owner-name search (output-hiding alone leaks via search probing).
  `ownerRedacted: true` tells the agent data was withheld and why. This is the feature that
  makes the server hostable — the public endpoint serves aircraft identity, not owner identity.
- **Licensing = no blocker.** US Government public-domain data, no copyright, no anti-AI /
  anti-redistribution clause. The only constraint is the owner PII above, fully handled by the
  redaction design. Authoritative basis: 49 U.S.C. § 44114(b), cited on page 1 of the FAA's own
  `ardata.pdf` data dictionary.
- **`faa_get_registration_status` kept distinct from `faa_lookup_registration`.** They look
  adjacent (status is a field in the full lookup), but they answer different questions over
  different data. `lookup` decodes the *active* record (MASTER + joins) and not-founds an
  inactive number; `get_registration_status` resolves *across all three status files*
  (active/deregistered/reserved) and returns a definitive `recordType` for a known-but-inactive
  number — exactly the "surface reserved/deregistered status rather than a 404" requirement.
  The distinct output (a discriminated union, not the full aircraft record) earns the separate
  tool. The reverse trap was the bigger risk: folding status-resolution into `lookup` would
  bloat the 80% tool's output and still leave the dereg/reserved cases under-served.
- **No prompts, no DataCanvas, no app tools.** Pure lookup/search/decode surface. No recurring
  multi-step interaction worth a prompt template; results are categorical records the agent
  drills into, not analytical rows it would SQL (fails the DataCanvas shape gate); no
  human-in-the-loop real-time interaction justifying an app tool's iframe/CSP cost.
- **One resource, tool-backed.** `faa://registration/{nNumber}` mirrors the 80% lookup for
  resource-capable clients; tool-only clients reach the same data via
  `faa_lookup_registration`, so no data is locked behind a resource.

---

## Known Limitations

- **MASTER file layout varies.** The FAA has shipped the master as nine parts
  (`MASTER-1.txt` through `MASTER-9.txt`, January 2026) and as a single `MASTER.txt`
  (November 2026). Archive preflight rejects an incomplete or unexpected numbered set before
  changing tables; a single MASTER.txt is accepted only when no numbered parts appear.
- **FAA Reauthorization Act 2024 §803 PII opt-out (status: pending final rule).** Since
  April 2025 private aircraft owners may request removal of their name/address from FAA
  public-facing systems. The web portal already blanks opted-out records; whether and when the
  downloadable ZIP will reflect the same blanking depends on a forthcoming final rule (the
  statutory deadline was May 2026 but no final rule was published as of mid-2026). **Design
  implication:** some records in the ZIP may have blank NAME/address fields even without
  `FAA_REDACT_OWNER_PII=true` — the ingestor and output schema must handle empty name/address
  as a valid, non-error condition (mark them optional, never fabricate from a blank field).
  This is distinct from the server's own redaction gate.
- **US civil registry only.** No military, no experimental-only-uncertified gaps the FAA
  doesn't publish, no other nations' registries (separate, mostly not bulk-published).
- **Self-certified data.** The FAA largely relies on owner self-certification and does not
  verify identity or true ownership; LLC/shell-company registrants can obscure beneficial
  owners (GAO-20-164). The server reports what the registry says — it cannot resolve who is
  *behind* an LLC registrant.
- **Permissible fields are often blank.** "Required" vs "Permissible" data: year manufactured,
  cruise speed, co-owner names, kit fields, and others are legitimately empty on many records.
  Schemas mark these optional; `format()` and normalization preserve the gap (never fabricate a
  value from a blank upstream field).
- **Snapshot freshness depends on refresh.** HTTP normally refreshes daily; a failed refresh or
  an operator-managed stdio index can be older. `dataAsOf` reports the source date where known,
  and a date more than seven days old gets a refresh notice. It is not a live eligibility check.
- **Redacted hosted endpoint withholds owner data by design.** On the public endpoint
  (`FAA_REDACT_OWNER_PII=true`), owner name/address and owner-name search are unavailable. This
  is intentional, not a bug; `ownerRedacted: true` flags it. Full detail requires a local
  install with redaction off.

---

## Appendix — FAA File Layouts & Decode Tables

Source: FAA `ardata.pdf` (Aircraft Registration Master File data dictionary, rev. 2025-05-08).
All files are comma-delimited; fixed positions below are from the spec (the data ships with
header rows and trailing commas). Decode maps are applied at query time.

**File set:** `MASTER.txt` or all nine `MASTER-1.txt`…`MASTER-9.txt` parts, plus `ACFTREF.txt`,
`ENGINE.txt`, `DEREG.txt`, `RESERVED.txt`, and optional `DOCINDEX.txt`. The ingester accepts either complete layout.

### MASTER-{1..9}.txt (active registrations — 34 fields, 612-char record per row)

The FAA dictionary describes a nominal seven-position manufacturer/model/series layout
(manufacturer 3 / model 2 / series 2); real codes and accepted tool input use 6–7 alphanumeric characters.

`N-NUMBER, SERIAL NUMBER, MFR MDL CODE (nominal 7-char: mfr 3 / model 2 / series 2), ENG MFR MDL
(5-char: mfr 3 / model 2), YEAR MFR, TYPE REGISTRANT, NAME, STREET, STREET2, CITY, STATE, ZIP
CODE, REGION, COUNTY, COUNTRY, LAST ACTION DATE, CERT ISSUE DATE, CERTIFICATION
(10-char compound: char 1 = airworthiness-class code, chars 2-10 = approved-operation
sub-codes interpreted per class — see compound field note above), TYPE AIRCRAFT, TYPE ENGINE,
STATUS CODE, MODE S CODE (octal), FRACT OWNER, AIR WORTH DATE, OTHER NAMES(1–5), EXPIRATION
DATE, UNIQUE ID, KIT MFR, KIT MODEL, MODE S CODE HEX.`

**ZIP field name:** `ZIP CODE` (two words, with space) — not `ZIP`.

**PII fields:** NAME, STREET, STREET2, CITY, OTHER NAMES(1–5).

**CERTIFICATION field (positions 238-247, 10 chars):** A compound sub-field, not a single
code. Position 238 = Airworthiness Classification char (1-9). Positions 239-247 = Approved
Operation sub-codes whose meaning depends on the class (Standard/Restricted/Experimental/
Multiple/Special Flight Permit/Light Sport each use different sub-code alphabets). In the
comma-delimited form the entire block arrives as one padded 10-char field. Parse position 1 of
the field for the class, then interpret the remaining chars per the class-specific table in the
Appendix decode section.

### ACFTREF.txt (aircraft reference — 158-char record)

`CODE (nominal 7-char; observed 6–7), MFR, MODEL, TYPE-ACFT, TYPE-ENG, AC-CAT, BUILD-CERT-IND, NO-ENG, NO-SEATS,
AC-WEIGHT, SPEED, TC-DATA-SHEET, TC-DATA-HOLDER.`

### ENGINE.txt (engine reference — 47-char record)

`CODE (5-char), MFR, MODEL, TYPE, HORSEPOWER (types 1/2/3/7/8), THRUST (types 4/5/6).`

### DEREG.txt (deregistered — 721-char record)

Reordered from MASTER, status code at a different position, and crucially carries **two
completely independent address blocks**:

- **Mailing/registration address** (from the original registration): Street1 (pos 99-131),
  Street2 (133-165), City (167-184), State (186-187), Zip (189-198).
- **Physical address** (separate block): Physical Address (297-329), 2nd Physical Address
  (331-363), Physical City (365-382), Physical State (384-385), Physical Zip (387-396),
  Physical County (398-400), Physical Country (402-403).

Also carries Cancel Date, Type Registration, Export Country, and 5 Other Names.
**All name/address blocks in both address sets are PII** — the redaction gate must scrub both
the mailing and physical address blocks; a gate that only clears one block still leaks the
other.

### RESERVED.txt (reserved N-numbers — 192-char record)

`N-NUMBER, REGISTRANT, STREET, STREET2, CITY, STATE, ZIP CODE, RSV DATE, TR (type reservation),
EXP DATE (the reservation's expiration date), N-NUM-CHG, PURGE DATE.` **PII fields:** REGISTRANT, STREET, STREET2, CITY.

### DOCINDEX.txt (recent ownership and lien filings — optional)

`TYPE-COLLATERAL, COLLATERAL, PARTY, DOC-ID, DRDATE, PROCESSING-DATE, SERIAL-ID, DOC-TYPE.`
Only Type 1 (`TYPE-COLLATERAL = 1`, aircraft) rows are ingested, using `COLLATERAL` as the
N-number (never `SERIAL-ID`). `PARTY` is never stored or returned. Rolling ~1-month FAA filing
window, optional in the archive manifest.

### Decode tables

**Type Registrant / Type Registration:** 1 Individual · 2 Partnership · 3 Corporation ·
4 Co-Owned · 5 Government · 7 LLC · 8 Non-Citizen Corporation · 9 Non-Citizen Co-Owned.

**Type Aircraft:** 1 Glider · 2 Balloon · 3 Blimp/Dirigible · 4 Fixed-wing single-engine ·
5 Fixed-wing multi-engine · 6 Rotorcraft · 7 Weight-shift-control · 8 Powered Parachute ·
9 Gyroplane · H Hybrid Lift · O Other.

**Type Engine:** 0 None · 1 Reciprocating · 2 Turbo-prop · 3 Turbo-shaft · 4 Turbo-jet ·
5 Turbo-fan · 6 Ramjet · 7 2-Cycle · 8 4-Cycle · 9 Unknown · 10 Electric · 11 Rotary.

**Status Code (MASTER/DEREG):** A Triennial form mailed, not returned by USPS · D Expired
Dealer · E Revoked by enforcement · M Valid, assigned to mfr under Dealer Certificate ·
N Non-citizen corp, no flight-hour report · R Registration pending · S Second Triennial mailed,
not returned · T Valid (Trainee) · V Valid registration · W Certificate ineffective/invalid ·
X Enforcement letter · Z Permanent Reserved · plus numeric 1–29 (notice/expiry/cancellation
lifecycle states — e.g. 13 Registration Expired, 7 Sale Reported, 22 Revoked-Canceled). Decode
the full table from the spec.

**Registrant's Region:** 1 Eastern · 2 Southwestern · 3 Central · 4 Western-Pacific ·
5 Alaskan · 7 Southern · 8 European · C Great Lakes · E New England · S Northwest Mountain.

**Airworthiness Classification (CERTIFICATION char 1):** 1 Standard · 2 Limited · 3 Restricted ·
4 Experimental · 5 Provisional · 6 Multiple · 7 Primary · 8 Special Flight Permit · 9 Light
Sport. (Approved-operation sub-codes that follow depend on the class — Standard uses N/U/A/T/
G/B/C/O; Restricted/Experimental and the other classes use their own tables. Preserve the raw
operations string and decode ordered tokens using the class. Experimental `8A`–`8C` and
`9A`–`9E` are two-character tokens; Multiple uses two class positions followed by restricted
operation codes. Unknown or ambiguous tokens retain their code without a fabricated label.)

**Aircraft Category (ACFTREF AC-CAT):** 1 Land · 2 Sea · 3 Amphibian.

**Builder Certification (ACFTREF BUILD-CERT-IND):** 0 Type Certificated · 1 Not Type
Certificated · 2 Light Sport.

**Aircraft Weight (ACFTREF AC-WEIGHT):** CLASS 1 ≤ 12,499 lb · CLASS 2 12,500–19,999 lb ·
CLASS 3 ≥ 20,000 lb · CLASS 4 UAV ≤ 55 lb. (Ships as the literal `CLASS N` string.)

**Fractional Owner (MASTER):** `Y` fractional · blank not fractional.

**Type Reservation (RESERVED TR):** AA Reserved-no fee · A Fee paid, expiry notice sent ·
HD 2-year hold for cancelled N-numbers · FN Fee paid, notice sent · FP Fee paid · MF Reserved
to mfr-no fee, no expiry · MT Reserved to mfr-temporary · NC N-number change in process ·
NN N-number change, expiry notice sent · CN N-number change, expire notice sent · CE N-number
change expired.

**Document Type (DOCINDEX DOC-TYPE):** BOS Evidence of Ownership · S/A Security Conveyance ·
REL Lien Release · DIS Disclaimer · CSC Evidence of Ownership with Lien · CRT Court Documents ·
REP Repossession.

**Mode S note:** MASTER carries the transponder code in both octal (`MODE S CODE`) and
hexadecimal (`MODE S CODE HEX`). The hex form is the ICAO 24-bit address that `opensky` keys
on — index and expose it for the live-flight-data decode workflow.
