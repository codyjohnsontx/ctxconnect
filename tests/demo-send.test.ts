import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { after, before, beforeEach, describe, it } from "node:test";
import { ConsentEventKind, ConsentMethod, ConversationStatus, Department, MessageDirection, Role } from "../src/generated/prisma/enums";
import { type Browser, postAs, signIn } from "./signed-in-request";

// A demo visitor's Send is a simulation, and the server is what makes it one.
// These call the real send route with Twilio fully configured and its package
// replaced by a recorder, so a demo send that got as far as making a client is
// caught here. The real account beside it proves the recorder would have
// noticed.
//
// It writes, so it runs only when TEST_DATABASE_URL names a migrated,
// disposable database, and is skipped otherwise.
const databaseUrl = process.env.TEST_DATABASE_URL;
const suffix = randomUUID();
const twilioEnv = {
  TWILIO_ACCOUNT_SID: "ACtest",
  TWILIO_AUTH_TOKEN: "test-token",
  TWILIO_PHONE_NUMBER: "+15125550199",
};

let prisma: typeof import("../src/lib/prisma").prisma;
let post: typeof import("../src/app/api/messages/send/route").POST;
let customerId = "";
let conversationId = "";
let advisorId = "";
let clientsMade = 0;
let textsSent: Array<{ body: string }> = [];

async function browserFor(isDemo: boolean): Promise<Browser> {
  return signIn({ id: advisorId, isDemo });
}

describe("the demo's send", { skip: !databaseUrl && "TEST_DATABASE_URL is not set" }, () => {
  before(async () => {
    process.env.DATABASE_URL = databaseUrl;
    Object.assign(process.env, twilioEnv);

    const require = createRequire(import.meta.url);
    const recorder = Object.assign(
      () => {
        clientsMade += 1;
        return {
          messages: {
            create: async (message: { body: string }) => {
              textsSent.push(message);
              return { sid: `SM${randomUUID()}` };
            },
            list: async () => [],
          },
        };
      },
      { __esModule: true },
    );
    Object.assign(recorder, { default: recorder });
    const twilioPath = require.resolve("twilio");
    require("twilio");
    require.cache[twilioPath]!.exports = recorder;

    prisma = (await import("../src/lib/prisma")).prisma;
    post = (await import("../src/app/api/messages/send/route")).POST;

    advisorId = (
      await prisma.user.create({
        data: {
          name: "advisor",
          email: `advisor-${suffix}@demo-send.test`,
          passwordHash: "unused",
          role: Role.SERVICE,
          department: Department.SERVICE,
        },
      })
    ).id;
    customerId = (await prisma.customer.create({ data: { name: "Demo Customer", phone: `+1556${suffix}` } })).id;
    conversationId = (
      await prisma.conversation.create({
        data: {
          customerId,
          assignedUserId: advisorId,
          department: Department.SERVICE,
          // Closed, so the AI sweep another suite runs over this database
          // never picks up a thread this one is about to delete.
          status: ConversationStatus.CLOSED,
          messages: { create: { direction: MessageDirection.INBOUND, body: "Is it ready?" } },
        },
      })
    ).id;

    const { recordConsentEvent } = await import("../src/lib/consent-ledger");
    await prisma.$transaction((tx) =>
      recordConsentEvent(tx, {
        customerId,
        kind: ConsentEventKind.GRANTED,
        method: ConsentMethod.VERBAL_AT_COUNTER,
        evidence: "Asked for texts at the counter.",
        recordedByUserId: advisorId,
        occurredAt: new Date(),
      }),
    );
  });

  beforeEach(() => {
    clientsMade = 0;
    textsSent = [];
  });

  after(async () => {
    for (const name of Object.keys(twilioEnv)) {
      delete process.env[name];
    }

    if (prisma) {
      // The customer and the advisor stay: a consent event cannot be deleted,
      // and it holds on to both.
      await prisma.auditLog.deleteMany({ where: { userId: advisorId } });
      await prisma.conversation.deleteMany({ where: { customerId } });
      await prisma.$disconnect();
    }
  });

  it("answers with the reply to show, never makes a Twilio client, and saves nothing", async () => {
    const response = await postAs(await browserFor(true), post, { conversationId, body: "  It is ready.  " });
    const payload = await response.json();

    assert.equal(response.status, 200);
    assert.equal(payload.demoReply.body, "It is ready.");
    assert.equal(clientsMade, 0);
    assert.equal(textsSent.length, 0);
    assert.equal(await prisma.message.count({ where: { conversationId, direction: MessageDirection.OUTBOUND } }), 0);
  });

  it("decides from the session, not from anything the request says", async () => {
    await postAs(await browserFor(true), post, { conversationId, body: "Hello", isDemo: false, demo: false });

    assert.equal(clientsMade, 0);
  });

  it("holds a demo reply to the same length and access rules", async () => {
    const browser = await browserFor(true);

    assert.equal((await postAs(browser, post, { conversationId, body: "a".repeat(1601) })).status, 400);
    assert.equal((await postAs(browser, post, { conversationId: "missing", body: "Hello" })).status, 404);
  });

  it("still texts a real account's customer through Twilio", async () => {
    const response = await postAs(await browserFor(false), post, { conversationId, body: "It is ready." });

    assert.equal((await response.json()).demoReply, undefined);
    assert.equal(response.status, 200);
    assert.ok(clientsMade > 0);
    assert.deepEqual(textsSent.map((text) => text.body), ["It is ready."]);
  });
});
