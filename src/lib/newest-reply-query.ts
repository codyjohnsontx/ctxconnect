import { type DeliveryStatus, MessageDirection, Prisma } from "@/generated/prisma/client";

/** What the queue row's undelivered marker reads - see `hasUndeliveredReply`. */
export type NewestReplyRow = {
  conversationId: string;
  direction: MessageDirection;
  deliveryStatus: DeliveryStatus;
};

/**
 * The newest message staff sent in each of these conversations, one row per
 * conversation that has one; a conversation staff have never written in has no
 * row.
 *
 * One bounded lookup per conversation rather than one query over every reply.
 * The obvious Prisma shape - every OUTBOUND message in scope, reduced with
 * `distinct` - reads every reply ever sent in the queue to keep one per thread,
 * and it runs on every inbox render, so it grows with message volume rather than
 * with the rows on screen. Here each conversation walks
 * `@@index([conversationId, createdAt])` backwards from its newest message and
 * stops at the first reply. A Prisma `include` with a nested `take` would not do
 * it: it binds no LIMIT and reads whole threads.
 *
 * Two details keep that walk. It is ordered by `createdAt` alone, because a
 * tie-break on a column outside the index makes Postgres read and sort the
 * whole thread for every row; two replies stamped the same instant are an
 * arbitrary pick, as they were under `distinct`. And `direction` is compared as
 * the enum, not cast to text: the cast hides the column's statistics, the
 * planner then takes a reply to be rare, and it reads every thread in full.
 */
export function newestRepliesQuery(conversationIds: string[]): Prisma.Sql {
  return Prisma.sql`
    SELECT thread."conversationId", reply."direction", reply."deliveryStatus"
    FROM unnest(${conversationIds}::text[]) AS thread("conversationId")
    CROSS JOIN LATERAL (
      SELECT "direction", "deliveryStatus"
      FROM "Message"
      WHERE "Message"."conversationId" = thread."conversationId"
        AND "direction" = CAST(${MessageDirection.OUTBOUND}::text AS "MessageDirection")
      ORDER BY "createdAt" DESC
      LIMIT 1
    ) AS reply
  `;
}
