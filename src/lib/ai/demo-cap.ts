import { ProductEventType, type Prisma } from "@/generated/prisma/client";
import { hasCurrentBrief } from "@/lib/ai/ambient-pass";
import type { BriefSource } from "@/lib/ai/brief-runner";
import { prisma } from "@/lib/prisma";

const DEFAULT_DEMO_AI_HOURLY_LIMIT = 5;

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
  // A blank value is unset, not zero. `Number("")` is 0, which would silently
  // turn a variable someone left empty into "the demo may never generate a
  // brief". An explicit 0 is still honoured: it is a legitimate way to turn
  // live AI off for the demo, and quietly replacing it with the default would
  // spend money the operator asked not to spend.
  const raw = process.env.DEMO_AI_HOURLY_LIMIT?.trim();

  if (!raw) {
    return DEFAULT_DEMO_AI_HOURLY_LIMIT;
  }

  const parsed = Number(raw);

  if (!Number.isFinite(parsed) || parsed < 0) {
    return DEFAULT_DEMO_AI_HOURLY_LIMIT;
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
