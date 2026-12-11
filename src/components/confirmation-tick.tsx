"use client";

import { Check } from "lucide-react";
import { motion, useReducedMotion } from "motion/react";
import { ENTER_SECONDS, transitionFor } from "@/lib/motion";

/**
 * The short "done" a button shows in place of its label: a tick that pops in
 * with the past-tense word beside it, then the label comes back. Shown on the
 * button that was pressed, so the confirmation is where her eyes already are
 * rather than a banner further down the panel.
 */
export function ConfirmationTick({ label }: { label: string }) {
  const reduced = useReducedMotion() ?? false;

  return (
    <motion.span
      initial={{ opacity: 0, scale: 0.7 }}
      animate={{ opacity: 1, scale: 1 }}
      transition={transitionFor(reduced, ENTER_SECONDS)}
      className="inline-flex items-center gap-1 text-success"
    >
      <Check className="size-3.5" aria-hidden="true" />
      {label}
    </motion.span>
  );
}
