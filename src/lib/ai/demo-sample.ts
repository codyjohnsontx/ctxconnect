import type { Prisma, PrismaClient } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";

/**
 * Which text the demo's model reads: what the seed wrote, and nothing typed since.
 *
 * Every demo visitor shares one account and one database, and the demo's briefs
 * are about its sample conversations. So the seed records the messages and
 * follow-ups it created and the name and notes it gave each customer, and a brief
 * for the demo is written from that record. A visitor still types and sees their
 * own notes, follow-ups and customer details; the brief does not read them.
 *
 * A conversation missing from the record is not a sample one, and the demo writes
 * no brief for it.
 */
export type SampleThread = {
  customerName: string;
  customerNotes: string;
  messageIds: string[];
  taskIds: string[];
};

/** Keyed by conversation id. */
export type SampleThreads = Record<string, SampleThread>;

const SAMPLE_ENTITY = "DemoSampleThreads";
const SAMPLE_ENTITY_ID = "current";

/** Replaces the record with what this seed wrote. */
export async function recordSampleThreads(threads: SampleThreads, db: PrismaClient = prisma) {
  await db.$transaction([
    db.auditLog.deleteMany({ where: { entity: SAMPLE_ENTITY, entityId: SAMPLE_ENTITY_ID } }),
    db.auditLog.create({
      data: {
        action: "demo.sample.recorded",
        entity: SAMPLE_ENTITY,
        entityId: SAMPLE_ENTITY_ID,
        metadata: threads satisfies Prisma.InputJsonObject,
      },
    }),
  ]);
}

export async function sampleThreads(): Promise<SampleThreads> {
  const record = await prisma.auditLog.findFirst({
    where: { entity: SAMPLE_ENTITY, entityId: SAMPLE_ENTITY_ID },
    orderBy: { createdAt: "desc" },
    select: { metadata: true },
  });

  return (record?.metadata ?? {}) as SampleThreads;
}

/** Whether somebody has typed something on this thread that its brief did not read. */
export async function hasTextBeyondSample(conversationId: string, sample: SampleThread) {
  const conversation = await prisma.conversation.findUnique({
    where: { id: conversationId },
    select: {
      customer: { select: { name: true, notes: true } },
      _count: {
        select: {
          messages: { where: { id: { notIn: sample.messageIds }, systemGenerated: false } },
          tasks: { where: { id: { notIn: sample.taskIds } } },
        },
      },
    },
  });

  return (
    conversation !== null &&
    (conversation._count.messages > 0 ||
      conversation._count.tasks > 0 ||
      conversation.customer.name !== sample.customerName ||
      conversation.customer.notes !== sample.customerNotes)
  );
}
