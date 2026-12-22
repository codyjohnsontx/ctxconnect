import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

/**
 * Who is talking, by side and colour: the customer on the left on a plain
 * surface, a text she sent on the right in Attend's colour, a note staff left
 * on the right in the warning tint with a dashed edge, because it was never
 * sent to anyone. A reply that did not arrive keeps the sent side, where she
 * wrote it, and takes the critical tint so it cannot be skimmed as delivered.
 */
const kinds = {
  inbound: "rounded-bl-sm border border-border bg-surface",
  outbound: "rounded-br-sm bg-bubble-out text-text-on-bubble-out",
  note: "border border-dashed border-warning-border bg-warning-surface",
  undelivered: "rounded-br-sm border border-critical-border bg-critical-surface",
};

export type BubbleKind = keyof typeof kinds;

/**
 * Which bubble a message is. The order is the rule: a note is a note whatever
 * else is true of it, and a reply that did not arrive is undelivered before it
 * is outbound, or a failed text would wear the sent colour.
 */
export function bubbleKind({
  internal,
  outbound,
  undelivered,
}: {
  internal: boolean;
  outbound: boolean;
  undelivered: boolean;
}): BubbleKind {
  if (internal) {
    return "note";
  }

  if (undelivered) {
    return "undelivered";
  }

  return outbound ? "outbound" : "inbound";
}

type BubbleProps = {
  kind: BubbleKind;
  /** The line under the bubble: who, when, and what became of it. */
  meta: ReactNode;
  children: ReactNode;
};

/** One message in a thread, with its meta line under it on the side it was said from. */
export function Bubble({ kind, meta, children }: BubbleProps) {
  return (
    <div className={cn("flex flex-col gap-1", kind === "inbound" ? "items-start" : "items-end")}>
      <div
        className={cn(
          "rounded-bubble px-3.5 py-2.5 text-400",
          kind === "note" ? "max-w-(--size-note-max)" : "max-w-(--size-thread-max)",
          kinds[kind],
        )}
      >
        {children}
      </div>
      <div className="px-1 text-200 text-text-faint">{meta}</div>
    </div>
  );
}
