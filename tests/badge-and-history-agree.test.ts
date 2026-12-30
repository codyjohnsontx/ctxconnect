import assert from "node:assert/strict";
import { randomInt, randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { PrismaPg } from "@prisma/adapter-pg";
import type { ReactElement } from "react";
import type { InboxView } from "../src/components/inbox-view";
import { PrismaClient } from "../src/generated/prisma/client";
import { Department, Role } from "../src/generated/prisma/enums";
import { cachedConsentState, describeConsent } from "../src/lib/consent";
import { type Browser, runAs, signIn } from "./signed-in-request";

// A conversation's page reads the customer, then the consent history. A text
// committed between the two once left "Texting allowed" above "Opted out" until
// the next load. This runs the page itself and commits a real inbound text
// right after the read of the customer.
//
// It writes, so it runs only when TEST_DATABASE_URL names a migrated, disposable
// database. A customer with consent events cannot be deleted, so rows stay.
const databaseUrl = process.env.TEST_DATABASE_URL;

describe("the consent badge and history on a conversation's page", { skip: !databaseUrl && "TEST_DATABASE_URL is not set" }, () => {
  const suffix = randomUUID().slice(0, 8);
  let prisma: PrismaClient;
  let page: typeof import("../src/app/(app)/inbox/[conversationId]/page");
  let inbound: typeof import("../src/lib/inbound-text");
  let browser: Browser;
  let advisorId = "";
  let betweenReads: (() => Promise<unknown>) | null = null;
  let historyFails = false;

  before(async () => {
    process.env.DATABASE_URL = databaseUrl;
    prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: databaseUrl }) });
    // src/lib/prisma.ts takes the client already standing here.
    (globalThis as { prisma?: unknown }).prisma = prisma.$extends({
      query: {
        conversation: {
          async findFirst({ args, query }) {
            const thread = await query(args);
            const write = betweenReads;
            betweenReads = null;
            await write?.();

            return thread;
          },
        },
        customer: {
          async findUnique({ args, query }) {
            if (historyFails && args.select?.consentEvents) {
              throw new Error("The history read failed.");
            }

            return query(args);
          },
        },
      },
    });
    page = await import("../src/app/(app)/inbox/[conversationId]/page");
    inbound = await import("../src/lib/inbound-text");

    const advisor = await prisma.user.create({
      data: {
        name: `Badge and history ${suffix}`,
        email: `badge-and-history-${suffix}@example.test`,
        passwordHash: "x",
        role: Role.SERVICE,
        department: Department.SERVICE,
      },
    });
    advisorId = advisor.id;
    browser = await signIn({ id: advisorId, isDemo: false });
  });

  after(async () => {
    await prisma?.$disconnect();
  });

  /** A customer with a thread and nothing on their consent record. */
  async function newCustomer() {
    const customer = await prisma.customer.create({
      data: { name: `Badge and history ${suffix}`, phone: `+1777${randomInt(1_000_000, 9_999_999)}` },
    });
    const conversation = await prisma.conversation.create({
      data: { customerId: customer.id, department: Department.SERVICE, assignedUserId: advisorId },
    });

    return { phone: customer.phone, conversationId: conversation.id };
  }

  const receive = (from: string, body: string) =>
    prisma.$transaction((tx) =>
      inbound.recordInboundText(tx, { from, body, twilioSid: `SM${randomUUID()}`, mediaUrl: null, numMedia: 0 }),
    );

  async function load(conversationId: string) {
    const element = (await runAs(browser, () =>
      page.default({ params: Promise.resolve({ conversationId }), searchParams: Promise.resolve({}) }),
    )) as ReactElement<Parameters<typeof InboxView>[0]>;
    const { selectedConversation, stopReview, consentHistory } = element.props;
    assert.ok(selectedConversation);
    const { customer } = selectedConversation;

    return {
      customer,
      badge: describeConsent(cachedConsentState(customer), stopReview).label,
      history: consentHistory?.map((entry) => entry.label) ?? null,
      newest: consentHistory?.at(-1) ?? null,
    };
  }

  it("agree when a STOP is stored between the two reads", async () => {
    const { phone, conversationId } = await newCustomer();
    await receive(phone, "Is my bike ready?");
    betweenReads = () => receive(phone, "STOP");

    const shown = await load(conversationId);

    assert.equal(betweenReads, null, "the STOP was not stored during the load");
    assert.deepEqual(shown.history, ["Texting allowed", "Opted out"]);
    assert.equal(shown.badge, "Opted out");
    assert.equal(shown.customer.smsConsentEventId, shown.newest?.id);
    // The customer goes to the browser, and the history decides who may read evidence.
    assert.deepEqual(
      Object.keys(shown.customer.smsConsentEvent ?? {}).sort(),
      ["channel", "createdAt", "id", "kind", "method", "occurredAt"],
    );
  });

  it("agree when a first consent is stored between the two reads", async () => {
    const { phone, conversationId } = await newCustomer();
    betweenReads = () => receive(phone, "Is my bike ready?");

    const shown = await load(conversationId);

    assert.equal(betweenReads, null, "the text was not stored during the load");
    assert.deepEqual(shown.history, ["Texting allowed"]);
    assert.equal(shown.badge, "Texting allowed");
    assert.equal(shown.customer.smsConsentEventId, shown.newest?.id);
  });

  it("still shows the saved status when the history cannot be read", async (t) => {
    const { phone, conversationId } = await newCustomer();
    await receive(phone, "STOP");
    t.mock.method(console, "error", () => {});
    historyFails = true;

    try {
      const shown = await load(conversationId);
      assert.equal(shown.history, null);
      assert.equal(shown.badge, "Opted out");
    } finally {
      historyFails = false;
    }
  });
});
