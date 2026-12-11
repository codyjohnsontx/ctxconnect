"use client";

import type { ReactNode } from "react";
import { Check } from "lucide-react";
import { motion } from "motion/react";
import { usePrefersReducedMotion } from "@/components/use-prefers-reduced-motion";
import { ENTER_SECONDS, transitionFor } from "@/lib/motion";
import { cn } from "@/lib/utils";

const tickClasses = "inline-flex items-center gap-1 text-success";

/**
 * The short "done" a button shows in place of its label: a tick that pops in
 * with the past-tense word beside it, then the label comes back. Shown on the
 * button that was pressed, so the confirmation is where her eyes already are
 * rather than a banner further down the panel.
 */
function ConfirmationTick({ label }: { label: string }) {
  const reduced = usePrefersReducedMotion();

  return (
    <motion.span
      initial={{ opacity: 0, scale: 0.7 }}
      animate={{ opacity: 1, scale: 1 }}
      transition={transitionFor(reduced, ENTER_SECONDS)}
      className={tickClasses}
    >
      <Check className="size-3.5" aria-hidden="true" />
      {label}
    </motion.span>
  );
}

/**
 * A button label that can swap to a tick without the button changing size.
 * Both the resting label and the tick are always laid out, stacked in one
 * grid cell, and only the one not showing is hidden, so the button is as wide
 * as the wider of the two at all times and the buttons beside it never move
 * while she reaches for the next one.
 */
export function TickButtonLabel({
  ticking,
  tickLabel,
  children,
}: {
  ticking: boolean;
  tickLabel: string;
  children: ReactNode;
}) {
  const cell = "col-start-1 row-start-1 inline-flex items-center gap-1";

  return (
    <span className="grid justify-items-center">
      <span className={cn(cell, ticking && "invisible")}>{children}</span>
      <span className={cn(cell, !ticking && "invisible")}>
        {ticking ? (
          <ConfirmationTick label={tickLabel} />
        ) : (
          <span className={tickClasses}>
            <Check className="size-3.5" aria-hidden="true" />
            {tickLabel}
          </span>
        )}
      </span>
    </span>
  );
}
