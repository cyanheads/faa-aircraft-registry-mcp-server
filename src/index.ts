#!/usr/bin/env node
/**
 * @fileoverview faa-aircraft-registry-mcp-server entry point. Wires the registry
 * service (the on-disk FAA SQLite mirror) in setup(), registers the read-only
 * tools and the registration resource, and — under HTTP transport — schedules a
 * daily mirror refresh aligned to the FAA's nightly re-release. teardown()
 * releases both again on shutdown. The index is never built on startup;
 * mirror:init runs out-of-band (locally or in a one-shot container against the
 * persistent mirror volume).
 * @module index
 */

import { createApp } from '@cyanheads/mcp-ts-core';
import { getServerConfig } from './config/server-config.js';
import { scheduleDailyRefresh, teardownServer } from './lifecycle.js';
import { allResourceDefinitions } from './mcp-server/resources/definitions/index.js';
import { allToolDefinitions } from './mcp-server/tools/definitions/index.js';
import { initRegistryService } from './services/registry/registry-service.js';

await createApp({
  name: 'faa-aircraft-registry-mcp-server',
  title: 'faa-aircraft-registry-mcp-server',
  tools: allToolDefinitions,
  resources: allResourceDefinitions,
  skills: 'skills',
  /**
   * Every tool is a single-shot read — no `ctx.requestInput`,
   * no `ctx.state`, nothing carried between calls. Declared here rather than left
   * to the deployment so the posture travels with the source; `MCP_SESSION_MODE`
   * still wins when it carries a meaningful value.
   */
  sessionMode: 'stateless',
  // Opt-in usage reports: nothing is sent unless the user sets MCP_USAGE_REPORTING=true.
  usageReporting: { endpoint: 'https://telemetry.cyanheads.com/v1/reports' },
  instructions:
    'Look up the offline US civil aircraft registry. Use faa_lookup_registration for an N-number in the active registry file (MASTER), or faa_get_registration_status for its current file state, pending N-number change, cancellation history, and recently filed documents (rolling ~1-month window, not a complete title history). Status also includes indexed FAA Part 135 charter listings. For accident or incident history, includeAccidents: true sends the mark to NTSB if the operator configured access. A mark can move between aircraft. Check airframe on each event and look up earlier marks separately. MASTER also holds pending, sold, expired, revoked, and unregistered marks — check status to verify whether a registration is valid. Find registrations in MASTER with faa_search_registrations by make/model, kitManufacturer, manufacturerModelCode, engineManufacturerModelCode, serialNumber, state, aircraftType, airworthinessClass, status, manufacture-year range, or Mode S, or aggregate counts with groupBy. Find cancellations by serialNumber, manufacturerModelCode, exportCountry, or cancel date (or aggregate with groupBy) using faa_search_cancellations. Discover aircraft codes with faa_search_aircraft_types, get aircraft specs with faa_get_aircraft_type, and discover five-digit engine codes with faa_search_engine_types. Coded fields include the raw FAA code and any known label. By default, owner details, builder names matching the personal name of a current or former registrant, and models naming one are withheld, and owner-name search is disabled. The operator must initialize the registry mirror before queries can succeed.',
  landing: {
    requireAuth: false,
    tagline:
      'Search the offline FAA registry, decode N-numbers, find aircraft and engine codes, group registrations and cancellations, and check status, filings and Part 135 listings. NTSB event lookup is optional.',
    repoRoot: 'https://github.com/cyanheads/faa-aircraft-registry-mcp-server',
    links: [
      {
        label: 'FAA Aircraft Registry',
        href: 'https://www.faa.gov/licenses_certificates/aircraft_certification/aircraft_registry',
        external: true,
      },
      {
        label: 'Releasable Aircraft Database',
        href: 'https://registry.faa.gov/database/ReleasableAircraft.zip',
        external: true,
      },
    ],
  },

  async setup(core) {
    // First read of the server config: a malformed value fails behind the startup banner.
    const serverConfig = getServerConfig();
    initRegistryService({
      redactOwnerPii: serverConfig.redactOwnerPii,
      mirrorPath: serverConfig.mirrorPath,
      databaseUrl: serverConfig.databaseUrl,
      ntsbApiKey: serverConfig.ntsbApiKey,
    });

    /**
     * Schedule the daily refresh only under HTTP transport — a long-lived server
     * process owns the cron. stdio operators run mirror:refresh out-of-band, so
     * scheduling there would attach a cron to a short-lived process.
     */
    if (core.config.mcpTransportType === 'http') {
      await scheduleDailyRefresh();
    }
  },

  teardown: teardownServer,
});
