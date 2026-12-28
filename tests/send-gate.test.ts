import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { Client } from "pg";
import { type ConsentEventFacts, type ConsentState, consentState } from "../src/lib/consent";
import { isUndelivered } from "../src/lib/message-delivery";
import {
  ALWAYS_OPEN,
  CONTACT_WINDOW,
  type ContactWindowPolicy,
  REPLY_WINDOW_MS,
  type SendGateInput,
  type SendRefusal,
  classifyOutbound,
  decideSend,
  describeRefusal,
  isSendPermit,
  monthsBefore,
  refusalSentence,
} from "../src/lib/send-gate";
import * as sendGate from "../src/lib/send-gate";
import {
  ConsentChannel,
  ConsentEventKind,
  ConsentMethod,
  DeliveryStatus,
  Department,
  MessageDirection,
  NotificationType,
  Role,
  SmsConsentStatus,
} from "../src/generated/prisma/enums";

// The send gate is the owner's rule as code: no recorded consent, after a STOP,
// a business-initiated text with no relationship in 18 months, or outside the
// contact window means no text, decided with no model involved. The first half
// pins the decision as a table. The second half drives the one send path
// against a real database: a refusal writes an audit row and no Message, a
// send names the grant it relied on, Twilio's 21610 becomes a revocation, and
// an unreadable ledger sends nothing.

const NOW = new Date("2026-10-20T15:00:00Z");
const MIDDAY = new Date("2026-10-20T17:00:00Z"); // Noon at the store.

function event(kind: ConsentEventKind, occurredAt: Date | string, method?: ConsentMethod): ConsentEventFacts {
  const at = new Date(occurredAt);

  return {
    id: `event-${kind}-${at.getTime()}`,
    channel: ConsentChannel.SMS,
    kind,
    method:
      method ?? (kind === ConsentEventKind.GRANTED ? ConsentMethod.CUSTOMER_TEXTED_FIRST : ConsentMethod.KEYWORD_STOP),
    occurredAt: at,
    createdAt: at,
  };
}

const granted = (at: Date | string = "2026-10-01T12:00:00Z") => consentState([event(ConsentEventKind.GRANTED, at)]);
const revoked = consentState([
  event(ConsentEventKind.GRANTED, "2026-09-01T12:00:00Z"),
  event(ConsentEventKind.REVOKED, "2026-09-03T12:00:00Z"),
]);
const none = consentState([]);

const closedUntil =
  (opensAt: Date): ContactWindowPolicy =>
  () => ({ open: false, opensAt });
const NINE_AM = new Date("2026-10-21T14:00:00Z");
// A text handed to Twilio a moment ago, and one handed over long before the
// reconciler would ask about it; the gate refuses on both.
const justSent = { since: new Date(NOW.getTime() - 1_000) };
const asked = { askedAt: new Date("2026-10-19T12:00:00Z") };
const longUnconfirmed = { since: new Date(NOW.getTime() - 60 * 60 * 1000) };

function input(overrides: Partial<SendGateInput> & { consent: ConsentState }): SendGateInput {
  return {
    customerId: "customer-1",
    openReview: null,
    lastCustomerTextAt: null,
    outbound: "INITIATED",
    sendInFlight: null,
    now: NOW,
    recipientTimeZone: "America/Chicago",
    policy: ALWAYS_OPEN,
    ...overrides,
  };
}

function refusal(decision: ReturnType<typeof decideSend>) {
  return decision.allowed ? "ALLOWED" : decision.reason;
}

describe("decideSend", () => {
  const eighteenMonthsAgo = monthsBefore(NOW, 18);
  const justTooOld = new Date(eighteenMonthsAgo.getTime() - 1);

  const table: Array<[string, SendGateInput, SendRefusal | "ALLOWED"]> = [
    ["no event on record", input({ consent: none }), "NO_CONSENT"],
    ["no event on record, even as a reply", input({ consent: none, outbound: "REPLY" }), "NO_CONSENT"],
    ["a STOP", input({ consent: revoked }), "REVOKED"],
    ["a STOP, even as a reply", input({ consent: revoked, outbound: "REPLY" }), "REVOKED"],
    [
      "a STOP, with quiet hours closed too",
      input({ consent: revoked, policy: closedUntil(NINE_AM) }),
      "REVOKED",
    ],
    ["a recent grant, as a reply", input({ consent: granted(), outbound: "REPLY" }), "ALLOWED"],
    ["a recent grant, starting a conversation", input({ consent: granted() }), "ALLOWED"],
    ["a grant exactly 18 months old", input({ consent: granted(eighteenMonthsAgo) }), "ALLOWED"],
    ["a grant a moment past 18 months", input({ consent: granted(justTooOld) }), "LAPSED"],
    [
      "an old grant, but a customer text within 18 months",
      input({ consent: granted(justTooOld), lastCustomerTextAt: eighteenMonthsAgo }),
      "ALLOWED",
    ],
    [
      "an old grant and an old customer text",
      input({ consent: granted(justTooOld), lastCustomerTextAt: justTooOld }),
      "LAPSED",
    ],
    [
      "an old grant, as a reply to a text today",
      input({ consent: granted(justTooOld), outbound: "REPLY", lastCustomerTextAt: NOW }),
      "ALLOWED",
    ],
    [
      "starting a conversation with the window closed",
      input({ consent: granted(), policy: closedUntil(NINE_AM) }),
      "QUIET_HOURS",
    ],
    [
      "a reply with the window closed (owner decision 1b)",
      input({ consent: granted(), outbound: "REPLY", policy: closedUntil(NINE_AM) }),
      "ALLOWED",
    ],
    [
      "a lapsed relationship with the window closed",
      input({ consent: granted(justTooOld), policy: closedUntil(NINE_AM) }),
      "LAPSED",
    ],
    [
      "a reply while the last text is still being confirmed",
      input({ consent: granted(), outbound: "REPLY", sendInFlight: justSent }),
      "SEND_UNCONFIRMED",
    ],
    [
      "starting a conversation while the last text is still being confirmed",
      input({ consent: granted(), sendInFlight: justSent }),
      "SEND_UNCONFIRMED",
    ],
    [
      "a text unconfirmed for an hour, which is the reconciler's to settle, not the gate's",
      input({ consent: granted(), outbound: "REPLY", sendInFlight: longUnconfirmed }),
      "SEND_UNCONFIRMED",
    ],
    [
      "a zone nobody can read, as a reply, which no clock holds",
      input({ consent: granted(), outbound: "REPLY", recipientTimeZone: "America/Phonix", policy: CONTACT_WINDOW }),
      "ALLOWED",
    ],
    [
      "a STOP, with a zone nobody can read too",
      input({ consent: revoked, recipientTimeZone: "America/Phonix", policy: CONTACT_WINDOW }),
      "REVOKED",
    ],
    [
      "a possible stop request with the window closed",
      input({ consent: granted(), openReview: asked, policy: closedUntil(NINE_AM) }),
      "CONSENT_REVIEW",
    ],
    ["a possible stop request from a customer with consent", input({ consent: granted(), openReview: asked }), "CONSENT_REVIEW"],
    [
      "a possible stop request, even as a reply",
      input({ consent: granted(), openReview: asked, outbound: "REPLY" }),
      "CONSENT_REVIEW",
    ],
    ["a possible stop request from a customer with no consent", input({ consent: none, openReview: asked }), "CONSENT_REVIEW"],
    ["a STOP, with a possible stop request too", input({ consent: revoked, openReview: asked }), "REVOKED"],
    [
      "a possible stop request while a text is unconfirmed",
      input({ consent: granted(), openReview: asked, sendInFlight: justSent }),
      "CONSENT_REVIEW",
    ],
    [
      "a STOP while a text is unconfirmed",
      input({ consent: revoked, sendInFlight: justSent }),
      "REVOKED",
    ],
    [
      "no consent while a text is unconfirmed",
      input({ consent: none, sendInFlight: justSent }),
      "NO_CONSENT",
    ],
    [
      "a lapsed relationship while a text is unconfirmed",
      input({ consent: granted(justTooOld), sendInFlight: justSent }),
      "SEND_UNCONFIRMED",
    ],
  ];

  for (const [name, gateInput, expected] of table) {
    it(`${name}: ${expected}`, () => {
      assert.equal(refusal(decideSend(gateInput)), expected);
    });
  }

  it("says when quiet hours end", () => {
    const decision = decideSend(input({ consent: granted(), policy: closedUntil(NINE_AM) }));

    assert.deepEqual(decision, { allowed: false, reason: "QUIET_HOURS", opensAt: NINE_AM });
  });

  it("holds a text the store starts to 8am to 9pm where the customer is", () => {
    // 08:30 Central, 07:30 Mountain.
    const now = new Date("2026-10-20T13:30:00Z");
    const at = (recipientTimeZone: string) =>
      decideSend(input({ consent: granted(), now, recipientTimeZone, policy: CONTACT_WINDOW }));

    assert.equal(refusal(at("America/Chicago")), "ALLOWED");
    assert.deepEqual(at("America/Denver"), {
      allowed: false,
      reason: "QUIET_HOURS",
      opensAt: new Date("2026-10-20T14:00:00Z"),
    });
  });

  it("lets a reply to a text from the last day go at any hour", () => {
    const now = new Date("2026-10-21T03:00:00Z"); // 22:00 Central

    assert.equal(refusal(decideSend(input({ consent: granted(), now, policy: CONTACT_WINDOW }))), "QUIET_HOURS");
    assert.equal(
      refusal(decideSend(input({ consent: granted(), now, policy: CONTACT_WINDOW, outbound: "REPLY" }))),
      "ALLOWED",
    );
  });

  it("issues a permit naming the grant it rests on", () => {
    const consent = granted();
    const decision = decideSend(input({ consent, outbound: "REPLY" }));

    assert.ok(decision.allowed);
    assert.equal(decision.permit.consentEventId, consent.event?.id);
    assert.equal(decision.permit.customerId, "customer-1");
    assert.equal(decision.permit.outbound, "REPLY");
    assert.ok(isSendPermit(decision.permit));
    assert.ok(Object.isFrozen(decision.permit));
  });

  it("does not take a permit that was written out by hand", () => {
    const consent = granted();
    const decision = decideSend(input({ consent }));
    assert.ok(decision.allowed);

    const forged = {
      customerId: decision.permit.customerId,
      consentEventId: decision.permit.consentEventId,
      outbound: decision.permit.outbound,
      decidedAt: decision.permit.decidedAt,
    };

    assert.equal(isSendPermit(forged), false);
    assert.equal(isSendPermit(null), false);
    // The brand is a symbol the module keeps to itself.
    assert.equal(
      Object.values(sendGate).some((value) => typeof value === "symbol"),
      false,
    );
  });
});

describe("classifyOutbound", () => {
  const textAt = new Date("2026-10-20T03:00:00Z");

  it("is a reply for a day after the customer's newest text", () => {
    assert.equal(classifyOutbound({ latestCustomerTextAt: textAt, now: NOW }), "REPLY");
    assert.equal(
      classifyOutbound({ latestCustomerTextAt: textAt, now: new Date(textAt.getTime() + REPLY_WINDOW_MS) }),
      "REPLY",
    );
  });

  it("starts a conversation once the text is more than a day old, or there is none", () => {
    assert.equal(
      classifyOutbound({ latestCustomerTextAt: textAt, now: new Date(textAt.getTime() + REPLY_WINDOW_MS + 1) }),
      "INITIATED",
    );
    assert.equal(classifyOutbound({ latestCustomerTextAt: null, now: NOW }), "INITIATED");
  });
});

describe("monthsBefore", () => {
  it("counts calendar months in UTC and lands on the month's last day when the date does not exist", () => {
    assert.equal(monthsBefore(new Date("2026-10-20T15:00:00Z"), 18).toISOString(), "2025-04-20T15:00:00.000Z");
    assert.equal(monthsBefore(new Date("2027-08-31T10:00:00Z"), 18).toISOString(), "2026-02-28T10:00:00.000Z");
    assert.equal(monthsBefore(new Date("2029-08-31T10:00:00Z"), 18).toISOString(), "2028-02-29T10:00:00.000Z");
  });
});

describe("describeRefusal", () => {
  const stopAt = new Date("2026-09-03T12:00:00Z");

  it("dates a STOP and says how texting resumes", () => {
    const block = describeRefusal(
      { reason: "REVOKED", opensAt: null },
      { event: { method: ConsentMethod.KEYWORD_STOP, occurredAt: stopAt }, openReview: null, recipientTimeZone: null },
    );

    assert.equal(block.headline, "They replied STOP");
    assert.equal(block.at, stopAt);
    assert.match(block.instruction, /START from their phone/);
    assert.match(block.instruction, /call or email/);
  });

  it("names the carrier when Twilio holds the STOP", () => {
    const block = describeRefusal(
      { reason: "REVOKED", opensAt: null },
      { event: { method: ConsentMethod.PROVIDER_BLOCK, occurredAt: stopAt }, openReview: null, recipientTimeZone: null },
    );

    assert.match(block.headline, /carrier record shows a STOP/);
    assert.match(block.instruction, /START/);
  });

  it("dates any other opt-out without calling it a STOP reply", () => {
    const block = describeRefusal(
      { reason: "REVOKED", opensAt: null },
      { event: { method: ConsentMethod.BACKFILL_LEGACY_FLAG, occurredAt: stopAt }, openReview: null, recipientTimeZone: null },
    );

    assert.equal(block.headline, "They opted out");
    assert.equal(block.at, stopAt);
  });

  it("names a possible stop request, dates it, and says where to answer it", () => {
    const block = describeRefusal({ reason: "CONSENT_REVIEW", opensAt: null }, { event: null, openReview: asked, recipientTimeZone: null });

    assert.equal(block.headline, "Possible stop request");
    assert.equal(block.at, asked.askedAt);
    assert.match(block.instruction, /customer card/);
  });

  it("explains a lapsed relationship and quiet hours", () => {
    assert.match(
      refusalSentence(describeRefusal({ reason: "LAPSED", opensAt: null }, { event: null, openReview: null, recipientTimeZone: null })),
      /18 months/,
    );
    const quiet = describeRefusal(
      { reason: "QUIET_HOURS", opensAt: NINE_AM },
      { event: null, openReview: null, recipientTimeZone: "America/Denver" },
    );
    assert.equal(quiet.opensAt, NINE_AM);
    // The composer prints the opening on this clock as well as hers.
    assert.equal(quiet.recipientTimeZone, "America/Denver");
    // Nothing is queued, so nothing may suggest the draft goes by itself.
    assert.match(quiet.instruction, /does not send it for you/);
  });

  it("says a text still being confirmed holds the next one, in the composer's sentence", () => {
    const block = describeRefusal({ reason: "SEND_UNCONFIRMED", opensAt: null }, { event: null, openReview: null, recipientTimeZone: null });

    assert.equal(
      refusalSentence(block),
      "Your last text to this customer is still being confirmed. Attend will not send another until it knows whether it went.",
    );
    assert.equal(block.at, null);
  });

  it("has words for every refusal", () => {
    const reasons: SendRefusal[] = [
      "NO_CONSENT",
      "REVOKED",
      "CONSENT_REVIEW",
      "LAPSED",
      "QUIET_HOURS",
      "SEND_UNCONFIRMED",
    ];

    for (const reason of reasons) {
      const block = describeRefusal({ reason, opensAt: null }, { event: null, openReview: null, recipientTimeZone: null });
      assert.equal(block.reason, reason);
      assert.ok(block.headline && block.instruction, reason);
    }
  });
});

// The send path itself. It writes, so it runs only when TEST_DATABASE_URL names
// a migrated, disposable database; CI's build job points it at its throwaway
// Postgres. Consent events are never deleted and a customer with events cannot
// be (decision 7), so rows are suffixed rather than cleaned up.
const databaseUrl = process.env.TEST_DATABASE_URL;

type SmsSend = typeof import("../src/lib/sms-send");
type Ledger = typeof import("../src/lib/consent-ledger");
type InboundText = typeof import("../src/lib/inbound-text");
type Db = typeof import("../src/lib/prisma").prisma;

describe("the send path", { skip: !databaseUrl && "TEST_DATABASE_URL is not set" }, () => {
  const suffix = randomUUID().replace(/-/g, "").slice(0, 10);
  let smsSend: SmsSend;
  let ledger: Ledger;
  let inboundText: InboundText;
  let prisma: Db;
  let advisorId: string;
  let count = 0;

  before(async () => {
    process.env.DATABASE_URL = databaseUrl;
    smsSend = await import("../src/lib/sms-send");
    ledger = await import("../src/lib/consent-ledger");
    inboundText = await import("../src/lib/inbound-text");
    ({ prisma } = await import("../src/lib/prisma"));

    const advisor = await prisma.user.create({
      data: {
        name: `Send gate ${suffix}`,
        email: `send-gate-${suffix}@example.test`,
        passwordHash: "x",
        role: Role.SERVICE,
        department: Department.SERVICE,
      },
    });
    advisorId = advisor.id;

    await prisma.user.create({
      data: {
        name: `Send gate manager ${suffix}`,
        email: `send-gate-manager-${suffix}@example.test`,
        passwordHash: "x",
        role: Role.MANAGER,
      },
    });
  });

  after(async () => {
    await prisma?.$disconnect();
  });

  /** A customer who texted the store first, as the webhook records one. */
  async function customerWhoTexted({
    consent = "granted",
    textedAt = new Date(Date.now() - 60_000),
  }: { consent?: "granted" | "none"; textedAt?: Date } = {}) {
    count += 1;
    const phone = `+1555${suffix.slice(0, 4)}${String(count).padStart(3, "0")}`;
    const customer = await prisma.customer.create({ data: { name: `Send gate ${suffix} ${count}`, phone } });
    const conversation = await prisma.conversation.create({
      data: { customerId: customer.id, department: Department.SERVICE, assignedUserId: advisorId },
      include: { customer: true },
    });
    const text = await prisma.message.create({
      data: {
        conversationId: conversation.id,
        direction: MessageDirection.INBOUND,
        body: "Is my bike ready?",
        deliveryStatus: "RECEIVED",
        createdAt: textedAt,
      },
    });

    if (consent === "granted") {
      await prisma.$transaction((tx) =>
        ledger.recordConsentEvent(tx, {
          customerId: customer.id,
          kind: ConsentEventKind.GRANTED,
          method: ConsentMethod.CUSTOMER_TEXTED_FIRST,
          messageId: text.id,
          occurredAt: text.createdAt,
        }),
      );
    }

    return { customer, conversation, text };
  }

  function target(conversation: Awaited<ReturnType<typeof customerWhoTexted>>["conversation"], body = "Yes, ready at 3.") {
    return { userId: advisorId, conversation, body };
  }

  const mustNotSend = async (): Promise<{ sid: string }> => {
    throw new Error("Twilio was called for a send the gate should have refused.");
  };

  async function outboundRows(conversationId: string) {
    return prisma.message.findMany({ where: { conversationId, direction: MessageDirection.OUTBOUND } });
  }

  async function blockedAudits(conversationId: string) {
    return prisma.auditLog.findMany({ where: { action: "sms.send.blocked", entityId: conversationId } });
  }

  it("refuses a customer who replied STOP: 403, no Message, one audit row, the unanswered alert untouched", async () => {
    const { customer, conversation } = await customerWhoTexted();
    const stopAt = new Date();
    await prisma.$transaction(async (tx) => {
      const stop = await tx.message.create({
        data: {
          conversationId: conversation.id,
          direction: MessageDirection.INBOUND,
          body: "STOP",
          deliveryStatus: "RECEIVED",
          createdAt: stopAt,
        },
      });
      await ledger.recordConsentEvent(tx, {
        customerId: customer.id,
        kind: ConsentEventKind.REVOKED,
        method: ConsentMethod.KEYWORD_STOP,
        messageId: stop.id,
        occurredAt: stopAt,
      });
    });
    const alert = await prisma.notification.create({
      data: {
        type: NotificationType.SLA_MISSED,
        title: "Customer waiting",
        recipientUserId: advisorId,
        conversationId: conversation.id,
      },
    });

    const outcome = await smsSend.sendCustomerText(target(conversation, "Sorry to bother you"), { transport: mustNotSend });

    assert.equal(outcome.status, 403);
    assert.equal(outcome.payload.reason, "REVOKED");
    assert.match(String(outcome.payload.error), /START from their phone/);
    assert.deepEqual(await outboundRows(conversation.id), []);

    const audits = await blockedAudits(conversation.id);
    assert.equal(audits.length, 1);
    assert.equal(audits[0].userId, advisorId);
    assert.equal(audits[0].entity, "Conversation");
    assert.deepEqual(audits[0].metadata, {
      reason: "REVOKED",
      customerId: customer.id,
      conversationId: conversation.id,
      bodyLength: "Sorry to bother you".length,
    });

    const after = await prisma.notification.findUniqueOrThrow({ where: { id: alert.id } });
    assert.equal(after.status, alert.status);
    assert.equal(after.resolvedAt, null);

    const block = await smsSend.previewSendBlock({ customerId: customer.id, conversationId: conversation.id });
    assert.equal(block?.reason, "REVOKED");
    assert.equal(block?.headline, "They replied STOP");
    assert.equal(block?.at?.getTime(), stopAt.getTime());
    assert.match(block?.instruction ?? "", /START from their phone/);
  });

  it("refuses a customer with no consent on record the same way", async () => {
    const { conversation } = await customerWhoTexted({ consent: "none" });

    const outcome = await smsSend.sendCustomerText(target(conversation), { transport: mustNotSend });

    assert.equal(outcome.status, 403);
    assert.equal(outcome.payload.reason, "NO_CONSENT");
    assert.deepEqual(await outboundRows(conversation.id), []);
    assert.equal((await blockedAudits(conversation.id)).length, 1);
  });

  it("records on a sent text the grant it relied on", async () => {
    const { customer, conversation } = await customerWhoTexted();
    const handed: Array<{ to: string; body: string }> = [];

    const outcome = await smsSend.sendCustomerText(target(conversation), {
      transport: async (message) => {
        handed.push(message);
        return { sid: `SM${suffix}${count}` };
      },
    });

    assert.equal(outcome.status, 200);
    assert.deepEqual(handed, [{ to: customer.phone, body: "Yes, ready at 3." }]);

    const [sent] = await outboundRows(conversation.id);
    const cached = await prisma.customer.findUniqueOrThrow({ where: { id: customer.id } });
    assert.equal(sent.deliveryStatus, "SENT");
    assert.ok(cached.smsConsentEventId);
    assert.equal(sent.consentEventId, cached.smsConsentEventId);
    assert.deepEqual(await blockedAudits(conversation.id), []);
  });

  it("names the grant even when texting is not connected", async () => {
    const { customer, conversation } = await customerWhoTexted();

    const outcome = await smsSend.sendCustomerText(target(conversation), { transport: null });

    assert.equal(outcome.status, 503);
    const [failed] = await outboundRows(conversation.id);
    const cached = await prisma.customer.findUniqueOrThrow({ where: { id: customer.id } });
    assert.equal(failed.deliveryStatus, "FAILED");
    assert.equal(failed.consentEventId, cached.smsConsentEventId);
  });

  it("turns Twilio's 21610 into a recorded revocation and refuses the next send before Twilio", async () => {
    const { customer, conversation } = await customerWhoTexted();

    const outcome = await smsSend.sendCustomerText(target(conversation), {
      transport: async () => {
        throw Object.assign(new Error("Attempt to send to unsubscribed recipient"), { code: 21610, status: 400 });
      },
    });

    assert.equal(outcome.status, 403);
    assert.equal(outcome.payload.reason, "REVOKED");
    assert.match(String(outcome.payload.error), /carrier record shows a STOP/);
    assert.deepEqual(await outboundRows(conversation.id), []);

    const cached = await prisma.customer.findUniqueOrThrow({
      where: { id: customer.id },
      include: { smsConsentEvent: true },
    });
    assert.equal(cached.smsConsent, SmsConsentStatus.REVOKED);
    assert.equal(cached.smsConsentEvent?.method, ConsentMethod.PROVIDER_BLOCK);
    assert.equal(cached.smsConsentEvent?.kind, ConsentEventKind.REVOKED);
    assert.equal(cached.smsConsentEvent?.providerRef, "21610");
    assert.equal(cached.smsConsentEvent?.phone, customer.phone);

    const [audit] = await blockedAudits(conversation.id);
    assert.equal((audit.metadata as { carrierBlock?: boolean }).carrierBlock, true);

    const block = await smsSend.previewSendBlock({ customerId: customer.id, conversationId: conversation.id });
    assert.match(block?.headline ?? "", /carrier record shows a STOP/);

    const again = await smsSend.sendCustomerText(target(conversation), { transport: mustNotSend });
    assert.equal(again.status, 403);
    assert.equal((await blockedAudits(conversation.id)).length, 2);
  });

  it("still refuses with the carrier's STOP, leaving no Message and one audit row, when recording the carrier block fails", async () => {
    const { customer, conversation } = await customerWhoTexted();
    const refuseLedger = `test_refuse_ledger_${suffix}_${count}`;

    try {
      const outcome = await smsSend.sendCustomerText(target(conversation), {
        transport: async () => {
          // The outbound row is still there; the ledger write after its delete
          // fails, so the carrier-block transaction rolls back with it.
          await prisma.$executeRawUnsafe(
            `ALTER TABLE "ConsentEvent" ADD CONSTRAINT "${refuseLedger}" CHECK ("customerId" <> '${customer.id}') NOT VALID`,
          );
          throw Object.assign(new Error("Attempt to send to unsubscribed recipient"), { code: 21610, status: 400 });
        },
      });

      assert.equal(outcome.status, 403);
      assert.equal(outcome.payload.reason, "REVOKED");
      assert.match(String(outcome.payload.error), /carrier record shows a STOP/);
      assert.deepEqual(await outboundRows(conversation.id), []);

      const audits = await blockedAudits(conversation.id);
      assert.equal(audits.length, 1);
      assert.deepEqual(
        {
          reason: (audits[0].metadata as { reason?: string }).reason,
          carrierBlock: (audits[0].metadata as { carrierBlock?: boolean }).carrierBlock,
          stopRecorded: (audits[0].metadata as { stopRecorded?: boolean }).stopRecorded,
        },
        { reason: "REVOKED", carrierBlock: true, stopRecorded: false },
      );
    } finally {
      await prisma.$executeRawUnsafe(`ALTER TABLE "ConsentEvent" DROP CONSTRAINT IF EXISTS "${refuseLedger}"`);
    }
  });

  // Twilio creates the message before it answers, so a request whose answer
  // never came back may well have reached the customer. Marking it FAILED tells
  // her it did not and offers "Rewrite it", which sends the same text twice.
  const unanswered: Array<[string, () => Error]> = [
    ["a timeout", () => Object.assign(new Error("timeout of 30000ms exceeded"), { code: "ETIMEDOUT" })],
    ["a dropped connection", () => Object.assign(new Error("socket hang up"), { code: "ECONNRESET" })],
    ["a Twilio 5xx", () => Object.assign(new Error("[HTTP 503] Failed to execute request"), { status: 503 })],
  ];

  for (const [name, error] of unanswered) {
    it(`leaves the text pending and says delivery is unknown when Twilio's answer is lost to ${name}, so a rewrite cannot send it twice`, async () => {
      const { conversation } = await customerWhoTexted();
      const twilio: string[] = [];

      const outcome = await smsSend.sendCustomerText(target(conversation), {
        transport: async (message) => {
          twilio.push(message.body);
          throw error();
        },
      });

      assert.equal(outcome.status, 500);
      assert.equal(outcome.payload.deliveryUnknown, true);
      assert.equal(outcome.payload.error, smsSend.TWILIO_DID_NOT_ANSWER);
      assert.doesNotMatch(String(outcome.payload.error), /never got|was not sent|Nothing reached/);

      const rows = await outboundRows(conversation.id);
      assert.equal(rows.length, 1);
      assert.equal(outcome.payload.messageId, rows[0].id);
      assert.equal(rows[0].deliveryStatus, DeliveryStatus.SENDING);
      assert.equal(rows[0].errorMessage, null);
      assert.equal(isUndelivered(rows[0]), false, "the thread must not say the customer never got it, nor offer Rewrite it");
      assert.equal(
        await prisma.notification.count({ where: { conversationId: conversation.id, type: NotificationType.MESSAGE_FAILED } }),
        0,
      );
      assert.deepEqual(twilio, ["Yes, ready at 3."]);
    });
  }

  // The two double sends the plan reproduced, inverted. Each first send leaves
  // a text Twilio may hold with nothing recorded to say so; the second press -
  // hers after a reload, or a colleague's - must not hand Twilio the same text.
  async function refusesTheSecondPress(conversation: Parameters<typeof target>[0], twilio: string[]) {
    const second = await smsSend.sendCustomerText(target(conversation), { transport: mustNotSend });

    assert.equal(second.status, 403);
    assert.equal(second.payload.reason, "SEND_UNCONFIRMED");
    assert.equal(
      second.payload.error,
      "Your last text to this customer is still being confirmed. Attend will not send another until it knows whether it went.",
    );
    assert.deepEqual(twilio, ["Yes, ready at 3."], "Twilio was handed the reply once");

    const rows = await outboundRows(conversation.id);
    assert.deepEqual(
      rows.map((row) => row.deliveryStatus),
      [DeliveryStatus.SENDING],
    );
    const [audit] = await blockedAudits(conversation.id);
    assert.equal((audit.metadata as { reason?: string }).reason, "SEND_UNCONFIRMED");

    const block = await smsSend.previewSendBlock({ customerId: conversation.customerId, conversationId: conversation.id });
    assert.equal(block?.reason, "SEND_UNCONFIRMED");
  }

  it("refuses a second press after Twilio took the text and the write recording it failed", async () => {
    const { conversation } = await customerWhoTexted();
    const sid = `SMfirst${suffix}${count}`;
    const trigger = `test_refuse_sent_${suffix}_${count}`;
    const twilio: string[] = [];

    // Stands in for the database going away between Twilio accepting and the
    // write: only the update that would record this sid fails.
    await prisma.$executeRawUnsafe(`
      CREATE FUNCTION ${trigger}() RETURNS trigger AS $$
      BEGIN IF NEW."twilioSid" = '${sid}' THEN RAISE EXCEPTION 'connection lost (simulated)'; END IF; RETURN NEW; END $$ LANGUAGE plpgsql`);
    await prisma.$executeRawUnsafe(
      `CREATE TRIGGER ${trigger} BEFORE UPDATE ON "Message" FOR EACH ROW EXECUTE FUNCTION ${trigger}()`,
    );

    try {
      const first = await smsSend.sendCustomerText(target(conversation), {
        transport: async (message) => {
          twilio.push(message.body);
          return { sid };
        },
      });

      // She is told delivery is unknown, not that nothing went.
      assert.equal(first.status, 500);
      assert.equal(first.payload.deliveryUnknown, true);
      assert.equal(first.payload.error, smsSend.DELIVERY_UNKNOWN);
      assert.doesNotMatch(String(first.payload.error), /Nothing reached|was not sent/);
      await refusesTheSecondPress(conversation, twilio);
    } finally {
      await prisma.$executeRawUnsafe(`DROP TRIGGER IF EXISTS ${trigger} ON "Message"`);
      await prisma.$executeRawUnsafe(`DROP FUNCTION IF EXISTS ${trigger}()`);
    }
  });

  it("refuses a second press after Twilio's answer was lost to a timeout", async () => {
    const { conversation } = await customerWhoTexted();
    const twilio: string[] = [];

    const first = await smsSend.sendCustomerText(target(conversation), {
      transport: async (message) => {
        twilio.push(message.body);
        throw Object.assign(new Error("timeout of 30000ms exceeded"), { code: "ETIMEDOUT" });
      },
    });

    assert.equal(first.status, 500);
    assert.equal(first.payload.deliveryUnknown, true);
    await refusesTheSecondPress(conversation, twilio);
  });

  it("lets one of two presses landing together through, and refuses the other", async () => {
    const { conversation } = await customerWhoTexted();
    const twilio: string[] = [];
    const transport = async (message: { body: string }) => {
      twilio.push(message.body);
      await new Promise((resolve) => setTimeout(resolve, 200));
      throw Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
    };

    const outcomes = await Promise.all([
      smsSend.sendCustomerText(target(conversation), { transport }),
      smsSend.sendCustomerText(target(conversation), { transport }),
    ]);

    assert.deepEqual(outcomes.map((outcome) => outcome.status).sort(), [403, 500]);
    assert.equal(outcomes.find((outcome) => outcome.status === 403)?.payload.reason, "SEND_UNCONFIRMED");
    assert.deepEqual(twilio, ["Yes, ready at 3."]);
    assert.equal((await outboundRows(conversation.id)).length, 1);
  });

  // Errors raised before any byte reached Twilio: the text certainly did not go.
  const neverConnected: Array<[string, () => Error]> = [
    ["the host did not resolve", () => Object.assign(new Error("getaddrinfo ENOTFOUND api.twilio.com"), { code: "ENOTFOUND" })],
    ["DNS was unavailable", () => Object.assign(new Error("getaddrinfo EAI_AGAIN api.twilio.com"), { code: "EAI_AGAIN" })],
    ["the connect was refused", () => Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:443"), { code: "ECONNREFUSED" })],
  ];

  for (const [name, error] of neverConnected) {
    it(`marks the text failed and tells managers when ${name}, because the request never reached Twilio`, async () => {
      const { conversation } = await customerWhoTexted();
      const thrown = error();

      const outcome = await smsSend.sendCustomerText(target(conversation), {
        transport: async () => {
          throw thrown;
        },
      });

      assert.equal(outcome.status, 502);
      assert.equal(outcome.payload.deliveryUnknown, undefined);
      assert.equal(outcome.payload.error, thrown.message);

      const rows = await outboundRows(conversation.id);
      assert.equal(rows.length, 1);
      assert.equal(rows[0].deliveryStatus, DeliveryStatus.FAILED);
      assert.equal(isUndelivered(rows[0]), true);
      assert.ok(
        (await prisma.notification.count({
          where: { conversationId: conversation.id, type: NotificationType.MESSAGE_FAILED },
        })) > 0,
      );
    });
  }

  it("says why a refused connect failed even when the error carries no message", async () => {
    const { conversation } = await customerWhoTexted();

    const outcome = await smsSend.sendCustomerText(target(conversation), {
      transport: async () => {
        throw Object.assign(new AggregateError([], ""), { code: "ECONNREFUSED" });
      },
    });

    assert.equal(outcome.status, 502);
    assert.equal(outcome.payload.error, "Twilio send failed.");

    const rows = await outboundRows(conversation.id);
    assert.equal(rows[0].deliveryStatus, DeliveryStatus.FAILED);
    assert.equal(rows[0].errorMessage, "Twilio send failed.");
  });

  it("still marks the text failed when Twilio definitely refused it with a 4xx", async () => {
    const { conversation } = await customerWhoTexted();

    const outcome = await smsSend.sendCustomerText(target(conversation), {
      transport: async () => {
        throw Object.assign(new Error("The 'To' number is not a valid phone number."), { code: 21211, status: 400 });
      },
    });

    assert.equal(outcome.status, 502);
    assert.equal(outcome.payload.deliveryUnknown, undefined);
    assert.equal(outcome.payload.error, "The 'To' number is not a valid phone number.");

    const rows = await outboundRows(conversation.id);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].deliveryStatus, DeliveryStatus.FAILED);
    assert.equal(isUndelivered(rows[0]), true);
  });

  it("shows sending as blocked, never allowed, when the composer's preview cannot read the ledger", async () => {
    const { customer, conversation } = await customerWhoTexted();
    const thread = { customerId: customer.id, conversationId: conversation.id };
    const unreadable = {
      consentEvent: {
        findMany: async () => {
          throw new Error("Connection terminated unexpectedly");
        },
      },
    };

    assert.equal(await smsSend.previewSendBlock(thread), null);

    const block = await smsSend.previewSendBlock(thread, unreadable as never);
    assert.deepEqual(block, smsSend.PREVIEW_UNREADABLE);
    assert.equal(block?.reason, "UNREADABLE");
    assert.ok(block?.headline && block.instruction);
  });

  it("sends nothing when the ledger cannot be read", async () => {
    const { conversation } = await customerWhoTexted();
    // Another session holds the ledger table, and the send's transaction will
    // wait only briefly for it, so its read of the ledger throws.
    const holder = new Client({ connectionString: databaseUrl });
    await holder.connect();

    try {
      await holder.query("BEGIN");
      await holder.query('LOCK TABLE "ConsentEvent" IN ACCESS EXCLUSIVE MODE');

      const outcome = await smsSend.sendCustomerText(target(conversation), {
        transport: mustNotSend,
        afterLock: async (tx) => {
          await tx.$executeRaw`SET LOCAL lock_timeout = '200ms'`;
        },
      });

      assert.equal(outcome.status, 503);
      assert.equal(outcome.payload.error, smsSend.CONSENT_UNREADABLE);
    } finally {
      await holder.query("ROLLBACK");
      await holder.end();
    }

    assert.deepEqual(await outboundRows(conversation.id), []);
    assert.deepEqual(await blockedAudits(conversation.id), []);
  });

  describe("quiet hours", () => {
    const TEN_AT_NIGHT = new Date("2026-10-21T03:00:00Z"); // 22:00 Central, 21:00 Mountain, 20:00 Pacific
    const EIGHT_CENTRAL = "2026-10-21T13:00:00.000Z";
    const EIGHT_MOUNTAIN = "2026-10-21T14:00:00.000Z";

    // The store's own zone, whatever the machine running this has configured.
    const configuredZone = process.env.DEALERSHIP_TIME_ZONE;

    before(() => {
      process.env.DEALERSHIP_TIME_ZONE = "America/Chicago";
    });

    after(() => {
      if (configuredZone === undefined) {
        delete process.env.DEALERSHIP_TIME_ZONE;
      } else {
        process.env.DEALERSHIP_TIME_ZONE = configuredZone;
      }
    });

    /** A thread the customer last texted two days ago, so the next text is one the store starts. */
    async function quietThread(timeZone: string | null = null) {
      const texted = await customerWhoTexted({ textedAt: new Date("2026-10-19T03:00:00Z") });
      await prisma.customer.update({ where: { id: texted.customer.id }, data: { timeZone } });

      return texted;
    }

    const TEXTED = new Date("2026-10-21T02:30:00Z"); // 21:30 Central
    const REPLIED = new Date("2026-10-21T02:31:00Z");
    const SECOND = new Date("2026-10-21T02:32:00Z");

    /** The customer texted at 21:30 and the store replied at 21:31. */
    async function repliedThread(options: { consent?: "none"; reply?: DeliveryStatus } = {}) {
      const texted = await customerWhoTexted({ consent: options.consent, textedAt: TEXTED });
      await prisma.message.create({
        data: {
          conversationId: texted.conversation.id,
          direction: MessageDirection.OUTBOUND,
          body: "Yes, ready at 3.",
          deliveryStatus: options.reply ?? DeliveryStatus.SENT,
          createdAt: REPLIED,
        },
      });

      return texted;
    }

    const send = (conversation: Parameters<typeof target>[0], now: Date, transport = mustNotSend) =>
      smsSend.sendCustomerText(target(conversation, "One more thing"), { now, transport, lookup: null });
    const accepted = async () => ({ sid: `SMquiet${randomUUID()}` });

    it("refuses a text the store starts at 22:00, saying when it opens, with an audit row and no Message", async () => {
      const { customer, conversation } = await quietThread();

      const outcome = await send(conversation, TEN_AT_NIGHT);

      assert.equal(outcome.status, 403);
      assert.equal(outcome.payload.reason, "QUIET_HOURS");
      assert.equal(outcome.payload.opensAt, EIGHT_CENTRAL);
      assert.deepEqual(await outboundRows(conversation.id), []);
      const audits = await blockedAudits(conversation.id);
      assert.deepEqual(
        audits.map((audit) => audit.metadata),
        [
          {
            reason: "QUIET_HOURS",
            customerId: customer.id,
            conversationId: conversation.id,
            bodyLength: "One more thing".length,
          },
        ],
      );

      const block = await smsSend.previewSendBlock(
        { customerId: customer.id, conversationId: conversation.id },
        undefined,
        { now: TEN_AT_NIGHT },
      );
      assert.equal(block?.reason, "QUIET_HOURS");
      assert.equal(block?.opensAt?.toISOString(), EIGHT_CENTRAL);
      assert.equal(block?.recipientTimeZone, "America/Chicago");
    });

    it("lets a second text go at 21:32 after the store replied at 21:31 to a 21:30 text", async () => {
      const { customer, conversation } = await repliedThread();
      const thread = { customerId: customer.id, conversationId: conversation.id };

      assert.equal(await smsSend.previewSendBlock(thread, undefined, { now: SECOND }), null);
      assert.equal((await send(conversation, SECOND, accepted)).status, 200);
    });

    it("lets a text go exactly a day after the customer's, and refuses one a minute later", async () => {
      const { conversation } = await repliedThread();
      const dayLater = new Date("2026-10-22T02:30:00Z");

      assert.equal((await send(conversation, dayLater, accepted)).status, 200);
      const late = await send(conversation, new Date("2026-10-22T02:31:00Z"));
      assert.equal(late.status, 403);
      assert.equal(late.payload.reason, "QUIET_HOURS");
    });

    it("still refuses at 21:32 for a STOP, a recorded opt-out, a possible stop request and an unconfirmed send", async () => {
      const revoke = (event: Parameters<Ledger["recordConsentEvent"]>[1]) =>
        prisma.$transaction((tx) => ledger.recordConsentEvent(tx, event));
      const optOut = { kind: ConsentEventKind.REVOKED, occurredAt: REPLIED };

      const stopped = await repliedThread();
      await revoke({ ...optOut, customerId: stopped.customer.id, method: ConsentMethod.KEYWORD_STOP });
      assert.equal((await send(stopped.conversation, SECOND)).payload.reason, "REVOKED");

      const optedOut = await repliedThread();
      await revoke({
        ...optOut,
        customerId: optedOut.customer.id,
        method: ConsentMethod.STAFF_RECORDED_REQUEST,
        recordedByUserId: advisorId,
        evidence: "Asked by phone",
      });
      assert.equal((await send(optedOut.conversation, SECOND)).payload.reason, "REVOKED");

      const asking = await repliedThread();
      await prisma.message.create({
        data: {
          conversationId: asking.conversation.id,
          direction: MessageDirection.INBOUND,
          body: "please stop texting me",
          deliveryStatus: DeliveryStatus.RECEIVED,
          createdAt: REPLIED,
        },
      });
      assert.equal((await send(asking.conversation, SECOND)).payload.reason, "CONSENT_REVIEW");

      const unconfirmed = await repliedThread({ reply: DeliveryStatus.SENDING });
      assert.equal((await send(unconfirmed.conversation, SECOND)).payload.reason, "SEND_UNCONFIRMED");
    });

    it("never calls a customer who texted in the last day lapsed, replied to or not, however old the grant", async () => {
      const threads = [await repliedThread({ consent: "none" }), await customerWhoTexted({ consent: "none", textedAt: TEXTED })];

      for (const { customer, conversation } of threads) {
        await prisma.$transaction((tx) =>
          ledger.recordConsentEvent(tx, {
            customerId: customer.id,
            kind: ConsentEventKind.GRANTED,
            method: ConsentMethod.CUSTOMER_TEXTED_FIRST,
            occurredAt: new Date("2024-10-21T02:30:00Z"),
          }),
        );

        assert.equal((await send(conversation, SECOND, accepted)).status, 200);
      }
    });

    it("reads the clock of the zone on the customer's card, and the store's when it is blank", async () => {
      const mountain = await quietThread("America/Denver");
      const refused = await send(mountain.conversation, TEN_AT_NIGHT);
      assert.equal(refused.payload.reason, "QUIET_HOURS");
      assert.equal(refused.payload.opensAt, EIGHT_MOUNTAIN);

      // The same moment is 20:00 for them once the card says Pacific.
      await prisma.customer.update({
        where: { id: mountain.customer.id },
        data: { timeZone: "America/Los_Angeles" },
      });
      assert.equal((await send(mountain.conversation, TEN_AT_NIGHT, accepted)).status, 200);

      const blank = await quietThread("  ");
      assert.equal((await send(blank.conversation, TEN_AT_NIGHT)).payload.opensAt, EIGHT_CENTRAL);
    });

    it("sends nothing the store starts to a customer whose stored zone cannot be read", async () => {
      const { conversation } = await quietThread("America/Phonix");

      const outcome = await send(conversation, MIDDAY);

      // `mustNotSend` answers a call to Twilio with an outcome of its own, 500.
      assert.equal(outcome.status, 503);
      assert.deepEqual(await outboundRows(conversation.id), []);
    });
  });

  it("waits for a STOP that holds the customer's lock, then refuses", async () => {
    const { customer, conversation } = await customerWhoTexted();
    let stopHasLock!: () => void;
    let releaseStop!: () => void;
    const locked = new Promise<void>((resolve) => (stopHasLock = resolve));
    const released = new Promise<void>((resolve) => (releaseStop = resolve));

    const stop = prisma.$transaction((tx) =>
      inboundText.recordInboundText(
        tx,
        { from: customer.phone, body: "STOP", twilioSid: `SMstop${suffix}${count}`, mediaUrl: null, numMedia: 0 },
        async (point) => {
          if (point === "after-consent-lock") {
            stopHasLock();
            await released;
          }
        },
      ),
    );
    await locked;

    // Without the send taking the same lock, it would read the grant now, while
    // the STOP is still uncommitted, and write its row.
    const send = smsSend.sendCustomerText(target(conversation), { transport: mustNotSend });
    await new Promise((resolve) => setTimeout(resolve, 300));
    releaseStop();
    await stop;

    const outcome = await send;
    assert.equal(outcome.status, 403);
    assert.equal(outcome.payload.reason, "REVOKED");
    assert.deepEqual(await outboundRows(conversation.id), []);
  });
});
