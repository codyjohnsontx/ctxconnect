import type { HTMLAttributes } from "react";
import { cn } from "@/lib/utils";

/**
 * What each tone means in Attend, so nobody decides per screen:
 * success is consent granted, a closed thread, a confirmation; warning is a
 * human note, an open follow-up, waiting on the customer, High risk; critical
 * is Urgent, a failed send, waiting on staff, overdue, opted out, no consent or
 * a possible stop request; info is an open thread and the AI's Normal rank; accent is Attend's own, for
 * the selected or active thing and for what the brief says to do; neutral is a
 * department, a tag, or not briefed. A pill with no border: the tint is the
 * edge.
 */
const variants = {
  neutral: "bg-surface-strong text-text-muted",
  success: "bg-success-surface text-success",
  warning: "bg-warning-surface text-warning",
  critical: "bg-critical-surface text-critical",
  info: "bg-info-surface text-info",
  accent: "bg-accent-surface text-accent",
};

export type BadgeVariant = keyof typeof variants;

type BadgeProps = HTMLAttributes<HTMLSpanElement> & {
  variant?: BadgeVariant;
  /** A number rather than a word: a round pill with tabular digits. */
  count?: boolean;
};

export function Badge({ className, variant = "neutral", count = false, ...props }: BadgeProps) {
  return (
    <span
      className={cn(
        "inline-flex h-5 items-center gap-1 whitespace-nowrap rounded-full px-2 text-100 font-semibold",
        variants[variant],
        count && "min-w-5 justify-center px-1.5 tabular-nums",
        className,
      )}
      {...props}
    />
  );
}
