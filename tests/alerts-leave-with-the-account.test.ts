import assert from "node:assert/strict";
import { randomInt, randomUUID } from "node:crypto";
import { after, before, beforeEach, describe, it } from "node:test";
import { format } from "node:util";
import { type Notification, PrismaClient } from "../src/generated/prisma/client";
import {
  ConversationStatus,
  Department,
  NotificationStatus,
  NotificationType,
  Priority,
  Role,
} from "../src/generated/prisma/enums";
import { endOfDealershipDay } from "../src/lib/dealership-day";
import { handOnPlan, informingNotificationTypes } from "../src/lib/notification-facts";
import { openOwnSchema } from "./own-schema";
import { type Browser, runAs, signIn } from "./signed-in-request";

// Switching a staff account off used to leave its alerts addressed to it for
// good. The ones that still need somebody now go to the managers in the
// transaction that switches the account off, and the rest are closed.

describe("which alerts are open work", () => {
  it("sorts every alert type", () => {
    // A type added later is handed on, not closed, until somebody lists it here.
    assert.deepEqual(
      Object.values(NotificationType).filter((type) => !informingNotificationTypes.includes(type)),
      [
        NotificationType.NEW_INBOUND_MESSAGE,
        NotificationType.FOLLOW_UP_DUE,
        NotificationType.FOLLOW_UP_OVERDUE,
        NotificationType.MESSAGE_FAILED,
        NotificationType.SLA_MISSED,
        NotificationType.UNASSIGNED_CONVERSATION,
        NotificationType.CONSENT_REVIEW,
      ],
    );
  });
});

describe("what each manager gets", () => {
  const row = (id: string, over: Partial<Notification>) => ({
    id,
    type: NotificationType.NEW_INBOUND_MESSAGE as NotificationType,
    recipientUserId: "gone",
    conversationId: "c1",
    taskId: null,
    messageId: null,
    priority: Priority.NORMAL as Priority,
    createdAt: new Date("2026-12-01T10:00:00Z"),
    ...over,
  });
  const summary = (plan: ReturnType<typeof handOnPlan<ReturnType<typeof row>>>) => ({
    copies: plan.copies.map(({ alert, recipientUserId }) => `${alert.id}>${recipientUserId}`),
    supersededIds: plan.supersededIds,
  });

  it("is one alert for a thread, about its latest text, however many stood", () => {
    const first = row("first", { messageId: "m1" });
    const later = row("later", { messageId: "m2", createdAt: new Date("2026-12-01T11:00:00Z") });

    assert.deepEqual(summary(handOnPlan([first, later], [], ["a", "b"])), {
      copies: ["later>a", "later>b"],
      supersededIds: [],
    });
  });

  it("is nothing where the manager already has the fact, whatever raised theirs", () => {
    const theirs = row("sla", { type: NotificationType.SLA_MISSED });
    const held = row("held", { type: NotificationType.SLA_MISSED, recipientUserId: "a" });

    assert.deepEqual(summary(handOnPlan([theirs], [held], ["a", "b"])), { copies: ["sla>b"], supersededIds: [] });
  });

  it("replaces a manager's copy that says less", () => {
    const late = row("late", { type: NotificationType.FOLLOW_UP_OVERDUE, taskId: "t1" });
    const due = row("due", { type: NotificationType.FOLLOW_UP_DUE, taskId: "t1", recipientUserId: "a" });

    assert.deepEqual(summary(handOnPlan([late], [due], ["a"])), { copies: ["late>a"], supersededIds: ["due"] });
    assert.deepEqual(
      summary(handOnPlan([{ ...due, recipientUserId: "gone" }], [{ ...late, recipientUserId: "a" }], ["a"])),
      { copies: [], supersededIds: [] },
    );
  });
});

// The rest is transactions crossing, which is only real against a real
// Postgres. It writes, so it runs only when TEST_DATABASE_URL names a disposable
// database, and in a schema of its own: every active manager in the schema gets
// these alerts.
const databaseUrl = process.env.TEST_DATABASE_URL;

describe("switching an account off", { skip: !databaseUrl && "TEST_DATABASE_URL is not set" }, () => {
  let own: Awaited<ReturnType<typeof openOwnSchema>> | undefined;
  let prisma: PrismaClient;
  let actions: typeof import("../src/app/actions");
  let notifications: typeof import("../src/lib/notifications");
  let inbound: typeof import("../src/lib/inbound-text");
  let review: typeof import("../src/lib/consent-review");
  let admin: { id: string; browser: Browser };
  let manager: { id: string; browser: Browser };
  let leaver: { id: string; browser: Browser };
  let colleague: { id: string; browser: Browser };
  /** Run once, by the next write to an alert, before it reaches Postgres. */
  let beforeNextAlertWrite: (() => Promise<void>) | null = null;
  let refuseAlerts = false;

  before(async () => {
    own = await openOwnSchema(databaseUrl!, "leaver");

    prisma = new PrismaClient({ adapter: own.adapter }).$extends({
      query: {
        notification: {
          async $allOperations({ operation, args, query }) {
            if (operation === "createMany" || operation === "updateMany") {
              const pause = beforeNextAlertWrite;
              beforeNextAlertWrite = null;
              await pause?.();
            }

            if (operation === "createMany" && refuseAlerts) {
              // Refused by Postgres itself, on a foreign key.
              const { data } = args as { data: object[] };
              return query({ ...args, data: data.map((alert) => ({ ...alert, recipientUserId: "nobody" })) } as never);
            }

            return query(args);
          },
        },
      },
    }) as unknown as PrismaClient;
    (globalThis as unknown as { prisma?: PrismaClient }).prisma = prisma;
    actions = await import("../src/app/actions");
    notifications = await import("../src/lib/notifications");
    inbound = await import("../src/lib/inbound-text");
    review = await import("../src/lib/consent-review");
  });

  after(async () => {
    try {
      await prisma?.$disconnect();
    } finally {
      await own?.drop();
    }
  });

  async function staff(role: Role, department: Department = Department.SERVICE) {
    const { id } = await prisma.user.create({
      data: {
        name: `${role} ${randomUUID().slice(0, 6)}`,
        email: `${randomUUID()}@leaver.test`,
        passwordHash: "unused",
        role,
        department,
        lastSeenAt: new Date(),
      },
    });

    return { id, browser: await signIn({ id, isDemo: false }) };
  }

  beforeEach(async () => {
    beforeNextAlertWrite = null;
    refuseAlerts = false;
    // Nobody and nothing from the test before.
    await prisma.notification.deleteMany();
    await prisma.task.deleteMany();
    await prisma.conversation.updateMany({ data: { status: ConversationStatus.CLOSED, coveredForUserId: null } });
    await prisma.user.updateMany({ data: { active: false, coveredByUserId: null, coveredSince: null } });
    admin = await staff(Role.ADMIN);
    manager = await staff(Role.MANAGER);
    leaver = await staff(Role.SERVICE);
    colleague = await staff(Role.SERVICE);
  });

  async function thread(assignedUserId: string | null = leaver.id, priority: Priority = Priority.NORMAL) {
    const phone = `+1777${randomInt(1_000_000, 9_999_999)}`;
    const customer = await prisma.customer.create({ data: { name: `Customer ${phone}`, phone } });
    const conversation = await prisma.conversation.create({
      data: { customerId: customer.id, assignedUserId, department: Department.SERVICE, priority },
    });

    return { id: conversation.id, customerId: customer.id, phone };
  }

  async function followUp(customerId: string, dueDate = endOfDealershipDay(new Date())) {
    return prisma.task.create({
      data: { title: "Call back", customerId, assignedUserId: leaver.id, department: Department.SERVICE, dueDate },
    });
  }

  const text = (phone: string, body: string) =>
    inbound.receiveInboundText({
      from: phone,
      body,
      twilioSid: `SM${randomUUID().replace(/-/g, "")}`,
      mediaUrl: null,
      numMedia: 0,
    });

  const setStatus = (by: Browser, userId: string, active: boolean) => {
    const form = new FormData();
    form.set("userId", userId);
    form.set("active", String(active));

    return runAs(by, () => actions.updateStaffUserStatus(null, form));
  };
  const deactivate = (userId = leaver.id, by = admin.browser) => setStatus(by, userId, false);

  const standing = (recipientUserId: string, where = {}) =>
    prisma.notification.findMany({
      where: { recipientUserId, status: { not: NotificationStatus.RESOLVED }, ...where },
      orderBy: { createdAt: "asc" },
    });
  const types = async (recipientUserId: string) => (await standing(recipientUserId)).map((alert) => alert.type).sort();
  const isActive = async (id: string) => (await prisma.user.findUniqueOrThrow({ where: { id } })).active;

  /** Everything written to console.error while this runs, as it would print. */
  async function logged(run: () => Promise<unknown>) {
    const lines: string[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => void lines.push(format(...args));

    try {
      await run();
    } finally {
      console.error = original;
    }

    return lines;
  }

  async function assign(conversationId: string, to: string, status: ConversationStatus = ConversationStatus.OPEN) {
    const form = new FormData();
    form.set("conversationId", conversationId);
    form.set("assignedUserId", to);
    form.set("status", status);
    form.set("department", Department.SERVICE);
    form.set("priority", Priority.NORMAL);
    await runAs(admin.browser, () => actions.updateConversation(form));
  }

  async function startCoverage(away: string, cover: string) {
    const form = new FormData();
    form.set("userId", away);
    form.set("coveringUserId", cover);
    form.set("kind", "temporary");
    await runAs(admin.browser, () => actions.startConversationCoverage(form));
  }

  async function endCoverage(returning: string) {
    const form = new FormData();
    form.set("userId", returning);
    form.set("outcome", "return");
    await runAs(admin.browser, () => actions.endConversationCoverage(form));
  }

  describe("the alerts", () => {
    it("gives open work to each manager once, as old, as due and as urgent as it was, and closes the rest", async () => {
      const mine = await thread(leaver.id, Priority.URGENT);
      await text(mine.phone, "Is it ready?");
      await prisma.notification.create({
        data: {
          type: NotificationType.CONVERSATION_ASSIGNED,
          title: "Conversation assigned to you",
          recipientUserId: leaver.id,
          conversationId: mine.id,
          department: Department.SERVICE,
        },
      });
      const task = await followUp(mine.customerId, new Date(Date.now() - 60_000));
      await notifications.syncOperationalNotifications();
      const before = await standing(leaver.id);
      assert.deepEqual(before.map((alert) => alert.type).sort(), [
        NotificationType.CONVERSATION_ASSIGNED,
        NotificationType.FOLLOW_UP_OVERDUE,
        NotificationType.NEW_INBOUND_MESSAGE,
      ]);

      assert.deepEqual(await deactivate(), { ok: true });

      assert.deepEqual(await standing(leaver.id), []);
      assert.equal(await isActive(leaver.id), false);

      for (const { id } of [admin, manager]) {
        assert.deepEqual(await types(id), [NotificationType.FOLLOW_UP_OVERDUE, NotificationType.NEW_INBOUND_MESSAGE]);
        const [moved] = await standing(id, { type: NotificationType.NEW_INBOUND_MESSAGE });
        const original = before.find((alert) => alert.type === NotificationType.NEW_INBOUND_MESSAGE)!;
        const kept = ({ title, body, messageId, conversationId, department, priority, dueAt, createdAt }: Notification) =>
          ({ title, body, messageId, conversationId, department, priority, dueAt, createdAt });
        assert.deepEqual(kept(moved), kept(original));
        assert.equal(moved.priority, Priority.URGENT);
        assert.equal((await standing(id, { taskId: task.id })).length, 1);
      }

      const audit = await prisma.auditLog.findFirstOrThrow({
        where: { action: "user.updateStatus", entityId: leaver.id },
      });
      assert.deepEqual(audit.metadata, { active: false, alerts: { toManagers: 2, closed: 1 } });
    });

    it("leaves an alert already resolved as it was", async () => {
      const mine = await thread();
      const resolvedAt = new Date("2026-12-01T10:00:00Z");
      const { id } = await prisma.notification.create({
        data: {
          type: NotificationType.NEW_INBOUND_MESSAGE,
          title: "New customer message",
          recipientUserId: leaver.id,
          conversationId: mine.id,
          status: NotificationStatus.RESOLVED,
          resolvedAt,
        },
      });

      await deactivate();

      const row = await prisma.notification.findUniqueOrThrow({ where: { id } });
      assert.deepEqual([row.recipientUserId, row.resolvedAt], [leaver.id, resolvedAt]);
      assert.deepEqual(await standing(manager.id), []);
    });

    it("sends an alert on a thread reassigned by hand to the managers, and leaves the colleague's rows alone", async () => {
      const mine = await thread();
      await text(mine.phone, "Is it ready?");
      await assign(mine.id, colleague.id);
      const [original, ...rest] = await standing(leaver.id);
      assert.equal(original.type, NotificationType.NEW_INBOUND_MESSAGE);
      assert.deepEqual(rest, []);
      const others = () =>
        prisma.notification.findMany({
          where: { recipientUserId: { notIn: [leaver.id, admin.id, manager.id] } },
          orderBy: { id: "asc" },
        });
      const before = await others();
      assert.deepEqual(
        before.map((row) => [row.recipientUserId, row.type]),
        [[colleague.id, NotificationType.CONVERSATION_REASSIGNED]],
      );

      await deactivate();

      for (const { id } of [admin, manager]) {
        const alerts = await prisma.notification.findMany({ where: { recipientUserId: id } });
        assert.deepEqual(
          alerts.map((row) => [row.type, row.conversationId, row.messageId, row.status]),
          [[NotificationType.NEW_INBOUND_MESSAGE, mine.id, original.messageId, original.status]],
        );
      }

      const theirs = await prisma.notification.findUniqueOrThrow({ where: { id: original.id } });
      assert.deepEqual([theirs.recipientUserId, theirs.status], [leaver.id, NotificationStatus.RESOLVED]);
      assert.deepEqual(await others(), before);
    });

    it("keeps a possible stop request with the managers, through every later load", async () => {
      const mine = await thread();
      await text(mine.phone, "please stop texting me");
      assert.ok((await types(leaver.id)).includes(NotificationType.CONSENT_REVIEW));

      await deactivate();
      const [moved] = await standing(manager.id, { type: NotificationType.CONSENT_REVIEW });
      assert.ok(moved);
      await notifications.syncOperationalNotifications();
      await review.syncConsentReviewAlerts();
      await review.syncConsentReviewAlerts();

      const [after, ...others] = await standing(manager.id, { type: NotificationType.CONSENT_REVIEW });
      assert.equal(after.id, moved.id, "the same alert, not withdrawn and raised again");
      assert.equal(others.length, 0);
      assert.deepEqual(await standing(leaver.id), []);
    });

    it("sends what happens next on their threads and follow-ups to the managers", async () => {
      const mine = await thread();
      await followUp(mine.customerId);
      await deactivate();

      await text(mine.phone, "Hello?");
      await notifications.syncOperationalNotifications();

      assert.deepEqual(await types(manager.id), [NotificationType.FOLLOW_UP_DUE, NotificationType.NEW_INBOUND_MESSAGE]);
      assert.equal(
        await prisma.notification.count({ where: { recipientUserId: leaver.id } }),
        0,
        "nothing is written to the inactive account, resolved or not",
      );
    });

    it("sends an alert put back by Mark unread to the managers", async () => {
      const mine = await thread();
      await text(mine.phone, "Is it ready?");
      await runAs(colleague.browser, () => actions.markConversationRead(mine.id));
      await deactivate();

      const form = new FormData();
      form.set("conversationId", mine.id);
      await runAs(colleague.browser, () => actions.markConversationUnread(form));

      assert.deepEqual(await standing(leaver.id), []);
      assert.deepEqual(await types(manager.id), [NotificationType.NEW_INBOUND_MESSAGE]);
    });

    it("follows the thread to a cover arranged afterwards, and leaves the managers", async () => {
      const mine = await thread();
      await text(mine.phone, "Is it ready?");
      await deactivate();

      await startCoverage(leaver.id, colleague.id);

      assert.deepEqual(await types(colleague.id), [NotificationType.NEW_INBOUND_MESSAGE]);
      assert.deepEqual(await standing(manager.id), []);
      assert.deepEqual(await standing(admin.id), []);
    });

    it("stays with the managers when coverage ends on a closed thread whose holder is switched off", async () => {
      const mine = await thread();
      await startCoverage(leaver.id, colleague.id);
      await text(mine.phone, "please stop texting me");
      await assign(mine.id, colleague.id, ConversationStatus.CLOSED);
      assert.deepEqual(await types(colleague.id), [NotificationType.CONSENT_REVIEW]);
      await deactivate(colleague.id);
      const before = [await standing(admin.id), await standing(manager.id)];
      assert.deepEqual(before.map((rows) => rows.length), [1, 1]);
      const joined = await staff(Role.MANAGER);

      await endCoverage(leaver.id);

      const { assignedUserId } = await prisma.conversation.findUniqueOrThrow({ where: { id: mine.id } });
      assert.equal(assignedUserId, colleague.id);
      assert.deepEqual(await standing(colleague.id), []);
      assert.deepEqual([await standing(admin.id), await standing(manager.id)], before);
      const kept = ({ type, title, body, messageId, conversationId, department, priority, dueAt, createdAt }: Notification) =>
        ({ type, title, body, messageId, conversationId, department, priority, dueAt, createdAt });
      assert.deepEqual((await standing(joined.id)).map(kept), before[1].map(kept));
    });

    it("moves one inactive account's alerts when another's cannot be moved", async () => {
      const left = [leaver.id, colleague.id];
      for (const id of left) {
        await text((await thread(id)).phone, "my private words");
      }
      await prisma.user.updateMany({ where: { id: { in: left } }, data: { active: false } });
      beforeNextAlertWrite = async () => {
        throw new Error("my private words");
      };

      const lines = await logged(() => notifications.handOnAlertsOfInactiveStaff());

      const stuck = await prisma.notification.findMany({
        where: { recipientUserId: { in: left }, status: { not: NotificationStatus.RESOLVED } },
      });
      assert.equal(stuck.length, 1);
      assert.deepEqual(await types(manager.id), [NotificationType.NEW_INBOUND_MESSAGE]);
      assert.equal(lines.length, 1);
      assert.ok(lines[0].includes(`userId=${stuck[0].recipientUserId} `));
      assert.ok(!lines[0].includes("my private words"));
    });

    it("clears an account that was switched off before alerts were handed on", async () => {
      const mine = await thread();
      await text(mine.phone, "Is it ready?");
      await prisma.user.update({ where: { id: leaver.id }, data: { active: false } });

      await notifications.syncOperationalNotifications();

      assert.deepEqual(await standing(leaver.id), []);
      assert.deepEqual(await types(manager.id), [NotificationType.NEW_INBOUND_MESSAGE]);
    });
  });

  describe("who is switched off", () => {
    it("a manager: the others keep one alert each", async () => {
      const unowned = await thread(null);
      await text(unowned.phone, "Anyone there?");
      assert.deepEqual(await types(manager.id), [NotificationType.UNASSIGNED_CONVERSATION]);

      await deactivate(manager.id);

      assert.deepEqual(await standing(manager.id), []);
      assert.deepEqual(await types(admin.id), [NotificationType.UNASSIGNED_CONVERSATION]);
    });

    it("the last manager: the admin who pressed Deactivate has the alerts", async () => {
      const mine = await thread(manager.id);
      await text(mine.phone, "Is it ready?");

      await deactivate(manager.id);

      assert.deepEqual(await types(admin.id), [NotificationType.NEW_INBOUND_MESSAGE]);
    });

    it("a second press changes nothing and records nothing", async () => {
      const mine = await thread();
      await text(mine.phone, "Is it ready?");
      await deactivate();
      const ended = (await prisma.user.findUniqueOrThrow({ where: { id: leaver.id } })).accessEndedAt;
      const rows = await prisma.notification.count();

      assert.deepEqual(await deactivate(), { ok: true });

      assert.deepEqual((await prisma.user.findUniqueOrThrow({ where: { id: leaver.id } })).accessEndedAt, ended);
      assert.equal(await prisma.notification.count(), rows);
      assert.equal(await prisma.auditLog.count({ where: { action: "user.updateStatus", entityId: leaver.id } }), 1);
    });

    it("switching them back on does not bring the alerts back", async () => {
      const mine = await thread();
      await text(mine.phone, "Is it ready?");
      await deactivate();

      assert.deepEqual(await setStatus(admin.browser, leaver.id, true), { ok: true });
      await notifications.syncOperationalNotifications();

      assert.equal(await isActive(leaver.id), true);
      assert.deepEqual(await standing(leaver.id), []);
      assert.deepEqual(await types(manager.id), [NotificationType.NEW_INBOUND_MESSAGE]);
    });

    it("stays on, alerts and all, when the alerts cannot be moved", async () => {
      const mine = await thread();
      await text(mine.phone, "my private words");
      const rows = await prisma.notification.findMany({ orderBy: { id: "asc" } });
      refuseAlerts = true;
      let result: Awaited<ReturnType<typeof deactivate>> | undefined;

      const lines = await logged(async () => {
        result = await deactivate();
      });

      refuseAlerts = false;
      assert.deepEqual(result, {
        ok: false,
        message: "That did not save. The account is still active and its alerts have not moved. Try again.",
      });
      assert.equal(await isActive(leaver.id), true);
      assert.deepEqual(await prisma.notification.findMany({ orderBy: { id: "asc" } }), rows);
      assert.equal(await prisma.auditLog.count({ where: { entityId: leaver.id } }), 0);
      assert.equal(lines.length, 1);
      assert.match(lines[0], /^A staff account's status could not be changed\. userId=\w+ code=[\w/]+$/);
    });
  });

  describe("at the same moment as", () => {
    /** Resolves once this many connections wait for the alerts' table, or `run` settles first. */
    async function blockedOrDone(count: number, run: Promise<unknown>) {
      let done = false;
      void run.then(
        () => (done = true),
        () => (done = true),
      );

      for (let attempt = 0; attempt < 400 && !done; attempt += 1) {
        const { rows } = await own!.shared.query(
          `SELECT 1 FROM pg_locks WHERE NOT granted AND relation = '"${own!.schema}"."Notification"'::regclass`,
        );

        if (rows.length >= count) {
          return;
        }

        await new Promise((resolve) => setTimeout(resolve, 5));
      }

      assert.ok(done, `expected ${count} blocked connections`);
    }

    /** Runs `first` up to its first write to an alert, then `second` until it waits or ends, then lets both finish. */
    async function crossed(first: () => Promise<unknown>, second: () => Promise<unknown>) {
      let release = () => {};
      const released = new Promise<void>((resolve) => (release = resolve));
      let reached = () => {};
      const atTheWrite = new Promise<void>((resolve) => (reached = resolve));
      beforeNextAlertWrite = async () => {
        reached();
        await released;
      };

      const one = first();
      one.catch(() => {});
      await Promise.race([atTheWrite, one]);
      const two = second();
      two.catch(() => {});
      await blockedOrDone(1, two);
      release();

      return Promise.allSettled([one, two]);
    }

    type Case = {
      name: string;
      /** The thread's state before, and the write to cross with. */
      arrange: () => Promise<{ write: () => Promise<unknown>; open: NotificationType[] }>;
      /** What the write is refused with when the account is already off. */
      refusedAfter?: RegExp;
    };

    const cases: Case[] = [
      {
        name: "a customer's text",
        arrange: async () => {
          const mine = await thread();
          return { write: () => text(mine.phone, "Is it ready?"), open: [NotificationType.NEW_INBOUND_MESSAGE] };
        },
      },
      {
        name: "a possible stop request being raised",
        arrange: async () => {
          const mine = await thread();
          await text(mine.phone, "please stop texting me");
          await prisma.notification.deleteMany();
          return {
            write: () => review.syncConsentReviewAlert(mine.customerId),
            open: [NotificationType.CONSENT_REVIEW],
          };
        },
      },
      {
        name: "the scheduled check",
        arrange: async () => {
          const mine = await thread();
          await followUp(mine.customerId);
          return { write: () => notifications.syncOperationalNotifications(), open: [NotificationType.FOLLOW_UP_DUE] };
        },
      },
      {
        name: "a thread being assigned to them",
        arrange: async () => {
          const theirs = await thread(colleague.id);
          return { write: () => assign(theirs.id, leaver.id), open: [] };
        },
      },
      {
        name: "coverage that makes them the cover",
        arrange: async () => {
          const theirs = await thread(colleague.id);
          await text(theirs.phone, "Is it ready?");
          return {
            write: () => startCoverage(colleague.id, leaver.id),
            open: [NotificationType.NEW_INBOUND_MESSAGE],
          };
        },
        refusedAfter: /only be covered by an active staff member|Reactivate the account/,
      },
      {
        name: "coverage handing their threads back",
        arrange: async () => {
          const mine = await thread();
          await text(mine.phone, "Is it ready?");
          await startCoverage(leaver.id, colleague.id);
          return { write: () => endCoverage(leaver.id), open: [NotificationType.NEW_INBOUND_MESSAGE] };
        },
        refusedAfter: /only be covered by an active staff member|Reactivate the account/,
      },
    ];

    for (const { name, arrange, refusedAfter } of cases) {
      it(`${name}, which gets there first`, async () => {
        const { write, open } = await arrange();
        const [written, off] = await crossed(write, () => deactivate());

        assert.equal(written.status, "fulfilled");
        assert.deepEqual(off, { status: "fulfilled", value: { ok: true } });
        assert.deepEqual(await standing(leaver.id), []);
        assert.deepEqual(await types(manager.id), open);
        assert.deepEqual(await types(admin.id), open);
      });

      it(`${name}, which gets there second`, async () => {
        const { write, open } = await arrange();
        const [off, written] = await crossed(() => deactivate(), write);

        assert.deepEqual(off, { status: "fulfilled", value: { ok: true } });
        assert.deepEqual(await standing(leaver.id), []);

        if (refusedAfter) {
          // Refused, so the alert is still with whoever is holding the thread.
          assert.match(String((written as PromiseRejectedResult).reason), refusedAfter);
          assert.deepEqual(await types(colleague.id), open);
        } else {
          assert.equal(written.status, "fulfilled");
          assert.deepEqual(await types(manager.id), open);
        }
      });
    }

    /** A deactivation that has the alerts' table and stops there, until released or out of time. */
    async function stalledDeactivation() {
      let release = () => {};
      const released = new Promise<void>((resolve) => (release = resolve));
      let off!: ReturnType<typeof deactivate>;
      await new Promise<void>((resolve) => {
        beforeNextAlertWrite = async () => {
          resolve();
          await released;
        };
        off = deactivate();
      });

      return { off, release };
    }

    it("a customer's text: a deactivation that does not finish gives up before the text's alert does", async () => {
      const theirs = await thread(colleague.id);
      let result: Awaited<ReturnType<typeof deactivate>> | undefined;
      const lines = await logged(async () => {
        const { off, release } = await stalledDeactivation();
        await text(theirs.phone, "Is it ready?");
        release();
        result = await off;
      });

      assert.deepEqual(await types(colleague.id), [NotificationType.NEW_INBOUND_MESSAGE]);
      assert.equal(result?.ok, false);
      assert.equal(await isActive(leaver.id), true);
      assert.equal(lines.length, 1);
      assert.match(lines[0], /^A staff account's status could not be changed\./);
    });

    for (const { alert, raise } of [
      { alert: "a text", raise: (theirs: Awaited<ReturnType<typeof thread>>) => text(theirs.phone, "Is it ready?") },
      {
        alert: "a possible stop request",
        raise: (theirs: Awaited<ReturnType<typeof thread>>) => review.syncConsentReviewAlert(theirs.customerId),
      },
    ]) {
      it(`a customer's next text: it is stored while the alert about ${alert} waits for the deactivation`, async () => {
        const theirs = await thread(colleague.id);
        const { off, release } = await stalledDeactivation();
        const waiting = raise(theirs);

        try {
          await blockedOrDone(1, waiting);
          await prisma.$transaction((tx) =>
            inbound.recordInboundText(tx, {
              from: theirs.phone,
              body: "Hello?",
              twilioSid: `SM${randomUUID().replace(/-/g, "")}`,
              mediaUrl: null,
              numMedia: 0,
            }),
          );

          const { rows } = await own!.shared.query(
            `SELECT 1 FROM pg_locks WHERE granted AND mode = 'ShareRowExclusiveLock' AND relation = '"${own!.schema}"."Notification"'::regclass`,
          );
          assert.equal(rows.length, 1, "stored only once the deactivation had let go");
        } finally {
          release();
          await Promise.allSettled([off, waiting]);
        }
      });
    }

    it("two admins switching each other off: one of them stays", async () => {
      const other = await staff(Role.ADMIN);
      await own!.shared.query(`BEGIN; LOCK TABLE "${own!.schema}"."Notification" IN ROW EXCLUSIVE MODE`);
      const one = deactivate(other.id, admin.browser);
      await blockedOrDone(1, one);
      const two = deactivate(admin.id, other.browser);
      await blockedOrDone(2, two);
      let results: Array<{ ok: boolean }> = [];
      await logged(async () => {
        await own!.shared.query("COMMIT");
        results = await Promise.all([one, two]);
      });

      assert.deepEqual(results.map((result) => result.ok).sort(), [false, true]);
      assert.equal([await isActive(admin.id), await isActive(other.id)].filter(Boolean).length, 1);
    });

    // Two mixes rather than one. An inbound text and a coverage change can
    // deadlock with each other over the thread's own row, with nobody being
    // switched off, and that would drown what this is looking for.
    for (const mix of ["texts and hand reassignment", "coverage"] as const) {
      it(`everything at once, over and over, without a deadlock: ${mix}`, async () => {
        const threads: Array<Awaited<ReturnType<typeof thread>>> = [];

        for (let count = 0; count < 4; count += 1) {
          const mine = await thread(count % 2 ? leaver.id : colleague.id);
          await text(mine.phone, count > 1 ? "please stop texting me" : "Hello?");
          await followUp(mine.customerId);
          threads.push(mine);
        }

        const failures: string[] = [];
        const lines = await logged(async () => {
          for (let round = 0; round < 10; round += 1) {
            const leaving = round % 3 === 2 ? manager.id : leaver.id;
            const work =
              mix === "coverage"
                ? [
                    () => (round % 2 ? endCoverage(colleague.id) : startCoverage(colleague.id, leaver.id)),
                    () => (round % 2 ? startCoverage(leaver.id, manager.id) : endCoverage(leaver.id)),
                  ]
                : [
                    ...threads.map(({ phone }) => () => text(phone, "Hello again?")),
                    () => assign(threads[round % 4].id, round % 2 ? leaver.id : colleague.id),
                  ];

            const results = await Promise.allSettled(
              [
                () => deactivate(leaving),
                () => notifications.syncOperationalNotifications(),
                () => review.syncConsentReviewAlerts(),
                ...work,
              ].map((run) => run()),
            );
            failures.push(
              ...results.flatMap((result) => (result.status === "rejected" ? [String(result.reason)] : [])),
            );
            assert.deepEqual(results[0], { status: "fulfilled", value: { ok: true } }, `round ${round}`);
            assert.deepEqual(await standing(leaving), [], `round ${round}`);
            await setStatus(admin.browser, leaving, true);
          }
        });

        const databaseTrouble = /40P01|deadlock|P20\d\d|55P03|timeout/i;
        assert.deepEqual([...failures, ...lines].filter((line) => databaseTrouble.test(line)), []);
      });
    }
  });
});
