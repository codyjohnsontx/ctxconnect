import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, it } from "node:test";
import { ConsentMethod } from "../src/generated/prisma/enums";
import { consentMethodRules } from "../src/lib/consent";

// The consent ledger is evidence, so who may write to it and what a write must
// carry is held over the source as well as by the database: one writer, no
// update, no delete, and every caller naming when the customer acted and what
// the record rests on.

const root = join(__dirname, "..");

function sources(directory: string): string[] {
  return readdirSync(join(root, directory), { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);

    if (entry.isDirectory()) {
      return path === join("src", "generated") ? [] : sources(path);
    }

    return /\.tsx?$/.test(entry.name) ? [path] : [];
  });
}

const files = [...sources("src"), ...sources("prisma"), ...sources("scripts")].map((path) => ({
  path: relative("", path),
  source: readFileSync(join(root, path), "utf8"),
}));

/** The argument text of every call to `name`, read to its matching bracket. */
function calls(source: string, name: RegExp): string[] {
  return [...source.matchAll(name)].map((match) => {
    const start = match.index + match[0].length;
    let depth = 1;
    let end = start;

    while (depth > 0 && end < source.length) {
      depth += source[end] === "(" ? 1 : source[end] === ")" ? -1 : 0;
      end += 1;
    }

    return source.slice(start, end - 1);
  });
}

describe("how a consent event is written", () => {
  it("is created in one place, with the number, the date and the evidence", () => {
    const writes = files.flatMap(({ path, source }) =>
      calls(source, /\bconsentEvent\s*\.\s*create\w*\s*\(/g).map((args) => ({ path, args })),
    );

    assert.deepEqual(
      writes.map((write) => write.path),
      [join("src", "lib", "consent-ledger.ts")],
    );
    for (const field of ["phone", "occurredAt", "messageId", "recordedByUserId", "evidence", "providerRef"]) {
      assert.match(writes[0].args, new RegExp(`\\b${field}:`), field);
    }
  });

  it("is never updated or deleted, through Prisma or in SQL", () => {
    for (const { path, source } of files) {
      assert.doesNotMatch(source, /\bconsentEvent\s*\.\s*(update|delete|upsert)/, path);
      assert.doesNotMatch(source, /(UPDATE|DELETE\s+FROM|TRUNCATE|INSERT\s+INTO)\s+(TABLE\s+)?"ConsentEvent"/i, path);
    }
  });

  it("is asked for with a date, and with the evidence its method needs", () => {
    const requests = files.flatMap(({ path, source }) =>
      path === join("src", "lib", "consent-ledger.ts")
        ? []
        : calls(source, /\brecordConsentEvent\s*\(/g).map((args) => ({ path, args })),
    );

    assert.ok(requests.length >= 5, "the scan finds the callers");
    for (const { path, args } of requests) {
      assert.match(args, /\boccurredAt\b/, `${path} does not say when the customer acted`);

      const named = Object.values(ConsentMethod).filter((method) => args.includes(`ConsentMethod.${method}`));
      const staff = named.length === 0 ? /recordedByUserId/.test(args) : named.some((method) => consentMethodRules[method].staffRecorded);

      if (staff) {
        assert.match(args, /\brecordedByUserId\b/, `${path} does not say who recorded it`);
        assert.match(args, /\bevidence\b/, `${path} gives no evidence`);
      } else {
        assert.match(args, /\b(messageId|providerRef|evidence)\b/, `${path} names nothing the event rests on`);
      }
    }
  });
});
