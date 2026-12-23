import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { RankChip, RowRank } from "../src/components/row-rank";

// A queue row's rank is a coloured word, and an AI-rated High and a
// staff-set High share both the word and the colour. What tells them apart is
// the mark beside the word for a sighted advisor and the spoken label for a
// screen reader. Read from the rendered HTML: the icon is the one lucide
// draws, the label is the visually hidden text.
function rank(props: Parameters<typeof RowRank>[0]) {
  const html = renderToStaticMarkup(createElement(RowRank, props));

  return {
    sparkle: html.includes("lucide-sparkles"),
    triangle: html.includes("lucide-triangle-alert"),
    spoken: /<span class="sr-only">([^<]*)<\/span>/.exec(html)?.[1],
  };
}

describe("a queue row's rank", () => {
  it("marks the AI's rank with a sparkle and says it is the AI's", () => {
    assert.deepEqual(rank({ level: "HIGH", by: "ai" }), {
      sparkle: true,
      triangle: false,
      spoken: "AI rated High",
    });
  });

  it("says when the AI's rank comes from an earlier brief", () => {
    assert.equal(rank({ level: "URGENT", by: "ai", earlier: true }).spoken, "AI rated Urgent, earlier brief");
  });

  it("marks a High or Urgent that staff set with a triangle and says it is staff's", () => {
    assert.deepEqual(rank({ level: "HIGH", by: "staff" }), {
      sparkle: false,
      triangle: true,
      spoken: "Staff priority High",
    });
    assert.equal(rank({ level: "URGENT", by: "staff" }).triangle, true);
  });

  it("leaves an ordinary staff rank unmarked", () => {
    for (const level of ["NORMAL", "LOW"] as const) {
      const { sparkle, triangle, spoken } = rank({ level, by: "staff" });

      assert.equal(sparkle || triangle, false, level);
      assert.match(spoken ?? "", /^Staff priority /);
    }
  });
});

// The colour a rank is drawn in, read off the utility the word or the chip
// carries: `text-critical` on the word, `bg-critical-surface` on the chip.
function tones(props: Parameters<typeof RowRank>[0]) {
  const word = renderToStaticMarkup(createElement(RowRank, props));
  const chip = renderToStaticMarkup(createElement(RankChip, { position: 1, rank: props }));

  return {
    word: /text-(critical|warning|info|success|text-muted)\b/.exec(word)?.[1],
    chip: /text-(critical|warning|info|success|text-muted)\b/.exec(chip)?.[1],
  };
}

describe("a queue row's colour", () => {
  it("gives the word and the numbered chip the same tone", () => {
    assert.deepEqual(tones({ level: "URGENT", by: "ai" }), { word: "critical", chip: "critical" });
    assert.deepEqual(tones({ level: "HIGH", by: "staff" }), { word: "warning", chip: "warning" });
    assert.deepEqual(tones({ level: "NORMAL", by: "ai" }), { word: "info", chip: "info" });
  });

  it("drains the colour from a rank that came from an earlier brief", () => {
    // An Urgent the AI gave before the customer wrote again is no longer a
    // claim about the thread, so it must not be the reddest thing in the queue.
    assert.deepEqual(tones({ level: "URGENT", by: "ai", earlier: true }), { word: "text-muted", chip: "text-muted" });
  });

  it("keeps an ordinary staff rank quiet", () => {
    assert.deepEqual(tones({ level: "NORMAL", by: "staff" }), { word: "text-muted", chip: "text-muted" });
  });
});

describe("a queue row's number", () => {
  it("shows the position and says what the number is", () => {
    const html = renderToStaticMarkup(createElement(RankChip, { position: 3, rank: { level: "HIGH", by: "ai" } }));

    assert.match(html, /<span aria-hidden="true">3<\/span>/);
    assert.match(html, /<span class="sr-only">Number 3 in the queue\.<\/span>/);
  });
});
