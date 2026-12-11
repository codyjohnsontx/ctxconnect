"use client";

import type { ReactNode } from "react";
import { LayoutGroup, motion, useReducedMotion } from "motion/react";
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
export function QueueList({ children }: { children: ReactNode }) {
  return <LayoutGroup>{children}</LayoutGroup>;
}

export function QueueRow({ children }: { children: ReactNode }) {
  const reduced = useReducedMotion() ?? false;

  return (
    <motion.div layout="position" transition={transitionFor(reduced, REORDER_SECONDS)}>
      {children}
    </motion.div>
  );
}
