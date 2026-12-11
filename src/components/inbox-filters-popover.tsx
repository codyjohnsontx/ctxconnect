"use client";

import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import { SlidersHorizontal } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

/**
 * One Filters button beside the search box, with every control that narrows the
 * queue in a panel under it.
 *
 * The controls used to sit open above the ranked queue on a wide screen and
 * behind a fold on a phone, so the first thing on the inbox was a block of
 * chrome rather than the customer who needs her. The count on the button is
 * what keeps a narrowed queue honest once the controls are out of sight.
 *
 * Absolutely positioned under its own trigger rather than a native popover:
 * the header it lives in sits at a different height with and without the demo
 * strip, and a top-layer panel would have to be placed by hand to follow it.
 * The panel closes on Escape and on a press anywhere outside it; submitting the
 * form is a document navigation, which mounts it closed again.
 */
export function InboxFiltersPopover({ activeCount, children }: { activeCount: number; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) {
      return;
    }

    function closeOnOutsidePress(event: PointerEvent) {
      if (!rootRef.current?.contains(event.target as Node)) {
        setOpen(false);
      }
    }

    function closeOnEscape(event: KeyboardEvent) {
      if (event.key === "Escape") {
        // Used up here: anything else listening for Escape, such as the
        // first-visit tour, leaves this one alone.
        event.preventDefault();
        setOpen(false);
        // Back to the button that opened it, so the keyboard is not left on
        // a control that has just been hidden.
        rootRef.current?.querySelector<HTMLButtonElement>("button[aria-controls]")?.focus();
      }
    }

    document.addEventListener("pointerdown", closeOnOutsidePress);
    document.addEventListener("keydown", closeOnEscape);

    return () => {
      document.removeEventListener("pointerdown", closeOnOutsidePress);
      document.removeEventListener("keydown", closeOnEscape);
    };
  }, [open]);

  return (
    <div ref={rootRef} className="relative shrink-0">
      <Button
        variant="secondary"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setOpen((current) => !current)}
        className={cn(activeCount > 0 && "border-accent-border")}
      >
        <SlidersHorizontal className="size-3.5" aria-hidden="true" />
        Filters
        {activeCount > 0 ? (
          <Badge count variant="accent" aria-label={`${activeCount} active`}>
            {activeCount}
          </Badge>
        ) : null}
      </Button>
      <div
        id={panelId}
        hidden={!open}
        className="absolute top-full right-0 z-20 mt-1 w-72 max-w-[calc(100vw-2rem)] rounded-md border border-border bg-surface p-3 shadow-mid"
      >
        {children}
      </div>
    </div>
  );
}
