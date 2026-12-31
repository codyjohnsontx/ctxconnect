import type { Prisma, PrismaClient } from "@/generated/prisma/client";
import { hasCurrentBrief } from "@/lib/ai/ambient-pass";
import type { DemoBriefTerms } from "@/lib/ai/brief-runner";
import { sampleThreads } from "@/lib/ai/demo-sample";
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

/** New briefs one demo visit, which is one sign-in, may have written. */
export const DEMO_AI_BRIEFS_PER_VISIT = 3;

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

const DEMO_AI_BRIEF_ENTITY = "DemoAiBrief";
/** A brief being written, or written. Counts for its visit and its hour. */
const DEMO_AI_BRIEF_ACTION = "demo.ai.brief";
/** One that came to nothing after a model call. Counts for its visit only. */
const DEMO_AI_BRIEF_FAILED_ACTION = "demo.ai.brief.failed";

/**
 * Runs `work` with every other count of the demo's AI held back until it has
 * committed, so what it counts is still true when it files its own row.
 *
 * The lock belongs to the transaction, never the session: the app reaches
 * Postgres through a pooler, which hands a connection to somebody else between
 * transactions. `work` must be short and must not call the provider. The time is
 * the database's, read under the lock, so every server files under one clock.
 */
function countingDemoAi<Result>(db: PrismaClient, work: (tx: Prisma.TransactionClient, now: Date) => Promise<Result>) {
  return db.$transaction(
    async (tx) => {
      // Its own statement: what is counted next has to be read after the lock is held.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('attend.demo-ai'))`;
      const [{ now }] = await tx.$queryRaw<
        [{ now: bigint }]
      >`SELECT (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::bigint AS now`;

      return work(tx, new Date(Number(now)));
    },
    { maxWait: 10_000, timeout: 10_000 },
  );
}

/**
 * Names the Pacific day `now` falls in, by that day's last instant. Every call
 * made that day is filed under it, so counting the day is one lookup on the
 * audit log's (entity, entityId) index.
 */
export function demoAiAllowanceDay(now: Date) {
  return endOfDealershipDay(now, DEMO_AI_DAY_TIME_ZONE).toISOString();
}

/**
 * How many more model calls the demo may make today. For deciding what to ask
 * for; whether a call is made is `takeDemoAiCall`'s answer.
 *
 * Counts calls, not briefs, because that is what the provider's quota counts: a
 * call that failed still spent one. The ledger is the audit log rather than the
 * brief events, because the daily reseed deletes every event on the demo's
 * conversations and its own regeneration writes none.
 */
export async function demoAiCallsLeft(db: Prisma.TransactionClient = prisma, now = new Date()) {
  const used = await db.auditLog.count({
    where: { entity: DEMO_AI_ALLOWANCE_ENTITY, entityId: demoAiAllowanceDay(now) },
  });

  return Math.max(0, demoAiDailyCallLimit() - used);
}

/**
 * Counts today's calls and files one more, as one step. False when none is left,
 * and then the call must not be made. Taken before the call, so one that fails or
 * never reports back is still counted.
 */
export function takeDemoAiCall(
  { source, userId, conversationId }: { source: DemoAiCallSource; userId: string | null; conversationId: string },
  db: PrismaClient = prisma,
) {
  return countingDemoAi(db, async (tx, now) => {
    if ((await demoAiCallsLeft(tx, now)) <= 0) {
      return false;
    }

    await tx.auditLog.create({
      data: {
        userId,
        action: DEMO_AI_CALL_ACTION,
        entity: DEMO_AI_ALLOWANCE_ENTITY,
        entityId: demoAiAllowanceDay(now),
        metadata: { source, conversationId },
        createdAt: now,
      },
    });

    return true;
  });
}

/** Why the demo did not write a new brief. */
export type DemoLimit =
  | "demo_daily_cap"
  | "demo_visit_cap"
  | "demo_cap"
  | "demo_sample_only"
  /** The seed has not recorded its sample text in this database yet. */
  | "demo_not_ready";

/**
 * Asks for one new brief on the demo: its terms, or which limit refused it.
 *
 * A visitor's brief is reserved here, before its first call, against their visit
 * and the hour. `terms.settle` closes the reservation: a brief that was written
 * keeps it; one that failed after a model call gives the hour back and still
 * counts for the visit; one that never reached the model gives both back. A
 * reservation nobody settles, because its request was killed, leaves the hour
 * when the hour is over.
 *
 * `visit` is null for the scheduled sweep, which only the day's calls limit.
 */
export async function reserveDemoBrief({
  source,
  userId,
  visit,
  conversationId,
}: {
  source: DemoAiCallSource;
  userId: string | null;
  visit: string | null;
  conversationId: string;
}): Promise<{ ok: true; terms: DemoBriefTerms } | { ok: false; reason: DemoLimit }> {
  const samples = await sampleThreads();
  const sample = samples[conversationId];

  if (!sample) {
    return { ok: false, reason: Object.keys(samples).length === 0 ? "demo_not_ready" : "demo_sample_only" };
  }

  const reserved = await countingDemoAi(prisma, async (tx, now): Promise<{ id: string | null } | DemoLimit> => {
    // The day first, then the visit: waiting an hour changes neither.
    if ((await demoAiCallsLeft(tx, now)) <= 0) {
      return "demo_daily_cap";
    }

    if (visit === null) {
      return { id: null };
    }

    const [thisVisit, thisHour] = [
      await tx.auditLog.count({ where: { entity: DEMO_AI_BRIEF_ENTITY, entityId: visit } }),
      await tx.auditLog.count({
        where: {
          entity: DEMO_AI_BRIEF_ENTITY,
          action: DEMO_AI_BRIEF_ACTION,
          createdAt: { gte: new Date(now.getTime() - DEMO_AI_WINDOW_MS) },
        },
      }),
    ];

    if (thisVisit >= DEMO_AI_BRIEFS_PER_VISIT) {
      return "demo_visit_cap";
    }

    if (thisHour >= demoAiHourlyLimit()) {
      return "demo_cap";
    }

    return tx.auditLog.create({
      data: {
        userId,
        action: DEMO_AI_BRIEF_ACTION,
        entity: DEMO_AI_BRIEF_ENTITY,
        entityId: visit,
        metadata: { source, conversationId },
        createdAt: now,
      },
      select: { id: true },
    });
  });

  if (typeof reserved === "string") {
    return { ok: false, reason: reserved };
  }

  let callsTaken = 0;

  return {
    ok: true,
    terms: {
      sample,
      callsLeft: () => demoAiCallsLeft(),
      async takeCall() {
        const taken = await takeDemoAiCall({ source, userId, conversationId });
        callsTaken += taken ? 1 : 0;

        return taken;
      },
      async settle(written) {
        if (reserved.id === null || written) {
          return;
        }

        const where = { id: reserved.id };

        // The brief has already ended one way or the other. A reservation that
        // cannot be closed counts for its hour, which is the safe side to err on.
        await (callsTaken > 0
          ? prisma.auditLog.update({ where, data: { action: DEMO_AI_BRIEF_FAILED_ACTION } })
          : prisma.auditLog.delete({ where })
        ).catch((error) => {
          console.error("Failed to close a demo brief's reservation.", {
            conversationId,
            error: error instanceof Error ? error.message : error,
          });
        });
      },
    },
  };
}

/** What the demo says when it writes no new brief. Plain, because none of these is a fault. */
export const DEMO_LIMIT_MESSAGES: Record<DemoLimit, string> = {
  demo_daily_cap:
    "The demo has used today's new AI briefs. The briefs already written stay, and new ones resume after midnight Pacific time.",
  demo_visit_cap: `This visit has used its ${DEMO_AI_BRIEFS_PER_VISIT} new AI briefs. The briefs already written stay.`,
  demo_cap: "Demo limit reached: the shared demo writes a few new briefs an hour. Try again later.",
  demo_sample_only: "The demo writes new AI briefs for its sample conversations only.",
  demo_not_ready:
    "The demo writes new AI briefs again after its next daily reset. The briefs already written stay.",
};

const DEMO_SAVED_BRIEF_MESSAGE = "The demo has used its new briefs for now, so this is the saved one.";

/** Said with the saved brief a visitor gets instead of a new one. */
export const DEMO_SAVED_BRIEF_MESSAGES: Record<DemoLimit, string> = {
  demo_daily_cap: DEMO_SAVED_BRIEF_MESSAGE,
  demo_visit_cap: `This visit has used its ${DEMO_AI_BRIEFS_PER_VISIT} new AI briefs, so this is the saved one.`,
  demo_cap: DEMO_SAVED_BRIEF_MESSAGE,
  demo_sample_only: DEMO_LIMIT_MESSAGES.demo_sample_only,
  demo_not_ready: "The demo writes new AI briefs again after its next daily reset, so this is the saved one.",
};

/** Said with a new brief on a thread that holds something a visitor typed. */
export const DEMO_SAMPLE_TEXT_MESSAGE =
  "The demo's briefs read the sample conversation, not what was added to it here.";

/** Said with the saved brief a visitor gets when the provider fails to write theirs. */
export const DEMO_PROVIDER_FAILURE_MESSAGE =
  "The AI could not write a new brief just now, so this is the saved one.";
