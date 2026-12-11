"use client";

import type { ReactNode } from "react";
import { motion, useReducedMotion } from "motion/react";
import { ENTER_SECONDS, transitionFor } from "@/lib/motion";

/** How many of the newest bubbles arrive one after another rather than together. */
const STAGGERED_BUBBLES = 6;
const BUBBLE_STAGGER_SECONDS = 0.03;

type MessageBubbleProps = {
  /** How many messages come after this one; the newest is 0. */
  fromEnd: number;
  className?: string;
  children: ReactNode;
};

/**
 * One message, fading and rising into place. The thread opens on its newest
 * message, so the last few arrive in order with the newest landing last, and
 * everything older - off screen above - settles at once. A message that
 * arrives later mounts on its own and gets the same entrance.
 *
 * A transform rather than a height, so the entrance never changes where the
 * conversation ends and the scroll rule in src/lib/thread-scroll.ts keeps
 * measuring the same thing.
 */
export function MessageBubble({ fromEnd, className, children }: MessageBubbleProps) {
  const reduced = useReducedMotion() ?? false;
  const order = STAGGERED_BUBBLES - Math.min(fromEnd, STAGGERED_BUBBLES);

  return (
    <motion.div
      initial={{ opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: 0 }}
      transition={transitionFor(reduced, ENTER_SECONDS, order * BUBBLE_STAGGER_SECONDS)}
      className={className}
    >
      {children}
    </motion.div>
  );
}
