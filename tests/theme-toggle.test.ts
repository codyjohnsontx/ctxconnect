import assert from "node:assert/strict";
import { describe, it } from "node:test";

// A theme chosen in one tab is saved to storage, and every other tab of the
// browser hears about it as a `storage` event. The page in those tabs has to
// follow the saved choice, not only the control, or the two disagree until a
// reload. The browser is stood up before the component is imported, because
// the module reads `window` when it loads.
type Listener = (event: { key: string | null; newValue: string | null }) => void;

function browser(initial: string | null) {
  let stored = initial;
  const listeners = new Map<string, Set<Listener>>();
  const classes = new Set<string>();
  Object.assign(globalThis, {
    window: {
      localStorage: {
        getItem: (key: string) => (key === "ctx-theme" ? stored : null),
        setItem() {},
      },
      addEventListener(type: string, listener: Listener) {
        listeners.set(type, (listeners.get(type) ?? new Set()).add(listener));
      },
      removeEventListener(type: string, listener: Listener) {
        listeners.get(type)?.delete(listener);
      },
    },
    document: {
      documentElement: {
        classList: {
          toggle(name: string, force: boolean) {
            if (force) classes.add(name);
            else classes.delete(name);
          },
          contains: (name: string) => classes.has(name),
        },
      },
    },
  });

  return {
    classes,
    listeners,
    /** Another tab wrote storage: the saved value changes, then this tab hears of it. */
    storageChanged(key: string | null, newValue: string | null) {
      if (key === null || key === "ctx-theme") stored = newValue;
      for (const listener of listeners.get("storage") ?? []) listener({ key, newValue });
    },
  };
}

describe("the theme, when another tab changes it", () => {
  it("switches this page to the saved theme and tells the control", async () => {
    const tab = browser("light");
    const { subscribeTheme, getClientTheme } = await import("../src/components/theme-toggle");
    let told = 0;
    const unsubscribe = subscribeTheme(() => {
      told += 1;
    });

    tab.storageChanged("ctx-theme", "dark");

    assert.equal(told, 1);
    assert.ok(tab.classes.has("dark"), "the page did not switch to dark");
    assert.equal(getClientTheme(), "dark");

    unsubscribe();
    assert.equal(tab.listeners.get("storage")?.size ?? 0, 0);
    assert.equal(tab.listeners.get("ctx-theme-change")?.size ?? 0, 0);
  });

  it("leaves the page alone when another key changes", async () => {
    const tab = browser("light");
    const { subscribeTheme } = await import("../src/components/theme-toggle");
    tab.classes.add("dark");
    const unsubscribe = subscribeTheme(() => {});

    tab.storageChanged("attend-tour", "done");

    assert.ok(tab.classes.has("dark"), "an unrelated key changed the theme");
    unsubscribe();
  });

  it("applies what storage holds now, not what the event carried", async () => {
    // Two writes raced: the event for the first arrives after the second was
    // saved. The page has to end on the saved theme, not the event's.
    const tab = browser("light");
    const { subscribeTheme } = await import("../src/components/theme-toggle");
    const unsubscribe = subscribeTheme(() => {});

    tab.storageChanged("ctx-theme", "light");
    for (const listener of tab.listeners.get("storage") ?? []) listener({ key: "ctx-theme", newValue: "dark" });

    assert.ok(!tab.classes.has("dark"), "the page took the event's stale value over storage");
    unsubscribe();
  });

  it("follows storage being cleared back to light", async () => {
    const tab = browser(null);
    const { subscribeTheme } = await import("../src/components/theme-toggle");
    tab.classes.add("dark");
    const unsubscribe = subscribeTheme(() => {});

    tab.storageChanged(null, null);

    assert.ok(!tab.classes.has("dark"), "a cleared storage left the page dark");
    unsubscribe();
  });
});
