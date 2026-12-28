import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Client } from "pg";

const migrationsDir = join(process.cwd(), "prisma", "migrations");

/**
 * Builds a Postgres schema of its own from the migrations, for a suite whose rows
 * no other suite may read: an alert for managers goes to every active manager in
 * the schema, and the operational sweep reads every open thread in it.
 */
export async function buildSchema(client: Client, schema: string) {
  await client.query(`CREATE SCHEMA "${schema}"`);
  await client.query(`SET search_path TO "${schema}"`);

  for (const name of readdirSync(migrationsDir).filter((entry) => /^\d/.test(entry)).sort()) {
    const sql = readFileSync(join(migrationsDir, name, "migration.sql"), "utf8");
    // One statement at a time, because Postgres refuses to build an index
    // CONCURRENTLY, or to use a new enum value, inside a multi-statement query.
    // A migration that opens its own transaction runs whole: it asks for one,
    // and the function bodies in it hold semicolons this split would cut at.
    const statements = /^BEGIN;$/m.test(sql) ? [sql] : sql.split(/;\s*$/m);
    for (const statement of statements) {
      await client.query(statement);
    }
  }

  await client.query("RESET search_path");
}
