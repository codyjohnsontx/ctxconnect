import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";

// The module builds a Prisma client as it loads, which needs a connection string
// present but never opens it. Imported lazily so this is set first; nothing in
// here touches the database.
async function loadDemoAiHourlyLimit() {
  process.env.DATABASE_URL ??= "postgresql://unused:unused@127.0.0.1:1/unused";

  return (await import("../src/lib/ai/demo-cap")).demoAiHourlyLimit;
}

const DEFAULT_LIMIT = 5;

function setLimit(value: string | undefined) {
  if (value === undefined) {
    delete process.env.DEMO_AI_HOURLY_LIMIT;
    return;
  }

  process.env.DEMO_AI_HOURLY_LIMIT = value;
}

afterEach(() => setLimit(undefined));

describe("demoAiHourlyLimit", () => {
  it("falls back to the default when the variable is absent", async () => {
    const demoAiHourlyLimit = await loadDemoAiHourlyLimit();

    setLimit(undefined);
    assert.equal(demoAiHourlyLimit(), DEFAULT_LIMIT);
  });

  // The defect this covers: Number("") is 0, so a variable left blank silently
  // turned live demo AI off instead of reading as unset.
  it("treats a blank value as unset rather than as zero", async () => {
    const demoAiHourlyLimit = await loadDemoAiHourlyLimit();

    for (const blank of ["", "   ", "\t\n"]) {
      setLimit(blank);
      assert.equal(demoAiHourlyLimit(), DEFAULT_LIMIT);
    }
  });

  it("treats an unparseable value as unset", async () => {
    const demoAiHourlyLimit = await loadDemoAiHourlyLimit();

    for (const junk of ["twenty", "1e", "NaN", "--5"]) {
      setLimit(junk);
      assert.equal(demoAiHourlyLimit(), DEFAULT_LIMIT);
    }
  });

  it("treats a negative value as unset", async () => {
    const demoAiHourlyLimit = await loadDemoAiHourlyLimit();

    setLimit("-1");
    assert.equal(demoAiHourlyLimit(), DEFAULT_LIMIT);
  });

  // Deliberately not folded in with the unset cases. An operator who writes 0 is
  // asking for no spend, and replacing that with the default of 5 would spend
  // money they asked not to spend.
  it("honours an explicit zero, because that is how live AI is switched off", async () => {
    const demoAiHourlyLimit = await loadDemoAiHourlyLimit();

    setLimit("0");
    assert.equal(demoAiHourlyLimit(), 0);
  });

  it("reads a configured positive limit, whitespace and all", async () => {
    const demoAiHourlyLimit = await loadDemoAiHourlyLimit();

    setLimit("3");
    assert.equal(demoAiHourlyLimit(), 3);

    setLimit("  7  ");
    assert.equal(demoAiHourlyLimit(), 7);
  });

  it("floors a fractional limit to whole briefs", async () => {
    const demoAiHourlyLimit = await loadDemoAiHourlyLimit();

    setLimit("2.9");
    assert.equal(demoAiHourlyLimit(), 2);
  });
});

async function loadStoredBriefToServe() {
  process.env.DATABASE_URL ??= "postgresql://unused:unused@127.0.0.1:1/unused";

  return (await import("../src/lib/ai/demo-cap")).storedBriefToServe;
}

describe("storedBriefToServe", () => {
  const lastMessageAt = new Date("2026-12-10T15:00:00Z");
  const currentBrief = { id: "current", createdAt: new Date("2026-12-10T15:05:00Z"), dismissedAt: null };
  const earlierBrief = { id: "earlier", createdAt: new Date("2026-12-10T14:55:00Z"), dismissedAt: null };
  const dismissedCurrentBrief = { ...currentBrief, dismissedAt: new Date("2026-12-10T15:10:00Z") };

  it("hands the demo account the stored brief when nothing has been said since it was written", async () => {
    const storedBriefToServe = await loadStoredBriefToServe();

    assert.equal(storedBriefToServe({ lastMessageAt, aiInsights: [currentBrief] }), currentBrief);
  });

  it("lets the demo account brief a thread the customer has written in since", async () => {
    const storedBriefToServe = await loadStoredBriefToServe();

    assert.equal(storedBriefToServe({ lastMessageAt, aiInsights: [earlierBrief] }), null);
  });

  it("lets the demo account brief a thread that has never been briefed", async () => {
    const storedBriefToServe = await loadStoredBriefToServe();

    assert.equal(storedBriefToServe({ lastMessageAt, aiInsights: [] }), null);
  });

  it("lets the demo account replace a current brief it has dismissed", async () => {
    const storedBriefToServe = await loadStoredBriefToServe();

    assert.equal(storedBriefToServe({ lastMessageAt, aiInsights: [dismissedCurrentBrief] }), null);
  });
});

async function loadDemoCap() {
  process.env.DATABASE_URL ??= "postgresql://unused:unused@127.0.0.1:1/unused";

  return import("../src/lib/ai/demo-cap");
}

describe("demoAiDailyCallLimit", () => {
  const DEFAULT_DAILY_LIMIT = 20;

  function setDailyLimit(value: string | undefined) {
    if (value === undefined) {
      delete process.env.DEMO_AI_DAILY_CALL_LIMIT;
      return;
    }

    process.env.DEMO_AI_DAILY_CALL_LIMIT = value;
  }

  afterEach(() => setDailyLimit(undefined));

  it("allows the free tier's 20 calls a day when the variable is absent or blank", async () => {
    const { demoAiDailyCallLimit } = await loadDemoCap();

    for (const value of [undefined, "", "   "]) {
      setDailyLimit(value);
      assert.equal(demoAiDailyCallLimit(), DEFAULT_DAILY_LIMIT, `for ${JSON.stringify(value)}`);
    }
  });

  it("falls back to the default for a value that is not a non-negative number", async () => {
    const { demoAiDailyCallLimit } = await loadDemoCap();

    for (const value of ["twenty", "-1", "Infinity", "NaN"]) {
      setDailyLimit(value);
      assert.equal(demoAiDailyCallLimit(), DEFAULT_DAILY_LIMIT, `for ${value}`);
    }
  });

  it("honours an explicit 0, which turns live demo AI off", async () => {
    const { demoAiDailyCallLimit } = await loadDemoCap();

    setDailyLimit("0");
    assert.equal(demoAiDailyCallLimit(), 0);
  });

  it("reads a configured value, rounding a fraction down", async () => {
    const { demoAiDailyCallLimit } = await loadDemoCap();

    setDailyLimit(" 12 ");
    assert.equal(demoAiDailyCallLimit(), 12);

    setDailyLimit("7.9");
    assert.equal(demoAiDailyCallLimit(), 7);
  });

  it("does not read the retired DEMO_AI_DAILY_LIMIT", async () => {
    const { demoAiDailyCallLimit } = await loadDemoCap();

    process.env.DEMO_AI_DAILY_LIMIT = "3";

    try {
      assert.equal(demoAiDailyCallLimit(), DEFAULT_DAILY_LIMIT);
    } finally {
      delete process.env.DEMO_AI_DAILY_LIMIT;
    }
  });
});

describe("demoAiAllowanceDay", () => {
  // Google hands the free tier's daily quota back at midnight Pacific, so that
  // is where the demo's day turns over: 08:00 UTC in winter, 07:00 UTC in summer.
  it("starts a new day at midnight Pacific standard time", async () => {
    const { demoAiAllowanceDay } = await loadDemoCap();
    const lastMoment = demoAiAllowanceDay(new Date("2026-12-11T07:59:59Z"));
    const firstMoment = demoAiAllowanceDay(new Date("2026-12-11T08:00:00Z"));

    assert.notEqual(lastMoment, firstMoment);
    assert.equal(firstMoment, demoAiAllowanceDay(new Date("2026-12-12T07:59:59Z")));
  });

  it("starts a new day at midnight Pacific daylight time", async () => {
    const { demoAiAllowanceDay } = await loadDemoCap();

    assert.notEqual(
      demoAiAllowanceDay(new Date("2026-07-01T06:59:59Z")),
      demoAiAllowanceDay(new Date("2026-07-01T07:00:00Z")),
    );
    assert.equal(
      demoAiAllowanceDay(new Date("2026-07-01T07:00:00Z")),
      demoAiAllowanceDay(new Date("2026-07-02T06:59:59Z")),
    );
  });
});
