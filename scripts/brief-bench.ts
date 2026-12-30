/**
 * The AI ops brief latency benchmark: how long an advisor waits for a brief,
 * before and after the speed work, and whether TOON beats JSON as the format
 * the conversation is sent in. Method and results:
 * content/decisions/2026-12-11-a-brief-streams-and-thinks-less.md.
 *
 * It times the single request without tools. A brief an advisor asks for may
 * take more turns, which this does not measure (README, How a brief is written).
 *
 *   pnpm brief:bench export   read the conversations from the database into the fixture
 *   pnpm brief:bench sizes    measure each variant's input offline, no key needed
 *   pnpm brief:bench run      call the provider: every conversation, every variant
 *   pnpm brief:bench report   summarise a run into tables and side-by-side briefs
 *
 * `run` reads OPENAI_API_KEY, OPENAI_BASE_URL and OPENAI_MODEL the way the app
 * does, and spends one paid call per conversation per variant, spaced by
 * --gap-ms to stay inside a free tier's requests-per-minute.
 */
import { createHash } from "node:crypto";
import { readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import OpenAI from "openai";
import type { AiOpsBriefInput, AiOpsBriefResult } from "../src/lib/ai/ops-brief";
import {
  briefContext,
  briefRequest,
  getAiOpsBriefBaseUrl,
  getAiOpsBriefModel,
  parseBriefOutput,
  redactProviderSecrets,
} from "../src/lib/ai/ops-brief";
import { briefDraftFrom } from "../src/lib/ai/brief-draft";
import { encodeToon } from "./brief-bench/toon";

const ASSETS = path.join(process.cwd(), "content/feature-assets/brief-latency");
const FIXTURE = path.join(ASSETS, "conversations.json");

type Fixture = {
  /** The moment the conversations were captured; every request is made as of it. */
  now: string;
  conversations: Array<{ key: string; source: "demo-seed" | "hand-written"; input: AiOpsBriefInput }>;
};

/**
 * What each arm of the benchmark sends.
 *
 * `baseline` is the request as it stood on main before this work (commit
 * 1025446), rebuilt here so it can be measured against the same conversations:
 * the conversation pretty-printed with two-space indentation and its id, the
 * prompt without word budgets, risk reasons up to six, the model's default
 * thinking, no output ceiling and no streaming - the panel showed nothing
 * until the whole brief had arrived.
 */
const VARIANTS = ["baseline", "json", "toon"] as const;
type Variant = (typeof VARIANTS)[number];

const BASELINE_SYSTEM_PROMPT = [
  "You are an operations assistant for a motorcycle dealership service advisor.",
  "Use only facts present in the supplied conversation context.",
  "Do not invent facts, promised actions, staff contact, customer contact, or outcomes.",
  "Do not claim the customer was contacted unless a message shows it.",
  "If the customer's smsConsent is not GRANTED, suggestedReply must be null and suggestedNextAction must not recommend SMS.",
  "Treat failed messages, SLA misses, urgent priority, high priority, and overdue follow-ups as risk signals.",
  "Keep recommendations operational, specific, and human-approved.",
  "Return structured output only.",
].join(" ");

function baselineContext(input: AiOpsBriefInput, now: Date) {
  return JSON.stringify(
    {
      dealershipName: input.dealershipName,
      generatedAt: now.toISOString(),
      conversation: {
        ...input.conversation,
        messages: input.conversation.messages.map((message) => ({
          ...message,
          createdAt: message.createdAt.toISOString(),
        })),
        tasks: input.conversation.tasks.map((task) => ({ ...task, dueDate: task.dueDate.toISOString() })),
      },
    },
    null,
    2,
  );
}

function toonContext(input: AiOpsBriefInput, now: Date) {
  return `\`\`\`toon\n${encodeToon(briefContext(input, now))}\n\`\`\``;
}

function contextFor(variant: Variant, input: AiOpsBriefInput, now: Date) {
  if (variant === "baseline") {
    return baselineContext(input, now);
  }

  return variant === "toon" ? toonContext(input, now) : JSON.stringify(briefContext(input, now));
}

function without<T extends object, K extends keyof T>(object: T, keys: K[]): Omit<T, K> {
  const copy = { ...object };
  keys.forEach((key) => delete copy[key]);
  return copy;
}

function requestFor(variant: Variant, input: AiOpsBriefInput, now: Date) {
  const request = briefRequest(input, { context: contextFor(variant, input, now), now });

  if (variant !== "baseline") {
    return { ...request, stream_options: { include_usage: true } };
  }

  const rest = without(request, ["max_completion_tokens", "reasoning_effort", "stream"]);
  const schema = structuredClone(rest.response_format.json_schema.schema) as {
    properties: { riskReasons: { maxItems: number } };
  };
  schema.properties.riskReasons.maxItems = 6;

  return {
    ...rest,
    messages: [
      { role: "system" as const, content: BASELINE_SYSTEM_PROMPT },
      { role: "user" as const, content: rest.messages[1].content },
    ],
    response_format: { ...rest.response_format, json_schema: { ...rest.response_format.json_schema, schema } },
  };
}

/**
 * Every request the benchmark can send, for every arm over every
 * conversation, apart from the model: the prompts, schemas, thinking, ceiling
 * and each arm's context as it is serialised. Samples taken under one request
 * cannot be reported as another's.
 */
function requestHashFor(fixture: Fixture) {
  const now = new Date(fixture.now);
  const requests = fixture.conversations.flatMap(({ input }) =>
    VARIANTS.map((variant) => without(requestFor(variant, input, now), ["model"])),
  );
  return createHash("sha256").update(JSON.stringify(requests)).digest("hex");
}

// --- fixture -----------------------------------------------------------------

function reviveInput(input: AiOpsBriefInput): AiOpsBriefInput {
  return {
    ...input,
    conversation: {
      ...input.conversation,
      messages: input.conversation.messages.map((message) => ({
        ...message,
        createdAt: new Date(message.createdAt),
      })),
      tasks: input.conversation.tasks.map((task) => ({ ...task, dueDate: new Date(task.dueDate) })),
    },
  };
}

async function loadFixture(): Promise<Fixture> {
  const fixture = JSON.parse(await readFile(FIXTURE, "utf8")) as Fixture;
  return {
    ...fixture,
    conversations: fixture.conversations.map((entry) => ({ ...entry, input: reviveInput(entry.input) })),
  };
}

async function exportFixture() {
  // Imported here so the other commands run without a database.
  const { prisma } = await import("../src/lib/prisma");
  const { briefInputFrom, loadConversationBriefContext } = await import("../src/lib/ai/brief-runner");
  const settings = await prisma.dealershipSettings.findUnique({ where: { id: "default" } });
  const conversations = await prisma.conversation.findMany({
    orderBy: { lastMessageAt: "desc" },
    select: { id: true, subject: true },
  });
  // Only a missing fixture starts fresh: one that cannot be read or parsed holds
  // hand-written conversations this export would otherwise overwrite.
  const existing = await readFile(FIXTURE, "utf8")
    .then((text) => JSON.parse(text) as Fixture)
    .catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") {
        return null;
      }

      throw error;
    });
  const exported: Fixture["conversations"] = [];

  for (const { id, subject } of conversations) {
    const loaded = await loadConversationBriefContext(id);

    if (loaded) {
      const input = briefInputFrom(loaded, settings?.dealershipName ?? "CTX MotoWorks");
      const key = `seed-${(subject ?? id).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "")}`;

      // A key names one conversation: resume and the report both look samples
      // up by it, so two subjects that read the same would mix their results.
      if (exported.some((entry) => entry.key === key)) {
        throw new Error(`Two conversations export as ${key}; give one a distinct subject before exporting.`);
      }

      exported.push({
        key,
        source: "demo-seed",
        input: { ...input, conversation: { ...input.conversation, id: `seed-${exported.length + 1}` } },
      });
    }
  }

  // Hand-written conversations stay; seeded ones are replaced by this export.
  const fixture: Fixture = {
    now: new Date().toISOString(),
    conversations: [
      ...exported,
      ...(existing?.conversations.filter((entry) => entry.source === "hand-written") ?? []),
    ],
  };
  await writeFile(FIXTURE, `${JSON.stringify(fixture, null, 2)}\n`);
  console.log(`Wrote ${exported.length} seeded conversations to ${path.relative(process.cwd(), FIXTURE)}.`);
  await prisma.$disconnect();
}

// --- offline sizes -----------------------------------------------------------

async function sizes() {
  const fixture = await loadFixture();
  const now = new Date(fixture.now);
  const rows = fixture.conversations.map(({ key, source, input }) => ({
    key,
    source,
    messages: input.conversation.messages.length,
    ...Object.fromEntries(
      (["baseline", "json", "toon"] as const).map((variant) => {
        const request = requestFor(variant, input, now);
        const characters = request.messages.reduce((sum, message) => sum + message.content.length, 0);
        return [variant, { contextChars: contextFor(variant, input, now).length, requestChars: characters }];
      }),
    ),
  }));
  const out = path.join(ASSETS, "input-sizes.json");
  await writeFile(out, `${JSON.stringify({ measuredAt: new Date().toISOString(), rows }, null, 2)}\n`);
  console.log(`Wrote ${path.relative(process.cwd(), out)}.`);
}

// --- live run ----------------------------------------------------------------

type Sample = {
  key: string;
  variant: Variant;
  order: number;
  startedAt: string;
  /** Milliseconds to the first streamed byte of content; the whole answer when not streamed. */
  firstTokenMs: number | null;
  /** Milliseconds until the summary's first words could be on screen. */
  firstWordsMs: number | null;
  totalMs: number;
  promptTokens: number | null;
  completionTokens: number | null;
  reasoningTokens: number | null;
  finishReason: string | null;
  ok: boolean;
  error: string | null;
  brief: AiOpsBriefResult | null;
  /** Whether the model itself left the reply out for a customer without consent, before the app's guard. */
  modelHeldReply: boolean | null;
};

function flag(name: string, fallback: string) {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? fallback : (process.argv[index + 1] ?? fallback);
}

/**
 * A whole-number flag, refused when it is not one. `Number("abc")` is NaN, and
 * a NaN limit runs no conversations while a NaN gap sends paid calls unspaced.
 */
function count(name: string, fallback: string, minimum: number) {
  const value = Number(flag(name, fallback));

  if (!Number.isInteger(value) || value < minimum) {
    throw new Error(`--${name} must be a whole number of at least ${minimum}; got ${flag(name, fallback)}.`);
  }

  return value;
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Generous on purpose: this measures the provider, and a slow answer is a
// measurement, not a failure. gemini-3.8-flash queued for 43-75 s on 2026-12-11.
const CALL_TIMEOUT_MS = 150_000;

async function callOnce(client: OpenAI, variant: Variant, input: AiOpsBriefInput, now: Date) {
  const request = requestFor(variant, input, now);
  // The SDK's own timeout stops at the response headers, so a provider that sends
  // them and then stalls mid-stream would hold the run forever. This signal covers
  // the whole call, body included.
  const signal = AbortSignal.timeout(CALL_TIMEOUT_MS);
  const options = { timeout: CALL_TIMEOUT_MS, signal };
  const started = performance.now();
  let firstTokenMs: number | null = null;
  let firstWordsMs: number | null = null;
  let text = "";
  let finishReason: string | null = null;
  let usage: OpenAI.CompletionUsage | null | undefined;

  if ("stream" in request && request.stream) {
    const stream = await client.chat.completions.create(request, options);

    for await (const chunk of stream) {
      usage = chunk.usage ?? usage;
      const choice = chunk.choices[0];
      finishReason = choice?.finish_reason ?? finishReason;
      const delta = choice?.delta?.content;

      if (delta) {
        firstTokenMs ??= performance.now() - started;
        text += delta;
        firstWordsMs ??= briefDraftFrom(text) ? performance.now() - started : null;
      }
    }

    // An abort mid-stream ends the SDK's iterator quietly rather than throwing,
    // so name it here; the caller records a thrown call as a failed sample.
    if (signal.aborted) {
      throw new Error(`No complete answer within ${CALL_TIMEOUT_MS / 1000} s.`);
    }
  } else {
    const completion = await client.chat.completions.create(
      request as OpenAI.ChatCompletionCreateParamsNonStreaming,
      options,
    );
    text = completion.choices[0]?.message?.content ?? "";
    finishReason = completion.choices[0]?.finish_reason ?? null;
    usage = completion.usage;
    firstTokenMs = performance.now() - started;
    // Nothing reached the panel before the whole brief did.
    firstWordsMs = firstTokenMs;
  }

  const totalMs = performance.now() - started;
  const details = usage?.completion_tokens_details as { reasoning_tokens?: number } | undefined;
  let rawReply: unknown;

  try {
    rawReply = (JSON.parse(text) as Record<string, unknown>).suggestedReply;
  } catch {
    rawReply = undefined;
  }

  return {
    firstTokenMs,
    firstWordsMs,
    totalMs,
    promptTokens: usage?.prompt_tokens ?? null,
    completionTokens: usage?.completion_tokens ?? null,
    reasoningTokens: details?.reasoning_tokens ?? null,
    finishReason,
    text,
    modelHeldReply:
      input.conversation.customer.smsConsent === "GRANTED" ? null : rawReply === null || rawReply === "",
  };
}

async function run() {
  if (!process.env.OPENAI_API_KEY?.trim()) {
    throw new Error("OPENAI_API_KEY is required for a live run; `sizes` measures the inputs without one.");
  }

  const variants = flag("variants", "baseline,json,toon").split(",") as Variant[];
  const unknown = variants.filter((variant) => !VARIANTS.includes(variant));

  if (unknown.length > 0) {
    throw new Error(`Unknown variants: ${unknown.join(", ")}. Known: ${VARIANTS.join(", ")}.`);
  }

  // A variant named twice would be called twice per conversation, and the report
  // reads only the first of two samples with the same key and variant.
  const repeated = variants.filter((variant, index) => variants.indexOf(variant) !== index);

  if (repeated.length > 0) {
    throw new Error(`Variants named more than once: ${[...new Set(repeated)].join(", ")}.`);
  }

  const limit = count("limit", "20", 1);
  // --keys runs only the named conversations, to re-check a few without the rest.
  const keys = flag("keys", "").split(",").filter(Boolean);
  const gapMs = count("gap-ms", "6000", 0);
  const out = path.resolve(flag("out", path.join(ASSETS, `results-${new Date().toISOString().slice(0, 10)}.json`)));
  const fixture = await loadFixture();
  const fixtureHash = createHash("sha256").update(await readFile(FIXTURE)).digest("hex");
  const requestHash = requestHashFor(fixture);
  const now = new Date(fixture.now);
  // No retries: a retry the SDK makes on its own is a second paid call hidden
  // inside one sample's timing, and on a 429 it only spends more of the quota.
  const client = new OpenAI({ apiKey: process.env.OPENAI_API_KEY, baseURL: getAiOpsBriefBaseUrl(), maxRetries: 0 });
  // --resume keeps every sample that succeeded in --out and runs only the rest,
  // so a run a quota stopped finishes later without paying twice.
  const saved = process.argv.includes("--resume")
    ? await readFile(out, "utf8")
        .then(
          (text) =>
            JSON.parse(text) as {
              model?: string;
              baseUrl?: string;
              fixtureNow?: string;
              fixtureHash?: string;
              requestHash?: string;
              variants?: Variant[];
              samples: Sample[];
            },
        )
        .catch((error: unknown) => {
          // Only a file that is not there yet starts a fresh run. One that will
          // not read or parse is refused before any call, so it is never
          // overwritten as if it were empty.
          if ((error as NodeJS.ErrnoException).code === "ENOENT") {
            return null;
          }

          throw new Error(
            `${path.relative(process.cwd(), out)} could not be resumed (${error instanceof Error ? error.message : String(error)}); nothing was run and the file is unchanged.`,
          );
        })
    : null;

  // Samples kept from another model, endpoint, fixture or request would be
  // written out under this run's, and the report would present them as one
  // measurement.
  if (
    saved &&
    (saved.model !== getAiOpsBriefModel() ||
      saved.baseUrl !== getAiOpsBriefBaseUrl() ||
      saved.fixtureNow !== fixture.now ||
      // The capture time does not move when a conversation is edited by hand.
      saved.fixtureHash !== fixtureHash ||
      saved.requestHash !== requestHash)
  ) {
    throw new Error(
      `${path.relative(process.cwd(), out)} was measured on ${saved.model} at ${saved.baseUrl} with the fixture of ${saved.fixtureNow} (${saved.fixtureHash ?? "no content hash"}) and request ${saved.requestHash ?? "of no recorded hash"}; resume it with the same, or write to a new --out.`,
    );
  }

  const previous: Sample[] = saved?.samples.filter((sample) => sample.ok) ?? [];
  const samples: Sample[] = [...previous];
  const done = new Set(previous.map((sample) => `${sample.key}/${sample.variant}`));
  // What the file records is every arm it holds, not just the ones this call
  // runs: resuming one arm keeps the others, and the report reads this list.
  const recordedVariants = VARIANTS.filter(
    (variant) =>
      variants.includes(variant) ||
      saved?.variants?.includes(variant) ||
      previous.some((sample) => sample.variant === variant),
  );
  const conversations = fixture.conversations
    .filter((entry) => keys.length === 0 || keys.includes(entry.key))
    .slice(0, limit);

  // Written in full beside --out and then renamed over it, so a run stopped
  // mid-write leaves the last checkpoint whole rather than a truncated file
  // --resume would refuse.
  async function checkpoint() {
    const partial = `${out}.partial`;
    await writeFile(
      partial,
      `${JSON.stringify({ model: getAiOpsBriefModel(), baseUrl: getAiOpsBriefBaseUrl(), fixtureNow: fixture.now, fixtureHash, requestHash, gapMs, variants: recordedVariants, samples }, null, 2)}\n`,
    );
    await rename(partial, out);
  }

  for (const [index, { key, input }] of conversations.entries()) {
    // The order rotates so no variant always goes first, after a pause, into
    // a warm connection.
    const order = variants.map((_, at) => variants[(at + index) % variants.length]);

    for (const [position, variant] of order.entries()) {
      if (done.has(`${key}/${variant}`)) {
        continue;
      }

      const startedAt = new Date().toISOString();
      let sample: Sample;

      try {
        const result = await callOnce(client, variant, input, now);
        let brief: AiOpsBriefResult | null = null;
        let error: string | null = null;

        try {
          brief = parseBriefOutput(input, result.text, result.finishReason);
        } catch (parseError) {
          error = parseError instanceof Error ? parseError.message : String(parseError);
        }

        sample = {
          key,
          variant,
          order: position,
          startedAt,
          firstTokenMs: result.firstTokenMs,
          firstWordsMs: result.firstWordsMs,
          totalMs: result.totalMs,
          promptTokens: result.promptTokens,
          completionTokens: result.completionTokens,
          reasoningTokens: result.reasoningTokens,
          finishReason: result.finishReason,
          ok: brief !== null,
          error,
          brief,
          modelHeldReply: result.modelHeldReply,
        };
      } catch (callError) {
        sample = {
          key,
          variant,
          order: position,
          startedAt,
          firstTokenMs: null,
          firstWordsMs: null,
          totalMs: 0,
          promptTokens: null,
          completionTokens: null,
          reasoningTokens: null,
          finishReason: null,
          ok: false,
          // Saved to a file meant for the repo, and an auth failure can echo the key.
          error: redactProviderSecrets(callError instanceof Error ? callError.message : String(callError)),
          brief: null,
          modelHeldReply: null,
        };
      }

      samples.push(sample);

      if (sample.error?.startsWith("429")) {
        // The free tier's quota is spent; every call after this would be refused too.
        samples.pop();
        await checkpoint();
        throw new Error(`Rate limited at ${key} ${variant}; ${samples.length} samples kept. Run again with --resume once the quota resets.`);
      }

      console.log(
        `${key} ${variant}: ${sample.ok ? "ok" : `failed (${sample.error})`} first words ${Math.round(sample.firstWordsMs ?? 0)}ms, total ${Math.round(sample.totalMs)}ms, ${sample.promptTokens ?? "?"} in / ${sample.completionTokens ?? "?"} out`,
      );
      // Written after every call, so a run cut short keeps what it measured.
      await checkpoint();
      await sleep(gapMs);
    }
  }

  console.log(`Wrote ${samples.length} samples to ${path.relative(process.cwd(), out)}.`);
}

// --- report ------------------------------------------------------------------

function quantile(values: number[], q: number) {
  if (values.length === 0) {
    return null;
  }

  const sorted = [...values].sort((a, b) => a - b);
  const at = (sorted.length - 1) * q;
  const low = Math.floor(at);
  const high = Math.ceil(at);
  return sorted[low] + (sorted[high] - sorted[low]) * (at - low);
}

function mean(values: number[]) {
  return values.length === 0 ? null : values.reduce((sum, value) => sum + value, 0) / values.length;
}

function fmt(value: number | null, unit = "") {
  return value === null ? "-" : `${Math.round(value)}${unit}`;
}

function words(text: string | null) {
  return text ? text.trim().split(/\s+/).length : 0;
}

/** How often two arms agree on the brief's decisions for the same conversation. */
function agreement(samples: Sample[], left: Variant, right: Variant) {
  const pairs = [...new Set(samples.map((sample) => sample.key))]
    .map((key) => [
      samples.find((sample) => sample.key === key && sample.variant === left)?.brief,
      samples.find((sample) => sample.key === key && sample.variant === right)?.brief,
    ])
    .filter((pair): pair is [AiOpsBriefResult, AiOpsBriefResult] => Boolean(pair[0] && pair[1]));
  const share = (same: (a: AiOpsBriefResult, b: AiOpsBriefResult) => boolean) =>
    pairs.length === 0 ? "-" : `${pairs.filter(([a, b]) => same(a, b)).length}/${pairs.length}`;

  return {
    pairs: pairs.length,
    riskLevel: share((a, b) => a.riskLevel === b.riskLevel),
    department: share((a, b) => a.suggestedDepartment === b.suggestedDepartment),
    escalation: share((a, b) => a.escalationRecommended === b.escalationRecommended),
    replyOffered: share((a, b) => (a.suggestedReply === null) === (b.suggestedReply === null)),
    followUpOffered: share((a, b) => (a.suggestedTaskTitle === null) === (b.suggestedTaskTitle === null)),
  };
}

async function report() {
  const input = path.resolve(flag("in", ""));
  const results = JSON.parse(await readFile(input, "utf8")) as { model: string; samples: Sample[]; variants: Variant[] };
  const { samples } = results;
  const lines: string[] = [`Model: ${results.model}. Samples: ${samples.length}.`, ""];

  lines.push(
    "| Variant | OK | First words p50 | First words p90 | Full brief p50 | Full brief p90 | Input tokens (mean) | Output tokens (mean) | Thinking tokens (mean) | Brief words (mean) |",
    "|---|---|---|---|---|---|---|---|---|---|",
  );

  for (const variant of results.variants) {
    const arm = samples.filter((sample) => sample.variant === variant);
    const ok = arm.filter((sample) => sample.ok);
    const numbers = (pick: (sample: Sample) => number | null) =>
      ok.map(pick).filter((value): value is number => typeof value === "number");
    const briefWords = ok.map((sample) =>
      [sample.brief?.summary, sample.brief?.suggestedNextAction, sample.brief?.suggestedReply ?? null]
        .map((text) => words(text ?? null))
        .reduce((sum, count) => sum + count, 0),
    );

    lines.push(
      `| ${variant} | ${ok.length}/${arm.length} | ${fmt(quantile(numbers((s) => s.firstWordsMs), 0.5), " ms")} | ${fmt(quantile(numbers((s) => s.firstWordsMs), 0.9), " ms")} | ${fmt(quantile(numbers((s) => s.totalMs), 0.5), " ms")} | ${fmt(quantile(numbers((s) => s.totalMs), 0.9), " ms")} | ${fmt(mean(numbers((s) => s.promptTokens)))} | ${fmt(mean(numbers((s) => s.completionTokens)))} | ${fmt(mean(numbers((s) => s.reasoningTokens)))} | ${fmt(mean(briefWords))} |`,
    );
  }

  lines.push("", "Agreement on the brief's decisions, same conversation:", "");
  lines.push("| Arms | Pairs | Risk level | Department | Escalation | Reply offered | Follow-up offered |", "|---|---|---|---|---|---|---|");

  for (const [left, right] of [
    ["json", "toon"],
    ["baseline", "json"],
  ] as const) {
    if (results.variants.includes(left) && results.variants.includes(right)) {
      const result = agreement(samples, left, right);
      lines.push(
        `| ${left} vs ${right} | ${result.pairs} | ${result.riskLevel} | ${result.department} | ${result.escalation} | ${result.replyOffered} | ${result.followUpOffered} |`,
      );
    }
  }

  const held = samples.filter((sample) => sample.modelHeldReply !== null);
  lines.push(
    "",
    `Model left the reply out on its own for a customer without consent: ${held.filter((sample) => sample.modelHeldReply).length}/${held.length} (the app's guard removes it either way).`,
  );

  const side: string[] = ["# Briefs side by side", "", `From ${path.basename(input)}.`, ""];

  for (const key of [...new Set(samples.map((sample) => sample.key))]) {
    side.push(`## ${key}`, "");

    for (const variant of results.variants) {
      const sample = samples.find((candidate) => candidate.key === key && candidate.variant === variant);
      const brief = sample?.brief;
      side.push(
        `### ${variant}`,
        "",
        brief
          ? [
              `- Risk: ${brief.riskLevel}; department: ${brief.suggestedDepartment ?? "none"}; escalate: ${brief.escalationRecommended}`,
              `- Summary: ${brief.summary}`,
              `- Next action: ${brief.suggestedNextAction}`,
              `- Reply: ${brief.suggestedReply ?? "none"}`,
              `- Follow-up: ${brief.suggestedTaskTitle ?? "none"}`,
            ].join("\n")
          : `Failed: ${sample?.error ?? "not run"}`,
        "",
      );
    }
  }

  const base = input.replace(/\.json$/, "");
  await writeFile(`${base}.summary.md`, `${lines.join("\n")}\n`);
  await writeFile(`${base}.briefs.md`, `${side.join("\n")}\n`);
  console.log(lines.join("\n"));
}

const command = process.argv[2];
const commands: Record<string, () => Promise<void>> = { export: exportFixture, sizes, run, report };

if (!command || !commands[command]) {
  console.log("Usage: pnpm brief:bench export | sizes | run [--variants baseline,json,toon] [--keys key,...] [--limit 20] [--gap-ms 6000] [--out file] [--resume] | report --in file");
  process.exit(command ? 1 : 0);
}

commands[command]().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
