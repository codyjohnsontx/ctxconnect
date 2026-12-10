import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { awaitTurnstileToken, TURNSTILE_DEADLINE_MS } from "../src/lib/turnstile-deadline";

// The defect: when the Turnstile script is blocked or the challenge stalls, no
// callback ever fires, so the login page showed a grey "View demo" button and
// nothing else. The page now waits about 15 seconds for a token and then tells
// the visitor the check did not complete. These pin when that clock runs.

const waiting = { active: true, token: null, failed: false, interactive: false };

describe("the login page's deadline for a Turnstile token", () => {
  beforeEach(() => mock.timers.enable({ apis: ["setTimeout"] }));
  afterEach(() => mock.timers.reset());

  it("waits about fifteen seconds, as the product decision asked", () => {
    assert.equal(TURNSTILE_DEADLINE_MS, 15_000);
  });

  it("reports a check that never hands over a token once the deadline passes, and not before", () => {
    let missed = 0;
    awaitTurnstileToken(waiting, () => missed++);

    mock.timers.tick(14_999);
    assert.equal(missed, 0, "the line appeared before the check had its time");

    mock.timers.tick(1);
    assert.equal(missed, 1);

    mock.timers.tick(60_000);
    assert.equal(missed, 1, "the deadline fires once, not on a repeat");
  });

  it("says nothing when a token arrives in time, because arriving cancels the wait", () => {
    let missed = 0;
    const cancel = awaitTurnstileToken(waiting, () => missed++);

    mock.timers.tick(5_000);
    cancel();
    mock.timers.tick(60_000);

    assert.equal(missed, 0);
  });

  it("does not run while a token is held", () => {
    let missed = 0;
    awaitTurnstileToken({ ...waiting, token: "tok" }, () => missed++);

    mock.timers.tick(60_000);
    assert.equal(missed, 0);
  });

  it("does not run when the page is not checking at all (no site key, or demo off)", () => {
    let missed = 0;
    awaitTurnstileToken({ ...waiting, active: false }, () => missed++);

    mock.timers.tick(60_000);
    assert.equal(missed, 0);
  });

  it("does not run again once the visitor is already being told the check failed", () => {
    let missed = 0;
    awaitTurnstileToken({ ...waiting, failed: true }, () => missed++);

    mock.timers.tick(60_000);
    assert.equal(missed, 0);
  });

  it("does not run while an interactive challenge is waiting on the visitor, because she has not failed anything yet", () => {
    let missed = 0;
    awaitTurnstileToken({ ...waiting, interactive: true }, () => missed++);

    mock.timers.tick(60_000);
    assert.equal(missed, 0, "the visitor was told to reload beside a checkbox she had not clicked");
  });
});
