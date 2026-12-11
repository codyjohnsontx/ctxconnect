import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  TOUR_DONE,
  TOUR_STEPS,
  TOUR_STORAGE_KEY,
  type TourStorage,
  advanceTour,
  createTourProgressStore,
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

/** A stand-in for `localStorage`, backed by a map, whose calls can be made to throw. */
function fakeStorage({ readFails = false, writeFails = false } = {}) {
  const values = new Map<string, string>();
  const storage: TourStorage = {
    getItem(key) {
      if (readFails) {
        throw new Error("SecurityError: storage is disabled");
      }
      return values.get(key) ?? null;
    },
    setItem(key, value) {
      if (writeFails) {
        throw new Error("QuotaExceededError: storage is full");
      }
      values.set(key, value);
    },
  };

  return { storage: () => storage, values };
}

describe("createTourProgressStore", () => {
  it("starts a first visit at the first step and remembers progress across a reload", () => {
    const { storage, values } = fakeStorage();
    const store = createTourProgressStore(storage);

    assert.equal(store.read(), 0);
    store.write(1);
    assert.equal(values.get(TOUR_STORAGE_KEY), "1");

    // A new page load is a new store over the same storage.
    assert.equal(createTourProgressStore(storage).read(), 1);
  });

  it("still closes the tour when storage refuses the write", () => {
    // Storage that is full throws on setItem but still reads fine, so a store
    // that only re-read storage would keep showing the tour after Skip.
    const { storage } = fakeStorage({ writeFails: true });
    const store = createTourProgressStore(storage);

    assert.equal(store.read(), 0);
    store.write(TOUR_DONE);
    assert.equal(store.read(), TOUR_DONE);
  });

  it("still advances when storage refuses the write", () => {
    const { storage } = fakeStorage({ writeFails: true });
    const store = createTourProgressStore(storage);

    store.write(2);
    assert.equal(store.read(), 2);
  });

  it("tells subscribers about every write, including one storage refused", () => {
    const { storage } = fakeStorage({ writeFails: true });
    const store = createTourProgressStore(storage);
    let calls = 0;
    const unsubscribe = store.subscribe(() => {
      calls += 1;
    });

    store.write(1);
    store.write(TOUR_DONE);
    unsubscribe();
    store.write(0);

    assert.equal(calls, 2);
  });

  it("never shows the tour when storage cannot be read at all", () => {
    const { storage } = fakeStorage({ readFails: true });

    assert.equal(createTourProgressStore(storage).read(), TOUR_DONE);
  });

  it("sees another tab finish the tour without being told", () => {
    // The page store outlives the component that listens for storage events,
    // so a tab that was elsewhere when the other one finished never hears it.
    const { storage, values } = fakeStorage();
    const store = createTourProgressStore(storage);

    store.write(1);
    values.set(TOUR_STORAGE_KEY, TOUR_DONE);
    assert.equal(store.read(), TOUR_DONE);
  });

  it("keeps a refused write until refreshed, then reads storage again", () => {
    const writes = { fail: true };
    const values = new Map<string, string>();
    const store = createTourProgressStore(() => ({
      getItem: (key) => values.get(key) ?? null,
      setItem: (key, value) => {
        if (writes.fail) {
          throw new Error("QuotaExceededError: storage is full");
        }
        values.set(key, value);
      },
    }));

    store.write(2);
    values.set(TOUR_STORAGE_KEY, "1");
    assert.equal(store.read(), 2, "the refused write stands in for storage");

    store.refresh();
    assert.equal(store.read(), 1);

    // A write storage accepts drops the stand-in.
    store.write(2);
    writes.fail = false;
    store.write(TOUR_DONE);
    values.set(TOUR_STORAGE_KEY, "0");
    assert.equal(store.read(), 0);
  });
});
