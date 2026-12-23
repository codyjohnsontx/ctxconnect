import { AlertTriangle, Sparkles } from "lucide-react";
import type { PriorityTone } from "@/components/ui/priority-dot";
import type { Priority } from "@/generated/prisma/client";
import { cn, labelize } from "@/lib/utils";

// The AI's rank uses every tone, so its Low and Normal read as an opinion.
const aiRiskTone: Record<Priority, PriorityTone> = {
  LOW: "success",
  NORMAL: "info",
  HIGH: "warning",
  URGENT: "critical",
};

/**
 * The rank staff set, on a row the AI is not currently rating, and on a
 * follow-up. Ordinary ranks stay neutral so that colour on a row still means
 * something needs her.
 */
export const staffPriorityTone: Record<Priority, PriorityTone> = {
  LOW: "neutral",
  NORMAL: "neutral",
  HIGH: "warning",
  URGENT: "critical",
};

type Rank = {
  level: Priority;
  /** Whose rank this is: the AI's current brief, or what staff set. */
  by: "ai" | "staff";
  /** The AI's rank from a brief that no longer describes the thread. */
  earlier?: boolean;
};

/** The one answer to "what colour is this rank", for the word and the chip. */
function rankTone({ level, by, earlier = false }: Rank): PriorityTone {
  if (by === "staff") {
    return staffPriorityTone[level];
  }

  return earlier ? "neutral" : aiRiskTone[level];
}

const words: Record<PriorityTone, string> = {
  neutral: "text-text-muted",
  success: "text-success",
  warning: "text-warning",
  critical: "text-critical",
  info: "text-info",
};

const chips: Record<PriorityTone, string> = {
  neutral: "bg-surface-strong text-text-muted",
  success: "bg-success-surface text-success",
  warning: "bg-warning-surface text-warning",
  critical: "bg-critical-surface text-critical",
  info: "bg-info-surface text-info",
};

/**
 * A queue row's rank as a word, and whose it is. Two ranks can share a word
 * and a colour, so the mark beside the word says which: a sparkle for the
 * AI's, a warning triangle for a High or Urgent that staff set. A screen
 * reader hears the same thing in words. The colour is the rank's tone, the
 * same one the row's chip carries.
 */
export function RowRank(rank: Rank) {
  const { level, by, earlier = false } = rank;
  const word = labelize(level);
  const staffAlarm = by === "staff" && (level === "HIGH" || level === "URGENT");

  return (
    <span className={cn("inline-flex items-center gap-1 whitespace-nowrap text-200 font-semibold", words[rankTone(rank)])}>
      {by === "ai" ? <Sparkles className="size-3" aria-hidden="true" /> : null}
      {staffAlarm ? <AlertTriangle className="size-3" aria-hidden="true" /> : null}
      <span aria-hidden="true">{earlier ? `${word} · earlier brief` : word}</span>
      <span className="sr-only">
        {by === "ai" ? `AI rated ${word}` : `Staff priority ${word}`}
        {earlier ? ", earlier brief" : ""}
      </span>
    </span>
  );
}

/**
 * Where the row sits in the queue as it is listed, in the colour of its rank.
 * The queue is ranked, and this is the one place that says so on every row:
 * the number is the order, the colour is why.
 */
export function RankChip({ position, rank }: { position: number; rank: Rank }) {
  return (
    <span
      className={cn(
        "flex size-6 shrink-0 items-center justify-center rounded-md text-200 font-bold tabular-nums",
        chips[rankTone(rank)],
      )}
    >
      <span aria-hidden="true">{position}</span>
      <span className="sr-only">Number {position} in the queue.</span>
    </span>
  );
}
