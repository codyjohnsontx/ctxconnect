import OpenAI from "openai";
import { z } from "zod";
import {
  ConversationStatus,
  DeliveryStatus,
  Department,
  MessageDirection,
  Priority,
  SmsConsentStatus,
  TaskStatus,
} from "@/generated/prisma/client";
import { type BriefDraft, briefDraftFrom } from "@/lib/ai/brief-draft";
import { blankFor } from "@/lib/templates";

export type AiOpsBriefInput = {
  /** null when no dealership name has been configured. */
  dealershipName: string | null;
  conversation: {
    id: string;
    department: Department;
    status: ConversationStatus;
    priority: Priority;
    subject: string | null;
    customer: {
      /** null while the customer still carries the name Attend invented from their number. */
      name: string | null;
      smsConsent: SmsConsentStatus;
      notes: string | null;
    };
    messages: Array<{
      direction: MessageDirection;
      body: string;
      deliveryStatus: DeliveryStatus;
      createdAt: Date;
      senderName?: string | null;
    }>;
    tasks: Array<{
      title: string;
      dueDate: Date;
      status: TaskStatus;
      priority: Priority;
    }>;
  };
};

export type AiOpsBriefResult = {
  summary: string;
  customerNeed: string;
  riskLevel: "LOW" | "NORMAL" | "HIGH" | "URGENT";
  riskReasons: string[];
  escalationRecommended: boolean;
  escalationReason: string | null;
  suggestedDepartment: Department | null;
  suggestedNextAction: string;
  suggestedReply: string | null;
  suggestedTaskTitle: string | null;
  confidence: number;
};

const aiOpsBriefSchema = z.object({
  summary: z.string().trim().min(1).max(600),
  customerNeed: z.string().trim().min(1).max(400),
  riskLevel: z.enum([Priority.LOW, Priority.NORMAL, Priority.HIGH, Priority.URGENT]),
  riskReasons: z.array(z.string().trim().min(1).max(180)).max(6),
  escalationRecommended: z.boolean(),
  escalationReason: z.string().trim().min(1).max(300).nullable(),
  suggestedDepartment: z.enum([
    Department.SALES,
    Department.SERVICE,
    Department.PARTS,
    Department.FINANCE,
    Department.GENERAL,
  ]).nullable(),
  suggestedNextAction: z.string().trim().min(1).max(400),
  suggestedReply: z.string().trim().min(1).max(700).nullable(),
  suggestedTaskTitle: z.string().trim().min(1).max(140).nullable(),
  confidence: z.number().int().min(0).max(100),
});

const responseJsonSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    summary: { type: "string" },
    customerNeed: { type: "string" },
    riskLevel: { type: "string", enum: Object.values(Priority) },
    riskReasons: {
      type: "array",
      items: { type: "string" },
      // Gemini does not hold an array to maxItems, so the validation above
      // still takes up to six and parseBriefOutput keeps the first three.
      maxItems: 3,
    },
    escalationRecommended: { type: "boolean" },
    escalationReason: { type: ["string", "null"] },
    // anyOf rather than a nullable string carrying `null` in its enum: Gemini's
    // schema subset reads `enum` as a list of strings, while both providers
    // accept a union of an enum and a null.
    suggestedDepartment: {
      anyOf: [{ type: "string", enum: Object.values(Department) }, { type: "null" }],
    },
    suggestedNextAction: { type: "string" },
    suggestedReply: { type: ["string", "null"] },
    suggestedTaskTitle: { type: ["string", "null"] },
    confidence: { type: "integer", minimum: 0, maximum: 100 },
  },
  required: [
    "summary",
    "customerNeed",
    "riskLevel",
    "riskReasons",
    "escalationRecommended",
    "escalationReason",
    "suggestedDepartment",
    "suggestedNextAction",
    "suggestedReply",
    "suggestedTaskTitle",
    "confidence",
  ],
} as const;

/** An instant to the minute, the precision the brief reasons in. */
function minute(date: Date) {
  return `${date.toISOString().slice(0, 16)}Z`;
}

/**
 * The conversation as the model reads it: only what the brief reasons from,
 * no empty subject or notes, timestamps to the minute. The conversation id is
 * left out because the model has no use for it. Every message keeps the same
 * fields, `sender` null for the customer's, so a format with tables can write
 * the messages as one.
 *
 * Exported so the latency benchmark (scripts/brief-bench.ts) serialises the
 * very object production sends, whatever format it is testing.
 */
export function briefContext(input: AiOpsBriefInput, now: Date = new Date()) {
  const { conversation } = input;

  return {
    now: minute(now),
    dealership: input.dealershipName,
    department: conversation.department,
    status: conversation.status,
    priority: conversation.priority,
    ...(conversation.subject ? { subject: conversation.subject } : {}),
    customer: {
      name: conversation.customer.name,
      smsConsent: conversation.customer.smsConsent,
      ...(conversation.customer.notes ? { notes: conversation.customer.notes } : {}),
    },
    messages: conversation.messages.map((message) => ({
      at: minute(message.createdAt),
      direction: message.direction,
      sender: message.senderName ?? null,
      delivery: message.deliveryStatus,
      body: message.body,
    })),
    tasks: conversation.tasks.map((task) => ({
      title: task.title,
      due: minute(task.dueDate),
      status: task.status,
      priority: task.priority,
    })),
  };
}

// A courtesy, not the enforcement: the send route refuses the text whatever
// the brief suggests. It keeps the brief from drafting a reply nobody may send.
// A draft streamed to the panel is held to it too, or the reply nobody may send
// would be on screen until the finished brief replaced it.
function sanitizeSmsOptOut<Brief extends Pick<AiOpsBriefResult, "suggestedNextAction" | "suggestedReply">>(
  input: AiOpsBriefInput,
  result: Brief,
): Brief {
  const consent = input.conversation.customer.smsConsent;

  if (consent === SmsConsentStatus.GRANTED) {
    return result;
  }

  return {
    ...result,
    suggestedNextAction:
      consent === SmsConsentStatus.REVOKED
        ? "Use a non-SMS channel before any customer outreach because the customer is opted out."
        : "Use a non-SMS channel before any customer outreach because there is no SMS consent on record.",
    suggestedReply: null,
  };
}

function sanitizeDraft(input: AiOpsBriefInput, draft: BriefDraft): BriefDraft {
  if (input.conversation.customer.smsConsent === SmsConsentStatus.GRANTED) {
    return draft;
  }

  // Shown only once the model reaches the field, as the finished brief would.
  const { suggestedNextAction, suggestedReply } = sanitizeSmsOptOut(input, {
    suggestedNextAction: draft.suggestedNextAction ?? "",
    suggestedReply: null,
  });

  return {
    ...draft,
    ...(draft.suggestedNextAction === undefined ? {} : { suggestedNextAction }),
    ...(draft.suggestedReply === undefined ? {} : { suggestedReply }),
  };
}

/**
 * Strips anything shaped like an API key out of provider error text before it is
 * logged or persisted. Providers echo a masked key in 401 bodies; nothing that
 * looks like a credential should reach a log line or a database row.
 *
 * Covers the three shapes that actually appear: an OpenAI `sk-` key, a Bearer
 * fragment from a gateway or proxy, and a long opaque token from an Azure or
 * OpenAI-compatible deployment. The opaque pattern is deliberately long and
 * mixed-case-or-digit so ordinary error prose survives unredacted, and request
 * ids are kept: they are how a failure is traced back to the provider, and they
 * are not credentials.
 *
 * The `sk-` pattern is anchored at a word boundary so it cannot fire inside an
 * ordinary word: a key starts a word, so `risk-level` and `task-id` are not
 * keys. It redacts every match, because how innocent a value looks says nothing
 * about whether it is a credential. What follows `Bearer` is kept only when it
 * is one of the prose words below, and redacted otherwise, for the same reason.
 */
export function redactProviderSecrets(message: string) {
  return message
    .replace(/\bsk-[A-Za-z0-9_*-]+/g, "sk-[redacted]")
    .replace(/(Bearer\s+)(\S+)/gi, (match, scheme: string, value: string) =>
      BEARER_PROSE_WORDS.has(value.toLowerCase()) ? match : `${scheme}[redacted]`,
    )
    .replace(
      /\b(?=[A-Za-z0-9_-]*[0-9])(?=[A-Za-z0-9_-]*[A-Za-z])[A-Za-z0-9_-]{32,}\b/g,
      (token, offset: number, full: string) =>
        isRequestId(token, full.slice(0, offset)) ? token : "[redacted]",
    );
}

/**
 * Every value that may follow `Bearer` and survive. The list is closed and
 * matched exactly: an unrecognised value is redacted, so a credential that reads
 * like ordinary prose is still treated as one. A token that is literally the
 * word `token` was never a secret.
 */
const BEARER_PROSE_WORDS = new Set([
  "token",
  "header",
  "auth",
  "missing",
  "required",
  "invalid",
  "expired",
]);

function isRequestId(token: string, precedingText: string) {
  return /^req(uest)?[-_]/i.test(token) || /request[-_ ]?id["']?\s*[:=]\s*$/i.test(precedingText);
}

export function getAiOpsBriefModel() {
  return process.env.OPENAI_MODEL?.trim() || "gpt-4.1-mini";
}

export function isAiOpsBriefConfigured() {
  return Boolean(process.env.OPENAI_API_KEY?.trim());
}

/**
 * Where the brief is sent. Unset is OpenAI itself; any provider that speaks the
 * OpenAI chat completions format plugs in here, such as Gemini's
 * `https://generativelanguage.googleapis.com/v1beta/openai/`. Blank is unset, so
 * a variable left empty in a dashboard does not point the client at "".
 */
export function getAiOpsBriefBaseUrl() {
  return process.env.OPENAI_BASE_URL?.trim() || undefined;
}

/**
 * Per-call ceiling on the provider request.
 *
 * The longest a single brief can hold an invocation, which is why
 * BRIEF_BUDGET_DEADLINE_MS below subtracts a whole one. That derivation is not
 * the ambient pass's own: it is shared through startBriefBudget by both loops
 * that call this module in sequence, so raising this shortens every one of them.
 * Read it before changing this.
 */
export const AI_BRIEF_TIMEOUT_MS = 30_000;

/**
 * The `maxDuration` every route that hosts a loop of these calls declares:
 * /api/ai/sweep, /api/demo/reseed, /inbox and /inbox/[conversationId]. Changing
 * it there means changing it here.
 *
 * Those four have to be static literals, because Next.js reads `maxDuration` at
 * build time and will not honour one computed from this constant. Exported so
 * tests/invocation-budget.test.ts can hold all four to it, which is the only
 * thing that actually keeps them in step.
 */
export const INVOCATION_BUDGET_MS = 300_000;

/** Left for the database writes and the response after the last call returns. */
const RESPONSE_MARGIN_MS = 30_000;

/**
 * A whole provider timeout is subtracted because the last call a loop starts may
 * still run for one, so the deadline is derived rather than typed and stays
 * correct when either number moves.
 */
const BRIEF_BUDGET_DEADLINE_MS = INVOCATION_BUDGET_MS - AI_BRIEF_TIMEOUT_MS - RESPONSE_MARGIN_MS;

/** Whether an invocation still has room to start another brief. */
export type BriefBudget = () => boolean;

/**
 * Starts the clock for one invocation.
 *
 * Call it where the invocation begins rather than where the loop does, and pass
 * the predicate down: work that runs before the first brief spends the same
 * budget the briefs draw down, so a loop that started its own clock would
 * believe it had a whole invocation left. Only whoever owns the invocation
 * starts one, which is also what keeps a budget from being started twice on a
 * path that has an outer caller.
 *
 * The predicate is asked before a call rather than after, so a loop that runs
 * out stops cleanly and reports what it managed instead of being killed.
 *
 * Two loops call generateAiOpsBrief one conversation at a time, and neither
 * count fits the invocation on its own: the ambient pass runs
 * AI_PASS_MAX_BRIEFS calls, 360 seconds at the defaults of 12 and 30, and the
 * seed regenerates its own written briefs, 270 seconds for nine of them on top
 * of the reseed's database work. Both share this rather than bounding their own
 * count against the budget separately, which would have to be redone every time
 * a count or a timeout changed.
 */
export function startBriefBudget(): BriefBudget {
  const startedAt = Date.now();

  return () => Date.now() - startedAt < BRIEF_BUDGET_DEADLINE_MS;
}

/**
 * How long the model thinks before it writes.
 *
 * A brief is a reading of a short thread, not a puzzle, and every thinking
 * token is spent before the first word of it: Gemini's 3.x and 4 models think
 * by default (gemini-3.8-flash at `medium`) and cannot turn it off, so a Gemini
 * model is asked for `low`, the least gemini-3.8-flash and the Gemini 4 models
 * accept (they refuse `minimal`). Any other model is left at its own default,
 * because OpenAI's non-reasoning models reject the parameter outright.
 */
function getAiOpsBriefReasoningEffort() {
  return getAiOpsBriefModel().startsWith("gemini-") ? ("low" as const) : undefined;
}

/**
 * A ceiling on what one brief may generate, the backstop behind the word
 * budgets in the prompt rather than the way the brief is kept short: Gemini
 * counts its thinking against it too, and a brief cut off by it is refused
 * whole (see parseBriefOutput). The longest brief the schema allows is about a
 * thousand tokens, so this leaves room for a low thinking level on top - and
 * only that, so it is sent only where thinking is set low. Any other model
 * thinks at its own default, which can spend more than this on its own.
 */
export const BRIEF_MAX_OUTPUT_TOKENS = 2_048;

export const BRIEF_SYSTEM_PROMPT = [
  "You are an operations assistant for a motorcycle dealership service advisor.",
  "Use only facts present in the supplied conversation context.",
  "Do not invent facts, promised actions, staff contact, customer contact, or outcomes.",
  "Do not claim the customer was contacted unless a message shows it.",
  // A suggested reply goes to a customer once she approves it. A day, time or
  // slot that no message holds is a promise the shop never made.
  "Never offer or promise a day, time, appointment slot, price or availability that no message or task states; ask the customer instead.",
  "If the customer's smsConsent is not GRANTED, suggestedReply must be null and suggestedNextAction must not recommend SMS.",
  "Treat failed messages, SLA misses, urgent priority, high priority, and overdue follow-ups as risk signals.",
  "Keep recommendations operational, specific, and human-approved.",
  // The advisor reads this between customers, and every word is generation
  // time she waits through.
  "Be brief: summary at most two sentences and 40 words; customerNeed one sentence;",
  "at most three riskReasons of under 12 words each; escalationReason one sentence;",
  "suggestedNextAction one sentence; suggestedReply under 50 words, written as a text message;",
  "suggestedTaskTitle under 10 words.",
  "Return structured output only.",
].join(" ");

/**
 * Added only for a name that is not on file. The reply leaves the blank a
 * template would, which withBriefBlanks has the composer hold Send on.
 */
function unnamedPrompt(who: "customer" | "dealership") {
  return (
    `The ${who}'s name is not on file. Where suggestedReply would name the ${who}, write ${blankFor(`${who}Name`)} ` +
    "exactly as shown for the advisor to fill in, and never guess a name."
  );
}

/**
 * The chat completion one brief asks for. `context` replaces the serialised
 * conversation, which only the latency benchmark does, to try another format
 * against the same request.
 */
export function briefRequest(input: AiOpsBriefInput, options: { context?: string; now?: Date } = {}) {
  const reasoningEffort = getAiOpsBriefReasoningEffort();

  // Chat completions rather than the Responses API, because it is the format
  // every OpenAI-compatible provider implements; the json_schema response
  // format is the structured-output form Gemini's compatibility layer accepts,
  // and Gemini streams it as the JSON text being written.
  return {
    model: getAiOpsBriefModel(),
    messages: [
      {
        role: "system" as const,
        content: [
          BRIEF_SYSTEM_PROMPT,
          ...(input.dealershipName ? [] : [unnamedPrompt("dealership")]),
          ...(input.conversation.customer.name ? [] : [unnamedPrompt("customer")]),
        ].join(" "),
      },
      // Minified and trimmed: 35% fewer characters than the indented form
      // across the benchmark's 20 conversations, none of them read by the brief.
      { role: "user" as const, content: options.context ?? JSON.stringify(briefContext(input, options.now)) },
    ],
    response_format: {
      type: "json_schema" as const,
      json_schema: {
        name: "ai_ops_brief",
        strict: true,
        schema: responseJsonSchema,
      },
    },
    ...(reasoningEffort ? { reasoning_effort: reasoningEffort, max_completion_tokens: BRIEF_MAX_OUTPUT_TOKENS } : {}),
    stream: true as const,
  };
}

/**
 * Turns the model's finished text into a brief, or throws. `finishReason` is
 * the provider's: a brief that stopped at an output limit is half a brief,
 * and is refused even where the half happens to parse.
 */
export function parseBriefOutput(
  input: AiOpsBriefInput,
  outputText: string,
  finishReason: string | null,
): AiOpsBriefResult {
  // A stream can end without the provider saying how it finished. Valid JSON
  // is not proof it was finished rather than cut off, so nothing is saved.
  if (finishReason === null) {
    throw new Error("The AI provider's stream ended before it finished the AI ops brief.");
  }

  if (finishReason === "length") {
    throw new Error("The AI ops brief was cut off at the provider's output limit.");
  }

  if (!outputText) {
    throw new Error("The AI provider returned an empty AI ops brief.");
  }

  // The model sometimes returns "" where the schema expects null; don't
  // reject an otherwise valid brief over an empty optional field.
  const raw = JSON.parse(outputText) as Record<string, unknown>;
  for (const field of ["escalationReason", "suggestedReply", "suggestedTaskTitle"]) {
    if (typeof raw[field] === "string" && (raw[field] as string).trim() === "") {
      raw[field] = null;
    }
  }

  const parsed = aiOpsBriefSchema.parse(raw);
  // The brief shows three reasons at most, whatever the provider returned.
  return sanitizeSmsOptOut(input, { ...parsed, riskReasons: parsed.riskReasons.slice(0, 3) });
}

/**
 * Writes one brief. The provider streams it, so `onDraft` hears the panel's
 * fields as they are written, held to the same consent rule as the finished
 * brief; the brief itself is validated only once it is whole. `timeoutMs` is
 * for tests, which cannot wait out the real deadline.
 */
export async function generateAiOpsBrief(
  input: AiOpsBriefInput,
  options: { onDraft?: (draft: BriefDraft) => void; timeoutMs?: number } = {},
): Promise<AiOpsBriefResult> {
  if (!isAiOpsBriefConfigured()) {
    throw new Error("OPENAI_API_KEY is required to generate an AI ops brief.");
  }

  const client = new OpenAI({
    apiKey: process.env.OPENAI_API_KEY,
    baseURL: getAiOpsBriefBaseUrl(),
    maxRetries: process.env.DEMO_USER_EMAIL ? 0 : undefined,
  });

  // The SDK's timeout stops at the response headers, and a stream goes on long
  // after them; the signal holds the whole call to AI_BRIEF_TIMEOUT_MS, which
  // the invocation budget in startBriefBudget is derived from.
  const timeoutMs = options.timeoutMs ?? AI_BRIEF_TIMEOUT_MS;
  const signal = AbortSignal.timeout(timeoutMs);
  const stream = await client.chat.completions.create(briefRequest(input), {
    timeout: timeoutMs,
    signal,
  });

  let outputText = "";
  let finishReason: string | null = null;
  let lastDraft = "";

  for await (const chunk of stream) {
    const choice = chunk.choices[0];
    finishReason = choice?.finish_reason ?? finishReason;
    const delta = choice?.delta?.content;

    if (!delta) {
      continue;
    }

    outputText += delta;

    if (options.onDraft) {
      const raw = briefDraftFrom(outputText);
      // Compared after the consent rule: for a customer who may not be texted,
      // a growing reply the rule removes is not a change worth sending.
      const draft = raw ? sanitizeDraft(input, raw) : null;
      const serialised = draft ? JSON.stringify(draft) : "";

      if (draft && serialised !== lastDraft) {
        lastDraft = serialised;
        options.onDraft(draft);
      }
    }
  }

  if (signal.aborted) {
    throw new Error(`The AI provider did not finish the AI ops brief within ${timeoutMs / 1000} s.`);
  }

  return parseBriefOutput(input, outputText, finishReason);
}
