import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { mayReplace, writtenBefore } from "../src/lib/brief-recency";

// The brief on show may only move forward in time. Two things can hand the
// panel an older brief: a generation answer arriving after a pass saved a
// newer one, and a server render from a refresh that started before a
// generation finished. Both are decided here.

const earlier = { id: "a", createdAt: "2026-12-11T09:00:00.000Z" };
const later = { id: "b", createdAt: "2026-12-11T09:05:00.000Z" };
const undated = { id: "c" };

describe("writtenBefore", () => {
  it("says an older server brief was written before the one on show", () => {
    assert.equal(writtenBefore(earlier, later), true);
    assert.equal(writtenBefore(later, earlier), false);
  });

  it("does not call a brief older when either time is unknown, or nothing is on show", () => {
    assert.equal(writtenBefore(undated, later), false);
    assert.equal(writtenBefore(earlier, undated), false);
    assert.equal(writtenBefore(earlier, null), false);
  });

  it("reads a Date the same as its ISO string", () => {
    assert.equal(writtenBefore({ id: "a", createdAt: new Date(earlier.createdAt) }, later), true);
  });
});

describe("mayReplace", () => {
  it("keeps a newer brief over a late generation answer", () => {
    assert.equal(mayReplace(earlier, later, earlier.id), false);
  });

  it("lets a newer answer, or the same brief again, take the place", () => {
    assert.equal(mayReplace(later, earlier, earlier.id), true);
    assert.equal(mayReplace(later, later, null), true);
    assert.equal(mayReplace(later, null, null), true);
  });

  it("falls back to the brief the request was made from when a time is missing", () => {
    assert.equal(mayReplace(undated, earlier, earlier.id), true);
    assert.equal(mayReplace(undated, earlier, "someone-else"), false);
  });
});
