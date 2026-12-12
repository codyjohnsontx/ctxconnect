import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { briefDraftFrom, readBriefStream, readPartialJsonObject } from "../src/lib/ai/brief-draft";

// The panel shows the brief while the model is still writing it, from JSON
// text that stops anywhere. These pin that every prefix reads as a prefix of
// the answer - never a value that is not there, never a throw - and that the
// stream around it reports a lost ending rather than inventing one.

const brief = {
  summary: 'Rider says "the bike pulls left" at 40 mph, café racer.\nWants it back 🏍️ by Friday.',
  customerNeed: "A diagnosis and a pickup date.",
  riskLevel: "HIGH",
  riskReasons: ["Waiting on staff, 3 hours.", "Safety: {steering}"],
  escalationRecommended: false,
  escalationReason: null,
  suggestedDepartment: "SERVICE",
  suggestedNextAction: "Book a steering inspection.",
  suggestedReply: "Hi Sam, we can look at it tomorrow at 9.",
  suggestedTaskTitle: null,
  confidence: 82,
};

function prefixes(text: string) {
  return Array.from({ length: text.length + 1 }, (_, length) => text.slice(0, length));
}

describe("readPartialJsonObject", () => {
  for (const [label, text] of [
    ["minified", JSON.stringify(brief)],
    ["indented", JSON.stringify(brief, null, 2)],
  ] as const) {
    it(`reads every prefix of ${label} JSON as part of the answer`, () => {
      for (const prefix of prefixes(text)) {
        const fields = readPartialJsonObject(prefix);

        for (const [key, value] of Object.entries(fields)) {
          const whole = brief[key as keyof typeof brief];

          if (typeof value === "string" && typeof whole === "string") {
            assert.ok(whole.startsWith(value), `${key} ${JSON.stringify(value)} is not a prefix`);
          } else {
            assert.deepEqual(value, whole, `${key} read before it was finished`);
          }
        }
      }

      assert.deepEqual(readPartialJsonObject(text), brief);
    });
  }

  it("holds back a number or literal that may still be growing", () => {
    assert.equal("confidence" in readPartialJsonObject('{"confidence": 8'), false);
    assert.equal(readPartialJsonObject('{"confidence": 82}').confidence, 82);
    assert.equal("escalationReason" in readPartialJsonObject('{"escalationReason": nul'), false);
  });

  it("reads nothing out of text that is not an object", () => {
    assert.deepEqual(readPartialJsonObject(""), {});
    assert.deepEqual(readPartialJsonObject("Sorry, I can't"), {});
  });
});

describe("briefDraftFrom", () => {
  it("waits for the summary's first words", () => {
    assert.equal(briefDraftFrom('{"summary": "'), null);
    assert.equal(briefDraftFrom('{"summary": "  '), null);
    assert.deepEqual(briefDraftFrom('{"summary": "Rider'), { summary: "Rider" });
  });

  it("shows a reply only once it has begun, and a null reply as none", () => {
    const upToReply = JSON.stringify(brief).split('"suggestedReply":')[0];

    assert.equal(briefDraftFrom(`${upToReply}"suggestedReply":"`)?.suggestedReply, undefined);
    assert.equal(briefDraftFrom(`${upToReply}"suggestedReply":"Hi`)?.suggestedReply, "Hi");
    assert.equal(briefDraftFrom(`${upToReply}"suggestedReply":null,`)?.suggestedReply, null);
  });
});

function streamOf(parts: string[]) {
  const encoder = new TextEncoder();

  return new ReadableStream<Uint8Array>({
    start(controller) {
      parts.forEach((part) => controller.enqueue(encoder.encode(part)));
      controller.close();
    },
  });
}

describe("readBriefStream", () => {
  it("reads events split anywhere across chunks", async () => {
    const lines = `${JSON.stringify({ draft: { summary: "Ri" } })}\n${JSON.stringify({ insight: { id: "i1" } })}\n`;
    const events: unknown[] = [];

    await readBriefStream(streamOf([lines.slice(0, 7), lines.slice(7, 30), lines.slice(30)]), (event) =>
      events.push(event),
    );

    assert.deepEqual(events, [{ draft: { summary: "Ri" } }, { insight: { id: "i1" } }]);
  });

  it("reports a stream that ends before the brief does", async () => {
    await assert.rejects(
      readBriefStream(streamOf([`${JSON.stringify({ draft: { summary: "Ri" } })}\n`]), () => {}),
      /ended before the brief did/,
    );
  });

  it("finishes on a failure as well as on a brief", async () => {
    const events: unknown[] = [];

    await readBriefStream(streamOf([`${JSON.stringify({ error: "AI provider failed.", status: 502 })}\n`]), (event) =>
      events.push(event),
    );

    assert.deepEqual(events, [{ error: "AI provider failed.", status: 502 }]);
  });

  it("does not read a last line the connection cut off as an event, even when it parses", async () => {
    const events: unknown[] = [];

    await assert.rejects(
      readBriefStream(streamOf([JSON.stringify({ insight: { id: "i1" } })]), (event) => events.push(event)),
      /ended before the brief did/,
    );
    await assert.rejects(
      readBriefStream(streamOf(['{"insight":{"id":']), (event) => events.push(event)),
      /ended before the brief did/,
    );
    assert.deepEqual(events, []);
  });

  it("stops at the brief, so a connection dropped after it is not an error", async () => {
    const encoder = new TextEncoder();
    const events: unknown[] = [];
    let pulls = 0;
    // The first pull sends the brief; any read after it fails, as a reset
    // connection would.
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;

        if (pulls === 1) {
          controller.enqueue(encoder.encode(`${JSON.stringify({ insight: { id: "i1" } })}\n`));
        } else {
          controller.error(new Error("connection reset"));
        }
      },
    });

    await readBriefStream(body, (event) => events.push(event));

    assert.deepEqual(events, [{ insight: { id: "i1" } }]);
  });
});
