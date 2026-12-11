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
