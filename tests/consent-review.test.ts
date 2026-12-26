import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { Department, MessageDirection, Role } from "../src/generated/prisma/enums";

const databaseUrl = process.env.TEST_DATABASE_URL;

describe("a possible stop request", { skip: !databaseUrl && "TEST_DATABASE_URL is not set" }, () => {
  const suffix = randomUUID().replace(/-/g, "").slice(0, 10);
  let inbound: typeof import("../src/lib/inbound-text");
  let smsSend: typeof import("../src/lib/sms-send");
  let prisma: typeof import("../src/lib/prisma").prisma;
  let advisorId = "";

  before(async () => {
    process.env.DATABASE_URL = databaseUrl;
    inbound = await import("../src/lib/inbound-text");
    smsSend = await import("../src/lib/sms-send");
    ({ prisma } = await import("../src/lib/prisma"));
    advisorId = (
      await prisma.user.create({
        data: {
          name: `Review advisor ${suffix}`,
          email: `review-${suffix}@example.test`,
          passwordHash: "x",
          role: Role.SERVICE,
          department: Department.SERVICE,
        },
      })
    ).id;
  });

  after(async () => {
    await prisma?.$disconnect();
  });

  it("from a customer with consent blocks the next text to them", async () => {
    const from = `+1555${suffix.slice(0, 7)}`;
    const text = (body: string) =>
      inbound.receiveInboundText({ from, body, twilioSid: `SM${randomUUID()}`, mediaUrl: null, numMedia: 0 });
    await text("Is my bike ready?");
    await text("please stop texting me");

    const conversation = await prisma.conversation.findFirstOrThrow({
      where: { customer: { phone: from } },
      include: { customer: true },
    });
    let handed = 0;
    const outcome = await smsSend.sendCustomerText(
      { userId: advisorId, conversation, body: "Ready at 3." },
      { transport: async () => ({ sid: `SM${suffix}${(handed += 1)}` }) },
    );

    assert.equal(handed, 0, "nothing reaches Twilio");
    assert.equal(outcome.status, 403);
    assert.equal(
      await prisma.message.count({ where: { conversationId: conversation.id, direction: MessageDirection.OUTBOUND } }),
      0,
    );
  });
});
