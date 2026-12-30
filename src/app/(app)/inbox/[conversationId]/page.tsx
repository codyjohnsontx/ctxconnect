import { cookies } from "next/headers";
import { notFound } from "next/navigation";
import { InboxView } from "@/components/inbox-view";
import { stopReviewFor } from "@/lib/consent-review";
import { getConsentHistory, getInboxData } from "@/lib/data";
import { DEMO_BRIEF_COOKIE, demoVisit, heldBackBriefPhone } from "@/lib/demo-visit";
import { canAccessConversation } from "@/lib/permissions";
import { prisma } from "@/lib/prisma";
import { requireUser } from "@/lib/session";
import { previewSendBlock } from "@/lib/sms-send";

export const dynamic = "force-dynamic";

// `Run pass` is a Server Action hosted by this route too, so it carries the same
// budget as /inbox. See the ambient pass notes in the README.
export const maxDuration = 300;

type PageProps = {
  params: Promise<{ conversationId: string }>;
  searchParams: Promise<Record<string, string | undefined>>;
};

export default async function ConversationPage({ params, searchParams }: PageProps) {
  const user = await requireUser();
  const { conversationId } = await params;
  const query = await searchParams;
  const conversation = await prisma.conversation.findUnique({
    where: { id: conversationId },
    select: { customerId: true, assignedUserId: true, department: true },
  });

  if (!conversation || !canAccessConversation(user, conversation)) {
    notFound();
  }

  // The gate's dry run, from the same reads the send makes; the send decides again.
  // It does not throw: a failed read comes back as a block, never as allowed.
  // It runs before the thread is read because it may settle the thread's last
  // text, and the bubbles have to show what it settled.
  const sendBlock = await previewSendBlock({ customerId: conversation.customerId, conversationId });
  const data = await getInboxData(user, query, {
    selectedId: conversationId,
    heldBackBriefPhone: heldBackBriefPhone(user, (await cookies()).get(DEMO_BRIEF_COOKIE)?.value),
  });

  // Neither throws: each comes back empty-handed and the card says so.
  const [{ review: stopReview, latestRequest }, consent] = await Promise.all([
    stopReviewFor(user, conversation.customerId),
    getConsentHistory(user, conversation.customerId),
  ]);

  if (!data.selectedConversation) {
    notFound();
  }

  // The badge reads the events the history lists, not the status cached on the
  // customer a moment earlier. The cached one stands if they could not be read.
  const selectedConversation = {
    ...data.selectedConversation,
    customer: { ...data.selectedConversation.customer, ...consent?.status },
  };

  return (
    <InboxView
      {...data}
      selectedConversation={selectedConversation}
      selectedId={conversationId}
      searchParams={query}
      demoVisit={demoVisit(user)}
      currentUser={user}
      sendBlock={sendBlock}
      stopReview={stopReview}
      latestStopRequest={latestRequest}
      consentHistory={consent?.entries ?? null}
    />
  );
}
