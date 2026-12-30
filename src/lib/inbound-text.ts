import {
  ConversationStatus,
  DeliveryStatus,
  Department,
  MessageDirection,
  MessageKind,
  NotificationType,
  PreferredContactMethod,
  type Prisma,
} from "@/generated/prisma/client";
import { type OptOutType, classifyConsentReply, inboundConsentEffect } from "@/lib/consent";
import { lockedConsentStatus, recordConsentEvent } from "@/lib/consent-ledger";
import { syncConsentReviewAlert } from "@/lib/consent-review";
import { placeholderCustomerName } from "@/lib/customer-identity";
import { quotedCustomerText } from "@/lib/notification-facts";
import { announceAlertWritesTx, logAlertNotSaved, notifyAssigneeTx, notifyManagersTx } from "@/lib/notifications";
import { prisma } from "@/lib/prisma";
import { attendedSinceInbound } from "@/lib/sla";

export type InboundText = {
  /** E.164, already normalised. */
  from: string;
  body: string;
  twilioSid: string;
  mediaUrl: string | null;
  numMedia: number;
  /** Twilio's own reading of the text, which it sends only with Advanced Opt-Out on. */
  optOutType?: OptOutType | null;
};

/** Exists only for the race test in tests/consent-cache.test.ts; the webhook never passes it. */
export type InboundTextPause = (point: "before-consent-lock" | "after-consent-lock") => Promise<void>;

/**
 * Everything one inbound text writes, in the caller's transaction: the customer
 * if Attend has not met them, the thread, the text, and what it says about
 * consent. The alert is `raiseInboundTextAlert`, once this has committed.
 *
 * Two texts from one customer are handled one after the other, in the order
 * they take the customer's row lock, and that same order has to decide both
 * what each text means and how the ledger orders the events. So the lock is
 * taken before anything is written, the status is read under it, and the
 * text's own time - which is the consent event's `occurredAt` - is read from
 * the database clock under it too. Classified against a status read before the
 * lock, or dated by a clock read before it, an ordinary text racing a STOP
 * could be recorded as texting first and outrank the STOP; owner decision 4
 * says an ordinary text after STOP never restores consent.
 */
export async function recordInboundText(tx: Prisma.TransactionClient, input: InboundText, pause?: InboundTextPause) {
  // Insert-if-absent, decided by the database: Prisma's `upsert` looks first,
  // so of two first texts from one number the second was refused and lost.
  await tx.customer.createMany({
    data: [
      {
        // Shared with the profile card, which offers to replace exactly this
        // name and nothing else.
        name: placeholderCustomerName(input.from),
        phone: input.from,
        preferredContactMethod: PreferredContactMethod.SMS,
      },
    ],
    skipDuplicates: true,
  });
  const customer = await tx.customer.findUniqueOrThrow({ where: { phone: input.from } });

  await pause?.("before-consent-lock");
  const consentBefore = await lockedConsentStatus(tx, customer.id);
  await pause?.("after-consent-lock");

  const [{ receivedAt }] = await tx.$queryRaw<Array<{ receivedAt: Date }>>`SELECT clock_timestamp() AS "receivedAt"`;

  const conversation =
    (await tx.conversation.findFirst({
      where: {
        customerId: customer.id,
        status: { not: ConversationStatus.CLOSED },
      },
      orderBy: { lastMessageAt: "desc" },
    })) ??
    (await tx.conversation.create({
      data: {
        customerId: customer.id,
        department: Department.GENERAL,
        status: ConversationStatus.WAITING_ON_STAFF,
        unread: true,
      },
    }));

  const message = await tx.message.create({
    data: {
      conversationId: conversation.id,
      direction: MessageDirection.INBOUND,
      kind: input.numMedia > 0 ? MessageKind.MMS : MessageKind.SMS,
      body: input.body,
      mediaUrl: input.mediaUrl,
      deliveryStatus: DeliveryStatus.RECEIVED,
      twilioSid: input.twilioSid,
      createdAt: receivedAt,
    },
  });

  // What this text says about consent, read against where the record stood
  // before it, and written in the transaction that stores the text so the
  // evidence and the event commit together. Attend replies to none of it:
  // Twilio's own STOP reply is the one confirmation the FCC allows.
  const consentEffect = inboundConsentEffect(consentBefore, input.body, input.optOutType);

  if (consentEffect) {
    await recordConsentEvent(tx, {
      customerId: customer.id,
      ...consentEffect,
      messageId: message.id,
      occurredAt: message.createdAt,
      providerRef: input.optOutType ?? input.twilioSid,
    });
  }

  await tx.conversation.update({
    where: { id: conversation.id },
    data: {
      unread: true,
      lastMessageAt: receivedAt,
      status: ConversationStatus.WAITING_ON_STAFF,
    },
  });

  return { customer, message, consentEffect };
}

/**
 * Tells whoever holds the thread, or the managers when nobody active does, that
 * a stored text is waiting. Never throws: an alert that cannot be written is
 * logged, and the text stands without it.
 *
 * Its own transaction, after the text has committed, because a statement
 * Postgres refuses ends the whole transaction it is in, and one that waits too
 * long on a lock does the same. The thread's row is locked before it is read,
 * so a priority change or hand-off either is seen here or finds this alert.
 */
export async function raiseInboundTextAlert({
  customer,
  message,
}: Pick<Awaited<ReturnType<typeof recordInboundText>>, "customer" | "message">) {
  let type: NotificationType = NotificationType.NEW_INBOUND_MESSAGE;

  try {
    await prisma.$transaction(async (tx) => {
      await announceAlertWritesTx(tx);
      await tx.$executeRaw`SELECT 1 FROM "Conversation" WHERE "id" = ${message.conversationId} FOR NO KEY UPDATE`;
      const current = await tx.conversation.findUniqueOrThrow({ where: { id: message.conversationId } });

      if (current.status === ConversationStatus.CLOSED) {
        return;
      }

      if (current.assignedUserId) {
        const answers = await tx.message.findMany({
          where: {
            conversationId: current.id,
            createdAt: { gt: message.createdAt },
            deliveryStatus: { notIn: [DeliveryStatus.SENDING, DeliveryStatus.FAILED] },
          },
          select: { createdAt: true, direction: true, systemGenerated: true },
        });

        if (attendedSinceInbound(message.createdAt, answers)) {
          return;
        }

        await notifyAssigneeTx(tx, {
          type: NotificationType.NEW_INBOUND_MESSAGE,
          title: "New customer message",
          ...quotedCustomerText(customer.name, message),
          recipientUserId: current.assignedUserId,
          conversationId: current.id,
          department: current.department,
          subjectPriority: current.priority,
        });
      } else {
        type = NotificationType.UNASSIGNED_CONVERSATION;
        await notifyManagersTx(tx, {
          type: NotificationType.UNASSIGNED_CONVERSATION,
          title: "New unassigned customer message",
          ...quotedCustomerText(customer.name, message),
          conversationId: current.id,
          department: current.department,
          // The thread's own rank, exactly as the sweep reads it. Hard-coding
          // HIGH here listed a LOW thread above every NORMAL alert on the rail.
          subjectPriority: current.priority,
        });
      }
    });
  } catch (error) {
    logAlertNotSaved(type, message.conversationId, error);
  }
}

/**
 * One text from a customer: stored, then the staff told. Throws only when it
 * could not be stored.
 *
 * A text that may be a stop request asks staff a question, and one that writes
 * a consent event may answer it. Neither changes what is blocked: the gate
 * reads the stored text and the ledger, never the alert.
 */
export async function receiveInboundText(input: InboundText) {
  const received = await prisma.$transaction((tx) => recordInboundText(tx, input));
  await raiseInboundTextAlert(received);

  if (received.consentEffect || classifyConsentReply(input.body) === "REVIEW") {
    await syncConsentReviewAlert(received.customer.id);
  }
}
