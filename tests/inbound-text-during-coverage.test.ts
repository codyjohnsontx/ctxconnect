import assert from "node:assert/strict";
import { randomInt, randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import twilio from "twilio";
import { PrismaClient } from "../src/generated/prisma/client";
import {
  DeliveryStatus,
  Department,
  MessageDirection,
  NotificationType,
  Role,
} from "../src/generated/prisma/enums";
import { openOwnSchema } from "./own-schema";
import { type Browser, runAs, signIn } from "./signed-in-request";

// An inbound text locks its customer and then the thread. A coverage change
// locks threads, and must never come to need a customer after that: Postgres
// re-checks a row's foreign keys when one transaction updates it twice, so a
// second update of a thread asks for its customer. Each test holds one side at
// the point where the two cross.
//
// It writes, so it runs only when TEST_DATABASE_URL names a migrated,
// disposable database; CI's build job points it at its throwaway Postgres.
const databaseUrl = process.env.TEST_DATABASE_URL;

const AUTH_TOKEN = "test-auth-token-not-a-secret";
const WEBHOOK_URL = "https://attend.example.test/api/twilio/inbound";

describe("an inbound text while coverage changes", { skip: !databaseUrl && "TEST_DATABASE_URL is not set" }, () => {
  let own: Awaited<ReturnType<typeof openOwnSchema>> | undefined;
  let prisma: PrismaClient;
  let actions: typeof import("../src/app/actions");
  let inboundRoute: typeof import("../src/app/api/twilio/inbound/route");
  let consentReview: typeof import("../src/lib/consent-review");
  let admin: Browser;

  before(async () => {
    process.env.DATABASE_URL = databaseUrl;
    process.env.TWILIO_AUTH_TOKEN = AUTH_TOKEN;
    process.env.NEXT_PUBLIC_APP_URL = "https://attend.example.test";

    // src/lib/prisma.ts uses the client already on globalThis, so this has to be
    // there before anything in src is imported.
    own = await openOwnSchema(databaseUrl!, "text_coverage");
    prisma = new PrismaClient({ adapter: own.adapter });
    (globalThis as unknown as { prisma?: PrismaClient }).prisma = prisma;
    actions = await import("../src/app/actions");
    inboundRoute = await import("../src/app/api/twilio/inbound/route");
    consentReview = await import("../src/lib/consent-review");
    admin = await signIn({ id: await staff("admin", Role.ADMIN), isDemo: false });
  });

  after(async () => {
    await prisma?.$disconnect();
    await own?.drop();
  });

  async function staff(name: string, role: Role = Role.SERVICE) {
    const { id } = await prisma.user.create({
      data: {
        name,
        email: `${name}-${randomUUID()}@coverage-race.test`,
        passwordHash: "unused",
        role,
        department: Department.SERVICE,
        lastSeenAt: new Date(),
      },
    });

    return id;
  }

  const customer = () =>
    prisma.customer.create({
      data: { name: "Coverage race", phone: `+1888${randomInt(1_000_000, 9_999_999)}` },
    });

  const thread = (customerId: string, assignedUserId: string, more: { id?: string; coveredForUserId?: string } = {}) =>
    prisma.conversation.create({ data: { customerId, assignedUserId, department: Department.SERVICE, ...more } });

  function startCoverage(userId: string, coveringUserId: string) {
    const form = new FormData();
    form.set("userId", userId);
    form.set("coveringUserId", coveringUserId);
    form.set("kind", "temporary");

    return runAs(admin, () => actions.startConversationCoverage(form));
  }

  function endCoverage(userId: string) {
    const form = new FormData();
    form.set("userId", userId);
    form.set("outcome", "return");

    return runAs(admin, () => actions.endConversationCoverage(form));
  }

  /** Twilio's inbound webhook, signed the way Twilio signs it. */
  function deliver(from: string, twilioSid: string) {
    const fields = { From: from, Body: "Is my bike ready?", MessageSid: twilioSid, NumMedia: "0" };

    return inboundRoute.POST(
      new Request(WEBHOOK_URL, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          "x-twilio-signature": twilio.getExpectedTwilioSignature(AUTH_TOKEN, WEBHOOK_URL, fields),
        },
        body: new URLSearchParams(fields).toString(),
      }),
    );
  }

  /** Runs `write` in a transaction that stays open until `undo` is called, and is then rolled back. */
  async function heldOpen(write: (tx: Parameters<Parameters<PrismaClient["$transaction"]>[0]>[0]) => Promise<unknown>) {
    const rolledBack = new Error("rolled back on purpose");
    let release!: () => void;
    const releasing = new Promise<void>((resolve) => (release = resolve));
    let written!: () => void;
    const reached = new Promise<void>((resolve) => (written = resolve));
    const done = prisma
      .$transaction(
        async (tx) => {
          await write(tx);
          written();
          await releasing;
          throw rolledBack;
        },
        { timeout: 20_000 },
      )
      .catch((error) => {
        if (error !== rolledBack) {
          throw error;
        }
      });

    await Promise.race([reached, done]);

    return {
      undo() {
        release();
        return done;
      },
    };
  }

  /** Until this many of the suite's statements are waiting on a lock, or `finished` is over. */
  async function waitingOnLock(statements: number, finished?: Promise<unknown>) {
    let over = false;
    finished?.then(
      () => (over = true),
      () => (over = true),
    );

    for (let attempt = 0; attempt < 200 && !over; attempt += 1) {
      const { rows } = await own!.shared.query(
        `SELECT DISTINCT held.pid FROM pg_locks held
         JOIN pg_class ON pg_class.oid = held.relation
         WHERE pg_class.relnamespace = $1::regnamespace
           AND held.pid IN (SELECT pid FROM pg_locks WHERE NOT granted)`,
        [`"${own!.schema}"`],
      );

      if (rows.length >= statements) {
        return;
      }

      await new Promise((resolve) => setTimeout(resolve, 20));
    }

    assert.ok(over, `${statements} statement(s) never came to wait on a lock`);
  }

  /**
   * One text and one coverage change on the same thread. The text is stopped
   * once it holds its customer and before it reaches the thread, by another
   * transaction holding its unique MessageSid; the coverage change then runs as
   * far as it can, and only after that does the text go on.
   */
  async function cross(phone: string, conversationId: string, change: () => Promise<unknown>, holder: string) {
    const twilioSid = `SM${randomUUID().replace(/-/g, "")}`;
    const elsewhere = await thread((await customer()).id, holder);
    const hold = await heldOpen((tx) =>
      tx.message.create({
        data: {
          conversationId: elsewhere.id,
          direction: MessageDirection.INBOUND,
          body: "Never committed",
          deliveryStatus: DeliveryStatus.RECEIVED,
          twilioSid,
        },
      }),
    );
    const text = deliver(phone, twilioSid);
    await waitingOnLock(1);
    const changing = change();
    await waitingOnLock(2, changing);
    await hold.undo();
    const [answer, changed] = await Promise.allSettled([text, changing]);

    assert.ifError(changed.status === "rejected" ? changed.reason : null);
    assert.equal(answer.status === "fulfilled" && answer.value.status, 200, "the text was taken");
    assert.equal(await prisma.message.count({ where: { twilioSid, conversationId } }), 1, "the text is on the thread");

    const now = await prisma.conversation.findUniqueOrThrow({ where: { id: conversationId } });
    assert.equal(now.assignedUserId, holder);
    assert.equal(now.unread, true);

    const alerts = await prisma.notification.findMany({
      where: { conversationId, type: NotificationType.NEW_INBOUND_MESSAGE },
      select: { recipientUserId: true },
    });
    assert.deepEqual(alerts, [{ recipientUserId: holder }], "whoever holds the thread now is told, once");

    return now;
  }

  it("is stored when coverage starts", async () => {
    const [away, cover] = [await staff("away"), await staff("cover")];
    const { id: customerId, phone } = await customer();
    const { id } = await thread(customerId, away);

    const now = await cross(phone, id, () => startCoverage(away, cover), cover);

    assert.equal(now.coveredForUserId, away);
  });

  it("is stored when coverage ends", async () => {
    const [away, cover] = [await staff("away"), await staff("cover")];
    const { id: customerId, phone } = await customer();
    const { id } = await thread(customerId, away);
    await startCoverage(away, cover);

    const now = await cross(phone, id, () => endCoverage(away), away);

    assert.equal(now.coveredForUserId, null);
  });

  // The possible stop request alert, raised after a text, locks every thread of
  // the customer by id. One of these two is already covered for somebody else,
  // so the hand-off writes them separately, and not in that order.
  it("can lock all of a customer's threads while coverage starts", async () => {
    const [away, cover, further] = [await staff("away"), await staff("cover"), await staff("further")];
    const { id: customerId } = await customer();
    const order = randomUUID();
    const second = await thread(customerId, away, { id: `${order}-2` });
    const first = await thread(customerId, away, { id: `${order}-1`, coveredForUserId: further });

    const hold = await heldOpen((tx) => tx.$executeRaw`SELECT 1 FROM "Conversation" WHERE "id" = ${first.id} FOR UPDATE`);
    const logged: unknown[][] = [];
    const log = console.error;
    console.error = (...line: unknown[]) => void logged.push(line);

    try {
      const alerting = consentReview.syncConsentReviewAlert(customerId);
      await waitingOnLock(1);
      const starting = startCoverage(away, cover);
      await waitingOnLock(2, starting);
      await hold.undo();
      const [, started] = await Promise.allSettled([alerting, starting]);

      assert.ifError(started.status === "rejected" ? started.reason : null);
    } finally {
      console.error = log;
    }

    assert.deepEqual(logged, [], "the alert was written");
    const moved = await prisma.conversation.findMany({
      where: { id: { in: [first.id, second.id] } },
      orderBy: { id: "asc" },
      select: { assignedUserId: true, coveredForUserId: true },
    });
    assert.deepEqual(moved, [
      { assignedUserId: cover, coveredForUserId: further },
      { assignedUserId: cover, coveredForUserId: away },
    ]);
  });
});
