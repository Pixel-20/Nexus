import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";

/**
 * A stand-in for getDb() in unit tests. Every builder chain
 * (select/update/insert …) is recorded as an Op; awaiting one resolves to the
 * next queued result. db.batch records its items and resolves to the next
 * queued batch result (one array per item).
 */

export type Op = {
  kind: "select" | "update" | "insert";
  table: unknown;
  calls: { method: string; args: unknown[] }[];
};

const dialect = new PgDialect();

/** Renders a where-clause (or any SQL) so tests can check its text and params. */
export function renderSql(value: unknown): { sql: string; params: unknown[] } {
  return dialect.sqlToQuery(value as SQL);
}

export function createFakeDb() {
  const ops: Op[] = [];
  const batches: Op[][] = [];
  const results: unknown[] = [];
  const batchResults: unknown[][] = [];

  function builder(kind: Op["kind"], table?: unknown) {
    const op: Op = { kind, table, calls: [] };
    const proxy: unknown = new Proxy(() => {}, {
      get(_target, prop) {
        if (prop === "__op") return op;
        if (prop === "then") {
          ops.push(op);
          const value = results.length > 0 ? results.shift() : [];
          return (resolve: (v: unknown) => void, reject: (e: unknown) => void) =>
            value instanceof Error ? reject(value) : resolve(value);
        }
        return (...args: unknown[]) => {
          op.calls.push({ method: String(prop), args });
          if (prop === "from" || prop === "innerJoin") op.table ??= args[0];
          return proxy;
        };
      },
    });
    return proxy;
  }

  const db = {
    select: () => builder("select"),
    update: (table: unknown) => builder("update", table),
    insert: (table: unknown) => builder("insert", table),
    batch: async (items: unknown[]) => {
      batches.push(items.map((i) => (i as { __op: Op }).__op));
      return batchResults.shift() ?? items.map(() => []);
    },
  };

  return {
    db,
    ops,
    batches,
    /** Queue results for the next awaited queries, in order. */
    queue: (...values: unknown[]) => results.push(...values),
    queueBatch: (...values: unknown[][]) => batchResults.push(...values),
    reset() {
      ops.length = 0;
      batches.length = 0;
      results.length = 0;
      batchResults.length = 0;
    },
  };
}

/** The args of the first call of `method` in an op. */
export function argsOf(op: Op | undefined, method: string): unknown[] | undefined {
  return op?.calls.find((c) => c.method === method)?.args;
}
