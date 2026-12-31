import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, describe, it } from "node:test";
import { PrismaClient } from "../src/generated/prisma/client";
import { Department, MessageDirection, Priority, Role } from "../src/generated/prisma/enums";
import { openOwnSchema } from "./own-schema";
import { type Browser, postAs, runAs, signIn } from "./signed-in-request";

// The demo's limits on new briefs, held when many visitors ask at the same
// moment: calls a Pacific day, briefs an hour, and briefs a visit. Every request
// goes through the real route or action, and a provider on this machine counts
// what reached it.
//
// It writes, so it needs TEST_DATABASE_URL and is skipped without it, in a
// Postgres schema of its own (tests/own-schema.ts).
const databaseUrl = process.env.TEST_DATABASE_URL;

type Db = typeof import("../src/lib/prisma").prisma;
type ProviderRequest = {
  messages: Array<{ role: string; content: string | null }>;
  tool_choice?: string;
  tools?: unknown[];
  max_completion_tokens?: number;
};

const suffix = randomUUID();
const demoEmail = `demo-${suffix}@limits.test`;
const limitNames = ["DEMO_AI_DAILY_CALL_LIMIT", "DEMO_AI_HOURLY_LIMIT", "AI_PASS_MAX_BRIEFS"];

let own: Awaited<ReturnType<typeof openOwnSchema>>;
let prisma: Db;
let provider: Server;
let requests: ProviderRequest[] = [];
let advisorId = "";
let threads: string[] = [];
let visits = 0;
let phones = 0;
// What the provider does with one request. Set by a test; a brief otherwise.
let answer: (request: ProviderRequest) => string | null | Promise<string | null> = () => streamedBrief();

const chunk = (delta: object, finish: string | null) =>
  `data: ${JSON.stringify({
    id: "chatcmpl-test",
    object: "chat.completion.chunk",
    created: 0,
    model: "test-model",
    choices: [{ index: 0, delta, finish_reason: finish }],
  })}\n\n`;

/** One turn that asks for each of these tools. */
const streamedToolCalls = (...names: string[]) => {
  const calls = names.map((name, index) => ({
    index,
    id: `call_${index}`,
    type: "function",
    function: { name, arguments: "{}" },
  }));

  return `${chunk({ role: "assistant", tool_calls: calls }, null)}${chunk({}, "tool_calls")}data: [DONE]\n\n`;
};

const streamedBrief = () => {
  const content = JSON.stringify({
    summary: "A new brief.",
    customerNeed: "An answer.",
    riskLevel: Priority.NORMAL,
    riskReasons: [],
    escalationRecommended: false,
    escalationReason: null,
    suggestedDepartment: Department.SERVICE,
    suggestedNextAction: "Call the customer.",
    suggestedReply: null,
    suggestedTaskTitle: null,
    confidence: 80,
  });

  return `${chunk({ role: "assistant", content }, null)}${chunk({}, "stop")}data: [DONE]\n\n`;
};

/** A new sign-in to the demo account. */
const visitor = () => signIn({ id: advisorId, isDemo: true, signedInAt: Date.now() + (visits += 1) });

async function ask(browser: Browser, conversationId: string) {
  const { POST } = await import("../src/app/api/ai/ops-brief/route");
  const response = await postAs(browser, POST, { conversationId });
  const last = (await response.text()).trim().split("\n").at(-1) ?? "";

  return { status: response.status, ...JSON.parse(last) };
}

async function runPass(browser: Browser) {
  const { runAiBriefPass } = await import("../src/app/actions");

  return runAs(browser, runAiBriefPass);
}

const demoCap = () => import("../src/lib/ai/demo-cap");
const briefs = () => prisma.conversationAiInsight.count();
const callsFiled = () => prisma.auditLog.count({ where: { entity: "DemoAiAllowance" } });

/** Gives a thread a brief older than its last message. */
const saveOlderBrief = (conversationId: string) =>
  prisma.conversationAiInsight.create({
    data: {
      conversationId,
      model: "seeded-demo",
      summary: "The saved brief.",
      customerNeed: "An answer.",
      riskLevel: Priority.NORMAL,
      riskReasons: [],
      suggestedNextAction: "Call the customer.",
      confidence: 80,
      createdAt: new Date(Date.now() - 3_600_000),
    },
  });

describe("the demo's limits on new briefs", { skip: !databaseUrl && "TEST_DATABASE_URL is not set" }, () => {
  before(async () => {
    own = await openOwnSchema(databaseUrl!, "limits");
    (globalThis as unknown as { prisma?: PrismaClient }).prisma = new PrismaClient({ adapter: own.adapter });

    provider = createServer(async (request, response) => {
      let body = "";
      for await (const piece of request) {
        body += piece;
      }
      const asked = JSON.parse(body) as ProviderRequest;
      requests.push(asked);
      // Long enough that requests sent together are all open at once.
      await new Promise((resolve) => setTimeout(resolve, 50));
      const answered = await answer(asked);

      if (answered === null) {
        response.writeHead(503).end();
        return;
      }

      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(answered);
    });
    await new Promise<void>((resolve) => provider.listen(0, "127.0.0.1", resolve));

    process.env.OPENAI_API_KEY = "test-key";
    process.env.OPENAI_BASE_URL = `http://127.0.0.1:${(provider.address() as AddressInfo).port}/v1`;
    process.env.DEMO_USER_EMAIL = demoEmail;

    prisma = (await import("../src/lib/prisma")).prisma;
    advisorId = (
      await prisma.user.create({
        data: {
          name: "Demo Advisor",
          email: demoEmail,
          passwordHash: "unused",
          role: Role.SERVICE,
          department: Department.SERVICE,
        },
      })
    ).id;
  });

  beforeEach(async () => {
    requests = [];
    answer = () => streamedBrief();
    for (const name of limitNames) {
      delete process.env[name];
    }
    await prisma.auditLog.deleteMany();
    await prisma.productEvent.deleteMany();
    await prisma.task.deleteMany();
    await prisma.conversation.deleteMany();

    threads = [];
    const samples: Record<string, { customerName: string; customerNotes: string; messageIds: string[]; taskIds: string[] }> = {};
    for (let index = 0; index < 12; index += 1) {
      const customer = { name: "Sample Customer", notes: "Sample customer notes." };
      const { id, messages, tasks, customerId } = await prisma.conversation.create({
        data: {
          customer: { create: { ...customer, phone: `+1555${suffix}-${(phones += 1)}` } },
          assignedUser: { connect: { id: advisorId } },
          department: Department.SERVICE,
          lastMessageAt: new Date(Date.now() - 60_000),
          messages: { create: { direction: MessageDirection.INBOUND, body: `Question ${index}` } },
        },
        include: { messages: true, tasks: true },
      });
      const task = await prisma.task.create({
        data: {
          title: "Sample follow-up",
          customerId,
          conversationId: id,
          assignedUserId: advisorId,
          department: Department.SERVICE,
          dueDate: new Date(Date.now() + 3_600_000),
        },
      });
      samples[id] = {
        customerName: customer.name,
        customerNotes: customer.notes,
        messageIds: messages.map((message) => message.id),
        taskIds: [...tasks, task].map(({ id: taskId }) => taskId),
      };
      threads.push(id);
    }
    await (await import("../src/lib/ai/demo-sample")).recordSampleThreads(samples);
  });

  after(async () => {
    try {
      await prisma?.$disconnect();
      await own?.drop();
    } finally {
      if (provider?.listening) {
        await new Promise((resolve) => provider.close(resolve));
      }

      for (const name of ["OPENAI_API_KEY", "OPENAI_BASE_URL", "DEMO_USER_EMAIL", "CRON_SECRET", ...limitNames]) {
        delete process.env[name];
      }
    }
  });

  it("makes exactly the day's calls when more visitors ask at once", async () => {
    process.env.DEMO_AI_DAILY_CALL_LIMIT = "5";
    process.env.DEMO_AI_HOURLY_LIMIT = "50";

    await Promise.all(threads.map(async (id) => ask(await visitor(), id)));

    assert.equal(requests.length, 5);
  });

  it("writes exactly the hour's briefs when more visitors ask at once", async () => {
    process.env.DEMO_AI_DAILY_CALL_LIMIT = "50";

    await Promise.all(threads.map(async (id) => ask(await visitor(), id)));

    assert.equal(requests.length, 5);
    assert.equal(await briefs(), 5);
  });

  it("holds the day's calls across briefs, Run pass and the scheduled sweep together", async () => {
    process.env.DEMO_AI_DAILY_CALL_LIMIT = "7";
    process.env.DEMO_AI_HOURLY_LIMIT = "50";
    process.env.CRON_SECRET = "cron";
    // Every brief looks something up first, so each is two calls.
    answer = ({ messages, tools }) =>
      tools && messages.every(({ role }) => role !== "tool") ? streamedToolCalls("get_follow_ups") : streamedBrief();
    const { GET } = await import("../src/app/api/ai/sweep/route");
    const sweep = () => GET(new Request("http://localhost/", { headers: { authorization: "Bearer cron" } }));

    await Promise.all([
      sweep(),
      sweep(),
      runPass(await visitor()),
      runPass(await visitor()),
      ...threads.slice(0, 6).map(async (id) => ask(await visitor(), id)),
    ]);

    assert.equal(requests.length, 7);
    assert.equal(await callsFiled(), 7);
  });

  it("does not reach the provider when the call cannot be counted", async () => {
    await prisma.$executeRawUnsafe(
      `CREATE FUNCTION refuse_call() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'refused by the test'; END $$ LANGUAGE plpgsql`,
    );
    await prisma.$executeRawUnsafe(
      `CREATE TRIGGER refuse_call BEFORE INSERT ON "AuditLog" FOR EACH ROW WHEN (NEW."action" = 'demo.ai.call') EXECUTE FUNCTION refuse_call()`,
    );

    try {
      assert.equal((await ask(await visitor(), threads[0])).status, 502);
      assert.equal(requests.length, 0);
    } finally {
      await prisma.$executeRawUnsafe(`DROP TRIGGER refuse_call ON "AuditLog"`);
    }
  });

  describe("when another request takes the day's last call part way through a brief", () => {
    beforeEach(async () => {
      process.env.DEMO_AI_DAILY_CALL_LIMIT = "2";
      const { takeDemoAiCall } = await demoCap();
      answer = async () => {
        await takeDemoAiCall({ source: "inbox", userId: null, conversationId: "another" });

        return streamedToolCalls("get_follow_ups");
      };
    });

    it("answers with the saved brief and a sentence, and saves nothing", async () => {
      await saveOlderBrief(threads[0]);
      const answered = await ask(await visitor(), threads[0]);

      assert.equal(requests.length, 1);
      assert.equal(answered.error, undefined);
      assert.equal(answered.insight.summary, "The saved brief.");
      assert.equal(answered.notice, (await demoCap()).DEMO_SAVED_BRIEF_MESSAGES.demo_daily_cap);
      assert.equal(await briefs(), 1);
    });

    it("counts that brief as failed in Run pass, apart from the ones it never reached", async () => {
      assert.equal(
        await runPass(await visitor()),
        `AI pass over 12 conversations: 0 briefed, 1 failed, 11 not briefed. ${(await demoCap()).DEMO_LIMIT_MESSAGES.demo_daily_cap}`,
      );
    });

    it("answers with the day's sentence when the thread has no saved brief", async () => {
      const answered = await ask(await visitor(), threads[0]);

      assert.equal(requests.length, 1);
      assert.equal(answered.error, (await demoCap()).DEMO_LIMIT_MESSAGES.demo_daily_cap);
      assert.equal(answered.reason, "demo_daily_cap");
      assert.equal(await briefs(), 0);
    });
  });

  describe("the hour's briefs", () => {
    beforeEach(() => {
      process.env.DEMO_AI_HOURLY_LIMIT = "1";
    });

    it("are not used up by a brief the provider failed to write", async () => {
      answer = () => null;
      assert.equal((await ask(await visitor(), threads[0])).status, 502);

      answer = () => streamedBrief();
      assert.equal((await ask(await visitor(), threads[1])).insight.summary, "A new brief.");
      assert.equal((await ask(await visitor(), threads[2])).reason, "demo_cap");
    });

    it("are not used up, nor the visit's, when no key is configured", async () => {
      const key = process.env.OPENAI_API_KEY;
      const browser = await visitor();
      delete process.env.OPENAI_API_KEY;

      try {
        assert.equal((await ask(browser, threads[0])).status, 503);
      } finally {
        process.env.OPENAI_API_KEY = key;
      }

      assert.equal(await prisma.auditLog.count({ where: { entity: "DemoAiBrief" } }), 0);
    });

    it("are given back an hour later by a request that never finished", async () => {
      const { reserveDemoBrief } = await demoCap();
      const reserve = () =>
        reserveDemoBrief({ source: "inbox", userId: advisorId, visit: "left", conversationId: threads[0] });

      assert.equal((await reserve()).ok, true);
      assert.equal((await ask(await visitor(), threads[1])).reason, "demo_cap");

      await prisma.auditLog.updateMany({
        where: { entity: "DemoAiBrief" },
        data: { createdAt: new Date(Date.now() - 61 * 60_000) },
      });
      assert.equal((await ask(await visitor(), threads[1])).insight.summary, "A new brief.");
    });
  });

  describe("one visit", () => {
    beforeEach(() => {
      process.env.DEMO_AI_DAILY_CALL_LIMIT = "50";
      process.env.DEMO_AI_HOURLY_LIMIT = "50";
    });

    it("has three new briefs, then the saved one, and the next visit starts fresh", async () => {
      const { DEMO_LIMIT_MESSAGES, DEMO_SAVED_BRIEF_MESSAGES } = await demoCap();
      const browser = await visitor();
      await saveOlderBrief(threads[3]);

      for (const id of threads.slice(0, 3)) {
        assert.equal((await ask(browser, id)).insight.summary, "A new brief.");
        // Asked again, the stored brief is served and nothing is counted.
        assert.equal((await ask(browser, id)).notice, "Brief is up to date.");
      }

      const fourth = await ask(browser, threads[3]);
      assert.equal(fourth.status, 200);
      assert.equal(fourth.insight.summary, "The saved brief.");
      assert.equal(fourth.notice, DEMO_SAVED_BRIEF_MESSAGES.demo_visit_cap);

      const unbriefed = await ask(browser, threads[4]);
      assert.equal(unbriefed.status, 429);
      assert.equal(unbriefed.error, DEMO_LIMIT_MESSAGES.demo_visit_cap);
      assert.equal(await runPass(browser), DEMO_LIMIT_MESSAGES.demo_visit_cap);
      assert.equal(requests.length, 3);

      assert.equal((await ask(await visitor(), threads[3])).insight.summary, "A new brief.");
      assert.equal(requests.length, 4);
    });

    it("is counted by the signed session, not by a cookie the app sets", async () => {
      const browser = await visitor();
      await runPass(browser);
      const session = new Map([...browser].filter(([name]) => name.includes("session-token")));

      assert.equal((await ask(session, threads[0])).reason, "demo_visit_cap");
    });

    it("has three whatever it asks for at once, Run pass included", async () => {
      const browser = await visitor();

      await Promise.all([runPass(browser), runPass(browser), ...threads.map((id) => ask(browser, id))]);

      assert.equal(requests.length, 3);
      assert.equal(await briefs(), 3);
    });

    it("is told when Run pass stops at its limit", async () => {
      const { DEMO_LIMIT_MESSAGES } = await demoCap();

      assert.equal(
        await runPass(await visitor()),
        `AI pass over 12 conversations: 3 briefed, 9 not briefed. ${DEMO_LIMIT_MESSAGES.demo_visit_cap}`,
      );
    });

    it("counts a brief that failed after a model call", async () => {
      const browser = await visitor();
      answer = () => null;

      for (const id of threads.slice(0, 3)) {
        await ask(browser, id);
      }

      assert.equal((await ask(browser, threads[3])).reason, "demo_visit_cap");
      assert.equal(requests.length, 3);
    });

    it("is not counted for a real account", async () => {
      const staff = await signIn({ id: advisorId, isDemo: false });

      for (const id of threads.slice(0, 5)) {
        assert.equal((await ask(staff, id)).insight.summary, "A new brief.");
      }

      assert.equal(await callsFiled(), 0);
      assert.equal(await prisma.auditLog.count({ where: { entity: "DemoAiBrief" } }), 0);
    });

    it("has a name of its own when two sign-ins begin in the same millisecond", async () => {
      const { authOptions } = await import("../src/lib/auth");
      const { demoVisit } = await import("../src/lib/demo-visit");
      const signInAt = async (email: string) => {
        const token = await authOptions.callbacks!.jwt!({
          token: {},
          user: { id: advisorId, email, role: Role.SERVICE, department: Department.SERVICE, signedInAt: 1 },
          account: null,
        });
        const session = await authOptions.callbacks!.session!({
          session: { user: {}, expires: "" },
          token,
        } as unknown as Parameters<NonNullable<NonNullable<typeof authOptions.callbacks>["session"]>>[0]);

        return demoVisit(session.user as Parameters<typeof demoVisit>[0]);
      };

      const [first, second] = [await signInAt(demoEmail), await signInAt(demoEmail)];
      assert.ok(first && second && first !== second);
      assert.equal(await signInAt("staff@limits.test"), null);
    });
  });

  it("limits the output of every demo call, whatever the model", async () => {
    const { BRIEF_MAX_OUTPUT_TOKENS } = await import("../src/lib/ai/ops-brief");
    process.env.OPENAI_MODEL = "a-model-with-no-effort-setting";

    try {
      await ask(await visitor(), threads[0]);
      assert.equal(requests[0].max_completion_tokens, BRIEF_MAX_OUTPUT_TOKENS);
      assert.equal("reasoning_effort" in requests[0], false);
    } finally {
      delete process.env.OPENAI_MODEL;
    }
  });

  describe("what the demo's model reads", () => {
    const form = (fields: Record<string, string>) => {
      const data = new FormData();
      Object.entries(fields).forEach(([name, value]) => data.set(name, value));

      return data;
    };
    // One marker for each thing a visitor can type and save.
    const typed = { note: "TYPED-NOTE", name: "TYPED-NAME", notes: "TYPED-DETAILS", title: "TYPED-TITLE", more: "TYPED-MORE" };

    async function typeEverything(browser: Browser, conversationId: string) {
      const actions = await import("../src/app/actions");
      const { customerId } = await prisma.conversation.findUniqueOrThrow({ where: { id: conversationId } });

      await runAs(browser, () => actions.addInternalNote(form({ conversationId, body: typed.note })));
      await runAs(browser, () => actions.updateCustomerProfile(form({ customerId, name: typed.name, notes: typed.notes })));
      await runAs(browser, () =>
        actions.createTask(
          form({
            customerId,
            conversationId,
            title: typed.title,
            description: typed.more,
            assignedUserId: "unassigned",
            department: Department.SERVICE,
            priority: Priority.HIGH,
            dueAt: new Date().toISOString(),
          }),
        ),
      );
      await prisma.template.deleteMany();
      await prisma.template.create({
        data: { name: "Hello", department: Department.SERVICE, body: "Hi {{customerName}}.", variables: [] },
      });
    }

    const readsEverything = ({ messages }: ProviderRequest) =>
      messages.every(({ role }) => role !== "tool")
        ? streamedToolCalls("get_follow_ups", "get_customer_vehicles", "get_reply_templates")
        : streamedBrief();
    const sent = () => JSON.stringify(requests);

    it("is the sample text, and never what a visitor typed", async () => {
      const browser = await visitor();
      const [asked, passed] = threads;
      await typeEverything(browser, asked);
      answer = readsEverything;

      const answered = await ask(browser, asked);

      assert.equal(requests.length, 2);
      for (const marker of Object.values(typed)) {
        assert.ok(!sent().includes(marker), `${marker} was sent`);
      }
      for (const sample of ["Question 0", "Sample Customer", "Sample customer notes.", "Sample follow-up", "Hi Sample Customer."]) {
        assert.ok(sent().includes(sample), `${sample} was not sent`);
      }
      assert.equal(answered.notice, (await demoCap()).DEMO_SAMPLE_TEXT_MESSAGE);

      // The same for the thread a pass or the sweep briefs.
      requests = [];
      await typeEverything(browser, passed);
      await prisma.conversation.deleteMany({ where: { id: { notIn: [passed] } } });
      await runPass(browser);
      process.env.CRON_SECRET = "cron";
      await prisma.conversationAiInsight.deleteMany();
      const { GET } = await import("../src/app/api/ai/sweep/route");
      await GET(new Request("http://localhost/", { headers: { authorization: "Bearer cron" } }));

      assert.equal(requests.length, 3);
      for (const marker of Object.values(typed)) {
        assert.ok(!sent().includes(marker), `${marker} was sent`);
      }
    });

    it("leaves what a visitor typed on their screen", async () => {
      const browser = await visitor();
      await typeEverything(browser, threads[0]);
      const { getInboxData } = await import("../src/lib/data");
      const shown = JSON.stringify(
        await getInboxData({ id: advisorId, role: Role.SERVICE, department: Department.SERVICE }, {}, { selectedId: threads[0] }),
      );

      for (const marker of [typed.note, typed.name, typed.notes, typed.title]) {
        assert.ok(shown.includes(marker), `${marker} is not shown`);
      }
    });

    it("still includes staff's own text for a real account", async () => {
      const staff = await signIn({ id: advisorId, isDemo: false });
      await typeEverything(staff, threads[0]);
      answer = readsEverything;

      await ask(staff, threads[0]);

      for (const marker of [typed.note, typed.name, typed.notes, typed.title]) {
        assert.ok(sent().includes(marker), `${marker} was not sent`);
      }
    });

    it("is nothing at all on a thread the seed did not write", async () => {
      const { DEMO_LIMIT_MESSAGES } = await demoCap();
      const { id } = await prisma.conversation.create({
        data: {
          customer: { create: { name: "Somebody Else", phone: `+1555${suffix}-${(phones += 1)}` } },
          assignedUser: { connect: { id: advisorId } },
          department: Department.SERVICE,
          messages: { create: { direction: MessageDirection.INBOUND, body: "Not a sample." } },
        },
      });

      assert.equal((await ask(await visitor(), id)).error, DEMO_LIMIT_MESSAGES.demo_sample_only);
      await prisma.conversation.deleteMany({ where: { id: { not: id } } });
      assert.match(await runPass(await visitor()), /^Nothing/);
      assert.equal(requests.length, 0);
    });

    it("waits for the seed's record, and says so", async () => {
      const { DEMO_LIMIT_MESSAGES, DEMO_SAVED_BRIEF_MESSAGES } = await demoCap();
      const browser = await visitor();
      await prisma.auditLog.deleteMany({ where: { entity: "DemoSampleThreads" } });
      await saveOlderBrief(threads[0]);

      assert.equal(await runPass(browser), DEMO_LIMIT_MESSAGES.demo_not_ready);
      assert.equal((await ask(browser, threads[0])).notice, DEMO_SAVED_BRIEF_MESSAGES.demo_not_ready);
      assert.equal((await ask(browser, threads[1])).error, DEMO_LIMIT_MESSAGES.demo_not_ready);
      assert.equal(requests.length, 0);
    });

    it("is every message and follow-up the seed writes", async () => {
      const { seedDemoData } = await import("../src/lib/demo-seed");
      const { sampleThreads } = await import("../src/lib/ai/demo-sample");
      process.env.SEED_AI_BRIEFS = "false";

      try {
        await seedDemoData(prisma);
      } finally {
        delete process.env.SEED_AI_BRIEFS;
      }

      const samples = await sampleThreads();
      const seeded = await prisma.conversation.findMany({
        where: { id: { notIn: threads } },
        include: { customer: true, messages: true, tasks: true },
      });

      assert.ok(seeded.length > 10);
      for (const { id, customer, messages, tasks } of seeded) {
        assert.deepEqual(
          { ...samples[id], messageIds: samples[id].messageIds.toSorted(), taskIds: samples[id].taskIds.toSorted() },
          {
            customerName: customer.name,
            customerNotes: customer.notes,
            messageIds: messages.map((message) => message.id).toSorted(),
            taskIds: tasks.map((task) => task.id).toSorted(),
          },
        );
      }
    });
  });
});
