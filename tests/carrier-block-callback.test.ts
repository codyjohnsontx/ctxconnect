import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import twilio from "twilio";
import {
  ConsentMethod,
  DeliveryStatus,
  Department,
  MessageDirection,
  NotificationType,
  Role,
  SmsConsentStatus,
} from "../src/generated/prisma/enums";

// Twilio can take a text and only then report, in its status callback, that the
// carrier holds a STOP (error 21610). That is the same block a refused send
// records, so it goes on the consent record the same way: once per text, and
// never over a START the customer sent after that text, because callbacks come
// late and in any order.
//
// Driven through both webhooks, signed the way Twilio signs, and the one send
// path with Twilio stood in for. It writes, so it runs only when
// TEST_DATABASE_URL names a migrated, disposable database; CI's build job
// points it at its throwaway Postgres.
const databaseUrl = process.env.TEST_DATABASE_URL;

const AUTH_TOKEN = "test-auth-token-not-a-secret";
const APP_URL = "https://attend.example.test";
const BLOCKED = { MessageStatus: "failed", ErrorCode: "21610" };
const suffix = randomUUID().replace(/-/g, "").slice(0, 10);

describe("error 21610 in a status callback", { skip: !databaseUrl && "TEST_DATABASE_URL is not set" }, () => {
  let prisma: typeof import("../src/lib/prisma").prisma;
  let smsSend: typeof import("../src/lib/sms-send");
  let inboundRoute: typeof import("../src/app/api/twilio/inbound/route");
  let statusRoute: typeof import("../src/app/api/twilio/status/route");
  let advisorId: string;
  let managerId: string;
  let count = 0;

  before(async () => {
    process.env.DATABASE_URL = databaseUrl;
    process.env.TWILIO_AUTH_TOKEN = AUTH_TOKEN;
    process.env.NEXT_PUBLIC_APP_URL = APP_URL;
    ({ prisma } = await import("../src/lib/prisma"));
    smsSend = await import("../src/lib/sms-send");
    inboundRoute = await import("../src/app/api/twilio/inbound/route");
    statusRoute = await import("../src/app/api/twilio/status/route");

    const user = (name: string, role: Role) =>
      prisma.user.create({
        data: {
          name: `Carrier block ${name} ${suffix}`,
          email: `carrier-block-${name}-${suffix}@example.test`,
          passwordHash: "x",
          role,
          department: Department.SERVICE,
        },
      });
    advisorId = (await user("advisor", Role.SERVICE)).id;
    managerId = (await user("manager", Role.MANAGER)).id;
  });

  after(async () => {
    await prisma?.$disconnect();
  });

  /** Either webhook, signed the way Twilio signs it, for the URL it calls. */
  function post(route: { POST(request: Request): Promise<Response> }, url: string, fields: Record<string, string>) {
    return route.POST(
      new Request(url, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          "x-twilio-signature": twilio.getExpectedTwilioSignature(AUTH_TOKEN, url, fields),
        },
        body: new URLSearchParams(fields),
      }),
    );
  }

  async function customerTexts(phone: string, body: string) {
    count += 1;
    const response = await post(inboundRoute, `${APP_URL}/api/twilio/inbound`, {
      MessageSid: `SMcbin${suffix}${count}`,
      From: phone,
      Body: body,
      NumMedia: "0",
    });
    assert.equal(response.status, 200);
  }

  /** A customer who texted first, on a thread the advisor holds. */
  async function customerWhoTexted() {
    count += 1;
    const phone = `+1777${String(parseInt(suffix.slice(0, 5), 16) % 10_000).padStart(4, "0")}${String(count).padStart(3, "0")}`;
    await customerTexts(phone, "Is my bike ready?");
    const { id } = await prisma.conversation.findFirstOrThrow({ where: { customer: { phone } } });

    return prisma.conversation.update({
      where: { id },
      data: { assignedUserId: advisorId, department: Department.SERVICE },
      include: { customer: true },
    });
  }

  type Thread = Awaited<ReturnType<typeof customerWhoTexted>>;

  /** The advisor's reply, which Twilio takes; what Twilio then calls back about it. */
  async function reply(thread: Thread) {
    count += 1;
    const sid = `SMcbout${suffix}${count}`;
    let url = "";
    const outcome = await smsSend.sendCustomerText(
      { userId: advisorId, conversation: thread, body: "Yes, ready at 3." },
      {
        transport: async (message) => {
          url = message.statusCallback ?? "";
          return { sid };
        },
      },
    );
    assert.equal(outcome.status, 200);

    return {
      id: String(outcome.payload.messageId),
      callback: (fields: Record<string, string>) => post(statusRoute, url, { MessageSid: sid, ...fields }),
    };
  }

  const consent = async (thread: Thread) =>
    (await prisma.customer.findUniqueOrThrow({ where: { id: thread.customerId } })).smsConsent;

  const blocks = (thread: Thread) =>
    prisma.consentEvent.findMany({ where: { customerId: thread.customerId, method: ConsentMethod.PROVIDER_BLOCK } });

  const message = (id: string) => prisma.message.findUniqueOrThrow({ where: { id } });

  /** This suite's manager's alerts about texts that did not go. */
  const failedAlerts = (thread: Thread) =>
    prisma.notification.count({
      where: { conversationId: thread.id, type: NotificationType.MESSAGE_FAILED, recipientUserId: managerId },
    });

  it("records the block, keeps the FAILED mark and its alert, and refuses the next send before Twilio", async () => {
    const thread = await customerWhoTexted();
    const text = await reply(thread);

    assert.equal((await text.callback(BLOCKED)).status, 200);

    const failed = await message(text.id);
    assert.equal(failed.deliveryStatus, DeliveryStatus.FAILED);
    assert.equal(await failedAlerts(thread), 1);

    const [block, ...more] = await blocks(thread);
    assert.equal(more.length, 0);
    assert.equal(block.kind, "REVOKED");
    assert.equal(block.providerRef, "21610");
    assert.equal(block.phone, thread.customer.phone);
    assert.equal(block.occurredAt.getTime(), failed.createdAt.getTime());
    // The consent history shows an event's message as the customer's words.
    assert.equal(block.messageId, null);
    assert.equal(await consent(thread), SmsConsentStatus.REVOKED);

    const next = await smsSend.sendCustomerText(
      { userId: advisorId, conversation: thread, body: "Are you there?" },
      {
        transport: async () => {
          throw new Error("Twilio was called for a send the gate should have refused.");
        },
      },
    );
    assert.equal(next.status, 403);
    assert.equal(next.payload.reason, "REVOKED");
    assert.match(String(next.payload.error), /carrier record shows a STOP/);
  });

  it("records it once however often and in whatever order the callbacks come", async () => {
    const thread = await customerWhoTexted();
    const text = await reply(thread);

    const together = await Promise.all([text.callback(BLOCKED), text.callback(BLOCKED)]);
    assert.deepEqual(together.map((response) => response.status), [200, 200]);
    await text.callback(BLOCKED);
    await text.callback({ MessageStatus: "sent" });
    await text.callback(BLOCKED);

    assert.equal((await blocks(thread)).length, 1);
    assert.equal(await consent(thread), SmsConsentStatus.REVOKED);
    assert.equal((await message(text.id)).deliveryStatus, DeliveryStatus.FAILED);
  });

  it("does not undo a START the customer sent after that text, and still marks the text", async () => {
    const thread = await customerWhoTexted();
    const text = await reply(thread);
    await customerTexts(thread.customer.phone, "START");

    assert.equal((await text.callback(BLOCKED)).status, 200);
    await text.callback(BLOCKED);

    assert.equal((await blocks(thread)).length, 1, "it is on the record, before the START");
    assert.equal(await consent(thread), SmsConsentStatus.GRANTED);
    assert.equal((await message(text.id)).deliveryStatus, DeliveryStatus.FAILED);
    assert.equal(await failedAlerts(thread), 1);
    await reply(thread);
  });

  it("blocks a text sent after a YES that did not lift the carrier's STOP, until START", async () => {
    const thread = await customerWhoTexted();
    await customerTexts(thread.customer.phone, "STOP");
    await customerTexts(thread.customer.phone, "YES");
    assert.equal(await consent(thread), SmsConsentStatus.GRANTED);

    await (await reply(thread)).callback(BLOCKED);
    assert.equal(await consent(thread), SmsConsentStatus.REVOKED);

    await customerTexts(thread.customer.phone, "START");
    assert.equal(await consent(thread), SmsConsentStatus.GRANTED);
  });

  it("withdraws a possible stop request the block has settled", async () => {
    const thread = await customerWhoTexted();
    const text = await reply(thread);
    await customerTexts(thread.customer.phone, "please stop texting me");
    const standing = () =>
      prisma.notification.count({
        where: { conversationId: thread.id, type: NotificationType.CONSENT_REVIEW, status: { not: "RESOLVED" } },
      });
    assert.equal(await standing(), 1);

    await text.callback(BLOCKED);

    assert.equal(await standing(), 0);
  });

  it("records nothing for any other error", async () => {
    const thread = await customerWhoTexted();
    const text = await reply(thread);

    await text.callback({ MessageStatus: "undelivered", ErrorCode: "30003" });

    assert.equal((await message(text.id)).deliveryStatus, DeliveryStatus.FAILED);
    assert.equal(await failedAlerts(thread), 1);
    assert.deepEqual(await blocks(thread), []);
    assert.equal(await consent(thread), SmsConsentStatus.GRANTED);
  });

  it("marks the text and answers 500 when the block cannot be recorded, and records it when the callback comes again", async (t) => {
    const thread = await customerWhoTexted();
    const text = await reply(thread);
    const refuseLedger = `test_refuse_callback_${suffix}`;
    const log = t.mock.method(console, "error", () => {});

    try {
      await prisma.$executeRawUnsafe(
        `ALTER TABLE "ConsentEvent" ADD CONSTRAINT "${refuseLedger}" CHECK ("customerId" <> '${thread.customerId}') NOT VALID`,
      );

      const response = await text.callback(BLOCKED);

      assert.equal(response.status, 500);
      assert.equal(await response.text(), "");
    } finally {
      await prisma.$executeRawUnsafe(`ALTER TABLE "ConsentEvent" DROP CONSTRAINT IF EXISTS "${refuseLedger}"`);
    }

    assert.equal((await message(text.id)).deliveryStatus, DeliveryStatus.FAILED);
    assert.equal(await failedAlerts(thread), 1);
    assert.equal(log.mock.callCount(), 1);
    const [line] = log.mock.calls[0].arguments;
    assert.match(String(line), /code=.*23514/);
    assert.ok(!JSON.stringify(log.mock.calls[0].arguments).includes(thread.customer.phone));

    assert.equal((await text.callback(BLOCKED)).status, 200);
    assert.equal((await blocks(thread)).length, 1);
    assert.equal(await failedAlerts(thread), 1);
    assert.equal(
      await prisma.message.count({ where: { conversationId: thread.id, direction: MessageDirection.OUTBOUND } }),
      1,
    );
  });
});
