"use client";

import { type ReactNode, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore, useTransition } from "react";
import { MessageCircle, SendHorizonal, StickyNote } from "lucide-react";
import { useRouter } from "next/navigation";
import { addInternalNote } from "@/app/actions";
import { LocalTimestamp, TextingOpensAt } from "@/components/local-timestamp";
import { Alert } from "@/components/ui/alert";
import { Button, ButtonLink } from "@/components/ui/button";
import { Select, Textarea } from "@/components/ui/field";
import { SHOW_NOTE_EVENT } from "@/lib/brief-forms";
import { addDemoReply, demoRepliesKey } from "@/lib/demo-replies";
import { type Draft, draftStorageKey, parseDraft, serializeDraft } from "@/lib/drafts";
import { CUSTOMER_CONSENT_ID } from "@/lib/consent-record";
import { type SendOutcome, demoSendOutcome, locksDraft, maySend, sendOutcome, showsSendError, standingSendError } from "@/lib/send-answer";
import type { SendBlock } from "@/lib/send-gate";
import { smsTooLong } from "@/lib/sms-length";
import { fillTemplate, listBlanks, remainingBlanks } from "@/lib/templates";
import { askOnceTextingOpens } from "@/lib/texting-opens";
import { USE_REPLY_EVENT, type UseReplyDetail, draftWithReply, withDealershipBlank } from "@/lib/use-reply";
import { cn } from "@/lib/utils";
import type { Department } from "@/generated/prisma/client";

type Template = {
  id: string;
  name: string;
  department: Department;
  body: string;
};

type MessageComposerProps = {
  conversationId: string;
  /** The signed-in advisor, so a shared browser keeps drafts apart. */
  userId: string;
  /** null while the customer still carries the name Attend invented from their number. */
  customerName: string | null;
  /** null when nobody has picked the thread up. */
  advisorName: string | null;
  /** null when no dealership name has been configured. */
  dealershipName: string | null;
  /** null when the customer has no vehicle linked. */
  unit: string | null;
  department: Department;
  templates: Template[];
  /** Why the send gate will not let a text go to this customer, or null when it will. */
  sendBlock?: SendBlock | null;
  /** The demo visit a simulated reply is kept under; null for a real account. */
  demoVisit?: string | null;
  /** The last reply staff wrote that the customer never received, if any. */
  unsentBody?: string | null;
};

const EMPTY_DRAFT: Draft = { body: "", blanks: [] };

// The box inside the composer's card: the card draws the edge and the focus
// ring, so the field itself draws neither.
const boxClass =
  "min-h-20 resize-none rounded-none border-0 bg-transparent px-3.5 py-3 focus-visible:ring-0";

function readStoredDraft(key: string): Draft | null {
  try {
    return parseDraft(window.localStorage.getItem(key), Date.now());
  } catch {
    return null;
  }
}

/** Whether the browser kept it. A private window or a locked-down profile throws. */
function writeStoredDraft(key: string, draft: Draft): boolean {
  try {
    const payload = serializeDraft(draft, Date.now());

    if (payload === null) {
      window.localStorage.removeItem(key);
    } else {
      window.localStorage.setItem(key, payload);
    }

    return true;
  } catch {
    return false;
  }
}

/**
 * Drop an entry the read path refuses - past its twelve hours, or
 * unrecognisable - because it is unsent customer-facing text that is never
 * going back in the box. Only this advisor's entry for this thread: sign-out
 * owns the rest of her keys, and nobody owns anyone else's.
 */
function purgeUnusableDraft(key: string) {
  try {
    const raw = window.localStorage.getItem(key);

    if (raw !== null && parseDraft(raw, Date.now()) === null) {
      window.localStorage.removeItem(key);
    }
  } catch {
    // Storage is unavailable, so there is nothing stored to remove.
  }
}

// The stored draft only exists in the browser, so the server render has to be
// the empty box and the first client render has to match it. These three feed
// the standard "am I hydrated yet" read.
const noStoreToSubscribeTo = () => () => {};
const onTheClient = () => true;
const onTheServer = () => false;

export function MessageComposer({
  conversationId,
  userId,
  customerName,
  advisorName,
  dealershipName,
  unit,
  department,
  templates,
  sendBlock,
  demoVisit = null,
  unsentBody,
}: MessageComposerProps) {
  // The box and Send are held apart: outside texting hours she can still write.
  const locked = locksDraft(sendBlock);
  // Names the line that says why, so a control the lock turns off can point at it.
  const sendBlockId = useId();
  const router = useRouter();
  // What she has typed here in this visit, or null while the box is still
  // showing whatever she left behind last time.
  const [edited, setEdited] = useState<Draft | null>(null);
  const [error, setError] = useState<{ message: string; deliveryUnknown: boolean } | null>(null);
  const standingError = standingSendError(error, sendBlock);

  if (standingError !== error) {
    setError(standingError);
  }

  const [isPending, startTransition] = useTransition();
  const bodyRef = useRef<HTMLTextAreaElement>(null);
  const noteRef = useRef<HTMLTextAreaElement>(null);
  // What the box is for right now. A text and a note are two forms with two
  // buttons, never one box that changes its meaning: a note sent to a customer
  // is the one mistake this layout could make. It opens on the text every time
  // a thread is opened, because the composer is keyed by the conversation.
  const [mode, setMode] = useState<"text" | "note">("text");
  // Whether this browser has actually kept anything. Held here and set from the
  // storage calls themselves, because a browser that reads and refuses to write
  // is the one that leaves "Saved as a draft on this device." sitting over text
  // that was never stored.
  const [storageWorks, setStorageWorks] = useState(true);

  const hydrated = useSyncExternalStore(noStoreToSubscribeTo, onTheClient, onTheServer);

  const storageKey = draftStorageKey(userId, conversationId);

  // Until she touches the box it shows the reply she was part-way through when
  // she last left this thread. The queue on the left is how she checks
  // anything, and clicking it used to hand the text back as an empty box.
  const stored = hydrated && !edited ? readStoredDraft(storageKey) : null;
  const draft = edited ?? stored ?? EMPTY_DRAFT;
  // Blanks travel with the body rather than in their own state, so a draft put
  // back after a reload still knows which brackets Attend left and which are
  // her own words.
  const { body, blanks } = draft;

  const unfilled = useMemo(() => remainingBlanks(body, blanks), [body, blanks]);

  // Refused before Send rather than after it. The route refuses too, but by then
  // she has already pressed the button and the reply reads as broken software.
  // Read from the body on every render, because where the line is depends on
  // what is in the box: one pasted emoji moves it from 1600 characters to 700.
  const tooLong = smsTooLong(body);
  const sendable = maySend({ sendBlock, body, unfilled, tooLong: Boolean(tooLong) });

  // The unsent reply is only worth offering back while the box is empty. Once
  // she has started typing, replacing what she wrote would cost more than the
  // retyping it saves.
  const canRestoreUnsent = Boolean(unsentBody) && !body.trim() && !locked && !isPending;

  // A draft too old to put back is cleared rather than left behind: the read
  // above already refused it, and a shared front-desk browser must not still be
  // holding it tomorrow for whoever signs in next. This one stays an effect
  // because it is storage being tidied on the way in and nothing on screen
  // waits on the answer.
  useEffect(() => {
    purgeUnusableDraft(storageKey);
  }, [storageKey]);

  // The block names the minute texting opens, so a page left open must not go on
  // refusing past it. The server's clock decides, not this one: it is asked a
  // few seconds late, and again while it still answers with quiet hours.
  const opensAtMs = sendBlock?.opensAt?.getTime() ?? null;

  useEffect(() => {
    if (opensAtMs === null) {
      return;
    }

    return askOnceTextingOpens(opensAtMs, {
      reach: () => fetch("/favicon.ico", { method: "HEAD", cache: "no-store", signal: AbortSignal.timeout(10_000) }),
      refresh: () => router.refresh(),
    });
  }, [opensAtMs, router]);

  // Keeping the draft is what her typing does, not what rendering does, so the
  // write lives with the edit instead of in an effect watching for one. Two
  // things follow. Nothing is written until she has actually edited something,
  // so the first renders - before hydration has had a chance to read - cannot
  // erase the stored draft. And the reassurance below is never shown over a
  // write that has already failed, because both land in the same render.
  function commitDraft(next: Draft) {
    setEdited(next);
    setStorageWorks(writeStoredDraft(storageKey, next));
  }

  const availableTemplates = useMemo(
    () => templates.filter((template) => template.department === department || template.department === "GENERAL"),
    [department, templates],
  );

  function applyTemplate(templateId: string) {
    const template = templates.find((item) => item.id === templateId);

    // A locked box takes nothing, as with "Use reply" below: a template put
    // there would replace a draft she cannot see to or change.
    if (!template || locked) {
      return;
    }

    const filled = fillTemplate(template.body, { customerName, advisorName, dealershipName, unit });

    commitDraft({ body: filled.body, blanks: filled.blanks });
    setError(null);

    // Put the cursor on the first blank so filling it in is the next keystroke
    // rather than a hunt through the sentence.
    const first = filled.blanks[0];

    if (first) {
      const start = filled.body.indexOf(first);

      requestAnimationFrame(() => {
        bodyRef.current?.focus();
        bodyRef.current?.setSelectionRange(start, start + first.length);
      });
    }
  }

  // "Use reply" on the brief. Subscribed again on every render so it always
  // adds to the draft on screen.
  useEffect(() => {
    function takeReply(event: Event) {
      const { conversationId: forConversation, reply } = (event as CustomEvent<UseReplyDetail>).detail;

      if (forConversation !== conversationId || locked || isPending) {
        return;
      }

      event.preventDefault();

      const next = draftWithReply(draft, reply);
      commitDraft(next);
      setError(null);
      setMode("text");

      // After the render that puts the text in the box, so the cursor lands at
      // its end, ready to edit.
      requestAnimationFrame(() => {
        bodyRef.current?.focus();
        bodyRef.current?.setSelectionRange(next.body.length, next.body.length);
      });
    }

    window.addEventListener(USE_REPLY_EVENT, takeReply);

    return () => window.removeEventListener(USE_REPLY_EVENT, takeReply);
  });

  // "Use note" on the brief has just filled the note box; show it.
  useEffect(() => {
    function showNote() {
      setMode("note");
      requestAnimationFrame(() => noteRef.current?.focus());
    }

    window.addEventListener(SHOW_NOTE_EVENT, showNote);

    return () => window.removeEventListener(SHOW_NOTE_EVENT, showNote);
  }, []);

  async function sendMessage() {
    if (!sendable) {
      return;
    }

    setError(null);
    startTransition(async () => {
      // The route may have sent it and died before answering, so a request that
      // never came back is unknown, not failed.
      const response = await fetch("/api/messages/send", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ conversationId, body }),
      }).catch(() => null);

      const payload = await response?.json().catch(() => null);
      let outcome: SendOutcome;

      if (demoVisit === null) {
        outcome = sendOutcome(
          response && { ok: response.ok, status: response.status, payload: response.ok ? null : payload },
        );
      } else {
        // The server simulates the send, never this component: it answers the
        // demo account with the reply to show and sends nothing.
        const { reply, ...simulated } = demoSendOutcome(response && { ok: response.ok, payload });

        if (reply) {
          addDemoReply(demoRepliesKey(demoVisit, conversationId), reply);
        }

        outcome = simulated;
      }

      setError(outcome.error);

      // An empty edit rather than no edit: it clears the box and, with it, the
      // stored draft the reply came from. A refused send keeps it in the box.
      if (outcome.clearDraft) {
        commitDraft(EMPTY_DRAFT);
      }

      // Refresh either way: a failed send is in the thread as undelivered, and
      // a refused one comes back as the block below, dated, with the draft
      // still in the box.
      router.refresh();
    });
  }

  return (
    <div className="@container flex flex-col gap-2 bg-page px-4 pb-4 lg:px-5">
      {canRestoreUnsent ? (
        <Alert
          variant="critical"
          inline
          action={
            <Button type="button" size="sm" variant="secondary" onClick={() => setEdited(withDealershipBlank({ body: unsentBody ?? "", blanks: [] }))}>
              Rewrite it
            </Button>
          }
        >
          {customerName ?? "This customer"} never got your last reply.
        </Alert>
      ) : null}
      {/* One card for whatever she is writing. The card owns the edge and the
          focus ring; a note turns the whole card the note's colour, the same
          tint the saved note will have in the thread above. */}
      <div
        className={cn(
          "flex flex-col overflow-hidden rounded-lg border shadow-low transition-[border-color,box-shadow] focus-within:ring-3",
          mode === "note"
            ? "border-warning-border bg-warning-surface focus-within:ring-warning-border/40"
            : "border-border-strong bg-surface focus-within:border-focus focus-within:ring-focus-ring",
        )}
      >
        <div className="flex flex-wrap items-center justify-between gap-2 px-2 pt-2">
          <div role="group" aria-label="What you are writing" className="flex gap-0.5 rounded-md bg-surface-strong p-0.5">
            <ModeButton pressed={mode === "text"} onClick={() => setMode("text")}>
              <MessageCircle className={modeIconClass} aria-hidden="true" />
              Text customer
            </ModeButton>
            <ModeButton pressed={mode === "note"} onClick={() => setMode("note")}>
              <StickyNote className={modeIconClass} aria-hidden="true" />
              Internal note
            </ModeButton>
          </div>
          {mode === "text" ? (
            <Select
              aria-label="Template"
              // Off while the box is locked, and pointed at the line that says
              // why. Quiet hours do not lock the box, so templates still work.
              disabled={locked}
              aria-describedby={locked ? sendBlockId : undefined}
              defaultValue=""
              // Starts narrow and grows, so it shares the switch's line on a
              // phone and only drops under it when there is no room at all.
              className="ui-control-text-sm h-7 w-auto max-w-40 min-w-0 grow basis-24"
              onChange={(event) => {
                applyTemplate(event.target.value);
                // Back to the prompt so the same template can be picked again
                // after a botched blank, and so the box - not the dropdown - is
                // the draft.
                event.target.value = "";
              }}
            >
              <option value="">Template</option>
              {availableTemplates.map((template) => (
                <option key={template.id} value={template.id}>
                  {template.name}
                </option>
              ))}
            </Select>
          ) : null}
        </div>

        {/* Both boxes stay mounted and one is hidden, so a half-written note
            survives a look back at the text, and the brief's "Use note" always
            has a box to fill. */}
        <div hidden={mode !== "text"}>
          <Textarea
            ref={bodyRef}
            value={body}
            onChange={(event) => commitDraft(withDealershipBlank({ body: event.target.value, blanks }))}
            aria-label="Reply"
            placeholder={
              sendBlock?.reason === "SEND_UNCONFIRMED"
                ? "Waiting to hear whether your last text went."
                : locked
                  ? "Texting is blocked for this customer."
                  : "Type a customer message..."
            }
            disabled={locked || isPending}
            className={boxClass}
          />
          <div className="flex items-center justify-between gap-2 border-t border-border px-2 py-2 text-200 text-text-faint">
            {/* Says out loud that leaving the thread is safe - the reassurance is
                most of the point - and it is what makes an already-filled box she
                comes back to read as her own draft rather than a reply she sent.
                The button inherits this line's size through the font: inherit
                reset, which is the one place that reset works in our favour. */}
            <span className="min-w-0 pl-1.5">
              {storageWorks && body.trim() ? (
                <>
                  Saved as a draft on this device.{" "}
                  <button
                    type="button"
                    onClick={() => commitDraft(EMPTY_DRAFT)}
                    className="font-medium text-text-muted underline underline-offset-2 transition-colors hover:text-text"
                  >
                    Discard draft
                  </button>
                </>
              ) : null}
            </span>
            <Button
              onClick={sendMessage}
              disabled={!sendable || isPending}
              title="Send message"
              className="shrink-0"
            >
              <SendHorizonal className="size-3.5" />
              Send
            </Button>
          </div>
        </div>

        <form hidden={mode !== "note"} action={addInternalNote}>
          <input type="hidden" name="conversationId" value={conversationId} />
          <input type="hidden" name="aiInsightId" data-ai-note-insight />
          <Textarea
            ref={noteRef}
            name="body"
            required
            placeholder="Visible only to staff..."
            aria-label="Internal note"
            className={boxClass}
          />
          <div className="flex items-center justify-between gap-2 border-t border-warning-border px-2 py-2">
            <span className="min-w-0 pl-1.5 text-200 font-medium text-warning">Only staff see this. It is never texted.</span>
            <Button type="submit" variant="secondary" className="shrink-0">
              <StickyNote className="size-3.5" />
              Save note
            </Button>
          </div>
        </form>
      </div>
      {mode === "text" && unfilled.length > 0 ? (
        <Alert variant="warning" inline>
          Fill in {listBlanks(unfilled)} before sending. Attend does not know {unfilled.length > 1 ? "those" : "that"}, so it
          never guesses.
        </Alert>
      ) : null}
      {mode === "text" && tooLong ? (
        <Alert variant="warning" inline>
          {tooLong.message}
        </Alert>
      ) : null}
      {sendBlock ? (
        // A wait is a warning; a customer who cannot be texted is critical, the
        // same tone the consent badge in the header already carries.
        <Alert
          id={sendBlockId}
          variant={sendBlock.reason === "SEND_UNCONFIRMED" || sendBlock.reason === "QUIET_HOURS" ? "warning" : "critical"}
          inline
          action={
            sendBlock.reason === "CONSENT_REVIEW" ? (
              <ButtonLink href={`#${CUSTOMER_CONSENT_ID}`} variant="secondary" size="sm">
                Answer it
              </ButtonLink>
            ) : null
          }
        >
          {sendBlock.headline}
          {sendBlock.at ? (
            <>
              {" on "}
              <LocalTimestamp value={sendBlock.at} />
            </>
          ) : null}
          .{" "}
          {sendBlock.opensAt ? (
            <>
              Texting opens again{" "}
              <TextingOpensAt value={sendBlock.opensAt} customerTimeZone={sendBlock.recipientTimeZone} />.{" "}
            </>
          ) : null}
          {sendBlock.instruction}
        </Alert>
      ) : null}
      {error && showsSendError(sendBlock) ? (
        <Alert variant="critical" inline>
          {error.message}
        </Alert>
      ) : null}
    </div>
  );
}

// The two words are the label; the icons are the first thing to go when the
// column is too narrow for the switch and the template picker on one line.
const modeIconClass = "hidden size-3.5 @md:block";

function ModeButton({ pressed, onClick, children }: { pressed: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      aria-pressed={pressed}
      onClick={onClick}
      className={cn(
        "inline-flex h-7 items-center gap-1.5 rounded-sm px-2 transition-colors focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-focus-ring",
        pressed ? "bg-surface text-text shadow-low" : "text-text-muted hover:text-text",
      )}
    >
      {/* Sized on the span: a text-* utility on the button itself loses to
          the font: inherit reset in globals.css. */}
      <span className="inline-flex items-center gap-1.5 whitespace-nowrap text-200 font-semibold">{children}</span>
    </button>
  );
}
