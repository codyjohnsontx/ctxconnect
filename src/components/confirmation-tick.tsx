"use client";

import type { ReactNode } from "react";
import { Check } from "lucide-react";
import { motion } from "motion/react";
import { usePrefersReducedMotion } from "@/components/use-prefers-reduced-motion";
import { ENTER_SECONDS, transitionFor } from "@/lib/motion";
import { cn } from "@/lib/utils";

const tickClasses = "inline-flex items-center gap-1";

// Green reads on a plain button; on the accent button it would vanish into
// the fill, so there the tick wears the button's own text colour.
type TickTone = "success" | "inherit";

const tickTone: Record<TickTone, string> = {
  success: "text-success",
  inherit: "",
};

/**
 * The short "done" a button shows in place of its label: a tick that pops in
 * with the past-tense word beside it, then the label comes back. Shown on the
 * button that was pressed, so the confirmation is where her eyes already are
 * rather than a banner further down the panel.
 */
function ConfirmationTick({ label, tone }: { label: string; tone: TickTone }) {
  const reduced = usePrefersReducedMotion();

  return (
    <motion.span
      initial={{ opacity: 0, scale: 0.7 }}
      animate={{ opacity: 1, scale: 1 }}
      transition={transitionFor(reduced, ENTER_SECONDS)}
      className={cn(tickClasses, tickTone[tone])}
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
  tone = "success",
  children,
}: {
  ticking: boolean;
  tickLabel: string;
  tone?: TickTone;
  children: ReactNode;
}) {
  const cell = "col-start-1 row-start-1 inline-flex items-center gap-1";

  return (
    <span className="grid justify-items-center">
      <span className={cn(cell, ticking && "invisible")}>{children}</span>
      <span className={cn(cell, !ticking && "invisible")}>
        {ticking ? (
          <ConfirmationTick label={tickLabel} tone={tone} />
        ) : (
          <span className={cn(tickClasses, tickTone[tone])}>
            <Check className="size-3.5" aria-hidden="true" />
            {tickLabel}
          </span>
        )}
      </span>
    </span>
  );
}
