/**
 * What the composer does with the send route's answer. Pure, so the one case
 * the composer cannot reproduce on a laptop - a request that never came back -
 * is decided somewhere a test can reach.
 */

import { type DemoReply, isDemoReply } from "@/lib/demo-replies";
import type { SendBlock } from "@/lib/send-gate";

/** A send with no answer is not proof nothing went out, so this does not claim it. */
export const UNCONFIRMED_SEND = "Attend could not confirm this text was sent. Check the thread before sending it again.";

export type SendAnswer = {
  ok: boolean;
  status: number;
  payload: { error?: string; deliveryUnknown?: boolean } | null;
};

export type SendOutcome = {
  error: { message: string; deliveryUnknown: boolean } | null;
  /** True when the text may already be with the customer, so it must not wait in the box for a second press. */
  clearDraft: boolean;
};

/**
 * `answer` is null when the request itself rejected. That cannot tell a
 * request that never left from one Twilio sent and whose answer was lost on
 * the way back, so it is treated as unknown, the same as the route saying so.
 * A text sent twice is worse than one retyped.
 */
export function sendOutcome(answer: SendAnswer | null): SendOutcome {
  if (!answer) {
    return { error: { message: UNCONFIRMED_SEND, deliveryUnknown: true }, clearDraft: true };
  }

  if (answer.ok) {
    return { error: null, clearDraft: true };
  }

  // A body the route did not write - a platform's function timeout or crash
  // page, a proxy's gateway error - came from somewhere that cannot know
  // whether Twilio already took the text. A 5xx is the only status such a
  // place answers after the route started sending; a 4xx is the platform
  // refusing before the route ran, so the draft is safe to keep.
  const unreadable = typeof answer.payload?.error !== "string";
  const deliveryUnknown = Boolean(answer.payload?.deliveryUnknown) || (unreadable && answer.status >= 500);

  return {
    error: { message: answer.payload?.error ?? UNCONFIRMED_SEND, deliveryUnknown },
    clearDraft: deliveryUnknown,
  };
}

export const DEMO_SEND_FAILED = "Your reply was not added to the thread. Try again.";

/**
 * The same decision for a simulated send. Nothing is ever texted from the
 * demo, so there is no delivery to be unsure of: the draft stays until the
 * server has handed back a reply the thread can show.
 */
export function demoSendOutcome(
  answer: { ok: boolean; payload: { error?: unknown; demoReply?: unknown } | null } | null,
): SendOutcome & { reply: DemoReply | null } {
  const reply = answer?.ok ? answer.payload?.demoReply : null;

  if (isDemoReply(reply)) {
    return { reply, error: null, clearDraft: true };
  }

  const refusal = answer?.payload?.error;

  return {
    reply: null,
    error: { message: typeof refusal === "string" ? refusal : DEMO_SEND_FAILED, deliveryUnknown: false },
    clearDraft: false,
  };
}

/**
 * Whether a block closes the message box as well as Send. Quiet hours do not:
 * the text may go in the morning, so she can write it tonight, and only the
 * press has to wait. Every other block is about the customer or their last
 * text, and no hour on the clock lifts it.
 */
export function locksDraft(sendBlock: Pick<SendBlock, "reason"> | null | undefined): boolean {
  return Boolean(sendBlock) && sendBlock?.reason !== "QUIET_HOURS";
}

/** Whether pressing Send may ask the route at all: nothing blocks, and the box holds a finished text. */
export function maySend({
  sendBlock,
  body,
  unfilled,
  tooLong,
}: {
  sendBlock: Pick<SendBlock, "reason"> | null | undefined;
  body: string;
  unfilled: readonly string[];
  tooLong: boolean;
}): boolean {
  return !sendBlock && body.trim() !== "" && unfilled.length === 0 && !tooLong;
}

/**
 * The route's error the composer goes on holding once the refreshed thread
 * carries a block. A refusal says the same thing as the block, with the date,
 * so the block replaces it for good and it cannot come back when the block
 * lifts. A delivery the route could not vouch for is not a refusal, so it stays.
 */
export function standingSendError(
  error: SendOutcome["error"],
  sendBlock: Pick<SendBlock, "reason"> | null | undefined,
): SendOutcome["error"] {
  return sendBlock && !error?.deliveryUnknown ? null : error;
}

/**
 * Whether the composer shows the error it is holding. Not beside
 * SEND_UNCONFIRMED, which is that same unconfirmed send said accurately, and
 * red beside it overstates an outcome nobody knows yet.
 */
export function showsSendError(sendBlock: Pick<SendBlock, "reason"> | null | undefined): boolean {
  return sendBlock?.reason !== "SEND_UNCONFIRMED";
}
