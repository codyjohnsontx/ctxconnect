import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { DeliveryStatus, Department, MessageDirection } from "../src/generated/prisma/enums";
import type { NewestReplyRow } from "../src/lib/newest-reply-query";

// The queue row's "Reply not delivered" marker reads the newest message staff
// sent in each conversation on screen - see hasUndeliveredReply. That lookup
// runs on every inbox render, so it is one bounded lookup per conversation
// rather than a read of every reply in the queue reduced with `distinct`. This
// pins that the bounded shape answers exactly what the `distinct` one did.
//
// It writes, so it runs only when TEST_DATABASE_URL names a migrated,
// disposable database; CI's build job points it at its throwaway Postgres.
const databaseUrl = process.env.TEST_DATABASE_URL;

type Db = typeof import("../src/lib/prisma").prisma;
type Query = typeof import("../src/lib/newest-reply-query").newestRepliesQuery;

const suffix = randomUUID().replace(/-/g, "").slice(0, 10);

describe("the newest reply per conversation", { skip: !databaseUrl && "TEST_DATABASE_URL is not set" }, () => {
  let prisma: Db;
  let newestRepliesQuery: Query;
  let count = 0;

  before(async () => {
    process.env.DATABASE_URL = databaseUrl;
    ({ prisma } = await import("../src/lib/prisma"));
    ({ newestRepliesQuery } = await import("../src/lib/newest-reply-query"));
  });

  after(async () => {
    await prisma?.$disconnect();
  });

  async function thread() {
    count += 1;
    const phone = `+1877${suffix.slice(0, 4)}${String(count).padStart(3, "0")}`;
    const customer = await prisma.customer.create({ data: { name: `Newest reply ${suffix} ${count}`, phone } });

    return prisma.conversation.create({ data: { customerId: customer.id, department: Department.SERVICE } });
  }

  const start = Date.UTC(2026, 10, 1, 15, 0, 0);

  /** Writes `messages` into the thread one minute apart, oldest first. */
  async function write(
    conversationId: string,
    messages: Array<{ direction: MessageDirection; deliveryStatus?: DeliveryStatus }>,
  ) {
    for (const [index, message] of messages.entries()) {
      await prisma.message.create({
        data: {
          conversationId,
          direction: message.direction,
          deliveryStatus: message.deliveryStatus ?? DeliveryStatus.SENT,
          body: `message ${index}`,
          createdAt: new Date(start + index * 60_000),
        },
      });
    }
  }

  async function bounded(conversationIds: string[]) {
    const rows = await prisma.$queryRaw<NewestReplyRow[]>(newestRepliesQuery(conversationIds));
    return new Map(rows.map((row) => [row.conversationId, row]));
  }

  /** The query this replaced, kept here as the reference it must agree with. */
  async function reference(conversationIds: string[]) {
    const rows = await prisma.message.findMany({
      where: { conversationId: { in: conversationIds }, direction: MessageDirection.OUTBOUND },
      orderBy: [{ conversationId: "asc" }, { createdAt: "desc" }],
      distinct: ["conversationId"],
      select: { conversationId: true, direction: true, deliveryStatus: true },
    });
    return new Map(rows.map((row) => [row.conversationId, row]));
  }

  it("returns the newest reply, not the newest message, and nothing for a thread staff never wrote in", async () => {
    // A failed reply followed by the customer texting and a note: the row
    // previews the note, and the marker must still find the failure.
    const failedThenTalkedOver = await thread();
    await write(failedThenTalkedOver.id, [
      { direction: MessageDirection.INBOUND },
      { direction: MessageDirection.OUTBOUND, deliveryStatus: DeliveryStatus.DELIVERED },
      { direction: MessageDirection.OUTBOUND, deliveryStatus: DeliveryStatus.FAILED },
      { direction: MessageDirection.INBOUND },
      { direction: MessageDirection.INTERNAL },
    ]);

    // A failure that a later reply went out after: the newest reply delivered.
    const failedThenResent = await thread();
    await write(failedThenResent.id, [
      { direction: MessageDirection.OUTBOUND, deliveryStatus: DeliveryStatus.FAILED },
      { direction: MessageDirection.OUTBOUND, deliveryStatus: DeliveryStatus.DELIVERED },
    ]);

    // Only the customer and notes: no reply, so no row.
    const neverAnswered = await thread();
    await write(neverAnswered.id, [{ direction: MessageDirection.INBOUND }, { direction: MessageDirection.INTERNAL }]);

    const empty = await thread();

    // Outside the ids asked about, so it must not appear.
    const notOnScreen = await thread();
    await write(notOnScreen.id, [{ direction: MessageDirection.OUTBOUND }]);

    const ids = [failedThenTalkedOver.id, failedThenResent.id, neverAnswered.id, empty.id];
    const replies = await bounded(ids);

    assert.deepEqual(replies.get(failedThenTalkedOver.id), {
      conversationId: failedThenTalkedOver.id,
      direction: MessageDirection.OUTBOUND,
      deliveryStatus: DeliveryStatus.FAILED,
    });
    assert.equal(replies.get(failedThenResent.id)?.deliveryStatus, DeliveryStatus.DELIVERED);
    assert.equal(replies.has(neverAnswered.id), false, "a thread with no reply has no row");
    assert.equal(replies.has(empty.id), false, "an empty thread has no row");
    assert.equal(replies.has(notOnScreen.id), false, "only the conversations asked about are read");
    assert.equal(replies.size, 2);

    assert.deepEqual(replies, await reference(ids), "agrees with the distinct query it replaced");
  });

  it("returns nothing for no conversations", async () => {
    assert.equal((await bounded([])).size, 0);
  });
});
