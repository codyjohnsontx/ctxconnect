"use client";

import { Moon, Sun } from "lucide-react";
import { useSyncExternalStore } from "react";
import { cn } from "@/lib/utils";

type Theme = "light" | "dark";

const themeChangeEvent = "ctx-theme-change";

/**
 * The choice made in this visit when storage refused to keep it. Storage is
 * the source of truth while it works; once a write fails, what is on the page
 * is this value and the control has to say so rather than report whatever
 * storage still holds from before.
 */
let unsavedChoice: Theme | null = null;

/**
 * The theme this browser chose. Nothing chosen is light: the product starts
 * light on the login page by decision, and the system's own preference is not
 * consulted, so the first screen a visitor sees is the one the pitch was
 * designed on. The key is a retained identifier (see tests/product-name.test.ts).
 */
export function getClientTheme(): Theme {
  if (typeof window === "undefined") {
    return "light";
  }

  if (unsavedChoice) {
    return unsavedChoice;
  }

  return readSavedTheme() ?? (document.documentElement.classList.contains("dark") ? "dark" : "light");
}

/** The theme this browser has saved, or null when it has saved none or refuses to say. */
function readSavedTheme(): Theme | null {
  try {
    const storedTheme = window.localStorage.getItem("ctx-theme");

    if (storedTheme === "dark" || storedTheme === "light") {
      return storedTheme;
    }
  } catch {
    // Storage refused: the page is whatever the root script could set.
  }

  return null;
}

/**
 * Follows the theme as it changes: a choice made on this page, and one made
 * in another tab of the same browser, which arrives as a `storage` event. The
 * page here follows the saved choice too, not only the control, or the two
 * would disagree until a reload. Exported for its test.
 */
export function subscribeTheme(callback: () => void) {
  const onStorage = (event: StorageEvent) => {
    // Storage is read as it stands when the event is handled rather than from
    // the event, which carries the value of the write that raised it: this
    // tab may have saved a newer choice in between. Nothing saved, including
    // a cleared storage (no key), is light, as the boot script reads it. A
    // choice this page could not save still stands over either, as the
    // control's own rule has it.
    if (event.key === null || event.key === "ctx-theme") {
      const next: Theme = unsavedChoice ?? readSavedTheme() ?? "light";
      document.documentElement.classList.toggle("dark", next === "dark");
    }

    callback();
  };

  window.addEventListener(themeChangeEvent, callback);
  window.addEventListener("storage", onStorage);

  return () => {
    window.removeEventListener(themeChangeEvent, callback);
    window.removeEventListener("storage", onStorage);
  };
}

function applyTheme(nextTheme: Theme) {
  try {
    window.localStorage.setItem("ctx-theme", nextTheme);
    unsavedChoice = null;
  } catch {
    // A browser that refuses storage still gets the theme for this visit,
    // and the control keeps saying which one it is.
    unsavedChoice = nextTheme;
  }

  document.documentElement.classList.toggle("dark", nextTheme === "dark");
  window.dispatchEvent(new Event(themeChangeEvent));
}

const choices: Array<{ value: Theme; label: string; icon: typeof Sun }> = [
  { value: "light", label: "Light", icon: Sun },
  { value: "dark", label: "Dark", icon: Moon },
];

/**
 * Light or Dark, as one segmented control. It lives in two places only: at the
 * top of the login page, and under Appearance on the Settings page once
 * signed in - out of the way of a shift, and findable when wanted.
 */
export function ThemeToggle({ className }: { className?: string }) {
  const theme = useSyncExternalStore(subscribeTheme, getClientTheme, () => "light");

  return (
    <div
      role="group"
      aria-label="Theme"
      className={cn("inline-flex rounded-md border border-border bg-surface-raised p-0.5", className)}
    >
      {choices.map(({ value, label, icon: Icon }) => {
        const selected = theme === value;

        return (
          <button
            key={value}
            type="button"
            aria-pressed={selected}
            onClick={() => applyTheme(value)}
            className={cn(
              "inline-flex h-7 items-center gap-1 rounded-sm px-2 transition-colors focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-focus-ring",
              selected ? "bg-surface text-text shadow-low" : "text-text-muted hover:text-text",
            )}
          >
            <Icon className="size-3.5" aria-hidden="true" />
            {/* Sized on the span: a text-* utility on the button loses to the
                font: inherit reset in globals.css. */}
            <span className="text-200 font-medium">{label}</span>
          </button>
        );
      })}
    </div>
  );
}
