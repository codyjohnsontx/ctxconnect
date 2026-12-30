import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import twilio from "twilio";

// Twilio sends a `text/plain` answer to the inbound webhook on to the customer
// as a text, so a bare "ok" texted "ok" back to everybody who wrote in. Every
// answer that takes a text is therefore an empty TwiML document, which Twilio
// documents as receiving a message without replying:
// https://www.twilio.com/docs/usage/webhooks/messaging-webhooks
//
// Driven through the real route, signed the way Twilio signs. The cases that
// store a text run only when TEST_DATABASE_URL names a migrated, disposable
// database; CI's build job points it at its throwaway Postgres.
const databaseUrl = process.env.TEST_DATABASE_URL;

const AUTH_TOKEN = "test-auth-token-not-a-secret";
const WEBHOOK_URL = "https://attend.example.test/api/twilio/inbound";
const suffix = randomUUID().replace(/-/g, "").slice(0, 10);

const NO_SENDER: Array<[string, Record<string, string>]> = [
  ["an empty sender", { From: "" }],
  ["no sender field", {}],
  ["only spaces for a sender", { From: "   " }],
  ["only a plus sign for a sender", { From: "+" }],
];

let route: typeof import("../src/app/api/twilio/inbound/route");

before(async () => {
  process.env.DATABASE_URL = databaseUrl ?? "postgresql://unused:unused@127.0.0.1:1/unused";
  process.env.TWILIO_AUTH_TOKEN = AUTH_TOKEN;
  route = await import("../src/app/api/twilio/inbound/route");
});

function deliver(fields: Record<string, string>, signature = twilio.getExpectedTwilioSignature(AUTH_TOKEN, WEBHOOK_URL, fields)) {
  return route.POST(
    new Request(WEBHOOK_URL, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", "x-twilio-signature": signature },
      body: new URLSearchParams(fields),
    }),
  );
}

async function assertTextsNothingBack(response: Response) {
  assert.deepEqual(
    { status: response.status, type: response.headers.get("content-type"), body: await response.text() },
    { status: 200, type: "text/xml", body: "<Response></Response>" },
  );
}

describe("the inbound webhook's answer, before anything is stored", () => {
  it("texts nothing back for a delivery with no MessageSid, and logs no number", async (t) => {
    const log = t.mock.method(console, "warn", () => {});

    await assertTextsNothingBack(await deliver({ From: "+18885550100", Body: "Hello" }));
    assert.equal(log.mock.callCount(), 1);
    assert.doesNotMatch(JSON.stringify(log.mock.calls[0].arguments), /8885550100|Hello/);
  });

  it("texts nothing back for a delivery with no content", async () => {
    await assertTextsNothingBack(await deliver({ MessageSid: `SMempty${suffix}`, From: "+18885550100", NumMedia: "0" }));
  });

  for (const [label, sender] of NO_SENDER) {
    it(`texts nothing back for a delivery with ${label}, and logs only its MessageSid`, async (t) => {
      const log = t.mock.method(console, "warn", () => {});
      const MessageSid = `SMnosender${suffix}`;

      await assertTextsNothingBack(await deliver({ MessageSid, ...sender, To: "+18885550199", Body: "Hello" }));
      assert.deepEqual(
        log.mock.calls.map((call) => call.arguments),
        [["[twilio-webhook] missing-sender", { route: "inbound", twilioSid: MessageSid }]],
      );
    });
  }

  it("still refuses a bad signature with 403", async () => {
    const response = await deliver({ MessageSid: `SMbad${suffix}`, From: "+18885550100", Body: "Hello" }, "not-the-signature");

    assert.equal(response.status, 403);
    assert.equal(await response.text(), "invalid twilio signature");
  });
});

describe("the inbound webhook's answer to a text", { skip: !databaseUrl && "TEST_DATABASE_URL is not set" }, () => {
  let prisma: typeof import("../src/lib/prisma").prisma;
  let count = 0;

  before(async () => {
    ({ prisma } = await import("../src/lib/prisma"));
  });

  after(async () => {
    await prisma?.$disconnect();
  });

  function text(body: string) {
    count += 1;

    return {
      MessageSid: `SMans${suffix}${count}`,
      From: `+1888${String(parseInt(suffix.slice(0, 5), 16) % 10_000).padStart(4, "0")}${String(count).padStart(3, "0")}`,
      Body: body,
      NumMedia: "0",
    };
  }

  const stored = (twilioSid: string) => prisma.message.count({ where: { twilioSid } });

  for (const body of ["Is my bike ready?", "STOP", "START", "YES", "HELP", "please stop texting me"]) {
    it(`texts nothing back to "${body}", or to the same delivery again`, async () => {
      const fields = text(body);

      await assertTextsNothingBack(await deliver(fields));
      await assertTextsNothingBack(await deliver(fields));
      assert.equal(await stored(fields.MessageSid), 1);
    });
  }

  for (const [index, [label, sender]] of NO_SENDER.entries()) {
    it(`stores nothing for a delivery with ${label}`, async (t) => {
      t.mock.method(console, "warn", () => {});
      const MessageSid = `SMnosender${suffix}${index}`;

      await assertTextsNothingBack(await deliver({ MessageSid, ...sender, Body: "Hello" }));
      assert.equal(await stored(MessageSid), 0);
    });
  }

  // A name with no digits in it is filed under "+", which is why the route, and
  // not `normalizePhone`, decides that a sender is missing.
  for (const [index, [sender, phone]] of [
    ["72645", "+72645"],
    ["BIKESHOP", "+"],
    ["rcs:bike_agent", "+"],
    ["whatsapp:+18885550102", "+18885550102"],
  ].entries()) {
    it(`still stores a text from ${sender}`, async () => {
      const MessageSid = `SMsender${suffix}${index}`;

      await assertTextsNothingBack(await deliver({ MessageSid, From: sender, Body: "Hello" }));
      const message = await prisma.message.findUniqueOrThrow({
        where: { twilioSid: MessageSid },
        select: { conversation: { select: { customer: { select: { phone: true } } } } },
      });
      assert.equal(message.conversation.customer.phone, phone);
    });
  }

  it("texts nothing back from either of two deliveries of one text that race", async () => {
    const fields = text("Is my bike ready?");
    const customer = await prisma.customer.create({ data: { name: `Answer race ${suffix}`, phone: fields.From } });
    let deliveries: Array<Promise<Response>> = [];

    // Holding the customer's row stops both deliveries after each has looked
    // for the text and found none, so the second is refused by the unique key.
    await prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT 1 FROM "Customer" WHERE "id" = ${customer.id} FOR UPDATE`;
        const [{ pid }] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS "pid"`;
        deliveries = [deliver(fields), deliver(fields)];

        const deadline = Date.now() + 4_000;
        let waiting = 0;
        while (waiting < 2 && Date.now() < deadline) {
          // Followed through each other, because the second waits behind the first.
          [{ waiting }] = await prisma.$queryRaw<Array<{ waiting: number }>>`
            WITH RECURSIVE held AS (
              SELECT ${pid}::int AS pid
              UNION
              SELECT activity.pid FROM pg_stat_activity activity JOIN held ON held.pid = ANY(pg_blocking_pids(activity.pid))
            )
            SELECT count(*)::int - 1 AS "waiting" FROM held
          `;
        }
        assert.equal(waiting, 2, "both deliveries are past the lookup");
      },
      { timeout: 10_000 },
    );

    for (const response of await Promise.all(deliveries)) {
      await assertTextsNothingBack(response);
    }
    assert.equal(await stored(fields.MessageSid), 1);
  });

  it("still answers a text it could not store with a bare 500, so Twilio can send it again", async (t) => {
    const log = t.mock.method(console, "error", () => {});
    // Postgres refuses a NUL in text.
    const fields = text("Is my bike\u0000ready?");

    const response = await deliver(fields);

    assert.equal(response.status, 500);
    assert.equal(response.headers.get("content-type"), null);
    assert.equal(await response.text(), "");
    assert.equal(await stored(fields.MessageSid), 0);
    assert.doesNotMatch(JSON.stringify(log.mock.calls.map((call) => call.arguments)), /bike|\+1888/);
  });
});
