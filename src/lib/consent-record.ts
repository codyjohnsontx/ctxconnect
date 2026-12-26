/**
 * What staff may record about a customer's consent, and what each record will
 * do, in the words the customer card shows before she saves it.
 *
 * Database-free, because the card and the server action both read it: the card
 * says what a record will do, and the action decides again from the same
 * function under the customer's lock.
 */
import { ConsentEventKind, ConsentMethod, SmsConsentStatus } from "@/generated/prisma/enums";

/** The anchor of the card's consent block, which the composer's notice links to. */
export const CUSTOMER_CONSENT_ID = "customer-consent";

export const CONSENT_EVIDENCE_MAX_LENGTH = 1000;

export const CONSENT_EVIDENCE_REQUIRED =
  "Write what the customer said or signed. A consent record cannot be saved without it.";
export const CONSENT_EVIDENCE_TOO_LONG = `That is too long. Keep it to ${CONSENT_EVIDENCE_MAX_LENGTH} characters or fewer.`;
export const CONSENT_DATE_UNREADABLE = "That is not a date Attend can read. Pick it again, or leave it empty.";
export const CONSENT_FUTURE_DATE = "That date has not happened yet. Pick when they said or signed it, or leave it empty.";
export const CONSENT_CHANGED =
  "This customer's record changed while you were looking at it, so nothing was saved. Read what it says now, then try again.";
export const CONSENT_DEMO_REFUSED =
  "The demo does not save consent records, because one can never be deleted. Nothing was saved.";

/** What the save reports back to the card, so a refusal is readable in place. */
export type ConsentRecordResult = { ok: true } | { ok: false; message: string };

export type ReviewAnswer = "OPT_OUT" | "NOT_A_STOP";

export function isReviewAnswer(value: string): value is ReviewAnswer {
  return value === "OPT_OUT" || value === "NOT_A_STOP";
}

export type ConsentRecordOption =
  | "STOP_REQUEST"
  | "VERBAL_CONSENT"
  | "WRITTEN_CONSENT"
  | "CORRECTION_BLOCK"
  | "CORRECTION_ALLOW";

type StaffMethod =
  | typeof ConsentMethod.STAFF_RECORDED_REQUEST
  | typeof ConsentMethod.VERBAL_AT_COUNTER
  | typeof ConsentMethod.WRITTEN_FORM
  | typeof ConsentMethod.STAFF_CORRECTION;

/** In the order the card lists them. */
export const consentRecordOptions: Record<
  ConsentRecordOption,
  { label: string; evidenceHint: string; kind: ConsentEventKind; method: StaffMethod }
> = {
  STOP_REQUEST: {
    label: "They asked us to stop texting",
    evidenceHint: "What they said, and how: a call, a voicemail, an email, in person.",
    kind: ConsentEventKind.REVOKED,
    method: ConsentMethod.STAFF_RECORDED_REQUEST,
  },
  VERBAL_CONSENT: {
    label: "They agreed to texts in person",
    evidenceHint: "What you asked and what they said.",
    kind: ConsentEventKind.GRANTED,
    method: ConsentMethod.VERBAL_AT_COUNTER,
  },
  WRITTEN_CONSENT: {
    label: "They signed a form agreeing to texts",
    evidenceHint: "Which form, and where it is kept.",
    kind: ConsentEventKind.GRANTED,
    method: ConsentMethod.WRITTEN_FORM,
  },
  CORRECTION_BLOCK: {
    label: "Correct a mistake: they may not be texted",
    evidenceHint: "What the record has wrong, and how you know.",
    kind: ConsentEventKind.REVOKED,
    method: ConsentMethod.STAFF_CORRECTION,
  },
  CORRECTION_ALLOW: {
    label: "Correct a mistake: they may be texted",
    evidenceHint: "What the record has wrong, and how you know.",
    kind: ConsentEventKind.GRANTED,
    method: ConsentMethod.STAFF_CORRECTION,
  },
};

export function isConsentRecordOption(value: string): value is ConsentRecordOption {
  return Object.hasOwn(consentRecordOptions, value);
}

/** The evidence to write, or the exact sentence she should read. */
export function checkConsentEvidence(value: string): { ok: true; evidence: string } | { ok: false; message: string } {
  const evidence = value.trim();

  if (!evidence) {
    return { ok: false, message: CONSENT_EVIDENCE_REQUIRED };
  }

  if (evidence.length > CONSENT_EVIDENCE_MAX_LENGTH) {
    return { ok: false, message: CONSENT_EVIDENCE_TOO_LONG };
  }

  return { ok: true, evidence };
}

export type ConsentRecordPreview = {
  /** What saving this will do, or why it cannot be saved. */
  sentence: string;
  /** Set when the record would do nothing she could mean by it; it is not saved. */
  refusal: string | null;
  /** Set when it would lift an opt-out, which she has to tick. */
  acknowledge: { label: string; missing: string } | null;
};

/**
 * The ledger is ordered by when the customer acted, so a record dated before
 * the event that decides today does not change the status. A consent dated
 * before a STOP is kept as history. One dated after a possible stop request
 * answers it, whatever has decided the status since; one dated before it leaves
 * texts blocked, even where it lifts an earlier STOP. A stop request that would
 * not stop anything is refused instead: she would believe the texts had ended.
 */
export function previewConsentRecord(input: {
  option: ConsentRecordOption;
  /** Null for just now. */
  happenedAt: Date | null;
  status: SmsConsentStatus;
  /** When the event the status rests on happened. */
  since: Date | null;
  /** The newest possible stop request nobody has answered, whether or not they have opted out. */
  reviewAskedAt: Date | null;
}): ConsentRecordPreview {
  const { happenedAt, status, since, reviewAskedAt } = input;
  const { kind } = consentRecordOptions[input.option];
  const decides = !happenedAt || !since || happenedAt >= since;
  const plain = (sentence: string): ConsentRecordPreview => ({ sentence, refusal: null, acknowledge: null });

  if (kind === ConsentEventKind.REVOKED) {
    if (!decides && status === SmsConsentStatus.GRANTED) {
      const refusal =
        "Texting was allowed again after that date, so this would not stop any texts. Leave the date empty to stop them now, and put the date in what they said.";

      return { sentence: refusal, refusal, acknowledge: null };
    }

    return plain(
      status === SmsConsentStatus.REVOKED
        ? "They are already opted out. This adds to the record, and texts stay blocked."
        : "This blocks every text to this customer, on every conversation, until they text START or somebody records a new consent.",
    );
  }

  if (!decides && status === SmsConsentStatus.REVOKED) {
    return plain("They opted out after that date, so this is kept as history only. Texts stay blocked.");
  }

  const acknowledge =
    status === SmsConsentStatus.REVOKED
      ? {
          label: "They opted out, and have since agreed to texts",
          missing: "They opted out. Tick the box to confirm they have since agreed to texts, or choose something else.",
        }
      : null;

  if (reviewAskedAt && happenedAt && happenedAt <= reviewAskedAt) {
    return {
      sentence:
        "They sent a possible stop request after that date. This is saved, but texts stay blocked until somebody answers that text.",
      refusal: null,
      acknowledge,
    };
  }

  if (!decides && !reviewAskedAt) {
    return plain("Something newer already decides whether they may be texted, so this is kept as history only.");
  }

  if (acknowledge) {
    return {
      sentence:
        "They opted out. This overrides that and allows texts to them again. If they texted STOP, their carrier may still refuse texts until they text START from their own phone.",
      refusal: null,
      acknowledge,
    };
  }

  if (reviewAskedAt) {
    return plain("This allows texts to this customer and answers their possible stop request: they still want texts.");
  }

  return plain(
    status === SmsConsentStatus.GRANTED
      ? "Texting is already allowed. This adds to the record."
      : "This allows texts to this customer.",
  );
}
