import assert from "node:assert/strict";
import { describe, it } from "node:test";

// The login preview's server HTML is rendered with no reduced-motion setting,
// so it shows the queue as the ranks first stand. A browser that asks for
// less motion already knows it on the hydration render, and if that render
// drew a different list React would throw the server HTML away and rebuild
// the sign-in page. Motion reads the setting from `window` when it loads, so
// the browser is stood up before anything imports it.
Object.assign(globalThis, {
  window: {
    addEventListener() {},
    removeEventListener() {},
    matchMedia: (query: string) => ({
      matches: query === "(prefers-reduced-motion)",
      media: query,
      addEventListener() {},
      removeEventListener() {},
    }),
  },
});

function rowNames(html: string) {
  return [...html.matchAll(/<span class="truncate text-300 font-semibold">([^<]+)<\/span>/g)].map(
    (match) => match[1],
  );
}

describe("the login preview under reduced motion", () => {
  it("hydrates onto the list the server sent, not the fully ranked one", async () => {
    const { createElement } = await import("react");
    const { renderToString } = await import("react-dom/server");
    const { InboxPreview } = await import("../src/components/inbox-preview");
    const { PREVIEW_STEPS, previewQueueAfter } = await import("../src/lib/login-preview");

    const names = rowNames(renderToString(createElement(InboxPreview)));
    const firstOrder = previewQueueAfter(0).map((row) => row.name);

    assert.notDeepEqual(
      previewQueueAfter(PREVIEW_STEPS.length).map((row) => row.name),
      firstOrder,
      "the ranked list must differ for this test to tell them apart",
    );
    assert.deepEqual(names, firstOrder);
  });
});

/** How many elements sit directly inside each `<li>` of server-rendered HTML. */
function lineCountPerRow(html: string) {
  const counts: number[] = [];
  const open: { tag: string; row: number | null }[] = [];

  for (const [, closing, tag, selfClosing] of html.matchAll(/<(\/?)([a-zA-Z][\w-]*)[^>]*?(\/?)>/g)) {
    if (closing) {
      open.pop();
      continue;
    }

    const parent = open.at(-1);
    if (parent?.tag === "li" && parent.row !== null) {
      counts[parent.row] += 1;
    }

    if (selfClosing) {
      continue;
    }

    if (tag === "li") {
      counts.push(0);
      open.push({ tag, row: counts.length - 1 });
    } else {
      open.push({ tag, row: null });
    }
  }

  return counts;
}

describe("the login preview's height", () => {
  // The sign-in form sits just under the preview in a column centred on the
  // screen, so any growth in the preview moves the form under the visitor's
  // cursor. A brief landing must fill a line the row already lays out rather
  // than add one: the server's first paint has a brief on one row only, and
  // every row must still lay out the same lines.
  it("lays out the same lines on a row with a brief as on one without", async () => {
    const { createElement } = await import("react");
    const { renderToString } = await import("react-dom/server");
    const { InboxPreview } = await import("../src/components/inbox-preview");
    const { previewQueueAfter } = await import("../src/lib/login-preview");

    const briefed = previewQueueAfter(0).map((row) => row.brief !== null);
    assert.ok(
      briefed.includes(true) && briefed.includes(false),
      "the first paint must mix briefed and unbriefed rows for this test to tell them apart",
    );

    const html = renderToString(createElement(InboxPreview));
    const counts = lineCountPerRow(html);

    assert.equal(counts.length, briefed.length);
    assert.equal(new Set(counts).size, 1, `rows lay out different lines: ${counts.join(", ")}`);
  });

  it("reserves the brief's line on every row, not only an equal number of elements", async () => {
    // Equal counts alone would still pass if the reserving placeholder were
    // removed and every row simply had one element fewer; the line that holds
    // the height has to be there on each row.
    const { createElement } = await import("react");
    const { renderToString } = await import("react-dom/server");
    const { InboxPreview } = await import("../src/components/inbox-preview");
    const { previewQueueAfter } = await import("../src/lib/login-preview");

    const html = renderToString(createElement(InboxPreview));
    const reservedLines = html.match(/<span class="invisible col-start-1 row-start-1">/g) ?? [];

    assert.equal(reservedLines.length, previewQueueAfter(0).length);
  });
});
