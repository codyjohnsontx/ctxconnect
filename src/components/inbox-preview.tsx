"use client";

import { useEffect, useRef, useState } from "react";
import { Sparkles } from "lucide-react";
import { AnimatePresence, LayoutGroup, motion } from "motion/react";
import { PriorityDot, type PriorityTone } from "@/components/ui/priority-dot";
import { useHydrated } from "@/components/use-hydrated";
import { usePrefersReducedMotion } from "@/components/use-prefers-reduced-motion";
import {
  PREVIEW_STEPS,
  PREVIEW_STEP_MS,
  type PreviewPriority,
  previewQueueAfter,
} from "@/lib/login-preview";
import { ENTER_SECONDS, REORDER_SECONDS, transitionFor } from "@/lib/motion";
import { labelize } from "@/lib/utils";

const tone: Record<PreviewPriority, PriorityTone> = {
  urgent: "critical",
  high: "warning",
  normal: "info",
  low: "success",
};

/**
 * The inbox, small, re-ranking itself on the login page.
 *
 * Every few seconds a brief lands on one row - its next action appears under
 * the customer's words - and the row slides to where that brief ranks it. It
 * is the product's one sentence drawn: Attend reads the conversation and puts
 * the one that most needs the advisor at the top. Decorative to a screen
 * reader, which reads the sentence itself as the page's heading.
 *
 * The only loop in Attend, and it runs only while the preview is on screen:
 * a phone lays it out as `display: none`, and nothing should tick there.
 * Under reduced motion it stands still, fully ranked, so the picture is
 * still the point - once hydrated, because the server cannot know the
 * setting and sends the queue as the ranks first stand. The setting is read
 * live, so turning it on mid-loop stops the loop where it stands.
 */
export function InboxPreview() {
  const reduced = usePrefersReducedMotion();
  const hydrated = useHydrated();
  const [completed, setCompleted] = useState(0);
  const [onScreen, setOnScreen] = useState(false);
  const root = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const node = root.current;

    if (!node) {
      return;
    }

    const observer = new IntersectionObserver(([entry]) => setOnScreen(entry.isIntersecting));
    observer.observe(node);

    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (reduced || !onScreen) {
      return;
    }

    const timer = window.setInterval(() => setCompleted((count) => count + 1), PREVIEW_STEP_MS);

    return () => window.clearInterval(timer);
  }, [reduced, onScreen]);

  const rows = previewQueueAfter(reduced && hydrated ? PREVIEW_STEPS.length : completed);

  return (
    <div ref={root} aria-hidden="true" className="overflow-hidden rounded-lg border border-border bg-surface shadow-mid">
      <div className="flex items-center justify-between border-b border-border px-4 py-2">
        <span className="text-300 font-semibold">Inbox</span>
        <span className="text-200 text-text-muted">Ranked by what needs you</span>
      </div>
      <LayoutGroup>
        <ul className="flex flex-col">
          {rows.map((row, index) => (
            <motion.li
              key={row.id}
              layout="position"
              transition={transitionFor(reduced, REORDER_SECONDS)}
              className="flex flex-col gap-1 border-b border-border px-4 py-2 last:border-b-0"
            >
              <div className="flex items-baseline justify-between gap-2">
                <span className="truncate text-300 font-semibold">{row.name}</span>
                {/* The top row is the selected one, as it is in the app. */}
                {index === 0 ? (
                  <span className="shrink-0 text-200 text-accent">Up next</span>
                ) : null}
              </div>
              <p className="truncate text-200 text-text-muted">{row.preview}</p>
              {/* Every row keeps the brief's line whether or not one has
                  landed, so a brief fills it in place: the card never grows,
                  and the sign-in form under it never moves. */}
              <div className="grid grid-cols-1 text-200">
                <span data-reserved-line className="invisible col-start-1 row-start-1">&nbsp;</span>
                <AnimatePresence initial={false}>
                  {row.brief ? (
                    <motion.p
                      key={row.brief}
                      initial={{ opacity: 0, y: 4 }}
                      animate={{ opacity: 1, y: 0 }}
                      exit={{ opacity: 0 }}
                      transition={transitionFor(reduced, ENTER_SECONDS)}
                      className="col-start-1 row-start-1 flex min-w-0 gap-1 text-info"
                    >
                      <Sparkles className="mt-px size-3 shrink-0" aria-hidden="true" />
                      <span className="truncate">{row.brief}</span>
                    </motion.p>
                  ) : null}
                </AnimatePresence>
              </div>
              <PriorityDot tone={tone[row.priority]} className="mt-1">
                {labelize(row.priority.toUpperCase())}
              </PriorityDot>
            </motion.li>
          ))}
        </ul>
      </LayoutGroup>
    </div>
  );
}
