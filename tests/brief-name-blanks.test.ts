import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../src/generated/prisma/client";
import { ConsentEventKind, ConsentMethod, Department, MessageDirection, Priority } from "../src/generated/prisma/enums";
import { placeholderCustomerName } from "../src/lib/customer-identity";
import { remainingBlanks } from "../src/lib/templates";
import { draftWithReply } from "../src/lib/use-reply";

// A dealership nobody has named yet has no settings row. The brief used to be
// told it was "CTX MotoWorks", so the suggested reply introduced the advisor
// from the demo dealership and Send was enabled on it. A customer nobody has
// named yet was the same gap: the brief was given the "Unknown 4821" Attend
// files a new number under, and greeted them by it. This runs the whole path:
// the runner's own read, the request the model gets, the saved brief, and what
// the message box makes of its reply.
//
// The provider is a local stand-in that writes a reply the way the request
// tells it to: each name it was given, or else the blank it was told to leave.
// The settings read is answered by the client this hands the app, rather than
// by emptying a table every other suite on this database shares.
//
// It writes, so it runs only when TEST_DATABASE_URL names a migrated,
// disposable database, and is skipped otherwise. It deletes what it writes,
// except the customer and the consent event that lets them be texted: events are
// never deleted, and a customer with one cannot be.
const databaseUrl = process.env.TEST_DATABASE_URL;

type Runner = typeof import("../src/lib/ai/brief-runner");

const suffix = randomUUID();
// Ends in four letters, so no name below is this number's own placeholder.
const phone = `+1555${suffix}wxyz`;
let runner: Runner;
let prisma: PrismaClient;
let provider: Server;
let customerId = "";
let conversationId = "";
let settings: { dealershipName: string } | null = null;
let settingsReads = 0;

function replyFor(messages: Array<{ content: string }>) {
  const [system, user] = messages;
  const { customer, dealership } = JSON.parse(user.content) as {
    customer: { name: string | null };
    dealership: string | null;
  };
  const customerName = customer.name ?? /\[customer[^\]]*\]/.exec(system.content)?.[0];
  const dealershipName = dealership ?? /\[dealership[^\]]*\]/.exec(system.content)?.[0];

  return `Hi${customerName ? ` ${customerName}` : ""}, this is Alyssa${dealershipName ? ` at ${dealershipName}` : ""}.`;
}

async function suggestedReplyWith(stored: typeof settings) {
  settings = stored;
  settingsReads = 0;

  const result = await runner.generateAndSaveBrief({ conversationId, userId: null, source: "inbox" });

  assert.ok(result.ok, "the brief was not written");
  assert.equal(settingsReads, 1, "the runner no longer reads the dealership's settings here");

  return result.insight.suggestedReply ?? "";
}

describe("a brief for a dealership or a customer with no name on file", { skip: !databaseUrl && "TEST_DATABASE_URL is not set" }, () => {
  before(async () => {
    process.env.DATABASE_URL = databaseUrl;

    provider = createServer(async (request, response) => {
      let body = "";
      for await (const chunk of request) {
        body += chunk;
      }

      const content = JSON.stringify({
        summary: "Customer asked when the bike is ready.",
        customerNeed: "A pickup time.",
        riskLevel: Priority.NORMAL,
        riskReasons: [],
        escalationRecommended: false,
        escalationReason: null,
        suggestedDepartment: null,
        suggestedNextAction: "Text the customer.",
        suggestedReply: replyFor(JSON.parse(body).messages),
        suggestedTaskTitle: null,
        confidence: 80,
      });
      const chunk = (delta: object, finish: string | null) =>
        `data: ${JSON.stringify({
          id: "chatcmpl-test",
          object: "chat.completion.chunk",
          created: 0,
          model: "test-model",
          choices: [{ index: 0, delta, finish_reason: finish }],
        })}\n\n`;

      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(`${chunk({ role: "assistant", content }, null)}${chunk({}, "stop")}data: [DONE]\n\n`);
    });
    await new Promise<void>((resolve) => provider.listen(0, "127.0.0.1", resolve));

    process.env.OPENAI_API_KEY = "test-key";
    process.env.OPENAI_BASE_URL = `http://127.0.0.1:${(provider.address() as AddressInfo).port}/v1`;

    prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: databaseUrl }) });
    // src/lib/prisma.ts takes the client already standing here.
    (globalThis as { prisma?: unknown }).prisma = prisma.$extends({
      query: {
        dealershipSettings: {
          async findUnique() {
            settingsReads += 1;

            return settings;
          },
        },
      },
    });
    runner = await import("../src/lib/ai/brief-runner");
    const { recordConsentEvent } = await import("../src/lib/consent-ledger");

    const customer = await prisma.customer.create({ data: { name: "Jordan", phone } });
    customerId = customer.id;
    const conversation = await prisma.conversation.create({
      data: {
        customerId,
        department: Department.SERVICE,
        messages: { create: { direction: MessageDirection.INBOUND, body: "Is my bike ready?" } },
      },
      include: { messages: true },
    });
    conversationId = conversation.id;
    const [text] = conversation.messages;
    // A reply is only suggested to a customer who may be texted. Through the
    // ledger, because tests/consent-cache.test.ts checks every customer in this
    // database while this suite runs.
    await prisma.$transaction((tx) =>
      recordConsentEvent(tx, {
        customerId,
        kind: ConsentEventKind.GRANTED,
        method: ConsentMethod.CUSTOMER_TEXTED_FIRST,
        messageId: text.id,
        occurredAt: text.createdAt,
      }),
    );
  });

  after(async () => {
    try {
      if (prisma) {
        await prisma.productEvent.deleteMany({ where: { conversationId } });
        await prisma.conversation.deleteMany({ where: { id: conversationId } });
        await prisma.$disconnect();
      }
    } finally {
      if (provider?.listening) {
        await new Promise((resolve) => provider.close(resolve));
      }

      delete process.env.OPENAI_API_KEY;
      delete process.env.OPENAI_BASE_URL;
    }
  });

  it("reaches the message box as a blank, so Send is held", async () => {
    const reply = await suggestedReplyWith(null);
    const draft = draftWithReply({ body: "", blanks: [] }, reply);

    assert.equal(reply, "Hi Jordan, this is Alyssa at [dealership name].");
    assert.deepEqual(remainingBlanks(draft.body, draft.blanks), ["[dealership name]"]);
  });

  it("still names a dealership that has been configured, and Send is free", async () => {
    const reply = await suggestedReplyWith({ dealershipName: "Hill Country Moto" });
    const draft = draftWithReply({ body: "", blanks: [] }, reply);

    assert.equal(reply, "Hi Jordan, this is Alyssa at Hill Country Moto.");
    assert.deepEqual(remainingBlanks(draft.body, draft.blanks), []);
  });

  async function draftForCustomerNamed(name: string) {
    await prisma.customer.update({ where: { id: customerId }, data: { name } });

    return draftWithReply({ body: "", blanks: [] }, await suggestedReplyWith({ dealershipName: "Hill Country Moto" }));
  }

  it("leaves a blank for a customer still under the name Attend made up, so Send is held", async () => {
    const draft = await draftForCustomerNamed(placeholderCustomerName(phone));

    assert.equal(draft.body, "Hi [customer name], this is Alyssa at Hill Country Moto.");
    assert.deepEqual(remainingBlanks(draft.body, draft.blanks), ["[customer name]"]);
  });

  // Only the placeholder made from this customer's own number is a gap.
  for (const name of ["Unknown Pleasures", "Unknown 4821"]) {
    it(`greets a customer whose stored name is really "${name}", and Send is free`, async () => {
      const draft = await draftForCustomerNamed(name);

      assert.equal(draft.body, `Hi ${name}, this is Alyssa at Hill Country Moto.`);
      assert.deepEqual(remainingBlanks(draft.body, draft.blanks), []);
    });
  }
});
