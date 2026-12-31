import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import { type CustomerVehicle, PrismaClient, type Task } from "../src/generated/prisma/client";
import {
  ConversationStatus,
  Department,
  MessageDirection,
  Priority,
  ProductEventType,
  Role,
  SmsConsentStatus,
  VehicleRelationship,
} from "../src/generated/prisma/enums";
import type { BriefToolbox, BriefToolTraceEntry } from "../src/lib/ai/brief-tools";
import { type AiOpsBriefInput, generateAiOpsBrief, MAX_BRIEF_TURNS } from "../src/lib/ai/ops-brief";
import { placeholderCustomerName } from "../src/lib/customer-identity";
import { remainingBlanks } from "../src/lib/templates";
import { draftWithReply } from "../src/lib/use-reply";
import { openOwnSchema } from "./own-schema";
import { postAs, signIn } from "./signed-in-request";

// The brief is a loop: the model may ask for a tool, is answered, and goes
// again. The provider here is a local stand-in that plays a script, one entry a
// turn, so these run the real client and the real loop with no key or network.

type Call = { id?: string; index?: number; name: string; arguments?: string; extra_content?: unknown };
type Turn = { calls: Call[] } | { brief: Record<string, unknown> } | { prose: string };
type Request = {
  tools?: Array<{ function: { name: string; parameters?: unknown } }>;
  tool_choice?: string;
  messages: Array<{ role: string; content: string | null; tool_calls?: unknown[]; tool_call_id?: string }>;
};

const brief = {
  summary: "Customer is waiting on a pickup time.",
  customerNeed: "A pickup time.",
  riskLevel: Priority.URGENT,
  riskReasons: ["Overdue follow-up."],
  escalationRecommended: true,
  escalationReason: "The promised call is late.",
  suggestedDepartment: null,
  suggestedNextAction: "Call the customer.",
  suggestedReply: "Hi Jordan, we are checking on this now.",
  suggestedTaskTitle: null,
  confidence: 80,
};

let provider: Server;
let requests: Request[] = [];
/** What the provider answers on each turn; the last entry repeats. */
let script: Turn[] = [];
/** Runs after a turn is received and before it is answered. */
let onRequest: (turn: number) => Promise<void> = async () => {};

before(async () => {
  provider = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) {
      body += chunk;
    }

    requests.push(JSON.parse(body));
    const turn = script[Math.min(requests.length, script.length) - 1];
    await onRequest(requests.length);

    const send = (delta: object, finish: string | null = null) =>
      response.write(
        `data: ${JSON.stringify({
          id: "chatcmpl-test",
          object: "chat.completion.chunk",
          created: 0,
          model: "test-model",
          choices: [{ index: 0, delta, finish_reason: finish }],
        })}\n\n`,
      );

    response.writeHead(200, { "content-type": "text/event-stream" });

    if (!("calls" in turn)) {
      send({ role: "assistant", content: "prose" in turn ? turn.prose : JSON.stringify(turn.brief) });
      send({}, "stop");
    } else {
      turn.calls.forEach((call, at) => {
        const { id = `call_${requests.length}_${at}`, index = at, name, arguments: args = "{}", ...rest } = call;
        // The name arrives first and the arguments in pieces after it, as they do from a provider.
        send({ tool_calls: [{ index, id, type: "function", function: { name, arguments: "" }, ...rest }] });
        for (const piece of args.match(/[\s\S]{1,5}/g) ?? []) {
          send({ tool_calls: [{ index, function: { arguments: piece } }] });
        }
      });
      send({}, "tool_calls");
    }

    response.end("data: [DONE]\n\n");
  });
  await new Promise<void>((resolve) => provider.listen(0, "127.0.0.1", resolve));
});

beforeEach(() => {
  requests = [];
  script = [{ brief }];
  onRequest = async () => {};
  process.env.OPENAI_API_KEY = "test-key";
  process.env.OPENAI_BASE_URL = `http://127.0.0.1:${(provider.address() as AddressInfo).port}/v1`;
});

afterEach(() => {
  delete process.env.OPENAI_API_KEY;
  delete process.env.OPENAI_BASE_URL;
});

after(() => new Promise((resolve) => provider.close(resolve)));

describe("the brief's tool loop", () => {
  const input: AiOpsBriefInput = {
    dealershipName: "Test Motors",
    conversation: {
      id: "c1",
      department: Department.SERVICE,
      status: ConversationStatus.WAITING_ON_STAFF,
      priority: Priority.NORMAL,
      subject: null,
      customer: { name: "Jordan", smsConsent: SmsConsentStatus.GRANTED, notes: null },
      messages: [],
      tasks: [
        { title: "Call Jordan", dueDate: new Date("2026-01-01T15:00:00Z"), status: "OPEN", priority: "HIGH" },
        { title: "Order pads", dueDate: new Date("2026-01-01T15:00:00Z"), status: "DONE", priority: "URGENT" },
        { title: "Send invoice", dueDate: new Date("2099-01-01T15:00:00Z"), status: "OPEN", priority: "LOW" },
      ],
    },
  };

  /** Answers every call with its own name, and records them. */
  function toolbox(run: BriefToolbox["run"] = async (_turn, name) => `"${name} result"`) {
    const ran: Array<[number, string, string]> = [];

    return {
      ran,
      trace: [],
      definitions: [{ type: "function" as const, function: { name: "look", description: "Looks." } }],
      run: (turn: number, name: string, args: string, signal: AbortSignal) => {
        ran.push([turn, name, args]);
        return run(turn, name, args, signal);
      },
    };
  }

  it("sends each result back and goes again, with the tools switched off on the last turn", async () => {
    script = [{ calls: [{ name: "look" }] }, { calls: [{ name: "look" }] }, { brief }];
    const tools = toolbox();
    const turns: number[] = [];

    const result = await generateAiOpsBrief(input, {
      toolbox: tools,
      beforeTurn: async (turn) => void turns.push(turn),
    });

    assert.equal(result.summary, brief.summary);
    assert.deepEqual(turns, [1, 2, 3]);
    assert.deepEqual(tools.ran, [
      [1, "look", "{}"],
      [2, "look", "{}"],
    ]);
    assert.deepEqual(
      requests.map((request) => request.tool_choice),
      ["auto", "auto", "none"],
    );
    assert.deepEqual(
      requests[2].messages.map((message) => message.role),
      ["system", "user", "assistant", "tool", "assistant", "tool"],
    );
    assert.deepEqual(requests[1].messages.at(-1), {
      role: "tool",
      tool_call_id: "call_1_0",
      content: '"look result"',
    });
  });

  it("counts the follow-ups for a model with tools, and lists them for a request made once", async () => {
    await generateAiOpsBrief(input, { toolbox: toolbox() });
    await generateAiOpsBrief(input, { toolbox: toolbox(), maxTurns: 1 });

    const [withTools, once] = requests.map((request) => JSON.parse(request.messages[1].content ?? ""));
    assert.deepEqual(withTools.followUps, { total: 3, open: 2, overdue: 1, highOrUrgent: 1 });
    assert.equal("tasks" in withTools, false);
    assert.equal(once.tasks.length, 3);
    assert.equal("followUps" in once, false);
    assert.equal("tools" in requests[1], false);
    assert.equal("tool_choice" in requests[1], false);
  });

  it("gives up on a model that never stops asking", async () => {
    script = [{ calls: [{ name: "look" }] }];
    const tools = toolbox();

    await assert.rejects(generateAiOpsBrief(input, { toolbox: tools }), /still asking for tools on its last turn/);

    assert.equal(requests.length, MAX_BRIEF_TURNS);
    assert.equal(tools.ran.length, MAX_BRIEF_TURNS - 1, "the last turn's call is not run");
  });

  it("gives up at the deadline while a tool is still running", async () => {
    script = [{ calls: [{ name: "look" }] }, { brief }];
    const started = Date.now();

    await assert.rejects(
      generateAiOpsBrief(input, { toolbox: toolbox(() => new Promise(() => {})), timeoutMs: 300 }),
      /did not finish the AI ops brief within 0.3 s/,
    );

    assert.ok(Date.now() - started < 5_000);
    assert.equal(requests.length, 1);
  });

  it("gives up at the deadline while a call is still being filed, and never makes it", async () => {
    await assert.rejects(
      generateAiOpsBrief(input, { toolbox: toolbox(), timeoutMs: 300, beforeTurn: () => new Promise(() => {}) }),
      /did not finish the AI ops brief within 0.3 s/,
    );

    assert.equal(requests.length, 0);
  });

  it("holds all the turns to one deadline between them", async () => {
    script = [{ calls: [{ name: "look" }] }, { calls: [{ name: "look" }] }, { brief }];
    // Each turn is inside the deadline; the three together are not.
    onRequest = () => new Promise((resolve) => setTimeout(resolve, 250));

    await assert.rejects(generateAiOpsBrief(input, { toolbox: toolbox(), timeoutMs: 600 }));
  });

  it("keeps parallel calls apart when the provider numbers them all 0, and returns what it signed", async () => {
    const signature = { google: { thought_signature: "signed" } };
    script = [
      {
        calls: [
          { id: "a", index: 0, name: "look", extra_content: signature },
          { id: "b", index: 0, name: "look" },
        ],
      },
      { brief },
    ];
    const tools = toolbox();

    await generateAiOpsBrief(input, { toolbox: tools });

    assert.equal(tools.ran.length, 2);
    assert.deepEqual(requests[1].messages[2].tool_calls, [
      { id: "a", type: "function", function: { name: "look", arguments: "{}" }, extra_content: signature },
      { id: "b", type: "function", function: { name: "look", arguments: "{}" } },
    ]);
  });
});

// Writes, so it runs only when TEST_DATABASE_URL names a migrated, disposable
// database. In a schema of its own (tests/own-schema.ts): its manager, overdue
// follow-up and urgent briefs would show in the Command Center another suite loads.
const databaseUrl = process.env.TEST_DATABASE_URL;

describe("the brief's tools", { skip: !databaseUrl && "TEST_DATABASE_URL is not set" }, () => {
  const suffix = randomUUID();
  let own: Awaited<ReturnType<typeof openOwnSchema>> | undefined;
  let prisma: PrismaClient;
  let runner: typeof import("../src/lib/ai/brief-runner");
  let failTasks = false;
  let traceTableMissing = false;
  const users: Record<"advisor" | "sales" | "manager", string> = { advisor: "", sales: "", manager: "" };
  let customerId = "";
  let conversationId = "";
  let task: Task;
  let vehicle: CustomerVehicle;
  let sameDepartmentId = "";
  let salesId = "";
  const templateIds: string[] = [];
  const phone = `+1555${suffix}`;

  before(async () => {
    process.env.DATABASE_URL = databaseUrl;
    own = await openOwnSchema(databaseUrl!, "loop");
    prisma = new PrismaClient({ adapter: own.adapter });
    // src/lib/prisma.ts takes the client already standing here.
    (globalThis as { prisma?: unknown }).prisma = prisma.$extends({
      query: {
        task: {
          async findMany({ args, query }) {
            if (failTasks) {
              throw new Error("the database went away");
            }

            return query(args);
          },
        },
        aiBriefTrace: {
          async create({ args, query }) {
            if (traceTableMissing) {
              throw new Error("The table `public.AiBriefTrace` does not exist in the current database.");
            }

            return query(args);
          },
        },
      },
    });
    runner = await import("../src/lib/ai/brief-runner");

    for (const [name, role, department] of [
      ["advisor", Role.SERVICE, Department.SERVICE],
      ["sales", Role.SALES, Department.SALES],
      ["manager", Role.MANAGER, null],
    ] as const) {
      const { id } = await prisma.user.create({
        data: { name, email: `${name}-${suffix}@loop.test`, passwordHash: "unused", role, department },
      });
      users[name] = id;
    }

    customerId = (
      await prisma.customer.create({
        data: {
          name: "Jordan",
          phone,
          smsConsent: SmsConsentStatus.GRANTED,
          vehicles: {
            create: { year: 2022, make: "Honda", model: "Rebel 500", mileage: 4200, relationship: VehicleRelationship.OWNED },
          },
        },
      })
    ).id;

    vehicle = await prisma.customerVehicle.findFirstOrThrow({ where: { customerId } });

    for (const [name, body] of [
      ["ready", "Hi {{customerName}}, your {{unit}} is checked in."],
      ["blank", "Hi {{customerName}}, pickup is until {{pickupTime}}."],
    ]) {
      const { id } = await prisma.template.create({
        data: { name: `${name} ${suffix}`, department: Department.SERVICE, body, variables: [] },
      });
      templateIds.push(id);
    }
  });

  beforeEach(async () => {
    failTasks = false;
    traceTableMissing = false;
    await prisma.user.updateMany({ where: { id: users.advisor }, data: { active: true } });
    await prisma.conversation.deleteMany({ where: { customerId } });

    const thread = (department: Department, assignedUserId: string, body: string) =>
      prisma.conversation.create({
        data: {
          customerId,
          department,
          assignedUserId,
          subject: `About: ${body}`,
          messages: {
            create: [
              { direction: MessageDirection.INBOUND, body },
              { direction: MessageDirection.INTERNAL, body: `Note: ${body}` },
            ],
          },
        },
      });

    conversationId = (await thread(Department.SERVICE, users.advisor, "Is my bike ready?")).id;
    sameDepartmentId = (await thread(Department.SERVICE, users.advisor, "The brakes squeal again.")).id;
    salesId = (await thread(Department.SALES, users.sales, "Keep my trade-in offer quiet.")).id;
    task = await prisma.task.create({
      data: {
        title: "Call Jordan about pickup",
        customerId,
        conversationId,
        department: Department.SERVICE,
        dueDate: new Date(Date.now() - 86_400_000),
        priority: Priority.HIGH,
      },
    });
  });

  after(async () => {
    try {
      await prisma?.$disconnect();
    } finally {
      await own?.drop();
    }
  });

  async function storedTrace() {
    const trace = await prisma.aiBriefTrace.findFirstOrThrow({ where: { conversationId } });

    return { ...trace, toolCalls: trace.toolCalls as unknown as BriefToolTraceEntry[] };
  }

  const run = (userId: string | null) => runner.generateAndSaveBrief({ conversationId, userId, source: "inbox" });

  it("answers one inbox request over several model turns and stores what it looked up", async () => {
    script = [
      { calls: [{ name: "get_follow_ups" }, { name: "get_customer_vehicles", arguments: "" }] },
      { calls: [{ name: "get_reply_templates" }] },
      { brief },
    ];
    const { POST } = await import("../src/app/api/ai/ops-brief/route");
    const response = await postAs(await signIn({ id: users.advisor, isDemo: false }), POST, { conversationId });
    const answer = JSON.parse((await response.text()).trim().split("\n").at(-1) ?? "");

    assert.equal(answer.insight.summary, brief.summary);
    assert.equal(requests.length, 3);

    const results = requests[2].messages.filter((message) => message.role === "tool");
    const [followUps, vehicles, templates] = results.map((message) => JSON.parse(message.content ?? ""));
    assert.equal(followUps[0].title, "Call Jordan about pickup");
    assert.equal(vehicles[0].model, "Rebel 500");
    const wording = templates.map((template: { body: string }) => template.body);
    assert.ok(wording.includes("Hi Jordan, your 2022 Honda Rebel 500 is checked in."));
    assert.ok(!wording.some((body: string) => body.includes("[")), "no template with a blank in it is offered");

    const trace = await storedTrace();
    assert.equal(trace.turns, 3);
    assert.equal(trace.aiInsightId, answer.insight.id);
    assert.equal(trace.requestedByUserId, users.advisor);
    assert.equal(trace.error, null);
    assert.deepEqual(
      trace.toolCalls.map(({ turn, tool, arguments: args, outcome }) => [turn, tool, args, outcome]),
      [
        [1, "get_follow_ups", "{}", "OK"],
        [1, "get_customer_vehicles", "{}", "OK"],
        [2, "get_reply_templates", "{}", "OK"],
      ],
    );
    // What the model was given, by the rows as they stood then.
    const tracedVehicle = {
      id: vehicle.id,
      mileage: 4200,
      relationship: "OWNED",
      updatedAt: vehicle.updatedAt.toISOString(),
    };
    assert.equal(trace.toolCalls[0].returned, 1);
    assert.deepEqual(trace.toolCalls[0].rows, {
      tasks: [
        {
          id: task.id,
          status: "OPEN",
          priority: "HIGH",
          dueDate: task.dueDate.toISOString(),
          updatedAt: task.updatedAt.toISOString(),
        },
      ],
    });
    assert.equal(trace.toolCalls[1].returned, 1);
    assert.deepEqual(trace.toolCalls[1].rows, { vehicles: [tracedVehicle] });
    assert.equal(trace.toolCalls[2].returned, templates.length);
    assert.deepEqual(trace.toolCalls[2].rows?.vehicles, [tracedVehicle], "the vehicle the wording was filled from");
    const template = await prisma.template.findUniqueOrThrow({ where: { id: templateIds[0] } });
    assert.deepEqual(
      trace.toolCalls[2].rows?.templates?.find(({ id }) => id === template.id),
      { id: template.id, updatedAt: template.updatedAt.toISOString() },
    );

    // The customer's words, name and number stay where they are, and so does the wording.
    const stored = JSON.stringify(trace);
    for (const text of ["Jordan", "Rebel", "checked in", "pickup", phone]) {
      assert.ok(!stored.includes(text), `the trace holds "${text}"`);
    }

    // The queue still ranks by the brief the loop wrote.
    const { getInboxData } = await import("../src/lib/data");
    const { conversations } = await getInboxData(
      { id: users.advisor, role: Role.SERVICE, department: Department.SERVICE },
      {},
    );
    const place = (id: string) => conversations.findIndex((row) => row.id === id);
    assert.ok(place(conversationId) < place(sameDepartmentId), "the urgent, escalated thread is above the unbriefed one");
  });

  it("refuses a tool for a staff member who cannot open the conversation", async () => {
    script = [{ calls: [{ name: "get_follow_ups" }] }, { brief }];

    const result = await run(users.sales);

    assert.ok(!result.ok);
    assert.equal(result.reason, "provider_failure");
    assert.equal(requests.length, 1, "nothing goes back to the model");
    assert.equal(await prisma.conversationAiInsight.count({ where: { conversationId } }), 0);
    const trace = await storedTrace();
    assert.equal(trace.toolCalls[0].outcome, "REFUSED");
    assert.equal(trace.toolCalls[0].rows, undefined);
    assert.equal(trace.aiInsightId, null);
    assert.match(trace.error ?? "", /access denied/);
  });

  it("asks again on every call, so a thread handed away part way stops being readable", async () => {
    script = [{ calls: [{ name: "get_follow_ups" }] }, { calls: [{ name: "get_customer_vehicles" }] }, { brief }];
    onRequest = async (turn) => {
      if (turn === 2) {
        await prisma.conversation.update({
          where: { id: conversationId },
          data: { department: Department.SALES, assignedUserId: users.sales },
        });
      }
    };

    assert.equal((await run(users.advisor)).ok, false);
    assert.deepEqual(
      (await storedTrace()).toolCalls.map((call) => call.outcome),
      ["OK", "REFUSED"],
    );
  });

  it("refuses a staff member whose account was switched off", async () => {
    script = [{ calls: [{ name: "get_follow_ups" }] }, { brief }];
    await prisma.user.update({ where: { id: users.advisor }, data: { active: false } });

    assert.equal((await run(users.advisor)).ok, false);
    assert.equal((await storedTrace()).toolCalls[0].outcome, "REFUSED");
  });

  for (const asker of ["advisor", "manager", "the scheduled sweep"] as const) {
    it(`reads nothing from the customer's other threads for a brief ${asker} asked for`, async () => {
      // A model that repeats everything it was told, so whatever reached it is in the saved brief.
      const repeated = { ...brief };
      script = [
        { calls: [{ name: "get_customer_vehicles" }, { name: "get_follow_ups" }, { name: "get_reply_templates" }] },
        { brief: repeated },
      ];
      onRequest = async (turn) => {
        if (turn === 2) {
          const told = requests[1].messages.filter((message) => message.role === "tool");
          repeated.summary = told.map((message) => message.content).join(" ").slice(0, 600);
        }
      };

      const result = await run(asker === "the scheduled sweep" ? null : users[asker]);

      assert.ok(result.ok);
      assert.match(result.insight.summary, /Rebel 500/);
      const everything = JSON.stringify([requests, result.insight, await storedTrace()]);
      for (const other of ["squeal", "trade-in offer", sameDepartmentId, salesId]) {
        assert.ok(!everything.includes(other), `"${other}" came from another thread`);
      }
    });
  }

  // The name Attend made up from the number is not one to greet anybody by. The
  // brief that looks everything up and the demo sweep's single request both leave the blank.
  for (const maxTurns of [MAX_BRIEF_TURNS, 1]) {
    it(`leaves a blank for a customer nobody has named in a brief of at most ${maxTurns} model call(s)`, async (t) => {
      const madeUp = placeholderCustomerName(phone);
      await prisma.customer.update({ where: { id: customerId }, data: { name: madeUp } });
      const nameless = await prisma.template.create({
        data: { name: `nameless ${suffix}`, department: Department.SERVICE, body: "Your {{unit}} is checked in.", variables: [] },
      });
      t.after(async () => {
        await prisma.customer.update({ where: { id: customerId }, data: { name: "Jordan" } });
        await prisma.template.delete({ where: { id: nameless.id } });
      });

      // A model that greets the customer with whatever its last request told it to write.
      const written = { ...brief };
      const lookups = ["get_follow_ups", "get_customer_vehicles", "get_reply_templates"].map((name) => ({ name }));
      script = maxTurns > 1 ? [{ calls: lookups }, { brief: written }] : [{ brief: written }];
      onRequest = async (turn) => {
        const blank = /\[customer[^\]]*\]/.exec(requests[turn - 1].messages[0].content ?? "")?.[0];
        written.suggestedReply = `Hi ${blank}, we are checking on this now.`;
      };

      const result = await runner.generateAndSaveBrief({ conversationId, userId: users.advisor, source: "inbox", maxTurns });

      assert.ok(result.ok);
      assert.equal(requests.length, script.length);
      assert.equal(JSON.parse(requests[0].messages[1].content ?? "").customer.name, null);
      const draft = draftWithReply({ body: "", blanks: [] }, result.insight.suggestedReply ?? "");
      assert.equal(draft.body, "Hi [customer name], we are checking on this now.");
      assert.deepEqual(remainingBlanks(draft.body, draft.blanks), ["[customer name]"], "Send is held");
      assert.ok(!JSON.stringify([requests, result.insight, await storedTrace()]).includes(madeUp));

      if (maxTurns > 1) {
        // Approved wording that greets the customer is not offered; the rest still is.
        const wording = JSON.parse(requests[1].messages.at(-1)?.content ?? "") as Array<{ body: string }>;
        assert.deepEqual(wording.map(({ body }) => body), ["Your 2022 Honda Rebel 500 is checked in."]);
      }
    });
  }

  for (const [label, calls, outcome] of [
    ["an unknown tool", [{ name: "delete_customer" }], "UNKNOWN_TOOL"],
    ["a name every object has", [{ name: "constructor" }], "UNKNOWN_TOOL"],
    ["an argument naming another conversation", [{ name: "get_follow_ups", arguments: '{"conversationId":"x"}' }], "BAD_ARGUMENTS"],
    ["arguments that are not JSON", [{ name: "get_follow_ups", arguments: "{oops" }], "BAD_ARGUMENTS"],
    ["more calls than a brief may make", Array.from({ length: 7 }, () => ({ name: "get_follow_ups" })), "TOO_MANY_CALLS"],
  ] as const) {
    it(`ends in no brief on ${label}`, async () => {
      script = [{ calls: [...calls] }, { brief }];

      const result = await run(users.advisor);

      assert.ok(!result.ok);
      assert.equal(result.reason, "provider_failure");
      assert.equal(requests.length, 1);
      assert.equal(await prisma.conversationAiInsight.count({ where: { conversationId } }), 0);
      assert.equal((await storedTrace()).toolCalls.at(-1)?.outcome, outcome);
    });
  }

  it("ends in no brief on a prose answer, and records none of its words", async () => {
    script = [{ prose: "Jordan, your bike is ready." }];

    const result = await run(users.advisor);

    assert.ok(!result.ok);
    assert.equal(result.reason, "provider_failure");
    assert.equal(await prisma.conversationAiInsight.count({ where: { conversationId } }), 0);
    const failure = await prisma.productEvent.findFirstOrThrow({
      where: { conversationId, type: ProductEventType.AI_INSIGHT_FAILED },
    });
    const { error } = await storedTrace();
    assert.ok(error);
    assert.ok(!error.includes("Jordan"));
    assert.ok(!JSON.stringify(failure.metadata).includes("Jordan"));
  });

  it("stores the record ids a refused call sent, and none of its text", async () => {
    const sending = (sent: Record<string, unknown>) => ({ name: "get_follow_ups", arguments: JSON.stringify(sent) });

    for (const [call, stored] of [
      [sending({ conversationId: salesId }), `(conversationId: ${salesId})`],
      [sending({ customer_id: customerId, Jordan: salesId }), `(customer_id: ${customerId}, (other): ${salesId})`],
      [{ ...sending({ conversationId: salesId }), name: "text_Jordan" }, `(conversationId: ${salesId})`],
      [sending({ conversationId: "Jordan", Jordan: 1, Jordan_Reyes: true }), "(conversationId: string, (other): number, (other): boolean)"],
      [sending({ conversationId: "Jordan, your bike is ready" }), "(conversationId: string)"],
      [sending({ customerId: "+15125550142" }), "(customerId: string)"],
      // Twenty-five lower-case letters and digits starting with "c", as an id is.
      [sending({ customerId: "callme5125550142afternoon" }), "(customerId: string)"],
      [sending({ conversationId: `${salesId} for Jordan` }), "(conversationId: string)"],
      [sending({ conversationId: `${salesId}\n` }), "(conversationId: string)"],
      [sending({ conversationId: [salesId] }), "(conversationId: object)"],
      [
        sending(Object.fromEntries(Array.from({ length: 1000 }, (_, at) => [`Jordan ${at}`, "Jordan ".repeat(20)]))),
        "((other): string, (other): string, (other): string, (other): string, (other): string, 995 more)",
      ],
      [{ name: "get_follow_ups", arguments: "Jordan, your bike is ready" }, "(not JSON)"],
      [{ name: "get_follow_ups", arguments: '["Jordan"]' }, "(not an object)"],
      [{ name: "Jordan" }, "{}"],
      [{ name: "text_Jordan_Reyes" }, "{}"],
    ] as const) {
      requests = [];
      script = [{ calls: [call] }];
      await prisma.aiBriefTrace.deleteMany({ where: { conversationId } });

      assert.equal((await run(users.advisor)).ok, false);

      const trace = await storedTrace();
      assert.equal(trace.toolCalls[0].arguments, stored);
      assert.ok(!JSON.stringify(trace).includes("Jordan"));
    }
  });

  it("keeps a call unfinished when its answer comes after the deadline", async () => {
    const { briefToolbox } = await import("../src/lib/ai/brief-tools");
    const tools = briefToolbox({ conversationId, staffUserId: users.advisor, dealershipName: null });
    const deadline = new AbortController();

    const late = tools.run(1, "get_follow_ups", "{}", deadline.signal);
    deadline.abort();
    await late;

    assert.equal(tools.trace[0].outcome, "UNFINISHED");
    assert.equal(tools.trace[0].rows, undefined);
  });

  it("ends in no brief when a tool fails", async () => {
    script = [{ calls: [{ name: "get_follow_ups" }] }, { brief }];
    onRequest = async () => {
      failTasks = true;
    };

    assert.equal((await run(users.advisor)).ok, false);
    assert.equal((await storedTrace()).toolCalls[0].outcome, "ERROR");
  });

  it("still saves the brief on a database without the trace table", async () => {
    traceTableMissing = true;
    script = [{ calls: [{ name: "get_follow_ups" }] }, { brief }];

    assert.equal((await run(users.advisor)).ok, true);
    assert.equal(await prisma.aiBriefTrace.count({ where: { conversationId } }), 0);
  });

  it("takes a call for every turn on the demo, and spends a last call on one whole request", async () => {
    script = [{ calls: [{ name: "get_follow_ups" }] }, { brief }];
    let left = 3;
    const demo = {
      sample: { customerName: "Jordan Lee", customerNotes: "", messageIds: [], taskIds: [task.id] },
      callsLeft: async () => left,
      takeCall: async () => (left -= 1) >= 0,
      settle: async () => {},
    };
    const ask = () => runner.generateAndSaveBrief({ conversationId, userId: users.advisor, source: "inbox", demo });

    assert.equal((await ask()).ok, true);
    assert.equal(left, 1);

    requests = [];
    script = [{ brief }];
    assert.equal((await ask()).ok, true);
    assert.equal(left, 0);
    assert.equal(requests.length, 1);
    assert.equal("tools" in requests[0], false);
    assert.match(requests[0].messages[1].content ?? "", /Call Jordan about pickup/);
  });
});
