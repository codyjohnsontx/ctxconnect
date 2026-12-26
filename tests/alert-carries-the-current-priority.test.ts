import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { PrismaPg } from "@prisma/adapter-pg";
import twilio from "twilio";
import { PrismaClient } from "../src/generated/prisma/client";
import {
  ConversationStatus,
  DeliveryStatus,
  Department,
  MessageDirection,
  NotificationStatus,
  NotificationType,
  Priority,
  Role,
} from "../src/generated/prisma/enums";
import { type Browser, runAs, signIn } from "./signed-in-request";

// An alert about a thread ranks where the thread ranks, and two writers read
// that rank before they wrote the alert: assigning a thread, and a customer's
// text landing on it. A priority change committing in between left the alert at
// the old rank, and nothing raises either alert again to correct it. A text that
// failed read it before waiting on Twilio, so it is raced here too. Each race
// is two real transactions, held at the moment they cross by row locks.
//
// It writes, so it runs only when TEST_DATABASE_URL names a migrated,
// disposable database; CI's build job points it at its throwaway Postgres.
const databaseUrl = process.env.TEST_DATABASE_URL;

type Actions = typeof import("../src/app/actions");
type Inbound = typeof import("../src/lib/inbound-text");
type InboundRoute = typeof import("../src/app/api/twilio/inbound/route");
type SmsSend = typeof import("../src/lib/sms-send");
type StatusRoute = typeof import("../src/app/api/twilio/status/route");

const suffix = randomUUID().replace(/-/g, "").slice(0, 10);
const applicationName = `alert-priority-${suffix}`;
const AUTH_TOKEN = "test-auth-token-not-a-secret";
const WEBHOOK_URL = "https://attend.example.test/api/twilio/inbound";

describe("an alert carries the priority its thread has", { skip: !databaseUrl && "TEST_DATABASE_URL is not set" }, () => {
  let prisma: PrismaClient;
  let actions: Actions;
  let inbound: Inbound;
  let inboundRoute: InboundRoute;
  let smsSend: SmsSend;
  let statusRoute: StatusRoute;
  let assigner: Browser;
  let editor: Browser;
  let failAlerts = false;
  let count = 0;
  const ids = { assigner: "", editor: "", advisor: "", cover: "" };

  before(async () => {
    process.env.DATABASE_URL = databaseUrl;
    process.env.TWILIO_AUTH_TOKEN = AUTH_TOKEN;
    process.env.NEXT_PUBLIC_APP_URL = "https://attend.example.test";

    // src/lib/prisma.ts uses the client already on globalThis, so this has to be
    // there before anything in src is imported. The name is how `waiting` tells
    // this suite's connections from those of a suite running beside it.
    prisma = new PrismaClient({
      adapter: new PrismaPg({ connectionString: databaseUrl, application_name: applicationName }),
    }).$extends({
      query: {
        notification: {
          async createMany({ args, query }) {
            if (failAlerts) {
              throw new Error("The alert could not be written.");
            }

            return query(args);
          },
        },
      },
    }) as unknown as PrismaClient;
    (globalThis as unknown as { prisma?: PrismaClient }).prisma = prisma;
    actions = await import("../src/app/actions");
    inbound = await import("../src/lib/inbound-text");
    inboundRoute = await import("../src/app/api/twilio/inbound/route");
    smsSend = await import("../src/lib/sms-send");
    statusRoute = await import("../src/app/api/twilio/status/route");

    const user = async (name: string, role: Role) =>
      (
        await prisma.user.create({
          data: {
            name: `${name} ${suffix}`,
            email: `${name}-${suffix}@alert-priority.test`,
            passwordHash: "unused",
            role,
            department: Department.SERVICE,
            // Seen just now, so a request does not write to the account the
            // first race holds and stall before it reaches the thread.
            lastSeenAt: new Date(),
          },
        })
      ).id;

    ids.assigner = await user("assigner", Role.MANAGER);
    ids.editor = await user("editor", Role.MANAGER);
    ids.advisor = await user("advisor", Role.SERVICE);
    ids.cover = await user("cover", Role.SERVICE);
    assigner = await signIn({ id: ids.assigner, isDemo: false });
    editor = await signIn({ id: ids.editor, isDemo: false });
  });

  after(async () => {
    // Out of the way of the operational sweep another suite may run here.
    await prisma?.conversation.updateMany({
      where: { customer: { name: { startsWith: `Alert priority ${suffix}` } } },
      data: { status: ConversationStatus.CLOSED },
    });
    await prisma?.$disconnect();
  });

  async function thread(assignedUserId: string | null) {
    count += 1;
    const customer = await prisma.customer.create({
      data: { name: `Alert priority ${suffix} ${count}`, phone: `+1777${parseInt(suffix.slice(0, 5), 16) % 10000}${1000 + count}` },
    });

    return prisma.conversation.create({
      data: { customerId: customer.id, department: Department.SERVICE, assignedUserId, priority: Priority.NORMAL },
      include: { customer: true },
    });
  }

  type Thread = Awaited<ReturnType<typeof thread>>;

  /** The thread's controls panel, saved. It posts every field, changed or not. */
  const save = (browser: Browser, conversationId: string, assignedUserId: string, priority: Priority) => {
    const form = new FormData();
    form.set("conversationId", conversationId);
    form.set("assignedUserId", assignedUserId);
    form.set("status", ConversationStatus.OPEN);
    form.set("department", Department.SERVICE);
    form.set("priority", priority);

    return runAs(browser, () => actions.updateConversation(form));
  };

  const text = (on: Thread) => ({
    from: on.customer.phone,
    body: "Is my bike ready?",
    twilioSid: `SM${suffix}${randomUUID().replace(/-/g, "").slice(0, 16)}`,
    mediaUrl: null,
    numMedia: 0,
  });

  /** Runs `write` in a transaction that stays open until `commit` is called. */
  async function heldOpen(write: (tx: Parameters<Inbound["recordInboundText"]>[0]) => Promise<unknown>) {
    let commit!: () => void;
    const committing = new Promise<void>((resolve) => (commit = resolve));
    let written!: () => void;
    const reached = new Promise<void>((resolve) => (written = resolve));
    const done = prisma.$transaction(
      async (tx) => {
        await write(tx);
        written();
        await committing;
      },
      { timeout: 20_000 },
    );

    await Promise.race([reached, done]);

    return { commit, done };
  }

  /** Until this many of the suite's statements are waiting on a row lock, or `finished` is. */
  async function waiting(statements: number, finished?: Promise<unknown>) {
    let over = false;
    finished?.then(
      () => (over = true),
      () => (over = true),
    );

    for (let attempt = 0; attempt < 200 && !over; attempt += 1) {
      const [{ blocked }] = await prisma.$queryRaw<[{ blocked: bigint }]>`
        SELECT count(*) AS blocked FROM pg_stat_activity
        WHERE application_name = ${applicationName} AND wait_event_type = 'Lock'
      `;

      if (Number(blocked) >= statements) {
        return;
      }

      await new Promise((resolve) => setTimeout(resolve, 20));
    }

    assert.ok(over, `${statements} statement(s) never came to wait on a lock`);
  }

  const alerts = (conversationId: string) =>
    prisma.notification.findMany({
      where: { conversationId },
      select: { type: true, recipientUserId: true, priority: true },
    });

  /** Twilio's inbound webhook, signed the way Twilio signs it. */
  function deliver(message: ReturnType<typeof text>) {
    const fields = { From: message.from, Body: message.body, MessageSid: message.twilioSid, NumMedia: "0" };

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

  it("when the priority changes while the thread is being assigned", async () => {
    const unowned = await thread(null);
    // The audit row names who assigned it, so holding that account stops the
    // assignment after it has updated the thread and before it writes the alert.
    const hold = await heldOpen((tx) => tx.$queryRaw`SELECT 1 FROM "User" WHERE "id" = ${ids.assigner} FOR UPDATE`);
    const assigning = save(assigner, unowned.id, ids.advisor, Priority.NORMAL);
    await waiting(1);

    const raising = save(editor, unowned.id, ids.advisor, Priority.URGENT);
    await waiting(2, raising);
    hold.commit();
    await Promise.all([hold.done, assigning, raising]);

    assert.deepEqual(await alerts(unowned.id), [
      { type: NotificationType.CONVERSATION_ASSIGNED, recipientUserId: ids.advisor, priority: Priority.URGENT },
    ]);
    // The second save found the thread already hers, so it assigned nothing.
    assert.equal(await prisma.message.count({ where: { conversationId: unowned.id } }), 1);
  });

  it("when a text lands while the priority is changing", async () => {
    const held = await thread(ids.advisor);
    const edit = await heldOpen((tx) =>
      tx.conversation.update({ where: { id: held.id }, data: { priority: Priority.URGENT } }),
    );
    const landing = prisma.$transaction((tx) => inbound.recordInboundText(tx, text(held)));
    await waiting(1);
    edit.commit();
    await Promise.all([edit.done, landing]);

    assert.deepEqual(await alerts(held.id), [
      { type: NotificationType.NEW_INBOUND_MESSAGE, recipientUserId: ids.advisor, priority: Priority.URGENT },
    ]);
  });

  it("when a text lands while the thread is changing hands", async () => {
    const held = await thread(ids.advisor);
    const edit = await heldOpen((tx) =>
      tx.conversation.update({ where: { id: held.id }, data: { assignedUserId: ids.cover } }),
    );
    const landing = prisma.$transaction((tx) => inbound.recordInboundText(tx, text(held)));
    await waiting(1);
    edit.commit();
    await Promise.all([edit.done, landing]);

    assert.deepEqual(await alerts(held.id), [
      { type: NotificationType.NEW_INBOUND_MESSAGE, recipientUserId: ids.cover, priority: Priority.NORMAL },
    ]);
  });

  it("when the priority changes while a text is landing", async () => {
    const held = await thread(ids.advisor);
    const landing = await heldOpen((tx) => inbound.recordInboundText(tx, text(held)));
    const raising = save(editor, held.id, ids.advisor, Priority.URGENT);
    await waiting(1);
    landing.commit();
    await Promise.all([landing.done, raising]);

    assert.deepEqual(await alerts(held.id), [
      { type: NotificationType.NEW_INBOUND_MESSAGE, recipientUserId: ids.advisor, priority: Priority.URGENT },
    ]);
  });

  it("when the priority changes while the coverage the thread is under is ending", async () => {
    // Covered for the advisor and routed on by hand, with an alert still
    // addressed to the cover: ending the coverage moves the alert, not the thread.
    const routedOn = await thread(ids.editor);
    await prisma.user.update({
      where: { id: ids.advisor },
      data: { coveredByUserId: ids.cover, coveredSince: new Date() },
    });
    await prisma.conversation.update({ where: { id: routedOn.id }, data: { coveredForUserId: ids.advisor } });
    await prisma.notification.create({
      data: {
        type: NotificationType.NEW_INBOUND_MESSAGE,
        title: "New customer message",
        recipientUserId: ids.cover,
        conversationId: routedOn.id,
      },
    });

    // Stops the save at its audit row, holding the thread but not yet its alert.
    const hold = await heldOpen((tx) => tx.$queryRaw`SELECT 1 FROM "User" WHERE "id" = ${ids.assigner} FOR UPDATE`);
    const raising = save(assigner, routedOn.id, ids.editor, Priority.URGENT);
    await waiting(1);
    const form = new FormData();
    form.set("userId", ids.advisor);
    form.set("outcome", "return");
    const advisor = await signIn({ id: ids.advisor, isDemo: false });
    const ending = runAs(advisor, () => actions.endConversationCoverage(form));
    await waiting(2, ending);
    hold.commit();
    await Promise.all([hold.done, raising, ending]);

    assert.deepEqual(await alerts(routedOn.id), [
      { type: NotificationType.NEW_INBOUND_MESSAGE, recipientUserId: ids.editor, priority: Priority.URGENT },
    ]);
  });

  /** A thread whose customer texted first, so the gate lets a reply go. */
  async function textedThread() {
    const held = await thread(ids.advisor);
    await prisma.$transaction((tx) => inbound.recordInboundText(tx, text(held)));

    return held;
  }

  /** The advisor's reply, with Twilio played by a transport that refuses it. */
  const refusedReply = (on: Thread, beforeRefusing: () => Promise<unknown> = async () => {}) =>
    smsSend.sendCustomerText(
      { userId: ids.advisor, conversation: on, body: "Yes, ready at 3." },
      {
        transport: async () => {
          await beforeRefusing();
          throw Object.assign(new Error("Invalid 'To' number"), { status: 400, code: 21211 });
        },
      },
    );

  const sentReply = (on: Thread, deliveryStatus: DeliveryStatus, twilioSid: string | null) =>
    prisma.message.create({
      data: {
        conversationId: on.id,
        senderUserId: ids.advisor,
        direction: MessageDirection.OUTBOUND,
        body: "Yes, ready at 3.",
        deliveryStatus,
        twilioSid,
      },
    });

  const newSid = () => `SM${suffix}${randomUUID().replace(/-/g, "").slice(0, 16)}`;

  /** Twilio's status callback for one of our texts, signed the way Twilio signs it. */
  function report(messageId: string, twilioSid: string, status: string) {
    const url = smsSend.statusCallbackUrl(messageId) ?? "";
    const fields = { MessageSid: twilioSid, MessageStatus: status };

    return statusRoute.POST(
      new Request(url, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          "x-twilio-signature": twilio.getExpectedTwilioSignature(AUTH_TOKEN, url, fields),
        },
        body: new URLSearchParams(fields).toString(),
      }),
    );
  }

  /** The managers' copies of the failed-text alert, which other suites' managers may hold too. */
  const failureAlerts = (conversationId: string) =>
    prisma.notification.findMany({
      where: {
        conversationId,
        type: NotificationType.MESSAGE_FAILED,
        recipientUserId: { in: [ids.assigner, ids.editor] },
      },
      select: { priority: true, department: true },
    });

  const twice = (priority: Priority, department: Department = Department.SERVICE) => [
    { priority, department },
    { priority, department },
  ];

  const replyStatus = async (conversationId: string) =>
    (await prisma.message.findFirstOrThrow({ where: { conversationId, direction: MessageDirection.OUTBOUND } }))
      .deliveryStatus;

  it("when the priority changed while Twilio was refusing a text", async () => {
    const held = await textedThread();

    const outcome = await refusedReply(held, () => save(editor, held.id, ids.advisor, Priority.URGENT));

    assert.notEqual(outcome.status, 200);
    assert.deepEqual(await failureAlerts(held.id), twice(Priority.URGENT));
  });

  it("when a text fails while the priority and department are changing", async () => {
    const held = await textedThread();
    const edit = await heldOpen((tx) =>
      tx.conversation.update({
        where: { id: held.id },
        data: { priority: Priority.URGENT, department: Department.PARTS },
      }),
    );
    const failing = refusedReply(held);
    await waiting(1, failing);
    edit.commit();
    await Promise.all([edit.done, failing]);

    assert.deepEqual(await failureAlerts(held.id), twice(Priority.URGENT, Department.PARTS));
  });

  it("when Twilio reports a failure while the priority is changing", async () => {
    const held = await thread(ids.advisor);
    const sid = newSid();
    const reply = await sentReply(held, DeliveryStatus.SENT, sid);
    const edit = await heldOpen((tx) =>
      tx.conversation.update({ where: { id: held.id }, data: { priority: Priority.URGENT } }),
    );
    const reporting = report(reply.id, sid, "undelivered");
    await waiting(1, reporting);
    edit.commit();
    const [, response] = await Promise.all([edit.done, reporting]);

    assert.equal(response.status, 200);
    assert.deepEqual(await failureAlerts(held.id), twice(Priority.URGENT));
  });

  it("when the priority changes while a failed text's alert is being written", async () => {
    const held = await thread(ids.advisor);
    const sid = newSid();
    const reply = await sentReply(held, DeliveryStatus.SENT, sid);
    // Holding a manager's account stops the alert at its insert.
    const hold = await heldOpen((tx) => tx.$queryRaw`SELECT 1 FROM "User" WHERE "id" = ${ids.assigner} FOR UPDATE`);
    const reporting = report(reply.id, sid, "failed");
    await waiting(1);
    const raising = save(editor, held.id, ids.advisor, Priority.URGENT);
    await waiting(2, raising);
    hold.commit();
    await Promise.all([hold.done, reporting, raising]);

    assert.deepEqual(await failureAlerts(held.id), twice(Priority.URGENT));
  });

  it("keeps a text marked failed when its alert cannot be written", async () => {
    const refused = await textedThread();
    const reported = await thread(ids.advisor);
    const sid = newSid();
    const reply = await sentReply(reported, DeliveryStatus.SENT, sid);

    failAlerts = true;
    try {
      assert.notEqual((await refusedReply(refused)).status, 200);
      await assert.rejects(report(reply.id, sid, "failed"), /The alert could not be written/);
    } finally {
      failAlerts = false;
    }

    assert.equal(await replyStatus(refused.id), DeliveryStatus.FAILED);
    assert.equal(await replyStatus(reported.id), DeliveryStatus.FAILED);

    // Twilio repeats a report it got an error for, and the repeat raises the alert.
    assert.equal((await report(reply.id, sid, "failed")).status, 200);
    assert.deepEqual(await failureAlerts(reported.id), twice(Priority.HIGH));

    // One already dealt with is not raised again by another repeat.
    await prisma.notification.updateMany({
      where: { conversationId: reported.id },
      data: { status: NotificationStatus.RESOLVED },
    });
    assert.equal((await report(reply.id, sid, "failed")).status, 200);
    assert.equal(
      await prisma.notification.count({
        where: { conversationId: reported.id, status: { not: NotificationStatus.RESOLVED } },
      }),
      0,
    );
  });

  it("settles a callback that lands while the send is recording the same text", async () => {
    const held = await thread(ids.advisor);
    const sid = newSid();
    const reply = await sentReply(held, DeliveryStatus.SENDING, null);
    // The send's own SENT write: the text first, then its thread.
    let reachThread!: () => void;
    const reaching = new Promise<void>((resolve) => (reachThread = resolve));
    let marked!: () => void;
    const hasMarked = new Promise<void>((resolve) => (marked = resolve));
    const recording = prisma.$transaction(async (tx) => {
      await tx.message.update({ where: { id: reply.id }, data: { deliveryStatus: DeliveryStatus.SENT, twilioSid: sid } });
      marked();
      await reaching;
      await tx.conversation.update({ where: { id: held.id }, data: { unread: false } });
    });
    await hasMarked;
    const reporting = report(reply.id, sid, "delivered");
    await waiting(1);
    reachThread();
    const [, response] = await Promise.all([recording, reporting]);

    assert.equal(response.status, 200);
    assert.equal(await replyStatus(held.id), DeliveryStatus.DELIVERED);
  });

  it("without touching the rank of a follow-up on the thread, or an alert's own floor", async () => {
    const held = await thread(ids.advisor);
    const task = await prisma.task.create({
      data: {
        title: "Call back",
        customerId: held.customerId,
        conversationId: held.id,
        department: Department.SERVICE,
        dueDate: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
      },
    });
    const row = { title: "Standing", recipientUserId: ids.advisor, conversationId: held.id };
    await prisma.notification.createMany({
      data: [
        { ...row, type: NotificationType.FOLLOW_UP_DUE, taskId: task.id, priority: Priority.NORMAL },
        { ...row, type: NotificationType.MESSAGE_FAILED, priority: Priority.URGENT },
        { ...row, type: NotificationType.NEW_INBOUND_MESSAGE, priority: Priority.URGENT },
      ],
    });

    await save(editor, held.id, ids.advisor, Priority.LOW);

    const ranks = Object.fromEntries((await alerts(held.id)).map(({ type, priority }) => [type, priority]));
    assert.deepEqual(ranks, {
      [NotificationType.FOLLOW_UP_DUE]: Priority.NORMAL,
      [NotificationType.MESSAGE_FAILED]: Priority.HIGH,
      [NotificationType.NEW_INBOUND_MESSAGE]: Priority.LOW,
    });
  });

  it("when an alert already read is put back after the priority changed", async () => {
    const held = await thread(ids.advisor);
    await prisma.$transaction((tx) => inbound.recordInboundText(tx, text(held)));
    await runAs(editor, () => actions.markConversationRead(held.id));
    await save(editor, held.id, ids.advisor, Priority.URGENT);

    const form = new FormData();
    form.set("conversationId", held.id);
    await runAs(editor, () => actions.markConversationUnread(form));

    assert.deepEqual(await alerts(held.id), [
      { type: NotificationType.NEW_INBOUND_MESSAGE, recipientUserId: ids.advisor, priority: Priority.URGENT },
    ]);
  });

  it("stores a text once however often Twilio delivers it", async () => {
    const held = await thread(ids.advisor);
    const message = text(held);

    await Promise.allSettled([deliver(message), deliver(message)]);
    assert.equal((await deliver(message)).status, 200);

    assert.equal(await prisma.message.count({ where: { twilioSid: message.twilioSid } }), 1);
    assert.equal((await alerts(held.id)).length, 1);
  });

  it("reports a text whose alert failed as undelivered, so delivering it again stores both", async () => {
    const held = await thread(ids.advisor);
    const message = text(held);

    failAlerts = true;
    try {
      await assert.rejects(deliver(message), /The alert could not be written/);
    } finally {
      failAlerts = false;
    }

    assert.equal((await deliver(message)).status, 200);
    assert.equal(
      await prisma.message.count({ where: { conversationId: held.id, direction: MessageDirection.INBOUND } }),
      1,
    );
    assert.equal((await alerts(held.id)).length, 1);
  });
});
