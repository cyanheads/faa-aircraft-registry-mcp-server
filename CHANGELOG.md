# Changelog

All notable changes to this project. Each entry links to its full per-version file in [changelog/](changelog/).

## [0.4.1](changelog/0.4.x/0.4.1.md) — 2026-12-29

Registration status now includes FAA Part 135 certificate listings and optional live NTSB accidents and incidents by N-number.

## [0.4.0](changelog/0.4.x/0.4.0.md) — 2026-12-25

Added engine-type search, grouped registration and cancellation counts, recent DOCINDEX filings, status and kit-manufacturer filters, and a 1,000-row page ceiling.

## [0.3.1](changelog/0.3.x/0.3.1.md) — 2026-12-10

Search results now include registration certificate dates, and public kit models stay visible under owner redaction.

## [0.3.0](changelog/0.3.x/0.3.0.md) — 2026-12-02 · 🛡️ Security

Adds faa_search_cancellations to trace an airframe across N-numbers by serial, model code, export country, or cancel date. Redaction now withholds models that name a registrant and trusts stored classification only when this release wrote it. N-number inputs accept a hyphen after the N.

## [0.2.1](changelog/0.2.x/0.2.1.md) — 2026-11-15 · 🛡️ Security

Builder names that match a current or former registrant are withheld under redaction even when reordered or abbreviated. Adds Mode S decoding for unmatched addresses, interchangeable hyphenated and joined designators, and engine, airworthiness class and manufacture-year filters.

## [0.2.0](changelog/0.2.x/0.2.0.md) — 2026-11-10 · 🛡️ Security

Query complete FAA registry snapshots with the source date and an N-number's cancellation history.

## [0.1.12](changelog/0.1.x/0.1.12.md) — 2026-10-17

Mirror lifecycle commands and the Node SQLite driver work from installed packages and cleaned Desktop bundles.

## [0.1.11](changelog/0.1.x/0.1.11.md) — 2026-10-16

Registry validation and aircraft-code discovery: exact manufacturer/model search, decoded weight ranges, corrected status labels, and archive completeness checks.

## [0.1.10](changelog/0.1.x/0.1.10.md) — 2026-10-08

mcp-ts-core 0.13.6 → 0.13.14: tool errors carry a requestId and no longer expose stack traces or request context; an integer nNumber, a numeric-string limit/offset, and null for an optional filter are repaired instead of rejected; the Docker image builds multi-arch without QEMU.

## [0.1.9](changelog/0.1.x/0.1.9.md) — 2026-09-20 · ⚠️ Breaking

Adopts mcp-ts-core 0.13.6: an explicit stateless session mode and a shutdown hook that releases the daily refresh job and mirror handle, richer wire-level error envelopes, and a raised Bun 1.4 floor.

## [0.1.8](changelog/0.1.x/0.1.8.md) — 2026-08-24

MCP 2026-07-28 support, strict tool inputs, valid error envelopes, and explicit stateless serving.

## [0.1.7](changelog/0.1.x/0.1.7.md) — 2026-07-16

An interrupted mirror rebuild that leaves the index empty now fails loud with ServiceUnavailable instead of serving empty results as healthy, and the mirror CLI scripts now emit their logging output instead of dropping it silently.

## [0.1.6](changelog/0.1.x/0.1.6.md) — 2026-07-16

Rejects malformed N-numbers and aircraft codes with an actionable validation error instead of a misleading not-found/unknown answer, and blanks the FAA's 0-sentinel numeric fields (cruise speed, year manufactured, seats) instead of rendering them as real values.

## [0.1.5](changelog/0.1.x/0.1.5.md) — 2026-07-16

Bounds registry rebuild peak memory to the largest single file via lazy ZIP inflation, streamed line parsing, and chunked auxiliary transactions (measured ~2.35 GiB to ~0.74 GiB); syncs the Dockerfile OCI description label to package.json.

## [0.1.4](changelog/0.1.x/0.1.4.md) — 2026-07-15 · 🛡️ Security

Column-scopes faa_search_registrations FTS matching to close a PII-redaction bypass, adds offset pagination to both search tools, corrects 'bundled registry' description drift, and adopts mcp-ts-core ^0.10.14 with a bun install supply-chain guard.

## [0.1.3](changelog/0.1.x/0.1.3.md) — 2026-06-20

Maintenance: @cyanheads/mcp-ts-core ^0.10.6 → ^0.10.9, direct + transitive dependency refresh, re-synced agent skills and devcheck scripts, devcheck.config packaging.pluginManifests flag

## [0.1.2](changelog/0.1.x/0.1.2.md) — 2026-06-15

Public hosted endpoint at faa-aircraft-registry.caseyjhand.com/mcp

## [0.1.1](changelog/0.1.x/0.1.1.md) — 2026-06-14

Metadata polish — action-first package and plugin descriptions, npm-scoped README header, and a repository field on the MCPB manifest.

## [0.1.0](changelog/0.1.x/0.1.0.md) — 2026-06-13

Initial release — offline FAA civil aircraft registry: decode N-numbers, search registrations and aircraft types, resolve active/deregistered/reserved status, with fail-safe owner-PII redaction over an embedded SQLite + FTS5 mirror.
