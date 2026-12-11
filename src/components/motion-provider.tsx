"use client";

import type { ReactNode } from "react";
import { MotionConfig } from "motion/react";

/**
 * One Motion configuration for the whole app. `reducedMotion="user"` makes
 * Motion skip transform and layout animations for a visitor whose system asks
 * for less; the components that also fade read `usePrefersReducedMotion()`
 * (live, where Motion's own hook reads the setting once) and go through
 * `transitionFor` in `src/lib/motion.ts`, which zeroes those too.
 */
export function MotionProvider({ children }: { children: ReactNode }) {
  return <MotionConfig reducedMotion="user">{children}</MotionConfig>;
}
