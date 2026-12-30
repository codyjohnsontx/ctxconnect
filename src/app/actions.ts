"use server";

import { hash } from "bcryptjs";
import { revalidatePath } from "next/cache";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { maxBriefsPerPass, runAmbientBriefPass } from "@/lib/ai/ambient-pass";
import {
  DEMO_DAILY_CAP_MESSAGE,
  recordDemoAiCall,
  remainingDemoAiCallsToday,
  remainingDemoBriefQuota,
} from "@/lib/ai/demo-cap";
import { DEMO_BRIEF_COOKIE, heldBackBriefPhone, withoutHeldBack } from "@/lib/demo-visit";
import { prisma } from "@/lib/prisma";
import {
  ConversationStatus,
  Department,
  Prisma,
  Priority,
  ProductEventType,
  TaskStatus,
  NotificationType,
  Role,
} from "@/generated/prisma/client";
import {
  announceAlertWritesTx,
  handOnAlertsTx,
  managerWhere,
  notifyAssigneeTx,
  notifyManagersTx,
  readdressAssigneeNotificationsTx,
  recordStaffNote,
  reopenConversationNotifications,
  reopenTaskNotifications,
  rerankConversationNotificationsTx,
  resolveConversationNotifications,
  resolveConversationNotificationsTx,
  resolveTaskNotifications,
  stopAlertWritesTimeout,
  stopAlertWritesTx,
} from "@/lib/notifications";
import { handOffReason } from "@/lib/conversation-controls-state";
import {
  canHandOffPermanently,
  canManageCoverage,
  coverageAlertPlan,
  coverRefusal,
  coverageDisposition,
  coverageEndRefusal,
  coverageEndTally,
  coverageHandOffNote,
  coverageHolder,
  coverageLandsOn,
  coverageReturnsTo,
  openConversationWhere,
  parseCoverageKind,
  type CoverageDisposition,
} from "@/lib/coverage";
import { databaseErrorCode } from "@/lib/database-error";
import {
  type CustomerProfileSaveResult,
  checkCustomerProfile,
} from "@/lib/customer-identity";
import {
  CONSENT_CHANGED,
  CONSENT_DATE_UNREADABLE,
  CONSENT_DEMO_REFUSED,
  type ConsentRecordResult,
  checkConsentEvidence,
  isConsentRecordOption,
  isReviewAnswer,
} from "@/lib/consent-record";
import { answerStopReview, recordStaffConsent, syncConsentReviewAlert } from "@/lib/consent-review";
import { readResolvesNotificationTypes } from "@/lib/notification-facts";
import { instantFromZonedIso } from "@/lib/follow-ups";
import { scopedConversationWhere } from "@/lib/data";
import {
  canAccessConversation,
  canUpdateTask,
  requireAdmin,
  requireConversationAccess,
  requireCustomerAccess,
} from "@/lib/permissions";
import { PASSWORD_CHANGED_REASON, requireUser } from "@/lib/session";
import { systemNote } from "@/lib/sla";

type StaffStatusResult = { ok: true } | { ok: false; message: string };

async function recordAiInsightFormEvent({
  aiInsightId,
  conversationId,
  type,
  userId,
}: {
  aiInsightId: string;
  conversationId: string;
  type: typeof ProductEventType.AI_NOTE_CREATED | typeof ProductEventType.AI_FOLLOW_UP_CREATED;
  userId: string;
}) {
  if (!aiInsightId) {
    return;
  }

  const insight = await prisma.conversationAiInsight.findFirst({
    where: { id: aiInsightId, conversationId },
    select: { id: true },
  });

  if (!insight) {
    return;
  }

  await prisma.productEvent.upsert({
    where: {
      type_aiInsightId: {
        type,
        aiInsightId,
      },
    },
    update: {},
    create: {
      type,
      userId,
      conversationId,
      aiInsightId,
      metadata: {
        source: "form_submit",
      },
    },
  });
}

/**
 * Opening a thread is what makes it read. Until this existed the marker could
 * only be cleared by replying or by pressing Save controls, so a thread the
 * advisor read and decided needed nothing kept its blue dot, its place in the
 * Inbox count, its seat in `Needs action` and its row on the Command Center -
 * for good. Called from the thread pane once the conversation is actually on
 * her screen, never from a render, because a link prefetch is not reading.
 */
export async function markConversationRead(conversationId: string) {
  const user = await requireUser();
  await requireConversationAccess(user, conversationId);

  // Conditional on `unread` so re-opening a thread she has already read is a
  // read with no write and no revalidation behind it.
  const { count } = await prisma.conversation.updateMany({
    where: { id: conversationId, unread: true },
    data: { unread: false },
  });

  if (count === 0) {
    return;
  }

  await resolveConversationNotifications(conversationId, readResolvesNotificationTypes);

  revalidatePath("/inbox");
  revalidatePath("/command-center");
}

/**
 * The way back out. The queue is shared, and leaving a thread flagged is how an
 * advisor hands work she cannot take right now back to the floor - so reading
 * clearing the marker must not be the end of the story.
 *
 * Which means putting back everything the read withdrew, not just the marker:
 * the same `readResolvesNotificationTypes` list, so the two cannot learn
 * different answers about what opening a thread silences.
 */
export async function markConversationUnread(formData: FormData) {
  const user = await requireUser();
  const conversationId = String(formData.get("conversationId") ?? "");
  await requireConversationAccess(user, conversationId);

  const { count } = await prisma.conversation.updateMany({
    where: { id: conversationId, unread: false },
    data: { unread: true },
  });

  if (count === 0) {
    return;
  }

  await reopenConversationNotifications(conversationId, readResolvesNotificationTypes);

  revalidatePath("/inbox");
  revalidatePath("/command-center");
}

export async function updateConversation(formData: FormData) {
  const user = await requireUser();
  const conversationId = String(formData.get("conversationId") ?? "");
  const assignedUserId = String(formData.get("assignedUserId") ?? "");
  const status = String(formData.get("status") ?? "");
  const department = String(formData.get("department") ?? "");
  const priority = String(formData.get("priority") ?? "");
  const nextAssignedUserId = assignedUserId === "unassigned" ? null : assignedUserId;

  await requireConversationAccess(user, conversationId);

  // One transaction, holding the thread's row from before it is read until the
  // alert about it is written. A priority change or a customer's text landing on
  // the same thread waits for this one, then sees what it wrote; otherwise an
  // alert ranked from this read could be written after a newer rank committed.
  const { previous, updated } = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT 1 FROM "Conversation" WHERE "id" = ${conversationId} FOR NO KEY UPDATE`;

    const previous = await tx.conversation.findUnique({ where: { id: conversationId } });

    if (!previous) {
      throw new Error("Conversation not found.");
    }

    const updated = await tx.conversation.update({
      where: { id: conversationId },
      data: {
        assignedUserId: nextAssignedUserId,
        status: status as ConversationStatus,
        department: department as Department,
        priority: priority as Priority,
        unread: false,
      },
      include: {
        assignedUser: true,
        customer: true,
      },
    });

    await tx.auditLog.create({
      data: {
        userId: user.id,
        action: "conversation.update",
        entity: "Conversation",
        entityId: conversationId,
        metadata: { status, department, priority, assignedUserId },
      },
    });

    if (previous.priority !== updated.priority) {
      await rerankConversationNotificationsTx(tx, conversationId, updated.priority);
    }

    if (previous.assignedUserId !== nextAssignedUserId) {
      const assignmentType = previous.assignedUserId
        ? NotificationType.CONVERSATION_REASSIGNED
        : NotificationType.CONVERSATION_ASSIGNED;
      const assignedName = updated.assignedUser?.name ?? "Unassigned";

      await tx.message.create({
        data: systemNote({
          conversationId,
          senderUserId: user.id,
          body: `System: ${user.name ?? "Staff"} assigned this conversation to ${assignedName}.`,
        }),
      });

      if (nextAssignedUserId) {
        await notifyAssigneeTx(tx, {
          type: assignmentType,
          title: previous.assignedUserId ? "Conversation reassigned to you" : "Conversation assigned to you",
          body: `${updated.customer.name} needs follow-up.`,
          recipientUserId: nextAssignedUserId,
          actorUserId: user.id,
          conversationId,
          department: updated.department,
          subjectPriority: updated.priority,
        });
      }

      await resolveConversationNotificationsTx(tx, conversationId, [NotificationType.UNASSIGNED_CONVERSATION]);
    }

    if (status === ConversationStatus.CLOSED) {
      await resolveConversationNotificationsTx(tx, conversationId);
    }

    return { previous, updated };
  });

  // A possible stop request on this customer goes to whoever holds the thread
  // now, under the department it is in, at the rank its age gives it.
  if (
    previous.assignedUserId !== updated.assignedUserId ||
    previous.department !== updated.department ||
    previous.priority !== updated.priority
  ) {
    await syncConsentReviewAlert(updated.customerId);
  }

  revalidatePath("/inbox");
  revalidatePath("/command-center");

  // Routing a thread to another department is a normal hand-off, and it is also
  // the one save that can take the thread away from the person making it. Left
  // alone, the thread page she is standing on turns into a bare 404 the moment
  // it re-renders. Send her back to the queue with the hand-off named instead,
  // carrying the same reason the panel warned her with: access can also go with
  // the assignment alone, and the banner must not then claim a department move
  // that never happened.
  if (!canAccessConversation(user, updated)) {
    const reason = handOffReason(updated, previous);

    redirect(`/inbox?movedTo=${updated.department}&handOff=${reason}`);
  }
}

export async function addInternalNote(formData: FormData) {
  const user = await requireUser();
  const conversationId = String(formData.get("conversationId") ?? "");
  const aiInsightId = String(formData.get("aiInsightId") ?? "");
  const body = String(formData.get("body") ?? "").trim();

  if (!body) {
    return;
  }

  await requireConversationAccess(user, conversationId);

  await recordStaffNote({ conversationId, senderUserId: user.id, body });
  await resolveConversationNotifications(conversationId, [NotificationType.SLA_MISSED]);
  await recordAiInsightFormEvent({
    aiInsightId,
    conversationId,
    type: ProductEventType.AI_NOTE_CREATED,
    userId: user.id,
  });

  revalidatePath("/inbox");
  revalidatePath("/command-center");
}

/**
 * The customer's own details, corrected from the thread she is reading.
 *
 * A number nobody has met yet arrives from the inbound webhook as
 * "Unknown 9911", and until this existed nothing in Attend could ever change
 * it: the invented name followed the customer onto the queue, into the alert
 * rail, onto her follow-ups and into the "Hi {{customerName}}" opening of every
 * template - so the fastest way to greet a customer by name was to greet them
 * by the last four digits of their phone number.
 *
 * Returns the sentence the advisor should read rather than throwing, because a
 * rejected name has to be fixable in the box she typed it in. Access denial
 * still throws: that is not something she can correct by retyping.
 */
export async function updateCustomerProfile(formData: FormData): Promise<CustomerProfileSaveResult> {
  const user = await requireUser();
  const customerId = String(formData.get("customerId") ?? "");

  if (!customerId) {
    throw new Error("Customer is required.");
  }

  const checked = checkCustomerProfile({
    name: String(formData.get("name") ?? ""),
    email: String(formData.get("email") ?? ""),
    notes: String(formData.get("notes") ?? ""),
    timeZone: String(formData.get("timeZone") ?? ""),
  });

  if (!checked.ok) {
    return { ok: false, message: checked.message };
  }

  await requireCustomerAccess(user, customerId);

  const previous = await prisma.customer.findUnique({
    where: { id: customerId },
    select: { name: true, email: true, notes: true, timeZone: true },
  });

  if (!previous) {
    throw new Error("Customer not found.");
  }

  await prisma.customer.update({
    where: { id: customerId },
    data: checked.values,
  });

  await prisma.auditLog.create({
    data: {
      userId: user.id,
      action: "customer.update",
      entity: "Customer",
      entityId: customerId,
      metadata: {
        name:
          previous.name === checked.values.name
            ? null
            : { from: previous.name, to: checked.values.name },
        emailChanged: previous.email !== checked.values.email,
        notesChanged: previous.notes !== checked.values.notes,
        timeZone:
          previous.timeZone === checked.values.timeZone
            ? null
            : { from: previous.timeZone, to: checked.values.timeZone },
      },
    },
  });

  // Her name is on all four of these: the queue row, the customer directory,
  // every follow-up card and every alert in the rail.
  //
  // An alert already raised keeps the wording it was written with, so one
  // raised before the rename goes on saying "Unknown 9911". Rewriting stored
  // alert bodies is deliberately not done here - see the PRD's non-goals: it
  // edits the record of what an alert said at the time it was raised, and the
  // rail already joins the live customer row, so deriving the name where it is
  // read is the smaller answer when that gap is worth closing.
  revalidatePath("/inbox");
  revalidatePath("/customers");
  revalidatePath("/tasks");
  revalidatePath("/command-center");

  return { ok: true };
}

function revalidateConsent() {
  revalidatePath("/inbox");
  revalidatePath("/customers");
  revalidatePath("/command-center");
}

/**
 * Consent a customer gave, or a stop request they made, any way but by text,
 * and corrections to either. Open to whoever may edit the customer's details.
 *
 * Every refusal she can act on comes back as a sentence for the form. The demo
 * is refused because its visitors share one account and the ledger keeps every
 * record for good, a reseed included.
 */
export async function recordCustomerConsent(formData: FormData): Promise<ConsentRecordResult> {
  const user = await requireUser();
  const customerId = String(formData.get("customerId") ?? "");
  const option = String(formData.get("option") ?? "");
  const happenedAt = String(formData.get("happenedAt") ?? "");

  if (!customerId || !isConsentRecordOption(option)) {
    throw new Error("A customer and a kind of consent record are required.");
  }

  await requireCustomerAccess(user, customerId);

  if (user.isDemo) {
    return { ok: false, message: CONSENT_DEMO_REFUSED };
  }

  const checked = checkConsentEvidence(String(formData.get("evidence") ?? ""));

  if (!checked.ok) {
    return checked;
  }

  const instant = happenedAt ? instantFromZonedIso(happenedAt) : null;

  if (happenedAt && !instant) {
    return { ok: false, message: CONSENT_DATE_UNREADABLE };
  }

  const result = await recordStaffConsent({
    userId: user.id,
    customerId,
    option,
    evidence: checked.evidence,
    happenedAt: instant,
    seen: {
      eventId: String(formData.get("seenEventId") ?? "") || null,
      reviewId: String(formData.get("seenReviewId") ?? "") || null,
    },
    acknowledged: formData.get("acknowledged") === "true",
  });

  // A refusal too: it usually means the card is showing an older record.
  revalidateConsent();

  return result;
}

/**
 * The answer to a text that may be a stop request. Only somebody who may read
 * that text may say what it meant, so access is asked of its own thread.
 */
export async function answerPossibleStop(formData: FormData): Promise<ConsentRecordResult> {
  const user = await requireUser();
  const messageId = String(formData.get("messageId") ?? "");
  const answer = String(formData.get("answer") ?? "");

  if (!messageId || !isReviewAnswer(answer)) {
    throw new Error("A text and an answer are required.");
  }

  const text = await prisma.message.findUnique({ where: { id: messageId }, select: { conversationId: true } });

  if (!text) {
    return { ok: false, message: CONSENT_CHANGED };
  }

  const conversation = await requireConversationAccess(user, text.conversationId);

  if (user.isDemo) {
    return { ok: false, message: CONSENT_DEMO_REFUSED };
  }

  const result = await answerStopReview({ userId: user.id, customerId: conversation.customerId, messageId, answer });
  revalidateConsent();

  return result;
}

/**
 * Writes the advisor's first follow-up on a thread.
 *
 * Its due date arrives as an instant rather than as the picker's bare local
 * value, for the same reason rescheduleTask's does: this runs wherever the
 * server is - UTC on Vercel - and reading "2026-09-01T00:30" here stores a
 * follow-up she set for half past midnight at half past seven the evening
 * before, on the wrong day. The reading happens in the browser, in
 * FollowUpDueDate; instantFromZonedIso refuses anything that arrives without
 * having been through it.
 */
export async function createTask(formData: FormData) {
  const user = await requireUser();
  const customerId = String(formData.get("customerId") ?? "");
  const conversationId = String(formData.get("conversationId") ?? "");
  const title = String(formData.get("title") ?? "").trim();
  const description = String(formData.get("description") ?? "").trim();
  const assignedUserId = String(formData.get("assignedUserId") ?? "");
  const department = String(formData.get("department") ?? "");
  const priority = String(formData.get("priority") ?? "");
  const dueAt = instantFromZonedIso(String(formData.get("dueAt") ?? ""));
  const aiInsightId = String(formData.get("aiInsightId") ?? "");

  if (!title || !customerId || !department) {
    return;
  }

  // Loudly, unlike the fields above: a date that did not name its offset is a
  // date nobody can place, and storing the server's reading of it is what this
  // refusal exists to stop.
  if (!dueAt) {
    throw new Error("A follow-up needs a date it is due on.");
  }

  if (conversationId) {
    const conversation = await requireConversationAccess(user, conversationId);

    if (conversation.customerId !== customerId) {
      throw new Error("Conversation and customer do not match.");
    }
  } else {
    await requireCustomerAccess(user, customerId);

    if (user.role !== Role.ADMIN && user.role !== Role.MANAGER && user.department !== department) {
      throw new Error("Department access denied.");
    }
  }

  const task = await prisma.task.create({
    data: {
      title,
      description: description || null,
      customerId,
      conversationId: conversationId || null,
      assignedUserId: assignedUserId === "unassigned" ? null : assignedUserId,
      department: department as Department,
      priority: priority as Priority,
      dueDate: dueAt,
      status: TaskStatus.OPEN,
    },
  });

  if (conversationId) {
    await prisma.conversation.update({
      where: { id: conversationId },
      data: { status: ConversationStatus.FOLLOW_UP_NEEDED },
    });
  }

  await prisma.auditLog.create({
    data: {
      userId: user.id,
      action: "task.create",
      entity: "Task",
      entityId: task.id,
      metadata: {
        customerId,
        conversationId,
        assignedUserId,
        department,
        priority,
        dueAt: dueAt.toISOString(),
      },
    },
  });

  const notification = {
    type: NotificationType.FOLLOW_UP_DUE,
    title: "New follow-up created",
    body: title,
    taskId: task.id,
    conversationId: conversationId || null,
    department: department as Department,
    subjectPriority: priority as Priority,
    dueAt,
  };

  await prisma.$transaction(async (tx) => {
    await notifyManagersTx(tx, notification);

    if (task.assignedUserId) {
      await notifyAssigneeTx(tx, { ...notification, recipientUserId: task.assignedUserId });
    }
  });

  if (conversationId) {
    await recordAiInsightFormEvent({
      aiInsightId,
      conversationId,
      type: ProductEventType.AI_FOLLOW_UP_CREATED,
      userId: user.id,
    });
  }

  revalidatePath("/inbox");
  revalidatePath("/tasks");
  revalidatePath("/command-center");
}

export async function updateTaskStatus(formData: FormData) {
  const user = await requireUser();
  const taskId = String(formData.get("taskId") ?? "");
  const status = String(formData.get("status") ?? "");

  const task = await prisma.task.findUnique({
    where: { id: taskId },
  });

  if (!task) {
    throw new Error("Task not found.");
  }

  if (!canUpdateTask(user, task)) {
    throw new Error("Task not found or access denied.");
  }

  await prisma.task.update({
    where: { id: taskId },
    data: { status: status as TaskStatus },
  });

  if (status === TaskStatus.DONE || status === TaskStatus.CANCELED) {
    await resolveTaskNotifications(taskId);
  } else {
    await reopenTaskNotifications(taskId);
  }

  await prisma.auditLog.create({
    data: {
      userId: user.id,
      action: "task.updateStatus",
      entity: "Task",
      entityId: taskId,
      metadata: { status },
    },
  });

  revalidatePath("/tasks");
  revalidatePath("/inbox");
  revalidatePath("/command-center");
}

/**
 * Moves a follow-up to a new due date.
 *
 * A due date used to be set once and never again, so a plan that slipped -
 * "call me Thursday instead" - left the advisor choosing between marking the
 * follow-up done (it is not) and leaving it permanently red, which is how a
 * queue stops meaning anything. Moving the date is the honest third answer.
 *
 * The new date arrives as an instant rather than as the picker's bare local
 * value, because this runs wherever the server is - UTC on Vercel - and reading
 * "17:00" here would store a closing-time follow-up at lunchtime. See
 * instantFromZonedIso, and the reschedule panel that does the reading.
 */
export async function rescheduleTask(formData: FormData) {
  const user = await requireUser();
  const taskId = String(formData.get("taskId") ?? "");
  const dueAt = instantFromZonedIso(String(formData.get("dueAt") ?? ""));

  if (!dueAt) {
    throw new Error("A follow-up needs a date it is due on.");
  }

  const task = await prisma.task.findUnique({
    where: { id: taskId },
  });

  if (!task) {
    throw new Error("Task not found.");
  }

  if (!canUpdateTask(user, task)) {
    throw new Error("Task not found or access denied.");
  }

  await prisma.task.update({
    where: { id: taskId },
    data: { dueDate: dueAt },
  });

  // The alert that put this follow-up in front of her still carries the date it
  // was raised against, and "Follow-up overdue" wording that moving the date has
  // just made false. Answering an alert clears it; the sweep raises a fresh one
  // when the new date actually arrives.
  await resolveTaskNotifications(taskId);

  await prisma.auditLog.create({
    data: {
      userId: user.id,
      action: "task.reschedule",
      entity: "Task",
      entityId: taskId,
      metadata: { from: task.dueDate.toISOString(), to: dueAt.toISOString() },
    },
  });

  revalidatePath("/tasks");
  revalidatePath("/inbox");
  revalidatePath("/command-center");
}

export async function createStaffUser(formData: FormData) {
  const user = await requireUser();
  requireAdmin(user);

  const name = String(formData.get("name") ?? "").trim();
  const email = String(formData.get("email") ?? "").trim().toLowerCase();
  const password = String(formData.get("password") ?? "").trim();
  const role = String(formData.get("role") ?? "") as Role;
  const departmentValue = String(formData.get("department") ?? "").trim();

  if (!name || !email || !password || !role) {
    throw new Error("Name, email, password, and role are required.");
  }

  if (password.length < 8) {
    throw new Error("A password of at least 8 characters is required.");
  }

  const passwordHash = await hash(password, 12);
  const department = departmentValue ? (departmentValue as Department) : null;

  const created = await prisma.user.create({
    data: {
      name,
      email,
      passwordHash,
      role,
      department,
      active: true,
    },
  });

  await prisma.auditLog.create({
    data: {
      userId: user.id,
      action: "user.create",
      entity: "User",
      entityId: created.id,
      metadata: { email, role, department },
    },
  });

  revalidatePath("/settings");
}

/**
 * Holds both accounts a hand-off is about, so nothing can change either while
 * it runs, and refuses if either is already covered.
 *
 * The checks the action makes before this are reads, and Prisma runs
 * interactive transactions at Read Committed, so neither survives until the
 * writes made on the strength of it. This re-asserts them as writes, which is
 * the only form of the check this isolation level respects: an update of each
 * row to the value it already holds takes that row's lock, where a select does
 * not. It costs both accounts their `updatedAt`, which is the price of the lock.
 *
 * BOTH rows, and the caller must do this before it reads the away advisor's
 * threads. The cover's row alone closes only half of it. The half it does
 * close: somebody hands the cover's own book on while the hand-off is
 * mid-flight. (An admin switching the cover off is kept out earlier, by the
 * lock on the alerts' table the caller takes first - `announceAlertWritesTx` -
 * and the caller's re-read under this lock is a second check.) The half it does
 * not: the away advisor's book is moving ONTO the cover, so a hand-off of the
 * cover's own book that reads her threads before this one commits misses every thread this
 * one is about to put there. It re-points the away advisor's pointer and never
 * those threads' assignment, so they end up on an account that is itself away -
 * nobody reading, which is the state this whole feature exists to end. Locking
 * the away advisor's row is what stops that read from happening mid-move:
 * whichever transaction locks first, the other waits and then sees a true
 * picture - it either takes the threads on with the rest, or finds that advisor
 * claimed and refuses.
 *
 * Taken in a deterministic order, sorted by id, and NOT in the order the form
 * names them. Two hand-offs that name each other - she picks him while he picks
 * her - would otherwise take the same two rows in opposite orders, and Postgres
 * would break the cycle by aborting one with an error rather than by refusing
 * it with a sentence. Sorting is free; do not tidy it away.
 *
 * What no test here can see is that this runs at all: two transactions
 * interleaving needs a database, and this repo's suite does not have one. So
 * `tests/coverage.test.ts` asserts only that the hand-off invokes it.
 */
async function lockCoverageAccounts(
  tx: Prisma.TransactionClient,
  awayUserId: string,
  coverUserId: string,
) {
  const rows = [
    { id: awayUserId, refusal: "Those conversations are already covered. End that coverage first." },
    { id: coverUserId, refusal: "That staff member is away and covered by somebody else." },
  ].sort((first, second) => (first.id < second.id ? -1 : 1));

  for (const row of rows) {
    const locked = await tx.user.updateMany({
      where: { id: row.id, coveredByUserId: null },
      data: { coveredByUserId: null },
    });

    if (locked.count === 0) {
      throw new Error(row.refusal);
    }
  }
}

/**
 * Hands an advisor's open conversations to somebody who is here.
 *
 * The gap this closes: an advisor goes on holiday, or leaves, or is switched
 * off, and her open threads stay assigned to her. Nothing in the app moved
 * them, so the customers in them are mid-conversation with a person who is not
 * reading. Whether anyone else could even open those threads was luck - an
 * advisor in the same department could, and a thread routed to a department
 * nobody else works was reachable by no one at all.
 *
 * Two shapes, and the difference is only whether it can end. Temporary coverage
 * marks each thread with the advisor it goes back to and records who is holding
 * them from when; a permanent hand-off moves the assignment and marks nothing,
 * because there is nobody for it to go back to.
 *
 * The customer is not told. That is deliberate and is not this action's call to
 * make - see the PRD's non-goals.
 */
export async function startConversationCoverage(formData: FormData) {
  const user = await requireUser();
  const awayUserId = String(formData.get("userId") ?? "");
  const coveringUserId = String(formData.get("coveringUserId") ?? "");
  const kind = parseCoverageKind(String(formData.get("kind") ?? ""));

  if (!awayUserId || !coveringUserId) {
    throw new Error("An advisor and a cover are both required.");
  }

  if (!kind) {
    throw new Error("Coverage must be temporary or permanent.");
  }

  // The board renders the same two rules to decide whose card carries a form
  // and whether it offers "for good"; they are re-asked here because a form
  // posted from a stale tab is not a form this app rendered.
  if (!canManageCoverage(user, awayUserId)) {
    throw new Error("Coverage access denied.");
  }

  if (kind === "permanent" && !canHandOffPermanently(user)) {
    throw new Error("Only an admin can hand conversations over for good.");
  }

  await prisma.$transaction(async (tx) => {
    // Before either account is locked - see `announceAlertWritesTx`. It also
    // means neither can be switched off while their alerts are being moved.
    await announceAlertWritesTx(tx);

    const [away, cover] = await Promise.all([
      tx.user.findUnique({
        where: { id: awayUserId },
        select: { id: true, name: true, active: true, coveredByUserId: true },
      }),
      tx.user.findUnique({
        where: { id: coveringUserId },
        select: { id: true, name: true, active: true, coveredByUserId: true },
      }),
    ]);

    if (!away) {
      throw new Error("That staff account no longer exists.");
    }

    // Reported as the sentence the picker would have shown, so an advisor who
    // picked a colleague who went away in the meantime reads why rather than a
    // bare failure.
    const refusal = coverRefusal(away, cover);

    if (refusal || !cover) {
      throw new Error(refusal ?? "That staff account no longer exists.");
    }

    if (away.coveredByUserId) {
      throw new Error("Those conversations are already covered. End that coverage first.");
    }

    await lockCoverageAccounts(tx, awayUserId, cover.id);

    // Those clauses can only ask about `coveredByUserId`, and going away is not
    // the only way a cover stops being one: an admin can switch her off. What
    // keeps that out is the lock on the alerts' table, taken before the first
    // read above: a deactivation needs that table to itself, so it finishes
    // before this transaction reads anything or waits until it ends. This
    // re-read is a second check, under the lock on her row: without either, a
    // book moves to an account nobody can sign in as, and the refusal only ever
    // arrives when somebody tries to end the coverage.
    const heldCover = await tx.user.findUnique({
      where: { id: cover.id },
      select: { id: true, active: true, coveredByUserId: true },
    });

    const heldRefusal = coverRefusal(away, heldCover);

    if (heldRefusal) {
      throw new Error(heldRefusal);
    }

    // Locked by id, the order endConversationCoverage and the possible stop
    // request alert take a customer's threads in.
    await tx.$executeRaw`
      SELECT 1 FROM "Conversation"
      WHERE "assignedUserId" = ${awayUserId} AND "status" <> 'CLOSED'
      ORDER BY "id" FOR NO KEY UPDATE
    `;

    const moving = await tx.conversation.findMany({
      where: { assignedUserId: awayUserId, ...openConversationWhere },
      select: { id: true, coveredForUserId: true },
    });

    const movingIds = moving.map((conversation) => conversation.id);

    // Coverage chains: threads this advisor was herself covering move on with
    // the rest, so the advisors they go back to are now covered by this cover
    // rather than by her. `coveredByUserId` has to follow the threads or the
    // board, the return note and the audit all name somebody who is no longer
    // holding anything. `coveredSince` deliberately does not move - it is when
    // each of those advisors' own trips began, and advancing it to this hand-off
    // would stop counting a reply this cover had already sent on one of their
    // threads before it reached her - so when the hand-off happened is recorded
    // in the audit log rather than on the account.
    const marked = new Map<string, number>();

    for (const conversation of moving) {
      const markedFor = conversation.coveredForUserId;

      if (markedFor && markedFor !== awayUserId) {
        marked.set(markedFor, (marked.get(markedFor) ?? 0) + 1);
      }
    }

    // Every advisor a moving thread is marked for, named, because the thread's
    // note has to say whose customer it is rather than whose book moved.
    const markedAdvisors =
      marked.size > 0
        ? await tx.user.findMany({
            where: { id: { in: [...marked.keys()] } },
            select: { id: true, name: true, coveredByUserId: true },
          })
        : [];

    // What each moving thread goes back to once it has moved, decided once
    // because everything that records the move has to agree about it.
    const returnsTo = new Map(
      moving.map((conversation) => [
        conversation.id,
        coverageReturnsTo(kind, away, conversation, markedAdvisors),
      ]),
    );

    // A mark alone is not enough to re-point an account. A thread routed on by
    // hand carries the mark of an advisor this one may never have covered, and
    // moving that advisor's pointer on the strength of the one thread would name
    // a cover holding none of her others - her real cover still holds those.
    // Only the advisors she is genuinely covering come with her, and this is the
    // single list both the pointer rewrite and the audit rows below read.
    const chained = markedAdvisors.filter(
      (advisor) => advisor.coveredByUserId === awayUserId,
    );

    if (movingIds.length > 0) {
      // Scoped to threads still on her account, not merely to the ids read a
      // moment ago, and counted rather than assumed. A permanent hand-off
      // writes no pointer to guard on, so this is the only thing standing
      // between two concurrent hand-offs and a record of two different covers
      // holding the same threads: everything below - the in-thread note, the
      // re-addressed alerts, the audit rows - describes this move, so it may
      // only be written for the threads this move actually took.
      const onHerAccount = { id: { in: movingIds }, assignedUserId: awayUserId, ...openConversationWhere };

      // The mark goes only where nothing is recorded yet. A thread this advisor
      // was herself covering already names the advisor it goes back to, and
      // overwriting that would strand it with her when she returns - it belongs
      // to somebody further back who is still away.
      //
      // Written with the move, so each thread is updated once. Postgres
      // re-checks the foreign keys of a row one transaction updates twice, which
      // locks the thread's customer after the thread. An inbound text takes the
      // two in the other order, and the pair would deadlock.
      const newlyMarked =
        kind === "temporary"
          ? await tx.conversation.updateMany({
              where: { ...onHerAccount, coveredForUserId: null },
              data: { assignedUserId: cover.id, coveredForUserId: awayUserId },
            })
          : { count: 0 };
      const moved = await tx.conversation.updateMany({
        where: onHerAccount,
        data: { assignedUserId: cover.id },
      });

      if (newlyMarked.count + moved.count !== movingIds.length) {
        throw new Error("Those conversations moved while this was saving. Open the board again.");
      }

      await tx.message.createMany({
        data: moving.map((conversation) =>
          systemNote({
            conversationId: conversation.id,
            senderUserId: user.id,
            body: coverageHandOffNote({
              byName: user.name ?? "Staff",
              awayName: away.name,
              coverName: cover.name,
              returnsToName: returnsTo.get(conversation.id)?.name ?? null,
            }),
          }),
        ),
      });

      await readdressAssigneeNotificationsTx(tx, movingIds, cover.id);

      if (chained.length > 0) {
        // Guarded on the coverage this list was read from, like every other
        // pointer write here. An advisor whose own coverage ended in between
        // would otherwise be re-pointed at this cover with no `coveredSince`,
        // and the board offers to end a coverage the action then refuses -
        // a state only the database can undo.
        const rechained = await tx.user.updateMany({
          where: { id: { in: chained.map(({ id }) => id) }, coveredByUserId: awayUserId },
          data: { coveredByUserId: cover.id },
        });

        if (rechained.count !== chained.length) {
          throw new Error("Those conversations moved while this was saving. Open the board again.");
        }
      }
    }

    if (kind === "temporary") {
      // Written together: coveredSince is the instant the return rule measures
      // a reply against, so coverage with no start is coverage nobody can end
      // correctly.
      //
      // Written unguarded because this advisor's row has been locked since
      // before her threads were read, and the lock found her pointer empty. Two
      // posts for the same advisor - a double click, or two admins on the board
      // at once - no longer both reach here: the second waits at that lock and
      // is refused there, before it has moved anything.
      //
      // THE APPLICATION CLOCK, and do not "improve" this by reaching for the
      // database's. `coveredSince` is one end of a comparison whose other end is
      // `Message.createdAt`, and the two have to come from the SAME clock or the
      // return window compares two machines. That shared clock is this one:
      // `Message.createdAt` is `@default(now())`, which Prisma GENERATES AND
      // SENDS, so the column's `DEFAULT CURRENT_TIMESTAMP` never fires. A DDL
      // DEFAULT ONLY FIRES IF THE CLIENT OMITS THE COLUMN, and Prisma does not
      // omit it - so reading prisma/migrations and concluding that Postgres
      // stamps a message is exactly backwards.
      //
      // That conclusion was drawn once. A `SELECT NOW()` read stood here until
      // 2026-09-09; on a database whose session timezone was not UTC it put
      // `coveredSince` hours ahead of the cover's reply, the reply fell outside
      // `createdAt >= coveredSince`, and a thread she had answered went back to
      // the advisor anyway - the one outcome the return rule exists to prevent.
      //
      // Nothing here needs a test to hold it, because both ends now agree by
      // construction rather than by a guard: there is no second clock left for
      // this one to disagree with.
      await tx.user.update({
        where: { id: awayUserId },
        data: { coveredByUserId: cover.id, coveredSince: new Date() },
      });
    }

    // Two records, because they answer two different questions and the audit
    // log is indexed on (entity, entityId). The User row answers "who covered
    // whom, when, and how many threads moved"; the Conversation rows answer
    // "where did this thread go, and when" for one thread months later.
    //
    // `conversations` is her own threads only - the rest of what moved was hers
    // to hold rather than hers to hand over, and is accounted on the chained row
    // of whoever it goes back to. `movedInTotal` keeps the difference visible,
    // because a thread hand-routed to her from an advisor she does not cover
    // moves with the others and has no chained row of its own.
    const ownConversations = moving.filter(
      (conversation) =>
        conversation.coveredForUserId === null || conversation.coveredForUserId === awayUserId,
    ).length;

    await tx.auditLog.create({
      data: {
        userId: user.id,
        action: "coverage.start",
        entity: "User",
        entityId: awayUserId,
        metadata: {
          kind,
          coveringUserId: cover.id,
          conversations: ownConversations,
          movedInTotal: movingIds.length,
        },
      },
    });

    // An advisor whose cover has itself gone away gets her own start row, so her
    // account's trail names every person who has held her threads rather than
    // only the first. `chainedFrom` is what tells the two apart: the row on the
    // advisor actually going away carries none, and her `coveredSince` still
    // says when her coverage began rather than when this cover took over.
    //
    // Always temporary, whatever moved her threads on. Only temporary coverage
    // writes a mark, and a permanent hand-off leaves an already-marked thread
    // its mark, so her threads still come back to her.
    if (chained.length > 0) {
      await tx.auditLog.createMany({
        data: chained.map(({ id }) => ({
          userId: user.id,
          action: "coverage.start",
          entity: "User",
          entityId: id,
          metadata: {
            kind: "temporary",
            coveringUserId: cover.id,
            conversations: marked.get(id) ?? 0,
            chainedFrom: awayUserId,
          },
        })),
      });
    }

    if (movingIds.length > 0) {
      await tx.auditLog.createMany({
        data: moving.map((conversation) => ({
          userId: user.id,
          action: "conversation.coverageStart",
          entity: "Conversation",
          entityId: conversation.id,
          metadata: {
            kind: returnsTo.get(conversation.id) ? "temporary" : "permanent",
            from: awayUserId,
            to: cover.id,
          },
        })),
      });
    }
  });

  revalidatePath("/coverage");
  revalidatePath("/settings");
  revalidatePath("/inbox");
  revalidatePath("/command-center");
}

/**
 * Ends coverage, either way it can end.
 *
 * `return` is the advisor coming back. Everything the cover never answered goes
 * back to her; anything the cover has replied to since coverage began stays
 * with the cover until it closes, because handing a live exchange back is a
 * second change of voice on the same conversation - see coverageOutcome in
 * src/lib/coverage.ts, which is where that rule lives and is tested.
 *
 * `keep` is the trip that turned into a departure. The marks that said these
 * threads would go back are cleared, because now they will not, and nearly
 * everything stays where it is - but two kinds move to the cover: a thread
 * nobody is holding, and one sitting on the returning advisor's own account
 * after that account has been switched off. Both would otherwise be finalised
 * onto somebody who is not reading, which is what this ending must not do.
 *
 * Either ending can be refused, and for the same reason: no open thread may be
 * left with an account nobody can sign in as, because that recreates the exact
 * state coverage exists to end. The hand-back is refused while the returning
 * advisor's own account is switched off. Leaving them with the cover is refused
 * when any OTHER account a thread would be left with is - the cover herself, or
 * a colleague a manager routed a covered thread to, who was given it
 * deliberately and whose thread is not the cover's to inherit silently.
 * `coverageEndRefusal` and `coverageLandsOn` in src/lib/coverage.ts own both
 * halves, and the board asks them the same question this does, so a button it
 * offers is never one this turns into an error page.
 */
export async function endConversationCoverage(formData: FormData) {
  const user = await requireUser();
  const returningUserId = String(formData.get("userId") ?? "");
  const outcome = String(formData.get("outcome") ?? "");

  if (!returningUserId) {
    throw new Error("An advisor is required.");
  }

  if (outcome !== "return" && outcome !== "keep") {
    throw new Error("Coverage ends either by handing the conversations back or by leaving them.");
  }

  if (!canManageCoverage(user, returningUserId)) {
    throw new Error("Coverage access denied.");
  }

  // Leaving them with the cover is the same irreversible hand-off
  // startConversationCoverage guards as `permanent`: nothing records where the
  // threads came from afterwards. The board only offers it to an admin, and a
  // form posted from a stale tab is not a form this app rendered.
  if (outcome === "keep" && !canHandOffPermanently(user)) {
    throw new Error("Only an admin can hand conversations over for good.");
  }

  await prisma.$transaction(async (tx) => {
    // Alerts move here and the returning account is written last, while a
    // deactivation takes the two in the other order - see `announceAlertWritesTx`.
    await announceAlertWritesTx(tx);

    const returning = await tx.user.findUnique({
      where: { id: returningUserId },
      select: {
        id: true,
        name: true,
        active: true,
        coveredSince: true,
        coveredBy: { select: { id: true, name: true, active: true } },
      },
    });

    if (!returning) {
      throw new Error("That staff account no longer exists.");
    }

    if (!returning.coveredBy || !returning.coveredSince) {
      throw new Error("Those conversations are not covered.");
    }

    const cover = returning.coveredBy;

    // Every covered thread is locked before any of its alerts is touched, the
    // order updateConversation takes them in. Alerts move here on threads that
    // do not, so without this the two can each hold what the other waits for.
    await tx.$executeRaw`
      SELECT 1 FROM "Conversation" WHERE "coveredForUserId" = ${returningUserId} ORDER BY "id" FOR NO KEY UPDATE
    `;

    const covered = await tx.conversation.findMany({
      where: { coveredForUserId: returningUserId },
      select: {
        id: true,
        status: true,
        assignedUserId: true,
        assignedUser: { select: { id: true, name: true, active: true } },
        // The coverage window only, anchored on `coveredSince`, which is why
        // nothing may advance it once coverage has begun: only the cover now
        // holding a thread has her replies counted, and a later instant would
        // drop one she sent on it before it reached her, handing back a
        // conversation the customer has already heard her on. What these
        // messages mean is coverageDisposition's decision, not this query's, so
        // that rule stays in one testable place.
        messages: {
          where: { createdAt: { gte: returning.coveredSince } },
          select: { direction: true, senderUserId: true },
        },
      },
    });

    // Every account that would actually be left holding one of these threads if
    // the coverage were left with the cover, which `coverageEndRefusal` below
    // judges the ending by. Which account each thread lands on is
    // `coverageLandsOn`'s rule, written there and deliberately not restated
    // here.
    const landsOn = coverageLandsOn(
      cover,
      covered.map((conversation) => ({
        status: conversation.status,
        heldBy: conversation.assignedUser,
      })),
      returningUserId,
    );

    // The board renders this rule to decide whether either button is pressable,
    // and it is re-asked here because a form posted from a stale tab is not a
    // form this app rendered - and because any of those accounts may have been
    // switched off since the page was drawn.
    const endRefusal = coverageEndRefusal(outcome, returning, landsOn);

    if (endRefusal) {
      throw new Error(endRefusal);
    }

    // One decision per covered thread, taken once in src/lib/coverage.ts. This
    // action moves threads and writes records; it does not restate the
    // conditions, because the four holders a covered thread can have crossed
    // with the reply rule is not a set anybody re-derives correctly twice.
    const coverUserId = cover.id;
    const coverName = cover.name;
    const decided = covered.map((conversation) => ({
      ...conversation,
      disposition: coverageDisposition(outcome, returningUserId, coverUserId, conversation),
    }));

    const withDisposition = (disposition: CoverageDisposition) =>
      decided.filter((conversation) => conversation.disposition === disposition);

    const tally = coverageEndTally(decided.map((conversation) => conversation.disposition));

    const returned = withDisposition("returned");
    const returningIds = returned.map((conversation) => conversation.id);
    const toCover = withDisposition("toTheCover");
    const toCoverIds = toCover.map((conversation) => conversation.id);

    // Every move is scoped to the holder this transaction read the thread with,
    // the way the hand-off's is. A manager routing a covered thread to somebody
    // else between that read and this write made a decision, and an advisor
    // walking back in must not silently undo it - which is what matching on id
    // alone does, while the note and the audit row go on naming the holder the
    // thread was read from.
    const moveFromHolderRead = async (
      moves: ReadonlyArray<{ id: string; assignedUserId: string | null }>,
      to: string,
    ) => {
      const byHolder = new Map<string | null, string[]>();

      for (const conversation of moves) {
        byHolder.set(conversation.assignedUserId, [
          ...(byHolder.get(conversation.assignedUserId) ?? []),
          conversation.id,
        ]);
      }

      let movedCount = 0;

      for (const [assignedUserId, ids] of byHolder) {
        const { count } = await tx.conversation.updateMany({
          where: { id: { in: ids }, assignedUserId, ...openConversationWhere },
          // The mark is cleared with the move, never in a second update of the
          // same row - see the hand-off in startConversationCoverage.
          data: { assignedUserId: to, coveredForUserId: null },
        });

        movedCount += count;
      }

      if (movedCount !== moves.length) {
        throw new Error("Those conversations moved while this was saving. Open the board again.");
      }
    };

    if (returningIds.length > 0) {
      await moveFromHolderRead(returned, returningUserId);

      // The rows themselves, because who was holding one is a fact about the
      // thread rather than about the account: coverage chains, and a thread can
      // be routed on by hand mid-coverage, so the note has to name the holder it
      // actually came back from.
      await tx.message.createMany({
        data: returned.map((conversation) =>
          systemNote({
            conversationId: conversation.id,
            senderUserId: user.id,
            body: conversation.assignedUser
              ? `System: ${returning.name} is back, so this conversation returned to them from ${conversation.assignedUser.name}.`
              : `System: ${returning.name} is back, so this conversation returned to them.`,
          }),
        ),
      });
    }

    if (toCoverIds.length > 0) {
      // Nobody was holding these, and "leave them with the cover" is what was
      // pressed, so they go where the button says rather than out of coverage
      // owned by nobody - and only while nobody is still holding them.
      await moveFromHolderRead(toCover, coverUserId);

      await tx.message.createMany({
        data: toCover.map((conversation) =>
          systemNote({
            conversationId: conversation.id,
            senderUserId: user.id,
            body: conversation.assignedUser
              ? `System: ${returning.name}'s conversations were left with ${coverName}, and this one was back on that switched-off account, so it went to ${coverName} too.`
              : `System: ${returning.name}'s conversations were left with ${coverName}, and this one had no assignee, so it went to ${coverName} too.`,
          }),
        ),
      });
    }

    // Exactly the threads this action gave an owner. "Nobody is holding this"
    // has stopped being true for them, and an alert about a fact that has
    // stopped being true is withdrawn - the same thing updateConversation does
    // when an assignment lands there.
    await resolveConversationNotificationsTx(tx, [...returningIds, ...toCoverIds], [
      NotificationType.UNASSIGNED_CONVERSATION,
    ]);

    // Every covered thread's alerts, addressed to whoever holds it now this
    // ending has run. Which threads go to whom is `coverageAlertPlan`'s decision
    // and nothing here re-derives any part of it: three separate calls, each
    // with its own idea of which threads it covered, is how a thread routed on
    // to a third person came to fall between them and keep its alerts addressed
    // to the cover. Grouped because these threads do not share a holder.
    for (const { holderId, conversationIds } of coverageAlertPlan(
      decided,
      returningUserId,
      coverUserId,
    )) {
      await readdressAssigneeNotificationsTx(tx, conversationIds, holderId);
    }

    // Every covered thread loses its mark, whichever way this ended: one that
    // moved lost it with the move, and the rest are now wherever they have got to.
    await tx.conversation.updateMany({
      where: { coveredForUserId: returningUserId },
      data: { coveredForUserId: null },
    });

    // Guarded on the coverage this transaction actually read, for the reason
    // the start is: two ends posted at once would both pass the check above,
    // and the second would write a `coverage.end` row recording that nothing
    // moved - a row that is not wrong about any single thread but lies about
    // what happened, which is the hardest kind to unpick months later.
    const ended = await tx.user.updateMany({
      where: { id: returningUserId, coveredByUserId: cover.id },
      data: { coveredByUserId: null, coveredSince: null },
    });

    if (ended.count === 0) {
      throw new Error("That coverage has already been ended.");
    }

    await tx.auditLog.create({
      data: {
        userId: user.id,
        action: "coverage.end",
        entity: "User",
        entityId: returningUserId,
        metadata: {
          outcome,
          coveringUserId: returning.coveredBy.id,
          coveredSince: returning.coveredSince.toISOString(),
          // One bucket per thread, from the decision already made about it -
          // `notReturned` counts the threads that stayed rather than being what
          // is left over when the others are taken away.
          ...tally,
        },
      },
    });

    const auditActions: Record<CoverageDisposition, string> = {
      returned: "conversation.coverageReturned",
      alreadyHers: "conversation.coverageAlreadyBack",
      toTheCover: "conversation.coverageNotReturned",
      closed: "conversation.coverageNotReturned",
      staysPut: "conversation.coverageNotReturned",
    };

    const moved = (disposition: CoverageDisposition) =>
      disposition === "returned" || disposition === "toTheCover";

    if (decided.length > 0) {
      await tx.auditLog.createMany({
        data: decided.map((conversation) => ({
          userId: user.id,
          action: auditActions[conversation.disposition],
          entity: "Conversation",
          entityId: conversation.id,
          metadata: {
            coveredFor: returningUserId,
            // Who holds the thread once this action is done, on every row and
            // whichever way it got there, so the field means one thing wherever
            // it is read. `null` reads as nobody holds it, which only a thread
            // nothing moved can now be: the assignee picker has an explicit
            // unassigned option, and deleting a staff account nulls the
            // assignment on everything they held. Where the thread did move,
            // `movedFrom` carries the account it came off, so the hop can be
            // reconstructed without either value standing in for the other.
            heldBy: coverageHolder(
              conversation.disposition,
              returningUserId,
              coverUserId,
              conversation.assignedUserId,
            ),
            ...(moved(conversation.disposition)
              ? { movedFrom: conversation.assignedUserId }
              : {}),
          },
        })),
      });
    }
  });

  revalidatePath("/coverage");
  revalidatePath("/settings");
  revalidatePath("/inbox");
  revalidatePath("/command-center");
}

/**
 * Switches a staff account off or back on.
 *
 * Off takes the account's alerts with it, in one transaction: the ones that
 * still need somebody go to the active managers and the rest are closed
 * (`handOnAlertsTx`). If that cannot be written the account stays on, and the
 * admin reads why on the row she pressed. The conversations and follow-ups stay
 * where they are - Settings names them and points at Coverage.
 *
 * On brings back access and nothing else. The alerts that moved stay with the
 * managers; the ones derived from work this account still holds are raised for
 * it again by the next Command Center load, as they are for anybody.
 */
export async function updateStaffUserStatus(
  _previous: StaffStatusResult | null,
  formData: FormData,
): Promise<StaffStatusResult> {
  const user = await requireUser();
  requireAdmin(user);

  const targetUserId = String(formData.get("userId") ?? "");
  const active = String(formData.get("active") ?? "") === "true";

  if (!targetUserId) {
    throw new Error("User is required.");
  }

  if (targetUserId === user.id && !active) {
    throw new Error("You cannot deactivate your own account.");
  }

  // Both branches report how many rows actually moved, because an audit log that
  // records something that did not happen misleads whoever reads it back while
  // reconstructing an incident - which is the only reason the table exists.
  try {
    await prisma.$transaction(async (tx) => {
      let changed: number;
      let alerts: Awaited<ReturnType<typeof handOnAlertsTx>> | undefined;

      if (active) {
        // Reactivating leaves the cutoff alone: the sessions the person had when
        // they were switched off must stay dead, so coming back means signing in.
        const { count } = await tx.user.updateMany({
          where: { id: targetUserId, active: false },
          data: { active: true },
        });

        changed = count;
      } else {
        // First, before anything is read or locked - see the helper.
        await stopAlertWritesTx(tx);

        // Asked again now that deactivations run one at a time. Two admins
        // switching each other off at the same moment both passed the check
        // above, and between them would leave nobody to take the alerts, or to
        // sign in and undo it. With this, whoever presses Deactivate is always
        // an active manager for the alerts to go to.
        await tx.user.findFirstOrThrow({ where: { id: user.id, ...managerWhere }, select: { id: true } });

        // Deactivating stamps the cutoff every session is measured against, which is
        // also the "Access ended" time Settings shows.
        //
        // `active = true` in the WHERE makes only the real transition stamp it: two
        // admins with the screen open, or one stale tab submitted five minutes late,
        // would otherwise overwrite the cutoff with a later time and move the one
        // number this record exists to make trustworthy. A second press on an
        // already-inactive account matches no rows and changes nothing.
        //
        // The clock reading comes from the database inside the statement, not from
        // JavaScript before it, so it is taken once the row lock is held. A value
        // picked out here could be older than one picked by a request that commits
        // first, which is how "access ended 2:03, last request 2:04" gets written.
        // See recordLastSeen in src/lib/session.ts for the other half of the pair.
        changed = await tx.$executeRaw`
          UPDATE "User"
          SET "active" = false,
              "accessEndedAt" = (clock_timestamp() AT TIME ZONE 'UTC'),
              "updatedAt" = (clock_timestamp() AT TIME ZONE 'UTC')
          WHERE "id" = ${targetUserId} AND "active" = true
        `;

        if (changed > 0) {
          alerts = await handOnAlertsTx(tx, targetUserId);
        }
      }

      if (changed > 0) {
        await tx.auditLog.create({
          data: {
            userId: user.id,
            action: "user.updateStatus",
            entity: "User",
            entityId: targetUserId,
            metadata: { active, ...(alerts ? { alerts } : {}) },
          },
        });
      }
    }, stopAlertWritesTimeout);
  } catch (error) {
    // The code only: a refused row can quote a customer.
    console.error(`A staff account's status could not be changed. userId=${targetUserId} code=${databaseErrorCode(error)}`);

    return {
      ok: false,
      message: active
        ? "That did not save. The account is still inactive. Try again."
        : "That did not save. The account is still active and its alerts have not moved. Try again.",
    };
  }

  revalidatePath("/settings");
  revalidatePath("/command-center");

  return { ok: true };
}

export async function resetStaffPassword(formData: FormData) {
  const user = await requireUser();
  requireAdmin(user);

  const targetUserId = String(formData.get("userId") ?? "");
  const password = String(formData.get("password") ?? "").trim();

  if (!targetUserId || password.length < 8) {
    throw new Error("A password of at least 8 characters is required.");
  }

  const passwordHash = await hash(password, 12);

  // The new hash alone only changes what the person types at the sign-in form.
  // Every session already signed in on the account keeps working for the rest
  // of its 30-day life, on every device - so a reset prompted by a shared or
  // stolen password left whoever held it carrying straight on, which is the one
  // thing a reset exists to stop.
  //
  // Stamping the same cutoff deactivation uses, without touching `active`, ends
  // those sessions wherever they turn up while leaving the account fully usable:
  // the person signs in once with the new password and carries on. Settings
  // shows the access record only for inactive accounts, so this does not put an
  // "Access ended" line against someone who is working normally.
  //
  // The guard on the cutoff is in the SET, not the WHERE. On a live account
  // every reset has to move it - including a second one a minute later, whose
  // whole job is the sessions minted since the first - so guarding the WHERE
  // would be wrong, and it would also stop the new hash reaching a deactivated
  // account, which is a reasonable thing to write before reactivating someone.
  // But on an account that is already inactive the cutoff is the deactivation
  // record Settings renders as "Access ended", and moving it would overwrite the
  // moment the person actually lost access with an unrelated later time. Nothing
  // is lost by leaving it alone: resolveAccount refuses an inactive account
  // before the cutoff is ever consulted, and authorize will not mint a session
  // for one either. This is the same falsification the deactivation branch
  // guarded when it stopped a repeat Deactivate restamping the cutoff, arriving
  // through a second door.
  //
  // The clock reading comes from the database inside the statement rather than
  // from JavaScript before it, for the reason recordLastSeen in
  // src/lib/session.ts spells out.
  const changed = await prisma.$executeRaw`
    UPDATE "User"
    SET "passwordHash" = ${passwordHash},
        "accessEndedAt" = CASE WHEN "active" THEN (clock_timestamp() AT TIME ZONE 'UTC') ELSE "accessEndedAt" END,
        "updatedAt" = (clock_timestamp() AT TIME ZONE 'UTC')
    WHERE "id" = ${targetUserId}
  `;

  // prisma.user.update used to raise on a missing row. Raw SQL reports zero
  // instead, and an admin who is told nothing must not conclude they have just
  // reset a password they did not.
  if (changed === 0) {
    throw new Error("That staff account no longer exists.");
  }

  await prisma.auditLog.create({
    data: {
      userId: user.id,
      action: "user.resetPassword",
      entity: "User",
      entityId: targetUserId,
    },
  });

  revalidatePath("/settings");

  // Nothing stops an admin resetting their own password, and the cutoff above
  // ends the session they pressed the button with. That is correct - a reset
  // that skipped the resetter would be a reset that does not do what it says -
  // but it must not read as a fault. Without this they would land on a bare
  // login page on their next click, having just been signed out by their own
  // successful action with nothing on screen connecting the two.
  //
  // Their other devices, and anyone else whose password is reset, still get the
  // plain login page: the session is refused by the cutoff, and the cutoff does
  // not record why it was stamped. Only the request that performed the reset
  // knows, so only it can say so.
  if (targetUserId === user.id) {
    redirect(`/login?reason=${PASSWORD_CHANGED_REASON}`);
  }
}

export async function updateDealershipSettings(formData: FormData) {
  const user = await requireUser();
  requireAdmin(user);

  const dealershipName = String(formData.get("dealershipName") ?? "").trim();
  const salesPhone = String(formData.get("salesPhone") ?? "").trim();
  const servicePhone = String(formData.get("servicePhone") ?? "").trim();
  const partsPhone = String(formData.get("partsPhone") ?? "").trim();
  const websiteUrl = String(formData.get("websiteUrl") ?? "").trim();

  if (!dealershipName) {
    throw new Error("Dealership name is required.");
  }

  await prisma.dealershipSettings.upsert({
    where: { id: "default" },
    update: {
      dealershipName,
      salesPhone: salesPhone || null,
      servicePhone: servicePhone || null,
      partsPhone: partsPhone || null,
      websiteUrl: websiteUrl || null,
    },
    create: {
      id: "default",
      dealershipName,
      salesPhone: salesPhone || null,
      servicePhone: servicePhone || null,
      partsPhone: partsPhone || null,
      websiteUrl: websiteUrl || null,
    },
  });

  await prisma.auditLog.create({
    data: {
      userId: user.id,
      action: "dealershipSettings.update",
      entity: "DealershipSettings",
      entityId: "default",
      metadata: { dealershipName, salesPhone, servicePhone, partsPhone, websiteUrl },
    },
  });

  revalidatePath("/settings");
  revalidatePath("/inbox");
}

/**
 * Runs the ambient AI pass on demand, from the inbox.
 *
 * The pass normally runs on a schedule, before staff arrive. This is the same
 * pass with a button on it, so the work is visible rather than magic: it briefs
 * every conversation with new activity since its last brief, and skips the rest.
 *
 * Returns a plain-language result so the button reports what it actually did,
 * including doing nothing and failing.
 */
export async function runAiBriefPass(): Promise<string> {
  const user = await requireUser();

  let maxBriefs: number | undefined;
  let beforeBrief: ((conversationId: string) => Promise<void>) | undefined;

  if (user.isDemo) {
    // The day's allowance first: once it is spent, waiting an hour changes
    // nothing, so the visitor is told when new briefs actually resume.
    const daily = await remainingDemoAiCallsToday();

    if (daily.remaining <= 0) {
      return DEMO_DAILY_CAP_MESSAGE;
    }

    const { remaining } = await remainingDemoBriefQuota(user.id);

    if (remaining <= 0) {
      return "Demo limit reached: the shared demo writes a few new briefs an hour. Try again later.";
    }

    // Every bound applies: the per-run ceiling still holds for the demo account,
    // and the hourly and daily allowances only tighten it further.
    maxBriefs = Math.min(remaining, daily.remaining, maxBriefsPerPass());
    beforeBrief = (conversationId) => recordDemoAiCall({ source: "run_pass", userId: user.id, conversationId });
  }

  const heldBackPhone = heldBackBriefPhone(user, (await cookies()).get(DEMO_BRIEF_COOKIE)?.value);

  // Scoped to what this user can see: an advisor's button should not spend
  // briefs on the sales lane she cannot open.
  const result = await runAmbientBriefPass({
    userId: user.id,
    maxBriefs,
    scope: withoutHeldBack(scopedConversationWhere(user), heldBackPhone),
    beforeBrief,
  });

  revalidatePath("/inbox");
  revalidatePath("/command-center");

  if (result.status === "not_configured") {
    return "AI is not configured, so nothing was briefed.";
  }

  if (result.eligible === 0) {
    return heldBackPhone === null
      ? "Nothing to brief. Every conversation already has a brief newer than its last message."
      : "Nothing else to brief. To watch a brief being written, open the second conversation and press Generate brief.";
  }

  // One shape for every outcome, so no branch can report a run by the part of it
  // that went well. A reader can tell a provider outage from a budget stop:
  // failed conversations were attempted, deferred ones never were.
  const outcome = [
    `${result.briefed} briefed`,
    result.failed > 0 ? `${result.failed} failed` : null,
    result.deferred > 0 ? `${result.deferred} left for the next pass` : null,
  ]
    .filter(Boolean)
    .join(", ");

  return `AI pass over ${result.eligible} conversation${result.eligible === 1 ? "" : "s"}: ${outcome}.`;
}
