import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import {
  dealershipTimeZone,
  endOfDealershipDay,
  startOfDealershipDay,
} from "../src/lib/dealership-day";

// A due date is an instant, and an instant is not a day until something picks a
// timezone to read it in. Three surfaces used to pick the server's, which is
// UTC on Vercel and never the advisor's: the Command Center "due today" metric
// and its list, the sweep that raises FOLLOW_UP_DUE, and the printed due date.
//
// Reproduced with the server in UTC and the browser in America/Chicago: a
// follow-up she set for 8pm dropped out of "due today" and never alerted,
// because the instant it names is after midnight UTC, and one she set for 10pm
// the night before printed as "due 8/31/2026, 3:00:00 AM" - the wrong day.
//
// The first two are answered on the dealership's day, below. The third is the
// viewer's own clock, and is pinned by the render scan at the bottom.

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

/** What `timeZone` reads on the wall at `instant`, to the second. */
function wallClock(instant: Date, timeZone: string) {
  return new Intl.DateTimeFormat("en-US", {
    timeZone,
    dateStyle: "short",
    timeStyle: "medium",
    hourCycle: "h23",
  }).format(instant);
}

describe("when the dealership's day ends", () => {
  it("closes the day the advisor is standing in, not the one the server is", () => {
    // Her Monday afternoon; the server's Monday evening. Both agree it is the
    // 31st, and they disagree about when the 31st runs out.
    const now = new Date("2026-08-31T20:24:58.000Z");

    assert.equal(
      endOfDealershipDay(now, "America/Chicago").toISOString(),
      "2026-09-01T04:59:59.999Z",
    );
  });

  it("keeps an evening follow-up on the day it was set for", () => {
    // The reproduction, as a comparison the Prisma `lte` makes for real.
    const now = new Date("2026-08-31T20:24:58.000Z");
    const pickedAtEightPmCentral = new Date("2026-09-01T01:00:00.000Z");

    assert.ok(pickedAtEightPmCentral <= endOfDealershipDay(now, "America/Chicago"));

    // And what the server's own day used to say about the same follow-up.
    const serverDayEndInUtc = new Date("2026-08-31T23:59:59.999Z");
    assert.ok(pickedAtEightPmCentral > serverDayEndInUtc);
  });

  it("reads the offset in force at the end of the day, not the one in force now", () => {
    // The clocks move at 02:00 on both of these, so the offset at midday is not
    // the offset at midnight and a single reading is an hour out.
    assert.equal(
      endOfDealershipDay(new Date("2026-03-08T07:00:00.000Z"), "America/Chicago").toISOString(),
      "2026-03-09T04:59:59.999Z",
    );
    assert.equal(
      endOfDealershipDay(new Date("2026-11-01T06:00:00.000Z"), "America/Chicago").toISOString(),
      "2026-11-02T05:59:59.999Z",
    );
  });

  it("lands on the last moment of that day in every zone it is given", () => {
    const now = new Date("2026-08-31T20:24:58.000Z");

    // Behind UTC, ahead of it, half an hour off it, and a full day ahead: the
    // offset is read rather than assumed, so none of these is a special case.
    for (const timeZone of [
      "America/Chicago",
      "UTC",
      "Europe/Berlin",
      "Asia/Kolkata",
      "Pacific/Kiritimati",
    ]) {
      const end = endOfDealershipDay(now, timeZone);

      assert.match(wallClock(end, timeZone), /23:59:59$/, `${timeZone} does not end at midnight`);
      assert.equal(
        wallClock(end, timeZone).split(",")[0],
        wallClock(now, timeZone).split(",")[0],
        `${timeZone} ends on a different day than it is`,
      );
    }
  });
});

describe("when the dealership's day begins", () => {
  it("opens the day the advisor is standing in, not the one the server is", () => {
    // 00:30 UTC on the 1st is still the evening of the 31st in Chicago, so a
    // message sent then is one of the 31st's.
    const now = new Date("2026-09-01T00:30:00.000Z");

    assert.equal(
      startOfDealershipDay(now, { timeZone: "America/Chicago" }).toISOString(),
      "2026-08-31T05:00:00.000Z",
    );
  });

  it("counts days back in calendar days, so a window across a clock change starts at midnight", () => {
    // Chicago falls back on 1 November; 14 days before the 10th is 27 October,
    // which was on daylight time.
    const start = startOfDealershipDay(new Date("2026-11-10T18:00:00.000Z"), {
      daysBack: 14,
      timeZone: "America/Chicago",
    });

    assert.equal(start.toISOString(), "2026-10-27T05:00:00.000Z");
    assert.match(wallClock(start, "America/Chicago"), /, 00:00:00$/);
  });

  it("opens at the first midnight when the clocks fall back across midnight", () => {
    // Atlantic/Azores falls back at 01:00Z on 25 October 2026, so its wall
    // reads 00:00 at 00:00Z and again at 01:00Z. Asked before and after the
    // change, the day still starts at the first one.
    for (const now of ["2026-10-25T00:30:00.000Z", "2026-10-25T12:00:00.000Z"]) {
      assert.equal(
        startOfDealershipDay(new Date(now), { timeZone: "Atlantic/Azores" }).toISOString(),
        "2026-10-25T00:00:00.000Z",
        `asked at ${now}`,
      );
    }
  });

  it("lands on the first moment of that day in every zone it is given", () => {
    const now = new Date("2026-08-31T20:24:58.000Z");

    for (const timeZone of [
      "America/Chicago",
      "UTC",
      "Europe/Berlin",
      "Asia/Kolkata",
      "Pacific/Kiritimati",
    ]) {
      const start = startOfDealershipDay(now, { timeZone });

      assert.match(wallClock(start, timeZone), /, 00:00:00$/, `${timeZone} does not start at midnight`);
      assert.equal(
        wallClock(start, timeZone).split(",")[0],
        wallClock(now, timeZone).split(",")[0],
        `${timeZone} starts on a different day than it is`,
      );
      // The day it opens is the day endOfDealershipDay closes.
      assert.equal(endOfDealershipDay(start, timeZone).getTime(), endOfDealershipDay(now, timeZone).getTime());
    }
  });
});

describe("which zone the dealership keeps", () => {
  it("defaults to the dealership's own", () => {
    assert.equal(dealershipTimeZone(), "America/Chicago");
  });

  it("takes a configured zone, and ignores a blank one", () => {
    const configured = process.env.DEALERSHIP_TIME_ZONE;

    try {
      process.env.DEALERSHIP_TIME_ZONE = " Europe/Berlin ";
      assert.equal(dealershipTimeZone(), "Europe/Berlin");

      // Unset and set-to-nothing are the same statement, and neither of them
      // means "read the server's clock".
      process.env.DEALERSHIP_TIME_ZONE = "   ";
      assert.equal(dealershipTimeZone(), "America/Chicago");
    } finally {
      if (configured === undefined) {
        delete process.env.DEALERSHIP_TIME_ZONE;
      } else {
        process.env.DEALERSHIP_TIME_ZONE = configured;
      }
    }
  });

  // Blank and wrong are different statements. Blank means "keep the default";
  // wrong is a typo, and falling back to Central for it would be this whole
  // defect again, counted silently in a zone nobody chose.
  it("refuses a zone that is not one, rather than quietly keeping Central", () => {
    const configured = process.env.DEALERSHIP_TIME_ZONE;

    try {
      for (const typo of ["Central", "America/Phonix"]) {
        process.env.DEALERSHIP_TIME_ZONE = typo;

        assert.throws(dealershipTimeZone, (error: unknown) => {
          assert.ok(error instanceof Error);
          // The message has to be the whole fix: which variable, what it says
          // now, and what a right answer looks like.
          assert.match(error.message, /DEALERSHIP_TIME_ZONE/);
          assert.match(error.message, new RegExp(typo));
          assert.match(error.message, /IANA/);
          assert.match(error.message, /America\/Chicago/);
          return true;
        });
      }
    } finally {
      if (configured === undefined) {
        delete process.env.DEALERSHIP_TIME_ZONE;
      } else {
        process.env.DEALERSHIP_TIME_ZONE = configured;
      }
    }
  });
});

function read(...segments: string[]) {
  return readFileSync(join(repoRoot, ...segments), "utf8");
}

describe("the surfaces that decide whether a follow-up is due today", () => {
  it("asks the dealership's day for the Command Center metric and its list", () => {
    const data = read("src", "lib", "data.ts");

    assert.match(data, /endOfDealershipDay\(now\)/);
    // Both the count and the list have to read the same boundary; they sat on
    // the same screen disagreeing once already.
    assert.equal(data.match(/dueDate: \{ gte: now, lte: dueDayEnd \}/g)?.length, 2);
  });

  it("asks the dealership's day for the alert sweep", () => {
    const notifications = read("src", "lib", "notifications.ts");

    assert.match(notifications, /endOfDealershipDay\(now\)/);
    // The sweep has no viewer, so a server-clock day boundary here is not a
    // fallback - it is the bug.
    assert.doesNotMatch(notifications, /setHours\(/);
  });
});

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);

    if (entry.isDirectory()) {
      // Generated Prisma client, not authored source.
      return entry.name === "generated" ? [] : sourceFiles(path);
    }

    return /\.(ts|tsx)$/.test(entry.name) ? [path] : [];
  });
}

/**
 * Anything that turns a moment into words a person reads. `toLocaleString` is
 * only counted on a value the schema names like a moment - `dueDate`,
 * `createdAt` - because it is also how a mileage gets its thousands separator.
 *
 * date-fns is already a dependency, so `import { format } from "date-fns"` is
 * the likeliest way this comes back; `formatDistanceToNow` is deliberately not
 * matched, because it measures the gap between two instants and has no timezone
 * in it. The last one is a formatter built and read in one breath, which is a
 * render; a formatter built once at module scope and called from a named
 * helper is caught at that helper's call sites instead.
 *
 * `opensAt`, when a customer may be texted again, is held to more: any
 * formatter at all, whatever it is called and even with the customer's zone
 * passed in. It has two clocks and the server knows only one of them.
 */
const rendersAMoment = [
  /\.toLocaleDateString\s*\(/,
  /\.toLocaleTimeString\s*\(/,
  /\b\w*(Date|At)\??\.toLocaleString\s*\(/,
  /(?<!function )\bformatTimestamp\s*\(/,
  /import\s*\{[^}]*(?<![\w$])(?:formatDate|lightFormat|format)(?![\w$])[^}]*\}\s*from\s*["']date-fns(?:\/[^"']*)?["']/,
  /(?:new\s+)?Intl\.DateTimeFormat\([^;]*?\)\s*\.format\s*\(/,
  /\bformat\w*\s*\(\s*(?:\w+\s*[?!]?\.\s*)*opensAt\b/i,
  /\bopensAt\s*[?!]?\.\s*to(?!ISOString\b|JSON\b)\w*String\s*\(/,
  /\$\{\s*(?:\w+\s*[?!]?\.\s*)*opensAt\s*\}/,
];

describe("nothing prints a moment on the server's clock", () => {
  it("leaves every rendering of a moment to a client component", () => {
    // A server render has no idea what clock the advisor is reading, so the
    // only honest thing it can send is the instant. LocalTimestamp is where a
    // moment becomes words.
    const offenders = sourceFiles(join(repoRoot, "src"))
      .filter((path) => !/^\s*["']use client["']/.test(readFileSync(path, "utf8")))
      .filter((path) => rendersAMoment.some((pattern) => pattern.test(readFileSync(path, "utf8"))))
      .map((path) => relative(repoRoot, path));

    assert.deepEqual(offenders, []);
  });

  it("knows the ways the opening time would be printed", () => {
    const caught = (line: string) => rendersAMoment.some((pattern) => pattern.test(line));

    for (const line of [
      "formatTimestamp(block.opensAt, zone)",
      "timeFormat.format(refusal.opensAt)",
      "formatter.formatToParts(opensAt)",
      "opensAt?.toLocaleTimeString()",
      "block.opensAt.toString()",
      "`Texting opens again ${block.opensAt}`",
    ]) {
      assert.ok(caught(line), line);
    }

    // Handing the instant to the browser is the right answer.
    for (const line of ["opensAt: block.opensAt.toISOString()", "opensAt: window.opensAt", "opensAt.getTime()"]) {
      assert.ok(!caught(line), line);
    }
  });
});
