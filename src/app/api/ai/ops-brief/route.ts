import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { z } from "zod";
import { type ConversationAiInsight, ProductEventType } from "@/generated/prisma/client";
import { BRIEF_STREAM_CONTENT_TYPE, type BriefStreamEvent } from "@/lib/ai/brief-draft";
import { type DemoBriefTerms, generateAndSaveBrief } from "@/lib/ai/brief-runner";
import {
  DEMO_LIMIT_MESSAGES,
  DEMO_PROVIDER_FAILURE_MESSAGE,
  DEMO_SAMPLE_TEXT_MESSAGE,
  DEMO_SAVED_BRIEF_MESSAGES,
  reserveDemoBrief,
  storedBriefToServe,
} from "@/lib/ai/demo-cap";
import { hasTextBeyondSample } from "@/lib/ai/demo-sample";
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

  // What a demo visitor is shown when a new brief cannot be written. Null for a
  // real account, which is told of the failure instead.
  let savedBrief: ConversationAiInsight | null = null;
  let demo: DemoBriefTerms | undefined;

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

    savedBrief = conversation?.aiInsights[0] ?? null;

    // A held-back thread is written for each visitor who asks, whoever has
    // already had it briefed; the saved brief is only for when the caps are
    // spent or the provider fails.
    const storedBrief = conversation && !heldBack ? storedBriefToServe(conversation) : null;

    if (storedBrief) {
      return NextResponse.json({ insight: storedBrief, notice: "Brief is up to date." });
    }

    const reserved = await reserveDemoBrief({
      source: "inbox",
      userId: user.id,
      visit: demoVisit(user),
      conversationId: parsed.data.conversationId,
    });

    if (!reserved.ok) {
      const { reason } = reserved;

      await prisma.productEvent.create({
        data: {
          type: ProductEventType.AI_INSIGHT_FAILED,
          userId: user.id,
          conversationId: parsed.data.conversationId,
          metadata: { source: "inbox", reason },
        },
      });

      // Out of briefs for the day or the hour, the panel keeps whatever brief it
      // is already showing, so only a held-back one has to be handed over.
      if (savedBrief && (heldBack || reason === "demo_visit_cap" || reason === "demo_sample_only")) {
        return NextResponse.json({ insight: savedBrief, notice: DEMO_SAVED_BRIEF_MESSAGES[reason] });
      }

      return NextResponse.json({ error: DEMO_LIMIT_MESSAGES[reason], reason }, { status: 429 });
    }

    demo = reserved.terms;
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
          demo,
        });

        if (result.ok) {
          const leftOut = demo && (await hasTextBeyondSample(conversationId, demo.sample).catch(() => false));

          send({ insight: result.insight, ...(leftOut ? { notice: DEMO_SAMPLE_TEXT_MESSAGE } : {}) });
        } else if (result.reason === "demo_daily_cap") {
          // Another request took the day's last call while this one was being written.
          const { reason } = result;

          send(
            savedBrief
              ? { insight: savedBrief, notice: DEMO_SAVED_BRIEF_MESSAGES[reason] }
              : { error: DEMO_LIMIT_MESSAGES[reason], status: statusByReason[reason], reason },
          );
        } else if (result.reason === "provider_failure" && savedBrief) {
          // The runner has already logged and recorded the failure.
          send({ insight: savedBrief, notice: DEMO_PROVIDER_FAILURE_MESSAGE });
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
  demo_daily_cap: 429,
} as const;
