import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { RowRank } from "../src/components/row-rank";

// A queue row's rank is a dot and a word, and an AI-rated High and a
// staff-set High share both. What tells them apart is the mark beside the
// word for a sighted advisor and the spoken label for a screen reader. Read
// from the rendered HTML: the icon is the one lucide draws, the label is the
// visually hidden text.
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
