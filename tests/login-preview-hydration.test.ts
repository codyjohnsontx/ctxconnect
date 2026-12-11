import assert from "node:assert/strict";
import { describe, it } from "node:test";

// The login preview's server HTML is rendered with no reduced-motion setting,
// so it shows the queue as the ranks first stand. A browser that asks for
// less motion already knows it on the hydration render, and if that render
// drew a different list React would throw the server HTML away and rebuild
// the sign-in page. Motion reads the setting from `window` when it loads, so
// the browser is stood up before anything imports it, and it asks for less
// motion in both the forms asked: Motion's own query and the product's.
Object.assign(globalThis, {
  window: {
    addEventListener() {},
    removeEventListener() {},
    matchMedia: (query: string) => ({
      matches: query.startsWith("(prefers-reduced-motion"),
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

/** The markup of each `<li>` in server-rendered HTML, in order. */
function rowMarkup(html: string) {
  return [...html.matchAll(/<li\b[^>]*>([\s\S]*?)<\/li>/g)].map((match) => match[1]);
}

describe("the login preview's height", () => {
  // The sign-in form sits just under the preview in a column centred on the
  // screen, so any growth in the preview moves the form under the visitor's
  // cursor. A brief landing must fill a line the row already holds rather
  // than add one, so every row holds that line from the first paint, whether
  // or not its brief has landed yet.
  it("holds a line for the brief on every row, briefed or not", async () => {
    const { createElement } = await import("react");
    const { renderToString } = await import("react-dom/server");
    const { InboxPreview } = await import("../src/components/inbox-preview");
    const { previewQueueAfter } = await import("../src/lib/login-preview");

    const queue = previewQueueAfter(0);
    assert.ok(
      queue.some((row) => row.brief !== null) && queue.some((row) => row.brief === null),
      "the first paint must mix briefed and unbriefed rows for this test to tell them apart",
    );

    const rows = rowMarkup(renderToString(createElement(InboxPreview)));

    assert.equal(rows.length, queue.length);
    rows.forEach((row, index) => {
      assert.equal(
        row.match(/\sdata-reserved-line(?=[\s=>])/g)?.length ?? 0,
        1,
        `${queue[index].name}'s row does not hold one line for its brief`,
      );
    });
  });
});
