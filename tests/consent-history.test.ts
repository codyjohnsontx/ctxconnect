import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { ConsentChannel, ConsentMethod } from "../src/generated/prisma/enums";
import { consentMethodRules, consentState, describeConsent } from "../src/lib/consent";
import { CONSENT_HISTORY_SHORT, type ConsentHistoryEvent, consentHistory } from "../src/lib/consent-history";
import { canAccessConversation } from "../src/lib/conversation-access";
import { summarizeBlockedSends } from "../src/lib/send-gate";

// The customer card lists the consent ledger and Settings counts refused
// sends. Both are audit surfaces, so these pin what they may say: the history
// is the ledger in the ledger's own order and the badge's own words, evidence
// reaches only a reader who can open the conversation it came from, and the
// count reads a reason and never a message.

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const service = { id: "u-service", role: "SERVICE", department: "SERVICE" };
const manager = { id: "u-manager", role: "MANAGER", department: "GENERAL" };
const serviceThread = { assignedUserId: null, department: "SERVICE" };
const partsThread = { assignedUserId: null, department: "PARTS" };

let nextId = 0;

function event(
  method: ConsentMethod,
  occurredAt: string,
  overrides: Partial<ConsentHistoryEvent> = {},
): ConsentHistoryEvent {
  nextId += 1;

  return {
    id: `e${String(nextId).padStart(4, "0")}`,
    channel: ConsentChannel.SMS,
    kind: consentMethodRules[method].kinds[0],
    method,
    occurredAt: new Date(occurredAt),
    createdAt: new Date(occurredAt),
    evidence: null,
    recordedBy: null,
    message: null,
    ...overrides,
  };
}

function text(body: string, conversation = serviceThread, mediaUrl: string | null = null) {
  return { body, mediaUrl, conversation };
}

function historyFor(reader: typeof service, events: ConsentHistoryEvent[], conversations = [serviceThread]) {
  return consentHistory({ conversations, consentEvents: events }, (thread) => canAccessConversation(reader, thread));
}

describe("the consent history on the customer card", () => {
  it("shows the seeded opted-out customer texting first and then replying STOP, each with its date", () => {
    const first = event(ConsentMethod.CUSTOMER_TEXTED_FIRST, "2026-12-01T15:00:00Z", {
      message: text("Do you have the lower Monster seat in stock?"),
    });
    const stop = event(ConsentMethod.KEYWORD_STOP, "2026-12-01T15:05:00Z", { message: text("STOP") });

    // Handed over newest first, as a query without an order may.
    const history = historyFor(service, [stop, first]);

    assert.deepEqual(
      history.map((entry) => [entry.label, entry.reason, entry.occurredAt.toISOString(), entry.evidence]),
      [
        ["Texting allowed", "they texted first", "2026-12-01T15:00:00.000Z", "\u201cDo you have the lower Monster seat in stock?\u201d"],
        ["Opted out", "they replied STOP", "2026-12-01T15:05:00.000Z", "\u201cSTOP\u201d"],
      ],
    );
    assert.ok(history.every((entry) => entry.recordedBy === null), "an event from a text names no staff member");
  });

  it("says each event in the words the badge used while that event was the newest", () => {
    for (const method of Object.values(ConsentMethod)) {
      for (const kind of consentMethodRules[method].kinds) {
        const only = event(method, "2026-12-01T15:00:00Z", { kind });
        const [entry] = historyFor(service, [only]);
        const badge = describeConsent(consentState([only]));

        assert.deepEqual(
          [entry.label, entry.tone, entry.reason],
          [badge.label, badge.tone, badge.reason],
          `${method} ${kind} reads differently in the history and on the badge`,
        );
      }
    }
  });

  it("ends on the event the status rests on, by when the customer acted and not when it was written", () => {
    const stop = event(ConsentMethod.KEYWORD_STOP, "2026-09-20T10:00:00Z");
    const lateRecordedGrant = event(ConsentMethod.VERBAL_AT_COUNTER, "2026-09-15T10:00:00Z", {
      createdAt: new Date("2026-09-25T10:00:00Z"),
      evidence: "Said yes to texts when she dropped the bike off.",
      recordedBy: { name: "Alyssa Torres" },
    });
    const events = [stop, lateRecordedGrant];
    const history = historyFor(service, events);

    assert.deepEqual(
      history.map((entry) => entry.id),
      [lateRecordedGrant.id, stop.id],
    );
    assert.equal(history.at(-1)?.id, consentState(events).event?.id);
    // Who wrote it down, and when, which is not when the customer said it.
    assert.equal(history[0].recordedBy, "Alyssa Torres");
    assert.deepEqual(history[0].recordedAt, new Date("2026-09-25T10:00:00Z"));
    assert.equal(history[0].evidence, "Said yes to texts when she dropped the bike off.");
  });

  it("lists every event, and leaves another channel's out", () => {
    const events = Array.from({ length: CONSENT_HISTORY_SHORT + 4 }, (_, index) =>
      event(index % 2 ? ConsentMethod.KEYWORD_STOP : ConsentMethod.KEYWORD_START, `2026-10-${10 + index}T12:00:00Z`),
    );
    const voice = event(ConsentMethod.VERBAL_AT_COUNTER, "2026-10-30T12:00:00Z", {
      channel: "VOICE" as ConsentChannel,
    });

    assert.equal(historyFor(service, [...events, voice]).length, events.length);
  });

  it("keeps a text on a thread the reader cannot open, and still lists the event", () => {
    const onParts = event(ConsentMethod.STAFF_RECORDED_REQUEST, "2026-12-02T15:00:00Z", {
      evidence: "They texted: take me off your list",
      recordedBy: { name: "Marco Silva" },
      message: text("take me off your list", partsThread),
    });
    const threads = [serviceThread, partsThread];

    const [forService] = historyFor(service, [onParts], threads);
    assert.equal(forService.evidence, null);
    assert.equal(forService.evidenceWithheld, true);
    assert.equal(forService.label, "Opted out");
    assert.equal(forService.recordedBy, "Marco Silva");
    assert.ok(!JSON.stringify(forService).includes("take me off"), "the withheld words are still in the entry");

    const [forManager] = historyFor(manager, [onParts], threads);
    assert.equal(forManager.evidence, "They texted: take me off your list");
    assert.equal(forManager.evidenceWithheld, false);
  });

  it("shows no evidence at all to a reader who can open none of the customer's conversations", () => {
    const counter = event(ConsentMethod.VERBAL_AT_COUNTER, "2026-12-02T15:00:00Z", {
      evidence: "Agreed at the parts counter.",
      recordedBy: { name: "Marco Silva" },
    });

    const [entry] = historyFor(service, [counter], [partsThread]);
    assert.equal(entry.evidence, null);
    assert.equal(entry.evidenceWithheld, true);
  });

  it("says a picture arrived, and says nothing where there is nothing to quote", () => {
    const picture = event(ConsentMethod.CUSTOMER_TEXTED_FIRST, "2026-12-02T15:00:00Z", {
      message: text("", serviceThread, "https://example.test/photo.jpg"),
    });
    const carrier = event(ConsentMethod.PROVIDER_BLOCK, "2026-12-03T15:00:00Z");
    const history = historyFor(service, [picture, carrier]);

    assert.equal(history[0].evidence, "A photo or file with no words.");
    assert.equal(history[1].evidence, null);
    assert.equal(history[1].evidenceWithheld, false);
  });

  it("is read from the ledger and logged without the evidence", () => {
    const data = readFileSync(join(repoRoot, "src", "lib", "data.ts"), "utf8");
    const reader = data.slice(data.indexOf("export async function getConsentHistory"), data.indexOf("async function getBlockedSends"));

    assert.match(reader, /consentEvents:/, "the history no longer reads the ConsentEvent rows");
    assert.doesNotMatch(reader, /smsConsent\b|smsConsentEvent\b/, "the history reads the cached status");
    // The error object can quote a row; only its code is safe to print.
    assert.match(reader, /databaseErrorCode\(error\)/);
    assert.doesNotMatch(reader, /[{,]\s*error\s*[,})]/, "the history's log line prints the error itself");
  });
});

describe("the blocked texts count in Settings", () => {
  it("is zero with a reason list of nothing when nothing was refused", () => {
    assert.deepEqual(summarizeBlockedSends([]), { total: 0, byReason: [] });
  });

  it("counts by reason, most frequent first, and a carrier refusal apart from an opt-out", () => {
    const summary = summarizeBlockedSends([
      { reason: "QUIET_HOURS", bodyLength: 12 },
      { reason: "REVOKED", bodyLength: 40 },
      { reason: "QUIET_HOURS", bodyLength: 7 },
      { reason: "REVOKED", carrierBlock: true, bodyLength: 9 },
      { reason: "REVOKED", carrierBlock: true, stopRecorded: false, bodyLength: 9 },
      { reason: "QUIET_HOURS", bodyLength: 3 },
    ]);

    assert.equal(summary.total, 6);
    assert.deepEqual(
      summary.byReason.map((line) => [line.key, line.count]),
      [
        ["QUIET_HOURS", 3],
        ["CARRIER_BLOCK", 2],
        ["REVOKED", 1],
      ],
    );
    assert.ok(summary.byReason.every((line) => line.label.length > 0));
  });

  it("still counts a row it cannot read", () => {
    const summary = summarizeBlockedSends([null, "REVOKED", { reason: "SOMETHING_NEW" }, {}]);

    assert.equal(summary.total, 4);
    assert.deepEqual(
      summary.byReason.map((line) => [line.key, line.count]),
      [["OTHER", 4]],
    );
  });

  it("is counted from rows that hold no message text", () => {
    const send = readFileSync(join(repoRoot, "src", "lib", "sms-send.ts"), "utf8");
    const audit = send.slice(send.indexOf("async function auditBlocked"), send.indexOf("function refused("));

    assert.match(audit, /bodyLength: target\.body\.length/);
    assert.doesNotMatch(audit, /\bbody: |\bbody,/, "a refused send's audit row carries the text");

    const data = readFileSync(join(repoRoot, "src", "lib", "data.ts"), "utf8");
    const count = data.slice(data.indexOf("async function getBlockedSends"), data.indexOf("export async function getSettingsData"));

    assert.match(count, /action: SEND_BLOCKED_ACTION/);
    assert.match(count, /select: \{ metadata: true \}/);
  });
});
