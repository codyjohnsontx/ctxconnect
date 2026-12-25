import { ProductEventType, type Prisma, type PrismaClient } from "@/generated/prisma/client";
import { hasCurrentBrief } from "@/lib/ai/ambient-pass";
import type { BriefSource, CallAllowance } from "@/lib/ai/brief-runner";
import { endOfDealershipDay } from "@/lib/dealership-day";
import { prisma } from "@/lib/prisma";

const DEFAULT_DEMO_AI_HOURLY_LIMIT = 5;
const DEFAULT_DEMO_AI_DAILY_CALL_LIMIT = 20;

/**
 * The day the daily allowance counts over: Google's free tier resets its daily
 * request quota at midnight Pacific, so a calendar day there rather than a
 * rolling 24 hours. A rolling window would still be refusing visitors hours
 * after the provider had handed the quota back.
 */
export const DEMO_AI_DAY_TIME_ZONE = "America/Los_Angeles";

/**
 * The window the demo cap counts over. An hour rather than a day: a visitor
 * exploring the demo should see live briefs land, and a small rolling hourly
 * allowance keeps that true for the next visitor too while staying well inside
 * a free provider tier. Every brief is stored, so a thread is only briefed
 * again when something new happens in it; the cap bounds new briefs, never
 * the ones already written.
 */
const DEMO_AI_WINDOW_MS = 60 * 60 * 1000;

/**
 * The event source the seed stamps on the briefs it writes.
 *
 * Deliberately not the insight's `model`: the seed regenerates those rows
 * through the real provider and overwrites that column. The event is rewritten
 * too, but its source is carried across, so this marker survives a reseed.
 */
const SEEDED_BRIEF_SOURCE: BriefSource = "seed";

export function demoAiHourlyLimit() {
  return limitFromEnv("DEMO_AI_HOURLY_LIMIT", DEFAULT_DEMO_AI_HOURLY_LIMIT);
}

/**
 * How many model calls the demo may make in one Pacific day, from
 * `DEMO_AI_DAILY_CALL_LIMIT`.
 *
 * Not the old `DEMO_AI_DAILY_LIMIT`, deliberately: that counted a visitor's
 * successful briefs over a rolling 24 hours, and a value left behind for it in
 * a deployment would otherwise silently become a cap on something else.
 */
export function demoAiDailyCallLimit() {
  return limitFromEnv("DEMO_AI_DAILY_CALL_LIMIT", DEFAULT_DEMO_AI_DAILY_CALL_LIMIT);
}

function limitFromEnv(name: string, fallback: number) {
  // A blank value is unset, not zero. `Number("")` is 0, which would silently
  // turn a variable someone left empty into "the demo may never generate a
  // brief". An explicit 0 is still honoured: it is a legitimate way to turn
  // live AI off for the demo, and quietly replacing it with the default would
  // spend money the operator asked not to spend.
  const raw = process.env[name]?.trim();

  if (!raw) {
    return fallback;
  }

  const parsed = Number(raw);

  if (!Number.isFinite(parsed) || parsed < 0) {
    return fallback;
  }

  return Math.floor(parsed);
}

/**
 * How many live briefs the shared demo account may still generate this hour.
 *
 * Counts successful, non-seeded generations only, so a provider outage or a
 * missing key never burns a visitor's quota. Seeded briefs are recognised by
 * their event's source, which survives the seed's regeneration pass.
 */
export async function remainingDemoBriefQuota(userId: string) {
  const limit = demoAiHourlyLimit();
  const generatedThisHour = {
    type: ProductEventType.AI_INSIGHT_GENERATED,
    userId,
    createdAt: { gte: new Date(Date.now() - DEMO_AI_WINDOW_MS) },
  } satisfies Prisma.ProductEventWhereInput;

  // Subtracted rather than filtered with a negated JSON path, because a negated
  // path also drops rows whose metadata never recorded a source at all.
  const [generatedCount, seededCount] = await Promise.all([
    prisma.productEvent.count({ where: generatedThisHour }),
    prisma.productEvent.count({
      where: { ...generatedThisHour, metadata: { path: ["source"], equals: SEEDED_BRIEF_SOURCE } },
    }),
  ]);

  const visitorCount = Math.max(0, generatedCount - seededCount);

  return { limit, remaining: Math.max(0, limit - visitorCount) };
}

/**
 * The stored brief the demo account gets back instead of a new one, or null
 * when a new one should be written.
 *
 * A brief that is still current has already read everything in the thread, so
 * writing another would spend the shared hourly allowance on nothing new. A
 * dismissed one is not served: the visitor has already rejected it.
 */
export function storedBriefToServe<Insight extends { createdAt: Date; dismissedAt: Date | null }>(conversation: {
  lastMessageAt: Date;
  aiInsights: Insight[];
}): Insight | null {
  const latest = conversation.aiInsights[0];

  return latest && !latest.dismissedAt && hasCurrentBrief(conversation) ? latest : null;
}

/**
 * Whether this deployment serves the demo, and so spends one provider project's
 * daily free quota on it. The same test the sign-in uses to decide whether the
 * demo account exists at all.
 */
export function demoAiDailyCapApplies() {
  return Boolean(process.env.DEMO_USER_EMAIL);
}

/** What spent a call, for whoever reads the ledger later. */
export type DemoAiCallSource = "inbox" | "run_pass" | "sweep" | "seed";

const DEMO_AI_CALL_ACTION = "demo.ai.call";
const DEMO_AI_ALLOWANCE_ENTITY = "DemoAiAllowance";

type AllowanceDb = Pick<PrismaClient, "auditLog">;

/**
 * Names the Pacific day `now` falls in, by that day's last instant. Every call
 * made that day is filed under it, so counting the day is one lookup on the
 * audit log's (entity, entityId) index.
 */
export function demoAiAllowanceDay(now: Date) {
  return endOfDealershipDay(now, DEMO_AI_DAY_TIME_ZONE).toISOString();
}

/**
 * How many more model calls the demo may make today.
 *
 * Counts calls, not briefs, because that is what the provider's free tier
 * counts: a call that failed still spent one. The ledger is the audit log
 * rather than the brief events, because the daily reseed deletes every event
 * on the demo's conversations and its own regeneration writes none.
 */
export async function remainingDemoAiCallsToday(db: AllowanceDb = prisma, now = new Date()) {
  const limit = demoAiDailyCallLimit();
  const used = await db.auditLog.count({
    where: { entity: DEMO_AI_ALLOWANCE_ENTITY, entityId: demoAiAllowanceDay(now) },
  });

  return { limit, remaining: Math.max(0, limit - used) };
}

/**
 * Files one model call against today's allowance. Written before the call, so a
 * call that fails or never reports back is still counted.
 */
export async function recordDemoAiCall(
  {
    source,
    userId,
    conversationId,
  }: { source: DemoAiCallSource; userId: string | null; conversationId: string },
  db: AllowanceDb = prisma,
  now = new Date(),
) {
  await db.auditLog.create({
    data: {
      userId,
      action: DEMO_AI_CALL_ACTION,
      entity: DEMO_AI_ALLOWANCE_ENTITY,
      entityId: demoAiAllowanceDay(now),
      metadata: { source, conversationId },
      createdAt: now,
    },
  });
}

/** Today's allowance as a brief spends it: one call filed for each model turn. */
export function demoCallAllowance(caller: { source: DemoAiCallSource; userId: string | null }): CallAllowance {
  return {
    remaining: async () => (await remainingDemoAiCallsToday()).remaining,
    file: (conversationId) => recordDemoAiCall({ ...caller, conversationId }),
  };
}

/** What the demo says once today's calls are spent. Plain, because it is not a fault. */
export const DEMO_DAILY_CAP_MESSAGE =
  "The demo has used today's new AI briefs. The briefs already written stay, and new ones resume after midnight Pacific time.";

/** Said with the saved brief a visitor gets when a cap stops theirs being written. */
export const DEMO_SAVED_BRIEF_MESSAGE = "The demo has used its new briefs for now, so this is the saved one.";

/** Said with the saved brief a visitor gets when the provider fails to write theirs. */
export const DEMO_PROVIDER_FAILURE_MESSAGE =
  "The AI could not write a new brief just now, so this is the saved one.";
