import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, describe, it } from "node:test";
import { PrismaClient } from "../src/generated/prisma/client";
import { Department, MessageDirection, Priority, ProductEventType, Role } from "../src/generated/prisma/enums";
import { demoUnbriefedCustomerPhone } from "../src/lib/demo-fixtures";
import { openOwnSchema } from "./own-schema";
import { type Browser, postAs, runAs, signIn } from "./signed-in-request";

// Gemini's free tier allows 20 calls a day per Google project, so the demo's
// deployment counts every model call it makes - a visitor's brief, Run pass,
// the scheduled sweep and the reseed - against one daily allowance and stops
// at it. A refused call has to be refused before it reaches the provider, so
// this suite stands up a fake provider and counts what actually reached it.
//
// It writes, so it runs only when TEST_DATABASE_URL names a migrated,
// disposable database, and is skipped otherwise. CI's build job points it at
// its throwaway Postgres. It runs in a Postgres schema of its own, which
// tests/own-schema.ts explains: loading the Command Center raises alerts on
// every open thread it can see, other suites' threads included.
const databaseUrl = process.env.TEST_DATABASE_URL;

type DemoCap = typeof import("../src/lib/ai/demo-cap");
type Db = typeof import("../src/lib/prisma").prisma;

const suffix = randomUUID();
const cronSecret = `cron-${suffix}`;
let own: Awaited<ReturnType<typeof openOwnSchema>>;
let demoCap: DemoCap;
let prisma: Db;
let provider: Server;
let providerRequests = 0;
let providerBodies: string[] = [];
// The summary the provider answers with, or null for a refusal.
let providerSummary: string | null = null;
// Answers 503 with no body, as Gemini does while a model is overloaded.
let providerOverloaded = false;
// Stops the answer part way through the brief, after its first words.
let providerStopsEarly = false;
// Asks for the follow-ups on every turn that lets it.
let providerAsksForTools = false;
let customerId = "";
let advisorId = "";

/** Records every thread as it stands as the demo's sample ones, as the reseed does. */
async function recordAllAsSamples() {
  const { recordSampleThreads } = await import("../src/lib/ai/demo-sample");
  const conversations = await prisma.conversation.findMany({ include: { customer: true, messages: true, tasks: true } });

  await recordSampleThreads(
    Object.fromEntries(
      conversations.map(({ id, customer, messages, tasks }) => [
        id,
        {
          customerName: customer.name,
          customerNotes: customer.notes ?? "",
          messageIds: messages.map((message) => message.id),
          taskIds: tasks.map((task) => task.id),
        },
      ]),
    ),
  );
}

const allowanceEntity = "DemoAiAllowance";

const chunk = (delta: object, finish: string | null) =>
  `data: ${JSON.stringify({
    id: "chatcmpl-test",
    object: "chat.completion.chunk",
    created: 0,
    model: "test-model",
    choices: [{ index: 0, delta, finish_reason: finish }],
  })}\n\n`;

function streamedBrief(summary: string) {
  const content = JSON.stringify({
    summary,
    customerNeed: "An answer.",
    riskLevel: Priority.HIGH,
    riskReasons: ["Waiting on staff."],
    escalationRecommended: false,
    escalationReason: "",
    suggestedDepartment: Department.SERVICE,
    suggestedNextAction: "Call the customer.",
    suggestedReply: "",
    suggestedTaskTitle: "",
    confidence: 80,
  });

  return `${chunk({ role: "assistant", content }, null)}${chunk({}, "stop")}data: [DONE]\n\n`;
}

function streamedToolCall() {
  const call = { index: 0, id: "call_1", type: "function", function: { name: "get_follow_ups", arguments: "{}" } };

  return `${chunk({ role: "assistant", tool_calls: [call] }, null)}${chunk({}, "tool_calls")}data: [DONE]\n\n`;
}

/** The requests made about each of this suite's own three threads, whatever else a pass briefed. */
function requestsPerThread() {
  return [0, 1, 2].map((index) => providerBodies.filter((body) => body.includes(`Question ${index}`)));
}

async function sweep() {
  const { GET } = await import("../src/app/api/ai/sweep/route");

  return GET(new Request("http://localhost/api/ai/sweep", { headers: { authorization: `Bearer ${cronSecret}` } }));
}

describe("the demo's daily AI allowance", { skip: !databaseUrl && "TEST_DATABASE_URL is not set" }, () => {
  before(async () => {
    own = await openOwnSchema(databaseUrl!, "cap");
    // src/lib/prisma.ts uses the client already on globalThis, so this has to be
    // there before anything in src is imported.
    (globalThis as unknown as { prisma?: PrismaClient }).prisma = new PrismaClient({ adapter: own.adapter });

    // Refuses every call with a 400 unless a test gives it a brief to answer
    // with. The provider client does not retry a 400, so each brief attempted
    // is exactly one request here.
    provider = createServer(async (request, response) => {
      providerRequests += 1;
      let body = "";
      for await (const piece of request) {
        body += piece;
      }
      providerBodies.push(body);

      if (providerOverloaded) {
        response.writeHead(503).end();
        return;
      }

      if (providerAsksForTools && JSON.parse(body).tool_choice === "auto") {
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.end(streamedToolCall());
        return;
      }

      if (providerSummary !== null) {
        const brief = streamedBrief(providerSummary);

        response.writeHead(200, { "content-type": "text/event-stream" });
        // The whole text without its "stop": a brief nobody can call finished.
        response.end(providerStopsEarly ? brief.slice(0, brief.indexOf("\n\n") + 2) : brief);
        return;
      }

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

    await recordAllAsSamples();
  });

  beforeEach(async () => {
    providerRequests = 0;
    providerBodies = [];
    providerAsksForTools = false;
    providerSummary = null;
    providerOverloaded = false;
    providerStopsEarly = false;
    await prisma.auditLog.deleteMany({ where: { entity: { in: [allowanceEntity, "DemoAiBrief"] } } });
  });

  after(async () => {
    try {
      await prisma?.$disconnect();
      await own?.drop();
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
    const call = { source: "inbox", userId: null, conversationId: "c1" } as const;
    const yesterday = demoCap.demoAiAllowanceDay(new Date(Date.now() - 30 * 60 * 60 * 1000));

    await prisma.auditLog.create({ data: { action: "demo.ai.call", entity: allowanceEntity, entityId: yesterday } });
    assert.equal(await demoCap.demoAiCallsLeft(), 3);

    assert.equal(await demoCap.takeDemoAiCall(call), true);
    assert.equal(await demoCap.takeDemoAiCall(call), true);
    assert.equal(await demoCap.demoAiCallsLeft(), 1);

    assert.equal(await demoCap.takeDemoAiCall(call), true);
    assert.equal(await demoCap.takeDemoAiCall(call), false);
    assert.equal(await demoCap.demoAiCallsLeft(), 0);
  });

  it("stops the sweep at the allowance and counts a failed call as spent", async () => {
    process.env.DEMO_AI_DAILY_CALL_LIMIT = "2";

    const first = await (await sweep()).json();

    assert.equal(providerRequests, 2);
    assert.equal(first.briefed, 0);
    assert.equal(first.failed, 2);
    assert.equal(await demoCap.demoAiCallsLeft(), 0);
    assert.equal(first.stoppedBy, "demo_daily_cap");

    // Spent for the day: the next sweep reaches the provider not at all.
    const second = await (await sweep()).json();

    assert.equal(providerRequests, 2);
    assert.equal(second.failed, 0);
    assert.ok(second.deferred >= 3);
  });

  // The provider refuses the request that would finish each brief, so nothing is
  // saved and the threads stay unbriefed for the tests after these.
  describe("how many calls a brief takes", () => {
    beforeEach(() => {
      process.env.DEMO_AI_DAILY_CALL_LIMIT = "200";
      process.env.DEMO_AI_HOURLY_LIMIT = "50";
      process.env.AI_PASS_MAX_BRIEFS = "50";
      providerAsksForTools = true;
    });

    after(() => {
      delete process.env.DEMO_AI_HOURLY_LIMIT;
      delete process.env.AI_PASS_MAX_BRIEFS;
    });

    it("is one for the demo's sweep, sent whole and without tools", async () => {
      await sweep();

      for (const bodies of requestsPerThread()) {
        assert.equal(bodies.length, 1);
        const request = JSON.parse(bodies[0]);
        assert.equal("tools" in request, false);
        assert.ok(Array.isArray(JSON.parse(request.messages[1].content).tasks));
      }

      assert.equal(await prisma.auditLog.count({ where: { entity: allowanceEntity } }), providerRequests);
    });

    it("is up to three for a sweep outside the demo", async () => {
      delete process.env.DEMO_USER_EMAIL;

      try {
        await sweep();
      } finally {
        process.env.DEMO_USER_EMAIL = `demo-${suffix}@cap.test`;
      }

      assert.deepEqual(requestsPerThread().map((bodies) => bodies.length), [3, 3, 3]);
    });

    it("is up to three for a demo visitor's Run pass and their own brief", async () => {
      const { runAiBriefPass } = await import("../src/app/actions");
      const { POST } = await import("../src/app/api/ai/ops-brief/route");
      const visitor = await signIn({ id: advisorId, isDemo: true, signedInAt: Date.now() });

      await runAs(visitor, runAiBriefPass);
      assert.deepEqual(requestsPerThread().map((bodies) => bodies.length), [3, 3, 3]);

      providerBodies = [];
      const { id: conversationId } = await prisma.conversation.findFirstOrThrow({
        where: { customerId, messages: { some: { body: "Question 0" } } },
      });
      const nextVisitor = await signIn({ id: advisorId, isDemo: true, signedInAt: Date.now() + 1 });
      await (await postAs(nextVisitor, POST, { conversationId })).text();
      assert.deepEqual(requestsPerThread().map((bodies) => bodies.length), [3, 0, 0]);
    });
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

  // Every visitor meets the second conversation unbriefed and may have it
  // briefed in front of them, whoever was here before. In this suite because
  // it spends the same allowance, and two files counting it at once would
  // count each other's calls.
  describe("the conversation each visitor meets unbriefed", () => {
    let conversationId = "";
    let heldCustomerId = "";
    let visits = 0;

    const visitor = () => signIn({ id: advisorId, isDemo: true, signedInAt: Date.now() + (visits += 1) });

    async function askForBrief(browser: Browser) {
      const { POST } = await import("../src/app/api/ai/ops-brief/route");
      const response = await postAs(browser, POST, { conversationId });
      const events = (await response.text())
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));

      return { status: response.status, drafts: events.filter((event) => event.draft).length, ...events.at(-1) };
    }

    /** The brief this browser's inbox shows on the thread, and the thread's place in the queue. */
    async function onScreen(browser: Browser) {
      const { getInboxData } = await import("../src/lib/data");
      const { DEMO_BRIEF_COOKIE, heldBackBriefPhone } = await import("../src/lib/demo-visit");
      const { decode } = await import("next-auth/jwt");
      const session = await decode({ secret: "test-secret", token: browser.get("next-auth.session-token") });
      const user = {
        id: advisorId,
        role: Role.SERVICE,
        department: Department.SERVICE,
        isDemo: session?.isDemo,
        signedInAt: session?.signedInAt,
      };
      const data = await getInboxData(
        user,
        {},
        { selectedId: conversationId, heldBackBriefPhone: heldBackBriefPhone(user, browser.get(DEMO_BRIEF_COOKIE)) },
      );
      const place = data.conversations.findIndex((row) => row.id === conversationId);

      return {
        place,
        row: data.conversations[place].aiInsights[0]?.summary ?? null,
        panel: data.selectedConversation?.aiInsights[0]?.summary ?? null,
      };
    }

    before(async () => {
      heldCustomerId = (
        await prisma.customer.create({ data: { name: "Second Customer", phone: demoUnbriefedCustomerPhone } })
      ).id;
    });

    beforeEach(async () => {
      process.env.DEMO_AI_DAILY_CALL_LIMIT = "20";
      delete process.env.DEMO_AI_HOURLY_LIMIT;
      await prisma.conversation.deleteMany({ where: { customerId: heldCustomerId } });
      await prisma.productEvent.deleteMany({ where: { userId: advisorId } });
      conversationId = (
        await prisma.conversation.create({
          data: {
            customerId: heldCustomerId,
            assignedUserId: advisorId,
            department: Department.SERVICE,
            lastMessageAt: new Date(Date.now() - 60_000),
            messages: { create: { direction: MessageDirection.INBOUND, body: "Any update?" } },
            aiInsights: {
              create: {
                model: "seeded-demo",
                summary: "Saved brief.",
                customerNeed: "An answer.",
                riskLevel: Priority.URGENT,
                riskReasons: [],
                escalationRecommended: true,
                suggestedNextAction: "Call the customer.",
                confidence: 80,
              },
            },
          },
        })
      ).id;
      await recordAllAsSamples();
    });

    after(async () => {
      delete process.env.DEMO_AI_HOURLY_LIMIT;
      await prisma.conversation.deleteMany({ where: { customerId: heldCustomerId } });
      await prisma.productEvent.deleteMany({ where: { userId: advisorId } });
      await prisma.customer.deleteMany({ where: { id: heldCustomerId } });
    });

    it("writes a brief for each visitor, whoever has already had one", async () => {
      const [first, second] = [await visitor(), await visitor()];

      const before = await onScreen(first);
      assert.deepEqual(before, { place: 1, row: null, panel: null });

      providerSummary = "Written for the first visitor.";
      assert.equal((await askForBrief(first)).insight.summary, "Written for the first visitor.");
      assert.equal((await onScreen(first)).panel, "Written for the first visitor.");

      // The next visitor still meets it unbriefed and second, though the first
      // visitor's brief would rank it differently, and is
      // answered by the model rather than with the first visitor's brief.
      assert.deepEqual(await onScreen(second), before);
      providerSummary = "Written for the second visitor.";
      assert.equal((await askForBrief(second)).insight.summary, "Written for the second visitor.");
      assert.equal(providerRequests, 2);

      // Asking again is an ordinary request: the current brief, and no call.
      assert.equal((await askForBrief(second)).notice, "Brief is up to date.");
      assert.equal(providerRequests, 2);
    });

    for (const [cap, name] of [
      ["hourly", "DEMO_AI_HOURLY_LIMIT"],
      ["daily", "DEMO_AI_DAILY_CALL_LIMIT"],
    ] as const) {
      it(`shows the saved brief, and makes no call, once the ${cap} cap is spent`, async () => {
        process.env[name] = "0";
        providerSummary = "Never asked for.";
        const browser = await visitor();
        const answer = await askForBrief(browser);

        assert.equal(answer.status, 200);
        assert.equal(answer.insight.summary, "Saved brief.");
        assert.equal(answer.notice, demoCap.DEMO_SAVED_BRIEF_MESSAGES[`demo_${cap === "daily" ? "daily_" : ""}cap`]);
        assert.equal(providerRequests, 0);
        assert.equal((await onScreen(browser)).panel, "Saved brief.");
      });
    }

    /** The Command Center page as this browser is served it. */
    async function commandCenter(browser: Browser) {
      const { default: CommandCenterPage } = await import("../src/app/(app)/command-center/page");
      const { renderToStaticMarkup } = await import("react-dom/server");

      return renderToStaticMarkup(await runAs(browser, () => CommandCenterPage({ searchParams: Promise.resolve({}) })));
    }

    const highRiskCount = (html: string) =>
      Number(/>(\d+)<\/div><div[^>]*>High-risk briefs</.exec(html)?.[1]);

    it("keeps the saved brief off the Command Center until this visitor has asked", async () => {
      process.env.DEMO_AI_HOURLY_LIMIT = "0";
      const [asked, notAsked] = [await visitor(), await visitor()];
      const staff = await signIn({ id: advisorId, isDemo: false });

      await askForBrief(asked);

      const withoutIt = await commandCenter(notAsked);
      assert.ok(!withoutIt.includes("Saved brief."));

      for (const browser of [asked, staff]) {
        const withIt = await commandCenter(browser);

        assert.ok(withIt.includes("Saved brief."));
        assert.equal(highRiskCount(withIt), highRiskCount(withoutIt) + 1);
      }
    });

    it("leaves the thread for the visitor to brief when they press Run pass first", async () => {
      const { runAiBriefPass } = await import("../src/app/actions");
      process.env.DEMO_AI_HOURLY_LIMIT = "50";
      providerSummary = "Written by the pass.";
      // Behind its thread, so a pass that considered it would brief it.
      await prisma.conversationAiInsight.updateMany({
        where: { conversationId },
        data: { createdAt: new Date(Date.now() - 120_000) },
      });
      const briefs = () => prisma.conversationAiInsight.count({ where: { conversationId } });
      // Ahead of every other thread.
      const putFirst = () =>
        prisma.conversation.update({
          where: { id: conversationId },
          data: { lastMessageAt: new Date(Date.now() + 3_600_000) },
        });
      const browser = await visitor();

      await putFirst();
      // Two, which leaves this visit one brief of its three.
      process.env.AI_PASS_MAX_BRIEFS = "2";
      try {
        await runAs(browser, runAiBriefPass);
      } finally {
        delete process.env.AI_PASS_MAX_BRIEFS;
      }

      assert.equal(await briefs(), 1);
      assert.equal((await onScreen(browser)).panel, null);

      providerSummary = "Written in front of them.";
      assert.equal((await askForBrief(browser)).insight.summary, "Written in front of them.");

      // Staff press the same button and the thread is theirs like any other.
      // A pass takes the most recent threads up to its ceiling, and suites
      // running beside this one add threads too, so this one is put first.
      await putFirst();
      process.env.AI_PASS_MAX_BRIEFS = "1";
      try {
        await runAs(await signIn({ id: advisorId, isDemo: false }), runAiBriefPass);
      } finally {
        delete process.env.AI_PASS_MAX_BRIEFS;
      }
      assert.equal(await briefs(), 3);
    });

    // The live demo's failure on 2026-12-21: Gemini answered 503 for an
    // overloaded model, and the visitor got a red error with a saved brief
    // sitting in the database.
    describe("when the provider fails", () => {
      const failures = () =>
        prisma.productEvent.findMany({ where: { conversationId, type: ProductEventType.AI_INSIGHT_FAILED } });

      async function assertSavedBriefServed(answer: Awaited<ReturnType<typeof askForBrief>>) {
        assert.equal(answer.error, undefined);
        assert.equal(answer.insight.summary, "Saved brief.");
        assert.equal(answer.notice, demoCap.DEMO_PROVIDER_FAILURE_MESSAGE);
        // The visitor sees a brief, and the failure is on record all the same.
        assert.equal(providerRequests, 1);
        assert.equal(await prisma.auditLog.count({ where: { entity: allowanceEntity } }), 1);
        assert.deepEqual(
          (await failures()).map((event) => (event.metadata as { reason: string }).reason),
          ["provider_failure"],
        );
      }

      // Behind its thread, so asking again asks the model.
      const makeSavedBriefStale = () =>
        prisma.conversationAiInsight.updateMany({
          where: { conversationId },
          data: { createdAt: new Date(Date.now() - 120_000) },
        });

      it("answers the first press with the saved brief and says so", async () => {
        providerOverloaded = true;
        const browser = await visitor();

        await assertSavedBriefServed(await askForBrief(browser));
        assert.equal((await onScreen(browser)).panel, "Saved brief.");
      });

      it("answers a later press the same way", async () => {
        const browser = await visitor();
        process.env.DEMO_AI_DAILY_CALL_LIMIT = "0";
        await askForBrief(browser);
        await prisma.productEvent.deleteMany({ where: { userId: advisorId } });
        process.env.DEMO_AI_DAILY_CALL_LIMIT = "20";
        await makeSavedBriefStale();
        providerOverloaded = true;

        await assertSavedBriefServed(await askForBrief(browser));
      });

      it("replaces a half-written draft with the saved brief", async () => {
        providerSummary = "Half of a brief.";
        providerStopsEarly = true;

        const answer = await askForBrief(await visitor());

        assert.ok(answer.drafts > 0, "some of the brief was on screen");
        await assertSavedBriefServed(answer);
      });

      it("keeps the error on a thread with no saved brief", async () => {
        await prisma.conversationAiInsight.deleteMany({ where: { conversationId } });
        providerOverloaded = true;

        const answer = await askForBrief(await visitor());

        assert.equal(answer.error, "AI provider failed to generate a brief.");
        assert.equal(answer.status, 502);
        assert.equal(answer.insight, undefined);
      });

      it("keeps the error for a real account, saved brief or not", async () => {
        await makeSavedBriefStale();
        providerOverloaded = true;
        const answer = await askForBrief(await signIn({ id: advisorId, isDemo: false }));

        assert.equal(answer.error, "AI provider failed to generate a brief.");
        assert.equal(answer.status, 502);
        assert.equal(answer.insight, undefined);
      });
    });
  });
});
