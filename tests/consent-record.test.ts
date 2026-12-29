import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ConsentChannel, ConsentEventKind, ConsentMethod, SmsConsentStatus } from "../src/generated/prisma/enums";
import {
  type ConsentEventFacts,
  consentMethodRules,
  describeConsent,
  consentState,
  inboundConsentEffect,
  openStopReview,
  parseOptOutType,
} from "../src/lib/consent";
import {
  CONSENT_EVIDENCE_MAX_LENGTH,
  type ConsentRecordOption,
  checkConsentEvidence,
  consentRecordOptions,
  previewConsentRecord,
} from "../src/lib/consent-record";
import { consentReplyCases } from "./consent-reply-cases";

// The rules behind a possible stop request and a staff record, with no
// database: which texts leave a question open, what answers one, and what the
// card says a record will do.

const at = (hour: number) => new Date(Date.UTC(2026, 9, 20, hour));
const none = new Set<string>();

function event(method: ConsentMethod, hour: number, extra: Partial<ConsentEventFacts & { messageId: string | null }> = {}) {
  return {
    id: `${method}-${hour}`,
    channel: ConsentChannel.SMS,
    kind: consentMethodRules[method].kinds[0],
    method,
    messageId: null,
    occurredAt: at(hour),
    createdAt: at(hour),
    ...extra,
  };
}

const textedFirst = event(ConsentMethod.CUSTOMER_TEXTED_FIRST, 1);
const asked = { id: "asked", body: "please stop texting me", createdAt: at(5) };

describe("openStopReview", () => {
  for (const [body, keyword] of consentReplyCases) {
    it(`${JSON.stringify(body)} ${keyword === "REVIEW" ? "opens" : "does not open"} a question, with and without consent`, () => {
      const expected = keyword === "REVIEW" ? ["t"] : [];
      const texts = [{ id: "t", body, createdAt: at(5) }];

      assert.deepEqual(openStopReview([textedFirst], texts, none).map((text) => text.id), expected);
      assert.deepEqual(openStopReview([], texts, none).map((text) => text.id), expected);
    });
  }

  const cases: Array<[string, Parameters<typeof openStopReview>, string[]]> = [
    ["an ordinary text afterwards", [[textedFirst], [asked, { id: "later", body: "is it ready?", createdAt: at(6) }], none], ["asked"]],
    ["the customer texting first, recorded afterwards", [[event(ConsentMethod.CUSTOMER_TEXTED_FIRST, 6)], [asked], none], ["asked"]],
    ["a START afterwards", [[textedFirst, event(ConsentMethod.KEYWORD_START, 6)], [asked], none], []],
    ["a STOP afterwards", [[textedFirst, event(ConsentMethod.KEYWORD_STOP, 6)], [asked], none], []],
    ["a verbal consent given afterwards", [[textedFirst, event(ConsentMethod.VERBAL_AT_COUNTER, 6)], [asked], none], []],
    ["a verbal consent given before it", [[textedFirst, event(ConsentMethod.VERBAL_AT_COUNTER, 4)], [asked], none], ["asked"]],
    ["a record made from that text", [[textedFirst, event(ConsentMethod.STAFF_CORRECTION, 5, { kind: ConsentEventKind.GRANTED, messageId: "asked" })], [asked], none], []],
    ["a person saying it was not a stop request", [[textedFirst], [asked], new Set(["asked"])], []],
    ["the same, then another one", [[textedFirst], [asked, { ...asked, id: "again", createdAt: at(7) }], new Set(["asked"])], ["again"]],
    ["two, newest first", [[textedFirst], [asked, { ...asked, id: "again", createdAt: at(7) }], none], ["again", "asked"]],
  ];

  for (const [name, args, expected] of cases) {
    it(`${name}: ${expected.length ? `open (${expected.join(", ")})` : "answered"}`, () => {
      assert.deepEqual(openStopReview(...args).map((text) => text.id), expected);
    });
  }
});

describe("Twilio's OptOutType", () => {
  it("reads the three values Twilio documents and nothing else", () => {
    assert.deepEqual(["STOP", "start", " HELP ", "", "OTHER"].map(parseOptOutType), ["STOP", "START", "HELP", null, null]);
  });

  it("writes nothing for HELP, whether or not Twilio labels it", () => {
    for (const status of Object.values(SmsConsentStatus)) {
      assert.equal(inboundConsentEffect(status, "HELP", "HELP"), null);
      assert.equal(inboundConsentEffect(status, "info"), null);
      assert.equal(inboundConsentEffect(status, "assist me", "HELP"), null);
    }
  });

  it("revokes on a word only Twilio knows, and never grants on one", () => {
    assert.equal(inboundConsentEffect(SmsConsentStatus.GRANTED, "ALTO", "STOP")?.method, ConsentMethod.KEYWORD_STOP);
    assert.equal(inboundConsentEffect(SmsConsentStatus.REVOKED, "SUBSCRIBE", "START"), null);
  });
});

describe("describeConsent with an open question", () => {
  it("does not say texting is allowed while it is blocked", () => {
    const described = describeConsent(consentState([textedFirst]), { askedAt: at(5) });
    assert.equal(described.label, "Possible stop request");
    assert.equal(described.tone, "critical");
  });
});

describe("previewConsentRecord", () => {
  const { GRANTED, REVOKED, NONE } = SmsConsentStatus;
  type Case = [string, Parameters<typeof previewConsentRecord>[0], RegExp, "saves" | "refused" | "asks"];
  const record = (
    option: ConsentRecordOption,
    status: SmsConsentStatus,
    extra: Partial<Parameters<typeof previewConsentRecord>[0]> = {},
  ) => ({ option, status, happenedAt: null, since: status === NONE ? null : at(3), reviewAskedAt: null, ...extra });
  const cases: Case[] = [
    ["a stop request now", record("STOP_REQUEST", GRANTED), /blocks every text/, "saves"],
    ["a stop request with nothing on record", record("STOP_REQUEST", NONE), /blocks every text/, "saves"],
    ["a stop request dated before the consent", record("STOP_REQUEST", GRANTED, { happenedAt: at(2) }), /would not stop any texts/, "refused"],
    ["a stop request after a STOP", record("STOP_REQUEST", REVOKED), /already opted out/, "saves"],
    ["consent with nothing on record", record("VERBAL_CONSENT", NONE), /^This allows texts to this customer\.$/, "saves"],
    ["consent over a STOP", record("VERBAL_CONSENT", REVOKED), /carrier may still refuse/, "asks"],
    ["a form over a STOP", record("WRITTEN_CONSENT", REVOKED), /overrides/, "asks"],
    ["a correction over a STOP", record("CORRECTION_ALLOW", REVOKED), /overrides/, "asks"],
    ["consent dated before a STOP", record("VERBAL_CONSENT", REVOKED, { happenedAt: at(2) }), /history only\. Texts stay blocked/, "saves"],
    ["consent after a possible stop request", record("VERBAL_CONSENT", GRANTED, { reviewAskedAt: at(5) }), /answers their possible stop request/, "saves"],
    ["consent dated before a possible stop request", record("VERBAL_CONSENT", GRANTED, { happenedAt: at(4), reviewAskedAt: at(5) }), /stay blocked until somebody answers/, "saves"],
    ...(["VERBAL_CONSENT", "WRITTEN_CONSENT", "CORRECTION_ALLOW"] as const).map(
      (option): Case => [
        `${option} dated after a possible stop request and before the consent in force`,
        record(option, GRANTED, { happenedAt: at(3), reviewAskedAt: at(1), since: at(5) }),
        /answers their possible stop request/,
        "saves",
      ],
    ),
    ["consent dated before a possible stop request and the consent in force", record("VERBAL_CONSENT", GRANTED, { happenedAt: at(1), reviewAskedAt: at(3), since: at(5) }), /stay blocked until somebody answers/, "saves"],
    ...(["VERBAL_CONSENT", "WRITTEN_CONSENT", "CORRECTION_ALLOW"] as const).map(
      (option): Case => [
        `${option} dated after a STOP and before a possible stop request`,
        record(option, REVOKED, { happenedAt: at(4), reviewAskedAt: at(5) }),
        /stay blocked until somebody answers/,
        "asks",
      ],
    ),
    ["consent given just now over a STOP and a later possible stop request", record("VERBAL_CONSENT", REVOKED, { reviewAskedAt: at(5) }), /allows texts to them again/, "asks"],
    ["consent dated before the consent in force, with no question open", record("VERBAL_CONSENT", GRANTED, { happenedAt: at(2) }), /kept as history only/, "saves"],
    ["consent already on record", record("VERBAL_CONSENT", GRANTED), /already allowed/, "saves"],
  ];

  for (const [name, input, sentence, outcome] of cases) {
    it(`${name}: ${outcome}`, () => {
      const preview = previewConsentRecord(input);
      assert.match(preview.sentence, sentence);
      assert.equal(preview.refusal ? "refused" : preview.acknowledge ? "asks" : "saves", outcome);
    });
  }

  it("offers only methods the ledger takes from staff, with a kind each allows", () => {
    for (const { kind, method } of Object.values(consentRecordOptions)) {
      assert.ok(consentMethodRules[method].staffRecorded);
      assert.ok(consentMethodRules[method].kinds.includes(kind));
    }
  });
});

describe("checkConsentEvidence", () => {
  it("refuses an empty box and an essay, and trims the rest", () => {
    assert.equal(checkConsentEvidence("  \n").ok, false);
    assert.equal(checkConsentEvidence("x".repeat(CONSENT_EVIDENCE_MAX_LENGTH + 1)).ok, false);
    assert.deepEqual(checkConsentEvidence(" Asked at pickup. "), { ok: true, evidence: "Asked at pickup." });
  });
});
