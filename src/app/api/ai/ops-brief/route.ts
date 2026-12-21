import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { z } from "zod";
import { type ConversationAiInsight, ProductEventType } from "@/generated/prisma/client";
import { BRIEF_STREAM_CONTENT_TYPE, type BriefStreamEvent } from "@/lib/ai/brief-draft";
import { generateAndSaveBrief } from "@/lib/ai/brief-runner";
import {
  DEMO_DAILY_CAP_MESSAGE,
  DEMO_PROVIDER_FAILURE_MESSAGE,
  DEMO_SAVED_BRIEF_MESSAGE,
  recordDemoAiCall,
  remainingDemoAiCallsToday,
  remainingDemoBriefQuota,
  storedBriefToServe,
} from "@/lib/ai/demo-cap";
import { DEMO_BRIEF_COOKIE, demoBriefCookieOptions, demoVisit, heldBackBriefPhone } from "@/lib/demo-visit";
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

  // What a demo visitor is shown if the provider fails. Null for a real
  // account, which is told of the failure instead.
  let briefIfProviderFails: ConversationAiInsight | null = null;

  if (user.isDemo) {
    const conversation = await prisma.conversation.findUnique({
      where: { id: parsed.data.conversationId },
      select: {
        lastMessageAt: true,
        customer: { select: { phone: true } },
        aiInsights: { orderBy: { createdAt: "desc" }, take: 1 },
      },
    });
    const jar = await cookies();
    const heldBack =
      conversation !== null && conversation.customer.phone === heldBackBriefPhone(user, jar.get(DEMO_BRIEF_COOKIE)?.value);

    // This visitor has now asked, so from here on they see the thread's brief
    // like any other - including the saved one, should this request fail.
    if (heldBack) {
      jar.set(DEMO_BRIEF_COOKIE, demoVisit(user) ?? "", demoBriefCookieOptions);
    }

    briefIfProviderFails = conversation?.aiInsights[0] ?? null;

    // A held-back thread is written for each visitor who asks, whoever has
    // already had it briefed; the saved brief is only for when the caps are
    // spent or the provider fails.
    const savedBrief = heldBack ? (conversation?.aiInsights[0] ?? null) : null;
    const storedBrief = conversation && !heldBack ? storedBriefToServe(conversation) : null;

    if (storedBrief) {
      return NextResponse.json({ insight: storedBrief, notice: "Brief is up to date." });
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

      if (savedBrief) {
        return NextResponse.json({ insight: savedBrief, notice: DEMO_SAVED_BRIEF_MESSAGE });
      }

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

      if (savedBrief) {
        return NextResponse.json({ insight: savedBrief, notice: DEMO_SAVED_BRIEF_MESSAGE });
      }

      return NextResponse.json(
        { error: "Demo limit reached: the shared demo writes a few new briefs an hour. Try again later." },
        { status: 429 },
      );
    }

    await recordDemoAiCall({ source: "inbox", userId: user.id, conversationId: parsed.data.conversationId });
  }

  // The brief is streamed: one JSON line for each draft of the panel's fields
  // as the model writes them, then the saved brief or the failure. The status
  // is already 200 by the time a failure is known, so a failure carries the
  // status it would have been answered with, for the panel to read.
  const conversationId = parsed.data.conversationId;
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      let open = true;
      const send = (event: BriefStreamEvent<ConversationAiInsight>) => {
        if (!open) {
          return;
        }

        try {
          controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`));
        } catch {
          // She closed the thread. The brief is still finished and saved: it
          // has been paid for, and the next render shows it.
          open = false;
        }
      };

      try {
        const result = await generateAndSaveBrief({
          conversationId,
          userId: user.id,
          source: "inbox",
          onDraft: (draft) => send({ draft }),
        });

        if (result.ok) {
          send({ insight: result.insight });
        } else if (result.reason === "provider_failure" && briefIfProviderFails) {
          // The runner has already logged and recorded the failure.
          send({ insight: briefIfProviderFails, notice: DEMO_PROVIDER_FAILURE_MESSAGE });
        } else {
          send({ error: result.message, status: statusByReason[result.reason] });
        }
      } catch (error) {
        // Only the runner's reads before the provider call can throw; it
        // records and reports every failure from the call on.
        console.error("AI ops brief stream failed.", { conversationId, userId: user.id, error });
        send({ error: "AI brief could not be generated.", status: 500 });
      }

      if (open) {
        controller.close();
      }
    },
  });

  return new Response(stream, {
    headers: { "Content-Type": BRIEF_STREAM_CONTENT_TYPE, "Cache-Control": "no-store" },
  });
}

const statusByReason = {
  not_found: 404,
  openai_not_configured: 503,
  provider_failure: 502,
  persist_failure: 500,
} as const;
