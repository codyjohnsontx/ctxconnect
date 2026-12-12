import assert from "node:assert/strict";
import { type IncomingMessage, type Server, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { after, afterEach, before, describe, it } from "node:test";
import { Department, Priority, SmsConsentStatus } from "../src/generated/prisma/client";
import { type AiOpsBriefInput, generateAiOpsBrief, getAiOpsBriefBaseUrl } from "../src/lib/ai/ops-brief";

// The brief goes to any provider that speaks OpenAI's chat completions format,
// chosen by OPENAI_BASE_URL - Gemini's OpenAI-compatible endpoint is the one the
// demo uses. These run the real client against a local stand-in for such a
// provider, so they pin the request a provider receives and what is made of
// its answer, without a key or a network.

type Recorded = { path: string; authorization: string | undefined; body: Record<string, unknown> };

let server: Server;
let baseUrl: string;
let recorded: Recorded[] = [];
let answer: { status: number; body: unknown; headers?: Record<string, string> } = { status: 200, body: {} };

function readBody(request: IncomingMessage) {
  return new Promise<string>((resolve) => {
    let data = "";
    request.on("data", (chunk) => (data += chunk));
    request.on("end", () => resolve(data));
  });
}

function completion(content: unknown) {
  return {
    id: "chatcmpl-test",
    object: "chat.completion",
    created: 0,
    model: "test-model",
    choices: [
      {
        index: 0,
        finish_reason: "stop",
        message: { role: "assistant", content: typeof content === "string" ? content : JSON.stringify(content) },
      },
    ],
  };
}

const validBrief = {
  summary: "Customer asked when the bike is ready.",
  customerNeed: "A pickup time.",
  riskLevel: Priority.HIGH,
  riskReasons: ["Waiting on staff."],
  escalationRecommended: false,
  escalationReason: "",
  suggestedDepartment: Department.SERVICE,
  suggestedNextAction: "Confirm the pickup time.",
  suggestedReply: "Hi Jordan, your bike is ready after 3pm.",
  suggestedTaskTitle: "",
  confidence: 80,
};

function input(smsConsent: SmsConsentStatus = SmsConsentStatus.GRANTED): AiOpsBriefInput {
  return {
    dealershipName: "Test Motors",
    conversation: {
      id: "c1",
      department: Department.SERVICE,
      status: "WAITING_ON_STAFF",
      priority: Priority.NORMAL,
      subject: null,
      customer: { name: "Jordan", smsConsent, notes: null },
      messages: [
        {
          direction: "INBOUND",
          body: "Is my bike ready?",
          deliveryStatus: "RECEIVED",
          createdAt: new Date("2026-12-01T15:00:00Z"),
        },
      ],
      tasks: [],
    },
  };
}

before(async () => {
  server = createServer(async (request, response) => {
    recorded.push({
      path: request.url ?? "",
      authorization: request.headers.authorization,
      body: JSON.parse(await readBody(request)) as Record<string, unknown>,
    });
    response.writeHead(answer.status, { "Content-Type": "application/json", ...answer.headers });
    response.end(JSON.stringify(answer.body));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1beta/openai/`;
});

after(() => new Promise<void>((resolve) => server.close(() => resolve())));

afterEach(() => {
  recorded = [];
  delete process.env.OPENAI_API_KEY;
  delete process.env.OPENAI_BASE_URL;
  delete process.env.OPENAI_MODEL;
  delete process.env.DEMO_USER_EMAIL;
});

function configure() {
  process.env.OPENAI_API_KEY = "test-key";
  process.env.OPENAI_BASE_URL = baseUrl;
  process.env.OPENAI_MODEL = "gemini-test-flash";
}

describe("the AI ops brief provider call", () => {
  it("sends a chat completion with a strict json_schema response format to the configured base URL", async () => {
    configure();
    answer = { status: 200, body: completion(validBrief) };

    await generateAiOpsBrief(input());

    assert.equal(recorded.length, 1);
    const [request] = recorded;
    assert.equal(request.path, "/v1beta/openai/chat/completions");
    assert.equal(request.authorization, "Bearer test-key");
    assert.equal(request.body.model, "gemini-test-flash");

    const messages = request.body.messages as Array<{ role: string; content: unknown }>;
    assert.deepEqual(
      messages.map((message) => message.role),
      ["system", "user"],
    );
    // Plain strings: the typed content parts the Responses API took are not
    // part of the chat format every compatible provider implements.
    assert.ok(messages.every((message) => typeof message.content === "string"));

    const format = request.body.response_format as {
      type: string;
      json_schema: { name: string; strict: boolean; schema: { properties: Record<string, unknown> } };
    };
    assert.equal(format.type, "json_schema");
    assert.equal(format.json_schema.name, "ai_ops_brief");
    assert.equal(format.json_schema.strict, true);
  });

  it("offers a nullable department as a union rather than a null inside a string enum", async () => {
    // Gemini reads `enum` as a list of strings; a null in it is not part of the
    // schema subset it documents.
    configure();
    answer = { status: 200, body: completion(validBrief) };

    await generateAiOpsBrief(input());

    const department = (
      recorded[0].body.response_format as { json_schema: { schema: { properties: Record<string, unknown> } } }
    ).json_schema.schema.properties.suggestedDepartment;
    assert.deepEqual(department, {
      anyOf: [{ type: "string", enum: Object.values(Department) }, { type: "null" }],
    });
  });

  it("keeps the brief's shape and validation, reading empty optional fields as null", async () => {
    configure();
    answer = { status: 200, body: completion(validBrief) };

    const brief = await generateAiOpsBrief(input());

    assert.equal(brief.riskLevel, Priority.HIGH);
    assert.equal(brief.suggestedDepartment, Department.SERVICE);
    assert.equal(brief.escalationReason, null);
    assert.equal(brief.suggestedTaskTitle, null);
    assert.equal(brief.suggestedReply, validBrief.suggestedReply);
  });

  it("still drafts no reply for a customer who has not agreed to texts", async () => {
    configure();
    answer = { status: 200, body: completion(validBrief) };

    const brief = await generateAiOpsBrief(input(SmsConsentStatus.NONE));

    assert.equal(brief.suggestedReply, null);
  });

  it("refuses an answer that breaks the brief's schema rather than saving it", async () => {
    configure();
    answer = { status: 200, body: completion({ ...validBrief, riskLevel: "CATASTROPHIC" }) };

    await assert.rejects(generateAiOpsBrief(input()));
  });

  it("refuses an empty answer", async () => {
    configure();
    answer = { status: 200, body: completion("") };

    await assert.rejects(generateAiOpsBrief(input()), /empty AI ops brief/);
  });

  it("surfaces a provider error rather than inventing a brief", async () => {
    configure();
    // A 400 is what a provider answers to a schema it will not accept; it is
    // not retried, so this stays fast.
    answer = { status: 400, body: { error: { message: "Invalid JSON payload", code: 400 } } };

    await assert.rejects(generateAiOpsBrief(input()));
  });

  // The demo's daily allowance is filed once per brief, and Gemini's free tier
  // counts every request it receives, so a retried brief would spend calls the
  // ledger never sees. A 500 is one the SDK retries by default; the header
  // only shortens the SDK's wait between attempts.
  const retryableFailure = {
    status: 500,
    body: { error: { message: "Internal error", code: 500 } },
    headers: { "retry-after-ms": "1" },
  };

  it("sends a demo deployment's brief to the provider exactly once, even when it fails", async () => {
    configure();
    process.env.DEMO_USER_EMAIL = "service@ctxchat.local";
    answer = retryableFailure;

    await assert.rejects(generateAiOpsBrief(input()));

    assert.equal(recorded.length, 1);
  });

  it("still retries a failed brief outside a demo deployment", async () => {
    configure();
    answer = retryableFailure;

    await assert.rejects(generateAiOpsBrief(input()));

    assert.ok(recorded.length > 1, `expected a retry, saw ${recorded.length} request(s)`);
  });

  it("refuses to call anything without a key", async () => {
    process.env.OPENAI_BASE_URL = baseUrl;

    await assert.rejects(generateAiOpsBrief(input()), /OPENAI_API_KEY is required/);
    assert.equal(recorded.length, 0);
  });
});

describe("getAiOpsBriefBaseUrl", () => {
  it("is OpenAI itself when unset or blank", () => {
    delete process.env.OPENAI_BASE_URL;
    assert.equal(getAiOpsBriefBaseUrl(), undefined);

    process.env.OPENAI_BASE_URL = "   ";
    assert.equal(getAiOpsBriefBaseUrl(), undefined);
  });

  it("reads a configured provider, trimmed", () => {
    process.env.OPENAI_BASE_URL = " https://generativelanguage.googleapis.com/v1beta/openai/ ";
    assert.equal(getAiOpsBriefBaseUrl(), "https://generativelanguage.googleapis.com/v1beta/openai/");
  });
});
