/**
 * One operational fact - a thread with no owner, a text that failed, a
 * follow-up past its time - is stored as several Notification rows: one per
 * manager, plus one for the follow-up's assignee, because each recipient owns
 * their own row. Any reader whose scope covers more than one of those
 * recipients therefore reads the same fact several times over. A service
 * advisor sees every row tagged with her department, so a dealership with two
 * managers shows her each alert three times; a manager's scope is the whole
 * dealership, so they see every copy too.
 *
 * These helpers collapse the rows back down to the facts before anything is
 * listed or counted, so the alert rail, the Command Center and their counters
 * share one rule. Nothing here opens a connection, so the rule can be worked
 * out and tested without a database. It is still server-only: one of the three
 * forms below is built with `Prisma.sql`, which carries the client runtime, and
 * a client component that imports this module fails the build.
 *
 * What makes two rows one fact is the thread they are about, not the message
 * that raised them. A thread with no owner is one thing to do however many
 * texts have arrived on it, and so is a thread with unanswered customer
 * messages. The single exception is a text that failed to send: two failed
 * texts on one thread are two things to fix, so those keep the message.
 *
 * That rule is needed in three forms, because a list is collapsed after its
 * rows are read, a badge must be one number the database works out on its own,
 * and a row has to be written with the subject the other two will read back.
 * All three are built here, from the same two lists, so nothing can teach one
 * of them a rule the others have not learned - and the write form is a type,
 * so a writer that has not learned it does not compile.
 */

import { type Department, Prisma } from "@/generated/prisma/client";
import { MessageDirection, NotificationStatus, NotificationType, Priority } from "@/generated/prisma/enums";
import { canSeeAll } from "@/lib/conversation-access";
import type { AppUser } from "@/lib/data";

export type NotificationFact = {
  type: string;
  conversationId?: string | null;
  taskId?: string | null;
  messageId?: string | null;
  recipientUserId?: string | null;
};

/** The subject the two states of one follow-up share. */
export const followUpSubject = "FOLLOW_UP";

// A follow-up that is due today and one that is already late are the same
// follow-up. The operational sweep raises the overdue row when the clock
// passes the due date and only withdraws the "due today" row the next time it
// runs, so the two have to read as one alert in between or the advisor is
// told a follow-up is both still coming and already late.
export const followUpTypes = [
  NotificationType.FOLLOW_UP_DUE,
  NotificationType.FOLLOW_UP_OVERDUE,
] as const;

// The alerts whose fact really is one message rather than the thread: two
// texts that failed to send on one thread are two things to fix and must not
// collapse into one. Every other alert describes the thread itself - it has no
// owner, it has an unanswered customer message, it missed its SLA - so the
// message it happened to be raised from stays out of the key, and is named
// apart from it in `NotificationSubject` below so a writer cannot put one
// there. Keying on it splits one unowned thread into two alerts and one busy
// thread into an alert per text.
export const perMessageTypes = [NotificationType.MESSAGE_FAILED] as const;

/**
 * How an alert ranks, worked out from the fact rather than chosen by whoever
 * writes it.
 *
 * Ranking is a property of the fact, not of the writer, and the two writers of
 * an unowned thread proved it: the webhook hard-coded `Priority.HIGH` while the
 * sweep passed `conversation.priority`, so a LOW thread whose text arrived at
 * the webhook was listed HIGH - above every NORMAL and LOW alert in a rail that
 * orders by priority and only reads so far. Wording is the writer's own - the
 * webhook's copy announces a text that just landed, the sweep's a thread that is
 * still waiting. The rank is not, so it is decided here, once, for every writer.
 *
 * Two kinds of alert. Most describe a thread or a follow-up and inherit its
 * rank, so an escalated thread's alert escalates with it. The four below carry
 * a floor of their own because the event is the severity: a missed response
 * clock is the dealership's worst kind of failure whatever the thread was
 * ranked at, and a text that never reached the customer is urgent work on a
 * thread nobody thought was urgent.
 *
 * A floor lifts a quiet subject's alert and never lowers a loud one: the alert
 * ranks at the higher of the two. It used to stand in place of the subject's
 * rank instead, so an URGENT follow-up's alert read URGENT while it was merely
 * due and dropped to HIGH the moment it went late, and a text that failed on an
 * URGENT thread read HIGH. The situation got worse and the alert got quieter, on
 * a rail that only reads so far. No alert wants a cap either: nothing about one
 * of these events makes it less pressing than the thread or follow-up it
 * happened to. SLA_MISSED's floor is the top rank, so it reads URGENT whatever
 * the subject is.
 *
 * `tests/notification-priority.test.ts` pins that no alert ranks below its
 * subject, and which types carry a floor, so adding an alert type is a decision
 * rather than a default.
 */
const notificationRankFloors: Partial<Record<NotificationType, Priority>> = {
  [NotificationType.SLA_MISSED]: Priority.URGENT,
  [NotificationType.MESSAGE_FAILED]: Priority.HIGH,
  [NotificationType.FOLLOW_UP_OVERDUE]: Priority.HIGH,
  [NotificationType.CONSENT_REVIEW]: Priority.HIGH,
};

// Lowest first, as prisma/schema.prisma declares the enum: the order Postgres
// sorts it in, and so the order a list of alerts is read in.
const priorityOrder: readonly Priority[] = Object.values(Priority);

/**
 * The rank of an alert of this type about a thread or follow-up ranked
 * `subjectPriority`: the subject's own rank, lifted to the type's floor where
 * it has one and that floor is higher.
 */
export function notificationPriority(
  type: NotificationType,
  subjectPriority: Priority,
): Priority {
  const floor = notificationRankFloors[type];

  return floor && priorityOrder.indexOf(floor) > priorityOrder.indexOf(subjectPriority)
    ? floor
    : subjectPriority;
}

/** How long a possible stop request may wait before its alert ranks URGENT. */
export const REVIEW_ESCALATES_AFTER_MS = 24 * 60 * 60 * 1000;

/**
 * How the question behind a CONSENT_REVIEW alert is ranked: as its thread is,
 * until nobody has answered it for a day. An unanswered stop request gets worse
 * with time and nothing else about the thread shows it, so the alert climbs.
 */
export function reviewSubjectPriority(threadPriority: Priority, askedAt: Date, now: Date): Priority {
  return now.getTime() - askedAt.getTime() >= REVIEW_ESCALATES_AFTER_MS ? Priority.URGENT : threadPriority;
}

/** The alerts with no floor, which rank exactly where the thread or follow-up they are about ranks. */
export const subjectRankedNotificationTypes: NotificationType[] = Object.values(
  NotificationType,
).filter((type) => !(type in notificationRankFloors));

/**
 * The alerts that closing a conversation leaves standing. Closing says the
 * thread is done; it does not say what a customer who may have asked the store
 * to stop texting meant. Only the answer withdraws that one
 * (`syncConsentReviewAlert` in `src/lib/consent-review.ts`).
 */
export const outlivesConversationTypes: NotificationType[] = [NotificationType.CONSENT_REVIEW];

/**
 * The alerts that opening a conversation withdraws.
 *
 * Reading is not answering. A missed response clock, a text that never reached
 * the customer, an unowned thread and a follow-up past its time all describe
 * work that is still undone after the advisor has read the thread, so none of
 * them may be withdrawn by her opening it. The only alert whose whole job was
 * to say "a message arrived" is. Adding anything else here silences a clock
 * that is still running.
 */
export const readResolvesNotificationTypes: NotificationType[] = [
  NotificationType.NEW_INBOUND_MESSAGE,
];

/**
 * The alerts somebody attending to the customer withdraws: a reply the moment
 * it is recorded as sent, or a note a person typed the moment it is written.
 *
 * Opening an unread thread already withdraws "a message arrived", but a thread
 * that was on her screen when the text landed, or one she put back to unread,
 * is never opened again before she answers it - so the alert outlived the
 * answer and the rail filled with work already done. What counts as answering
 * is `attendsToCustomer` in `src/lib/sla.ts`, the rule the response-time alert
 * already stops on, so "called her, left a voicemail" clears both and a note
 * Attend wrote itself clears neither.
 *
 * A reply is sent, not merely written: one Twilio has not taken yet may still
 * fail, and a failed reply answered nobody. So the three places that record a
 * reply as sent - the send itself, Twilio's status callback and the
 * reconciler, all through `recordLateSentReply` but the first - each withdraw
 * it in the write that records it, as `recordStaffNote` does for a note. The
 * rest of the thread's alerts are not answered this way: an unowned thread
 * still has no owner, a failed text is still failed, and the response clock is
 * `src/lib/sla.ts`'s to stop.
 *
 * An answer covers the texts that came before it and none after. A customer
 * who texts again before a reply is recorded as sent - the length of one
 * Twilio round trip, or as long as a lost answer takes to settle - is owed
 * another one, and `notificationFactKey` keeps one alert per thread, so the
 * standing alert is that text's as well. `answeredAlertsWhere` leaves it
 * standing.
 */
export const answerResolvesNotificationTypes: NotificationType[] = [
  NotificationType.NEW_INBOUND_MESSAGE,
];

/** The standing alerts an answer written at `answer.createdAt` on its thread withdraws - see `answerResolvesNotificationTypes`. */
export function answeredAlertsWhere(answer: { conversationId: string; createdAt: Date }) {
  return {
    conversationId: answer.conversationId,
    type: { in: answerResolvesNotificationTypes },
    status: { not: NotificationStatus.RESOLVED },
    conversation: {
      messages: { none: { direction: MessageDirection.INBOUND, createdAt: { gt: answer.createdAt } } },
    },
  } satisfies Prisma.NotificationWhereInput;
}

/**
 * The alerts a thread raises against whoever is holding it, which is why they
 * follow the thread when it changes hands. A row is stored per recipient, so an
 * alert left addressed to an advisor who has gone away is an alert nobody's
 * rail can show - the work is still there and the one person now doing it is
 * not told about it.
 *
 * The types here are the ones written to `conversation.assignedUserId`
 * (or to the managers, while nobody active holds the thread - `notifyAssigneeTx`).
 * Everything else on a thread is addressed to managers, who are not the ones
 * changing, and a follow-up's alerts go to the *task's* assignee - coverage
 * moves conversations, not follow-ups, and `src/lib/task-access.ts` already
 * lets the department work one either way.
 */
export const assigneeAddressedTypes: NotificationType[] = [
  NotificationType.NEW_INBOUND_MESSAGE,
  NotificationType.CONVERSATION_ASSIGNED,
  NotificationType.CONVERSATION_REASSIGNED,
  NotificationType.CONSENT_REVIEW,
];

// The two lists are fixed tuples so the shapes a writer may build can be
// derived from them below. A stored row's `type` arrives here as a plain
// string, though, so widen them again to ask whether it is in one.
function names(types: readonly NotificationType[]): readonly string[] {
  return types;
}

/**
 * The alerts that only told one person something. "This conversation is yours
 * now" is news to whoever it was written for and asks nobody else for anything:
 * nothing in Attend ever counts it as done, short of the thread closing.
 *
 * Every other type is open work - a customer waiting, a text that failed, a
 * thread with no owner, a missed response clock, a follow-up, a possible stop
 * request - and something real has to happen before it is withdrawn. So this
 * names the exceptions: a type added later counts as open work until somebody
 * decides otherwise, and is handed on rather than closed when the person holding
 * it is switched off (`handOnAlertsTx` in `src/lib/notifications.ts`).
 */
export const informingNotificationTypes: NotificationType[] = [
  NotificationType.CONVERSATION_ASSIGNED,
  NotificationType.CONVERSATION_REASSIGNED,
];

export function notificationFactKey(notification: NotificationFact): string {
  const subject = names(followUpTypes).includes(notification.type)
    ? followUpSubject
    : notification.type;
  const message = names(perMessageTypes).includes(notification.type)
    ? (notification.messageId ?? "")
    : "";

  return [subject, notification.conversationId ?? "", notification.taskId ?? "", message].join(" ");
}

/**
 * The alerts that follow a conversation when it changes hands.
 *
 * Status is deliberately not part of it. `reopenConversationNotifications`
 * revives a resolved row whenever somebody marks the thread unread, and it
 * revives on the rail it was addressed to - so a resolved row left behind comes
 * back to an advisor who no longer holds the thread, which is the failure
 * re-addressing exists to prevent, one hop later. Nothing is preserved by
 * skipping it either: `recipientUserId` is the addressee, there is no column
 * saying who resolved a row, and a thread's alerts are resolved for every
 * recipient at once, except a `CONSENT_REVIEW` copy whose recipient is no longer
 * the one to tell (`syncConsentReviewAlert`).
 */
export function assigneeAddressedNotificationsWhere(conversationIds: string[]) {
  return {
    conversationId: { in: conversationIds },
    type: { in: assigneeAddressedTypes },
  } satisfies Prisma.NotificationWhereInput;
}

/**
 * Every stored row that carries this fact, whoever it is addressed to and
 * whatever text each was raised from.
 *
 * The narrower question - which single row a writer is about to duplicate - is
 * asked with all the stored columns, because a thread alert deliberately keeps
 * the text it was raised from and a later text is a new row
 * (content/decisions/2026-08-19-thread-alerts-keep-the-text-that-raised-them.md).
 * This is the wider one, and it is the scope a rank has to be corrected over: a
 * row raised from one inbound text is never revisited by its writer - that text
 * will not arrive again - so a copy left at an old rank would stay there until
 * the thread's priority is next edited (`rerankConversationNotificationsTx`).
 * The rail reads rows in priority order before collapsing them, so the stale
 * copy decides where the whole fact is listed.
 *
 * The recipient is deliberately not part of it, and that is what makes this the
 * whole fact rather than one person's share of it. A rank is recipient-independent
 * by construction: `notificationPriority` is given the type and the subject's
 * priority and never the recipient, so two copies of one fact cannot legitimately
 * hold different ranks. Scoping the correction per recipient therefore fixed
 * nothing and left copies no writer would return to - a former assignee's, on a
 * thread reassigned by hand. Such a copy kept its old rank for good, and a
 * manager's rail scope is `{}`, so the rail read it, ordered it first at the stale
 * rank, and `dedupeNotificationFacts` kept the fact at that first copy's rank - a
 * quiet LOW thread sitting at the top of the rail ahead of genuinely urgent work.
 * Widening it is also strictly fewer writes: once the first recipient's raise has
 * converged every copy, each later recipient's update in the same sweep matches
 * nothing.
 *
 * `type` is matched exactly rather than through `followUpSubject`, because a
 * follow-up that is due and one that is overdue rank differently on purpose.
 * The message is part of the question only where it is part of the fact.
 */
export function sameFactNotificationsWhere(row: {
  type: NotificationType;
  conversationId?: string | null;
  taskId?: string | null;
  messageId?: string | null;
}): Prisma.NotificationWhereInput {
  return {
    type: row.type,
    conversationId: row.conversationId ?? null,
    taskId: row.taskId ?? null,
    ...(names(perMessageTypes).includes(row.type) ? { messageId: row.messageId ?? null } : {}),
  };
}

/** One outstanding alert, as much of one as the rule below reads. */
export type OutstandingNotification = NotificationFact & {
  id: string;
  createdAt: Date;
};

/**
 * Which of these alerts are a second copy of a fact another one already
 * carries, and can therefore be withdrawn.
 *
 * Asked of outstanding rows only, because a resolved copy occupies no rail slot
 * and costs nothing by existing. What the copies cost while they stand is scan
 * slots: `countNotificationFacts` counts facts, while a list applies its `take`
 * to ROWS and collapses them afterwards, so copies of one fact can push a
 * genuine alert off the end of the list while the badge still counts it.
 *
 * The survivor is the newest copy, which is the one already on screen: a list
 * reads newest first, shows a thread's latest text over an earlier one, and
 * lists a fact by the time of the copy it shows, so withdrawing the older ones
 * changes no row a reader was looking at. Newest is `laterCopy`, the same order
 * the rail shows copies in, so a tie is settled here the way the rail settles it.
 *
 * Withdrawn means resolved, never deleted - a resolved row is the record that
 * the alert was raised and dealt with. That record is also reversible, so a
 * later `reopenConversationNotifications` on the thread revives these copies
 * along with the rest and the thread is back to holding one alert per inbound
 * text. That is the standing condition of any long-lived thread rather than
 * anything a hand-off creates, and the bound that would end it belongs on the
 * write side - see `notificationScanLimit` below.
 */
export function supersededNotificationCopies(
  notifications: ReadonlyArray<OutstandingNotification>,
): string[] {
  const newest = new Map<string, OutstandingNotification>();
  const superseded: string[] = [];

  for (const notification of notifications) {
    const key = notificationFactKey(notification);
    const held = newest.get(key);

    if (!held) {
      newest.set(key, notification);
      continue;
    }

    if (laterCopy(notification, held)) {
      newest.set(key, notification);
      superseded.push(held.id);
      continue;
    }

    superseded.push(notification.id);
  }

  return superseded;
}

/** The three kinds of subject an alert can have, read off the two lists above. */
export type PerMessageNotificationType = (typeof perMessageTypes)[number];
export type FollowUpNotificationType = (typeof followUpTypes)[number];
export type ThreadNotificationType = Exclude<
  NotificationType,
  PerMessageNotificationType | FollowUpNotificationType
>;

/**
 * What an alert is about, in the only shapes the key above can read. A writer
 * names the subject; which columns that subject occupies is the type's
 * business, not the writer's.
 *
 * A per-message alert is about one text, a follow-up is about one task, and
 * every other alert is about one thread. A thread alert may still record the
 * text it quotes - the webhook's copy the text that just landed, the sweep's the
 * latest one on the thread - but it names it `raisedByMessageId`, because that
 * is provenance and the key does not read it. `messageId` on a thread alert is a compile error,
 * which is what stops one unowned thread being written under two keys and
 * listed twice.
 *
 * The rail does read that provenance: of the copies of one fact, it shows one
 * that quotes a customer text over one that does not, and the latest text over
 * an earlier one (`shownInstead`). So `raisedByMessageId` names a text the
 * customer sent, whose words the row quotes - or, for a message that carried no
 * words, whose arrival it reports - and nothing else.
 *
 * Why a thread alert still stores that text at all, rather than dropping it and
 * holding one row per recipient, is decided in
 * content/decisions/2026-08-19-thread-alerts-keep-the-text-that-raised-them.md.
 */
export type NotificationSubject =
  | {
      type: PerMessageNotificationType;
      conversationId: string;
      messageId: string;
      taskId?: never;
      raisedByMessageId?: never;
    }
  | {
      type: FollowUpNotificationType;
      taskId: string;
      conversationId?: string | null;
      messageId?: never;
      raisedByMessageId?: never;
    }
  | {
      type: ThreadNotificationType;
      conversationId: string;
      raisedByMessageId?: string | null;
      messageId?: never;
      taskId?: never;
    };

/**
 * That subject as the columns a row stores it in - the one place any writer's
 * ids become a `Notification`.
 *
 * The `messageId` column carries two different things, which is the confusion
 * underneath the double-count: for a per-message alert it is part of what the
 * alert *is* and the key reads it, while for every other alert it is only the
 * text the copy was raised from and the key ignores it. The type above keeps
 * them apart at the call site; this is the single line that puts them back in
 * one column, rather than each writer deciding for itself.
 */
export function notificationSubjectColumns(subject: NotificationSubject) {
  return {
    type: subject.type,
    conversationId: subject.conversationId ?? null,
    taskId: subject.taskId ?? null,
    messageId: subject.messageId ?? subject.raisedByMessageId ?? null,
  };
}

/** A text the customer sent, as much of one as an alert quotes. */
export type CustomerText = { id: string; body: string; mediaUrl: string | null; createdAt: Date };

/**
 * The wording, the provenance and the time of a copy that quotes the customer,
 * built together.
 *
 * The rail takes the text a row names to mean the row quotes it (`quotedTextId`
 * below), and prefers that row over a generic one. A writer setting
 * `raisedByMessageId` on its own could name a text its body never says, and the
 * rail would choose it for words it does not show. So the inbound webhook and
 * the operational sweep both quote through this, and neither sets it by hand.
 *
 * The copy is dated when the customer sent the text rather than when the row is
 * written, so copies quoting two different texts order by which the customer
 * said last (`shownInstead`), whichever of them was written last.
 */
export function quotedCustomerText(customerName: string, text: CustomerText) {
  return {
    body: quotedWords(customerName, text),
    raisedByMessageId: text.id,
    createdAt: text.createdAt,
  };
}

// What the quote says. A picture sent with no caption arrives from the webhook
// with an empty body, and it is still the latest thing the customer sent, so it
// is quoted rather than skipped for older words that would misstate what they
// said last. Quoting its words wrote "Name: " and nothing after. The inbox has no
// wording of its own for such a message - the thread prints the empty body - so
// this says what arrived instead.
function quotedWords(customerName: string, text: CustomerText) {
  if (text.body.trim()) {
    return `${customerName}: ${text.body}`;
  }

  return text.mediaUrl
    ? `${customerName} sent a photo or file.`
    : `${customerName} sent a blank text.`;
}

/**
 * The newest text the customer sent on each of these threads: one statement
 * however many threads, and a row back for each thread that has a text at all.
 *
 * The sweep asks this on every Command Center load, so the shape is the point. A
 * Prisma `include` with `take: 1` would read every message on every one of the
 * threads and trim them in memory - the client binds no LIMIT on a nested take,
 * which is how the sweep's twelve-message window is already read. This walks
 * each thread's `(conversationId, createdAt)` index from the newest end and
 * stops at the first text the customer sent.
 *
 * The id breaks a tie between two texts stamped the same instant. Without it
 * the answer could change from one load to the next, and the sweep would write
 * a new copy each time it did. It is the tie `laterCopy` settles on the read
 * side, and it is compared byte by byte (`COLLATE "C"`) because that is how
 * JavaScript compares strings, so the two cannot disagree about which id is
 * greater whatever collation the column has.
 */
export function latestCustomerTextsQuery(conversationIds: string[]): Prisma.Sql {
  return Prisma.sql`
    SELECT thread."conversationId", latest."id", latest."body", latest."mediaUrl", latest."createdAt"
    FROM unnest(${conversationIds}::text[]) AS thread("conversationId")
    CROSS JOIN LATERAL (
      SELECT "id", "body", "mediaUrl", "createdAt"
      FROM "Message"
      WHERE "Message"."conversationId" = thread."conversationId"
        AND "direction"::text = ${MessageDirection.INBOUND}
      ORDER BY "createdAt" DESC, "id" COLLATE "C" DESC
      LIMIT 1
    ) AS latest
  `;
}

/**
 * The same key, written out for the database and from the same two lists: the
 * four parts in the order `notificationFactKey` joins them. It is what the
 * badge counts distinct values of, so the number over the rail is the number
 * of rows the rail collapses to.
 */
const notificationFactKeySql = Prisma.sql`
  (CASE WHEN "type"::text = ANY(${followUpTypes}) THEN ${followUpSubject} ELSE "type"::text END)
  || ' ' || COALESCE("conversationId", '')
  || ' ' || COALESCE("taskId", '')
  || ' ' || (CASE WHEN "type"::text = ANY(${perMessageTypes}) THEN COALESCE("messageId", '') ELSE '' END)
`;

/** One copy of a fact, as much of one as choosing which copy to show, and where to list it, reads. */
export type NotificationCopy = NotificationFact & { createdAt: Date; priority: string };

// The customer text a copy quotes, if it quotes one. A thread alert records a
// text only when its wording quotes that text, or reports its arrival where it
// carried no words - `quotedCustomerText` builds the two together, for the
// webhook and for the sweep alike - so the stored column says
// what the wording only says in prose, and it goes on saying it when the wording
// changes. A per-message alert's message is the fact itself, shared by every
// copy, so it quotes nothing here.
function quotedTextId(notification: NotificationFact): string | null {
  return names(perMessageTypes).includes(notification.type)
    ? null
    : (notification.messageId ?? null);
}

/**
 * Whether `candidate` comes after `held`, in the one order two copies of a fact
 * are told apart by time: the later time, and between two copies stamped the
 * same instant, the one quoting the greater text id.
 *
 * A copy that quotes a text carries that text's time, so two texts sent in the
 * same instant leave copies that tie on it. `latestCustomerTextsQuery` calls the
 * greater id the later text, and every place that keeps one of two copies asks
 * this - the rail choosing which to show (`shownInstead`) and a hand-off choosing
 * which to keep (`supersededNotificationCopies`) - so none of them can show a
 * text the sweep would not have quoted just because a list reached it first.
 */
function laterCopy(
  candidate: NotificationFact & { createdAt: Date },
  held: NotificationFact & { createdAt: Date },
): boolean {
  const byTime = candidate.createdAt.getTime() - held.createdAt.getTime();

  if (byTime !== 0) {
    return byTime > 0;
  }

  return (quotedTextId(candidate) ?? "") > (quotedTextId(held) ?? "");
}

/**
 * Whether the reader should see `candidate` rather than `held`, two copies of
 * one fact. The first of these that tells them apart decides:
 *
 * 1. The row that describes the follow-up's current state beats the one it
 *    superseded.
 * 2. A copy that quotes the customer's text beats one that does not. The
 *    sweep's "is waiting without an owner" copy used to be written on the next
 *    Command Center load after the text, so it was the newer row and held the
 *    alert for its whole life. The sweep quotes the latest text now, so a generic
 *    copy beside a quoting one was written before the customer's first text or
 *    before that change. What she reads is the customer's own words - the
 *    owner's call on 2026-09-12.
 * 3. Between copies quoting two different texts, the later text wins: what the
 *    customer said last, never what they said first. Asked of the rows' times
 *    rather than the order they arrived in, because a list orders by rank before
 *    time and a revived copy can stand at a rank its thread has since left. Two
 *    texts sent in the same instant are settled by `laterCopy`, the way the
 *    sweep's query settles them.
 * 4. Otherwise - one text copied to several recipients, or generic copies - the
 *    row addressed to the reader beats a copy addressed to somebody else,
 *    because hers is worded for her.
 *
 * When none of them tells the two apart, the copy already held stays.
 */
function shownInstead(
  candidate: NotificationCopy,
  held: NotificationCopy,
  viewerId?: string | null,
): boolean {
  const current = (notification: NotificationCopy) =>
    notification.type === NotificationType.FOLLOW_UP_OVERDUE;

  if (current(candidate) !== current(held)) {
    return current(candidate);
  }

  const candidateText = quotedTextId(candidate);
  const heldText = quotedTextId(held);

  if ((candidateText === null) !== (heldText === null)) {
    return candidateText !== null;
  }

  if (candidateText !== heldText) {
    return laterCopy(candidate, held);
  }

  const addressedToViewer = (notification: NotificationCopy) =>
    Boolean(viewerId) && notification.recipientUserId === viewerId;

  return addressedToViewer(candidate) && !addressedToViewer(held);
}

/**
 * Collapse notification rows to one row per fact. Which copy is shown is
 * `shownInstead`'s to decide; where the fact is listed is decided here.
 *
 * Rows arrive by rank and then newest first. A fact keeps the rank of its first
 * copy, because choosing a copy to show must not re-rank the alert: a thread's
 * alert raised from a text while the thread was URGENT and revived after it was
 * set NORMAL, beside one raised from a later text in between, shows the later
 * text and still lists among the URGENT alerts. Within that rank it is listed by
 * the time of the copy it shows, so the time printed beside it agrees with its
 * place. Ranks keep the order they arrived in, so no rank order is written down
 * here, and ties keep theirs.
 */
export function dedupeNotificationFacts<T extends NotificationCopy>(
  notifications: T[],
  viewerId?: string | null,
): T[] {
  const tiers: string[] = [];
  const facts = new Map<string, { tier: number; shown: T }>();

  for (const notification of notifications) {
    const key = notificationFactKey(notification);
    const fact = facts.get(key);

    if (!fact) {
      if (!tiers.includes(notification.priority)) {
        tiers.push(notification.priority);
      }

      facts.set(key, { tier: tiers.indexOf(notification.priority), shown: notification });
      continue;
    }

    if (shownInstead(notification, fact.shown, viewerId)) {
      fact.shown = notification;
    }
  }

  return [...facts.values()]
    .sort((a, b) => a.tier - b.tier || b.shown.createdAt.getTime() - a.shown.createdAt.getTime())
    .map((fact) => fact.shown);
}

/**
 * What each manager gets of the alerts standing on an account that has been
 * switched off, given what each manager already has standing about the same
 * threads and follow-ups.
 *
 * One alert per fact per manager, chosen the way the rail chooses between copies
 * (`dedupeNotificationFacts`): a manager who already has the fact keeps their own
 * row, unless the other one says more - the customer's later text, or a follow-up
 * now late rather than due - in which case theirs is superseded by it.
 */
export function handOnPlan<T extends NotificationCopy & { id: string }>(
  standing: T[],
  heldByManagers: T[],
  managerIds: string[],
) {
  const openWork = dedupeNotificationFacts(standing);
  const copies: Array<{ alert: T; recipientUserId: string }> = [];
  const supersededIds: string[] = [];

  for (const managerId of managerIds) {
    const held = heldByManagers.filter((row) => row.recipientUserId === managerId);

    for (const alert of dedupeNotificationFacts([...held, ...openWork], managerId)) {
      if (alert.recipientUserId === managerId) {
        continue;
      }

      const fact = notificationFactKey(alert);
      copies.push({ alert, recipientUserId: managerId });
      supersededIds.push(...held.filter((row) => notificationFactKey(row) === fact).map((row) => row.id));
    }
  }

  return { openWork, copies, supersededIds };
}

/**
 * How many rows to read before collapsing, wherever a list of alerts is shown.
 * It has to be larger than the list itself, because the copies of one fact sit
 * next to each other in the ordering and would otherwise fill it.
 *
 * How many copies that is has no ceiling. It was once the recipient count -
 * the managers plus an assignee - but a thread collects an alert per inbound
 * text and keeps them until it is answered or closed, so one busy urgent
 * thread can spend the whole scan on itself and push other facts behind the
 * "more in Command Center" row. The screen stays honest either way, because that row is the
 * difference between the badge and the list rather than a silent shortfall.
 * The bound that would fix it belongs on the write side. An answer now
 * withdraws the thread's new-message alert (`answerResolvesNotificationTypes`);
 * the rest is filed separately for the reason in
 * content/decisions/2026-08-19-thread-alerts-keep-the-text-that-raised-them.md.
 */
export const notificationScanLimit = 60;

/**
 * How many rows the Command Center reads. The sidebar rail sends whatever it
 * could not fit to that page, so the page has to reach further than the rail
 * does - a "12 more in Command Center" that lands on a shorter list than the
 * sidebar it came from is the dead end this exists to remove.
 */
export const notificationPageScanLimit = notificationScanLimit * 5;

/**
 * An alert stands until the work behind it is done: being resolved is the only
 * thing that retires one, and nothing in the app marks an alert read. The rail
 * counted the unread rows while listing everything not resolved, so its number
 * and the list it labels were free to describe different sets. One clause now
 * answers both.
 */
export const activeNotificationWhere = {
  status: { not: NotificationStatus.RESOLVED },
} satisfies Prisma.NotificationWhereInput;

/**
 * The alerts a staff member may read: a manager sees the dealership's, and
 * anyone else sees the ones addressed to her plus the ones raised against her
 * department. A reader with no department gets only her own.
 *
 * Decided once, because the lists ask for it as a Prisma clause and the badge
 * asks for it as SQL. Two surfaces working this out separately is how one of
 * them ends up handing a departmentless reader the whole dealership.
 */
type ReaderScope =
  | { everything: true }
  | { everything: false; recipientUserId: string; department: string | null };

function readerScope(user: AppUser): ReaderScope {
  if (canSeeAll(user)) {
    return { everything: true };
  }

  return { everything: false, recipientUserId: user.id, department: user.department };
}

/**
 * That scope as a Prisma clause - never an empty one for a reader who is not a
 * manager, which Prisma reads as "match everything".
 */
export function notificationScopeWhere(user: AppUser): Prisma.NotificationWhereInput {
  const scope = readerScope(user);

  if (scope.everything) {
    return {};
  }

  const orFilters: Prisma.NotificationWhereInput[] = [{ recipientUserId: scope.recipientUserId }];

  if (scope.department) {
    orFilters.push({ department: scope.department as Department });
  }

  return { OR: orFilters };
}

/** The alerts standing against this staff member right now - the set the rail lists and its badge counts. */
export function activeNotificationsWhere(user: AppUser): Prisma.NotificationWhereInput {
  return { AND: [notificationScopeWhere(user), activeNotificationWhere] };
}

/**
 * The badge's question, asked so the database answers it with a number.
 *
 * The alternative is reading back a row per stored copy and collapsing them
 * here, and the rows are not bounded by anything the reader can see: a thread
 * holds an alert per inbound text until it is answered or closed, and this
 * runs on every page load. So the same fact key is counted distinct in SQL, over the same
 * rows `activeNotificationsWhere` describes.
 */
export function notificationFactCountQuery(user: AppUser, type?: string): Prisma.Sql {
  const scope = readerScope(user);
  const conditions: Prisma.Sql[] = [Prisma.sql`"status"::text <> ${NotificationStatus.RESOLVED}`];

  if (!scope.everything) {
    conditions.push(
      scope.department
        ? Prisma.sql`("recipientUserId" = ${scope.recipientUserId} OR "department"::text = ${scope.department})`
        : Prisma.sql`"recipientUserId" = ${scope.recipientUserId}`,
    );
  }

  if (type) {
    conditions.push(Prisma.sql`"type"::text = ${type}`);
  }

  return Prisma.sql`
    SELECT COUNT(DISTINCT ${notificationFactKeySql}) AS count
    FROM "Notification"
    WHERE ${Prisma.join(conditions, " AND ")}
  `;
}
