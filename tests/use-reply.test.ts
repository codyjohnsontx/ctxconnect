import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { demoRepliesKey, parseDemoReplies, threadInOrder } from "../src/lib/demo-replies";
import { demoUnbriefedCustomerPhone, demoUnbriefedCustomerSavedBrief } from "../src/lib/demo-fixtures";
import { demoVisit, heldBackBriefPhone } from "../src/lib/demo-visit";
import { remainingBlanks } from "../src/lib/templates";
import { draftWithReply, withBriefBlanks } from "../src/lib/use-reply";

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

    // Still there once she has gone on typing under it.
    const continued = { body: `${once.body}\nThanks.`, blanks: [] };
    assert.equal(draftWithReply(continued, reply), continued);
  });

  // A brief for a dealership with no name on file leaves this blank in the
  // reply. The composer holds Send on remainingBlanks, so the draft has to
  // carry it or the customer is texted the brackets.
  describe("with a blank the brief left in it", () => {
    const blank = "[dealership name]";
    const blankReply = `Hi Renee, this is Alyssa at ${blank}.`;

    it("holds Send until she fills it in", () => {
      const draft = draftWithReply({ body: "", blanks: [] }, blankReply);

      assert.deepEqual(draft, { body: blankReply, blanks: [blank] });
      assert.deepEqual(remainingBlanks(draft.body, draft.blanks), [blank]);
      assert.deepEqual(remainingBlanks(draft.body.replace(blank, "Hill Country Moto"), draft.blanks), []);
    });

    it("keeps the blanks already in the box, each once", () => {
      const typed = { body: `See you [appointment date] at ${blank}.`, blanks: ["[appointment date]", blank] };

      assert.deepEqual(draftWithReply(typed, blankReply).blanks, ["[appointment date]", blank]);
      assert.deepEqual(draftWithReply({ body: "See you [appointment date].", blanks: ["[appointment date]"] }, blankReply).blanks, [
        "[appointment date]",
        blank,
      ]);
    });

    it("holds Send on a copy of the reply she pasted in before pressing it", () => {
      const pasted = { body: blankReply, blanks: [] };
      const draft = draftWithReply(pasted, blankReply);

      assert.deepEqual(draft, { body: blankReply, blanks: [blank] });
      assert.equal(draftWithReply(draft, blankReply), draft);
    });
  });

  it("holds Send on the customer's name too, each blank until it is filled in", () => {
    const draft = draftWithReply({ body: "", blanks: [] }, "Hi [customer name], this is Alyssa at [dealership name].");

    assert.deepEqual(remainingBlanks(draft.body, draft.blanks), ["[dealership name]", "[customer name]"]);
    assert.deepEqual(remainingBlanks(draft.body.replace("[dealership name]", "Hill Country Moto"), draft.blanks), ["[customer name]"]);

    const pasted = withBriefBlanks({ body: "Hi [customer name].", blanks: [] });

    assert.deepEqual(remainingBlanks(pasted.body, pasted.blanks), ["[customer name]"]);
  });

  describe("copied and pasted into the box instead", () => {
    const blank = "[dealership name]";
    const pasted = `Hi Renee, this is Alyssa at ${blank}.`;

    it("holds Send until the dealership name is filled in", () => {
      const draft = withBriefBlanks({ body: pasted, blanks: [] });

      assert.deepEqual(remainingBlanks(draft.body, draft.blanks), [blank]);

      const filled = withBriefBlanks({ ...draft, body: pasted.replace(blank, "Hill Country Moto") });
      assert.deepEqual(remainingBlanks(filled.body, filled.blanks), []);
    });

    it("keeps the blanks already there and adds its own once", () => {
      const body = `See you [appointment date]. ${pasted}`;
      const draft = withBriefBlanks({ body, blanks: ["[appointment date]"] });

      assert.deepEqual(draft.blanks, ["[appointment date]", blank]);
      assert.deepEqual(withBriefBlanks(draft).blanks, ["[appointment date]", blank]);
    });

    it("does not hold Send on brackets she typed herself", () => {
      assert.deepEqual(withBriefBlanks({ body: "Here it is [see photo].", blanks: [] }).blanks, []);
    });
  });

  it("adds the reply when its words are only part of a longer sentence", () => {
    const typed = "I cannot promise that I can call tomorrow.";

    assert.equal(
      draftWithReply({ body: typed, blanks: [] }, "I can call tomorrow.").body,
      `${typed}\n\nI can call tomorrow.`,
    );
  });
});

describe("the saved brief a demo visitor falls back to", () => {
  it("suggests the approved reply, word for word", () => {
    assert.equal(
      demoUnbriefedCustomerSavedBrief.suggestedReply,
      "Hi Nina, we'll call and leave you a voicemail with the tire and brake options for your Tiger. Once you've listened, reply here and let us know if you'd like us to go ahead.",
    );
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

describe("a simulated reply among the thread's saved messages", () => {
  const saved = (id: string, time: string) => ({ id, createdAt: new Date(`2026-12-21T${time}Z`) });
  const reply = { id: "reply", body: "Hello", sentAt: "2026-12-21T10:05:00.000Z" };
  const order = (messages: Array<ReturnType<typeof saved>>, replies = [reply]) =>
    threadInOrder(messages, replies).map((entry) => entry.id);

  it("sits above a note saved after it, which is then the newest", () => {
    assert.deepEqual(order([saved("text", "10:00:00.000"), saved("note", "10:06:00.000")]), ["text", "reply", "note"]);
  });

  it("sits below a note saved before it, and is then the newest", () => {
    assert.deepEqual(order([saved("text", "10:00:00.000"), saved("note", "10:04:00.000")]), ["text", "note", "reply"]);
  });

  it("leaves a thread without one exactly as it was saved", () => {
    assert.deepEqual(order([saved("b", "10:01:00.000"), saved("a", "10:00:00.000")], []), ["b", "a"]);
  });
});
