import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

/**
 * Runs the real build line from package.json with stand-ins for `prisma` and
 * `next` that only write down how they were called. PATH leaves out
 * node_modules/.bin, so the real commands cannot run and no database is touched.
 */

const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const buildLine: string = JSON.parse(readFileSync(path.join(repoRoot, "package.json"), "utf8")).scripts.build;

function runWithStandIns(
  t: TestContext,
  command: string,
  { vercelEnv, onMigrate = "exit 0", prismaExists = true }: { vercelEnv?: string; onMigrate?: string; prismaExists?: boolean },
) {
  const bin = mkdtempSync(path.join(tmpdir(), "attend-build-"));
  t.after(() => rmSync(bin, { recursive: true, force: true }));
  const log = path.join(bin, "calls.log");

  const standIn = (name: string, body = "") => {
    const file = path.join(bin, name);
    writeFileSync(file, `#!/bin/sh\necho "${name} $*" >> "$CALLS_LOG"\n${body}\n`);
    chmodSync(file, 0o755);
  };
  if (prismaExists) {
    standIn("prisma", `if [ "$1" = migrate ]; then echo "migration output"; ${onMigrate}; fi`);
  }
  standIn("next");

  const env: NodeJS.ProcessEnv = {
    NODE_ENV: "test",
    // Without a stand-in, a prisma installed on this machine must not be found.
    PATH: prismaExists ? [bin, path.dirname(process.execPath), "/usr/bin", "/bin"].join(path.delimiter) : bin,
    CALLS_LOG: log,
  };
  if (vercelEnv !== undefined) env.VERCEL_ENV = vercelEnv;

  const result = spawnSync(command, { cwd: repoRoot, env, shell: true, encoding: "utf8" });
  return {
    status: result.status,
    output: result.stdout,
    calls: existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [],
  };
}

const migratingBuild = ["prisma generate", "prisma migrate deploy", "next build"];

test("a production build migrates once, between generate and next build", (t) => {
  const build = runWithStandIns(t, buildLine, { vercelEnv: "production" });

  assert.equal(build.status, 0);
  assert.deepEqual(build.calls, migratingBuild);
  assert.match(build.output, /migration output/);
});

test("a build with VERCEL_ENV unset or empty migrates, as local and CI builds do", (t) => {
  for (const vercelEnv of [undefined, ""]) {
    const build = runWithStandIns(t, buildLine, { vercelEnv });

    assert.equal(build.status, 0);
    assert.deepEqual(build.calls, migratingBuild);
  }
});

test("a preview build leaves the database alone, says so and goes on", (t) => {
  const build = runWithStandIns(t, buildLine, { vercelEnv: "preview" });

  assert.equal(build.status, 0);
  assert.deepEqual(build.calls, ["prisma generate", "next build"]);
  assert.equal(build.output, "Skipping prisma migrate deploy: VERCEL_ENV is preview, not production.\n");
});

test("a failed or killed migration stops the production build before next build", (t) => {
  for (const onMigrate of ["exit 3", "kill -KILL $$"]) {
    const build = runWithStandIns(t, buildLine, { vercelEnv: "production", onMigrate });

    assert.notEqual(build.status, 0, onMigrate);
    assert.deepEqual(build.calls, ["prisma generate", "prisma migrate deploy"], onMigrate);
  }
});

test("a migration command that cannot start fails the step", (t) => {
  const step = runWithStandIns(t, `"${process.execPath}" scripts/migrate-for-build.mjs`, { vercelEnv: "production", prismaExists: false });

  assert.equal(step.status, 127); // the shell's "command not found"
});
