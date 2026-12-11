"use client";

import { type CSSProperties, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useRouter } from "next/navigation";
import { X } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  TOUR_DONE,
  TOUR_STEPS,
  TOUR_STORAGE_KEY,
  type TourProgress,
  advanceTour,
  createTourProgressStore,
  firstShowableStep,
} from "@/lib/first-visit-tour";

/** Matches the card's `w-72`. */
const CARD_WIDTH = 288;
const GAP = 12;
/** Where the layout gains its side rail, the same `lg` the app is laid out on. */
const WIDE_LAYOUT = 1024;
/** The outline on whatever the card is pointing at. */
const HIGHLIGHT = ["outline-2", "outline-offset-4", "outline-accent", "rounded-md"];

const progressStore = createTourProgressStore(() => window.localStorage);
const readProgress = progressStore.read;
const writeProgress = progressStore.write;

function subscribe(callback: () => void) {
  const unsubscribe = progressStore.subscribe(callback);
  // Another tab finishing the tour finishes it here too.
  const onStorage = (event: StorageEvent) => {
    if (event.key === TOUR_STORAGE_KEY || event.key === null) {
      progressStore.refresh();
    }
  };

  window.addEventListener("storage", onStorage);

  return () => {
    unsubscribe();
    window.removeEventListener("storage", onStorage);
  };
}

/** The element a step points at, when it is actually on screen. */
function anchorFor(step: number) {
  const element = document.querySelector<HTMLElement>(`[data-tour="${TOUR_STEPS[step].anchor}"]`);

  // A hidden element is still in the document: the queue is `hidden` on a
  // phone while a thread is open.
  return element && element.getClientRects().length > 0 ? element : null;
}

const isShowable = (step: number) => anchorFor(step) !== null;

function topThreadHref() {
  return document.querySelector<HTMLAnchorElement>('[data-tour="queue"] a[data-tour-row]')?.getAttribute("href") ?? null;
}

type Placement = { step: number; style: CSSProperties; opensThread: boolean };

/**
 * Beside the anchor on a wide screen, on whichever side has room, and docked
 * above the bottom bar on a phone, where there is no side to put it on.
 */
function placeBeside(anchor: HTMLElement): CSSProperties {
  if (window.innerWidth < WIDE_LAYOUT) {
    return { left: 8, right: 8, bottom: 64 + 8 };
  }

  const rect = anchor.getBoundingClientRect();
  const top = Math.min(Math.max(rect.top, 8), window.innerHeight - 220);

  if (rect.right + GAP + CARD_WIDTH <= window.innerWidth) {
    return { left: rect.right + GAP, top };
  }

  return { left: Math.max(8, rect.left - GAP - CARD_WIDTH), top };
}

/**
 * Three notes on a first visit: the ranked queue, the brief, and its suggested
 * reply. Non-modal - the page stays usable under it - and gone for good once
 * finished or skipped. Remembered per browser rather than per account because
 * the demo is one account shared by every visitor.
 */
export function FirstVisitTour() {
  const router = useRouter();
  // The server has no storage to ask, so it renders the tour as finished and
  // the browser decides after hydration.
  const progress = useSyncExternalStore<TourProgress>(subscribe, readProgress, () => TOUR_DONE);
  const [placement, setPlacement] = useState<Placement | null>(null);
  const scrolledTo = useRef<number | null>(null);

  useEffect(() => {
    if (progress === TOUR_DONE) {
      return;
    }

    let frame = 0;
    let highlighted: HTMLElement | null = null;

    function place() {
      const step = firstShowableStep(progress as number, isShowable);
      const anchor = step === null ? null : anchorFor(step);

      if (highlighted && highlighted !== anchor) {
        highlighted.classList.remove(...HIGHLIGHT);
      }

      if (step === null || !anchor) {
        highlighted = null;
        setPlacement(null);
        return;
      }

      anchor.classList.add(...HIGHLIGHT);
      highlighted = anchor;

      // On a phone the brief is below the conversation, so the note would
      // point at something off screen. Brought into view once per step, not on
      // every scroll, or she could never scroll away from it.
      if (window.innerWidth < WIDE_LAYOUT && scrolledTo.current !== step) {
        scrolledTo.current = step;
        const { top } = anchor.getBoundingClientRect();

        // Only when the card would otherwise sit over it: the queue already
        // starts on screen, and moving it would scroll the heading away.
        if (top < 0 || top > window.innerHeight / 2) {
          anchor.scrollIntoView({ block: "center" });
        }
      }

      setPlacement({
        step,
        style: placeBeside(anchor),
        opensThread: advanceTour(step, isShowable, topThreadHref() !== null).kind === "open-top-thread",
      });
    }

    function schedule() {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(place);
    }

    schedule();
    window.addEventListener("resize", schedule);
    window.addEventListener("scroll", schedule, true);
    const observer = new MutationObserver(schedule);
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["data-tour"],
    });

    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
      window.removeEventListener("resize", schedule);
      window.removeEventListener("scroll", schedule, true);
      highlighted?.classList.remove(...HIGHLIGHT);
    };
  }, [progress]);

  const visible = progress !== TOUR_DONE && placement !== null;

  // Escape closes the tour wherever focus is - the card never takes focus, so
  // she is usually still in the search box or the queue. Listened for on the
  // window, which hears a key after the document does, so an Escape something
  // else has already used (closing the Filters panel marks its own handled)
  // closes that and leaves the tour where it was.
  useEffect(() => {
    if (!visible) {
      return;
    }

    function closeOnEscape(event: KeyboardEvent) {
      if (event.key === "Escape" && !event.defaultPrevented) {
        writeProgress(TOUR_DONE);
      }
    }

    window.addEventListener("keydown", closeOnEscape);

    return () => window.removeEventListener("keydown", closeOnEscape);
  }, [visible]);

  if (!visible) {
    return null;
  }

  const { step, style, opensThread } = placement;
  const isLast = step === TOUR_STEPS.length - 1;

  function next() {
    const href = topThreadHref();
    const advance = advanceTour(step, isShowable, href !== null);

    if (advance.kind === "show") {
      writeProgress(advance.step);
    } else if (advance.kind === "open-top-thread" && href) {
      writeProgress(step + 1);
      router.push(href);
    } else {
      writeProgress(TOUR_DONE);
    }
  }

  return (
    <div
      role="dialog"
      aria-labelledby="first-visit-tour-title"
      style={style}
      className="fixed z-50 w-auto max-w-[calc(100vw-1rem)] rounded-md border border-border bg-surface p-3 text-text shadow-mid lg:w-72"
    >
      <div className="flex items-start justify-between gap-2">
        <div>
          <p className="text-100 font-medium text-text-faint">
            {step + 1} of {TOUR_STEPS.length}
          </p>
          <h2 id="first-visit-tour-title" className="font-semibold">
            {TOUR_STEPS[step].title}
          </h2>
        </div>
        <Button
          variant="tertiary"
          size="icon"
          className="-mt-1 -mr-1 h-7 w-7"
          onClick={() => writeProgress(TOUR_DONE)}
          aria-label="Close the tour"
        >
          <X className="size-3.5" aria-hidden="true" />
        </Button>
      </div>
      <p className="mt-1 text-text-muted">{TOUR_STEPS[step].body}</p>
      <div className="mt-3 flex items-center justify-end gap-2">
        {isLast ? null : (
          <Button variant="tertiary" size="sm" onClick={() => writeProgress(TOUR_DONE)}>
            Skip tour
          </Button>
        )}
        <Button size="sm" onClick={next}>
          {isLast ? "Done" : opensThread ? "Open the top thread" : "Next"}
        </Button>
      </div>
    </div>
  );
}
