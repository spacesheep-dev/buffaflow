// pglite-socket serves every client from one Postgres session, so a parameterised query (Parse, Bind, Execute: several
// messages) from one client can be split by another client's query. Sending each query as one simple-protocol message,
// with its values inlined as literals, keeps it whole. Test-only: real Postgres has a session per connection.
import type { PgDriver, PoolLike } from "../src/index.ts";
import { fromPool } from "../src/index.ts";

function literal(v: unknown): string {
  if (v === null || v === undefined) return "NULL";
  if (typeof v === "number") return Number.isFinite(v) ? String(v) : "NULL";
  if (typeof v === "boolean") return v ? "TRUE" : "FALSE";
  if (typeof v === "string") return `'${v.replace(/'/g, "''")}'`;
  if (Array.isArray(v)) return `ARRAY[${v.map(literal).join(", ")}]::text[]`;
  if (v instanceof Uint8Array) return `'\\x${Buffer.from(v).toString("hex")}'::bytea`;
  throw new Error(`can't inline ${typeof v}`);
}

const inline = (sql: string, params?: unknown[]) =>
  params?.length ? sql.replace(/\$(\d+)/g, (_, n: string) => literal(params[Number(n) - 1])) : sql;

export function inlineDriver(pool: PoolLike): PgDriver {
  const d = fromPool({
    query: (sql, params) => pool.query(inline(sql, params)),
    async connect() {
      const c = await pool.connect();
      return { query: (sql: string, params?: unknown[]) => c.query(inline(sql, params)), release: (e?: Error | boolean) => c.release(e), on: c.on.bind(c) };
    },
  });
  return { query: d.query, transaction: d.transaction };
}
