/**
 * A text that may be a stop request in other words, from the moment it is
 * stored until a person answers it.
 *
 * The question is never stored. It is read, every time, from the customer's
 * texts, their consent ledger and the answers staff gave (`openStopReview` in
 * `src/lib/consent.ts`), so the block in the send gate holds whether or not the
 * alert about it could be written. The alert is derived from the same reading
 * by `syncConsentReviewAlert`, which is the only thing that raises or withdraws
 * one: run it again after a failure and the rail catches up.
 *
 * Opting a customer out or recording consent is a `ConsentEvent`. "Not a stop
 * request" is not an act of the customer's, so it is an `AuditLog` row naming
 * the text and who read it. The text itself is an act of theirs: once a person
 * has read it as ordinary, it counts as texting first when nothing else is on
 * record (`countsAsTextingFirst`).
 */
import {
  ConsentEventKind,
  ConsentMethod,
  MessageDirection,
  NotificationStatus,
  NotificationType,
  Prisma,
  SmsConsentStatus,
} from "@/generated/prisma/client";
import {
  type ConsentState,
  type InboundTextFacts,
  REVIEW_HINTS,
  classifyConsentReply,
  consentMethodRules,
  consentState,
  openStopReview,
  reviewAnsweringMethods,
  unansweredStopRequests,
} from "@/lib/consent";
import { lockCustomerConsent, recordConsentEvent } from "@/lib/consent-ledger";
import {
  CONSENT_CHANGED,
  CONSENT_FUTURE_DATE,
  type ConsentRecordOption,
  type ConsentRecordResult,
  type ReviewAnswer,
  consentRecordOptions,
  previewConsentRecord,
} from "@/lib/consent-record";
import { canAccessConversation } from "@/lib/conversation-access";
import type { AppUser } from "@/lib/data";
import { REVIEW_ESCALATES_AFTER_MS, quotedCustomerText, reviewSubjectPriority } from "@/lib/notification-facts";
import {
  announceAlertWritesTx,
  logAlertNotSaved,
  managerWhere,
  notifyAssigneeTx,
  notifyManagersTx,
} from "@/lib/notifications";
import { prisma } from "@/lib/prisma";

/** The `AuditLog` action that marks one text, named by `entityId`, as not a stop request. */
export const NOT_A_STOP_ACTION = "consent.review.not_a_stop";
const NOT_A_STOP_ENTITY = "Message";

type ReviewText = InboundTextFacts & { conversationId: string; mediaUrl: string | null };

/**
 * Where a customer's consent stands, which of their possible stop requests
 * nobody has answered (`asked`), and which of those are open questions (`open`),
 * newest first. The two differ only for a customer who has opted out: nothing is
 * open, but a consent dated before what they asked would leave it blocking.
 */
export async function readConsentRecord(
  db: Prisma.TransactionClient,
  customerId: string,
): Promise<{ consent: ConsentState; asked: ReviewText[]; open: ReviewText[] }> {
  const events = await db.consentEvent.findMany({
    where: { customerId },
    select: {
      id: true,
      channel: true,
      kind: true,
      method: true,
      messageId: true,
      occurredAt: true,
      createdAt: true,
    },
  });
  const consent = consentState(events);
  const answeredUpTo = events
    .filter((event) => consentMethodRules[event.method].answersReview)
    .reduce<Date | null>((latest, event) => (!latest || event.occurredAt > latest ? event.occurredAt : latest), null);
  const texts = await db.message.findMany({
    where: {
      direction: MessageDirection.INBOUND,
      conversation: { customerId },
      ...(answeredUpTo ? { createdAt: { gte: answeredUpTo } } : {}),
    },
    select: { id: true, body: true, mediaUrl: true, createdAt: true, conversationId: true },
  });
  const candidates = unansweredStopRequests(events, texts, new Set());

  if (candidates.length === 0) {
    return { consent, asked: [], open: [] };
  }

  const dismissed = await db.auditLog.findMany({
    where: { action: NOT_A_STOP_ACTION, entity: NOT_A_STOP_ENTITY, entityId: { in: candidates.map((text) => text.id) } },
    select: { entityId: true },
  });

  const answered = new Set(dismissed.map((row) => row.entityId));

  return {
    consent,
    asked: unansweredStopRequests(events, candidates, answered),
    open: openStopReview(events, candidates, answered),
  };
}

/**
 * Whether "Not a stop request" on the open question makes that text the
 * customer texting first: nothing is on their consent record, and no other text
 * of theirs is still waiting for an answer.
 */
function countsAsTextingFirst({ consent, open }: Awaited<ReturnType<typeof readConsentRecord>>) {
  return consent.event === null && open.length === 1;
}

/**
 * Every customer with an open question, in one statement.
 *
 * The query leaves out what plainly cannot be one - a text with none of the
 * review words in it, or one already answered - and `classifyConsentReply`
 * decides the rest, so the phrase rule stays in one place. A text outside plain
 * ASCII is always read, because an invisible character can split a word.
 */
export async function customersWithOpenReview(): Promise<Set<string>> {
  const rows = await prisma.$queryRaw<Array<{ customerId: string; body: string }>>(Prisma.sql`
    SELECT thread."customerId", text."body"
    FROM "Message" AS text
    JOIN "Conversation" AS thread ON thread."id" = text."conversationId"
    JOIN "Customer" AS customer ON customer."id" = thread."customerId"
    WHERE text."direction"::text = ${MessageDirection.INBOUND}
      AND customer."smsConsent"::text <> ${SmsConsentStatus.REVOKED}
      AND (
        text."body" ILIKE ANY(${REVIEW_HINTS.map((word) => `%${word}%`)}::text[])
        OR octet_length(text."body") <> char_length(text."body")
      )
      AND NOT EXISTS (
        SELECT 1 FROM "ConsentEvent" AS answer
        WHERE answer."customerId" = thread."customerId"
          AND answer."method"::text = ANY(${reviewAnsweringMethods}::text[])
          AND (answer."occurredAt" > text."createdAt" OR answer."messageId" = text."id")
      )
      AND NOT EXISTS (
        SELECT 1 FROM "AuditLog" AS dismissed
        WHERE dismissed."entity" = ${NOT_A_STOP_ENTITY}
          AND dismissed."entityId" = text."id"
          AND dismissed."action" = ${NOT_A_STOP_ACTION}
      )
  `);

  return new Set(rows.filter((row) => classifyConsentReply(row.body) === "REVIEW").map((row) => row.customerId));
}

/**
 * Makes the alert say what the record says: one standing alert quoting the
 * newest open question, addressed to whoever holds its thread, or to the
 * managers when nobody active does; none once every question is answered.
 *
 * Never throws. The text or the answer it follows has already committed, so an
 * alert that cannot be written is logged by its code and put right by the next
 * Command Center load (`syncConsentReviewAlerts`).
 *
 * The customer's row is locked before the record is read, so an answer landing
 * at the same moment is either read here or finds this alert; then the
 * customer's threads, then the alerts' rows, which is the order every other
 * writer of an alert takes. `announceAlertWritesTx` says why it comes first.
 */
export async function syncConsentReviewAlert(customerId: string) {
  let conversationId = "unknown";

  try {
    await prisma.$transaction(async (tx) => {
      await announceAlertWritesTx(tx);
      await lockCustomerConsent(tx, customerId);
      const { open } = await readConsentRecord(tx, customerId);
      const newest = open.at(0);
      const oldest = open.at(-1);
      conversationId = newest?.conversationId ?? conversationId;

      await tx.$executeRaw`
        SELECT 1 FROM "Conversation" WHERE "customerId" = ${customerId} ORDER BY "id" FOR NO KEY UPDATE
      `;
      const thread = newest
        ? await tx.conversation.findUniqueOrThrow({
            where: { id: newest.conversationId },
            include: { customer: { select: { name: true } }, assignedUser: { select: { id: true, active: true } } },
          })
        : null;
      const holderId = thread?.assignedUser?.active ? thread.assignedUser.id : null;
      const standing = {
        type: NotificationType.CONSENT_REVIEW,
        status: { not: NotificationStatus.RESOLVED },
        conversation: { customerId },
      };
      // About an older text, filed under a department the thread has since
      // left, or held by somebody who is not told about it now.
      const outOfDate: Prisma.NotificationWhereInput[] = [
        { messageId: null },
        { messageId: { not: newest?.id } },
        { department: null },
        { department: { not: thread?.department } },
        holderId
          ? { recipientUserId: { not: holderId } }
          : { recipientUser: { isNot: managerWhere } },
      ];
      await tx.notification.updateMany({
        where: newest ? { ...standing, OR: outOfDate } : standing,
        data: { status: NotificationStatus.RESOLVED, resolvedAt: new Date() },
      });

      if (!newest || !oldest || !thread) {
        return;
      }

      const alert = {
        type: NotificationType.CONSENT_REVIEW,
        title: "Possible stop request",
        ...quotedCustomerText(thread.customer.name, newest),
        conversationId: thread.id,
        department: thread.department,
        subjectPriority: reviewSubjectPriority(thread.priority, oldest.createdAt, new Date()),
        dueAt: new Date(oldest.createdAt.getTime() + REVIEW_ESCALATES_AFTER_MS),
      };

      if (holderId) {
        await notifyAssigneeTx(tx, { ...alert, recipientUserId: holderId });
      } else {
        await notifyManagersTx(tx, alert);
      }
    });
  } catch (error) {
    logAlertNotSaved(NotificationType.CONSENT_REVIEW, conversationId, error);
  }
}

/**
 * The same for every customer with an open question or a standing alert, on
 * each Command Center load: it raises an alert that was lost, ranks one nobody
 * has answered higher, and withdraws one that has been answered.
 */
export async function syncConsentReviewAlerts() {
  try {
    const alerted = await prisma.conversation.findMany({
      where: {
        notifications: { some: { type: NotificationType.CONSENT_REVIEW, status: { not: NotificationStatus.RESOLVED } } },
      },
      select: { customerId: true },
    });

    // One at a time: each takes a connection for its transaction.
    for (const customerId of new Set([...(await customersWithOpenReview()), ...alerted.map((row) => row.customerId)])) {
      await syncConsentReviewAlert(customerId);
    }
  } catch (error) {
    logAlertNotSaved(NotificationType.CONSENT_REVIEW, "unknown", error);
  }
}

/** An open question as the customer card shows it. */
export type StopReview = {
  messageId: string;
  askedAt: Date;
  /** What they wrote, or null when it is on a thread this reader may not open. */
  quote: string | null;
  /** The department holding that thread. */
  department: string;
  /** How many more texts are waiting for an answer after this one. */
  others: number;
  /** Whether "Not a stop request" records this text as the customer texting first. */
  countsAsTextingFirst: boolean;
};

/** The newest possible stop request nobody has answered, open or behind an opt-out. */
export type LatestStopRequest = { messageId: string; askedAt: Date };

/**
 * The newest open question, as this reader may see it. The block is the
 * customer's, so it follows her onto a thread she can open even when the text
 * is on one she cannot; its words do not.
 *
 * `latestRequest` is what the card's preview compares a date with, and unlike
 * the question it is there for a customer who has opted out.
 */
export async function stopReviewFor(
  user: AppUser,
  customerId: string,
): Promise<{ review: StopReview | null; latestRequest: LatestStopRequest | null }> {
  try {
    const record = await readConsentRecord(prisma, customerId);
    const { asked, open } = record;
    const latestRequest = asked.length > 0 ? { messageId: asked[0].id, askedAt: asked[0].createdAt } : null;

    if (open.length === 0) {
      return { review: null, latestRequest };
    }

    const thread = await prisma.conversation.findUniqueOrThrow({
      where: { id: open[0].conversationId },
      select: { assignedUserId: true, department: true },
    });

    return {
      review: {
        messageId: open[0].id,
        askedAt: open[0].createdAt,
        quote: canAccessConversation(user, thread) ? open[0].body : null,
        department: thread.department,
        others: open.length - 1,
        countsAsTextingFirst: countsAsTextingFirst(record),
      },
      latestRequest,
    };
  } catch (error) {
    // The composer fails closed by itself (`previewSendBlock`), so the page can still open.
    console.error("The customer card could not read whether a stop request is waiting.", { customerId, error });
    return { review: null, latestRequest: null };
  }
}

async function databaseNow(tx: Prisma.TransactionClient) {
  const [{ now }] = await tx.$queryRaw<Array<{ now: Date }>>`SELECT clock_timestamp() AS "now"`;

  return now;
}

async function auditRecord(
  tx: Prisma.TransactionClient,
  entry: { userId: string; customerId: string; eventId: string; method: ConsentMethod; kind: ConsentEventKind },
) {
  await tx.auditLog.create({
    data: {
      userId: entry.userId,
      action: "consent.record",
      entity: "Customer",
      entityId: entry.customerId,
      metadata: { eventId: entry.eventId, method: entry.method, kind: entry.kind },
    },
  });
}

/** How far a browser's clock may run ahead of the database's before a date reads as the future. */
const CLOCK_SKEW_MS = 5 * 60 * 1000;

/**
 * What a staff member records from the customer card: consent given in person
 * or on a form, a stop request made any other way, or a correction.
 *
 * Decided under the customer's lock, against the record as it stands now. She
 * read what the record would do before pressing Save, so if the record has
 * changed since - a STOP arrived, or a text that may be one - a grant is
 * refused and she reads it again, rather than undoing something she never saw.
 * A stop request is never held up that way.
 */
export async function recordStaffConsent(input: {
  userId: string;
  customerId: string;
  option: ConsentRecordOption;
  evidence: string;
  /** When the customer said or signed it; null for just now. */
  happenedAt: Date | null;
  /** The consent event and the newest unanswered possible stop request on her screen, or null. */
  seen: { eventId: string | null; reviewId: string | null };
  acknowledged: boolean;
}): Promise<ConsentRecordResult> {
  const { kind, method } = consentRecordOptions[input.option];

  const result = await prisma.$transaction(async (tx): Promise<ConsentRecordResult> => {
    await lockCustomerConsent(tx, input.customerId);
    const now = await databaseNow(tx);
    const { consent, asked } = await readConsentRecord(tx, input.customerId);

    if (input.happenedAt && input.happenedAt.getTime() > now.getTime() + CLOCK_SKEW_MS) {
      return { ok: false, message: CONSENT_FUTURE_DATE };
    }

    if (
      kind === ConsentEventKind.GRANTED &&
      ((consent.event?.id ?? null) !== input.seen.eventId || (asked.at(0)?.id ?? null) !== input.seen.reviewId)
    ) {
      return { ok: false, message: CONSENT_CHANGED };
    }

    const occurredAt = input.happenedAt && input.happenedAt < now ? input.happenedAt : now;
    const preview = previewConsentRecord({
      option: input.option,
      happenedAt: occurredAt,
      status: consent.status,
      since: consent.since,
      reviewAskedAt: asked.at(0)?.createdAt ?? null,
    });

    if (preview.refusal) {
      return { ok: false, message: preview.refusal };
    }

    if (preview.acknowledge && !input.acknowledged) {
      return { ok: false, message: preview.acknowledge.missing };
    }

    const { event } = await recordConsentEvent(tx, {
      customerId: input.customerId,
      kind,
      method,
      occurredAt,
      recordedByUserId: input.userId,
      evidence: input.evidence,
    });
    await auditRecord(tx, { userId: input.userId, customerId: input.customerId, eventId: event.id, method, kind });

    return { ok: true };
  });

  await syncConsentReviewAlert(input.customerId);

  return result;
}

/**
 * A person's answer to one possible stop request.
 *
 * "Opt out" records the customer's own text as the evidence, dated when they
 * sent it, unless something since would then outrank it - a customer who texted
 * first after asking to stop - in which case it is dated now, because she is
 * saying they are opted out now.
 *
 * "Not a stop request" answers this text only and says who read it. When
 * nothing else is on the customer's record it also records that text as them
 * texting first, dated when they sent it, so a STOP since then outranks it. A
 * question already answered is left as it was.
 */
export async function answerStopReview(input: {
  userId: string;
  customerId: string;
  messageId: string;
  answer: ReviewAnswer;
}): Promise<ConsentRecordResult> {
  const result = await prisma.$transaction(async (tx): Promise<ConsentRecordResult> => {
    await lockCustomerConsent(tx, input.customerId);
    const record = await readConsentRecord(tx, input.customerId);
    const { consent, open } = record;
    const text = open.find((candidate) => candidate.id === input.messageId);

    if (!text) {
      return { ok: false, message: CONSENT_CHANGED };
    }

    if (input.answer === "NOT_A_STOP") {
      await tx.auditLog.create({
        data: {
          userId: input.userId,
          action: NOT_A_STOP_ACTION,
          entity: NOT_A_STOP_ENTITY,
          entityId: text.id,
          metadata: { customerId: input.customerId, conversationId: text.conversationId },
        },
      });

      if (countsAsTextingFirst(record)) {
        await recordConsentEvent(tx, {
          customerId: input.customerId,
          kind: ConsentEventKind.GRANTED,
          method: ConsentMethod.CUSTOMER_TEXTED_FIRST,
          messageId: text.id,
          occurredAt: text.createdAt,
        });
      }

      return { ok: true };
    }

    const outranked = consent.since !== null && consent.since >= text.createdAt;
    const { event } = await recordConsentEvent(tx, {
      customerId: input.customerId,
      kind: ConsentEventKind.REVOKED,
      method: ConsentMethod.STAFF_RECORDED_REQUEST,
      messageId: text.id,
      occurredAt: outranked ? await databaseNow(tx) : text.createdAt,
      recordedByUserId: input.userId,
      evidence: `They texted: ${text.body}`,
    });
    await auditRecord(tx, {
      userId: input.userId,
      customerId: input.customerId,
      eventId: event.id,
      method: ConsentMethod.STAFF_RECORDED_REQUEST,
      kind: ConsentEventKind.REVOKED,
    });

    return { ok: true };
  });

  await syncConsentReviewAlert(input.customerId);

  return result;
}
