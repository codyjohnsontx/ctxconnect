import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { PrismaPg } from "@prisma/adapter-pg";
import { Client } from "pg";

const migrationsDir = join(process.cwd(), "prisma", "migrations");

/**
 * A Postgres schema only one suite can see, built from the migrations.
 *
 * An alert for managers goes to every active manager in the database, and the
 * operational sweep and the Command Center read every open thread, follow-up and
 * brief, so in a shared schema a suite running beside this one could read these
 * rows, then fail on a foreign key or miscount once they were deleted. No order
 * of deleting closes that gap; not being visible does.
 *
 * `shared` still looks where every other suite does.
 */
export async function openOwnSchema(connectionString: string, prefix: string) {
  const schema = `${prefix}_${randomUUID()}`;
  const shared = new Client({ connectionString });
  await shared.connect();

  async function drop() {
    try {
      // A migration that failed part way leaves its transaction open.
      await shared.query("ROLLBACK");
      await shared.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    } finally {
      await shared.end();
    }
  }

  try {
    await build(shared, schema);
  } catch (error) {
    await drop();
    throw error;
  }

  return {
    schema,
    shared,
    drop,
    // `schema` places Prisma's own queries; the search path places raw SQL,
    // which names tables unqualified.
    adapter: new PrismaPg({ connectionString, options: `-c search_path=${schema}` }, { schema }),
  };
}

async function build(client: Client, schema: string) {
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
