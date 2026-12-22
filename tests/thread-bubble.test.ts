import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { Bubble, type BubbleKind, bubbleKind } from "../src/components/ui/bubble";

// What is in a thread is told apart by side and colour before anyone reads a
// word of it, and the costly mistake is a note read as a sent text or a
// failed text read as a delivered one. Both are class lists, so they are read
// from the rendered HTML.
function bubble(kind: BubbleKind) {
  // Called rather than created: Bubble holds no state, and its children are a
  // required prop that createElement would want as a third argument instead.
  const html = renderToStaticMarkup(Bubble({ kind, meta: "meta line", children: "body" }));
  const [, wrapper, box] = /^<div class="([^"]*)"><div class="([^"]*)">/.exec(html) ?? [];

  return { html, wrapper: wrapper?.split(" ") ?? [], box: box?.split(" ") ?? [] };
}

describe("a message in a thread", () => {
  it("puts the customer on the left and everything staff wrote on the right", () => {
    assert.ok(bubble("inbound").wrapper.includes("items-start"));

    for (const kind of ["outbound", "note", "undelivered"] as const) {
      assert.ok(bubble(kind).wrapper.includes("items-end"), kind);
    }
  });

  it("gives only a sent text the sent colour", () => {
    assert.ok(bubble("outbound").box.includes("bg-bubble-out"));

    for (const kind of ["inbound", "note", "undelivered"] as const) {
      assert.equal(bubble(kind).box.includes("bg-bubble-out"), false, kind);
    }
  });

  it("draws a note as something that was never sent", () => {
    const { box } = bubble("note");

    assert.ok(box.includes("border-dashed"));
    assert.ok(box.includes("bg-warning-surface"));
  });

  it("draws a text that did not arrive in the critical tint", () => {
    assert.ok(bubble("undelivered").box.includes("bg-critical-surface"));
  });

  it("carries its meta line under the bubble", () => {
    assert.match(bubble("outbound").html, />body<\/div><div class="[^"]*">meta line<\/div><\/div>$/);
  });
});

describe("which bubble a message gets", () => {
  it("gives a customer's text the inbound bubble", () => {
    assert.equal(bubbleKind({ internal: false, outbound: false, undelivered: false }), "inbound");
  });

  it("gives a delivered reply the sent bubble", () => {
    assert.equal(bubbleKind({ internal: false, outbound: true, undelivered: false }), "outbound");
  });

  it("gives a reply that did not arrive the undelivered bubble, never the sent one", () => {
    assert.equal(bubbleKind({ internal: false, outbound: true, undelivered: true }), "undelivered");
  });

  it("gives a note the note bubble whatever else is set", () => {
    assert.equal(bubbleKind({ internal: true, outbound: false, undelivered: false }), "note");
    assert.equal(bubbleKind({ internal: true, outbound: true, undelivered: true }), "note");
  });
});

// The composer holds two boxes in one card, and the note box must have no
// road to a customer's phone. The composer cannot be rendered here - it
// imports the server actions - so the separation is pinned where it lives:
// the note is its own form, posted to the note action, with no Send in it.
describe("the composer's note box", () => {
  const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
  const composer = readFileSync(join(repoRoot, "src", "components", "message-composer.tsx"), "utf8");
  const noteForm = /<form hidden=\{mode !== "note"\} action=\{addInternalNote\}>([\s\S]*?)<\/form>/.exec(composer)?.[1];

  it("is a form of its own that saves a note", () => {
    assert.ok(noteForm, "message-composer.tsx no longer posts the note box to addInternalNote");
    assert.match(noteForm, /name="body"/);
    assert.match(noteForm, /name="conversationId"/);
  });

  it("has no way to send a text", () => {
    assert.doesNotMatch(noteForm ?? "", /sendMessage/);
  });

  it("keeps the reply box outside it", () => {
    assert.doesNotMatch(noteForm ?? "", /aria-label="Reply"/);
    assert.match(composer, /aria-label="Reply"/);
  });

  it("says on the form that it is never texted", () => {
    assert.match(noteForm ?? "", /Only staff see this\. It is never texted\./);
  });
});
