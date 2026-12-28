// The migration step of `pnpm build`. Every preview shares one database, so a
// preview build must not change it: on Vercel only a production build migrates.
//
// VERCEL_ENV is unset on a laptop and in CI, and there the migration still runs.
// Skipping needs a value that is not "production", so if the variable ever goes
// missing, production still gets its migrations.
import { spawnSync } from "node:child_process";

const vercelEnv = process.env.VERCEL_ENV;

if (vercelEnv && vercelEnv !== "production") {
  console.log(`Skipping prisma migrate deploy: VERCEL_ENV is ${vercelEnv}, not production.`);
} else {
  // Through a shell, as the build line ran it before. A missing command is then
  // a non-zero status, and a null status (killed by a signal) must fail too.
  const migration = spawnSync("prisma migrate deploy", { shell: true, stdio: "inherit" });
  process.exitCode = migration.status ?? 1;
}
