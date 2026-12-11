"use client";

import type { ReactNode } from "react";
import { LayoutGroup, motion } from "motion/react";
import { usePrefersReducedMotion } from "@/components/use-prefers-reduced-motion";
import { REORDER_SECONDS, transitionFor } from "@/lib/motion";

/**
 * The queue's rows, and how they move when the order changes.
 *
 * The rows themselves are still rendered on the server, in the order the rank
 * decided; these wrappers own nothing but the motion. A brief landing re-ranks
 * the queue on a refresh, and React keeps each row by its conversation id, so
 * Motion can measure where a row was and slide it to where it is now instead
 * of letting it appear there. A row that keeps its place does not move.
 */
export function QueueList({ className, children }: { className?: string; children: ReactNode }) {
  // The list is the element that scrolls, and it says so: Motion measures a
  // row's old and new place through this box, and without `layoutScroll` a
  // re-rank while the queue is scrolled would slide rows from the wrong spot.
  return (
    <motion.div layoutScroll className={className} data-tour="queue">
      <LayoutGroup>{children}</LayoutGroup>
    </motion.div>
  );
}

export function QueueRow({ children }: { children: ReactNode }) {
  const reduced = usePrefersReducedMotion();

  return (
    <motion.div layout="position" transition={transitionFor(reduced, REORDER_SECONDS)}>
      {children}
    </motion.div>
  );
}
