import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  TOUR_DONE,
  TOUR_STEPS,
  advanceTour,
  firstShowableStep,
  parseTourProgress,
} from "../src/lib/first-visit-tour";

const onScreen =
  (...steps: number[]) =>
  (step: number) =>
    steps.includes(step);

describe("parseTourProgress", () => {
  it("starts a browser that has stored nothing at the first step", () => {
    assert.equal(parseTourProgress(null), 0);
  });

  it("resumes at a stored step", () => {
    assert.equal(parseTourProgress("1"), 1);
    assert.equal(parseTourProgress("2"), 2);
  });

  it("treats finished as finished", () => {
    assert.equal(parseTourProgress(TOUR_DONE), TOUR_DONE);
  });

  it("never restarts the tour over a value it does not recognise", () => {
    for (const raw of ["", "abc", "-1", "1.5", String(TOUR_STEPS.length)]) {
      assert.equal(parseTourProgress(raw), TOUR_DONE, `stored ${JSON.stringify(raw)}`);
    }
  });
});

describe("firstShowableStep", () => {
  it("shows the stored step when it is on screen", () => {
    assert.equal(firstShowableStep(0, onScreen(0, 1, 2)), 0);
  });

  it("skips a step with nothing to point at on this screen", () => {
    // A thread opened on a phone hides the queue, so the tour starts at the brief.
    assert.equal(firstShowableStep(0, onScreen(1, 2)), 1);
  });

  it("waits when nothing from the stored step on is on screen", () => {
    // Back on the queue after the tour opened a thread: the brief is not here.
    assert.equal(firstShowableStep(1, onScreen(0)), null);
  });
});

describe("advanceTour", () => {
  it("moves to the next step on the same screen", () => {
    assert.deepEqual(advanceTour(0, onScreen(0, 1, 2), true), { kind: "show", step: 1 });
    assert.deepEqual(advanceTour(1, onScreen(0, 1, 2), true), { kind: "show", step: 2 });
  });

  it("opens the top thread to reach the brief from the queue", () => {
    assert.deepEqual(advanceTour(0, onScreen(0), true), { kind: "open-top-thread" });
  });

  it("ends from an empty queue rather than opening nothing", () => {
    assert.deepEqual(advanceTour(0, onScreen(0), false), { kind: "done" });
  });

  it("ends after the last step", () => {
    assert.deepEqual(advanceTour(2, onScreen(0, 1, 2), true), { kind: "done" });
  });

  it("ends at the brief when the thread has no suggested reply to point at", () => {
    assert.deepEqual(advanceTour(1, onScreen(0, 1), true), { kind: "done" });
  });
});
