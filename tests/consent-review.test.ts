import assert from "node:assert/strict";
import { randomInt, randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { format } from "node:util";
import { PrismaPg } from "@prisma/adapter-pg";
import twilio from "twilio";
import { PrismaClient } from "../src/generated/prisma/client";
import {
  ConsentEventKind,
  ConsentMethod,
  ConversationStatus,
  Department,
  MessageDirection,
  NotificationStatus,
  NotificationType,
  Priority,
  Role,
  SmsConsentStatus,
} from "../src/generated/prisma/enums";
import { CONSENT_CHANGED, type ConsentRecordOption, previewConsentRecord } from "../src/lib/consent-record";
import { consentReplyCases } from "./consent-reply-cases";
import { mount } from "./drive-component";
import { type Browser, runAs, signIn } from "./signed-in-request";

// A text that may be a stop request in other words, over a real Postgres: it
// blocks the customer's next text on every thread, it alerts staff until a
// person answers it, and the block holds when the alert could not be written.
// The races are two real transactions crossing on the customer's row.
//
// It writes, so it runs only when TEST_DATABASE_URL names a migrated,
// disposable database. Twilio is a function that counts what it was handed.
const databaseUrl = process.env.TEST_DATABASE_URL;

// Noon at the store. The gate is handed this moment wherever a test sends a
// text the store starts, so quiet hours cannot fail the suite at night.
const MIDDAY = new Date("2026-10-20T17:00:00Z");

const suffix = randomUUID().replace(/-/g, "").slice(0, 10);
const applicationName = `consent-review-${suffix}`;
const AUTH_TOKEN = "test-auth-token-not-a-secret";
const WEBHOOK_URL = "https://attend.example.test/api/twilio/inbound";
const STOP_TEXT = "please stop texting me";
const DAY_MS = 24 * 60 * 60 * 1000;

describe("a possible stop request", { skip: !databaseUrl && "TEST_DATABASE_URL is not set" }, () => {
  let prisma: PrismaClient;
  let actions: typeof import("../src/app/actions");
  let inbound: typeof import("../src/lib/inbound-text");
  let inboundRoute: typeof import("../src/app/api/twilio/inbound/route");
  let review: typeof import("../src/lib/consent-review");
  let smsSend: typeof import("../src/lib/sms-send");
  let customerCard: typeof import("../src/components/customer-consent");
  let manager: Browser;
  let advisor: Browser;
  let parts: Browser;
  let demo: Browser;
  let failAlerts = false;
  const ids = { manager: "", advisor: "", parts: "", demo: "" };

  before(async () => {
    process.env.DATABASE_URL = databaseUrl;
    process.env.TWILIO_AUTH_TOKEN = AUTH_TOKEN;
    process.env.NEXT_PUBLIC_APP_URL = "https://attend.example.test";
    prisma = new PrismaClient({
      adapter: new PrismaPg({ connectionString: databaseUrl, application_name: applicationName }),
    }).$extends({
      query: {
        notification: {
          // Refused by Postgres itself, which ends the transaction it is in.
          async createMany({ args, query }) {
            const rows = Array.isArray(args.data) ? args.data : [args.data];

            return query(failAlerts ? { ...args, data: rows.map((row) => ({ ...row, recipientUserId: "nobody" })) } : args);
          },
        },
      },
    }) as unknown as PrismaClient;
    (globalThis as unknown as { prisma?: PrismaClient }).prisma = prisma;
    actions = await import("../src/app/actions");
    inbound = await import("../src/lib/inbound-text");
    inboundRoute = await import("../src/app/api/twilio/inbound/route");
    review = await import("../src/lib/consent-review");
    smsSend = await import("../src/lib/sms-send");
    customerCard = await import("../src/components/customer-consent");

    const user = async (name: string, role: Role, department: Department) =>
      (
        await prisma.user.create({
          data: {
            name: `${name} ${suffix}`,
            email: `${name}-${suffix}@consent-review.test`,
            passwordHash: "unused",
            role,
            department,
            lastSeenAt: new Date(),
          },
        })
      ).id;

    ids.manager = await user("manager", Role.MANAGER, Department.SERVICE);
    ids.advisor = await user("advisor", Role.SERVICE, Department.SERVICE);
    ids.parts = await user("parts", Role.PARTS, Department.PARTS);
    ids.demo = await user("demo", Role.MANAGER, Department.SERVICE);
    manager = await signIn({ id: ids.manager, isDemo: false });
    advisor = await signIn({ id: ids.advisor, isDemo: false });
    parts = await signIn({ id: ids.parts, isDemo: false });
    demo = await signIn({ id: ids.demo, isDemo: true });
  });

  after(async () => {
    // Out of the way of the sweeps another suite may run here.
    await prisma?.conversation.updateMany({
      where: { customer: { name: { startsWith: `Consent review ${suffix}` } } },
      data: { status: ConversationStatus.CLOSED },
    });
    await prisma?.$disconnect();
  });

  const phone = () => `+1888${randomInt(1_000_000, 9_999_999)}`;
  const sid = () => `SM${randomUUID().replace(/-/g, "")}`;

  /** A customer who texted first, and so may be texted, on a thread the advisor holds. */
  async function customer(options: { assignedUserId?: string | null; consent?: boolean; department?: Department } = {}) {
    const created = await prisma.customer.create({
      data: { name: `Consent review ${suffix} ${randomUUID().slice(0, 6)}`, phone: phone() },
    });
    const conversation = await prisma.conversation.create({
      data: {
        customerId: created.id,
        department: options.department ?? Department.SERVICE,
        assignedUserId: options.assignedUserId === undefined ? ids.advisor : options.assignedUserId,
      },
      include: { customer: true },
    });

    if (options.consent !== false) {
      await receive(created.phone, "Is my bike ready?");
    }

    return conversation;
  }

  type Thread = Awaited<ReturnType<typeof customer>>;

  /** What the customer card is handed about their possible stop requests. */
  const card = (on: Thread) =>
    review.stopReviewFor({ id: ids.manager, role: Role.MANAGER, department: Department.SERVICE } as never, on.customerId);

  const receive = (from: string, body: string) =>
    inbound.receiveInboundText({ from, body, twilioSid: sid(), mediaUrl: null, numMedia: 0 });

  /** One send, and how many texts reached the stand-in for Twilio. */
  async function send(on: Thread, hooks: Parameters<typeof smsSend.sendCustomerText>[1] = {}) {
    let handed = 0;
    const outcome = await smsSend.sendCustomerText(
      { userId: ids.advisor, conversation: on, body: "Ready at 3." },
      {
        now: MIDDAY,
        transport: async () => {
          handed += 1;
          return { sid: sid() };
        },
        ...hooks,
      },
    );

    return { handed, status: outcome.status };
  }

  const alerts = (on: Thread) =>
    prisma.notification.findMany({
      where: {
        type: NotificationType.CONSENT_REVIEW,
        status: { not: NotificationStatus.RESOLVED },
        conversation: { customerId: on.customerId },
      },
      select: { recipientUserId: true, priority: true, body: true, messageId: true, department: true },
    });

  const events = (on: Thread) =>
    prisma.consentEvent.findMany({ where: { customerId: on.customerId }, orderBy: { createdAt: "asc" } });

  const status = async (on: Thread) =>
    (await prisma.customer.findUniqueOrThrow({ where: { id: on.customerId } })).smsConsent;

  const newestText = (on: Thread) =>
    prisma.message.findFirstOrThrow({
      where: { conversation: { customerId: on.customerId }, direction: MessageDirection.INBOUND },
      orderBy: { createdAt: "desc" },
    });

  async function answer(browser: Browser, on: Thread, value: string, messageId?: string) {
    const form = new FormData();
    form.set("messageId", messageId ?? (await newestText(on)).id);
    form.set("answer", value);

    return runAs(browser, () => actions.answerPossibleStop(form));
  }

  /** The card's form, holding what the card would be showing now unless told otherwise. */
  async function record(browser: Browser, on: Thread, option: ConsentRecordOption, fields: Record<string, string> = {}) {
    const row = await prisma.customer.findUniqueOrThrow({ where: { id: on.customerId } });
    const { asked } = await review.readConsentRecord(prisma, on.customerId);
    const form = new FormData();
    const values = {
      customerId: on.customerId,
      option,
      evidence: "Told me at the counter",
      seenEventId: row.smsConsentEventId ?? "",
      seenReviewId: asked.at(0)?.id ?? "",
      ...fields,
    };
    for (const [name, value] of Object.entries(values)) {
      form.set(name, value);
    }

    return runAs(browser, () => actions.recordCustomerConsent(form));
  }

  function deliver(on: Thread, body: string, extra: Record<string, string> = {}, twilioSid = sid()) {
    const params = { From: on.customer.phone, Body: body, MessageSid: twilioSid, NumMedia: "0", ...extra };

    return inboundRoute.POST(
      new Request(WEBHOOK_URL, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          "x-twilio-signature": twilio.getExpectedTwilioSignature(AUTH_TOKEN, WEBHOOK_URL, params),
        },
        body: new URLSearchParams(params),
      }),
    );
  }

  async function logging(run: () => Promise<unknown>) {
    const lines: string[] = [];
    const logged = console.error;
    console.error = (...line: unknown[]) => void lines.push(format(...line));
    try {
      await run();
    } finally {
      console.error = logged;
    }

    return lines;
  }

  /** Until this many of the suite's statements are waiting on a lock. */
  async function waiting(statements: number) {
    for (let attempt = 0; attempt < 250; attempt += 1) {
      const [{ blocked }] = await prisma.$queryRaw<[{ blocked: bigint }]>`
        SELECT count(*) AS blocked FROM pg_stat_activity
        WHERE application_name = ${applicationName} AND wait_event_type = 'Lock'
      `;

      if (Number(blocked) >= statements) {
        return;
      }

      await new Promise((resolve) => setTimeout(resolve, 20));
    }

    assert.fail(`${statements} statement(s) never came to wait on a lock`);
  }

  describe("the block", () => {
    it("from a customer with consent stops the next text to them, and changes no consent", async () => {
      const on = await customer();
      assert.deepEqual(await send(on), { handed: 1, status: 200 });
      const before = await events(on);
      const sent = await prisma.message.count({ where: { conversationId: on.id, direction: MessageDirection.OUTBOUND } });

      await receive(on.customer.phone, STOP_TEXT);

      assert.deepEqual(await send(on), { handed: 0, status: 403 });
      assert.deepEqual(await events(on), before);
      assert.equal(await status(on), SmsConsentStatus.GRANTED);
      assert.equal(
        await prisma.message.count({ where: { conversationId: on.id, direction: MessageDirection.OUTBOUND } }),
        sent,
        "a refused text leaves no message",
      );
      const audit = await prisma.auditLog.findFirstOrThrow({
        where: { action: "sms.send.blocked", entityId: on.id },
      });
      assert.equal((audit.metadata as { reason: string }).reason, "CONSENT_REVIEW");
      assert.equal((await smsSend.previewSendBlock({ customerId: on.customerId, conversationId: on.id }))?.headline, "Possible stop request");
    });

    it("covers every thread of the customer", async () => {
      const on = await customer();
      const other = await prisma.conversation.create({
        data: { customerId: on.customerId, department: Department.PARTS, status: ConversationStatus.OPEN },
        include: { customer: true },
      });
      await receive(on.customer.phone, STOP_TEXT);

      assert.equal((await send(on)).handed, 0);
      assert.equal((await send(other)).handed, 0);
    });

    it("is not lifted by an ordinary text, with or without consent before it", async () => {
      for (const consent of [true, false]) {
        const on = await customer({ consent });
        await receive(on.customer.phone, STOP_TEXT);
        await receive(on.customer.phone, "ok what time do you open");

        assert.deepEqual(await send(on), { handed: 0, status: 403 }, `consent: ${consent}`);
        assert.equal((await alerts(on)).length > 0, true);
      }
    });

    it("is settled by an exact STOP or START", async () => {
      const stopped = await customer();
      await receive(stopped.customer.phone, STOP_TEXT);
      await receive(stopped.customer.phone, "STOP");
      assert.equal(await status(stopped), SmsConsentStatus.REVOKED);
      assert.equal((await send(stopped)).handed, 0);
      assert.deepEqual(await alerts(stopped), []);

      const started = await customer();
      await receive(started.customer.phone, STOP_TEXT);
      await receive(started.customer.phone, "START");
      assert.equal((await send(started)).handed, 1);
      assert.deepEqual(await alerts(started), []);
    });

    it("leaves a customer who opted out opted out when they text something ordinary", async () => {
      const on = await customer();
      await receive(on.customer.phone, "STOP");
      await prisma.conversation.update({ where: { id: on.id }, data: { unread: false } });
      await receive(on.customer.phone, "ok what time do you open");

      assert.equal(await status(on), SmsConsentStatus.REVOKED);
      assert.equal((await prisma.conversation.findUniqueOrThrow({ where: { id: on.id } })).unread, true);
      assert.equal((await send(on)).handed, 0);
    });

    it("finds in one query exactly the customers the rule finds, phrase by phrase", async () => {
      const seeded = await Promise.all(
        consentReplyCases.map(async ([body, keyword]) => {
          const on = await customer({ consent: false });
          await prisma.message.create({ data: { conversationId: on.id, direction: MessageDirection.INBOUND, body } });

          return { body, keyword, customerId: on.customerId };
        }),
      );
      const found = await review.customersWithOpenReview();

      for (const { body, keyword, customerId } of seeded) {
        assert.equal(found.has(customerId), keyword === "REVIEW", JSON.stringify(body));
        assert.equal((await review.readConsentRecord(prisma, customerId)).open.length > 0, keyword === "REVIEW");
      }
    });
  });

  describe("two actions at the same moment", () => {
    it("a send that comes second to the text is refused", async () => {
      const on = await customer();
      let sending!: ReturnType<typeof send>;
      await prisma.$transaction(
        async (tx) => {
          await inbound.recordInboundText(tx, {
            from: on.customer.phone,
            body: STOP_TEXT,
            twilioSid: sid(),
            mediaUrl: null,
            numMedia: 0,
          });
          sending = send(on);
          await waiting(1);
        },
        { timeout: 20_000 },
      );

      assert.deepEqual(await sending, { handed: 0, status: 403 });
    });

    it("a send that comes first goes, and the next one is refused", async () => {
      const on = await customer();
      let arriving: Promise<unknown> = Promise.resolve();
      const first = await send(on, {
        afterLock: async () => {
          arriving = receive(on.customer.phone, STOP_TEXT);
          await waiting(1);
        },
      });
      await arriving;

      assert.equal(first.handed, 1);
      assert.deepEqual(await send(on), { handed: 0, status: 403 });
    });

    it("a consent saved while a STOP is landing does not undo the STOP", async () => {
      const on = await customer();
      const seen = (await prisma.customer.findUniqueOrThrow({ where: { id: on.customerId } })).smsConsentEventId ?? "";
      let saving!: ReturnType<typeof record>;
      await prisma.$transaction(
        async (tx) => {
          await inbound.recordInboundText(tx, {
            from: on.customer.phone,
            body: "STOP",
            twilioSid: sid(),
            mediaUrl: null,
            numMedia: 0,
          });
          saving = record(advisor, on, "VERBAL_CONSENT", { seenEventId: seen, acknowledged: "true" });
          await waiting(1);
        },
        { timeout: 20_000 },
      );

      assert.equal((await saving).ok, false);
      assert.equal(await status(on), SmsConsentStatus.REVOKED);
      assert.equal((await send(on)).handed, 0);
    });

    it("two people answering one question leave one answer", async () => {
      const on = await customer();
      await receive(on.customer.phone, STOP_TEXT);
      const messageId = (await newestText(on)).id;
      const results = await Promise.all([
        answer(advisor, on, "OPT_OUT", messageId),
        answer(advisor, on, "OPT_OUT", messageId),
      ]);

      assert.deepEqual(results.map((result) => result.ok).sort(), [false, true]);
      assert.equal((await events(on)).filter((event) => event.kind === ConsentEventKind.REVOKED).length, 1);
    });
  });

  describe("the alert", () => {
    it("goes to the assignee at HIGH and quotes the text", async () => {
      const on = await customer();
      await receive(on.customer.phone, STOP_TEXT);
      const raised = await alerts(on);

      assert.equal(raised.length, 1);
      assert.equal(raised[0].recipientUserId, ids.advisor);
      assert.equal(raised[0].priority, Priority.HIGH);
      assert.ok(raised[0].body?.includes(STOP_TEXT));
      assert.equal(raised[0].messageId, (await newestText(on)).id);
    });

    it("goes to the managers when nobody holds the thread, then to whoever takes it", async () => {
      const on = await customer({ assignedUserId: null });
      await receive(on.customer.phone, STOP_TEXT);
      const recipients = (await alerts(on)).map((alert) => alert.recipientUserId);
      assert.ok(recipients.includes(ids.manager));
      assert.ok(!recipients.includes(ids.advisor));

      await save(on, { assignedUserId: ids.advisor });
      assert.deepEqual((await alerts(on)).map((alert) => alert.recipientUserId), [ids.advisor]);
    });

    it("leaves the former holder when the thread is set to unassigned, and stays with a manager", async () => {
      const on = await customer();
      await receive(on.customer.phone, STOP_TEXT);
      await save(on, { assignedUserId: "unassigned" });
      const recipients = (await alerts(on)).map((alert) => alert.recipientUserId);
      assert.ok(recipients.includes(ids.manager));
      assert.ok(!recipients.includes(ids.advisor));

      const held = await customer({ assignedUserId: ids.manager });
      await receive(held.customer.phone, STOP_TEXT);
      const standing = {
        type: NotificationType.CONSENT_REVIEW,
        conversationId: held.id,
        recipientUserId: ids.manager,
        status: { not: NotificationStatus.RESOLVED },
      };
      const before = await prisma.notification.findFirstOrThrow({ where: standing });
      await save(held, { assignedUserId: "unassigned" });
      assert.deepEqual(
        (await prisma.notification.findMany({ where: standing })).map((alert) => alert.id),
        [before.id],
      );
    });

    it("follows the thread to another department", async () => {
      const on = await customer({ assignedUserId: null });
      await receive(on.customer.phone, STOP_TEXT);
      const raised = await alerts(on);
      await save(on, { assignedUserId: "unassigned", department: Department.PARTS });

      const moved = await alerts(on);
      assert.equal(moved.length, raised.length);
      assert.deepEqual([...new Set(moved.map((alert) => alert.department))], [Department.PARTS]);
    });

    const save = (on: Thread, fields: Record<string, string>) => {
      const form = new FormData();
      const values = {
        conversationId: on.id,
        assignedUserId: ids.advisor,
        status: ConversationStatus.OPEN,
        department: Department.SERVICE,
        priority: Priority.NORMAL,
        ...fields,
      };
      for (const [name, value] of Object.entries(values)) {
        form.set(name, value);
      }

      return runAs(manager, () => actions.updateConversation(form));
    };

    it("stands through reading, a note, a hand-off and closing the thread", async () => {
      const on = await customer();
      await receive(on.customer.phone, STOP_TEXT);

      await runAs(advisor, () => actions.markConversationRead(on.id));
      assert.equal((await alerts(on)).length, 1, "read");

      const note = new FormData();
      note.set("conversationId", on.id);
      note.set("body", "Called, no answer");
      await runAs(advisor, () => actions.addInternalNote(note));
      assert.equal((await alerts(on)).length, 1, "a note");

      await save(on, { assignedUserId: ids.manager });
      assert.deepEqual((await alerts(on)).map((alert) => alert.recipientUserId), [ids.manager], "a hand-off");

      await save(on, { assignedUserId: ids.manager, status: ConversationStatus.CLOSED });
      assert.equal((await alerts(on)).length, 1, "closed");
      assert.equal((await send(on)).handed, 0);
    });

    it("climbs to URGENT once nobody has answered for a day, and a priority edit does not lower it", async () => {
      const on = await customer();
      await receive(on.customer.phone, STOP_TEXT);
      const old = new Date(Date.now() - DAY_MS - 60_000);
      await prisma.message.update({ where: { id: (await newestText(on)).id }, data: { createdAt: old } });
      // The grant has to stay before the text for the text to stay open.
      await review.syncConsentReviewAlerts();
      assert.deepEqual((await alerts(on)).map((alert) => alert.priority), [Priority.URGENT]);

      await save(on, { priority: Priority.LOW });
      assert.deepEqual((await alerts(on)).map((alert) => alert.priority), [Priority.URGENT]);
    });

    it("cannot lose the text or the block when it is not saved, logs only a code, and is raised later", async () => {
      const on = await customer();
      failAlerts = true;
      let lines: string[];
      let response!: Response;
      try {
        lines = await logging(async () => {
          response = await deliver(on, STOP_TEXT);
        });
      } finally {
        failAlerts = false;
      }

      assert.equal(response.status, 200);
      assert.equal((await newestText(on)).body, STOP_TEXT);
      assert.deepEqual(await alerts(on), []);
      assert.equal((await send(on)).handed, 0);
      assert.ok(lines.some((line) => line.includes(NotificationType.CONSENT_REVIEW) && line.includes(on.id)));
      for (const personal of [STOP_TEXT, on.customer.phone, on.customer.name]) {
        assert.ok(!lines.join("\n").includes(personal), personal);
      }

      await review.syncConsentReviewAlerts();
      assert.equal((await alerts(on)).length, 1);
    });

    it("is raised once when Twilio delivers the text twice, and is not raised again once answered", async () => {
      const on = await customer();
      const twilioSid = sid();
      await deliver(on, STOP_TEXT, {}, twilioSid);
      await deliver(on, STOP_TEXT, {}, twilioSid);
      assert.equal((await alerts(on)).length, 1);

      assert.deepEqual(await answer(advisor, on, "NOT_A_STOP"), { ok: true });
      await deliver(on, STOP_TEXT, {}, twilioSid);
      assert.deepEqual(await alerts(on), []);
      assert.equal((await send(on)).handed, 1);
    });
  });

  describe("HELP", () => {
    it("is stored, writes no event and sends nothing", async () => {
      const on = await customer({ consent: false });
      assert.equal((await deliver(on, "HELP", { OptOutType: "HELP" })).status, 200);

      assert.equal((await newestText(on)).body, "HELP");
      assert.deepEqual(await events(on), []);
      assert.equal(
        await prisma.message.count({ where: { conversationId: on.id, direction: MessageDirection.OUTBOUND } }),
        0,
      );
    });

    it("keeps Twilio's own reading on the event a STOP writes", async () => {
      const on = await customer();
      await deliver(on, "STOP", { OptOutType: "STOP" });
      assert.equal((await events(on)).at(-1)?.providerRef, "STOP");
    });
  });

  describe("a person's answer", () => {
    it("Record opt-out writes the request with the text as its evidence, and withdraws the alert", async () => {
      const on = await customer();
      await receive(on.customer.phone, STOP_TEXT);
      const text = await newestText(on);
      assert.deepEqual(await answer(advisor, on, "OPT_OUT"), { ok: true });

      const written = (await events(on)).at(-1);
      assert.equal(written?.method, ConsentMethod.STAFF_RECORDED_REQUEST);
      assert.equal(written?.kind, ConsentEventKind.REVOKED);
      assert.equal(written?.messageId, text.id);
      assert.equal(written?.recordedByUserId, ids.advisor);
      assert.ok(written?.evidence?.includes(STOP_TEXT));
      assert.deepEqual(written?.occurredAt, text.createdAt);
      assert.equal(await status(on), SmsConsentStatus.REVOKED);
      assert.deepEqual(await alerts(on), []);
    });

    it("Not a stop request writes no event, says who answered, and a later one asks again", async () => {
      const on = await customer();
      await receive(on.customer.phone, STOP_TEXT);
      const text = await newestText(on);
      const before = await events(on);
      assert.deepEqual(await answer(advisor, on, "NOT_A_STOP"), { ok: true });

      assert.deepEqual(await events(on), before);
      const audit = await prisma.auditLog.findFirstOrThrow({ where: { entityId: text.id } });
      assert.equal(audit.userId, ids.advisor);
      assert.ok(!JSON.stringify(audit.metadata).includes(STOP_TEXT));
      assert.equal((await send(on)).handed, 1);

      await receive(on.customer.phone, "do not text me");
      assert.equal((await send(on)).handed, 0);
      assert.equal((await alerts(on)).length, 1);
    });

    const ORDINARY = "Can I stop by Saturday? Text me";
    it("Not a stop request on a new customer's only text records them texting first, and a reply may go", async () => {
      const on = await customer({ consent: false });
      await receive(on.customer.phone, ORDINARY);
      const text = await newestText(on);
      assert.equal((await send(on)).handed, 0);
      assert.equal((await card(on)).review?.countsAsTextingFirst, true);
      assert.deepEqual(await answer(advisor, on, "NOT_A_STOP"), { ok: true });

      const written = await events(on);
      assert.equal(written.length, 1);
      assert.equal(written[0].kind, ConsentEventKind.GRANTED);
      assert.equal(written[0].method, ConsentMethod.CUSTOMER_TEXTED_FIRST);
      assert.equal(written[0].messageId, text.id);
      assert.deepEqual(written[0].occurredAt, text.createdAt);
      const audit = await prisma.auditLog.findFirstOrThrow({ where: { entityId: text.id } });
      assert.equal(audit.userId, ids.advisor);
      assert.equal((await send(on)).handed, 1);
    });

    it("Not a stop request after a STOP has arrived leaves them opted out", async () => {
      const on = await customer({ consent: false });
      await receive(on.customer.phone, ORDINARY);
      const messageId = (await newestText(on)).id;
      await receive(on.customer.phone, "STOP");

      assert.equal((await answer(advisor, on, "NOT_A_STOP", messageId)).ok, false);
      assert.deepEqual((await events(on)).map((event) => event.method), [ConsentMethod.KEYWORD_STOP]);
      assert.equal(await status(on), SmsConsentStatus.REVOKED);
      assert.equal((await send(on)).handed, 0);
    });

    it("Not a stop request on one of two open texts writes no event and leaves the block", async () => {
      const on = await customer({ consent: false });
      await receive(on.customer.phone, ORDINARY);
      await receive(on.customer.phone, STOP_TEXT);
      assert.equal((await card(on)).review?.countsAsTextingFirst, false);
      assert.deepEqual(await answer(advisor, on, "NOT_A_STOP"), { ok: true });

      assert.deepEqual(await events(on), []);
      assert.equal((await send(on)).handed, 0);
    });

    it("Not a stop request pressed twice at once writes one event", async () => {
      const on = await customer({ consent: false });
      await receive(on.customer.phone, ORDINARY);
      const messageId = (await newestText(on)).id;
      const results = await Promise.all([
        answer(advisor, on, "NOT_A_STOP", messageId),
        answer(manager, on, "NOT_A_STOP", messageId),
      ]);

      assert.deepEqual(results.map((result) => result.ok).sort(), [false, true]);
      assert.equal((await events(on)).length, 1);
    });

    it("Not a stop request never lifts an opt-out", async () => {
      const on = await customer();
      await receive(on.customer.phone, "STOP");
      await receive(on.customer.phone, ORDINARY);
      const before = await events(on);

      assert.equal((await answer(advisor, on, "NOT_A_STOP")).ok, false);
      assert.deepEqual(await events(on), before);
      assert.equal(await status(on), SmsConsentStatus.REVOKED);
    });
  });

  describe("a staff record", () => {
    it("refuses an empty evidence box in the form, and saves nothing", async () => {
      const on = await customer();
      const before = await events(on);
      const result = await record(manager, on, "STOP_REQUEST", { evidence: "   " });

      assert.equal(result.ok, false);
      assert.match(result.ok ? "" : result.message, /cannot be saved without it/);
      assert.deepEqual(await events(on), before);
    });

    it("records a stop request that blocks the next text", async () => {
      const on = await customer();
      assert.deepEqual(await record(advisor, on, "STOP_REQUEST", { evidence: "Asked on the phone" }), { ok: true });

      const written = (await events(on)).at(-1);
      assert.equal(written?.evidence, "Asked on the phone");
      assert.equal(written?.recordedByUserId, ids.advisor);
      assert.equal(written?.phone, on.customer.phone);
      assert.equal((await send(on)).handed, 0);
      const audit = await prisma.auditLog.findFirstOrThrow({
        where: { action: "consent.record", entityId: on.customerId },
      });
      assert.ok(!JSON.stringify(audit.metadata).includes("phone"));
    });

    it("records verbal and written consent for a customer who never texted", async () => {
      for (const option of ["VERBAL_CONSENT", "WRITTEN_CONSENT"] as const) {
        const on = await customer({ consent: false });
        assert.equal((await send(on)).handed, 0);
        assert.deepEqual(await record(advisor, on, option), { ok: true });
        assert.equal((await send(on)).handed, 1, option);
      }
    });

    it("allows texts over a STOP only when she confirms it", async () => {
      const on = await customer();
      await receive(on.customer.phone, "STOP");

      assert.equal((await record(advisor, on, "VERBAL_CONSENT")).ok, false);
      assert.equal(await status(on), SmsConsentStatus.REVOKED);
      assert.deepEqual(await record(advisor, on, "VERBAL_CONSENT", { acknowledged: "true" }), { ok: true });
      assert.equal(await status(on), SmsConsentStatus.GRANTED);
    });

    it("keeps a consent dated before a STOP as history", async () => {
      const on = await customer();
      await receive(on.customer.phone, "STOP");
      const happenedAt = new Date(Date.now() - DAY_MS).toISOString();
      assert.deepEqual(await record(advisor, on, "WRITTEN_CONSENT", { happenedAt }), { ok: true });

      assert.equal(await status(on), SmsConsentStatus.REVOKED);
      assert.equal((await send(on)).handed, 0);
    });

    it("refuses a stop request that would stop nothing, a date to come, and a date with no zone", async () => {
      const on = await customer();
      const before = await events(on);
      for (const happenedAt of [
        new Date(Date.now() - DAY_MS).toISOString(),
        new Date(Date.now() + DAY_MS).toISOString(),
        "2026-12-01T10:00",
      ]) {
        assert.equal((await record(advisor, on, "STOP_REQUEST", { happenedAt })).ok, false, happenedAt);
      }
      assert.deepEqual(await events(on), before);
    });

    it("refuses a consent decided before a possible stop request she has not seen", async () => {
      const on = await customer();
      await receive(on.customer.phone, STOP_TEXT);

      assert.equal((await record(advisor, on, "VERBAL_CONSENT", { seenReviewId: "" })).ok, false);
      assert.equal((await send(on)).handed, 0);
      assert.deepEqual(await record(advisor, on, "VERBAL_CONSENT"), { ok: true });
      assert.equal((await send(on)).handed, 1);
      assert.deepEqual(await alerts(on), []);
    });

    /** A STOP, then a possible stop request, and a moment between the two. */
    async function askedAgainAfterStop() {
      const on = await customer();
      await receive(on.customer.phone, "STOP");
      const between = new Date((await newestText(on)).createdAt.getTime() + 1);
      await new Promise((resolve) => setTimeout(resolve, 20));
      await receive(on.customer.phone, "I said stop texting me");

      return { on, between };
    }

    async function cardSays(on: Thread, option: ConsentRecordOption, happenedAt: Date | null) {
      const { smsConsent, smsConsentEvent } = await prisma.customer.findUniqueOrThrow({
        where: { id: on.customerId },
        include: { smsConsentEvent: true },
      });
      const { latestRequest } = await card(on);

      return previewConsentRecord({
        option,
        happenedAt,
        status: smsConsent,
        since: smsConsentEvent?.occurredAt ?? null,
        reviewAskedAt: latestRequest?.askedAt ?? null,
      }).sentence;
    }

    it("says texts stay blocked when a consent over a STOP is older than what they asked since, and they do", async () => {
      for (const option of ["VERBAL_CONSENT", "WRITTEN_CONSENT", "CORRECTION_ALLOW"] as const) {
        const { on, between } = await askedAgainAfterStop();
        assert.equal((await card(on)).review, null);
        assert.deepEqual(await alerts(on), []);
        assert.equal((await review.customersWithOpenReview()).has(on.customerId), false);

        assert.match(await cardSays(on, option, between), /texts stay blocked/);
        const fields = { happenedAt: between.toISOString(), acknowledged: "true" };
        assert.deepEqual(await record(advisor, on, option, fields), { ok: true });

        assert.equal(await status(on), SmsConsentStatus.GRANTED);
        assert.deepEqual(await send(on), { handed: 0, status: 403 });
        assert.equal((await alerts(on)).length, 1);
      }
    });

    it("says a consent given just now allows texts over both, and it does", async () => {
      const { on } = await askedAgainAfterStop();
      assert.match(await cardSays(on, "VERBAL_CONSENT", null), /allows texts to them again/);
      assert.deepEqual(await record(advisor, on, "VERBAL_CONSENT", { acknowledged: "true" }), { ok: true });

      assert.equal((await send(on)).handed, 1);
      assert.deepEqual(await alerts(on), []);
    });

    it("refuses a consent over a STOP when they have asked again since she read the card", async () => {
      const { on } = await askedAgainAfterStop();
      const before = await events(on);

      assert.equal((await record(advisor, on, "VERBAL_CONSENT", { seenReviewId: "", acknowledged: "true" })).ok, false);
      assert.deepEqual(await events(on), before);
    });

    it("corrects a mistake in either direction", async () => {
      const on = await customer();
      assert.deepEqual(await record(manager, on, "CORRECTION_BLOCK"), { ok: true });
      assert.equal(await status(on), SmsConsentStatus.REVOKED);
      assert.deepEqual(await record(manager, on, "CORRECTION_ALLOW", { acknowledged: "true" }), { ok: true });
      assert.equal(await status(on), SmsConsentStatus.GRANTED);
    });
  });

  describe("a draft on the card while the record changes under it", () => {
    const EVIDENCE = "Said yes to texts at the counter";
    const option = (props: Record<string, unknown>) => props.id === "consent-option";
    const evidence = (props: Record<string, unknown>) => props.id === "consent-evidence";
    const tick = (props: Record<string, unknown>) => props.type === "checkbox";
    const alertText = (props: Record<string, unknown>) => props.id === "consent-error";
    const saveButton = (props: Record<string, unknown>) => props.type === "submit";

    /** What the inbox page hands the card now. */
    async function cardProps(on: Thread) {
      const row = await prisma.customer.findUniqueOrThrow({
        where: { id: on.customerId },
        include: { smsConsentEvent: true },
      });

      return {
        customerId: row.id,
        status: row.smsConsent,
        since: row.smsConsentEvent?.occurredAt ?? null,
        eventId: row.smsConsentEventId,
        ...(await card(on)),
      };
    }

    /** The form opened, one option picked and the evidence typed. */
    async function draft(on: Thread, picked: ConsentRecordOption) {
      const form = mount(customerCard.CustomerConsent, await cardProps(on));
      await form.fire((props) => Array.isArray(props.children) && props.children.includes("Record consent or a stop request"), "onClick");
      await form.fire(option, "onChange", { target: { value: picked } });
      await form.fire(evidence, "onChange", { target: { value: EVIDENCE } });

      return {
        ...form,
        pick: (value: ConsentRecordOption) => form.fire(option, "onChange", { target: { value } }),
        confirm: () => form.fire(tick, "onChange", { target: { checked: true } }),
        save: () =>
          runAs(advisor, () => form.fire((props) => "onSubmit" in props, "onSubmit", { preventDefault() {} })),
      };
    }

    for (const refreshed of [true, false]) {
      it(`refuses a consent over a stop request that arrived since, ${refreshed ? "with" : "without"} a refresh, until she picks again`, async () => {
        const on = await customer();
        const before = await events(on);
        const form = await draft(on, "VERBAL_CONSENT");
        await receive(on.customer.phone, STOP_TEXT);
        if (refreshed) {
          form.refresh(await cardProps(on));
        }

        await form.save();
        assert.deepEqual(await events(on), before);
        assert.deepEqual(await send(on), { handed: 0, status: 403 });
        assert.equal(form.find(alertText)?.children, CONSENT_CHANGED);
        assert.equal(form.find(evidence)?.value, EVIDENCE, "what she typed is kept");
        assert.equal(form.find(option)?.value, "");
        assert.equal(form.find(saveButton)?.disabled, true, "a second press cannot save it");

        form.refresh(await cardProps(on));
        await form.pick("VERBAL_CONSENT");
        await form.save();
        assert.equal((await events(on)).at(-1)?.evidence, EVIDENCE);
        assert.equal((await send(on)).handed, 1);
      });
    }

    it("refuses a consent over a STOP that arrived since, even with its box ticked", async () => {
      const on = await customer();
      const form = await draft(on, "WRITTEN_CONSENT");
      await receive(on.customer.phone, "STOP");
      form.refresh(await cardProps(on));
      await form.confirm();

      await form.save();
      assert.equal(await status(on), SmsConsentStatus.REVOKED);

      await form.pick("WRITTEN_CONSENT");
      assert.equal(form.find(tick)?.checked, false);
      await form.confirm();
      await form.save();
      assert.equal(await status(on), SmsConsentStatus.GRANTED);
    });

    it("keeps what she typed when she answers the stop request in between", async () => {
      const on = await customer();
      const form = await draft(on, "VERBAL_CONSENT");
      await receive(on.customer.phone, STOP_TEXT);
      form.refresh(await cardProps(on));
      await form.save();

      await runAs(advisor, () => form.fire((props) => props.children === "Not a stop request" && "onClick" in props, "onClick"));
      form.refresh(await cardProps(on));
      assert.equal(form.find(evidence)?.value, EVIDENCE);

      await form.pick("VERBAL_CONSENT");
      await form.save();
      assert.equal((await events(on)).at(-1)?.evidence, EVIDENCE);
      assert.equal(form.find(evidence), undefined, "a saved record closes the form");
    });

    it("saves a stop request whatever arrived since", async () => {
      const on = await customer();
      const form = await draft(on, "STOP_REQUEST");
      await receive(on.customer.phone, STOP_TEXT);
      form.refresh(await cardProps(on));

      await form.save();
      assert.equal(await status(on), SmsConsentStatus.REVOKED);
    });
  });

  describe("who may", () => {
    it("refuses staff who cannot open the customer", async () => {
      const on = await customer();
      await receive(on.customer.phone, STOP_TEXT);
      const before = await events(on);

      await assert.rejects(record(parts, on, "STOP_REQUEST"));
      await assert.rejects(answer(parts, on, "NOT_A_STOP"));
      await assert.rejects(runAs(new Map(), () => answer(new Map(), on, "NOT_A_STOP")));
      assert.deepEqual(await events(on), before);
      assert.equal((await alerts(on)).length, 1);
    });

    it("does not let somebody answer, or read, a text on a thread they cannot open", async () => {
      const on = await customer();
      await prisma.conversation.create({ data: { customerId: on.customerId, department: Department.PARTS } });
      await prisma.message.create({
        data: { conversationId: on.id, direction: MessageDirection.INBOUND, body: STOP_TEXT },
      });

      await assert.rejects(answer(parts, on, "NOT_A_STOP"));
      const { review: seen } = await review.stopReviewFor({ id: ids.parts, role: Role.PARTS, department: Department.PARTS } as never, on.customerId);
      assert.equal(seen?.quote, null);
      assert.equal(seen?.department, Department.SERVICE);
    });

    it("saves nothing from the shared demo account", async () => {
      const on = await customer();
      await receive(on.customer.phone, STOP_TEXT);
      const before = await events(on);

      assert.equal((await record(demo, on, "STOP_REQUEST")).ok, false);
      assert.equal((await answer(demo, on, "OPT_OUT")).ok, false);
      assert.deepEqual(await events(on), before);
    });
  });
});
