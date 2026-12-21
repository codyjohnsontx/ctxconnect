import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { demoRepliesKey, parseDemoReplies } from "../src/lib/demo-replies";
import { demoUnbriefedCustomerPhone } from "../src/lib/demo-fixtures";
import { demoVisit, heldBackBriefPhone } from "../src/lib/demo-visit";
import { draftWithReply } from "../src/lib/use-reply";

describe("Use reply", () => {
  const reply = "Renee, I will call you before 4pm.";

  it("fills an empty box with the reply", () => {
    assert.deepEqual(draftWithReply({ body: "  ", blanks: [] }, reply), { body: reply, blanks: [] });
  });

  it("keeps what was typed, and the blanks that hold Send, above the reply", () => {
    assert.deepEqual(draftWithReply({ body: "See you [appointment date].", blanks: ["[appointment date]"] }, reply), {
      body: `See you [appointment date].\n\n${reply}`,
      blanks: ["[appointment date]"],
    });
  });

  it("adds the reply once however often it is pressed", () => {
    const once = draftWithReply({ body: "Hi.", blanks: [] }, reply);

    assert.equal(draftWithReply(once, reply), once);
  });
});

describe("one demo visitor and the next", () => {
  const first = { isDemo: true, signedInAt: 1 };
  const second = { isDemo: true, signedInAt: 2 };

  it("holds the brief back until this visit has asked for it", () => {
    assert.equal(heldBackBriefPhone(first, undefined), demoUnbriefedCustomerPhone);
    assert.equal(heldBackBriefPhone(first, demoVisit(first) ?? ""), null);
    // The same browser, after signing in to the demo again.
    assert.equal(heldBackBriefPhone(second, demoVisit(first) ?? ""), demoUnbriefedCustomerPhone);
  });

  it("holds nothing back from a real account", () => {
    assert.equal(demoVisit({ isDemo: false, signedInAt: 1 }), null);
    assert.equal(heldBackBriefPhone({ isDemo: false, signedInAt: 1 }, undefined), null);
  });

  it("keeps simulated replies apart by visit and by thread", () => {
    const keys = [demoRepliesKey("1", "a"), demoRepliesKey("2", "a"), demoRepliesKey("1", "b")];

    assert.equal(new Set(keys).size, 3);
  });

  it("reads back only what it wrote", () => {
    const reply = { id: "r1", body: "Hello", sentAt: "2026-12-21T10:00:00.000Z" };

    assert.deepEqual(parseDemoReplies(JSON.stringify([reply, null, { id: 1 }, { ...reply, sentAt: "soon" }])), [reply]);
    assert.deepEqual(parseDemoReplies("not json"), []);
    assert.deepEqual(parseDemoReplies(null), []);
  });
});
