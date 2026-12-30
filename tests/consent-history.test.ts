import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { inspect } from "node:util";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../src/generated/prisma/client";
import {
  ConsentChannel,
  ConsentEventKind,
  ConsentMethod,
  Department,
  MessageDirection,
  Role,
  SmsConsentStatus,
} from "../src/generated/prisma/enums";
import { consentMethodRules, consentState, describeConsent } from "../src/lib/consent";
import { type ConsentHistoryEvent, consentHistory } from "../src/lib/consent-history";
import { canAccessConversation } from "../src/lib/conversation-access";
import { summarizeBlockedSends } from "../src/lib/send-gate";

// The customer card lists the consent ledger and Settings counts refused
// sends. Both are audit surfaces, so these pin what they may say: the history
// is the ledger in the ledger's own order and the badge's own words, evidence
// reaches only a reader who can open the conversation it came from, and the
// count reads a reason and never a message.

const service = { id: "u-service", role: "SERVICE", department: "SERVICE" };
const manager = { id: "u-manager", role: "MANAGER", department: "GENERAL" };
const serviceThread = { assignedUserId: null, department: "SERVICE" };
const partsThread = { assignedUserId: null, department: "PARTS" };

let nextId = 0;

function event(
  method: ConsentMethod,
  occurredAt: string,
  overrides: Partial<ConsentHistoryEvent> = {},
): ConsentHistoryEvent {
  nextId += 1;

  return {
    id: `e${String(nextId).padStart(4, "0")}`,
    channel: ConsentChannel.SMS,
    kind: consentMethodRules[method].kinds[0],
    method,
    occurredAt: new Date(occurredAt),
    createdAt: new Date(occurredAt),
    evidence: null,
    recordedBy: null,
    message: null,
    ...overrides,
  };
}

function text(body: string, conversation = serviceThread, mediaUrl: string | null = null) {
  return { body, mediaUrl, conversation };
}

function historyFor(reader: typeof service, events: ConsentHistoryEvent[], conversations = [serviceThread]) {
  return consentHistory({ conversations, consentEvents: events }, (thread) => canAccessConversation(reader, thread));
}

describe("the consent history on the customer card", () => {
  it("shows the seeded opted-out customer texting first and then replying STOP, each with its date", () => {
    const first = event(ConsentMethod.CUSTOMER_TEXTED_FIRST, "2026-12-01T15:00:00Z", {
      message: text("Do you have the lower Monster seat in stock?"),
    });
    const stop = event(ConsentMethod.KEYWORD_STOP, "2026-12-01T15:05:00Z", { message: text("STOP") });

    // Handed over newest first, as a query without an order may.
    const history = historyFor(service, [stop, first]);

    assert.deepEqual(
      history.map((entry) => [entry.label, entry.reason, entry.occurredAt.toISOString(), entry.evidence]),
      [
        ["Texting allowed", "they texted first", "2026-12-01T15:00:00.000Z", "\u201cDo you have the lower Monster seat in stock?\u201d"],
        ["Opted out", "they replied STOP", "2026-12-01T15:05:00.000Z", "\u201cSTOP\u201d"],
      ],
    );
    assert.ok(history.every((entry) => entry.recordedBy === null), "an event from a text names no staff member");
  });

  it("says each event in the words the badge used while that event was the newest", () => {
    for (const method of Object.values(ConsentMethod)) {
      for (const kind of consentMethodRules[method].kinds) {
        const only = event(method, "2026-12-01T15:00:00Z", { kind });
        const [entry] = historyFor(service, [only]);
        const badge = describeConsent(consentState([only]));

        assert.deepEqual(
          [entry.label, entry.tone, entry.reason],
          [badge.label, badge.tone, badge.reason],
          `${method} ${kind} reads differently in the history and on the badge`,
        );
      }
    }
  });

  it("ends on the event the status rests on, by when the customer acted and not when it was written", () => {
    const stop = event(ConsentMethod.KEYWORD_STOP, "2026-09-20T10:00:00Z");
    const lateRecordedGrant = event(ConsentMethod.VERBAL_AT_COUNTER, "2026-09-15T10:00:00Z", {
      createdAt: new Date("2026-09-25T10:00:00Z"),
      evidence: "Said yes to texts when she dropped the bike off.",
      recordedBy: { name: "Alyssa Torres" },
    });
    const events = [stop, lateRecordedGrant];
    const history = historyFor(service, events);

    assert.deepEqual(
      history.map((entry) => entry.id),
      [lateRecordedGrant.id, stop.id],
    );
    assert.equal(history.at(-1)?.id, consentState(events).event?.id);
    // Who wrote it down, and when, which is not when the customer said it.
    assert.equal(history[0].recordedBy, "Alyssa Torres");
    assert.deepEqual(history[0].recordedAt, new Date("2026-09-25T10:00:00Z"));
    assert.equal(history[0].evidence, "Said yes to texts when she dropped the bike off.");
  });

  it("lists every event, and leaves another channel's out", () => {
    const events = Array.from({ length: 12 }, (_, index) =>
      event(index % 2 ? ConsentMethod.KEYWORD_STOP : ConsentMethod.KEYWORD_START, `2026-10-${10 + index}T12:00:00Z`),
    );
    const voice = event(ConsentMethod.VERBAL_AT_COUNTER, "2026-10-30T12:00:00Z", {
      channel: "VOICE" as ConsentChannel,
    });

    assert.deepEqual(
      historyFor(service, [...events, voice]).map((entry) => entry.id),
      events.map((listed) => listed.id),
    );
  });

  it("keeps a text on a thread the reader cannot open, and still lists the event", () => {
    const onParts = event(ConsentMethod.STAFF_RECORDED_REQUEST, "2026-12-02T15:00:00Z", {
      evidence: "They texted: take me off your list",
      recordedBy: { name: "Marco Silva" },
      message: text("take me off your list", partsThread),
    });
    const threads = [serviceThread, partsThread];

    const [forService] = historyFor(service, [onParts], threads);
    assert.equal(forService.evidence, null);
    assert.equal(forService.evidenceWithheld, true);
    assert.equal(forService.label, "Opted out");
    assert.equal(forService.recordedBy, "Marco Silva");
    assert.ok(!JSON.stringify(forService).includes("take me off"), "the withheld words are still in the entry");

    const [forManager] = historyFor(manager, [onParts], threads);
    assert.equal(forManager.evidence, "They texted: take me off your list");
    assert.equal(forManager.evidenceWithheld, false);
  });

  it("shows no evidence at all to a reader who can open none of the customer's conversations", () => {
    const counter = event(ConsentMethod.VERBAL_AT_COUNTER, "2026-12-02T15:00:00Z", {
      evidence: "Agreed at the parts counter.",
      recordedBy: { name: "Marco Silva" },
    });

    const [entry] = historyFor(service, [counter], [partsThread]);
    assert.equal(entry.evidence, null);
    assert.equal(entry.evidenceWithheld, true);
  });

  it("says a picture arrived, and says nothing where there is nothing to quote", () => {
    const picture = event(ConsentMethod.CUSTOMER_TEXTED_FIRST, "2026-12-02T15:00:00Z", {
      message: text("", serviceThread, "https://example.test/photo.jpg"),
    });
    const carrier = event(ConsentMethod.PROVIDER_BLOCK, "2026-12-03T15:00:00Z");
    const history = historyFor(service, [picture, carrier]);

    assert.equal(history[0].evidence, "A photo or file with no words.");
    assert.equal(history[1].evidence, null);
    assert.equal(history[1].evidenceWithheld, false);
  });
});

describe("the blocked texts count in Settings", () => {
  it("is zero with a reason list of nothing when nothing was refused", () => {
    assert.deepEqual(summarizeBlockedSends([]), { total: 0, byReason: [] });
  });

  it("counts by reason, most frequent first, and a carrier refusal apart from an opt-out", () => {
    const summary = summarizeBlockedSends([
      { reason: "QUIET_HOURS", bodyLength: 12 },
      { reason: "REVOKED", bodyLength: 40 },
      { reason: "QUIET_HOURS", bodyLength: 7 },
      { reason: "REVOKED", carrierBlock: true, bodyLength: 9 },
      { reason: "REVOKED", carrierBlock: true, stopRecorded: false, bodyLength: 9 },
      { reason: "QUIET_HOURS", bodyLength: 3 },
    ]);

    assert.equal(summary.total, 6);
    assert.deepEqual(
      summary.byReason.map((line) => [line.key, line.count]),
      [
        ["QUIET_HOURS", 3],
        ["CARRIER_BLOCK", 2],
        ["REVOKED", 1],
      ],
    );
    assert.ok(summary.byReason.every((line) => line.label.length > 0));
  });

  it("still counts a row it cannot read", () => {
    const summary = summarizeBlockedSends([null, "REVOKED", { reason: "SOMETHING_NEW" }, {}]);

    assert.equal(summary.total, 4);
    assert.deepEqual(
      summary.byReason.map((line) => [line.key, line.count]),
      [["OTHER", 4]],
    );
  });
});

// The reads themselves. They write, so they run only when TEST_DATABASE_URL
// names a migrated, disposable database; CI's build job points it at its
// throwaway Postgres. A customer with consent events cannot be deleted, so rows
// are suffixed rather than cleaned up. Other suites refuse sends on the same
// database at the same time, so the count is narrowed to this suite's account
// on top of whatever the app asks for.
const databaseUrl = process.env.TEST_DATABASE_URL;

describe("the consent audit reads", { skip: !databaseUrl && "TEST_DATABASE_URL is not set" }, () => {
  const suffix = randomUUID().replace(/-/g, "").slice(0, 10);
  const firstText = `Is the lower seat in stock? ${suffix}`;
  let prisma: PrismaClient;
  let data: typeof import("../src/lib/data");
  let smsSend: typeof import("../src/lib/sms-send");
  let ledger: typeof import("../src/lib/consent-ledger");
  let advisorId = "";
  let count = 0;
  let readFailure: Error | null = null;

  before(async () => {
    process.env.DATABASE_URL = databaseUrl;
    prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: databaseUrl }) });
    // src/lib/prisma.ts takes the client already standing here.
    (globalThis as { prisma?: unknown }).prisma = prisma.$extends({
      query: {
        customer: {
          async findUnique({ args, query }) {
            if (readFailure) {
              throw readFailure;
            }

            return query(args);
          },
        },
        auditLog: {
          async findMany({ args, query }) {
            return query({ ...args, where: { AND: [args.where ?? {}, { userId: advisorId }] } });
          },
        },
      },
    });
    data = await import("../src/lib/data");
    smsSend = await import("../src/lib/sms-send");
    ledger = await import("../src/lib/consent-ledger");

    const advisor = await prisma.user.create({
      data: {
        name: `Consent history ${suffix}`,
        email: `consent-history-${suffix}@example.test`,
        passwordHash: "x",
        role: Role.SERVICE,
        department: Department.SERVICE,
      },
    });
    advisorId = advisor.id;
  });

  after(async () => {
    await prisma?.$disconnect();
  });

  /** A customer who texted first and then replied STOP. */
  async function optedOutCustomer() {
    count += 1;
    const customer = await prisma.customer.create({
      data: { name: `Consent history ${suffix} ${count}`, phone: `+1555${suffix}${count}` },
    });
    const conversation = await prisma.conversation.create({
      data: { customerId: customer.id, department: Department.SERVICE, assignedUserId: advisorId },
      include: { customer: true },
    });
    const steps = [
      { body: firstText, kind: ConsentEventKind.GRANTED, method: ConsentMethod.CUSTOMER_TEXTED_FIRST, minutesAgo: 10 },
      { body: "STOP", kind: ConsentEventKind.REVOKED, method: ConsentMethod.KEYWORD_STOP, minutesAgo: 5 },
    ];

    for (const { body, kind, method, minutesAgo } of steps) {
      const occurredAt = new Date(Date.now() - minutesAgo * 60_000);
      const message = await prisma.message.create({
        data: {
          conversationId: conversation.id,
          direction: MessageDirection.INBOUND,
          body,
          deliveryStatus: "RECEIVED",
          createdAt: occurredAt,
        },
      });
      await prisma.$transaction((tx) =>
        ledger.recordConsentEvent(tx, { customerId: customer.id, kind, method, messageId: message.id, occurredAt }),
      );
    }

    return { customer, conversation };
  }

  const reader = () => ({ id: advisorId, role: Role.SERVICE, department: Department.SERVICE });

  // The cache is left as the ledger writer set it: tests/consent-cache.test.ts
  // checks every customer in this database while this suite runs, and a
  // customer with consent events cannot be deleted afterwards.
  it("lists every event of the ledger, where the customer row caches only the newest", async () => {
    const { customer } = await optedOutCustomer();
    const cached = await prisma.customer.findUniqueOrThrow({ where: { id: customer.id } });
    assert.equal(cached.smsConsent, SmsConsentStatus.REVOKED);

    const history = (await data.getConsentHistory(reader(), customer.id))?.entries;

    assert.deepEqual(
      history?.map((entry) => [entry.label, entry.reason, entry.evidence]),
      [
        ["Texting allowed", "they texted first", `\u201c${firstText}\u201d`],
        ["Opted out", "they replied STOP", "\u201cSTOP\u201d"],
      ],
    );
  });

  it("comes back null when it cannot be read, and logs none of the customer's words", async (t) => {
    const { customer } = await optedOutCustomer();
    const logged = t.mock.method(console, "error", () => {});
    readFailure = new Error(`Could not convert the row: ${firstText}`);

    try {
      assert.equal(await data.getConsentHistory(reader(), customer.id), null);
    } finally {
      readFailure = null;
    }

    const output = logged.mock.calls.map((call) => inspect(call.arguments, { depth: null })).join("\n");
    assert.ok(output.includes(customer.id), "the failure was not logged");
    assert.ok(!output.includes(firstText), "the log quotes the customer");
  });

  it("counts a refused send for 7 days, from a row that does not hold the text", async () => {
    const { conversation } = await optedOutCustomer();
    const body = `Your clutch cable is on the shelf ${suffix}`;

    const outcome = await smsSend.sendCustomerText(
      { userId: advisorId, conversation, body },
      {
        transport: async () => {
          throw new Error("Twilio was called for a send the gate should have refused.");
        },
      },
    );
    assert.equal(outcome.status, 403);

    const rows = await prisma.auditLog.findMany({ where: { entityId: conversation.id } });
    assert.equal(rows.length, 1);
    assert.ok(!JSON.stringify(rows).includes(body), "the audit row holds the text");

    const day = 24 * 60 * 60 * 1000;
    const refusedDaysAgo = (days: number, reason: string) =>
      prisma.auditLog.create({
        data: {
          userId: advisorId,
          action: rows[0].action,
          entity: "Conversation",
          entityId: conversation.id,
          metadata: { reason },
          createdAt: new Date(Date.now() - days * day),
        },
      });
    await refusedDaysAgo(6, "QUIET_HOURS");
    await refusedDaysAgo(8, "NO_CONSENT");

    const { blockedSends } = await data.getSettingsData();

    assert.equal(blockedSends.total, 2);
    assert.deepEqual(
      blockedSends.byReason.map((line) => [line.key, line.count]),
      [
        ["REVOKED", 1],
        ["QUIET_HOURS", 1],
      ],
    );
  });
});
