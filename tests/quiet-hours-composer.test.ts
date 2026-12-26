import assert from "node:assert/strict";
import { afterEach, before, describe, it, mock } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describeRefusal, type SendRefusal } from "../src/lib/send-gate";
import { askOnceTextingOpens } from "../src/lib/texting-opens";

// Outside texting hours staff can still write: the box takes the draft and only
// Send is held. Every other block keeps the box shut. The composer is rendered
// here with the gate's own words, for a real account and for a demo visit,
// because the demo is held to the same hours.
const OPENS_AT = new Date("2026-10-21T13:00:00Z");

let render: (reason: SendRefusal | null, demoVisit: string | null) => string;
let suffix: (value: Date, customerTimeZone: string | null) => string;

before(async () => {
  // The composer's note form imports the server actions, which want a URL to
  // build a client with. Nothing here connects.
  process.env.DATABASE_URL ??= "postgresql://unused:unused@127.0.0.1:1/unused";
  // The reader's clock is Central, whatever this machine is set to.
  process.env.TZ = "America/Chicago";
  ({ customerClockSuffix: suffix } = await import("../src/components/local-timestamp"));
  const { MessageComposer } = await import("../src/components/message-composer");
  const { AppRouterContext } = await import("next/dist/shared/lib/app-router-context.shared-runtime");

  render = (reason, demoVisit) =>
    renderToStaticMarkup(
      createElement(
        AppRouterContext.Provider,
        { value: { refresh() {} } as never },
        createElement(MessageComposer, {
          conversationId: "thread-1",
          userId: "user-1",
          customerName: "Grant",
          advisorName: "Alyssa",
          dealershipName: "The store",
          unit: null,
          department: "SERVICE",
          templates: [],
          demoVisit,
          unsentBody: "Your part came in.",
          sendBlock: reason
            ? describeRefusal(
                { reason, opensAt: reason === "QUIET_HOURS" ? OPENS_AT : null },
                { event: null, openReview: null, recipientTimeZone: "America/Denver" },
              )
            : null,
        }),
      ),
    );
});

const boxIsLocked = (html: string) => {
  const [box] = html.match(/<textarea\b[^>]*aria-label="Reply"[^>]*>/) ?? [];
  assert.ok(box, "the reply box is on screen");
  return /\sdisabled(=|\s|>)/.test(box);
};

// The template list on the composer, and the line a locked one points at.
const templateList = (html: string) => {
  const [list] = html.match(/<select\b[^>]*aria-label="Template"[^>]*>/) ?? [];
  assert.ok(list, "the template list is on screen");
  const [, describedBy] = list.match(/aria-describedby="([^"]+)"/) ?? [];
  return { off: /\sdisabled(=|\s|>)/.test(list), describedBy };
};

for (const [who, demoVisit] of [
  ["a real account", null],
  ["the demo", "visit-1"],
] as const) {
  describe(`the composer for ${who}`, () => {
    it("takes a draft outside texting hours, and says why it cannot go yet and when it can", () => {
      const html = render("QUIET_HOURS", demoVisit);

      assert.equal(boxIsLocked(html), false);
      assert.match(html, /outside texting hours/);
      assert.match(html, /Texting opens again/);
      assert.ok(html.includes(OPENS_AT.toISOString()), "the opening is handed over as an instant");
      assert.match(html, /Rewrite it/, "a reply that never went can be put back to work on");
    });

    it("stays shut for a STOP, no consent and an open possible stop request", () => {
      for (const reason of ["REVOKED", "NO_CONSENT", "CONSENT_REVIEW"] as const) {
        assert.equal(boxIsLocked(render(reason, demoVisit)), true, reason);
      }
    });

    it("is open when nothing blocks", () => {
      assert.equal(boxIsLocked(render(null, demoVisit)), false);
    });

    // A template picked into a locked box went into a draft she could neither
    // see to nor change, over whatever was there.
    it("turns the template list off with the box, for every lock, and points it at the reason", () => {
      for (const reason of ["REVOKED", "NO_CONSENT", "CONSENT_REVIEW", "LAPSED", "SEND_UNCONFIRMED"] as const) {
        const html = render(reason, demoVisit);
        const { off, describedBy } = templateList(html);

        assert.equal(boxIsLocked(html), true, reason);
        assert.equal(off, true, reason);
        assert.ok(describedBy, `${reason}: the list names the line that says why`);
        assert.ok(html.includes(`id="${describedBy}"`), `${reason}: that line is on screen`);
      }
    });

    it("leaves the template list on outside texting hours and when nothing blocks", () => {
      for (const reason of ["QUIET_HOURS", null] as const) {
        const { off, describedBy } = templateList(render(reason, demoVisit));

        assert.equal(off, false, String(reason));
        assert.equal(describedBy, undefined, String(reason));
      }
    });
  });
}

describe("the opening time on two clocks", () => {
  it("prints the customer's clock beside the reader's, and once when they agree", () => {
    assert.match(suffix(OPENS_AT, "America/Denver"), /^ your time, Oct 21, 2026, 7:00\sAM theirs$/);
    assert.equal(suffix(OPENS_AT, "America/Chicago"), " your time and theirs");
  });

  it("claims only the reader's clock when this browser does not know the customer's zone", () => {
    assert.equal(suffix(OPENS_AT, "America/Phonix"), " your time");
    assert.equal(suffix(OPENS_AT, null), " your time");
  });
});

describe("a thread left open until texting opens", () => {
  const opensAtMs = OPENS_AT.getTime();
  let stop = () => {};

  function open({ startsAt, reach = async () => {} }: { startsAt: number; reach?: () => Promise<void> }) {
    mock.timers.enable({ apis: ["setTimeout", "Date"], now: startsAt });
    const refresh = mock.fn();
    stop = askOnceTextingOpens(opensAtMs, { reach, refresh });

    return refresh;
  }

  async function pass(seconds: number) {
    for (let second = 0; second < seconds; second += 1) {
      mock.timers.tick(1_000);
      await new Promise((resolve) => setImmediate(resolve));
    }
  }

  afterEach(() => {
    stop();
    mock.timers.reset();
  });

  it("asks nothing before the opening, and asks within seconds of it", async () => {
    const refresh = open({ startsAt: opensAtMs - 10 * 60_000 });

    await pass(10 * 60);
    assert.equal(refresh.mock.callCount(), 0);
    await pass(10);
    assert.equal(refresh.mock.callCount(), 1);
  });

  it("asks again while the answer is still quiet hours, never quickly, until it is stopped", async () => {
    const refresh = open({ startsAt: opensAtMs });

    await pass(10);
    assert.equal(refresh.mock.callCount(), 1);
    await pass(20);
    assert.equal(refresh.mock.callCount(), 1);
    await pass(60);
    assert.equal(refresh.mock.callCount(), 3);
    stop();
    await pass(120);
    assert.equal(refresh.mock.callCount(), 3);
  });

  it("leaves the page alone while the server cannot be reached, then recovers", async () => {
    let online = false;
    const refresh = open({
      startsAt: opensAtMs,
      reach: async () => {
        if (!online) {
          throw new TypeError("Failed to fetch");
        }
      },
    });

    await pass(90);
    assert.equal(refresh.mock.callCount(), 0);
    online = true;
    await pass(30);
    assert.equal(refresh.mock.callCount(), 1);
  });
});
