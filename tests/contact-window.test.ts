import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CONTACT_WINDOW } from "../src/lib/send-gate";
import { COMMON_TIME_ZONES, isTimeZone, otherTimeZones, timeZoneLabel, wallClockAt } from "../src/lib/time-zones";

// The hours a text the store starts may go, on the customer's wall clock:
// 8am to 9pm, every day of the week. Every instant here is written in UTC and
// every zone is named, so neither the hour nor the zone of the machine running
// this can change an answer.

const CENTRAL = "America/Chicago";
const MOUNTAIN = "America/Denver";

function at(iso: string, timeZone = CENTRAL) {
  const window = CONTACT_WINDOW(new Date(iso), timeZone);

  return window.open ? "open" : `opens ${window.opensAt.toISOString()}`;
}

describe("the hours a customer may be texted", () => {
  it("opens at 8am and closes at 9pm, to the minute", () => {
    // Tuesday 2026-10-20, Central daylight time (UTC-5).
    assert.equal(at("2026-10-20T12:59:59.999Z"), "opens 2026-10-20T13:00:00.000Z"); // 07:59
    assert.equal(at("2026-10-20T13:00:00Z"), "open"); // 08:00
    assert.equal(at("2026-10-21T01:59:59.999Z"), "open"); // 20:59
    assert.equal(at("2026-10-21T02:00:00Z"), "opens 2026-10-21T13:00:00.000Z"); // 21:00, opens Wednesday 08:00
    assert.equal(at("2026-10-21T05:00:00Z"), "opens 2026-10-21T13:00:00.000Z"); // midnight, already Wednesday
  });

  it("treats Sunday like any other day", () => {
    // Sunday 2026-10-18.
    assert.equal(at("2026-10-18T12:59:00Z"), "opens 2026-10-18T13:00:00.000Z"); // 07:59
    assert.equal(at("2026-10-18T13:00:00Z"), "open"); // 08:00
    assert.equal(at("2026-10-19T01:59:00Z"), "open"); // 20:59
    assert.equal(at("2026-10-19T02:00:00Z"), "opens 2026-10-19T13:00:00.000Z"); // 21:00
  });

  it("follows the wall clock on the days the clocks change", () => {
    // 2026-03-08: Central goes from UTC-6 to UTC-5 at 02:00.
    assert.equal(at("2026-03-08T03:00:00Z"), "opens 2026-03-08T13:00:00.000Z"); // Saturday 21:00, before the change
    assert.equal(at("2026-03-08T12:59:00Z"), "opens 2026-03-08T13:00:00.000Z"); // 07:59
    assert.equal(at("2026-03-08T13:00:00Z"), "open"); // 08:00
    assert.equal(at("2026-03-09T01:59:00Z"), "open"); // 20:59
    assert.equal(at("2026-03-09T02:00:00Z"), "opens 2026-03-09T13:00:00.000Z"); // 21:00

    // 2026-11-01: Central goes back from UTC-5 to UTC-6 at 02:00.
    assert.equal(at("2026-11-01T02:00:00Z"), "opens 2026-11-01T14:00:00.000Z"); // Saturday 21:00, before the change
    assert.equal(at("2026-11-01T13:59:00Z"), "opens 2026-11-01T14:00:00.000Z"); // 07:59
    assert.equal(at("2026-11-01T14:00:00Z"), "open"); // 08:00
    assert.equal(at("2026-11-02T02:59:00Z"), "open"); // 20:59
    assert.equal(at("2026-11-02T03:00:00Z"), "opens 2026-11-02T14:00:00.000Z"); // 21:00
  });

  it("asks the customer's clock, not the store's", () => {
    const halfPastEightCentral = "2026-10-20T13:30:00Z";

    assert.equal(at(halfPastEightCentral, CENTRAL), "open");
    assert.equal(at(halfPastEightCentral, MOUNTAIN), "opens 2026-10-20T14:00:00.000Z");
  });

  it("carries the opening over the end of a month and of a year", () => {
    assert.equal(at("2026-11-01T03:30:00Z", MOUNTAIN), "opens 2026-11-01T15:00:00.000Z"); // 31 October 21:30
    assert.equal(at("2027-01-01T04:00:00Z"), "opens 2027-01-01T14:00:00.000Z"); // 31 December 22:00
  });

  it("always names the next moment the window is open, wherever the customer is", () => {
    const zones = [
      ...COMMON_TIME_ZONES.map(({ id }) => id),
      "Asia/Kathmandu",
      "Australia/Lord_Howe",
      "Pacific/Auckland",
      "Pacific/Kiritimati",
      "Europe/London",
    ];
    const from = Date.UTC(2026, 0, 1);
    const step = 7 * 60 * 60 * 1000 + 13 * 60 * 1000;

    for (const timeZone of zones) {
      for (let now = from; now < from + 366 * 24 * 60 * 60 * 1000; now += step) {
        const window = CONTACT_WINDOW(new Date(now), timeZone);

        if (window.open) {
          continue;
        }

        const where = `${timeZone} at ${new Date(now).toISOString()}`;
        const wait = window.opensAt.getTime() - now;
        const { hour, minute, second } = wallClockAt(window.opensAt, timeZone);

        assert.ok(wait > 0 && wait <= 12 * 60 * 60 * 1000, `${where} waits ${wait}ms`);
        assert.deepEqual({ hour, minute, second }, { hour: 8, minute: 0, second: 0 }, where);
        assert.ok(CONTACT_WINDOW(window.opensAt, timeZone).open, where);
      }
    }
  });
});

describe("the zones a customer card offers", () => {
  it("offers only zones a clock can be read in", () => {
    for (const { id } of COMMON_TIME_ZONES) {
      assert.ok(isTimeZone(id), id);
    }
  });

  it("knows a real zone from a typo, an abbreviation nobody defined and a bare offset", () => {
    assert.ok(isTimeZone("Europe/London"));

    for (const value of ["America/Phonix", "Central", "-06:00", ""]) {
      assert.ok(!isTimeZone(value), value);
    }
  });

  it("lists the rest of the world once, and nothing on a browser that cannot list zones", (t) => {
    const others = otherTimeZones();
    assert.ok(others.includes("Europe/London"));
    assert.ok(!others.includes("America/Chicago"));

    const original = Intl.supportedValuesOf;
    t.after(() => {
      Intl.supportedValuesOf = original;
    });
    (Intl as { supportedValuesOf?: unknown }).supportedValuesOf = undefined;

    assert.deepEqual(otherTimeZones(), []);
  });

  it("says a common zone the way an advisor would, and any other by its name", () => {
    assert.equal(timeZoneLabel("America/Denver"), "Mountain");
    assert.equal(timeZoneLabel("America/Port_of_Spain"), "America/Port of Spain");
  });
});
