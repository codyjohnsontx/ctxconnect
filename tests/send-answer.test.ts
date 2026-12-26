import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DEMO_SEND_FAILED, UNCONFIRMED_SEND, demoSendOutcome, locksDraft, maySend, sendOutcome, showsSendError, standingSendError } from "../src/lib/send-answer";
import type { SendBlock } from "../src/lib/send-gate";

describe("sendOutcome", () => {
  // The request reached the route, Twilio sent the text, and the connection
  // dropped before the answer came back. Leaving the draft in the box made the
  // identical text one press away from reaching the customer twice.
  it("clears the draft and claims nothing when the request never came back", () => {
    assert.deepEqual(sendOutcome(null), {
      error: { message: UNCONFIRMED_SEND, deliveryUnknown: true },
      clearDraft: true,
    });
  });

  it("clears the draft when the route says delivery is unknown", () => {
    assert.deepEqual(
      sendOutcome({ ok: false, status: 500, payload: { error: "Twilio did not answer.", deliveryUnknown: true } }),
      { error: { message: "Twilio did not answer.", deliveryUnknown: true }, clearDraft: true },
    );
  });

  it("keeps the draft when the route refused the send", () => {
    assert.deepEqual(sendOutcome({ ok: false, status: 403, payload: { error: "Texting is blocked for this customer." } }), {
      error: { message: "Texting is blocked for this customer.", deliveryUnknown: false },
      clearDraft: false,
    });
  });

  // The route can be cut off after Twilio took the text - a function timeout
  // or crash - and what answers then is the platform's page, not the route's
  // JSON. Keeping the draft made the same text one press from a second send.
  for (const status of [500, 502, 503, 504]) {
    it(`clears the draft and claims nothing when a ${status} comes back with a body the route did not write`, () => {
      assert.deepEqual(sendOutcome({ ok: false, status, payload: null }), {
        error: { message: UNCONFIRMED_SEND, deliveryUnknown: true },
        clearDraft: true,
      });
    });
  }

  for (const status of [400, 401, 403, 404, 413]) {
    it(`keeps the draft when a ${status} comes back with a body the route did not write, because nothing was sent`, () => {
      assert.deepEqual(sendOutcome({ ok: false, status, payload: null }), {
        error: { message: UNCONFIRMED_SEND, deliveryUnknown: false },
        clearDraft: false,
      });
    });
  }

  it("keeps the draft when the route itself explains a 5xx that sent nothing", () => {
    assert.deepEqual(sendOutcome({ ok: false, status: 503, payload: { error: "Texting is not connected." } }), {
      error: { message: "Texting is not connected.", deliveryUnknown: false },
      clearDraft: false,
    });
  });

  it("clears the draft and the error once the text is sent", () => {
    assert.deepEqual(sendOutcome({ ok: true, status: 200, payload: null }), { error: null, clearDraft: true });
  });
});

describe("the send error beside a block", () => {
  const unknown = { message: "Twilio did not answer.", deliveryUnknown: true };
  const refused = { message: "Texting is blocked for this customer.", deliveryUnknown: false };

  const cases: Array<{
    name: string;
    error: { message: string; deliveryUnknown: boolean } | null;
    block: { reason: "SEND_UNCONFIRMED" | "REVOKED" | "QUIET_HOURS" | "UNREADABLE" } | null;
    shown: boolean;
  }> = [
    { name: "nothing to show without an error", error: null, block: null, shown: false },
    { name: "a refusal before the refreshed thread lands", error: refused, block: null, shown: true },
    { name: "an unknown delivery before the refreshed thread lands", error: unknown, block: null, shown: true },
    // The amber SEND_UNCONFIRMED banner is this same send, said accurately; a
    // red banner beside it overstated an outcome nobody knows yet.
    { name: "not an unknown delivery once the thread is held for it", error: unknown, block: { reason: "SEND_UNCONFIRMED" }, shown: false },
    { name: "an unknown delivery beside a consent block, which says nothing about it", error: unknown, block: { reason: "REVOKED" }, shown: true },
    { name: "an unknown delivery beside quiet hours", error: unknown, block: { reason: "QUIET_HOURS" }, shown: true },
    { name: "not a refusal the block already states with its date", error: refused, block: { reason: "REVOKED" }, shown: false },
    { name: "not a refusal beside the held-thread block", error: refused, block: { reason: "SEND_UNCONFIRMED" }, shown: false },
  ];

  for (const { name, error, block, shown } of cases) {
    it(`${shown ? "shows" : "hides"} ${name}`, () => {
      assert.equal(Boolean(standingSendError(error, block)) && showsSendError(block), shown);
    });
  }

  it("does not bring a refusal back when the block that replaced it lifts", () => {
    for (const reason of ["QUIET_HOURS", "CONSENT_REVIEW", "SEND_UNCONFIRMED"] as const) {
      const beforeBlock = standingSendError(refused, null);
      const duringBlock = standingSendError(beforeBlock, { reason });
      const afterBlock = standingSendError(duringBlock, null);

      assert.deepEqual([beforeBlock, duringBlock, afterBlock], [refused, null, null], reason);
    }
  });

  it("keeps a delivery nobody could vouch for after a block lifts", () => {
    assert.equal(standingSendError(standingSendError(unknown, { reason: "QUIET_HOURS" }), null), unknown);
  });
});

// Nothing is ever texted from the demo, so the only thing at stake is what the
// visitor typed: it leaves the box when it is in the thread, and not before.
describe("demoSendOutcome", () => {
  const demoReply = { id: "r1", body: "Hello", sentAt: "2026-12-21T10:00:00.000Z" };
  const retry = { reply: null, error: { message: DEMO_SEND_FAILED, deliveryUnknown: false }, clearDraft: false };

  it("clears the draft once there is a reply to show", () => {
    assert.deepEqual(demoSendOutcome({ ok: true, payload: { demoReply } }), {
      reply: demoReply,
      error: null,
      clearDraft: true,
    });
  });

  it("keeps the draft and offers a retry when the request failed or its answer cannot be used", () => {
    assert.deepEqual(demoSendOutcome(null), retry);
    assert.deepEqual(demoSendOutcome({ ok: true, payload: null }), retry);
    assert.deepEqual(demoSendOutcome({ ok: true, payload: { demoReply: { id: "r1" } } }), retry);
    assert.deepEqual(demoSendOutcome({ ok: false, payload: null }), retry);
  });

  it("keeps the draft and the server's own words when it refused", () => {
    assert.deepEqual(demoSendOutcome({ ok: false, payload: { error: "This reply is too long." } }), {
      ...retry,
      error: { message: "This reply is too long.", deliveryUnknown: false },
    });
  });
});

describe("maySend", () => {
  const ready = { sendBlock: null, body: "Your part came in.", unfilled: [], tooLong: false };

  it("lets a finished text go when nothing blocks", () => {
    assert.equal(maySend(ready), true);
  });

  it("holds a finished text for every block, quiet hours included", () => {
    for (const reason of ["QUIET_HOURS", "REVOKED", "NO_CONSENT", "CONSENT_REVIEW", "SEND_UNCONFIRMED", "UNREADABLE"] as const) {
      assert.equal(maySend({ ...ready, sendBlock: { reason } }), false, reason);
    }
  });

  it("holds an empty box, a blank left to fill and a text too long to send", () => {
    assert.equal(maySend({ ...ready, body: "  " }), false);
    assert.equal(maySend({ ...ready, unfilled: ["[time]"] }), false);
    assert.equal(maySend({ ...ready, tooLong: true }), false);
  });
});

describe("locksDraft", () => {
  const reasons: Record<SendBlock["reason"], boolean> = {
    NO_CONSENT: true,
    REVOKED: true,
    CONSENT_REVIEW: true,
    LAPSED: true,
    SEND_UNCONFIRMED: true,
    UNREADABLE: true,
    QUIET_HOURS: false,
  };

  for (const [reason, locked] of Object.entries(reasons) as Array<[SendBlock["reason"], boolean]>) {
    it(`${locked ? "locks the box for" : "leaves the box open in"} ${reason}`, () => {
      assert.equal(locksDraft({ reason }), locked);
    });
  }

  it("leaves the box open when nothing blocks", () => {
    assert.equal(locksDraft(null), false);
  });
});
