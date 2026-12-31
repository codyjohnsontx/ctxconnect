"use client";

import { type ReactNode, useEffect, useLayoutEffect, useRef, useState, useTransition } from "react";
import {
  Check,
  ChevronRight,
  Clipboard,
  Copy,
  Loader2,
  MessageSquareReply,
  Sparkles,
  StickyNote,
  ThumbsDown,
} from "lucide-react";
import { useRouter } from "next/navigation";
import { BriefText, briefLineCount } from "@/components/brief-text";
import { TickButtonLabel } from "@/components/confirmation-tick";
import { Alert } from "@/components/ui/alert";
import { Button, ButtonLink } from "@/components/ui/button";
import { PriorityDot, type PriorityTone } from "@/components/ui/priority-dot";
import { SectionHeader } from "@/components/ui/section-header";
import { Department, Priority } from "@/generated/prisma/client";
import { findMatchingFollowUp } from "@/lib/follow-ups";
import { CONFIRMATION_MS } from "@/lib/motion";
import { showFollowUpForm, showNoteBox } from "@/lib/brief-forms";
import { offerReply } from "@/lib/use-reply";
import { labelize } from "@/lib/utils";
import { BRIEF_STREAM_CONTENT_TYPE, type BriefDraft, readBriefStream } from "@/lib/ai/brief-draft";
import { mayReplace, writtenBefore } from "@/lib/brief-recency";

type AiInsightAction = "ACCEPTED" | "DISMISSED" | "REPLY_COPIED";

type AiOpsBriefInsight = {
  id: string;
  model: string;
  summary: string;
  customerNeed: string;
  riskLevel: Priority;
  riskReasons: unknown;
  escalationRecommended: boolean;
  escalationReason: string | null;
  suggestedDepartment: Department | null;
  suggestedNextAction: string;
  suggestedReply: string | null;
  suggestedTaskTitle: string | null;
  confidence: number;
  /** When the brief was written; the server row carries it, and a stand-in may not. */
  createdAt?: string | Date | null;
  acceptedAt?: string | Date | null;
  dismissedAt?: string | Date | null;
};

type OpenFollowUp = {
  id: string;
  title: string;
  /** Pre-formatted on the server so it reads the same as the follow-up list. */
  dueLabel: string;
};

type AiOpsBriefProps = {
  conversationId: string;
  initialInsight?: AiOpsBriefInsight | null;
  /**
   * The thread's still-open follow-ups. The brief recommends a follow-up from
   * the same thread history that produced them, so it regularly recommends one
   * that is already on the board; without this the panel would happily stack a
   * second copy of it.
   */
  openFollowUps?: readonly OpenFollowUp[];
  /**
   * Whether `initialInsight` still describes the thread's newest activity. The
   * verdict is threaded as a value rather than computed here: it comes from the
   * same `hasCurrentBrief` predicate the inbox row and the queue counter use,
   * and that predicate sits beside the ambient pass, which imports prisma and
   * must not be pulled into the client bundle.
   */
  briefIsCurrent?: boolean;
  /**
   * Whether a new brief can be written. Without a key the panel shows the brief
   * the thread already has and offers no button that could only fail.
   */
  aiConfigured?: boolean;
  /** Whether the message box is open for this customer, so a reply has somewhere to go. */
  canReply?: boolean;
};

// A Normal risk is info rather than neutral: neutral is for a brief that no
// longer describes the thread.
const riskTone: Record<Priority, PriorityTone> = {
  LOW: "success",
  NORMAL: "info",
  HIGH: "warning",
  URGENT: "critical",
};

// What a screen reader hears while a button shows its tick.
const tickAnnouncement = {
  accept: "Recommendation accepted.",
  copy: "Suggested reply copied.",
  use: "Suggested reply added to the message box.",
};

// The suggested reply's own surface inside the tinted card.
const replyBoxClass = "rounded-md bg-surface p-3";

function riskReasons(value: unknown) {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

/**
 * The brief as the card that leads the thread's panel, in Attend's own tint:
 * it is the one part of the panel Attend wrote, and what it says to do is the
 * reason the thread is where it is in the queue.
 */
export function AiOpsBrief({
  conversationId,
  initialInsight = null,
  openFollowUps = [],
  briefIsCurrent = true,
  aiConfigured = true,
  canReply = true,
}: AiOpsBriefProps) {
  const router = useRouter();
  const [insight, setInsight] = useState<AiOpsBriefInsight | null>(initialInsight);
  const [error, setError] = useState<{ message: string; status?: number; reason?: string } | null>(null);
  // A notice is about the brief it was raised on, like a tick below.
  const [notice, setNotice] = useState<{ text: string; insightId: string } | null>(null);
  const [isPending, startTransition] = useTransition();
  // The brief being written, shown as it comes in until the saved one lands.
  const [draft, setDraft] = useState<BriefDraft | null>(null);
  // Whether More is open. Held here because a draft replaces the brief, More
  // with it, and the brief that lands after should open the way she left it.
  const [moreOpen, setMoreOpen] = useState(false);
  // The brief that arrived while this panel was open, if any. Only that one
  // writes itself in; a brief already there when the thread opened is printed.
  const [arrivedId, setArrivedId] = useState<string | null>(null);
  // Which button is showing its tick, for which brief, and for how long. The
  // brief id is kept because a pass can swap the brief in while the tick is
  // still up, and a tick for the old brief must not read as one for the new.
  const [confirmed, setConfirmed] = useState<{ action: "accept" | "copy" | "use"; insightId: string } | null>(null);
  // A pass can land a brief on this thread while the panel is open; the server
  // render then hands down a brief this panel has never seen. Adopt it as an
  // arrival rather than keeping the older one until the thread is reopened -
  // unless it is older than the one on show, which a refresh that started
  // before a generation finished can hand down; that one is left behind, and
  // the refresh the generation itself asked for brings the newer brief back.
  const [seenInitialId, setSeenInitialId] = useState(initialInsight?.id ?? null);
  // The brief on show, readable from a request that finishes after a re-render.
  // Kept in a layout effect, which runs in the same commit as the render that
  // changed the brief: a passive effect waits for paint, and a generation
  // answer landing in that gap would be judged against a brief no longer shown.
  const shownRef = useRef<AiOpsBriefInsight | null>(insight);

  useLayoutEffect(() => {
    shownRef.current = insight;
  }, [insight]);

  if ((initialInsight?.id ?? null) !== seenInitialId) {
    setSeenInitialId(initialInsight?.id ?? null);

    if (initialInsight && initialInsight.id !== insight?.id && !writtenBefore(initialInsight, insight)) {
      setInsight(initialInsight);
      setArrivedId(initialInsight.id);
    }
  }

  useEffect(() => {
    if (!confirmed) {
      return;
    }

    const timer = window.setTimeout(() => setConfirmed(null), CONFIRMATION_MS);

    return () => window.clearTimeout(timer);
  }, [confirmed]);

  // The note and follow-up forms stage the id of the brief "Use note" or "Use
  // as follow-up" came from. Whenever the brief on show changes - generated
  // here, or adopted from a pass - that staged id names a brief she is no
  // longer looking at, so it is cleared before a note or task can be written
  // against it.
  const shownInsightId = insight?.id ?? null;
  useEffect(() => {
    for (const selector of ["input[data-ai-note-insight]", "input[data-ai-follow-up-insight]"]) {
      const staged = document.querySelector<HTMLInputElement>(selector);

      if (staged) {
        staged.value = "";
      }
    }
  }, [shownInsightId]);
  // The verdict describes the brief the server rendered. A brief generated here
  // has just read the whole thread, so it is current until the next server
  // render says otherwise.
  const showsEarlierBrief = insight?.id === initialInsight?.id && !briefIsCurrent;
  const trackedFollowUp = findMatchingFollowUp(insight?.suggestedTaskTitle, openFollowUps);

  async function generateBrief() {
    const requestedFromId = insight?.id ?? null;
    setError(null);
    setNotice(null);
    startTransition(async () => {
      // Whether the brief was on screen as it was written; one that was does
      // not write itself in a second time when it lands.
      let streamed = false;

      function land(arrived: AiOpsBriefInsight, noticeText?: string) {
        const shown = shownRef.current;

        // A newer brief adopted while this request ran stays; the server's
        // answer is still refreshed into the row and the panel's next render.
        // Decided against the brief in state, which is the one on show
        // whatever the ref has caught up with; the ref only decides whether
        // the answer reads as an arrival.
        setInsight((existing) => (mayReplace(arrived, existing, requestedFromId) ? arrived : existing));

        if (!mayReplace(arrived, shown, requestedFromId)) {
          router.refresh();
          return;
        }

        // The effect above clears the staged ids once the new brief is shown.
        if (arrived.id !== shown?.id && !streamed) {
          setArrivedId(arrived.id);
        }

        router.refresh();

        if (noticeText) {
          setNotice({ text: noticeText, insightId: arrived.id });
        }
      }

      try {
        const response = await fetch("/api/ai/ops-brief", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ conversationId }),
        });

        // A brief being written streams in; a stored brief, and any refusal
        // made before writing started, is answered whole.
        if (response.ok && response.body && response.headers.get("Content-Type")?.startsWith(BRIEF_STREAM_CONTENT_TYPE)) {
          await readBriefStream<AiOpsBriefInsight>(response.body, (event) => {
            if ("draft" in event) {
              streamed = true;
              setDraft(event.draft);
            } else if ("insight" in event) {
              setDraft(null);
              land(event.insight, event.notice);
            } else {
              setDraft(null);
              setError({ message: event.error, status: event.status, reason: event.reason });
              // A demo visitor whose brief failed is no longer kept from the
              // thread's saved one; the server render hands it down.
              router.refresh();
            }
          });
          return;
        }

        const payload = (await response.json().catch(() => null)) as {
          insight?: AiOpsBriefInsight;
          notice?: string;
          error?: string;
          reason?: string;
        } | null;

        if (!response.ok) {
          setError({
            message: payload?.error ?? "AI brief could not be generated.",
            status: response.status,
            reason: payload?.reason,
          });
          return;
        }

        if (payload?.insight) {
          land(payload.insight, payload.notice);
        }
      } catch {
        setDraft(null);
        setError({ message: "AI brief request failed. Check your connection and try again." });
      }
    });
  }

  async function recordAction(action: AiInsightAction) {
    if (!insight) {
      return false;
    }

    try {
      const response = await fetch(`/api/ai/ops-brief/${insight.id}/action`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action }),
      });

      if (!response.ok) {
        setError({ message: "AI action could not be recorded.", status: response.status });
        return false;
      }
    } catch {
      setError({ message: "AI action could not be recorded. Check your connection and try again." });
      return false;
    }

    setError(null);
    router.refresh();
    return true;
  }

  // Accept and Dismiss record against the brief on show when they were
  // pressed. The result lands only if that brief is still the one on show: a
  // pass can swap in a newer brief while the request is in flight, and the
  // server's answer was about the old one. The refresh in recordAction keeps
  // the server authoritative either way.
  function accept() {
    const requestedId = insight?.id;
    setNotice(null);
    startTransition(async () => {
      if (await recordAction("ACCEPTED")) {
        setInsight((current) =>
          current && current.id === requestedId
            ? { ...current, acceptedAt: new Date().toISOString(), dismissedAt: null }
            : current,
        );
        // The tick on the button is the confirmation; the live region below
        // still announces it for a screen reader.
        if (requestedId) {
          setConfirmed({ action: "accept", insightId: requestedId });
        }
      }
    });
  }

  function dismiss() {
    const requestedId = insight?.id;
    setNotice(null);
    startTransition(async () => {
      if (await recordAction("DISMISSED")) {
        setInsight((current) =>
          current && current.id === requestedId
            ? { ...current, acceptedAt: null, dismissedAt: new Date().toISOString() }
            : current,
        );
        if (requestedId) {
          setNotice({ text: "Recommendation dismissed.", insightId: requestedId });
        }
      }
    });
  }

  function copyReply() {
    if (!insight?.suggestedReply) {
      return;
    }

    setNotice(null);
    startTransition(async () => {
      try {
        await navigator.clipboard.writeText(insight.suggestedReply ?? "");
      } catch {
        setError({ message: "Suggested reply could not be copied." });
        return;
      }

      if (await recordAction("REPLY_COPIED")) {
        setConfirmed({ action: "copy", insightId: insight.id });
      }
    });
  }

  function useReply() {
    if (!insight?.suggestedReply) {
      return;
    }

    setNotice(null);

    if (!offerReply({ conversationId, reply: insight.suggestedReply })) {
      setError({ message: "The message box is busy sending. Try again in a moment." });
      return;
    }

    setConfirmed({ action: "use", insightId: insight.id });
    // Counted with the copies: both are the advisor taking the suggested reply.
    startTransition(async () => {
      await recordAction("REPLY_COPIED");
    });
  }

  function useAsNote() {
    if (!insight) {
      return;
    }

    const textarea = document.querySelector<HTMLTextAreaElement>('textarea[name="body"]');
    const aiInsightInput = document.querySelector<HTMLInputElement>("input[data-ai-note-insight]");

    if (textarea) {
      textarea.value = insight.suggestedNextAction;
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
      // The note box is in the composer, behind its Internal note switch.
      showNoteBox();
    }

    if (aiInsightInput) {
      aiInsightInput.value = insight.id;
    }

    setNotice({
      text: textarea ? "Internal note draft filled." : insight.suggestedNextAction,
      insightId: insight.id,
    });
  }

  function useAsFollowUp() {
    if (!insight?.suggestedTaskTitle || trackedFollowUp) {
      return;
    }

    const input = document.querySelector<HTMLInputElement>('input[name="title"]');
    const aiInsightInput = document.querySelector<HTMLInputElement>("input[data-ai-follow-up-insight]");

    if (input) {
      input.value = insight.suggestedTaskTitle;
      input.dispatchEvent(new Event("input", { bubbles: true }));
      // The form is behind the Follow-ups section's New button.
      showFollowUpForm();
    }

    if (aiInsightInput) {
      aiInsightInput.value = insight.id;
    }

    setNotice({ text: input ? "Follow-up title filled." : insight.suggestedTaskTitle, insightId: insight.id });
  }

  const reasons = insight ? riskReasons(insight.riskReasons) : [];
  const arriving = insight !== null && insight.id === arrivedId;
  // A tick belongs to the brief it was earned on.
  const ticking = confirmed && insight && confirmed.insightId === insight.id ? confirmed.action : null;
  const shownNotice = notice && insight && notice.insightId === insight.id ? notice.text : null;
  const summaryLines = insight ? briefLineCount(insight.summary) : 0;
  const nextAction = insight
    ? insight.suggestedDepartment
      ? `${labelize(insight.suggestedDepartment)}: ${insight.suggestedNextAction}`
      : insight.suggestedNextAction
    : "";
  const nextActionLines = briefLineCount(nextAction);
  const suggestedReply = insight?.suggestedReply ?? "No customer reply recommended.";
  const briefLinesTotal = summaryLines + nextActionLines + briefLineCount(suggestedReply);

  return (
    <div className="flex flex-col gap-3 rounded-lg bg-accent-surface p-3.5" data-tour={insight ? "brief" : undefined}>
      <SectionHeader
        className="flex-wrap"
        title={
          <span className="flex items-center gap-1.5 whitespace-nowrap text-accent">
            <Sparkles className="size-3.5" aria-hidden="true" />
            AI Ops Brief
          </span>
        }
        trailing={
          // The fields grow while it writes; this says they are not finished.
          draft ? (
            <span className="inline-flex items-center gap-1 text-200 text-text-muted">
              <Loader2 className="size-3.5 motion-safe:animate-spin" aria-hidden="true" />
              Writing
            </span>
          ) : insight ? (
            <PriorityDot tone={showsEarlierBrief ? "neutral" : riskTone[insight.riskLevel]}>
              {showsEarlierBrief ? `${labelize(insight.riskLevel)} · earlier brief` : labelize(insight.riskLevel)}
            </PriorityDot>
          ) : null
        }
      />

      {draft ? <BriefDraftFields draft={draft} /> : null}

      {isPending && !insight && !draft ? (
        <div className="flex flex-col gap-2">
          <div className="h-3 w-4/5 animate-pulse rounded-sm bg-surface" />
          <div className="h-3 w-2/3 animate-pulse rounded-sm bg-surface" />
          <div className="h-16 animate-pulse rounded-md bg-surface" />
        </div>
      ) : null}

      {!insight && !isPending ? (
        aiConfigured ? (
          <Button onClick={generateBrief} disabled={isPending} variant="secondary" className="w-full">
            <Sparkles className="size-3.5" />
            Generate brief
          </Button>
        ) : (
          <p className="text-text-muted">No brief for this conversation yet.</p>
        )
      ) : null}

      {insight && !draft ? (
        <>
          {/* What she needs to act, up front: what is going on, what to do,
              and what to say. The reasoning behind it is one press away under
              More, for when she wants to check the AI's working. */}
          {/* A brief that has just arrived writes itself in, one line after
              the next, the three fields following on from each other. Keyed by
              the brief so a second arrival starts over. */}
          <dl key={insight.id} className="flex flex-col gap-3">
            <BriefField label="Summary">
              <BriefText text={insight.summary} arriving={arriving} linesTotal={briefLinesTotal} />
            </BriefField>
            <BriefField label="Next action" strong>
              <BriefText
                text={nextAction}
                arriving={arriving}
                linesBefore={summaryLines}
                linesTotal={briefLinesTotal}
              />
            </BriefField>
            {/* The words she can send sit on the plain surface, as the text
                they would become, with the two ways to take them underneath. */}
            <BriefField
              label="Suggested reply"
              tour={insight.suggestedReply ? "suggested-reply" : undefined}
              className={replyBoxClass}
              actions={
                <>
                  <Button
                    onClick={useReply}
                    disabled={isPending || !insight.suggestedReply || !canReply}
                    size="sm"
                    className="flex-[2_1_auto]"
                  >
                    <TickButtonLabel ticking={ticking === "use"} tickLabel="Added" tone="inherit">
                      <MessageSquareReply className="size-3.5" />
                      Use reply
                    </TickButtonLabel>
                  </Button>
                  <Button
                    onClick={copyReply}
                    disabled={isPending || !insight.suggestedReply}
                    variant="secondary"
                    size="sm"
                    className="flex-[1_1_auto]"
                  >
                    <TickButtonLabel ticking={ticking === "copy"} tickLabel="Copied">
                      <Copy className="size-3.5" />
                      Copy reply
                    </TickButtonLabel>
                  </Button>
                </>
              }
            >
              <BriefText
                text={suggestedReply}
                arriving={arriving}
                linesBefore={summaryLines + nextActionLines}
                linesTotal={briefLinesTotal}
              />
            </BriefField>
          </dl>

          {/* Two rows on purpose: the panel is too narrow for all of these on
              one line, and a lone button wrapping under the others reads as a
              mistake. What she does with the brief sits above; turning it
              down or asking for another sits under it, quieter. */}
          <div className="flex flex-col gap-1">
            <div className="flex gap-2">
              <Button
                onClick={accept}
                disabled={isPending || Boolean(insight.acceptedAt)}
                variant="secondary"
                size="sm"
                className="flex-1"
              >
                <TickButtonLabel ticking={ticking === "accept"} tickLabel="Accepted">
                  <Check className="size-3.5" />
                  {insight.acceptedAt ? "Accepted" : "Accept"}
                </TickButtonLabel>
              </Button>
              <Button onClick={useAsNote} disabled={isPending} variant="secondary" size="sm" className="flex-1">
                <StickyNote className="size-3.5" />
                Use note
              </Button>
            </div>
            <div className="-ml-2 flex flex-wrap gap-1">
              <Button onClick={dismiss} disabled={isPending || Boolean(insight.dismissedAt)} variant="tertiary" size="sm">
                <ThumbsDown className="size-3.5" />
                Dismiss
              </Button>
              {aiConfigured ? (
                <Button onClick={generateBrief} disabled={isPending} variant="tertiary" size="sm">
                  {isPending ? <Loader2 className="size-3.5 animate-spin" /> : <Sparkles className="size-3.5" />}
                  Generate new brief
                </Button>
              ) : null}
            </div>
          </div>

          {/* Native disclosure, so it opens with the keyboard and a screen
              reader. Its open state is mirrored into moreOpen because a draft
              unmounts it, and a brief generated in place should keep
              whichever way she left it. */}
          <details
            className="group"
            open={moreOpen}
            onToggle={(event) => setMoreOpen(event.currentTarget.open)}
          >
            <summary className="flex cursor-pointer list-none items-center gap-1 text-200 font-medium text-text-muted hover:text-text [&::-webkit-details-marker]:hidden">
              <ChevronRight className="size-3.5 transition-transform group-open:rotate-90" aria-hidden="true" />
              More
            </summary>
            <dl className="mt-3 flex flex-col gap-3">
              <BriefField label="Customer need">{insight.customerNeed}</BriefField>
              <BriefField label="Risk">
                {reasons.length === 0 ? (
                  <span className="text-text-muted">No specific risk reasons returned.</span>
                ) : (
                  <ul className="flex list-disc flex-col gap-1 pl-4">
                    {reasons.map((reason) => (
                      <li key={reason}>{reason}</li>
                    ))}
                  </ul>
                )}
              </BriefField>
              <BriefField label="Escalation">
                {insight.escalationRecommended
                  ? insight.escalationReason ?? "Escalation recommended."
                  : "No escalation recommended."}
              </BriefField>
              <BriefField
                label="Follow-up"
                note={trackedFollowUp ? `Already on this thread, due ${trackedFollowUp.dueLabel}.` : null}
              >
                {insight.suggestedTaskTitle ?? "No follow-up task recommended."}
              </BriefField>
            </dl>
            <div className="mt-2 flex flex-wrap gap-1">
              {/* Not a disabled button: "there is already one of these" is only
                  useful if she can get to the one that exists, read its due date
                  and see who owns it. It is on this same panel, so the control
                  takes her to it rather than going dead. */}
              {trackedFollowUp ? (
                <ButtonLink href={`#follow-up-${trackedFollowUp.id}`} variant="secondary" size="sm">
                  <Check className="size-3.5" />
                  See the follow-up
                </ButtonLink>
              ) : (
                <Button
                  onClick={useAsFollowUp}
                  disabled={isPending || !insight.suggestedTaskTitle}
                  variant="secondary"
                  size="sm"
                >
                  <Clipboard className="size-3.5" />
                  Use as follow-up
                </Button>
              )}
            </div>
          </details>
        </>
      ) : null}

      {/* The live regions stay mounted so a screen reader hears each notice
          arrive; a region rendered together with its text is not announced.
          The -mt-3 cancels the column's gap while both are empty, and each
          notice brings the gap back with its own mt-3. */}
      <div className="-mt-3">
        <div role="alert">
          {error ? (
            <Alert
              // The demo's day or visit having no new brief left is not a fault:
              // it is said plainly, and the brief already on screen stays.
              variant={
                ["demo_daily_cap", "demo_visit_cap", "demo_not_ready"].includes(error.reason ?? "")
                  ? "info"
                  : error.status === 429 || error.status === 503
                    ? "warning"
                    : "critical"
              }
              inline
              className="mt-3"
            >
              {error.message}
            </Alert>
          ) : null}
        </div>
        <div role="status" aria-live="polite">
          {shownNotice ? (
            <Alert variant="success" inline className="mt-3">
              {shownNotice}
            </Alert>
          ) : null}
          {/* Spoken, not shown: the tick on the button is the visible half. */}
          {ticking ? (
            <span className="sr-only">
              {tickAnnouncement[ticking]}
            </span>
          ) : null}
        </div>
      </div>
    </div>
  );
}

/**
 * The brief while the model is still writing it: the three fields the
 * finished brief leads with, each shown once the model reaches it. Nothing on
 * it can be acted on, because none of it is saved until the whole brief has
 * been checked.
 */
function BriefDraftFields({ draft }: { draft: BriefDraft }) {
  const nextAction =
    draft.suggestedNextAction === undefined
      ? null
      : draft.suggestedDepartment
        ? `${labelize(draft.suggestedDepartment)}: ${draft.suggestedNextAction}`
        : draft.suggestedNextAction;

  return (
    <dl className="flex flex-col gap-3" aria-busy="true">
      <BriefField label="Summary">{draft.summary}</BriefField>
      {nextAction ? (
        <BriefField label="Next action" strong>
          {nextAction}
        </BriefField>
      ) : null}
      {draft.suggestedReply === undefined ? null : (
        <BriefField label="Suggested reply" className={replyBoxClass}>
          {draft.suggestedReply ?? "No customer reply recommended."}
        </BriefField>
      )}
    </dl>
  );
}

function BriefField({
  label,
  note = null,
  tour,
  strong = false,
  className,
  actions = null,
  children,
}: {
  label: string;
  note?: string | null;
  /** Names the field for the first-visit tour to point at. */
  tour?: string;
  /** The field she acts on: a size up and in semibold. */
  strong?: boolean;
  className?: string;
  /** Buttons that act on this field's text, under it. */
  actions?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div data-tour={tour} className={className}>
      <dt className="mb-1 text-200 font-medium text-text-muted">{label}</dt>
      <dd className={strong ? "text-400 font-semibold" : "leading-5"}>{children}</dd>
      {note ? <dd className="mt-1 text-200 text-warning">{note}</dd> : null}
      {actions ? <dd className="mt-2.5 flex flex-wrap gap-2">{actions}</dd> : null}
    </div>
  );
}
