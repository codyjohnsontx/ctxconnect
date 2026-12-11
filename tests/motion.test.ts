import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { runInNewContext } from "node:vm";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { BriefLines, BriefText } from "../src/components/brief-text";
import { MessageBubble } from "../src/components/message-bubble";
import {
  PREVIEW_ROWS,
  PREVIEW_STEPS,
  previewQueueAfter,
} from "../src/lib/login-preview";
import {
  BRIEF_SECONDS,
  CONFIRMATION_MS,
  ENTER_SECONDS,
  LINE_STAGGER_SECONDS,
  REORDER_SECONDS,
  briefLineDelay,
  briefLines,
  transitionFor,
} from "../src/lib/motion";
import {
  REDUCED_MOTION_QUERY,
  readsReducedMotion,
  subscribeReducedMotion,
} from "../src/components/use-prefers-reduced-motion";
import { themeBootScript } from "../src/lib/theme";

// Motion in Attend is short, purposeful, and off for anyone who asked for
// less. The numbers and the reduced-motion answer live in one module; these
// pin that module.

describe("transitionFor", () => {
  it("moves for the time asked, after the delay asked", () => {
    assert.deepEqual(transitionFor(false, REORDER_SECONDS, 0.1), {
      duration: REORDER_SECONDS,
      delay: 0.1,
      ease: [0.22, 1, 0.36, 1],
    });
  });

  it("does not move at all under reduced motion", () => {
    const transition = transitionFor(true, ENTER_SECONDS, 0.5);

    assert.equal(transition.duration, 0);
    assert.equal(transition.delay, 0);
  });

  it("keeps every movement short", () => {
    // A row sliding into place is about a quarter of a second; a line of the
    // brief lands in under one.
    assert.equal(REORDER_SECONDS, 0.25);
    assert.ok(ENTER_SECONDS <= 0.25);
    assert.ok(LINE_STAGGER_SECONDS <= 0.1);
    assert.ok(CONFIRMATION_MS <= 2000);
    assert.ok(BRIEF_SECONDS <= 2);
  });
});

describe("briefLineDelay", () => {
  // The brief writes itself in one line after the next, and the whole of it
  // has landed within BRIEF_SECONDS: that is the promise, so a long brief
  // packs its lines closer rather than keeping the advisor waiting on it.
  it("keeps the full stagger for a brief the budget holds", () => {
    assert.deepEqual(
      [0, 1, 2].map((line) => briefLineDelay(line, 3)),
      [0, LINE_STAGGER_SECONDS, 2 * LINE_STAGGER_SECONDS],
    );
  });

  it("lands every line of a fifty-line brief within the budget, in order", () => {
    const lines = 50;
    const delays = Array.from({ length: lines }, (_, line) => briefLineDelay(line, lines));

    assert.ok(delays[lines - 1] + ENTER_SECONDS <= BRIEF_SECONDS, `last line lands at ${delays[lines - 1] + ENTER_SECONDS}s`);
    assert.ok(lines * LINE_STAGGER_SECONDS > BRIEF_SECONDS, "the unpacked stagger must overrun for this test to mean anything");
    for (let line = 1; line < lines; line += 1) {
      assert.ok(delays[line] > delays[line - 1], `line ${line} does not follow line ${line - 1}`);
    }
  });

  it("starts a single line, and the first of any brief, at once", () => {
    assert.equal(briefLineDelay(0, 1), 0);
    assert.equal(briefLineDelay(0, 50), 0);
  });
});

describe("a brief's text", () => {
  const text = "Ninth day on an unpaid claim. She asked for the manager. Call her today.";

  it("starts every line hidden and waiting its turn while it writes itself in", () => {
    const html = renderToStaticMarkup(createElement(BriefLines, { text }));
    const opacities = [...html.matchAll(/opacity:\s*([\d.]+)/g)].map((match) => Number(match[1]));

    assert.equal(opacities.length, 3, html);
    // Motion writes a hidden start as 0.001 rather than 0.
    assert.ok(opacities.every((opacity) => opacity < 0.01), `lines start at opacity ${opacities.join(", ")}`);
  });

  it("is printed whole, nothing waiting, when it is not new", () => {
    assert.equal(renderToStaticMarkup(createElement(BriefText, { text, arriving: false })), text);
  });
});

describe("the reduced-motion answer", () => {
  // A visitor who turns reduced motion on with the page open must get it on
  // the page they are looking at, so the answer is read from the live media
  // query and re-read when it changes.
  function browserPreferring(matches: boolean) {
    const listeners = new Set<() => void>();
    const list = {
      matches,
      media: REDUCED_MOTION_QUERY,
      addEventListener(type: string, listener: () => void) {
        assert.equal(type, "change");
        listeners.add(listener);
      },
      removeEventListener(_type: string, listener: () => void) {
        listeners.delete(listener);
      },
    };
    const queries: string[] = [];
    Object.assign(globalThis, {
      window: {
        matchMedia(query: string) {
          queries.push(query);
          return list;
        },
      },
    });

    return {
      queries,
      listeners,
      flip() {
        list.matches = !list.matches;
        for (const listener of listeners) listener();
      },
    };
  }

  it("follows the setting while the page is open", () => {
    const browser = browserPreferring(false);
    let notified = 0;
    const unsubscribe = subscribeReducedMotion(() => {
      notified += 1;
    });

    assert.equal(readsReducedMotion(), false);
    browser.flip();
    assert.equal(notified, 1);
    assert.equal(readsReducedMotion(), true);
    assert.ok(browser.queries.every((query) => query === "(prefers-reduced-motion: reduce)"));

    unsubscribe();
    assert.equal(browser.listeners.size, 0);
    Reflect.deleteProperty(globalThis, "window");
  });

  it("answers no motion is asked for where there is no browser", () => {
    Reflect.deleteProperty(globalThis, "window");
    assert.equal(readsReducedMotion(), false);
    assert.doesNotThrow(() => subscribeReducedMotion(() => {})());
  });
});

describe("briefLines", () => {
  it("writes a brief in one sentence at a time", () => {
    assert.deepEqual(briefLines("Ninth day on an unpaid claim. She asked for the manager. Call her today."), [
      "Ninth day on an unpaid claim.",
      "She asked for the manager.",
      "Call her today.",
    ]);
  });

  it("keeps the model's own line breaks", () => {
    assert.deepEqual(briefLines("Hi Renee,\nI have escalated your claim.\n\nI will call before 4pm."), [
      "Hi Renee,",
      "I have escalated your claim.",
      "I will call before 4pm.",
    ]);
  });

  it("leaves a single sentence whole", () => {
    assert.deepEqual(briefLines("No customer reply recommended."), ["No customer reply recommended."]);
  });
});

describe("the login preview", () => {
  it("starts with the queue as the ranks already stand", () => {
    assert.deepEqual(
      previewQueueAfter(0).map((row) => row.id),
      ["ortega", "patel", "whitlock", "delaney"],
    );
  });

  it("moves a row to the top when an urgent brief lands on it", () => {
    const [top] = previewQueueAfter(1);

    assert.equal(top.id, PREVIEW_STEPS[0].rowId);
    assert.equal(top.priority, "urgent");
    assert.equal(top.brief, PREVIEW_STEPS[0].brief);
  });

  it("never moves a row nothing landed on", () => {
    // Ties keep their earlier order: after the first brief the other four are
    // in the order they started in.
    const after = previewQueueAfter(1).filter((row) => row.id !== PREVIEW_STEPS[0].rowId);

    assert.deepEqual(
      after.map((row) => row.id),
      PREVIEW_ROWS.filter((row) => row.id !== PREVIEW_STEPS[0].rowId).map((row) => row.id),
    );
  });

  it("returns to the plain queue after the last brief, so the loop reads from the start", () => {
    assert.deepEqual(previewQueueAfter(PREVIEW_STEPS.length + 1), previewQueueAfter(0));
  });

  it("only ever briefs rows that exist", () => {
    for (const step of PREVIEW_STEPS) {
      assert.ok(PREVIEW_ROWS.some((row) => row.id === step.rowId), step.rowId);
    }
  });
});

describe("a thread in the server's first paint", () => {
  // A hard load of /inbox/<id> is server HTML the browser shows before any
  // script runs. A bubble that starts transparent there is a blank thread for
  // as long as the bundle takes on a slow phone.
  it("is visible before the page hydrates", () => {
    const html = renderToStaticMarkup(
      createElement(
        MessageBubble,
        { fromEnd: 0 } as Parameters<typeof MessageBubble>[0],
        "Fork seal is weeping again.",
      ),
    );

    assert.match(html, /Fork seal is weeping again\./);
    const opacities = [...html.matchAll(/opacity:\s*([\d.]+)/g)].map((match) => Number(match[1]));
    assert.ok(
      opacities.every((opacity) => opacity === 1),
      `server HTML starts the bubble at opacity ${opacities.join(", ")}`,
    );
  });
});

describe("the theme", () => {
  // The script the root layout runs before first paint, run against a page
  // whose system asks for dark, so following the system would show here.
  function firstPaint(stored: string | null | Error) {
    const classes = new Set<string>();
    const consulted: string[] = [];

    runInNewContext(themeBootScript, {
      document: {
        documentElement: {
          classList: {
            toggle(name: string, force: boolean) {
              if (force) {
                classes.add(name);
              } else {
                classes.delete(name);
              }
            },
          },
        },
      },
      localStorage: {
        getItem(key: string) {
          consulted.push(key);

          if (stored instanceof Error) {
            throw stored;
          }

          return stored;
        },
      },
      matchMedia(query: string) {
        consulted.push(query);
        return { matches: true, media: query };
      },
    });

    return { dark: classes.has("dark"), consulted };
  }

  it("starts light when the browser has chosen nothing, whatever the system prefers", () => {
    assert.deepEqual(firstPaint(null), { dark: false, consulted: ["ctx-theme"] });
  });

  it("starts dark only when dark was chosen", () => {
    assert.equal(firstPaint("dark").dark, true);
    assert.equal(firstPaint("light").dark, false);
    assert.equal(firstPaint("system").dark, false);
  });

  it("starts light when the browser refuses storage", () => {
    assert.equal(firstPaint(new Error("SecurityError")).dark, false);
  });
});
