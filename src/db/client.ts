import { neon } from "@neondatabase/serverless";
import { drizzle as drizzleNeon } from "drizzle-orm/neon-http";
import { drizzle as drizzleNodePg, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import { getEnv } from "@/env";
import * as schema from "./schema";

/**
 * Driver selection by connection string:
 *
 *  - Neon hosts use the Neon serverless (HTTP) driver — one stateless request
 *    per query, the right shape for Vercel functions (docs/history/DESIGN.md §2.6).
 *  - Any other Postgres (local `localhost:5432`, Docker, RDS, Supabase, …)
 *    uses node-postgres, so a cloned repo runs against a plain local database
 *    with no Neon account. Override auto-detection with DB_DRIVER=neon|pg.
 *
 * Both drivers expose the same drizzle query interface; no interactive
 * transactions are used anywhere — anything needing atomicity uses
 * single-statement upserts or unique constraints (e.g. notifications
 * (jobId, type)) — so behavior is uniform across drivers.
 */
type AppDb = NodePgDatabase<typeof schema>;

let cached: AppDb | null = null;

function isNeonUrl(url: string): boolean {
  const driver = process.env.DB_DRIVER?.trim().toLowerCase();
  if (driver === "neon") return true;
  if (driver === "pg") return false;
  try {
    return new URL(url).hostname.endsWith(".neon.tech");
  } catch {
    return url.includes(".neon.tech");
  }
}

function createDb(): AppDb {
  const url = getEnv().DATABASE_URL;
  if (isNeonUrl(url)) {
    const sql = neon(url);
    // The neon-http and node-postgres drizzle instances are query-compatible
    // for everything this codebase uses; unify on one exported type.
    return drizzleNeon({ client: sql, schema }) as unknown as AppDb;
  }
  const pool = new Pool({ connectionString: url });
  return drizzleNodePg({ client: pool, schema });
}

export function getDb() {
  if (!cached) cached = createDb();
  return cached;
}

export type Db = ReturnType<typeof getDb>;
