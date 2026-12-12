import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, describe, it } from "node:test";
import { Department, MessageDirection, Role } from "../src/generated/prisma/enums";

// Gemini's free tier allows 20 calls a day per Google project, so the demo's
// deployment counts every model call it makes - a visitor's brief, Run pass,
// the scheduled sweep and the reseed - against one daily allowance and stops
// at it. A refused call has to be refused before it reaches the provider, so
// this suite stands up a fake provider and counts what actually reached it.
//
// It writes, so it runs only when TEST_DATABASE_URL names a migrated,
// disposable database, and is skipped otherwise. CI's build job points it at
// its throwaway Postgres. Every row it writes hangs off fixtures it creates and
// deletes, and today's allowance rows, which it clears before and after.
const databaseUrl = process.env.TEST_DATABASE_URL;

type DemoCap = typeof import("../src/lib/ai/demo-cap");
type Db = typeof import("../src/lib/prisma").prisma;

const suffix = randomUUID();
const cronSecret = `cron-${suffix}`;
let demoCap: DemoCap;
let prisma: Db;
let provider: Server;
let providerRequests = 0;
let customerId = "";
let advisorId = "";

const allowanceEntity = "DemoAiAllowance";

async function sweep() {
  const { GET } = await import("../src/app/api/ai/sweep/route");

  return GET(new Request("http://localhost/api/ai/sweep", { headers: { authorization: `Bearer ${cronSecret}` } }));
}

describe("the demo's daily AI allowance", { skip: !databaseUrl && "TEST_DATABASE_URL is not set" }, () => {
  before(async () => {
    process.env.DATABASE_URL = databaseUrl;

    // Refuses every call with a 400, which the provider client does not retry,
    // so each brief attempted is exactly one request here.
    provider = createServer((request, response) => {
      providerRequests += 1;
      request.resume();
      response.writeHead(400, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { message: "refused by the test provider" } }));
    });
    await new Promise<void>((resolve) => provider.listen(0, "127.0.0.1", resolve));

    process.env.OPENAI_API_KEY = "test-key";
    process.env.OPENAI_BASE_URL = `http://127.0.0.1:${(provider.address() as AddressInfo).port}/v1`;
    process.env.DEMO_USER_EMAIL = `demo-${suffix}@cap.test`;
    process.env.CRON_SECRET = cronSecret;

    demoCap = await import("../src/lib/ai/demo-cap");
    prisma = (await import("../src/lib/prisma")).prisma;

    customerId = (await prisma.customer.create({ data: { name: "Cap Customer", phone: `+1555${suffix}` } })).id;
    // Owned, so another suite's Command Center sweep has no unowned thread here
    // to raise an alert on while this one is deleting it.
    advisorId = (
      await prisma.user.create({
        data: {
          name: "advisor",
          email: `advisor-${suffix}@cap.test`,
          passwordHash: "unused",
          role: Role.SERVICE,
          department: Department.SERVICE,
        },
      })
    ).id;

    // Three threads a customer has written in and nobody has briefed.
    for (let index = 0; index < 3; index += 1) {
      await prisma.conversation.create({
        data: {
          customerId,
          assignedUserId: advisorId,
          department: Department.SERVICE,
          messages: { create: { direction: MessageDirection.INBOUND, body: `Question ${index}` } },
        },
      });
    }
  });

  beforeEach(async () => {
    providerRequests = 0;
    await prisma.auditLog.deleteMany({ where: { entity: allowanceEntity } });
  });

  after(async () => {
    try {
      if (prisma) {
        await prisma.auditLog.deleteMany({ where: { entity: allowanceEntity } });
        await prisma.conversation.deleteMany({ where: { customerId } });
        await prisma.customer.deleteMany({ where: { id: customerId } });
        await prisma.user.deleteMany({ where: { id: advisorId } });
        await prisma.$disconnect();
      }
    } finally {
      // Closed whatever the cleanup above did, so a failed delete cannot leave
      // the provider listening and the test process running.
      if (provider?.listening) {
        await new Promise((resolve) => provider.close(resolve));
      }

      for (const name of ["OPENAI_API_KEY", "OPENAI_BASE_URL", "DEMO_USER_EMAIL", "CRON_SECRET", "DEMO_AI_DAILY_CALL_LIMIT"]) {
        delete process.env[name];
      }
    }
  });

  it("counts the calls filed today and nothing from the Pacific day before", async () => {
    process.env.DEMO_AI_DAILY_CALL_LIMIT = "3";
    const today = new Date();
    const yesterday = new Date(today.getTime() - 30 * 60 * 60 * 1000);
    const call = { source: "inbox", userId: null, conversationId: "c1" } as const;

    await demoCap.recordDemoAiCall(call, prisma, yesterday);
    await demoCap.recordDemoAiCall(call, prisma, today);
    await demoCap.recordDemoAiCall(call, prisma, today);

    assert.deepEqual(await demoCap.remainingDemoAiCallsToday(prisma, today), { limit: 3, remaining: 1 });

    await demoCap.recordDemoAiCall(call, prisma, today);
    await demoCap.recordDemoAiCall(call, prisma, today);

    assert.deepEqual(await demoCap.remainingDemoAiCallsToday(prisma, today), { limit: 3, remaining: 0 });
  });

  it("stops the sweep at the allowance and counts a failed call as spent", async () => {
    process.env.DEMO_AI_DAILY_CALL_LIMIT = "2";

    const first = await (await sweep()).json();

    assert.equal(providerRequests, 2);
    assert.equal(first.briefed, 0);
    assert.equal(first.failed, 2);
    assert.deepEqual(await demoCap.remainingDemoAiCallsToday(), { limit: 2, remaining: 0 });

    // Spent for the day: the next sweep reaches the provider not at all.
    const second = await (await sweep()).json();

    assert.equal(providerRequests, 2);
    assert.equal(second.failed, 0);
    assert.ok(second.deferred >= 3);
  });

  it("makes no call at all when the allowance is set to 0", async () => {
    process.env.DEMO_AI_DAILY_CALL_LIMIT = "0";

    await sweep();

    assert.equal(providerRequests, 0);
  });

  it("leaves a deployment without the demo uncapped and unrecorded", async () => {
    process.env.DEMO_AI_DAILY_CALL_LIMIT = "1";
    delete process.env.DEMO_USER_EMAIL;

    try {
      const result = await (await sweep()).json();

      assert.ok(providerRequests >= 3);
      assert.ok(result.failed >= 3);
      assert.equal(await prisma.auditLog.count({ where: { entity: allowanceEntity } }), 0);
    } finally {
      process.env.DEMO_USER_EMAIL = `demo-${suffix}@cap.test`;
    }
  });
});
