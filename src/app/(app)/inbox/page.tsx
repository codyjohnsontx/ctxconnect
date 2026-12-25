import { cookies } from "next/headers";
import { InboxView } from "@/components/inbox-view";
import { getInboxData } from "@/lib/data";
import { DEMO_BRIEF_COOKIE, demoVisit, heldBackBriefPhone } from "@/lib/demo-visit";
import { requireUser } from "@/lib/session";

export const dynamic = "force-dynamic";

// `Run pass` is a Server Action hosted by this route, so its invocation has to
// cover up to AI_PASS_MAX_BRIEFS sequential briefs. Same budget as the cron
// routes that run the identical pass. See the ambient pass notes in the README.
export const maxDuration = 300;

type PageProps = {
  searchParams: Promise<Record<string, string | undefined>>;
};

export default async function InboxPage({ searchParams }: PageProps) {
  const user = await requireUser();
  const params = await searchParams;
  const data = await getInboxData(user, params, {
    heldBackBriefPhone: heldBackBriefPhone(user, (await cookies()).get(DEMO_BRIEF_COOKIE)?.value),
  });

  return <InboxView {...data} searchParams={params} demoVisit={demoVisit(user)} currentUser={user} />;
}
