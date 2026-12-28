import {
  ConversationStatus,
  DeliveryStatus,
  Department,
  MessageDirection,
  MessageKind,
  NotificationStatus,
  NotificationType,
  Priority,
  Role,
  TaskStatus,
  Prisma,
} from "@/generated/prisma/client";
import type { AppUser } from "@/lib/data";
import { databaseErrorCode, isUniqueViolation } from "@/lib/database-error";
import { endOfDealershipDay } from "@/lib/dealership-day";
import { prisma } from "@/lib/prisma";
import { attendedSinceInbound, attendsToCustomer, slaMinutesForDepartment, type AttendedMessage } from "@/lib/sla";
import {
  activeNotificationWhere,
  answeredAlertsWhere,
  assigneeAddressedNotificationsWhere,
  followUpTypes,
  handOnPlan,
  informingNotificationTypes,
  latestCustomerTextsQuery,
  notificationFactCountQuery,
  notificationPriority,
  notificationSubjectColumns,
  outlivesConversationTypes,
  quotedCustomerText,
  sameFactNotificationsWhere,
  supersededNotificationCopies,
  type CustomerText,
  type NotificationSubject,
} from "@/lib/notification-facts";
import { labelize } from "@/lib/utils";

type NotificationDbClient = typeof prisma | Prisma.TransactionClient;

/**
 * Everything about an alert that is not what it is about: the wording the
 * writer chose, and the thread or follow-up it is raised against.
 *
 * The wording is the writer's own, and the two writers of an unowned thread
 * legitimately differ there - the webhook's copy announces a text that just
 * arrived, the sweep's a thread that is still waiting. Two things they may
 * not differ about: the subject, which comes from `NotificationSubject`, and
 * the rank, which is not here at all. A writer supplies `subjectPriority` - how
 * the thread or follow-up behind the alert is ranked, which is a fact about the
 * dealership rather than a judgement - and `notificationPriority` turns that
 * into the row's rank. Handing a writer the rank itself is what let the webhook
 * hard-code HIGH over a LOW thread.
 */
type NotificationDetails = {
  title: string;
  body?: string | null;
  actorUserId?: string | null;
  department?: Department | null;
  /** How the thread or follow-up this alert is about is ranked, not the alert. */
  subjectPriority: Priority;
  dueAt?: Date | null;
  /** When what the alert reports happened, where that is not when the row is written - see `quotedCustomerText`. */
  createdAt?: Date;
};

type NotificationDraft = NotificationSubject & NotificationDetails;
type AddressedNotificationDraft = NotificationDraft & { recipientUserId: string };

/**
 * The one place a draft becomes a row. Built field by field rather than spread,
 * so a writer cannot reach past the draft into a column this module has not
 * agreed to.
 */
export function notificationRow(
  draft: AddressedNotificationDraft,
): Prisma.NotificationUncheckedCreateInput & { priority: Priority; createdAt?: Date } {
  return {
    ...notificationSubjectColumns(draft),
    recipientUserId: draft.recipientUserId,
    title: draft.title,
    body: draft.body,
    actorUserId: draft.actorUserId,
    department: draft.department,
    priority: notificationPriority(draft.type, draft.subjectPriority),
    dueAt: draft.dueAt,
    createdAt: draft.createdAt,
  };
}

export const managerWhere = {
  active: true,
  role: { in: [Role.ADMIN, Role.MANAGER] },
} satisfies Prisma.UserWhereInput;

/**
 * Count the operational facts a reader has waiting, not the rows that carry
 * them. The database returns the number and nothing else, however many
 * recipients each fact was copied to and however long the thread behind it has
 * been running - this runs on every page load.
 */
export async function countNotificationFacts(
  user: AppUser,
  options: { type?: NotificationType } = {},
) {
  const [{ count }] = await prisma.$queryRaw<[{ count: bigint }]>(
    notificationFactCountQuery(user, options.type),
  );

  return Number(count);
}

export function notificationHref(notification: {
  conversationId?: string | null;
  taskId?: string | null;
}) {
  if (notification.conversationId) {
    return `/inbox/${notification.conversationId}`;
  }

  if (notification.taskId) {
    return "/tasks";
  }

  return "/command-center";
}

/**
 * Raise one recipient's row unless an active one already stands for it, and
 * bring the rank of every standing copy of that fact up to date either way.
 *
 * The row is matched on all of its stored columns, so a thread alert raised
 * from a later text is a new row: that is what
 * content/decisions/2026-08-19-thread-alerts-keep-the-text-that-raised-them.md
 * chose, so the Command Center can preview the latest text rather than the
 * first, and the read side collapses those rows to one fact afterwards.
 *
 * Which is exactly why the rank cannot be left at whatever each row was written
 * with. The rows collapse but the scan does not: a list orders by priority and
 * reads only `notificationScanLimit` rows before collapsing them, so the fact
 * is listed at the rank of its highest-ranked copy, and a stale rank moves the
 * whole fact through that list - high enough to push a genuine alert off the
 * end, low enough to be pushed off it. So the rank is corrected across the
 * whole fact rather than on the one row this call happened to match, and across
 * every recipient's copy rather than the recipient being raised for. Both
 * matter because both leave copies no writer returns to: one raised from an
 * inbound text, because that text will not arrive again, and one addressed to
 * somebody the sweep has stopped raising for - see `sameFactNotificationsWhere`.
 *
 * Cheap in the steady state. The rank comes from `notificationPriority`, so
 * every writer of one fact computes the same value, and the update matches
 * nothing unless the thread or follow-up behind the alert has actually been
 * re-ranked since. Wording and due time are deliberately not reconciled - those
 * are the writer's own, and the row already on the rail is the one the reader
 * has been looking at.
 */
async function createIfMissingWithClient(
  client: NotificationDbClient,
  draft: AddressedNotificationDraft,
) {
  const data = notificationRow(draft);
  const priority = data.priority;
  const thisFact = {
    ...sameFactNotificationsWhere(data),
    ...activeNotificationWhere,
  };

  await client.notification.updateMany({
    where: { ...thisFact, priority: { not: priority } },
    data: { priority },
  });

  // Insert-if-absent, decided by the database rather than by looking first.
  // Looking first is how concurrent Command Center loads each found the alert
  // missing and each wrote it. The unique index in
  // prisma/migrations/20260916090000_one_active_copy_of_an_alert keys an active
  // row on exactly the columns stored here, and `skipDuplicates` is
  // `ON CONFLICT DO NOTHING`: a writer that loses the race writes nothing and
  // reports nothing, and it does so without aborting a caller's transaction,
  // which catching a failed `create` would.
  await client.notification.createMany({ data: [data], skipDuplicates: true });
}

async function activeManagers(client: NotificationDbClient) {
  return client.user.findMany({ where: managerWhere, select: { id: true } });
}

async function notifyManagersWithClient(client: NotificationDbClient, draft: NotificationDraft) {
  const managers = await activeManagers(client);

  await Promise.all(
    managers.map((manager) =>
      createIfMissingWithClient(client, {
        ...draft,
        recipientUserId: manager.id,
      }),
    ),
  );
}

async function resolveConversationNotificationsWithClient(
  client: NotificationDbClient,
  conversationId: string | string[],
  types?: NotificationType[],
) {
  await client.notification.updateMany({
    where: {
      conversationId: Array.isArray(conversationId) ? { in: conversationId } : conversationId,
      status: { not: NotificationStatus.RESOLVED },
      type: types ? { in: types } : { notIn: outlivesConversationTypes },
    },
    data: {
      status: NotificationStatus.RESOLVED,
      resolvedAt: new Date(),
    },
  });
}

export async function notifyManagers(draft: NotificationDraft) {
  await notifyManagersWithClient(prisma, draft);
}

export async function notifyAssignee(draft: AddressedNotificationDraft) {
  await createIfMissingWithClient(prisma, draft);
}

export async function resolveConversationNotifications(conversationId: string, types?: NotificationType[]) {
  await resolveConversationNotificationsWithClient(prisma, conversationId, types);
}

/**
 * The inverse of that write, for the one thing that undoes the read: putting a
 * thread back to unread. Nothing re-raises the alert that says a text arrived -
 * the inbound webhook writes it once, and the operational sweep does not know
 * the type - so leaving the resolved rows resolved hands the advisor back her
 * blue dot and loses her rail entry for good. Rows go back to UNREAD rather
 * than to whatever they were, because a thread she has put back is one she has
 * not dealt with.
 */
export async function reopenConversationNotifications(
  conversationId: string,
  types?: NotificationType[],
) {
  await reviveNotifications({
    conversationId,
    ...(types ? { type: { in: types } } : {}),
  });
}

/** The same for a follow-up moved back to open: its alerts stand again. */
export async function reopenTaskNotifications(taskId: string) {
  await reviveNotifications({ taskId });
}

/**
 * Puts resolved alerts back on the rail, one per recipient per alert.
 *
 * A fact collects several resolved rows over its life - a follow-up that went
 * overdue and was moved back to today, a thread unassigned twice, the copies a
 * hand-off or the one-active-copy migration withdrew - and reviving all of them
 * would stand the same alert up several times over. The unique index refuses
 * that, so this revives only the newest resolved row of each key, and only
 * where no active row already carries it.
 *
 * Row by row, each guarded in the statement that writes it, so the check sees
 * whatever committed a moment earlier. A writer that commits the same alert
 * between that check and this row's write still wins, and losing to it is the
 * outcome wanted - the alert stands - so that refusal is taken as success.
 */
async function reviveNotifications(where: Prisma.NotificationWhereInput) {
  const resolved = await prisma.notification.findMany({
    where: { ...where, status: NotificationStatus.RESOLVED },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    select: {
      id: true,
      type: true,
      recipientUserId: true,
      conversationId: true,
      taskId: true,
      messageId: true,
    },
  });

  const newestPerKey = new Map<string, string>();

  for (const row of resolved) {
    const key = [row.type, row.recipientUserId, row.conversationId, row.taskId, row.messageId].join(" ");

    if (!newestPerKey.has(key)) {
      newestPerKey.set(key, row.id);
    }
  }

  await Promise.all(
    [...newestPerKey.values()].map(async (id) => {
      try {
        await prisma.$executeRaw`
          UPDATE "Notification" AS n
          SET "status" = 'UNREAD', "resolvedAt" = NULL, "updatedAt" = now()
          WHERE n."id" = ${id}
            AND n."status" = 'RESOLVED'
            AND NOT EXISTS (
              SELECT 1
              FROM "Notification" AS a
              WHERE a."status" <> 'RESOLVED'
                AND a."type" = n."type"
                AND COALESCE(a."recipientUserId", '') = COALESCE(n."recipientUserId", '')
                AND COALESCE(a."conversationId", '') = COALESCE(n."conversationId", '')
                AND COALESCE(a."taskId", '') = COALESCE(n."taskId", '')
                AND COALESCE(a."messageId", '') = COALESCE(n."messageId", '')
            )
        `;
      } catch (error) {
        if (!isUniqueViolation(error)) {
          throw error;
        }
      }
    }),
  );

  // A row goes back to whoever it was addressed to, who may have left since.
  await handOnAlertsOfInactiveStaff();
}

/**
 * The trace a text's alert leaves when it cannot be written. The text it was
 * about is already stored and its writer does not try again, so without this
 * line a missing alert looks like none was due. The code and the thread, never
 * the error: see `databaseErrorCode`.
 */
export function logAlertNotSaved(type: NotificationType, conversationId: string, error: unknown) {
  // One string, because an object this long is printed over several lines.
  console.error(
    `A staff alert could not be saved. type=${type} conversationId=${conversationId} code=${databaseErrorCode(error)}`,
  );
}

/**
 * Says this transaction will write alerts, before it reads who is active.
 *
 * Switching an account off (`stopAlertWritesTx`) waits for every transaction
 * that has said so, and holds back any that has not. So a writer that calls this
 * first and then finds somebody active can address an alert to them, and the
 * deactivation will see it; and one held back reads them as inactive. It is the
 * lock any write to the table takes anyway, only taken sooner, and writers never
 * wait for each other on it.
 *
 * A transaction that locks a staff row and also writes alerts has to call this
 * before it takes the staff row - both coverage actions do - because a
 * deactivation takes the two in that order. The alert about a customer's text and
 * the possible stop request call it before they lock the thread or the customer,
 * so that the customer's next text never waits for a deactivation to be stored.
 */
export async function announceAlertWritesTx(client: Prisma.TransactionClient) {
  await client.$executeRaw`LOCK TABLE "Notification" IN ROW EXCLUSIVE MODE`;
}

/**
 * Holds every alert writer back until this transaction ends. Reading alerts is
 * unaffected.
 *
 * A row lock cannot do this job, because the alert that would be left behind is
 * one another transaction has not inserted yet. And because nobody else can be
 * part way through writing alerts while this is held, a deactivation never waits
 * for an alert row, so it cannot deadlock with a writer over one. Call it before
 * the transaction locks anything else, for the same reason, and run the
 * transaction with `stopAlertWritesTimeout`.
 *
 * The writers held back give up after Prisma's default of five seconds, and an
 * alert about a customer's text is not raised a second time. So this one has to
 * give up first: a second for each statement, waiting for a lock included, on
 * top of the three `stopAlertWritesTimeout` allows, is four at the most.
 */
export async function stopAlertWritesTx(client: Prisma.TransactionClient) {
  await client.$executeRaw`SET LOCAL statement_timeout = '1s'`;
  await client.$executeRaw`LOCK TABLE "Notification" IN SHARE ROW EXCLUSIVE MODE`;
}

/** For every transaction that calls `stopAlertWritesTx`, which says why it is short. */
export const stopAlertWritesTimeout = { timeout: 3_000 };

export async function notifyManagersTx(client: Prisma.TransactionClient, draft: NotificationDraft) {
  await announceAlertWritesTx(client);
  await notifyManagersWithClient(client, draft);
}

/**
 * Tells whoever holds the thread or follow-up. An account that has been switched
 * off holds it in name only: open work goes to the managers instead, and an
 * alert that would only have informed that person goes to nobody.
 */
export async function notifyAssigneeTx(
  client: Prisma.TransactionClient,
  draft: AddressedNotificationDraft,
) {
  await announceAlertWritesTx(client);
  const recipient = await client.user.findUnique({
    where: { id: draft.recipientUserId },
    select: { active: true },
  });

  if (!recipient || recipient.active) {
    await createIfMissingWithClient(client, draft);
  } else if (!informingNotificationTypes.includes(draft.type)) {
    await notifyManagersWithClient(client, draft);
  }
}

/**
 * Takes every standing alert off an account that has been switched off.
 *
 * 1. What only informed that person is closed.
 * 2. All open work goes to the active managers, also on a thread a colleague
 *    holds by now. They get copies of the stored rows rather than fresh alerts,
 *    so each keeps its wording, rank, department, due time and age: a customer
 *    has been waiting since they texted, not since somebody left. What each
 *    manager gets is `handOnPlan`'s to decide.
 *
 * The account's own rows are resolved, never deleted.
 *
 * Runs under `stopAlertWritesTx`, after the account is inactive, so
 * `managerWhere` already leaves out a manager being switched off. Throws rather
 * than close open work nobody is there to receive.
 */
export async function handOnAlertsTx(client: Prisma.TransactionClient, userId: string) {
  return handOnStandingAlertsTx(client, { recipientUserId: userId });
}

async function handOnStandingAlertsTx(client: Prisma.TransactionClient, which: Prisma.NotificationWhereInput) {
  const active = { ...which, ...activeNotificationWhere };
  const resolved = () => ({ status: NotificationStatus.RESOLVED, resolvedAt: new Date() });

  const { count: closed } = await client.notification.updateMany({
    where: { AND: [active, { type: { in: informingNotificationTypes } }] },
    data: resolved(),
  });

  const standing = await client.notification.findMany({ where: active });
  const managers = (await activeManagers(client)).map((manager) => manager.id);
  const held = await client.notification.findMany({
    where: {
      recipientUserId: { in: managers },
      ...activeNotificationWhere,
      OR: [
        { conversationId: { in: standing.flatMap((row) => row.conversationId ?? []) } },
        { taskId: { in: standing.flatMap((row) => row.taskId ?? []) } },
      ],
    },
  });
  const { openWork, copies, supersededIds } = handOnPlan(standing, held, managers);

  if (openWork.length > 0 && managers.length === 0) {
    throw new Error("There is no active manager to take these alerts.");
  }

  const handedOnIds = standing
    .filter((row) => !row.recipientUserId || !managers.includes(row.recipientUserId))
    .map((row) => row.id);

  // Before the copies go in: one may stand for the same stored alert.
  await client.notification.updateMany({
    where: { id: { in: [...handedOnIds, ...supersededIds] } },
    data: resolved(),
  });
  await client.notification.createMany({
    data: copies.map(({ alert, recipientUserId }) => ({
      type: alert.type,
      status: alert.status,
      title: alert.title,
      body: alert.body,
      recipientUserId,
      actorUserId: alert.actorUserId,
      conversationId: alert.conversationId,
      taskId: alert.taskId,
      messageId: alert.messageId,
      department: alert.department,
      priority: alert.priority,
      dueAt: alert.dueAt,
      createdAt: alert.createdAt,
    })),
    skipDuplicates: true,
  });

  return { toManagers: openWork.length, closed };
}

/**
 * The same for any account already switched off that still has an alert standing.
 *
 * Two things leave one. The operational sweep and a revived alert are written
 * outside a transaction, so an account can be switched off between their reading
 * who is active and writing the row. And accounts switched off before Attend
 * handed alerts on kept all of theirs. One small query when there is nothing to
 * do, which is nearly always.
 *
 * Never throws: the alerts stand where they are until the next Command Center
 * load, which is what they did before.
 */
export async function handOnAlertsOfInactiveStaff() {
  let left: Array<{ id: string }>;

  try {
    left = await prisma.user.findMany({
      where: { active: false, notifications: { some: activeNotificationWhere } },
      select: { id: true },
    });
  } catch (error) {
    console.error(`Alerts on inactive accounts could not be looked up. code=${databaseErrorCode(error)}`);
    return;
  }

  for (const { id } of left) {
    try {
      await prisma.$transaction(async (tx) => {
        await stopAlertWritesTx(tx);

        // Switched back on since the list was read: those alerts are theirs.
        if (await tx.user.findFirst({ where: { id, active: false }, select: { id: true } })) {
          await handOnAlertsTx(tx, id);
        }
      }, stopAlertWritesTimeout);
    } catch (error) {
      console.error(
        `Alerts on an inactive account could not be handed on. userId=${id} code=${databaseErrorCode(error)}`,
      );
    }
  }
}

/**
 * Moves the alerts about a thread to where the thread now ranks, in the
 * transaction that re-ranked it. Nothing raises an assignment or a "new message"
 * alert a second time, so the edit is the only thing that can correct one.
 *
 * Resolved rows too, because marking the thread unread revives them. A
 * follow-up's alerts are left alone: they rank where the follow-up does.
 */
export async function rerankConversationNotificationsTx(
  client: Prisma.TransactionClient,
  conversationId: string,
  subjectPriority: Priority,
) {
  const threadTypes = Object.values(NotificationType).filter(
    (type) => !(followUpTypes as readonly NotificationType[]).includes(type),
  );

  for (const priority of Object.values(Priority)) {
    const types = threadTypes.filter((type) => notificationPriority(type, subjectPriority) === priority);

    if (types.length > 0) {
      await client.notification.updateMany({
        where: { conversationId, type: { in: types }, priority: { not: priority } },
        data: { priority },
      });
    }
  }
}

/**
 * Withdraws the alerts about a state that has stopped being true - resolved
 * rather than deleted, so the rail keeps the record of it.
 *
 * Takes one thread or a batch of them, because an action that has just given a
 * whole coverage's worth of threads an owner wants one write rather than the
 * same write N times inside its transaction. An empty batch skips the write.
 */
export async function resolveConversationNotificationsTx(
  client: Prisma.TransactionClient,
  conversationId: string | string[],
  types?: NotificationType[],
) {
  if (Array.isArray(conversationId) && conversationId.length === 0) {
    return;
  }

  await resolveConversationNotificationsWithClient(client, conversationId, types);
}

/**
 * Withdraws the alerts a message answers, in the transaction that records it -
 * a reply as sent, a typed note as written - when `attendsToCustomer` says it
 * answers anything at all. See `answerResolvesNotificationTypes`.
 */
export async function resolveAnsweredNotificationsTx(
  client: Prisma.TransactionClient,
  message: AttendedMessage & { conversationId: string },
) {
  if (!attendsToCustomer(message)) {
    return;
  }

  await client.notification.updateMany({
    where: answeredAlertsWhere(message),
    data: { status: NotificationStatus.RESOLVED, resolvedAt: new Date() },
  });
}

/**
 * A note a staff member typed on a thread - "called her, left a voicemail" -
 * and what it does to the thread: it moves the thread in the queue and answers
 * the customer's "new message" alert, in one transaction.
 */
export async function recordStaffNote(note: { conversationId: string; senderUserId: string; body: string }) {
  await prisma.$transaction(async (tx) => {
    const written = await tx.message.create({
      data: {
        conversationId: note.conversationId,
        senderUserId: note.senderUserId,
        direction: MessageDirection.INTERNAL,
        kind: MessageKind.NOTE,
        body: note.body,
        deliveryStatus: DeliveryStatus.INTERNAL,
      },
    });

    await tx.conversation.update({
      where: { id: note.conversationId },
      data: { lastMessageAt: written.createdAt },
    });
    await resolveAnsweredNotificationsTx(tx, written);
  });
}

/**
 * Re-addresses the alerts a thread raises against whoever holds it, when the
 * thread changes hands.
 *
 * Coverage moves the assignment; without this the alerts already standing on
 * those threads keep naming the advisor who has gone away. A `Notification` row
 * is stored once per recipient, so those rows are then in nobody's rail: the
 * cover has the threads in her queue and no alert telling her which of them are
 * waiting on her - see `assigneeAddressedTypes` for which alerts those are and
 * which deliberately stay put.
 *
 * Moves rather than resolves-and-raises. The fact has not changed - a customer
 * is still waiting on that thread, since the moment they were - and re-raising
 * would restart the clock the alert is a record of. Only the person answerable
 * for it changed.
 *
 * Takes only the thread's new holder, never the old one. Every row of these
 * types belongs to whoever was holding the conversation - they are
 * written by `notifyAssigneeTx` to `Conversation.assignedUserId`. The exception is
 * the copies managers hold because nobody active had the thread, or because the
 * person they were addressed to was switched off, and those are out of date too
 * once coverage gives the thread an active holder. The alerts always
 * addressed to managers (`SLA_MISSED`, `MESSAGE_FAILED`,
 * `UNASSIGNED_CONVERSATION`) are other types that `assigneeAddressedTypes`
 * already excludes. So there is no manager's copy a `from` filter should
 * protect, and asking who held a row is what used to strand one: a thread left
 * unassigned mid-coverage, or routed back by hand, had no previous holder to
 * name and its alerts stayed with the cover after the thread had gone. Do not
 * put the filter back.
 *
 * Moves every row of these types on the thread, resolved ones included, and
 * without reading them: which rows those are is a `where` clause rather than a
 * list this has to hold - `assigneeAddressedNotificationsWhere` in
 * src/lib/notification-facts.ts, where the reason status is not part of it is
 * written down. A thread can hold an alert per inbound text over its life, and
 * a hand-off reads none of that history.
 *
 * Then leaves her one OUTSTANDING row per fact. A thread can arrive here
 * already carrying a row addressed to `to` - it was hers before coverage moved
 * it, and the copy raised for the cover is a second row for the same fact - and
 * both standing would give her two. That is worse than untidy: the rail applies
 * its `take` to ROWS and collapses them afterwards, so copies eat scan slots and
 * can push a genuine alert off the end of the list while the badge still counts
 * it. An alert that exists and cannot be seen is the failure this whole file is
 * meant to prevent.
 *
 * The copies are resolved, never deleted, like every other withdrawal here.
 * Which means it is reversible, and honestly so: `reopenConversationNotifications`
 * revives the newest resolved row of each alert on the thread, so marking it
 * unread brings the copies back and the thread holds one alert per inbound
 * text again. That is
 * where any long-lived thread already stands and is not something a hand-off
 * creates - see `notificationScanLimit` for where the bound belongs and why it
 * is filed separately.
 *
 * A holder who has been switched off holds the thread in name only, so the
 * outstanding open work goes to the managers instead (`handOnStandingAlertsTx`)
 * and only the resolved history is re-addressed to that account.
 */
export async function readdressAssigneeNotificationsTx(
  client: Prisma.TransactionClient,
  conversationIds: string[],
  to: string,
) {
  if (conversationIds.length === 0) {
    return;
  }

  const onTheseThreads = assigneeAddressedNotificationsWhere(conversationIds);
  const holder = await client.user.findUniqueOrThrow({ where: { id: to }, select: { active: true } });

  if (!holder.active) {
    await handOnStandingAlertsTx(client, onTheseThreads);
    await client.notification.updateMany({
      where: { ...onTheseThreads, status: NotificationStatus.RESOLVED, recipientUserId: { not: to } },
      data: { recipientUserId: to },
    });
    return;
  }

  // Withdraw the copies before moving anything. Which copies stand does not
  // depend on who holds them - the fact key leaves the recipient out - so the
  // answer is the same before the move as after it, and doing it first is what
  // lets the move through: two active copies of one alert moved onto the same
  // recipient are exactly what the one-active-copy index refuses.
  const outstanding = await client.notification.findMany({
    where: { ...onTheseThreads, ...activeNotificationWhere },
    select: {
      id: true,
      conversationId: true,
      type: true,
      taskId: true,
      messageId: true,
      createdAt: true,
    },
  });

  const superseded = supersededNotificationCopies(outstanding);

  if (superseded.length > 0) {
    await client.notification.updateMany({
      where: { id: { in: superseded } },
      data: { status: NotificationStatus.RESOLVED, resolvedAt: new Date() },
    });
  }

  // Hers now, whichever way they got here.
  await client.notification.updateMany({
    where: { ...onTheseThreads, recipientUserId: { not: to } },
    data: { recipientUserId: to },
  });
}

export async function resolveTaskNotifications(taskId: string) {
  await prisma.notification.updateMany({
    where: {
      taskId,
      status: { not: NotificationStatus.RESOLVED },
    },
    data: {
      status: NotificationStatus.RESOLVED,
      resolvedAt: new Date(),
    },
  });
}

/**
 * The newest text the customer sent on each thread, by thread. One statement for
 * the whole batch and none for an empty one, because the sweep runs on every
 * Command Center load - see `latestCustomerTextsQuery`.
 */
async function latestCustomerTexts(conversationIds: string[]) {
  if (conversationIds.length === 0) {
    return new Map<string, CustomerText>();
  }

  const rows = await prisma.$queryRaw<Array<CustomerText & { conversationId: string }>>(
    latestCustomerTextsQuery(conversationIds),
  );

  return new Map(
    rows.map(({ conversationId, id, body, mediaUrl, createdAt }) => [conversationId, { id, body, mediaUrl, createdAt }]),
  );
}

/**
 * The sweep's copy of an unowned thread's alert, quoting the newest text the
 * customer sent the way the webhook's copy quotes the text that just landed.
 *
 * On a thread texted while it had an owner and set to unassigned since, this is
 * the only copy that can show the customer's words: those texts raised alerts
 * addressed to the owner, and setting the thread unassigned withdrew its
 * unowned-thread copies. Only a thread the customer has never texted keeps the
 * generic line.
 *
 * Quoting the newest text is also what keeps a load where nothing happened from
 * writing. The text is the one quoted last time, so every column the
 * one-active-copy index keys on is too, and the index refuses the insert in
 * favour of the row it wrote - or, where the webhook raised the thread for that
 * text, the webhook's row.
 */
export function unassignedConversationAlert(
  conversation: { id: string; department: Department; priority: Priority; customer: { name: string } },
  latestText: CustomerText | undefined,
  now: Date,
): NotificationDraft {
  const customerName = conversation.customer.name;

  return {
    type: NotificationType.UNASSIGNED_CONVERSATION,
    title: "Unassigned conversation",
    ...(latestText
      ? quotedCustomerText(customerName, latestText)
      : { body: `${customerName} is waiting without an owner.` }),
    conversationId: conversation.id,
    department: conversation.department,
    subjectPriority: conversation.priority,
    dueAt: now,
  };
}

export async function syncOperationalNotifications() {
  const now = new Date();
  // The sweep has no viewer to ask what day it is, so it asks the dealership -
  // see src/lib/dealership-day.ts. Reading the server's clock here left a
  // follow-up set for 8pm Central without its FOLLOW_UP_DUE alert, because on a
  // UTC server that instant belongs to tomorrow.
  const todayEnd = endOfDealershipDay(now);

  const [unassigned, failedMessages, dueTasks, conversations] = await Promise.all([
    prisma.conversation.findMany({
      where: {
        assignedUserId: null,
        status: { not: ConversationStatus.CLOSED },
      },
      include: { customer: true },
    }),
    prisma.message.findMany({
      where: {
        deliveryStatus: DeliveryStatus.FAILED,
      },
      include: {
        conversation: { include: { customer: true } },
      },
      orderBy: { updatedAt: "desc" },
      take: 25,
    }),
    prisma.task.findMany({
      where: {
        status: { in: [TaskStatus.OPEN, TaskStatus.IN_PROGRESS] },
        dueDate: { lte: todayEnd },
      },
      include: { customer: true, assignedUser: { select: { active: true } } },
    }),
    prisma.conversation.findMany({
      where: {
        status: { not: ConversationStatus.CLOSED },
      },
      include: {
        customer: true,
        messages: {
          orderBy: { createdAt: "desc" },
          take: 12,
        },
      },
    }),
  ]);

  const latestTexts = await latestCustomerTexts(unassigned.map((conversation) => conversation.id));

  await Promise.all(
    unassigned.map((conversation) =>
      notifyManagers(unassignedConversationAlert(conversation, latestTexts.get(conversation.id), now)),
    ),
  );

  await Promise.all(
    failedMessages.map((message) =>
      notifyManagers({
        type: NotificationType.MESSAGE_FAILED,
        title: "Message failed",
        body: `${message.conversation.customer.name}: ${message.errorMessage ?? "Outgoing message failed."}`,
        conversationId: message.conversationId,
        messageId: message.id,
        department: message.conversation.department,
        subjectPriority: message.conversation.priority,
        dueAt: message.updatedAt,
      }),
    ),
  );

  await Promise.all(
    dueTasks.map(async (task) => {
      const overdue = task.dueDate < now;
      const notification = {
        type: overdue ? NotificationType.FOLLOW_UP_OVERDUE : NotificationType.FOLLOW_UP_DUE,
        title: overdue ? "Follow-up overdue" : "Follow-up due today",
        body: `${task.title} for ${task.customer.name}`,
        taskId: task.id,
        conversationId: task.conversationId,
        department: task.department,
        // The rank belongs to the alert type rather than to this writer - see
        // `notificationPriority`. FOLLOW_UP_OVERDUE carries a floor of HIGH
        // under the follow-up's own rank, so going late lifts a NORMAL
        // follow-up's alert and leaves an URGENT one URGENT.
        subjectPriority: task.priority,
        dueAt: task.dueDate,
      };

      // A follow-up that has gone past its time is no longer merely due today,
      // and the other way round after it has been moved. Withdraw the state it
      // left behind, or the queue keeps an alert that is no longer true.
      await prisma.notification.updateMany({
        where: {
          taskId: task.id,
          type: overdue ? NotificationType.FOLLOW_UP_DUE : NotificationType.FOLLOW_UP_OVERDUE,
          status: { not: NotificationStatus.RESOLVED },
        },
        data: {
          status: NotificationStatus.RESOLVED,
          resolvedAt: now,
        },
      });

      await notifyManagers(notification);

      // The managers have just been told, so an assignee whose account is
      // switched off needs no copy.
      if (task.assignedUserId && task.assignedUser?.active) {
        await notifyAssignee({
          ...notification,
          recipientUserId: task.assignedUserId,
        });
      }
    }),
  );

  await Promise.all(
    conversations.map(async (conversation) => {
      const latestInbound = conversation.messages.find(
        (message) => message.direction === MessageDirection.INBOUND,
      );

      if (!latestInbound) {
        return;
      }

      // Anything a person did about this customer clears the alert; a note
      // Attend wrote itself while moving the thread does not. The rule lives in
      // src/lib/sla.ts so both halves of it can be run in a test.
      if (attendedSinceInbound(latestInbound.createdAt, conversation.messages)) {
        await resolveConversationNotifications(conversation.id, [NotificationType.SLA_MISSED]);
        return;
      }

      const slaMinutes = slaMinutesForDepartment(conversation.department);
      const ageMinutes = (now.getTime() - latestInbound.createdAt.getTime()) / 60_000;

      if (ageMinutes < slaMinutes) {
        return;
      }

      await notifyManagers({
        type: NotificationType.SLA_MISSED,
        title: `${labelize(conversation.department)} response SLA missed`,
        body: `${conversation.customer.name} has not been touched in ${Math.floor(ageMinutes)} minutes.`,
        conversationId: conversation.id,
        department: conversation.department,
        subjectPriority: conversation.priority,
        dueAt: new Date(latestInbound.createdAt.getTime() + slaMinutes * 60_000),
      });
    }),
  );

  await handOnAlertsOfInactiveStaff();
}
