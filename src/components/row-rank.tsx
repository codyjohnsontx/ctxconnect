import { AlertTriangle, Sparkles } from "lucide-react";
import { PriorityDot, type PriorityTone } from "@/components/ui/priority-dot";
import type { Priority } from "@/generated/prisma/client";
import { labelize } from "@/lib/utils";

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

type RowRankProps = {
  level: Priority;
  /** Whose rank this is: the AI's current brief, or what staff set. */
  by: "ai" | "staff";
  /** The AI's rank from a brief that no longer describes the thread. */
  earlier?: boolean;
};

/**
 * A queue row's rank, and whose it is. Two ranks can share a word and a dot,
 * so the mark beside the word says which: a sparkle for the AI's, a warning
 * triangle for a High or Urgent that staff set. A screen reader hears the
 * same thing in words.
 */
export function RowRank({ level, by, earlier = false }: RowRankProps) {
  const word = labelize(level);
  const tone = by === "ai" ? (earlier ? "neutral" : aiRiskTone[level]) : staffPriorityTone[level];
  const staffAlarm = by === "staff" && (level === "HIGH" || level === "URGENT");

  return (
    <PriorityDot tone={tone}>
      {by === "ai" ? <Sparkles className="size-3" aria-hidden="true" /> : null}
      {staffAlarm ? <AlertTriangle className="size-3" aria-hidden="true" /> : null}
      <span aria-hidden="true">{earlier ? `${word} · earlier brief` : word}</span>
      <span className="sr-only">
        {by === "ai" ? `AI rated ${word}` : `Staff priority ${word}`}
        {earlier ? ", earlier brief" : ""}
      </span>
    </PriorityDot>
  );
}
