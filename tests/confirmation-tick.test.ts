import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Children, createElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { TickButtonLabel } from "../src/components/confirmation-tick";

// Accept and Copy reply sit in a wrapping row with Use note and Dismiss after
// them. "Copied" is narrower than "Copy reply" and "Accepted" wider than
// "Accept", so a button that swapped one label for the other changed width
// for the length of the tick, and the next button moved (or jumped a row)
// just as she reached for it. The button has to keep one width throughout:
// both labels are always laid out in the same grid cell, and only the one
// not showing is hidden. A label that is unmounted instead of hidden no
// longer holds its width, and fails here.

type Cell = ReactElement<{ className?: string; children?: ReactNode }>;

function cellsOf(ticking: boolean) {
  const root = TickButtonLabel({
    ticking,
    tickLabel: "Copied",
    children: ["Copy reply"],
  }) as ReactElement<{ className?: string; children?: ReactNode }>;
  const cells = Children.toArray(root.props.children) as Cell[];

  return {
    rootClasses: (root.props.className ?? "").split(/\s+/),
    cells: cells.map((cell) => ({
      classes: (cell.props.className ?? "").split(/\s+/),
      text: renderToStaticMarkup(createElement("span", null, cell)).replace(/<[^>]+>/g, ""),
    })),
  };
}

describe("a button label that swaps to a tick", () => {
  for (const ticking of [false, true]) {
    it(`lays out both labels in one cell ${ticking ? "while the tick shows" : "at rest"}`, () => {
      const { rootClasses, cells } = cellsOf(ticking);

      assert.ok(rootClasses.includes("grid"));
      assert.deepEqual(cells.map((cell) => cell.text).sort(), ["Copied", "Copy reply"]);
      for (const cell of cells) {
        assert.ok(
          cell.classes.includes("col-start-1") && cell.classes.includes("row-start-1"),
          `"${cell.text}" is not stacked in the shared cell`,
        );
      }

      const shown = cells.filter((cell) => !cell.classes.includes("invisible")).map((cell) => cell.text);
      assert.deepEqual(shown, [ticking ? "Copied" : "Copy reply"]);
    });
  }
});
