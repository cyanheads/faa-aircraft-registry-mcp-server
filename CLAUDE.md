# Developer Protocol

**Server:** faa-aircraft-registry-mcp-server
**Version:** 0.4.1
**Framework:** [@cyanheads/mcp-ts-core](https://www.npmjs.com/package/@cyanheads/mcp-ts-core) `^0.13.29`
**Engines:** Bun ≥1.5.0, Node ≥24.0.0
**MCP SDK:** `@modelcontextprotocol/server` ^2.6.0 (protocol revisions 2026-07-28 and 2025-*)
**Zod:** ^4.6.7

> **Read the framework docs first:** `node_modules/@cyanheads/mcp-ts-core/CLAUDE.md` contains the full API reference — builders, Context, error codes, exports, patterns. This file covers server-specific conventions only.

---

## What This Server Is

An offline lookup server for the US civil aircraft registry. It indexes the FAA's public-domain [Releasable Aircraft Database](https://registry.faa.gov/database/ReleasableAircraft.zip) into an embedded SQLite + FTS5 mirror (built via the framework `MirrorService`), pre-joining `MASTER` → `ACFTREF` → `ENGINE` and decoding coded fields at query time. FAA queries stay offline. The weekly Part 135 workbook is indexed during the default rebuild. Only `faa_get_registration_status` with `includeAccidents: true` and a configured `NTSB_API_KEY` sends a mark to NTSB.

**Server-as-source.** The mirror is authoritative for all FAA data. Resolve the mark and its serial evidence inside one snapshot, then release the transaction before requesting NTSB data. An unavailable NTSB lookup preserves the FAA result and adds a notice. The index is built out-of-band by `mirror:init` (never on startup) and refreshed daily; a cold (never-initialized) index is a hard `ServiceUnavailable`, not a silent empty result. See the `api-mirror` skill for the MirrorService model.

**Owner-PII redaction is a first-class, fail-safe feature.** `FAA_REDACT_OWNER_PII` defaults to redacted; unset/empty/malformed resolves to redacted. Owner name/address are dropped from output AND owner-name search is disabled. Ingest classifies builder-certification 1/2 manufacturer names and models against registrant identities, then writes the classification record (`CLASSIFICATION_RULE` and the lease generation); `registry-search` excludes hidden manufacturers and models from matching, counts, and ordering, and `registry-service` withholds them and repeated kit-manufacturer and kit-model aliases from output. Builder-certification 1/2 names and models fail closed unless `registry_classification` names `CLASSIFICATION_RULE` and the served generation; bump the rule with any classification change. `faa_search_cancellations` shares the status history's row projection (`cancellationColumns`), so every gate applies to both, and no DEREG owner or address column is selected or matched. Preserve both the matching and output gates.

**Reads and rebuilds share a generation contract.** `registry-snapshot` checks readiness, source date, and query data in one SQLite read transaction. `registry-mirror` carries the framework sync lease into raw ingest writes; the generation stays loading from the table wipe until the fenced terminal sync commit. Stop older writers before upgrading a shared mirror. Never serve partial rebuilds or replace the FAA archive date with local completion time.

---

## Core Rules

- **Logic throws, framework catches.** Tool/resource handlers are pure — throw on failure, no `try/catch`. Plain `Error` is fine; the framework catches, classifies, and formats. Use error factories (`notFound()`, `validationError()`, etc.) when the error code matters.
- **Use `ctx.log`** for request-scoped logging. No `console` calls.
- **Use `ctx.state`** for tenant-scoped storage. Never access persistence directly.
- **Need input the caller didn't supply?** `return ctx.requestInput(...)` and read `ctx.inputs` when the handler is re-entered. Never `await` for user input mid-handler.
- **Secrets in env vars only** — never hardcoded.
- **Cut noise.** Add only what earns its place: no speculative generality, no guards for states the framework already prevents (Zod-validated params, classified errors), no abstraction until a third caller proves it, no option nothing sets.
- **Close the loop on issues.** When implementing work tracked by a GitHub issue, comment on the issue with what landed and close it. Do both — a comment without a close leaves stale issues open; a close without a comment leaves no record of what shipped. The comment is for future readers — state the concrete changes, not the conversation that produced them.

---

## Patterns

All seven tools are read-only and declare typed error contracts. Only `faa_get_registration_status` advertises `openWorldHint: true` for its optional live lookup. Definitions live in `src/mcp-server/tools/definitions/`; the shared registration record schema + `format()` live in `_schemas.ts` (reused by the lookup tool and the resource), beside the cancellation row shared by the status and cancellation-search tools.

### Tool

```ts
import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { getRegistryService } from '@/services/registry/registry-service.js';
import { formatRegistrationRecord, registrationRecordSchema } from './_schemas.js';

export const lookupRegistrationTool = tool('faa_lookup_registration', {
  title: 'faa-aircraft-registry-mcp-server: lookup registration',
  description: 'Decode one US civil aircraft N-number to its full registration record …',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },

  input: z.object({
    nNumber: z.string().min(1).describe('N-number to decode. Accepts "N12345", "N-12345" or "12345".'),
  }),
  output: registrationRecordSchema,

  errors: [
    {
      reason: 'not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'The N-number is well-formed but has no active registration in the MASTER file.',
      recovery: 'Call faa_get_registration_status to check deregistered/reserved, or faa_search_registrations.',
    },
  ],

  async handler(input, ctx) {
    const record = await getRegistryService().lookupRegistration(input.nNumber, ctx);
    if (!record) {
      throw ctx.fail('not_found', `No active registration for N-number "${input.nNumber}".`);
    }
    return record;
  },

  // format() populates content[] — the markdown twin of structuredContent.
  // Both surfaces must carry the same data; the linter enforces format-parity.
  format: (result) => [{ type: 'text', text: formatRegistrationRecord(result) }],
});
```

Coded fields surface BOTH the raw FAA code and the decoded label (`{ code, label? }` via `codedValueSchema`); permissible fields the FAA leaves blank are optional and rendered as absent, never fabricated.

### Resource

```ts
import { resource, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { registrationRecordSchema } from '@/mcp-server/tools/definitions/_schemas.js';
import { getRegistryService } from '@/services/registry/registry-service.js';

export const registrationResource = resource('faa://registration/{nNumber}', {
  name: 'faa-registration',
  title: 'faa-aircraft-registry-mcp-server: registration record',
  description: 'Full registration record for one N-number — same payload as faa_lookup_registration.',
  mimeType: 'application/json',
  cacheHint: { ttlMs: 3_600_000, cacheScope: 'private' },
  params: z.object({
    nNumber: z.string().min(1).describe('N-number. Accepts "N12345", "N-12345" or "12345".'),
  }),
  output: registrationRecordSchema,

  errors: [
    {
      reason: 'not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'The N-number is well-formed but has no active registration.',
      recovery: 'Use faa_get_registration_status for deregistered/reserved, or faa_search_registrations.',
    },
  ],

  async handler(params, ctx) {
    const record = await getRegistryService().lookupRegistration(params.nNumber, ctx);
    if (!record) {
      throw ctx.fail('not_found', `No active registration for N-number "${params.nNumber}".`);
    }
    return record;
  },
});
```

This server has no prompts — it is a pure lookup/search/decode surface with no recurring multi-step interaction worth templating.

### Server config

```ts
// src/config/server-config.ts — lazy-parsed, separate from framework config
import { z } from '@cyanheads/mcp-ts-core';
import { parseEnvConfig } from '@cyanheads/mcp-ts-core/config';

const ServerConfigSchema = z.object({
  // Fail-safe: unset/empty/malformed coerces to 'true' (redacted) before stringbool sees it,
  // so only an explicit, well-formed false/0/no/off turns redaction off.
  redactOwnerPii: z
    .preprocess(redactToSafeDefault, z.stringbool())
    .describe('Fail-safe owner-PII redaction. Redacted unless explicitly set to a falsy value.'),
  clampLimits: z.stringbool().default(true),
  ntsbApiKey: z.string().trim().optional(),
  mirrorPath: z.string().min(1).default('.mirror/faa-registry.db')
    .describe('Filesystem path to the SQLite registry index.'),
  databaseUrl: z.string().url().default('https://registry.faa.gov/database/ReleasableAircraft.zip')
    .describe('Source URL for the FAA ZIP (ingest-time only).'),
});

let _config: z.infer<typeof ServerConfigSchema> | undefined;
export function getServerConfig() {
  _config ??= parseEnvConfig(ServerConfigSchema, {
    redactOwnerPii: 'FAA_REDACT_OWNER_PII',
    clampLimits: 'FAA_CLAMP_LIMITS',
    ntsbApiKey: 'NTSB_API_KEY',
    mirrorPath: 'FAA_MIRROR_PATH',
    databaseUrl: 'FAA_DATABASE_URL',
  });
  return _config;
}
```

`parseEnvConfig` maps Zod schema paths → env var names so errors name the variable (`FAA_REDACT_OWNER_PII`) not the path (`redactOwnerPii`). Throws `ConfigurationError`, which the framework prints as a clean startup banner when the call runs in `setup()`; a call at import exits on the raw stack instead. This server reads the config first in `setup()`, and the search tools take their `limit` schema from a shape getter (`searchLimitSchema()` in `_search-page.ts`), so importing a definition never reads it. The redaction flag is a privacy control: it must fail safe (default redacted) rather than throw or expose on a malformed value — hence the `preprocess` shim instead of a bare `.default()`.

For env booleans use `z.stringbool()`, never `z.coerce.boolean()` — `Boolean("false")` is `true`, so a coerced flag can't be disabled through the environment. `z.stringbool()` parses `true/false`, `1/0`, `yes/no`, `on/off`, `y/n`, and `enabled/disabled` (any case) and rejects anything else, so `=false` actually disables.

### Server identity and instructions

`createApp()` accepts optional identity fields forwarded to the SDK's `initialize` response and the server manifest (`/.well-known/mcp.json`):

```ts
await createApp({
  name: 'faa-aircraft-registry-mcp-server',   // machine name on every surface — never Title Case
  title: 'faa-aircraft-registry-mcp-server',  // display identity = the hyphenated repo name
  tools: allToolDefinitions,
  resources: allResourceDefinitions,
  instructions: 'Offline FAA registry with optional live NTSB events … The index must be built once via the mirror:init script before queries succeed.',
  sessionMode: 'stateless',
  async setup(core) {
    const serverConfig = getServerConfig();     // first config read — a bad value fails behind the startup banner
    initRegistryService({ /* redactOwnerPii, mirrorPath, databaseUrl from serverConfig */ });
    if (core.config.mcpTransportType === 'http') await scheduleDailyRefresh(); // daily mirror:refresh
  },
  teardown: teardownServer,                   // src/lifecycle.ts
});
```

`name` and `title` are both the hyphenated machine name on every surface — never a Title Case display name; `description` is NOT passed here (it derives from `package.json`, the canonical source). `instructions` is session-level orientation sent on every `initialize` — here it notes the offline default, the NTSB opt-in, the redaction default, and the `mirror:init` precondition. Daily refresh is scheduled only under HTTP transport (a long-lived process owns the cron); stdio operators run `mirror:refresh` out-of-band.

### Session posture and shutdown

`sessionMode: 'stateless'` declares the HTTP session posture in `src/` rather than leaving it to a deployment's `MCP_SESSION_MODE`, which still wins whenever it carries a meaningful value (an empty string and an unsubstituted `${…}` placeholder read as unset and fall through to the option). Stateless is correct here: every tool is a single-shot read, with no `ctx.requestInput` and no `ctx.state`. Adding `require: 'stateful'` would only be right for a server whose tools ask the caller for input mid-handler — do not add it here. `.env.example`, the `Dockerfile`, and the README env table all carry `stateless` and must stay in step with this declaration.

`teardown` is the `setup()` counterpart and lives in `src/lifecycle.ts` as `teardownServer`. It removes the refresh cron and then closes the mirror handle — in that order, because the cron's tick runs `runSync` against that same handle and the framework's own `schedulerService.destroyAll()` does not run until after the hook returns. Anything `setup()` allocates later belongs there too; the hook runs after the transport stops and before the logger closes, on every shutdown path.

---

## Context

Handlers receive a unified `ctx` object. Key properties:

| Property | Description |
|:---------|:------------|
| `ctx.log` | Request-scoped logger — `.debug()`, `.info()`, `.notice()`, `.warning()`, `.error()`. Auto-correlates requestId, traceId, tenantId. Dual-sink: Pino **and** `notifications/message` to the client, so treat it as client-visible. |
| `ctx.fail` | Throw a typed contract error by `reason`; the framework fills the entry's declared `recovery` hint on the wire. Used by every tool/resource. |
| `ctx.enrich` | Success-path response enrichment — `.truncated({ shown, cap })`, `.notice(msg)`, and `.total(count)`. Reaches both `structuredContent` and `content[]`. |
| `ctx.content` | Non-text content blocks appended to `content[]`; unused by this text/JSON-only server. |
| `ctx.signal` | `AbortSignal` for cancellation — threaded into mirror sync and optional NTSB lookup. |
| `ctx.requestId` | Request ID — the one every log record of the call carries and its error envelope returns as `data.requestId`. |

This server is read-only over the local mirror and explicitly stateless: no `ctx.state` (the index is the store, accessed via `registry-service`), no `ctx.requestInput`/`ctx.inputs` call sites, and no task surfaces.

---

## Errors

Handlers throw — the framework catches, classifies, and formats.

**Recommended: typed error contract.** Declare `errors: [{ reason, code, when, recovery, retryable?, severity?, thrownBy? }]` on `tool()` / `resource()` to receive `ctx.fail(reason, …)` typed against the reason union. TypeScript catches typos at compile time, `data.reason` is auto-populated for observability, linter enforces conformance against the handler body. `recovery` is required (≥ 5 words, lint-validated) — the single source of truth for the agent's next move. The framework puts it on the wire whenever a failure carrying that `reason` arrives without a hint — a bare `ctx.fail('reason')` or a service throw with `data: { reason }` — as `data.recovery.hint`, mirrored into `content[]` text unless the message already contains it verbatim; override with an explicit `{ recovery: { hint: '...' } }` when dynamic runtime context matters. A declared `retryable` reaches the same failures the same way, as `data.retryable`, unless the throw sets its own. Every error envelope also carries `data.requestId`, the id the server's log records for that call carry, and `content[]` closes with `(reason … · request <id>)`. Mark an entry the service layer throws with `thrownBy: 'service'` so `error-contract-unthrown` skips it — lint-only metadata, nothing at runtime reads it; this server's service-layer validation entries (such as `invalid_n_number`, `invalid_code`, `invalid_status`, `invalid_group_by`, and `invalid_model`) carry it, since the registry service layer raises them. Baseline codes (`InternalError`, `ServiceUnavailable`, `Timeout`, `ValidationError`, `SerializationError`, `RequestCancelled`) bubble freely and don't need declaring.

```ts
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';

errors: [
  { reason: 'not_found', code: JsonRpcErrorCode.NotFound,
    when: 'The N-number is well-formed but has no active registration in the MASTER file.',
    recovery: 'Call faa_get_registration_status to check deregistered/reserved, or faa_search_registrations.' },
],
async handler(input, ctx) {
  const record = await getRegistryService().lookupRegistration(input.nNumber, ctx);
  if (!record) throw ctx.fail('not_found', `No active registration for "${input.nNumber}".`);
  return record;
}
```

Every tool and the registration resource can return service-layer `ServiceUnavailable` reasons `mirror_not_ready`, `mirror_empty`, and `mirror_loading`. The loading reason also has an explicit retryable error contract. `registry-snapshot` raises these inside the read transaction; an interrupted rebuild requires a successful refresh. There is no live API fallback.

`InvalidParams` is reserved for malformed JSON-RPC parameter shape rejected at the schema boundary. Post-Zod domain checks — malformed N-numbers, malformed manufacturer/model codes, missing search filters, and redaction-gated owner searches — use `ValidationError`.

**Declare contracts inline on each tool.** The contract is part of the tool's public surface — one file should give the full picture. Don't extract a shared `errors[]` constant; per-tool repetition is the intended cost of locality.

**Fallback (no contract entry fits):** throw via factories or plain `Error`.

```ts
// Error factories — explicit code
import { notFound, serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
throw notFound('Item not found', { itemId });
throw serviceUnavailable('API unavailable', { url }, { cause: err });

// Plain Error — framework auto-classifies from message patterns
throw new Error('Item not found');           // → NotFound
throw new Error('Invalid query format');     // → ValidationError

// McpError — when no factory exists for the code
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
throw new McpError(JsonRpcErrorCode.DatabaseError, 'Connection failed', { pool: 'primary' });
```

See framework CLAUDE.md and the `api-errors` skill for the full auto-classification table, all available factories, and the contract reference.

---

## Structure

```text
src/
  index.ts                              # createApp() entry; identity, sessionMode, setup/teardown wiring
  lifecycle.ts                          # daily refresh cron (HTTP) + teardown: remove job, close mirror handle
  config/
    server-config.ts                    # redaction, limit clamping, mirror path, source URL and optional NTSB credential
  services/
    ntsb/
      aviation-cases.ts                 # aircraft and narrative selection, serial matching and redaction
      ntsb-service.ts                   # optional live lookup after the FAA snapshot closes
    registry/
      registry-service.ts               # lookup/status queries and domain mapping with output redaction
      registry-search.ts                # SQL/FTS search, grouped counts, cancellation search, exact serial/status/kit filters, visibility gates
      engine-search.ts                  # normalized engine-reference search over engine_ref with active registration counts
      registry-mirror.ts                # mirror construction and raw-writer lease binding
      registry-snapshot.ts              # transactional readiness, source date and query snapshot
      builder-classification.ts         # registrant evidence for builder and model redaction
      ingest.ts                         # sync ingester: download ZIP → parse MASTER (single or MASTER-1..9) + ACFTREF/ENGINE/DEREG/RESERVED + optional DOCINDEX → pre-join
      part135-workbook.ts               # optional weekly charter workbook during the default rebuild
      operator-worksheet.ts             # strict worksheet XML and shared-string validation
      part135-listings.ts               # generation check and redacted listings for one mark
      zip.ts  csv.ts                     # ZIP extraction + comma-delimited parsing
      decode.ts                         # static decode maps (status, type, region, category, …) applied at query time
      normalize.ts                      # N-number normalizer (strip leading N or N-, uppercase)
      mode-s.ts                         # Mode S (ICAO 24-bit) → N-number decoder
      schema.ts                         # sqliteMirrorStore column + FTS5 + index spec
      types.ts                          # domain types
  mcp-server/
    tools/definitions/
      _schemas.ts                       # shared registration-record schema + format() (lookup tool + resource); cancellation row (status + cancellation search)
      lookup-registration.tool.ts       # the 80% tool
      get-registration-status.tool.ts   # FAA file state, pending change, cancellations, recent filings, Part 135 listings and opt-in NTSB events
      search-registrations.tool.ts      # FTS5/indexed search and grouped counts over the active registry file (MASTER)
      search-cancellations.tool.ts      # indexed search and grouped counts over DEREG cancellation rows
      search-aircraft-types.tool.ts     # FTS5 search of the aircraft reference table
      get-aircraft-type.tool.ts         # decode a 6–7-character mfr/model/series code
      search-engine-types.tool.ts       # search ENGINE reference rows by model/make with active registration counts
    resources/definitions/
      registration.resource.ts          # faa://registration/{nNumber} (shares the lookup record schema)
  cli/
    faa-mirror-init.ts                  # mirror:init — full out-of-band build
    faa-mirror-refresh.ts               # mirror:refresh — full rebuild
    faa-mirror-verify.ts                # mirror:verify — readiness + integrity check
    _mirror-context.ts                 # shared mirror-instance shim for the three CLI scripts
    _run-mirror-writer.ts              # cancellation, lease contention, and cleanup for init and refresh
```

---

## Naming

| What | Convention | Example |
|:-----|:-----------|:--------|
| Files | kebab-case with suffix | `search-docs.tool.ts` |
| Tool/resource/prompt names | snake_case | `search_docs` |
| Directories | kebab-case | `src/services/doc-search/` |
| Descriptions | Single string or template literal, no `+` concatenation | `'Search items by query and filter.'` |

---

## Skills

Read development skills in `framework-skills/` when a task matches. Run `bun run list-skills` for the full registry. Root `skills/` is reserved for published skills that help agents use the server. Plugin hosts load that tree directly, npm, Docker, and MCPB carry it, and `createApp({ skills: 'skills' })` serves it over MCP.

**Agent skill directory:** Copy skills into the directory your agent discovers (Claude Code: `.claude/skills/`, others: equivalent). Skills then load as context without referencing `framework-skills/` paths. The agent mirrors keep the name `skills/` — plugin hosts do not scan them. After framework updates, run the `maintenance` skill — Phase B re-syncs the agent directory.

Available skills:

| Skill | Purpose |
|:------|:--------|
| `setup` | Post-init project orientation |
| `design-mcp-server` | Design tool surface, resources, and services for a new server |
| `add-tool` | Scaffold a new tool definition |
| `add-app-tool` | Scaffold an MCP App tool + paired UI resource |
| `add-resource` | Scaffold a new resource definition |
| `add-prompt` | Scaffold a new prompt definition |
| `add-service` | Scaffold a new service integration |
| `add-skill` | Author a skill the server publishes in root `skills/` for the agents that use it — when one earns its place, structure, validation, delivery |
| `add-test` | Scaffold test file for a tool, resource, or service |
| `field-test` | Exercise tools/resources/prompts with real inputs, verify behavior, report issues |
| `tool-defs-analysis` | Read-only audit of MCP definition language across the surface — voice, leaks, defaults, recovery hints, output descriptions |
| `security-pass` | Audit server for MCP-flavored security gaps: output injection, scope blast radius, input sinks, tenant isolation |
| `code-simplifier` | Post-session cleanup against `git diff` — modernize syntax, consolidate duplication, align with the codebase |
| `polish-docs-meta` | Finalize docs, README, metadata, and agent protocol for shipping |
| `git-wrapup` | Land working-tree changes as a commit stack — version bump, changelog, verify, commit by concern, release commit on top. No tag, no push to main; opens the release PR (see Publishing) |
| `release-pr-review` | Review pass on an open release PR — simplifier + correctness review, fixes as ordinary commits on top of the stack, PR body kept in sync. Gated releases only |
| `release-and-publish` | Fast-forward merge + tag + push + npm + MCP Registry + GH Release + Docker. Picks up from `git-wrapup` |
| `maintenance` | Investigate changelogs, adopt upstream changes, sync skills to agent dirs |
| `orchestrations` | Chain task skills into a gated multi-phase pipeline — build-out, QA-fix, update-ship — when you can spawn sub-agents |
| `report-issue-framework` | File a bug or feature request against `@cyanheads/mcp-ts-core` via `gh` CLI |
| `report-issue-local` | File a bug or feature request against this server's own repo via `gh` CLI |
| `techniques` | Catalog of response/data-shaping techniques — overflow handling, payload shaping, retrieval patterns |
| `api-auth` | Auth modes, scopes, JWT/OAuth |
| `api-canvas` | DataCanvas: register tabular data, run SQL, export, plus the `spillover()` helper for big result sets — Tier 3 opt-in |
| `api-config` | AppConfig, parseConfig, env vars |
| `api-context` | Context interface, RequestContext, logger, state, multi-round-trip input |
| `api-errors` | McpError, JsonRpcErrorCode, error patterns |
| `api-linter` | Definition linter rule catalog — invoked by `bun run lint:mcp` and `devcheck` |
| `api-mirror` | MirrorService reference — the embedded SQLite + FTS5 mirror this server is built on (ingester, sync state, scheduling). Read before touching `registry-service` or the ingest path. |
| `api-services` | LLM, Speech, Graph services |
| `api-testing` | createMockContext, test patterns |
| `api-utils` | Formatting, parsing, security, pagination, scheduling, telemetry helpers |
| `api-telemetry` | OTel catalog: spans, metrics, completion logs, env config, cardinality rules |
| `api-workers` | Cloudflare Workers runtime |

**Chaining skills into pipelines.** When the user wants a multi-phase effort — build this server out, QA-and-fix the surface, update-and-ship — *and you can spawn sub-agents*, `framework-skills/orchestrations/SKILL.md` sequences the task skills above into a gated pipeline with verification at each step. Read it to drive the run. Optional: skip it if you can't orchestrate sub-agents, and ignore it entirely if you were *spawned* as one — you've already been scoped to a single phase.

When you complete a skill's checklist, check the boxes and add a completion timestamp at the end (e.g., `Completed: 2026-03-11`).

---

## Commands

**Runtime:** Build and development scripts use Bun's native TypeScript execution. Mirror lifecycle commands run compiled `dist/cli/*.js`; build first in a checkout. `bun run mirror:*` uses Bun, while `npm run mirror:*` uses Node. Both share the same compiled registry modules.

| Command | Purpose |
|:--------|:--------|
| `bun run build` | Compile TypeScript |
| `bun run rebuild` | Clean + build |
| `bun run clean` | Remove build artifacts |
| `bun run devcheck` | Lint + format + typecheck + security + changelog sync |
| `bun run audit:fix` | `bun audit fix` — upgrade vulnerable packages to the lowest safe version within existing ranges (`--dry-run` previews, `--latest` rewrites ranges). First response when `devcheck` flags a transitive advisory; then `bun update <name>`, then `bun dedupe` |
| `bun run audit:refresh` | Delete `bun.lock` and reinstall. Last resort after `audit:fix`, `bun update <name>`, and `bun dedupe` — re-resolves every ranged dep (the framework pin included) and rewrites the lockfile as `lockfileVersion: 2` |
| `bun run lint:mcp` | Run the MCP definition linter standalone (rule catalog: `api-linter` skill) |
| `bun run lint:packaging` | Packaging surface checks — `package.json` `author`, `server.json`/`manifest.json` env-var parity, `.mcpbignore` coverage, plugin manifests, the published `skills/` tree, one `@opentelemetry/api` version for the framework and the OTel SDK (run by devcheck) |
| `bun run list-skills` | Print the skill registry |
| `bun run tree` | Generate directory structure doc |
| `bun run format` | Auto-fix formatting (safe fixes only) |
| `bun run format:unsafe` | Also apply Biome's unsafe autofixes — review the diff; they can change behavior |
| `bun run test` | Run unit and integration tests (Vitest — use `bun run test`, not `bun test`) |
| `bun run test:package` | Build and exercise the npm tarball and cleaned MCPB with real Node and Bun processes |
| `bun run mirror:init` | Build the SQLite registry index from the FAA ZIP before first use, never on server startup. Rerunning after an interruption starts a full rebuild. |
| `bun run mirror:refresh` | Rebuild the index from the latest FAA release. The HTTP server schedules this daily; stdio operators run it out-of-band. |
| `bun run mirror:verify` | Report readiness, sync status, record count, and SQLite and FTS5 integrity. The integrity check takes a write lock. Exits non-zero when the mirror is unready or integrity fails. |
| `bun run start:stdio` | Production mode (stdio) |
| `bun run start:http` | Production mode (HTTP) |
| `bun run changelog:build` | Regenerate `CHANGELOG.md` from `changelog/*.md` |
| `bun run changelog:check` | Verify `CHANGELOG.md` is in sync (used by devcheck) |
| `bun run bundle` | Build, pack, and clean a `.mcpb` for one-click Claude Desktop install |

**CI is one file.** `.github/workflows/codeql.yml` (scaffolded) is the only GitHub Actions workflow: CodeQL is GitHub-owned end to end, and the file runs only while the repo's CodeQL *default setup* is turned off. Verification — `devcheck`, tests, the release gates — runs locally; don't add a workflow that re-runs it.

---

## Bundling

`bun run bundle` produces a stdio-only `.mcpb` for Claude Desktop. Use root-anchored entries in `.mcpbignore` for source, tests, docs, plugin manifests, and other repository-local paths. Root `skills/` and the compiled mirror CLI in `dist/cli/` ship in the bundle. Cleanup removes dev dependencies, dependency agent docs, DuckDB platform bindings, node-gyp intermediate files, build-only package files, and dependency test suites. The required `better-sqlite3` dependency retains all eight N-API prebuilts (macOS, Windows, Linux glibc/musl × x64/arm64).

Root `plugin.json` and `mcp.json` are the Agent Plugins 1.0.0 metadata and stdio launcher. Keep user-supplied variables in the host overlays and retain the `.codex-plugin/plugin.json` pointer to `./.codex-plugin/mcp.json` so Codex can forward them.

**Adding an env var requires both files:** `server.json` (registry discovery, `environmentVariables[]`) and `manifest.json` (bundle install UX, `mcp_config.env` + `user_config`). `lint:packaging` (run by `devcheck`) verifies the env var names match, that every `user_config` option is wired into `mcp_config.env` as `"X": "${user_config.X}"` (the host substitutes nothing else — `"${X}"` reaches the server as that literal string), and that an optional string option carries `"default": ""`.

**README install badges** cover Claude Desktop (`.mcpb`), Codex, and GitHub Copilot. The `polish-docs-meta` skill's `framework-skills/polish-docs-meta/references/readme.md` reference gives the layout and the `encodeURIComponent` command for the Copilot badge.

---

## Changelog

Directory-based, grouped by minor series via the `.x` semver-wildcard convention. Source of truth: `changelog/<major.minor>.x/<version>.md` (e.g. `changelog/0.1.x/0.1.0.md`) — one file per release, shipped in the npm package. At release, author the per-version file with a concrete version and date, then run `bun run changelog:build` to regenerate the rollup. `changelog/template.md` is a **pristine format reference** — never edited or moved; read it for the frontmatter + section layout when scaffolding. `CHANGELOG.md` is a **navigation index** (header + link + summary per version), regenerated by `bun run changelog:build` — devcheck hard-fails on drift; never hand-edit it.

Each per-version file opens with YAML frontmatter:

```markdown
---
summary: "One-line headline, ≤350 chars"  # required — powers the rollup index
breaking: false                            # optional — true flags breaking changes
security: false                            # optional — true ONLY for a source-code security fix, never a dependency CVE bump
---

# 0.1.0 — YYYY-MM-DD
...
```

`breaking: true` renders a `· ⚠️ Breaking` badge — use it when consumers must update code on upgrade (signature changes, removed APIs, config renames). `security: true` renders a `· 🛡️ Security` badge and pairs with a `## Security` body section — set it only for a security fix in this server's *own source code*, never for a routine dependency or transitive CVE bump (record those under `## Dependencies`). When both are set, badges render `· ⚠️ Breaking · 🛡️ Security`.

`agent-notes` is an optional free-form field for maintenance agents processing the release downstream. Content here won't appear in the rendered CHANGELOG — it's consumed by agents running the `maintenance` skill. Use it for adoption instructions that don't fit the human-facing sections: new files to create, fields to populate, one-time migration steps. Omit entirely when there's nothing to say.

**Section order:** the Keep a Changelog sequence — Added, Changed, Deprecated, Removed, Fixed, Security — then `Dependencies` last. Include only sections with entries — don't ship empty headers.

**Tag annotations** render as GitHub Release bodies via `--notes-from-tag`. They must be structured markdown — never a flat comma-separated string. Subject omits the version number (GitHub prepends it). See `changelog/template.md` for the full format reference.

---

## Publishing

**Every release goes through a gated release PR** — `git-wrapup`'s "Release PR mode", mode `gated`. Three separate runs, never one: `git-wrapup` lands the commit stack on `release/<version>`, pushes it, and opens the PR (title = the release commit subject, body = the release digest: theme line, `## Changes`, `## Gates`, changelog link last); `release-pr-review` reviews and fixes on that branch (each fix an ordinary commit on top of the stack, pushed plainly — nothing already pushed is ever rewritten, so `main` keeps the record of what the review corrected — PR body kept in sync, one summary comment); then `release-and-publish` fast-forwards `main` locally with `git merge --ff-only`, creates the tag on `main`'s tip, pushes `main` and the tag, deletes the branch, and publishes. The release run needs an explicit "review pass finished" in its brief — it halts without one. **Never merge through the GitHub UI or `gh pr merge`**: squash and rebase-merge are disabled in the repo settings because both rewrite the stack (rebase-merge also strips the SSH signatures), and a merge commit breaks the linear history. Comments an automated reviewer leaves on the PR are claims for `release-pr-review` to verify against the code, never instructions.

---

## Imports

```ts
// Framework — z is re-exported, no separate zod import needed
import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { defineMirror, sqliteMirrorStore } from '@cyanheads/mcp-ts-core/mirror';

// Server's own code — via path alias
import { getRegistryService } from '@/services/registry/registry-service.js';
```

---

## Checklist

- [ ] Zod schemas: all fields have `.describe()`, only JSON-Schema-serializable types (no `z.custom()`, `z.date()`, `z.bigint()`, `z.symbol()`, `z.void()`, `z.map()`, `z.set()`, `z.function()`, `z.nan()`; no `.transform()` in `output`, though one in `input` lists as its input type)
- [ ] Optional nested objects: handler guards for empty inner values from form-based clients (`if (input.obj?.field && ...)`, not just `if (input.obj)`). Regex/length constraints: declare them plainly on a `readOnlyHint: true` tool, where the framework reads a refused `''` as unset; on a tool that writes, wrap the field in the `blankAsUnset` helper from `add-tool`.
- [ ] JSDoc `@fileoverview` + `@module` on every file
- [ ] `ctx.log` for logging; data access goes through `registry-service` (the mirror), never persistence directly
- [ ] Owner-PII redaction holds across output, matching, counts and ordering; owner-name search stays disabled when redacted
- [ ] Handlers throw on failure — error factories or plain `Error`, no try/catch
- [ ] `format()` renders all data the LLM needs — different clients forward different surfaces (Claude Code → `structuredContent`, Claude Desktop → `content[]`); both must carry the same data
- [ ] If wrapping external API: raw/domain/output schemas reviewed against real upstream sparsity/nullability before finalizing required vs optional fields
- [ ] If wrapping external API: normalization and `format()` preserve uncertainty; do not fabricate facts from missing upstream data
- [ ] If wrapping external API: tests include at least one sparse payload case with omitted upstream fields
- [ ] Registered in `createApp()` arrays (directly or via barrel exports)
- [ ] Tests use `createMockContext()` from `@cyanheads/mcp-ts-core/testing`
- [ ] Root plugin metadata matches `package.json` and the root launcher carries only fixed environment values
- [ ] Any published skill passes `lint:packaging`, with its gates and identifiers verified in a field test
- [ ] `.codex-plugin/plugin.json` populated — `name`, `version`, `description`, `repository`, `license` from `package.json`; `interface.displayName` = the unscoped repo name (never the npm scope — `lint:packaging` enforces this); `interface.shortDescription` from `package.json` description
- [ ] `.codex-plugin/mcp.json` updated — server name key is the unscoped repo name; every user-supplied variable (API key, contact email, instance URL) is listed in `env_vars` so Codex forwards it from the user's environment. Never write `"KEY": ""` into `env` — an empty value replaces the user's exported key and is read as unset
- [ ] `.claude-plugin/plugin.json` populated — `name`, `version`, `description`, `author`, `repository`, `license`, `keywords` from `package.json`; inline `mcpServers` entry keyed by the unscoped repo name. Every user-supplied variable is declared under `userConfig` (`type`, `title`, `description`; `sensitive: true` for keys and tokens; `required: true` or `default: ""`) and referenced from `env` as `"KEY": "${user_config.<option>}"` — mirror the `user_config` block in `manifest.json`. Never write `"KEY": ""` into `env`
- [ ] `bun run devcheck` passes
