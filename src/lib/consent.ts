/**
 * Whether a customer may be texted, as a fact recorded rather than a flag
 * assumed.
 *
 * Consent is an append-only ledger of `ConsentEvent` rows: granted or revoked,
 * at a moment, by an act, with evidence. "May we text this number?" is a pure
 * function of that ledger, and it lives here, database-free, so the webhook,
 * the seed, the send route, the badges and the profile card all read one rule.
 * The owner's rule is that consent is plain code and never a judgement call, so
 * nothing in this module reads a model's output or a message's meaning beyond
 * a fixed word list.
 *
 * `Customer.smsConsent` caches `consentState` over that customer's events. Only
 * `recordConsentEvent` in `src/lib/consent-ledger.ts` writes an event, and it
 * rewrites the cache in the same transaction from this function, so the cache
 * cannot say anything the ledger does not.
 *
 * There is no default of "consented". A customer with no event is `NONE`, and
 * `NONE` is not textable.
 */
import { ConsentChannel, ConsentEventKind, ConsentMethod, SmsConsentStatus } from "@/generated/prisma/enums";

export type ConsentEventFacts = {
  id: string;
  channel: ConsentChannel;
  kind: ConsentEventKind;
  method: ConsentMethod;
  occurredAt: Date;
  createdAt: Date;
};

export type ConsentState<Event extends ConsentEventFacts = ConsentEventFacts> = {
  status: SmsConsentStatus;
  /** When the customer acted to put the record where it is; null for NONE. */
  since: Date | null;
  /** The event the status rests on; null for NONE. */
  event: Event | null;
};

/**
 * The latest event for the channel decides. "Latest" is when the customer
 * acted (`occurredAt`), not when the row was written, so a verbal consent
 * recorded this afternoon for a conversation at the counter last week does not
 * outrank a STOP they texted in between. Ties fall to the row written later,
 * then to the id, so the answer never depends on the order rows came back in.
 */
export function consentState<Event extends ConsentEventFacts>(
  events: readonly Event[],
  channel: ConsentChannel = ConsentChannel.SMS,
): ConsentState<Event> {
  let latest: Event | null = null;

  for (const event of events) {
    if (event.channel !== channel) {
      continue;
    }

    if (!latest || compareEvents(event, latest) > 0) {
      latest = event;
    }
  }

  if (!latest) {
    return { status: SmsConsentStatus.NONE, since: null, event: null };
  }

  return {
    status: latest.kind === ConsentEventKind.GRANTED ? SmsConsentStatus.GRANTED : SmsConsentStatus.REVOKED,
    since: latest.occurredAt,
    event: latest,
  };
}

/**
 * The state from the shape the `Customer` row caches it in. A conversation's
 * page fills that shape from the ledger (`getConsentHistory` in
 * `src/lib/data.ts`); a list passes the cached row. `smsConsentEvent` is
 * optional because a list only needs the status; a card that says since when
 * loads the event too.
 */
export function cachedConsentState<Event extends ConsentEventFacts>(customer: {
  smsConsent: SmsConsentStatus;
  smsConsentEvent?: Event | null;
}): ConsentState<Event> {
  const event = customer.smsConsentEvent ?? null;

  return {
    status: customer.smsConsent,
    since: customer.smsConsent === SmsConsentStatus.NONE ? null : (event?.occurredAt ?? null),
    event: customer.smsConsent === SmsConsentStatus.NONE ? null : event,
  };
}

function compareEvents(a: ConsentEventFacts, b: ConsentEventFacts) {
  return (
    a.occurredAt.getTime() - b.occurredAt.getTime() ||
    a.createdAt.getTime() - b.createdAt.getTime() ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  );
}

type MethodRule = {
  /** Which kinds an event of this method may carry. */
  kinds: readonly ConsentEventKind[];
  /** A person recorded it, so it must name them and say what the customer said or signed. */
  staffRecorded: boolean;
  /**
   * Whether an event of this method answers a possible stop request the
   * customer texted before it. A customer texting first never does: an
   * ordinary text does not lift the block (`openStopReview`).
   */
  answersReview: boolean;
  /** How the badge and card finish "Texting allowed since ..." or "Opted out since ...". */
  reason: string;
};

const GRANTED_ONLY = [ConsentEventKind.GRANTED] as const;
const REVOKED_ONLY = [ConsentEventKind.REVOKED] as const;
const EITHER = [ConsentEventKind.GRANTED, ConsentEventKind.REVOKED] as const;

/**
 * Every method, classified. A `Record` over the enum, so a method added to the
 * schema does not compile until somebody decides what it may record and
 * whether a person has to vouch for it. The migration carries the same pairing
 * as CHECK constraints, so the database refuses what this refuses.
 */
export const consentMethodRules: Record<ConsentMethod, MethodRule> = {
  [ConsentMethod.CUSTOMER_TEXTED_FIRST]: {
    kinds: GRANTED_ONLY,
    staffRecorded: false,
    answersReview: false,
    reason: "they texted first",
  },
  [ConsentMethod.KEYWORD_START]: {
    kinds: GRANTED_ONLY,
    staffRecorded: false,
    answersReview: true,
    reason: "they replied START",
  },
  [ConsentMethod.KEYWORD_STOP]: {
    kinds: REVOKED_ONLY,
    staffRecorded: false,
    answersReview: true,
    reason: "they replied STOP",
  },
  [ConsentMethod.STAFF_RECORDED_REQUEST]: {
    kinds: REVOKED_ONLY,
    staffRecorded: true,
    answersReview: true,
    reason: "they asked staff to stop texting",
  },
  [ConsentMethod.VERBAL_AT_COUNTER]: {
    kinds: GRANTED_ONLY,
    staffRecorded: true,
    answersReview: true,
    reason: "they agreed at the counter",
  },
  [ConsentMethod.WRITTEN_FORM]: {
    kinds: GRANTED_ONLY,
    staffRecorded: true,
    answersReview: true,
    reason: "they signed a written form",
  },
  [ConsentMethod.PROVIDER_BLOCK]: {
    kinds: REVOKED_ONLY,
    staffRecorded: false,
    answersReview: true,
    reason: "their carrier holds a STOP",
  },
  [ConsentMethod.STAFF_CORRECTION]: {
    kinds: EITHER,
    staffRecorded: true,
    answersReview: true,
    reason: "corrected by staff",
  },
  [ConsentMethod.BACKFILL_FIRST_INBOUND]: {
    kinds: GRANTED_ONLY,
    staffRecorded: false,
    answersReview: false,
    reason: "they texted first",
  },
  [ConsentMethod.BACKFILL_LEGACY_FLAG]: {
    kinds: REVOKED_ONLY,
    staffRecorded: false,
    answersReview: true,
    reason: "they opted out before the consent record existed",
  },
  [ConsentMethod.SEED]: { kinds: EITHER, staffRecorded: false, answersReview: false, reason: "demo data" },
};

export type ConsentTone = "success" | "critical";

/**
 * What a grant and a revocation are called, once. The badge and a line of the
 * card's history both read it, so an event in the history says what the badge
 * said while that event was the newest.
 */
const KIND_WORDS: Record<ConsentEventKind, { tone: ConsentTone; label: string }> = {
  [ConsentEventKind.GRANTED]: { tone: "success", label: "Texting allowed" },
  [ConsentEventKind.REVOKED]: { tone: "critical", label: "Opted out" },
};

export type ConsentDescription = {
  status: SmsConsentStatus;
  tone: ConsentTone;
  /** The badge: two or three words. */
  label: string;
  /** Why, when there is an event to say it from. */
  reason: string | null;
  /** When; the caller prints it through `LocalTimestamp`, never on the server. */
  since: Date | null;
};

/**
 * The one description every surface shows, so the customers list, the thread
 * header and the profile card cannot disagree. The date is returned rather
 * than written into the sentence: a moment printed on the server is printed in
 * UTC (see `src/lib/dealership-day.ts`).
 *
 * `review` is the open question from `openStopReview`, or null. Texting is
 * blocked while it stands, so "Texting allowed" would be untrue.
 */
export function describeConsent(
  state: Pick<ConsentState, "status" | "event">,
  review: { askedAt: Date | null } | null = null,
): ConsentDescription {
  const event = state.event;

  if (review && state.status !== SmsConsentStatus.REVOKED) {
    return {
      status: state.status,
      tone: "critical",
      label: "Possible stop request",
      reason: "texts are blocked until somebody answers it",
      since: review.askedAt,
    };
  }

  if (state.status === SmsConsentStatus.GRANTED || state.status === SmsConsentStatus.REVOKED) {
    return {
      status: state.status,
      ...KIND_WORDS[state.status === SmsConsentStatus.GRANTED ? ConsentEventKind.GRANTED : ConsentEventKind.REVOKED],
      reason: event ? consentMethodRules[event.method].reason : null,
      since: event?.occurredAt ?? null,
    };
  }

  return { status: state.status, tone: "critical", label: "No consent on record", reason: null, since: null };
}

/**
 * One event of the ledger in the badge's own words: what it did ("Texting
 * allowed", "Opted out") and how ("they replied STOP").
 */
export function describeConsentEvent(event: Pick<ConsentEventFacts, "kind" | "method">) {
  return { ...KIND_WORDS[event.kind], reason: consentMethodRules[event.method].reason };
}

/**
 * The ledger in the order it is read, oldest first: when the customer acted,
 * then when the row was written, then the id. It is the order `consentState`
 * picks the newest by, so the last event here is the one the status rests on.
 */
export function consentHistoryOrder<Event extends ConsentEventFacts>(
  events: readonly Event[],
  channel: ConsentChannel = ConsentChannel.SMS,
): Event[] {
  return events.filter((event) => event.channel === channel).sort(compareEvents);
}

/**
 * What an inbound text says about consent, by the words alone.
 *
 * - `REVOKE`: one of the FCC's per se revocation words (47 CFR 64.1200(a)(10):
 *   stop, quit, end, revoke, opt out, cancel, unsubscribe) or Twilio's STOPALL
 *   and OPTOUT, as the whole message.
 * - `GRANT`: START or UNSTOP as the whole message.
 * - `YES`: a re-subscribe only from an opted-out state (Twilio treats YES as
 *   START on long codes); anywhere else it is an ordinary "yes".
 * - `REVIEW`: a fixed phrase that may be a stop request in other words. It
 *   changes no consent, but blocks texts until a person decides
 *   (`openStopReview`), because "please don't stop working on the carb" must
 *   not end a relationship.
 * - `NONE`: an ordinary text.
 *
 * Matching is on the whole message in `canonicalConsentText`'s form, with every
 * separator - space, line break, punctuation, quote, bracket, dash, symbol -
 * folded to one space and trimmed, so " Stop. ", "opt-out", "STOP!!", “STOP”,
 * ‹CANCEL›, 「QUIT」, *STOP* and "STOP…" count; a de minimis variance must not
 * defeat an opt-out. Where the rule has to guess, it guesses stop request.
 */
export type ConsentKeyword = "REVOKE" | "GRANT" | "YES" | "REVIEW" | "NONE";

export const REVOKE_KEYWORDS: readonly string[] = [
  "STOP",
  "STOPALL",
  "UNSUBSCRIBE",
  "CANCEL",
  "END",
  "QUIT",
  "REVOKE",
  "OPTOUT",
  "OPT OUT",
];

export const GRANT_KEYWORDS: readonly string[] = ["START", "UNSTOP"];

/**
 * Words that raise a review when they appear anywhere in a longer text. CANCEL,
 * END and QUIT are deliberately absent: they revoke as a whole message, but in
 * a service inbox "cancel my appointment" and "end of the day" are the
 * ordinary business of the day, and a review blocks every text to the customer
 * until somebody answers it.
 */
export const REVIEW_WORDS: readonly string[] = ["STOP", "STOPALL", "UNSUBSCRIBE", "REVOKE", "OPTOUT", "OPT OUT"];

export const REVIEW_PHRASES: readonly string[] = [
  "DONT TEXT",
  "DON'T TEXT",
  "DO NOT TEXT",
  "NO MORE TEXTS",
  "REMOVE ME",
  "TAKE ME OFF",
  "WRONG NUMBER",
];

/**
 * Everyday phrasings with STOP in them: "can I stop by Saturday", "I'll stop
 * in at 3", "stop over after work", "my brakes won't stop". Such a phrase
 * lets a text through as ordinary only when nothing else in the whole message
 * could be a stop request: no other review word or phrase, and no contact
 * word anywhere (`CONTACT_STEMS`), so "you won't stop texting me" and "you
 * won't stop. You texted me again." still ask for a person. Its words join
 * only across spaces on one line, never punctuation or a line break ("Stop.
 * In future call me", "Stop\nAt this point"). "Stop at" is not on the list:
 * "stop at once" is a stop request.
 */
export const EVERYDAY_STOP_PHRASES: readonly string[] = [
  "STOP BY",
  "STOP IN",
  "STOP OVER",
  "WON'T STOP",
  "WONT STOP",
  "WILL NOT STOP",
];

/** The start of any word about contacting someone, and its inflections: TEXTED, MESSAGES, CALLING. */
export const CONTACT_STEMS: readonly string[] = ["TEXT", "TXT", "MESSAG", "MSG", "SMS", "CALL", "CONTACT", "NUMBER"];

// Each is one template literal, never pieces joined with +: the production
// minifier once folded a joined pattern wrongly and dropped part of it.
const everydayStopPattern = new RegExp(
  `(?<![A-Z0-9'])(?:${EVERYDAY_STOP_PHRASES.map((phrase) => phrase.replace(/ /g, " +")).join("|")})(?![A-Z0-9'])`,
  "g",
);
const contactStemPattern = new RegExp(`(?<![A-Z0-9'])(?:${CONTACT_STEMS.join("|")})`);

/**
 * The one form every match is made on, restated character for character by
 * `consent_classify_reply` in the consent-ledger migration so the backfill
 * reads a text exactly as the webhook does:
 *
 * 1. Unicode NFKC, so fullwidth and compatibility letters, quotes and brackets
 *    become their plain forms.
 * 2. Invisible format characters - zero-width spaces and joiners, the word
 *    joiner, soft hyphens, direction marks, variation selectors - removed, so
 *    "S\u200BTOP" is STOP.
 * 3. Every line break (including U+0085, U+2028 and U+2029) becomes "\n", and
 *    every other space character a plain space. An explicit set rather than
 *    `\s`, which JavaScript and Postgres define differently.
 * 4. Upper-cased, with curly and other apostrophe-like marks folded to "'",
 *    and an apostrophe that is not between two letters or digits - a quotation
 *    mark, as in 'stop' - turned into a separator. "DON'T" keeps its own.
 *
 * Everything else that is not A-Z, 0-9 or an in-word apostrophe is a
 * separator wherever it is read below: any quote, bracket, asterisk, dash,
 * punctuation mark or emoji wrapped around or between words.
 */
export function canonicalConsentText(body: string) {
  return body
    .normalize("NFKC")
    .replace(/[\u00AD\u034F\u061C\u115F\u1160\u17B4\u17B5\u180B-\u180F\u200B-\u200F\u202A-\u202E\u2060-\u206F\u3164\uFE00-\uFE0F\uFEFF\uFFA0]/g, "")
    .replace(/[\n\u000B\u000C\r\u0085\u2028\u2029]/g, "\n")
    .replace(/[\t \u00A0\u1680\u2000-\u200A\u202F\u205F\u3000]/g, " ")
    .toUpperCase()
    .replace(/[\u2018\u2019\u201B\u02BC`\u2032]/g, "'")
    .replace(/'(?![A-Z0-9])|(?<![A-Z0-9])'/g, ",");
}

/** The whole message as a keyword: separators folded to single spaces, trimmed. */
export function normalizeConsentReply(body: string) {
  return canonicalConsentText(body).replace(/[^A-Z0-9']+/g, " ").trim();
}

export function classifyConsentReply(body: string): ConsentKeyword {
  const canonical = canonicalConsentText(body);
  const normalized = canonical.replace(/[^A-Z0-9']+/g, " ").trim();

  if (REVOKE_KEYWORDS.includes(normalized)) {
    return "REVOKE";
  }

  if (GRANT_KEYWORDS.includes(normalized)) {
    return "GRANT";
  }

  if (normalized === "YES") {
    return "YES";
  }

  // Everyday phrases are marked with a lower-case x, which no upper-cased
  // text contains and no list word matches, so their STOP is not read as a
  // request. Word boundaries come from the padding, so "STOPPED BY" and
  // "NONSTOP" do not match STOP.
  const masked = canonical.replace(everydayStopPattern, "x");
  const padded = ` ${masked.replace(/[^A-Z0-9'x]+/g, " ")} `;

  if (
    REVIEW_WORDS.some((word) => padded.includes(` ${word} `)) ||
    REVIEW_PHRASES.some((phrase) => padded.includes(` ${phrase} `))
  ) {
    return "REVIEW";
  }

  if (masked !== canonical && contactStemPattern.test(canonical)) {
    return "REVIEW";
  }

  return "NONE";
}

/** A text that may be a stop request, as much of one as deciding whether it is still open reads. */
export type InboundTextFacts = { id: string; body: string; createdAt: Date };

/**
 * The customer's possible stop requests that nobody has answered, newest
 * first. While one stands the send gate refuses every text to the customer, on
 * every thread, because consent belongs to the number (owner decision 3).
 *
 * What answers one:
 * - a STOP or a START, or a record a person made, for something the customer
 *   did after the text (`answersReview`). A consent they gave before it says
 *   nothing about what they asked since, so it leaves the question open;
 * - a record made from that very text;
 * - a person marking that text as not a stop request (`dismissed`), which
 *   answers that text and no other.
 *
 * An ordinary text answers nothing. A customer who has opted out has no open
 * question: the opt-out already blocks them. What they asked after it is still
 * unanswered (`unansweredStopRequests`), and opens if the opt-out is lifted by
 * a consent dated before it.
 */
export function openStopReview<Text extends InboundTextFacts>(
  events: ReadonlyArray<ConsentEventFacts & { messageId: string | null }>,
  texts: readonly Text[],
  dismissed: ReadonlySet<string>,
): Text[] {
  return consentState(events).status === SmsConsentStatus.REVOKED
    ? []
    : unansweredStopRequests(events, texts, dismissed);
}

/** The same texts whether or not the customer has opted out, for saying what a record would leave blocked. */
export function unansweredStopRequests<Text extends InboundTextFacts>(
  events: ReadonlyArray<ConsentEventFacts & { messageId: string | null }>,
  texts: readonly Text[],
  dismissed: ReadonlySet<string>,
): Text[] {
  const answers = events.filter(
    (event) => event.channel === ConsentChannel.SMS && consentMethodRules[event.method].answersReview,
  );

  return texts
    .filter(
      (text) =>
        classifyConsentReply(text.body) === "REVIEW" &&
        !dismissed.has(text.id) &&
        !answers.some((event) => event.messageId === text.id || event.occurredAt > text.createdAt),
    )
    .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || (a.id < b.id ? 1 : -1));
}

/** The methods whose events answer a review, for the query that looks for open ones across every customer. */
export const reviewAnsweringMethods: ConsentMethod[] = Object.values(ConsentMethod).filter(
  (method) => consentMethodRules[method].answersReview,
);

/**
 * One plain word from every review word and phrase. A text in plain ASCII that
 * reads as REVIEW contains at least one of them, so a query can leave out most
 * texts cheaply and let `classifyConsentReply` decide the rest.
 */
export const REVIEW_HINTS: readonly string[] = [
  ...new Set(
    [...REVIEW_WORDS, ...REVIEW_PHRASES, ...EVERYDAY_STOP_PHRASES].map((phrase) =>
      phrase
        .split(" ")
        .filter((word) => /^[A-Z]+$/.test(word))
        .reduce((longest, word) => (word.length > longest.length ? word : longest), ""),
    ),
  ),
];

/** Twilio's reading of a text, sent only while Advanced Opt-Out is on. */
export type OptOutType = "STOP" | "START" | "HELP";

export function parseOptOutType(value: string): OptOutType | null {
  const type = value.trim().toUpperCase();

  return type === "STOP" || type === "START" || type === "HELP" ? type : null;
}

/** Asks who is texting. Twilio answers these with the reply set in its console; Attend sends none. */
export const HELP_KEYWORDS: readonly string[] = ["HELP", "INFO"];

export type InboundConsentEffect = {
  kind: ConsentEventKind;
  method:
    | typeof ConsentMethod.KEYWORD_STOP
    | typeof ConsentMethod.KEYWORD_START
    | typeof ConsentMethod.CUSTOMER_TEXTED_FIRST;
};

/**
 * The event an inbound text writes, given where the record stands before it.
 *
 * - A stop word always revokes, and a START or UNSTOP always grants; a repeat
 *   is a fresh act and is recorded as one.
 * - YES grants only from `REVOKED`.
 * - An ordinary text from a customer with no consent on record is the customer
 *   texting first, and a reply to that is conversational.
 * - An ordinary text after a STOP does not restore anything: only START,
 *   UNSTOP, YES or a person recording consent does.
 * - A possible stop request in other words writes nothing here. The gate blocks
 *   on the text itself (`openStopReview`). It counts as texting first only once
 *   a person has read it as ordinary (`answerStopReview`).
 * - HELP and INFO ask who is texting and write nothing.
 *
 * Attend's own reading decides, because Twilio sends `optOutType` only with
 * Advanced Opt-Out on. The one thing it adds is a STOP Attend's list does not
 * have, such as a keyword added in the console: Twilio has already blocked the
 * number and told the customer so. A START Attend does not read never grants.
 */
export function inboundConsentEffect(
  current: SmsConsentStatus,
  body: string,
  optOutType: OptOutType | null = null,
): InboundConsentEffect | null {
  const keyword = classifyConsentReply(body);

  if (keyword === "REVOKE" || optOutType === "STOP") {
    return { kind: ConsentEventKind.REVOKED, method: ConsentMethod.KEYWORD_STOP };
  }

  if (keyword === "GRANT" || (keyword === "YES" && current === SmsConsentStatus.REVOKED)) {
    return { kind: ConsentEventKind.GRANTED, method: ConsentMethod.KEYWORD_START };
  }

  if (optOutType === "HELP" || HELP_KEYWORDS.includes(normalizeConsentReply(body))) {
    return null;
  }

  if (keyword !== "REVIEW" && current === SmsConsentStatus.NONE) {
    return { kind: ConsentEventKind.GRANTED, method: ConsentMethod.CUSTOMER_TEXTED_FIRST };
  }

  return null;
}
