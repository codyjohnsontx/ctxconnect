import assert from "node:assert/strict";
import { type IncomingMessage, type Server, type ServerResponse, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { after, afterEach, before, describe, it } from "node:test";
import { Department, Priority, SmsConsentStatus } from "../src/generated/prisma/client";
import type { BriefDraft } from "../src/lib/ai/brief-draft";
import {
  type AiOpsBriefInput,
  BRIEF_MAX_OUTPUT_TOKENS,
  generateAiOpsBrief,
  getAiOpsBriefBaseUrl,
  parseBriefOutput,
} from "../src/lib/ai/ops-brief";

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
// How many pieces a streamed answer's content is cut into.
let pieces = 6;
// Whether a streamed answer leaves out the event that says how it finished.
let omitFinish = false;
// Where a streamed answer stops sending without closing: right after its
// headers, or after a whole brief and its "stop". Held open until cleanup.
let stall: "after-headers" | "after-stop" | null = null;
const stalled = new Set<ServerResponse>();

function readBody(request: IncomingMessage) {
  return new Promise<string>((resolve) => {
    let data = "";
    request.on("data", (chunk) => (data += chunk));
    request.on("end", () => resolve(data));
  });
}

function completion(content: unknown, finishReason = "stop") {
  return {
    id: "chatcmpl-test",
    object: "chat.completion",
    created: 0,
    model: "test-model",
    choices: [
      {
        index: 0,
        finish_reason: finishReason,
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
    const body = recorded.at(-1)?.body;

    if (answer.status !== 200 || !body?.stream) {
      response.writeHead(answer.status, { "Content-Type": "application/json", ...answer.headers });
      response.end(JSON.stringify(answer.body));
      return;
    }

    // A stream is sent the way a provider sends one: the content in pieces,
    // then the finish reason, then the usage, as server-sent events.
    const full = answer.body as ReturnType<typeof completion>;
    const content = full.choices[0].message.content;
    const size = Math.max(1, Math.ceil(content.length / pieces));
    const chunk = (delta: object, finish: string | null = null) => ({
      id: full.id,
      object: "chat.completion.chunk",
      created: 0,
      model: full.model,
      choices: [{ index: 0, delta, finish_reason: finish }],
    });
    response.writeHead(200, { "Content-Type": "text/event-stream" });

    if (stall === "after-headers") {
      response.flushHeaders();
      stalled.add(response);
      return;
    }

    response.write(`data: ${JSON.stringify(chunk({ role: "assistant", content: "" }))}\n\n`);
    for (let at = 0; at < content.length; at += size) {
      response.write(`data: ${JSON.stringify(chunk({ content: content.slice(at, at + size) }))}\n\n`);
    }
    if (!omitFinish) {
      response.write(`data: ${JSON.stringify(chunk({}, full.choices[0].finish_reason))}\n\n`);
    }
    response.write(`data: ${JSON.stringify({ ...chunk({}), choices: [], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })}\n\n`);

    if (stall === "after-stop") {
      stalled.add(response);
      return;
    }

    response.end("data: [DONE]\n\n");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1beta/openai/`;
});

after(() => new Promise<void>((resolve) => server.close(() => resolve())));

afterEach(() => {
  recorded = [];
  pieces = 6;
  omitFinish = false;
  stall = null;
  for (const response of stalled) {
    response.end();
  }
  stalled.clear();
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

  it("asks for a short, streamed answer from a model that thinks little", async () => {
    configure();
    answer = { status: 200, body: completion(validBrief) };

    await generateAiOpsBrief(input());

    const { body } = recorded[0];
    assert.equal(body.stream, true);
    assert.equal(body.max_completion_tokens, BRIEF_MAX_OUTPUT_TOKENS);
    // gemini-3.8-flash refuses `minimal`; `low` is the least it accepts.
    assert.equal(body.reasoning_effort, "low");
    const system = (body.messages as Array<{ content: string }>)[0].content;
    assert.match(system, /summary at most two sentences/);
  });

  it("sends the conversation minified, without the fields the brief does not read", async () => {
    configure();
    answer = { status: 200, body: completion(validBrief) };

    await generateAiOpsBrief(input());

    const context = (recorded[0].body.messages as Array<{ content: string }>)[1].content;
    assert.ok(!context.includes("\n"), "the context is one line");
    const parsed = JSON.parse(context) as Record<string, unknown>;
    assert.equal("id" in parsed, false);
    assert.equal("subject" in parsed, false, "an empty subject is left out");
    assert.deepEqual(parsed.messages, [
      { at: "2026-12-01T15:00Z", direction: "INBOUND", sender: null, delivery: "RECEIVED", body: "Is my bike ready?" },
    ]);
    assert.match(String(parsed.now), /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}Z$/);
  });

  it("leaves a model that is not Gemini at its own thinking default, with no output ceiling", async () => {
    // A reasoning model thinking at its default can spend more than the
    // ceiling before it writes a word, and a brief stopped there is refused.
    configure();
    process.env.OPENAI_MODEL = "gpt-5-mini";
    answer = { status: 200, body: completion(validBrief) };

    await generateAiOpsBrief(input());

    const { body } = recorded[0];
    assert.equal(body.stream, true);
    assert.equal("reasoning_effort" in body, false);
    assert.equal("max_completion_tokens" in body, false);
  });

  it("does not ask for usage the app never reads", async () => {
    configure();
    answer = { status: 200, body: completion(validBrief) };

    await generateAiOpsBrief(input());

    assert.equal("stream_options" in recorded[0].body, false);
  });

  it("hands over the panel's fields as they are written, ending on the finished brief", async () => {
    configure();
    pieces = 40;
    answer = { status: 200, body: completion(validBrief) };
    const drafts: BriefDraft[] = [];

    const brief = await generateAiOpsBrief(input(), { onDraft: (draft) => drafts.push(draft) });

    assert.ok(drafts.length > 3, `expected several drafts, got ${drafts.length}`);
    assert.ok(drafts[0].summary.length < validBrief.summary.length, "the first draft is part of the summary");
    assert.equal(drafts[0].suggestedNextAction, undefined);
    const last = drafts.at(-1)!;
    assert.equal(last.summary, brief.summary);
    assert.equal(last.suggestedNextAction, brief.suggestedNextAction);
    assert.equal(last.suggestedReply, brief.suggestedReply);
  });

  it("never shows a draft reply to a customer who has not agreed to texts", async () => {
    configure();
    pieces = 40;
    answer = { status: 200, body: completion(validBrief) };
    const drafts: BriefDraft[] = [];

    await generateAiOpsBrief(input(SmsConsentStatus.REVOKED), { onDraft: (draft) => drafts.push(draft) });

    assert.ok(drafts.some((draft) => draft.suggestedNextAction !== undefined));
    for (const draft of drafts) {
      assert.ok(!draft.suggestedReply, "no reply text in any draft");
      if (draft.suggestedNextAction !== undefined) {
        assert.match(draft.suggestedNextAction, /non-SMS channel/);
      }
    }
  });

  it("refuses a stream that ends without saying how it finished, even when the JSON is whole", async () => {
    configure();
    omitFinish = true;
    answer = { status: 200, body: completion(validBrief) };

    await assert.rejects(generateAiOpsBrief(input()), /ended before it finished/);
  });

  // The SDK's own timeout stops counting at the response headers, and an abort
  // during the stream ends it quietly rather than throwing (openai 6.46.0), so
  // only the whole-call signal and the check after the loop hold the deadline.
  for (const [mode, label] of [
    ["after-headers", "a provider that sends its headers and then nothing"],
    ["after-stop", "a whole brief and its stop when the provider never closes the stream"],
  ] as const) {
    it(`gives up at the deadline on ${label}`, async () => {
      configure();
      stall = mode;
      answer = { status: 200, body: completion(validBrief) };
      const started = Date.now();

      await assert.rejects(generateAiOpsBrief(input(), { timeoutMs: 300 }), /did not finish the AI ops brief within 0.3 s/);
      const elapsed = Date.now() - started;
      assert.ok(elapsed >= 300 && elapsed < 5_000, `gave up after ${elapsed} ms`);
    });
  }

  it("refuses a brief whose finish reason is null when one is passed, and reads an omitted one as stop", () => {
    // The benchmark hands the parser whatever the stream ended with, which is
    // null when the provider never sent its finish event.
    assert.throws(() => parseBriefOutput(input(), JSON.stringify(validBrief), null), /ended before it finished/);
    assert.equal(parseBriefOutput(input(), JSON.stringify(validBrief)).summary, validBrief.summary);
  });

  it("keeps the first three risk reasons when the provider returns more", async () => {
    // Gemini does not enforce maxItems; four reasons is a valid answer from it.
    configure();
    const reasons = ["One.", "Two.", "Three.", "Four."];
    answer = { status: 200, body: completion({ ...validBrief, riskReasons: reasons }) };

    const brief = await generateAiOpsBrief(input());

    assert.deepEqual(brief.riskReasons, reasons.slice(0, 3));
  });

  it("does not send the same draft twice when the consent rule hides what changed", async () => {
    configure();
    pieces = 60;
    answer = { status: 200, body: completion(validBrief) };
    const drafts: string[] = [];

    await generateAiOpsBrief(input(SmsConsentStatus.REVOKED), {
      onDraft: (draft) => drafts.push(JSON.stringify(draft)),
    });

    assert.ok(drafts.length > 1);
    drafts.slice(1).forEach((draft, index) => assert.notEqual(draft, drafts[index], "two drafts in a row are the same"));
  });

  it("refuses a brief cut off at the output ceiling, even where the part written parses", async () => {
    configure();
    answer = { status: 200, body: completion(validBrief, "length") };

    await assert.rejects(generateAiOpsBrief(input()), /cut off/);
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
