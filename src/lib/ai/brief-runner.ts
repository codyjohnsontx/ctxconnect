import {
  type ConversationAiInsight,
  type Prisma,
  ProductEventType,
} from "@/generated/prisma/client";
import type { BriefDraft } from "@/lib/ai/brief-draft";
import { briefTasksQuery, briefToolbox } from "@/lib/ai/brief-tools";
import type { SampleThread } from "@/lib/ai/demo-sample";
import {
  type AiOpsBriefInput,
  generateAiOpsBrief,
  getAiOpsBriefModel,
  isAiOpsBriefConfigured,
  MAX_BRIEF_TURNS,
  redactProviderSecrets,
  truncateForAi,
} from "@/lib/ai/ops-brief";
import { isUnnamedCustomer } from "@/lib/customer-identity";
import { prisma } from "@/lib/prisma";

const AI_CONTEXT_MESSAGE_DAYS = 90;
const MAX_AI_MESSAGES = 30;
const MAX_SUBJECT_CHARS = 240;
const MAX_CUSTOMER_NOTES_CHARS = 800;
const MAX_MESSAGE_BODY_CHARS = 1400;

/** Where a brief request came from. Recorded on every AI ProductEvent. */
export type BriefSource = "inbox" | "ambient_pass" | "seed";

export type BriefFailureReason =
  | "not_found"
  | "openai_not_configured"
  | "provider_failure"
  | "persist_failure"
  /** The demo's last call of the day went to another request while this brief was being written. */
  | "demo_daily_cap";

/** What one brief on the demo is held to; see reserveDemoBrief in demo-cap.ts. */
export type DemoBriefTerms = {
  /** The only text on the thread the model is given. */
  sample: SampleThread;
  callsLeft: () => Promise<number>;
  /** Counts and files one call, as one step. False means the call must not be made. */
  takeCall: () => Promise<boolean>;
  /** Told once how the brief ended. Never throws. */
  settle: (written: boolean) => Promise<void>;
};

class DemoCallsSpent extends Error {}

export type BriefRunResult =
  | { ok: true; insight: ConversationAiInsight }
  | { ok: false; reason: BriefFailureReason; message: string };

function daysAgo(days: number) {
  return new Date(Date.now() - days * 24 * 60 * 60 * 1000);
}

/**
 * Records a ProductEvent without letting telemetry decide the caller's fate.
 *
 * These writes sit on the failure paths, where throwing would replace the
 * failure the caller is trying to report with a database error, and would abort
 * the ambient pass mid-sweep so every remaining conversation went unprocessed.
 * Losing one analytics row is the cheaper loss.
 */
async function recordEvent(data: Prisma.ProductEventUncheckedCreateInput) {
  try {
    await prisma.productEvent.create({ data });
  } catch (error) {
    console.error("Failed to record an AI ProductEvent.", {
      type: data.type,
      conversationId: data.conversationId,
      error: error instanceof Error ? error.message : error,
    });
  }
}

/**
 * Stores what one brief request looked up on the way: see BriefToolTraceEntry.
 *
 * Its own write, after the brief's: a brief already paid for is not lost over
 * its trace, and on a database that does not have the table yet the brief is
 * saved all the same.
 */
async function saveTrace(data: Prisma.AiBriefTraceUncheckedCreateInput) {
  try {
    await prisma.aiBriefTrace.create({ data });
  } catch (error) {
    console.error("Failed to save an AI brief's tool trace.", {
      conversationId: data.conversationId,
      error: error instanceof Error ? error.message : error,
    });
  }
}

/**
 * Counts the briefs a conversation already has, for telemetry only.
 *
 * Guarded for the same reason the writes above are: a query that exists to
 * describe the run must not be able to end it. An unknown count is recorded as
 * null, which the event taxonomy already treats as an optional field.
 */
async function countExistingInsights(conversationId: string) {
  try {
    return await prisma.conversationAiInsight.count({ where: { conversationId } });
  } catch (error) {
    console.error("Failed to count existing AI insights.", {
      conversationId,
      error: error instanceof Error ? error.message : error,
    });

    return null;
  }
}

/**
 * Loads the bounded slice of a conversation that is safe and useful to send to
 * the model: recent messages and live tasks only, every free-text field capped.
 * With `sample`, only the text in it.
 */
export async function loadConversationBriefContext(conversationId: string, sample?: SampleThread) {
  const conversation = await prisma.conversation.findUnique({
    where: { id: conversationId },
    select: {
      id: true,
      department: true,
      status: true,
      priority: true,
      subject: true,
      customer: {
        select: {
          name: true,
          // Tells a name from the one Attend made up; never sent to the model.
          phone: true,
          smsConsent: true,
          notes: true,
        },
      },
      messages: {
        where: {
          id: { in: sample?.messageIds },
          createdAt: { gte: daysAgo(AI_CONTEXT_MESSAGE_DAYS) },
        },
        orderBy: { createdAt: "desc" },
        take: MAX_AI_MESSAGES,
        select: {
          direction: true,
          body: true,
          deliveryStatus: true,
          createdAt: true,
          sender: {
            select: {
              name: true,
            },
          },
        },
      },
      // Counted for a model that has tools, which reads them with
      // get_follow_ups, and sent whole when there is only one call to spend.
      tasks: briefTasksQuery(sample?.taskIds),
    },
  });

  if (conversation && sample) {
    Object.assign(conversation.customer, { name: sample.customerName, notes: sample.customerNotes });
  }

  return conversation;
}

/**
 * What the model is given about a loaded conversation: oldest message first,
 * every free-text field capped. Exported so the latency benchmark
 * (scripts/brief-bench.ts) reads its conversations exactly as a brief does.
 */
export function briefInputFrom(
  conversation: NonNullable<Awaited<ReturnType<typeof loadConversationBriefContext>>>,
  dealershipName: string | null,
): AiOpsBriefInput {
  return {
    dealershipName,
    conversation: {
      id: conversation.id,
      department: conversation.department,
      status: conversation.status,
      priority: conversation.priority,
      subject: truncateForAi(conversation.subject, MAX_SUBJECT_CHARS),
      customer: {
        name: isUnnamedCustomer(conversation.customer.name, conversation.customer.phone)
          ? null
          : truncateForAi(conversation.customer.name, 120),
        smsConsent: conversation.customer.smsConsent,
        notes: truncateForAi(conversation.customer.notes, MAX_CUSTOMER_NOTES_CHARS),
      },
      messages: [...conversation.messages].reverse().map((message) => ({
        direction: message.direction,
        body: truncateForAi(message.body, MAX_MESSAGE_BODY_CHARS) ?? "",
        deliveryStatus: message.deliveryStatus,
        createdAt: message.createdAt,
        senderName: truncateForAi(message.sender?.name ?? null, 120),
      })),
      tasks: conversation.tasks.map((task) => ({
        title: task.title,
        dueDate: task.dueDate,
        status: task.status,
        priority: task.priority,
      })),
    },
  };
}

/**
 * Generates one AI ops brief and persists it with its ProductEvents.
 *
 * Every exit path is recorded. A missing key or a provider failure returns a
 * failure result and writes AI_INSIGHT_FAILED; neither one ever writes a brief,
 * so the UI degrades to "no brief" rather than to a fabricated one.
 *
 * `onDraft` hears the brief as it is written, for a caller that shows it
 * coming in; what is saved and returned is only ever the finished brief.
 *
 * `userId` is also whose access the brief's tools are held to. Null is the
 * scheduled sweep, so a caller acting for a person must always pass theirs.
 */
export async function generateAndSaveBrief(request: BriefRunRequest): Promise<BriefRunResult> {
  let written = false;

  try {
    const result = await runBrief(request);
    written = result.ok;

    return result;
  } finally {
    await request.demo?.settle(written);
  }
}

type BriefRunRequest = {
  conversationId: string;
  userId: string | null;
  source: BriefSource;
  onDraft?: (draft: BriefDraft) => void;
  demo?: DemoBriefTerms;
  /** Most model calls this brief may make. One sends everything at once, with no tools. */
  maxTurns?: number;
};

async function runBrief({
  conversationId,
  userId,
  source,
  onDraft,
  demo,
  maxTurns = MAX_BRIEF_TURNS,
}: BriefRunRequest): Promise<BriefRunResult> {
  const conversation = await loadConversationBriefContext(conversationId, demo?.sample);

  if (!conversation) {
    return { ok: false, reason: "not_found", message: "Conversation not found." };
  }

  await recordEvent({
    type: ProductEventType.AI_INSIGHT_REQUESTED,
    userId,
    conversationId: conversation.id,
    metadata: {
      source,
      existingInsightCount: await countExistingInsights(conversation.id),
    },
  });

  if (!isAiOpsBriefConfigured()) {
    await recordEvent({
      type: ProductEventType.AI_INSIGHT_FAILED,
      userId,
      conversationId: conversation.id,
      metadata: { source, reason: "openai_not_configured" },
    });

    return {
      ok: false,
      reason: "openai_not_configured",
      message: "AI is not configured. Add OPENAI_API_KEY to enable AI ops briefs.",
    };
  }

  const dealershipSettings = await prisma.dealershipSettings.findUnique({
    where: { id: "default" },
    select: { dealershipName: true },
  });
  const dealershipName = dealershipSettings?.dealershipName ?? null;
  const model = getAiOpsBriefModel();
  const toolbox = briefToolbox({
    conversationId: conversation.id,
    staffUserId: userId,
    dealershipName,
    sample: demo?.sample,
  });
  // A demo with one call left spends it on the single request that carries
  // everything, not on a first turn it could not follow up.
  const turnsAllowed = demo ? Math.min(maxTurns, await demo.callsLeft()) : maxTurns;
  let turns = 0;

  const trace = (outcome: { aiInsightId?: string; error?: string }) =>
    saveTrace({
      conversationId: conversation.id,
      requestedByUserId: userId,
      source,
      model,
      turns,
      toolCalls: toolbox.trace,
      ...outcome,
    });

  let brief;

  try {
    brief = await generateAiOpsBrief(briefInputFrom(conversation, dealershipName), {
      onDraft,
      toolbox,
      maxTurns: turnsAllowed,
      beforeTurn: async (turn) => {
        if (demo && !(await demo.takeCall())) {
          throw new DemoCallsSpent("The demo has no model call left today.");
        }

        turns = turn;
      },
    });
  } catch (error) {
    if (error instanceof DemoCallsSpent) {
      await recordEvent({
        type: ProductEventType.AI_INSIGHT_FAILED,
        userId,
        conversationId: conversation.id,
        metadata: { source, reason: "demo_daily_cap" },
      });
      await trace({ error: error.message });

      return { ok: false, reason: "demo_daily_cap", message: error.message };
    }

    const errorMessage = redactProviderSecrets(
      error instanceof Error ? error.message : "AI provider failed.",
    );

    await recordEvent({
      type: ProductEventType.AI_INSIGHT_FAILED,
      userId,
      conversationId: conversation.id,
      metadata: {
        source,
        reason: "provider_failure",
        message: errorMessage,
        model,
      },
    });

    console.error("AI ops brief generation failed.", {
      conversationId: conversation.id,
      userId,
      source,
      model,
      error: errorMessage,
    });
    await trace({ error: errorMessage });

    return {
      ok: false,
      reason: "provider_failure",
      message: "AI provider failed to generate a brief.",
    };
  }

  let insight: ConversationAiInsight;

  try {
    insight = await prisma.$transaction(async (tx) => {
      const createdInsight = await tx.conversationAiInsight.create({
        data: {
          conversationId: conversation.id,
          requestedByUserId: userId,
          model,
          summary: brief.summary,
          customerNeed: brief.customerNeed,
          riskLevel: brief.riskLevel,
          riskReasons: brief.riskReasons,
          escalationRecommended: brief.escalationRecommended,
          escalationReason: brief.escalationReason,
          suggestedDepartment: brief.suggestedDepartment,
          suggestedNextAction: brief.suggestedNextAction,
          suggestedReply: brief.suggestedReply,
          suggestedTaskTitle: brief.suggestedTaskTitle,
          confidence: brief.confidence,
        },
      });

      await tx.productEvent.create({
        data: {
          type: ProductEventType.AI_INSIGHT_GENERATED,
          userId,
          conversationId: conversation.id,
          aiInsightId: createdInsight.id,
          metadata: {
            source,
            model,
            riskLevel: createdInsight.riskLevel,
            escalationRecommended: createdInsight.escalationRecommended,
          },
        },
      });

      return createdInsight;
    });
  } catch (error) {
    // The brief was generated and paid for, so a failed write is recorded
    // rather than thrown: a pass over many conversations must count this one as
    // failed and keep going.
    console.error("AI ops brief persistence failed.", {
      conversationId: conversation.id,
      userId,
      source,
      model,
      error,
    });

    await prisma.productEvent
      .create({
        data: {
          type: ProductEventType.AI_INSIGHT_FAILED,
          userId,
          conversationId: conversation.id,
          metadata: { source, reason: "persist_failure", model },
        },
      })
      .catch((eventError) => {
        console.error("Failed to record AI ops brief persistence failure.", eventError);
      });
    await trace({ error: "The brief could not be saved." });

    return {
      ok: false,
      reason: "persist_failure",
      message: "AI brief generated but could not be saved.",
    };
  }

  await trace({ aiInsightId: insight.id });

  return { ok: true, insight };
}
