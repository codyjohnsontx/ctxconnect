import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describeRefusal, type SendRefusal } from "../src/lib/send-gate";

// Outside texting hours staff can still write: the box takes the draft and only
// Send is held. Every other block keeps the box shut. The composer is rendered
// here with the gate's own words, for a real account and for a demo visit,
// because the demo is held to the same hours.
const OPENS_AT = new Date("2026-10-21T13:00:00Z");

let render: (reason: SendRefusal | null, demoVisit: string | null) => string;

before(async () => {
  // The composer's note form imports the server actions, which want a URL to
  // build a client with. Nothing here connects.
  process.env.DATABASE_URL ??= "postgresql://unused:unused@127.0.0.1:1/unused";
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
  });
}

describe("where the composer's block comes from", () => {
  const read = (...path: string[]) =>
    readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", ...path), "utf8");

  it("asks the gate for every reader of a thread, the demo included", () => {
    const page = read("src", "app", "(app)", "inbox", "[conversationId]", "page.tsx");

    assert.match(page, /const sendBlock = await previewSendBlock\(/);
    assert.match(page, /sendBlock=\{sendBlock\}/);
  });

  it("holds Send for every block, whatever is in the box", () => {
    // Read from the source: a server render has no draft, and an empty box
    // holds Send by itself.
    const composer = read("src", "components", "message-composer.tsx");

    assert.match(composer, /onClick=\{sendMessage\}\s*disabled=\{Boolean\(sendBlock\) \|\|/);
    assert.match(composer, /async function sendMessage\(\) \{\s*if \(sendBlock \|\|/);
  });

  it("asks again when texting opens, without touching the draft", () => {
    const composer = read("src", "components", "message-composer.tsx");
    const [effect] = composer.match(/useEffect\(\(\) => \{\s*if \(opensAtMs === null\)[\s\S]*?\[opensAtMs, router\]\);/) ?? [];

    assert.ok(effect);
    assert.match(effect, /router\.refresh\(\)/);
    assert.doesNotMatch(effect, /commitDraft|setEdited/);
  });
});
