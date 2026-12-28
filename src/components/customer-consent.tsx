"use client";

import { useRef, useState, useTransition } from "react";
import { Check, Loader2, ShieldPlus } from "lucide-react";
import { answerPossibleStop, recordCustomerConsent } from "@/app/actions";
import { LocalTimestamp } from "@/components/local-timestamp";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input, Label, Select, Textarea } from "@/components/ui/field";
import type { SmsConsentStatus } from "@/generated/prisma/enums";
import {
  CONSENT_CHANGED,
  CONSENT_DATE_UNREADABLE,
  CONSENT_EVIDENCE_MAX_LENGTH,
  CUSTOMER_CONSENT_ID,
  type ConsentRecordOption,
  type ConsentRecordResult,
  type ReviewAnswer,
  checkConsentEvidence,
  consentRecordOptions,
  isConsentRecordOption,
  previewConsentRecord,
} from "@/lib/consent-record";
import type { LatestStopRequest, StopReview } from "@/lib/consent-review";
import { instantFromDateTimeLocal } from "@/lib/follow-ups";
import { labelize } from "@/lib/utils";

const NOT_SAVED = "That did not save. Check your connection and try again.";
const noDraft = { option: "" as ConsentRecordOption | "", evidence: "", happenedAt: "" };

type CustomerConsentProps = {
  customerId: string;
  status: SmsConsentStatus;
  /** When the event the status rests on happened, and which event it is. */
  since: Date | null;
  eventId: string | null;
  review: StopReview | null;
  /** The newest possible stop request nobody has answered, which an opted-out customer can have with no `review`. */
  latestRequest: LatestStopRequest | null;
};

/**
 * What staff do about a customer's consent: answer a text that may be a stop
 * request, and record consent, a stop request or a correction.
 *
 * What a record will do is worked out here from the record on her screen and
 * shown before she saves. The action works it out again, and refuses a grant if
 * the record has changed since she opened the form, even where a refresh has
 * already put the change on her screen. She then picks what happened again,
 * which is her reading it as it is now; what she typed stays.
 */
export function CustomerConsent({ customerId, status, since, eventId, review, latestRequest }: CustomerConsentProps) {
  const block = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState(noDraft);
  // The record this draft was begun against, which a refresh does not move.
  const [seen, setSeen] = useState<{ eventId: string | null; reviewId: string | null } | null>(null);
  // The opt-out she ticked the box about, so a newer one asks again.
  const [acknowledgedEventId, setAcknowledgedEventId] = useState<string | null>(null);
  const [isPending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);

  const happenedAt = draft.happenedAt ? instantFromDateTimeLocal(draft.happenedAt) : null;
  const preview = draft.option
    ? previewConsentRecord({
        option: draft.option,
        happenedAt,
        status,
        since,
        reviewAskedAt: latestRequest?.askedAt ?? null,
      })
    : null;
  const acknowledged = eventId !== null && acknowledgedEventId === eventId;
  const onScreen = { eventId, reviewId: latestRequest?.messageId ?? null };

  function change(patch: Partial<typeof draft>) {
    setError(null);
    setDraft((current) => ({ ...current, ...patch }));
  }

  function close() {
    setOpen(false);
    setDraft(noDraft);
    setSeen(null);
    setAcknowledgedEventId(null);
    setError(null);
  }

  function submit(action: () => Promise<ConsentRecordResult>, done: string) {
    setError(null);
    setSaved(null);
    startTransition(async () => {
      try {
        const result = await action();

        if (!result.ok) {
          setError(result.message);
          return;
        }

        setSaved(done);
        // The button she pressed is gone, so the keyboard goes to what replaced it.
        block.current?.focus();
      } catch {
        setError(NOT_SAVED);
      }
    });
  }

  function answer(messageId: string, value: ReviewAnswer) {
    const payload = new FormData();
    payload.set("messageId", messageId);
    payload.set("answer", value);
    submit(
      () => answerPossibleStop(payload),
      value === "OPT_OUT" ? "Opt-out recorded." : "Marked as not a stop request.",
    );
  }

  function save() {
    const checked = checkConsentEvidence(draft.evidence);

    if (!checked.ok) {
      setError(checked.message);
      return;
    }

    if (draft.happenedAt && !happenedAt) {
      setError(CONSENT_DATE_UNREADABLE);
      return;
    }

    if (preview?.acknowledge && !acknowledged) {
      setError(preview.acknowledge.missing);
      return;
    }

    const payload = new FormData();
    payload.set("customerId", customerId);
    payload.set("option", draft.option);
    payload.set("evidence", draft.evidence);
    payload.set("happenedAt", happenedAt?.toISOString() ?? "");
    payload.set("seenEventId", seen?.eventId ?? "");
    payload.set("seenReviewId", seen?.reviewId ?? "");
    payload.set("acknowledged", String(acknowledged));
    submit(async () => {
      const result = await recordCustomerConsent(payload);

      if (result.ok) {
        close();
      } else if (result.message === CONSENT_CHANGED) {
        setSeen(null);
        setAcknowledgedEventId(null);
        setDraft((current) => ({ ...current, option: "" }));
        block.current?.querySelector("select")?.focus();
      }

      return result;
    }, "Consent record saved.");
  }

  const errorText = error ? (
    <p id="consent-error" role="alert" className="text-200 text-critical">
      {error}
    </p>
  ) : null;

  return (
    <div
      id={CUSTOMER_CONSENT_ID}
      ref={block}
      tabIndex={-1}
      role="group"
      aria-label="SMS consent record"
      className="mt-3 scroll-mt-20 space-y-3 rounded-md outline-none focus-visible:ring-3 focus-visible:ring-focus-ring"
    >
      {review ? (
        <Alert variant="critical" title="Possible stop request">
          <div className="space-y-2">
            {review.quote === null ? (
              <p>
                They sent it <LocalTimestamp value={review.askedAt} /> on a {labelize(review.department)} conversation
                you cannot open. Texts are blocked until somebody there answers it.
              </p>
            ) : (
              <>
                <p>
                  They texted <LocalTimestamp value={review.askedAt} />:
                </p>
                <p className="whitespace-pre-wrap break-words text-text">&ldquo;{review.quote}&rdquo;</p>
                <p>
                  <strong className="font-semibold">Record opt-out</strong> blocks every text to them until they text
                  START or somebody records a new consent.{" "}
                  <strong className="font-semibold">Not a stop request</strong>
                  {review.countsAsTextingFirst
                    ? ": This text counts as the customer contacting the store first, so the store may reply."
                    : " leaves their consent as it was, and this text no longer blocks."}
                </p>
                <div className="flex flex-wrap gap-2">
                  <Button
                    type="button"
                    variant="primary"
                    size="sm"
                    disabled={isPending}
                    onClick={() => answer(review.messageId, "OPT_OUT")}
                  >
                    Record opt-out
                  </Button>
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    disabled={isPending}
                    onClick={() => answer(review.messageId, "NOT_A_STOP")}
                  >
                    Not a stop request
                  </Button>
                </div>
              </>
            )}
            {review.others > 0 ? (
              <p>
                {review.others === 1 ? "1 more text is" : `${review.others} more texts are`} waiting for the same answer.
              </p>
            ) : null}
          </div>
        </Alert>
      ) : null}

      {open ? (
        <form
          className="space-y-3 rounded-lg border border-border bg-surface-raised p-3"
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            if (!isPending) {
              save();
            }
          }}
        >
          <div className="space-y-1.5">
            <Label htmlFor="consent-option">What happened</Label>
            <Select
              id="consent-option"
              autoFocus
              value={draft.option}
              onChange={(event) => {
                setAcknowledgedEventId(null);
                setSeen((current) => current ?? onScreen);
                change({ option: isConsentRecordOption(event.target.value) ? event.target.value : "" });
              }}
            >
              <option value="">Pick one</option>
              {Object.entries(consentRecordOptions).map(([value, option]) => (
                <option key={value} value={value}>
                  {option.label}
                </option>
              ))}
            </Select>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="consent-evidence">What they said or signed</Label>
            <Textarea
              id="consent-evidence"
              value={draft.evidence}
              maxLength={CONSENT_EVIDENCE_MAX_LENGTH}
              aria-required="true"
              aria-invalid={Boolean(error) && !draft.evidence.trim()}
              aria-describedby={error ? "consent-evidence-hint consent-error" : "consent-evidence-hint"}
              onChange={(event) => change({ evidence: event.target.value })}
            />
            <p id="consent-evidence-hint" className="text-200 text-text-muted">
              {draft.option ? `${consentRecordOptions[draft.option].evidenceHint} ` : null}
              Saved with your name. It cannot be edited or deleted later.
            </p>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="consent-happened-at">When (leave empty for just now)</Label>
            <Input
              id="consent-happened-at"
              type="datetime-local"
              value={draft.happenedAt}
              onChange={(event) => change({ happenedAt: event.target.value })}
            />
          </div>

          <div aria-live="polite" className="space-y-2">
            {preview ? (
              <Alert variant={preview.acknowledge || preview.refusal ? "warning" : "info"} title="What saving does" inline>
                {preview.sentence}
              </Alert>
            ) : null}
            {preview?.acknowledge ? (
              <label className="flex cursor-pointer items-start gap-2 text-200 text-text">
                <input
                  type="checkbox"
                  className="mt-0.5 size-3.5 shrink-0 accent-accent"
                  checked={acknowledged}
                  onChange={(event) => {
                    setError(null);
                    setAcknowledgedEventId(event.target.checked ? eventId : null);
                  }}
                />
                {preview.acknowledge.label}
              </label>
            ) : null}
          </div>

          <div className="flex items-center gap-2">
            <Button
              type="submit"
              variant="primary"
              size="sm"
              disabled={isPending || !draft.option || Boolean(preview?.refusal)}
            >
              {isPending ? (
                <>
                  <Loader2 className="h-3.5 w-3.5 animate-spin motion-reduce:animate-none" aria-hidden="true" />
                  Saving
                </>
              ) : (
                "Save record"
              )}
            </Button>
            <Button
              type="button"
              variant="tertiary"
              size="sm"
              disabled={isPending}
              onClick={() => {
                close();
                block.current?.focus();
              }}
            >
              Cancel
            </Button>
          </div>
          {errorText}
        </form>
      ) : (
        <div className="space-y-2">
          <Button
            type="button"
            variant="tertiary"
            size="sm"
            className="-ml-2"
            onClick={() => {
              setSaved(null);
              setError(null);
              setSeen(onScreen);
              setOpen(true);
            }}
          >
            <ShieldPlus className="h-3.5 w-3.5" aria-hidden="true" />
            Record consent or a stop request
          </Button>
          {errorText}
        </div>
      )}
      <p role="status" className="flex items-center gap-1 text-200 text-success">
        {saved ? (
          <>
            <Check className="h-3 w-3 shrink-0" aria-hidden="true" />
            {saved}
          </>
        ) : null}
      </p>
    </div>
  );
}
