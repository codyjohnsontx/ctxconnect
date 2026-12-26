/**
 * Whether a text may leave for a customer right now, decided by plain code.
 *
 * The owner's rule: no recorded consent, outside quiet hours, or after a STOP
 * reply means the send is blocked, with no model involved. So does a text that
 * may be a stop request in other words, until a person answers it, and a text on
 * the thread that Attend handed to Twilio and has not heard back about:
 * sending is not idempotent, so a second text while the first is unconfirmed
 * may be the customer's second copy of it. This module is that rule and
 * nothing else. Its inputs are the consent ledger's answer, the clock, the
 * recipient's time zone, whether a possible stop request is open, whether the
 * text answers the customer or starts something, whether a send is in flight on the thread, and the
 * contact-window policy. Nothing from the AI brief,
 * the draft or any model output is a parameter, and the signature is what
 * makes that visible in review.
 *
 * A yes is a `SendPermit`, and only `decideSend` can make one: the brand is a
 * symbol this module never exports, so another module can only forge a permit
 * by casting, which `tests/single-send-path.test.ts` refuses, and the sender
 * re-checks the brand at runtime with `isSendPermit`. The only thing that
 * spends a permit is `src/lib/sms-send.ts`, the one module that reaches Twilio.
 *
 * Database-free, so the decision can be pinned exhaustively by a table in
 * `tests/send-gate.test.ts`.
 */
import { ConsentMethod, SmsConsentStatus } from "@/generated/prisma/enums";
import type { ConsentEventFacts, ConsentState } from "@/lib/consent";
import { dailyWindow } from "@/lib/contact-window";
import { isTimeZone } from "@/lib/time-zones";

export type SendRefusal =
  | "NO_CONSENT"
  | "REVOKED"
  | "CONSENT_REVIEW"
  | "LAPSED"
  | "TIME_ZONE_UNREADABLE"
  | "QUIET_HOURS"
  | "SEND_UNCONFIRMED";

/**
 * `REPLY` answers a customer text from the last day that nobody has answered
 * yet; `INITIATED` is everything else, including a reply after a long silence.
 */
export type OutboundClass = "REPLY" | "INITIATED";

export type ContactWindow = { open: true } | { open: false; opensAt: Date };

/** When the store may start a conversation, in the recipient's local time. */
export type ContactWindowPolicy = (now: Date, timeZone: string) => ContactWindow;

export const ALWAYS_OPEN: ContactWindowPolicy = () => ({ open: true });

/**
 * The window every text the store starts is held to: 8am to 9pm where the
 * customer is, every day (owner decision 1). Decision 11 keeps it a one-line
 * setting, and this is the line; `ALWAYS_OPEN` in its place turns it off.
 */
export const CONTACT_WINDOW: ContactWindowPolicy = dailyWindow({ opensAtHour: 8, closesAtHour: 21 });

/** How long a customer text stays one a reply answers (owner decision 1b). */
export const REPLY_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * How recent a grant or a customer text must be before the store may start a
 * conversation: the federal established-business-relationship period (owner
 * decision 6).
 */
export const RELATIONSHIP_MONTHS = 18;

const PERMIT = Symbol("SendPermit");

export type SendPermit = {
  readonly [PERMIT]: true;
  readonly customerId: string;
  /** The grant the text relies on; the sent row records it. */
  readonly consentEventId: string;
  readonly outbound: OutboundClass;
  readonly decidedAt: Date;
};

export function isSendPermit(value: unknown): value is SendPermit {
  return typeof value === "object" && value !== null && (value as { [PERMIT]?: unknown })[PERMIT] === true;
}

export type SendDecision =
  | { allowed: true; permit: SendPermit }
  | { allowed: false; reason: SendRefusal; opensAt: Date | null };

export type SendGateInput = {
  customerId: string;
  /** `consentState` over the customer's ledger, never the cached column. */
  consent: ConsentState;
  /**
   * The customer's newest possible stop request nobody has answered, on any
   * thread, from `openStopReview`; null when there is none.
   */
  openReview: { askedAt: Date } | null;
  /** The customer's newest text to the store, on any thread. */
  lastCustomerTextAt: Date | null;
  outbound: OutboundClass;
  /**
   * The thread's `SENDING` row, if one stands: a text handed to Twilio whose
   * outcome Attend does not know yet. However old it is, settling it is the
   * reconciler's job in `src/lib/sms-send.ts`, never the gate's.
   */
  sendInFlight: { since: Date } | null;
  now: Date;
  /** The zone on the customer's card, or the dealership's when the card has none. */
  recipientTimeZone: string;
  policy: ContactWindowPolicy;
};

/**
 * A text answers the customer while their newest text on this thread is newer
 * than the store's newest reply that did not fail, and no more than a day old.
 * A failed reply never reached them, so they are still waiting on an answer.
 */
export function classifyOutbound(thread: {
  latestCustomerTextAt: Date | null;
  latestReplyAt: Date | null;
  now: Date;
}): OutboundClass {
  const { latestCustomerTextAt, latestReplyAt, now } = thread;

  if (!latestCustomerTextAt || (latestReplyAt && latestReplyAt >= latestCustomerTextAt)) {
    return "INITIATED";
  }

  return now.getTime() - latestCustomerTextAt.getTime() <= REPLY_WINDOW_MS ? "REPLY" : "INITIATED";
}

/** The same wall-clock moment `months` calendar months earlier, in UTC, clamped to the month's last day. */
export function monthsBefore(now: Date, months: number) {
  const target = new Date(now.getTime());
  target.setUTCDate(1);
  target.setUTCMonth(target.getUTCMonth() - months);
  const lastDay = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(now.getUTCDate(), lastDay));

  return target;
}

export function decideSend(input: SendGateInput): SendDecision {
  const { consent } = input;

  if (consent.status === SmsConsentStatus.REVOKED) {
    return { allowed: false, reason: "REVOKED", opensAt: null };
  }

  // Before "no consent": both refuse, and this one says what a person has to do.
  if (input.openReview) {
    return { allowed: false, reason: "CONSENT_REVIEW", opensAt: null };
  }

  if (consent.status !== SmsConsentStatus.GRANTED || !consent.event) {
    return { allowed: false, reason: "NO_CONSENT", opensAt: null };
  }

  if (input.sendInFlight) {
    return { allowed: false, reason: "SEND_UNCONFIRMED", opensAt: null };
  }

  // A reply answers a text from the last day, so it is never stale and is
  // never held to the window. Only a text the store starts is.
  if (input.outbound === "INITIATED") {
    const cutoff = monthsBefore(input.now, RELATIONSHIP_MONTHS);
    const recentGrant = consent.event.occurredAt >= cutoff;
    const recentText = Boolean(input.lastCustomerTextAt && input.lastCustomerTextAt >= cutoff);

    if (!recentGrant && !recentText) {
      return { allowed: false, reason: "LAPSED", opensAt: null };
    }

    // Whether it is too late to text them cannot be answered, so it is a no.
    if (!isTimeZone(input.recipientTimeZone)) {
      return { allowed: false, reason: "TIME_ZONE_UNREADABLE", opensAt: null };
    }

    const window = input.policy(input.now, input.recipientTimeZone);

    if (!window.open) {
      return { allowed: false, reason: "QUIET_HOURS", opensAt: window.opensAt };
    }
  }

  const permit: SendPermit = Object.freeze({
    [PERMIT]: true as const,
    customerId: input.customerId,
    consentEventId: consent.event.id,
    outbound: input.outbound,
    decidedAt: input.now,
  });

  return { allowed: true, permit };
}

/**
 * What the composer says when it will not send. `at` is the moment the
 * headline is about, finished by the composer as "on <time>" through
 * `LocalTimestamp`, because a moment printed on the server is printed in UTC
 * (see `src/lib/dealership-day.ts`); `opensAt` is when quiet hours end, which
 * the composer prints on her clock and on the customer's, in
 * `recipientTimeZone`.
 */
export type SendBlock = {
  /** `UNREADABLE` is no refusal of the gate's: the composer's preview could not ask it. */
  reason: SendRefusal | "UNREADABLE";
  headline: string;
  at: Date | null;
  instruction: string;
  opensAt: Date | null;
  recipientTimeZone: string | null;
};

const RESUME_AFTER_STOP = "A START from their phone resumes texting; until then, call or email.";

export function describeRefusal(
  refusal: { reason: SendRefusal; opensAt: Date | null },
  context: {
    /** The event the consent state rests on. */
    event: Pick<ConsentEventFacts, "method" | "occurredAt"> | null;
    /** The open review the gate read, if any. */
    openReview: { askedAt: Date } | null;
    /** The zone the gate read the customer's clock in; null when the gate was not what refused. */
    recipientTimeZone: string | null;
  },
): SendBlock {
  const blank = { reason: refusal.reason, at: null, opensAt: null, recipientTimeZone: null };

  switch (refusal.reason) {
    case "REVOKED": {
      const method = context.event?.method;

      if (method === ConsentMethod.PROVIDER_BLOCK) {
        return { ...blank, headline: "Their carrier record shows a STOP", instruction: RESUME_AFTER_STOP };
      }

      return {
        ...blank,
        headline: method === ConsentMethod.KEYWORD_STOP ? "They replied STOP" : "They opted out",
        at: context.event?.occurredAt ?? null,
        instruction: RESUME_AFTER_STOP,
      };
    }
    case "CONSENT_REVIEW":
      return {
        ...blank,
        headline: "Possible stop request",
        at: context.openReview?.askedAt ?? null,
        instruction: "The store cannot text them until somebody answers it on the customer card.",
      };
    case "NO_CONSENT":
      return {
        ...blank,
        headline: "No consent on record, so Attend will not text this customer",
        instruction: "A text from them to the store starts the conversation.",
      };
    case "LAPSED":
      return {
        ...blank,
        headline: `They have not agreed to texts or texted the store in ${RELATIONSHIP_MONTHS} months`,
        instruction: "Attend will not start a conversation now. A text from them to the store opens it again.",
      };
    case "QUIET_HOURS":
      return {
        ...blank,
        headline: "It is outside texting hours for this customer",
        instruction: "A draft stays in this box, and Attend does not send it for you.",
        opensAt: refusal.opensAt,
        recipientTimeZone: context.recipientTimeZone,
      };
    case "TIME_ZONE_UNREADABLE":
      return {
        ...blank,
        headline: "Attend cannot read this customer's time zone, so it cannot tell whether it is too late to text them",
        instruction: "Choose their time zone again under Edit details on the customer card.",
      };
    case "SEND_UNCONFIRMED":
      return {
        ...blank,
        headline: "Your last text to this customer is still being confirmed",
        instruction: "Attend will not send another until it knows whether it went.",
      };
  }
}

/** The block as one sentence, for a response body that has no clock to print `at` in. */
export function refusalSentence(block: SendBlock) {
  return `${block.headline}. ${block.instruction}`;
}

/** The `AuditLog` action a refused send is recorded under. The row holds the reason and the body's length, never the body. */
export const SEND_BLOCKED_ACTION = "sms.send.blocked";

/** How far back Settings counts refused sends. */
export const BLOCKED_SENDS_DAYS = 7;

/**
 * Why a send was refused, as Settings lists it. A `Record` over the refusals,
 * so a new one does not compile until it has a line here.
 */
const BLOCKED_SEND_LABELS: Record<SendRefusal, string> = {
  REVOKED: "The customer had opted out",
  CONSENT_REVIEW: "A possible stop request was waiting for an answer",
  NO_CONSENT: "No consent on record",
  LAPSED: `No consent and no text from the customer in ${RELATIONSHIP_MONTHS} months`,
  QUIET_HOURS: "Outside texting hours for the customer",
  TIME_ZONE_UNREADABLE: "The customer's time zone could not be read",
  SEND_UNCONFIRMED: "An earlier text was still being confirmed",
};

// Recorded as REVOKED with `carrierBlock`, and counted apart: Attend's record
// allowed the text and the carrier's did not, which is the one refusal that
// says the two records had drifted.
const CARRIER_BLOCK = { key: "CARRIER_BLOCK", label: "The carrier held a STOP that Attend had not recorded" };
const UNKNOWN_REASON = { key: "OTHER", label: "Another reason" };

export type BlockedSendSummary = {
  total: number;
  /** Most frequent first; only reasons that refused something. */
  byReason: Array<{ key: string; label: string; count: number }>;
};

/**
 * Counts refused sends by reason from the `metadata` of their audit rows. It
 * reads the reason and the carrier mark and nothing else, and a row it cannot
 * read is still counted, under "Another reason".
 */
export function summarizeBlockedSends(metadata: readonly unknown[]): BlockedSendSummary {
  const lines = [
    ...Object.entries(BLOCKED_SEND_LABELS).map(([key, label]) => ({ key, label, count: 0 })),
    { ...CARRIER_BLOCK, count: 0 },
    { ...UNKNOWN_REASON, count: 0 },
  ];

  for (const entry of metadata) {
    const row = typeof entry === "object" && entry !== null ? (entry as { reason?: unknown; carrierBlock?: unknown }) : {};
    const key = row.carrierBlock === true ? CARRIER_BLOCK.key : row.reason;
    const line = lines.find((candidate) => candidate.key === key) ?? lines[lines.length - 1];
    line.count += 1;
  }

  return {
    total: metadata.length,
    // A stable sort, so reasons that tie keep the order they are declared in.
    byReason: lines.filter((line) => line.count > 0).sort((a, b) => b.count - a.count),
  };
}
