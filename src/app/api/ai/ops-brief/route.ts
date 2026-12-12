import { NextResponse } from "next/server";
import { z } from "zod";
import { ProductEventType } from "@/generated/prisma/client";
import { generateAndSaveBrief } from "@/lib/ai/brief-runner";
import {
  DEMO_DAILY_CAP_MESSAGE,
  recordDemoAiCall,
  remainingDemoAiCallsToday,
  remainingDemoBriefQuota,
  storedBriefToServe,
} from "@/lib/ai/demo-cap";
import { prisma } from "@/lib/prisma";
import { requireConversationAccess } from "@/lib/permissions";
import { conversationAccessErrorResponse } from "@/lib/route-errors";
import { getActiveSessionUser } from "@/lib/session";

const requestSchema = z.object({
  conversationId: z.string().min(1),
});

export async function POST(request: Request) {
  const user = await getActiveSessionUser();

  if (!user) {
    return NextResponse.json({ error: "Authentication required." }, { status: 401 });
  }

  const parsed = requestSchema.safeParse(await request.json().catch(() => null));

  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid AI ops brief payload." }, { status: 400 });
  }

  try {
    await requireConversationAccess(user, parsed.data.conversationId);
  } catch (error) {
    const response = conversationAccessErrorResponse(error);

    if (response) {
      return response;
    }

    console.error("Failed to authorize AI ops brief.", {
      conversationId: parsed.data.conversationId,
      userId: user.id,
      error,
    });
    return NextResponse.json({ error: "Failed to load conversation." }, { status: 500 });
  }

  if (user.isDemo) {
    const conversation = await prisma.conversation.findUnique({
      where: { id: parsed.data.conversationId },
      select: { lastMessageAt: true, aiInsights: { orderBy: { createdAt: "desc" }, take: 1 } },
    });
    const storedBrief = conversation ? storedBriefToServe(conversation) : null;

    if (storedBrief) {
      return NextResponse.json({ insight: storedBrief, current: true });
    }

    // The day's allowance first: once it is spent, waiting an hour changes
    // nothing, so the visitor is told when new briefs actually resume.
    const daily = await remainingDemoAiCallsToday();

    if (daily.remaining <= 0) {
      await prisma.productEvent.create({
        data: {
          type: ProductEventType.AI_INSIGHT_FAILED,
          userId: user.id,
          conversationId: parsed.data.conversationId,
          metadata: { source: "inbox", reason: "demo_daily_cap", limit: daily.limit },
        },
      });

      return NextResponse.json({ error: DEMO_DAILY_CAP_MESSAGE, reason: "demo_daily_cap" }, { status: 429 });
    }

    const { limit, remaining } = await remainingDemoBriefQuota(user.id);

    if (remaining <= 0) {
      await prisma.productEvent.create({
        data: {
          type: ProductEventType.AI_INSIGHT_FAILED,
          userId: user.id,
          conversationId: parsed.data.conversationId,
          metadata: {
            source: "inbox",
            reason: "demo_cap",
            limit,
          },
        },
      });

      return NextResponse.json(
        { error: "Demo limit reached: the shared demo writes a few new briefs an hour. Try again later." },
        { status: 429 },
      );
    }

    await recordDemoAiCall({ source: "inbox", userId: user.id, conversationId: parsed.data.conversationId });
  }

  const result = await generateAndSaveBrief({
    conversationId: parsed.data.conversationId,
    userId: user.id,
    source: "inbox",
  });

  if (result.ok) {
    return NextResponse.json({ insight: result.insight });
  }

  const statusByReason = {
    not_found: 404,
    openai_not_configured: 503,
    provider_failure: 502,
    persist_failure: 500,
  } as const;

  return NextResponse.json({ error: result.message }, { status: statusByReason[result.reason] });
}
