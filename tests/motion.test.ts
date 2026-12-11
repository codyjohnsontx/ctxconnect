import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import {
  PREVIEW_ROWS,
  PREVIEW_STEPS,
  previewQueueAfter,
} from "../src/lib/login-preview";
import {
  CONFIRMATION_MS,
  ENTER_SECONDS,
  LINE_STAGGER_SECONDS,
  REORDER_SECONDS,
  briefLines,
  transitionFor,
} from "../src/lib/motion";

// Motion in Attend is short, purposeful, and off for anyone who asked for
// less. The numbers and the reduced-motion answer live in one module; these
// pin that module and scan for the two ways a component could step around it.

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

function read(...segments: string[]) {
  return readFileSync(join(repoRoot, ...segments), "utf8");
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);

    if (entry.isDirectory()) {
      return entry.name === "generated" ? [] : sourceFiles(path);
    }

    return /\.(ts|tsx)$/.test(entry.name) ? [path] : [];
  });
}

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

describe("every animation respects reduced motion", () => {
  const components = sourceFiles(join(repoRoot, "src", "components"));
  const animating = components.filter((path) => /from "motion\/react"/.test(readFileSync(path, "utf8")));

  it("has something to check", () => {
    assert.ok(animating.length >= 4, "expected the queue, the brief, the bubbles and the preview to animate");
  });

  it("hands every Motion transition through transitionFor with the reduced-motion answer", () => {
    // A component that writes `transition={{ duration: 0.3 }}` by hand has
    // stepped around the one rule that turns motion off.
    for (const path of animating) {
      const source = readFileSync(path, "utf8");

      if (!/<motion\./.test(source)) {
        continue;
      }

      assert.doesNotMatch(source, /transition=\{\{/, `${path} sets a transition by hand`);
      assert.match(source, /useReducedMotion\(\)/, `${path} animates without asking about reduced motion`);
      assert.match(source, /transitionFor\(/, `${path} animates without transitionFor`);
    }
  });

  it("wraps the app in one MotionConfig that honours the system setting", () => {
    assert.match(read("src", "components", "motion-provider.tsx"), /reducedMotion="user"/);
    assert.match(read("src", "app", "layout.tsx"), /<MotionProvider>/);
  });

  it("collapses every CSS transition and animation under the same setting", () => {
    const css = read("src", "app", "globals.css");
    const rule = /@media \(prefers-reduced-motion: reduce\) \{[\s\S]*?\}\s*\}/.exec(css)?.[0];

    assert.ok(rule, "globals.css has no reduced-motion rule");
    assert.match(rule, /animation-duration: 0\.01ms !important/);
    assert.match(rule, /transition-duration: 0\.01ms !important/);
  });

  it("loops only on the login page", () => {
    // setInterval is how something keeps moving on its own. The inbox preview
    // is the pitch and nobody works under it; nothing a staff member uses all
    // day may do the same.
    for (const path of components) {
      if (path.endsWith("inbox-preview.tsx")) {
        continue;
      }

      assert.doesNotMatch(readFileSync(path, "utf8"), /setInterval\(/, `${path} loops`);
    }
  });
});

describe("the theme", () => {
  it("starts light when the browser has chosen nothing", () => {
    // The root script runs before first paint. It reads the stored choice and
    // nothing else: no system preference, so the first screen a visitor sees is
    // the one the pitch was designed on.
    const layout = read("src", "app", "layout.tsx");

    assert.match(layout, /localStorage\.getItem\("ctx-theme"\)==="dark"/);
    assert.doesNotMatch(layout, /prefers-color-scheme/);
  });

  it("is chosen on the login page and on Settings, and nowhere else inside the app", () => {
    const uses = sourceFiles(join(repoRoot, "src")).filter(
      (path) => !path.endsWith("theme-toggle.tsx") && /<ThemeToggle/.test(readFileSync(path, "utf8")),
    );

    assert.deepEqual(
      uses.map((path) => path.slice(repoRoot.length + 1)).sort(),
      ["src/app/(app)/settings/page.tsx", "src/app/(auth)/login/page.tsx"],
    );
  });
});
