import type { HTMLAttributes } from "react";
import { cn } from "@/lib/utils";

/**
 * The tones a rank can take, the same meanings the Badge gives them: critical
 * is Urgent, warning is High, info is the AI's Normal, success is the AI's
 * Low, and neutral is a staff rank nothing is shouting about or a brief that
 * no longer describes the thread.
 */
const dots = {
  neutral: "bg-text-faint",
  success: "bg-success",
  warning: "bg-warning",
  critical: "bg-critical",
  info: "bg-info",
};

export type PriorityTone = keyof typeof dots;

type PriorityDotProps = HTMLAttributes<HTMLSpanElement> & {
  tone?: PriorityTone;
};

/**
 * A rank as a small coloured dot with its word beside it, in place of a pill.
 * The dot is the only colour and the word stays muted. A rank staff set
 * colours only Urgent and High, red and amber; the AI's rank uses every tone,
 * so its Low and Normal read as an opinion. The queue row shows its rank as a
 * coloured word and a numbered chip instead (see RowRank).
 */
export function PriorityDot({ className, tone = "neutral", children, ...props }: PriorityDotProps) {
  return (
    <span
      className={cn("inline-flex items-center gap-1.5 whitespace-nowrap text-200 font-medium text-text-muted", className)}
      {...props}
    >
      <span className={cn("size-2 shrink-0 rounded-full", dots[tone])} aria-hidden="true" />
      {children}
    </span>
  );
}
