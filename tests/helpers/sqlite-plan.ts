/**
 * @fileoverview Shared SQLite query-plan inspection helpers for index-usage tests.
 * @module tests/helpers/sqlite-plan
 */

import type { SqliteHandle, SqlValue } from '@cyanheads/mcp-ts-core/mirror';
import { vi } from 'vitest';

export interface CapturedStatement {
  params: SqlValue[];
  sql: string;
}

/** Run `EXPLAIN QUERY PLAN` for one SQL statement and join its detail lines. */
export function explainQueryPlan(
  prepare: SqliteHandle['prepare'],
  sql: string,
  params: readonly SqlValue[] = [],
): string {
  return prepare<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`)
    .all(...params)
    .map(({ detail }) => detail)
    .join('\n');
}

/**
 * Spy on `handle.prepare` and capture every `all()` or `get()` execution whose
 * SQL matches `matches`. Returns the mutable `issued` list and a `plan()` helper
 * bound to the unwrapped `prepare` so explaining a statement never recurses into
 * the spy. Callers restore mocks via `vi.restoreAllMocks()` in `afterEach`.
 */
export function capturePreparedQueries(
  handle: SqliteHandle,
  matches: (sql: string) => boolean,
): {
  issued: CapturedStatement[];
  plan: (stmt: CapturedStatement) => string;
} {
  const prepare = handle.prepare.bind(handle);
  const issued: CapturedStatement[] = [];
  vi.spyOn(handle, 'prepare').mockImplementation(((sql: string) => {
    const statement = prepare(sql);
    const capture = (params: SqlValue[]) => {
      if (matches(sql)) issued.push({ sql, params });
    };
    return {
      all: (...params: SqlValue[]) => {
        capture(params);
        return statement.all(...params);
      },
      get: (...params: SqlValue[]) => {
        capture(params);
        return statement.get(...params);
      },
      run: (...params: SqlValue[]) => statement.run(...params),
    };
  }) as typeof handle.prepare);

  return {
    issued,
    plan: ({ sql, params }) => explainQueryPlan(prepare, sql, params),
  };
}
