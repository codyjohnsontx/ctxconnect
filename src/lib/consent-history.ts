/**
 * A customer's consent history as the customer card lists it: every event of
 * the ledger, oldest first, with how it happened, the evidence and who
 * recorded it.
 *
 * It is read from the `ConsentEvent` rows and never from the status cached on
 * `Customer`, in the order and the words `src/lib/consent.ts` gives the badge,
 * so the list's last line and the badge cannot say different things.
 *
 * The evidence is the customer's own words, or a staff member's note of them.
 * It is shown only to a reader who can already open a conversation with that
 * customer, and a text on a thread she cannot open stays there: the event is
 * listed, its words are not.
 *
 * "Not a stop request" is an audit row and no event of the ledger (see
 * `src/lib/consent-review.ts`), so the answer is not listed here. Where it also
 * records the text as the customer texting first, that event is.
 *
 * Database-free; `getConsentHistory` in `src/lib/data.ts` does the read.
 */
import { type ConsentEventFacts, type ConsentTone, consentHistoryOrder, describeConsentEvent } from "@/lib/consent";

type Thread = { assignedUserId: string | null; department: string };

export type ConsentHistoryEvent = ConsentEventFacts & {
  /** What a staff member wrote down; null for an event Attend recorded itself. */
  evidence: string | null;
  recordedBy: { name: string } | null;
  /** The customer's text the event was recorded from, while it still exists. */
  message: { body: string; mediaUrl: string | null; conversation: Thread } | null;
};

export type ConsentHistoryEntry = {
  id: string;
  tone: ConsentTone;
  /** "Texting allowed" or "Opted out", as the badge says it. */
  label: string;
  /** "they replied STOP", as the badge says it. */
  reason: string;
  /** When the customer acted. */
  occurredAt: Date;
  /** The staff member who recorded it, or null when Attend did. */
  recordedBy: string | null;
  /** When the row was written, which for a staff record can be days after. */
  recordedAt: Date;
  /** The customer's words or the staff note, or null when there are none to show. */
  evidence: string | null;
  /** There is evidence, and this reader may not read it. */
  evidenceWithheld: boolean;
};

/** How many events the card lists before it offers the rest. */
export const CONSENT_HISTORY_SHORT = 3;

function evidenceOf(event: ConsentHistoryEvent) {
  if (event.evidence?.trim()) {
    return event.evidence.trim();
  }

  if (!event.message) {
    return null;
  }

  if (event.message.body.trim()) {
    return `\u201c${event.message.body.trim()}\u201d`;
  }

  return event.message.mediaUrl ? "A photo or file with no words." : null;
}

export function consentHistory(
  customer: { conversations: readonly Thread[]; consentEvents: readonly ConsentHistoryEvent[] },
  canOpen: (thread: Thread) => boolean,
): ConsentHistoryEntry[] {
  const readsCustomer = customer.conversations.some(canOpen);

  return consentHistoryOrder(customer.consentEvents).map((event) => {
    const evidence = evidenceOf(event);
    const mayRead = readsCustomer && (!event.message || canOpen(event.message.conversation));

    return {
      id: event.id,
      ...describeConsentEvent(event),
      occurredAt: event.occurredAt,
      recordedBy: event.recordedBy?.name ?? null,
      recordedAt: event.createdAt,
      evidence: mayRead ? evidence : null,
      evidenceWithheld: evidence !== null && !mayRead,
    };
  });
}
