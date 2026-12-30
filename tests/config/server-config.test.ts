/**
 * @fileoverview Server-config tests, centred on the owner-PII redaction gate.
 * Redaction is a privacy control, so `FAA_REDACT_OWNER_PII` must fail safe:
 * every value that is not an explicit, well-formed falsy string resolves to
 * redacted. The framework's env-normalization layer now reads an empty string
 * and an unsubstituted `${…}` placeholder as unset before the schema sees them,
 * which routes those through the same `undefined` branch — these cases pin that
 * the fail-safe still lands on redacted under that layer.
 * @module tests/config/server-config.test
 */

import { z } from '@cyanheads/mcp-ts-core';
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_DATABASE_URL,
  DEFAULT_MIRROR_PATH,
  getServerConfig,
  resetServerConfig,
} from '@/config/server-config.js';

/**
 * A whole-value placeholder reference an install-time host (an MCPB manifest, a
 * plugin manifest) forwarded verbatim because nothing substituted it. Built
 * rather than written literally so it is unmistakably data, not an interpolation
 * the author forgot to close.
 */
const unsubstituted = (name: string): string => `\${${name}}`;

/** Parse the config with `FAA_REDACT_OWNER_PII` set to `value` (or unset). */
function redactionFor(value: string | undefined): boolean {
  resetServerConfig();
  if (value === undefined) vi.stubEnv('FAA_REDACT_OWNER_PII', undefined);
  else vi.stubEnv('FAA_REDACT_OWNER_PII', value);
  return getServerConfig().redactOwnerPii;
}

afterEach(() => {
  vi.unstubAllEnvs();
  resetServerConfig();
});

describe('FAA_REDACT_OWNER_PII — fail-safe redaction', () => {
  it.each([
    ['unset', undefined],
    ['empty string', ''],
    ['whitespace only', '   '],
    ['unsubstituted placeholder', unsubstituted('FAA_REDACT_OWNER_PII')],
    ['malformed word', 'banana'],
    ['malformed numeric', '2'],
    ['a value that only looks negative', 'FALSE!'],
  ])('resolves to redacted for %s', (_label, value) => {
    expect(redactionFor(value)).toBe(true);
  });

  it.each(['false', 'FALSE', ' false ', '0', 'no', 'off'])(
    'disables redaction for the explicit falsy value %j',
    (value) => {
      expect(redactionFor(value)).toBe(false);
    },
  );

  it.each(['true', 'TRUE', '1', 'yes', 'on'])(
    'keeps redaction on for the explicit truthy value %j',
    (value) => {
      expect(redactionFor(value)).toBe(true);
    },
  );

  it('never throws on a malformed value — a startup failure would be the unsafe outcome', () => {
    resetServerConfig();
    vi.stubEnv('FAA_REDACT_OWNER_PII', '¯\\_(ツ)_/¯');
    expect(() => getServerConfig()).not.toThrow();
  });
});

describe('path and URL fields under env normalization', () => {
  it('falls back to the defaults when the vars are unset', () => {
    resetServerConfig();
    vi.stubEnv('FAA_MIRROR_PATH', undefined);
    vi.stubEnv('FAA_DATABASE_URL', undefined);
    const config = getServerConfig();
    expect(config.mirrorPath).toBe(DEFAULT_MIRROR_PATH);
    expect(config.databaseUrl).toBe(DEFAULT_DATABASE_URL);
  });

  it('reads an empty string and an unsubstituted placeholder as unset, not as a bad value', () => {
    resetServerConfig();
    vi.stubEnv('FAA_MIRROR_PATH', '');
    vi.stubEnv('FAA_DATABASE_URL', unsubstituted('FAA_DATABASE_URL'));
    const config = getServerConfig();
    expect(config.mirrorPath).toBe(DEFAULT_MIRROR_PATH);
    expect(config.databaseUrl).toBe(DEFAULT_DATABASE_URL);
  });

  it('honours a supplied path', () => {
    resetServerConfig();
    vi.stubEnv('FAA_MIRROR_PATH', '/var/lib/faa/registry.db');
    expect(getServerConfig().mirrorPath).toBe('/var/lib/faa/registry.db');
  });
});

describe('NTSB_API_KEY', () => {
  it.each([undefined, '', '   ', unsubstituted('NTSB_API_KEY')])(
    'treats %j as unconfigured',
    (value) => {
      // Complete the framework's once-per-process .env load before simulating absence.
      vi.stubEnv('NTSB_API_KEY', '');
      getServerConfig();
      resetServerConfig();
      vi.stubEnv('NTSB_API_KEY', value);
      expect(getServerConfig().ntsbApiKey === undefined).toBe(true);
    },
  );

  it('trims the subscription key', () => {
    vi.stubEnv('NTSB_API_KEY', ' operator-key ');
    expect(getServerConfig().ntsbApiKey === 'operator-key').toBe(true);
  });
});

describe('FAA_CLAMP_LIMITS', () => {
  it.each([undefined, '', '   ', unsubstituted('FAA_CLAMP_LIMITS'), 'true'])(
    'enables clamping for %j',
    (value) => {
      vi.stubEnv('FAA_CLAMP_LIMITS', value);
      expect(getServerConfig().clampLimits).toBe(true);
    },
  );

  it('restores the strict ceiling with false', () => {
    vi.stubEnv('FAA_CLAMP_LIMITS', 'false');
    expect(getServerConfig().clampLimits).toBe(false);
  });

  it('rejects malformed values', () => {
    vi.stubEnv('FAA_CLAMP_LIMITS', 'sometimes');
    expect(() => getServerConfig()).toThrow(/clampLimits|FAA_CLAMP_LIMITS/);
  });
});

/**
 * The search `limit` schema and the clamp both follow FAA_CLAMP_LIMITS. Each case
 * imports fresh module copies, so the schema resolves against the env it stubs.
 */
describe('FAA_CLAMP_LIMITS — search limit contract', () => {
  async function freshSearch() {
    vi.resetModules();
    const [{ searchRegistrationsTool }, { applySearchLimit }] = await Promise.all([
      import('@/mcp-server/tools/definitions/search-registrations.tool.js'),
      import('@/mcp-server/tools/definitions/_search-page.js'),
    ]);
    const limit = searchRegistrationsTool.input.shape.limit;
    const advertised = z.toJSONSchema(searchRegistrationsTool.input, { io: 'input' }).properties
      ?.limit;
    const clamp = (requested: number) =>
      applySearchLimit(createMockContext(), 'faa_search_registrations', requested);
    return { limit, advertised, clamp };
  }

  it('advertises no maximum and clamps an oversized limit by default', async () => {
    vi.stubEnv('FAA_CLAMP_LIMITS', undefined);
    const { limit, advertised, clamp } = await freshSearch();
    expect(advertised).toMatchObject({ type: 'integer', minimum: 1, default: 25 });
    expect(advertised).not.toHaveProperty('maximum');
    expect(advertised).toMatchObject({
      description: expect.stringMatching(/1000[\s\S]*850 KB[\s\S]*465 KB/),
    });
    expect(limit.parse(1500)).toBe(1500);
    expect(clamp(1000)).toEqual({ limit: 1000 });
    expect(clamp(1500)).toEqual({ limit: 1000, notice: 'Requested limit 1500; applied 1000.' });
  });

  it('advertises and enforces the 1000 ceiling with false', async () => {
    vi.stubEnv('FAA_CLAMP_LIMITS', 'false');
    const { limit, advertised, clamp } = await freshSearch();
    expect(advertised).toMatchObject({
      type: 'integer',
      minimum: 1,
      maximum: 1000,
      default: 25,
      description: expect.stringMatching(
        /^Page size from 1 to 1000 \(default 25\)\.[\s\S]*850 KB[\s\S]*465 KB/,
      ),
    });
    expect(limit.safeParse(1000).success).toBe(true);
    expect(limit.safeParse(1001).success).toBe(false);
    expect(clamp(1000)).toEqual({ limit: 1000 });
  });

  it.each([
    ['FAA_CLAMP_LIMITS', 'maybe'],
    ['FAA_DATABASE_URL', 'not-a-url'],
  ])('imports every definition without reading a malformed %s', async (name, value) => {
    vi.stubEnv(name, value);
    vi.resetModules();
    const [{ allToolDefinitions }, { allResourceDefinitions }] = await Promise.all([
      import('@/mcp-server/tools/definitions/index.js'),
      import('@/mcp-server/resources/definitions/index.js'),
    ]);
    expect(allToolDefinitions.length).toBeGreaterThan(0);
    expect(allResourceDefinitions.length).toBeGreaterThan(0);
    // The value still fails, at the first read: setup() in production.
    expect(() => getServerConfig()).toThrow(name);
  });
});
