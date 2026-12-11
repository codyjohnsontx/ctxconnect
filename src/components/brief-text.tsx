"use client";

import { motion } from "motion/react";
import { usePrefersReducedMotion } from "@/components/use-prefers-reduced-motion";
import { ENTER_SECONDS, briefLineDelay, briefLines, transitionFor } from "@/lib/motion";

type BriefTextProps = {
  text: string;
  /**
   * Whether this text has just arrived. A brief that was already there when
   * the thread opened is printed as it is; only a new one writes itself in.
   */
  arriving: boolean;
  /** How many lines of the brief come before this field, so the fields follow on. */
  linesBefore?: number;
  /**
   * How many lines the whole brief has, across every field, so the stagger
   * can be packed closer when there are more lines than the time budget holds.
   * Left out, the field is the whole brief.
   */
  linesTotal?: number;
};

/** The number of lines this text takes, for the field after it to wait on. */
export function briefLineCount(text: string) {
  return briefLines(text).length;
}

/**
 * A field of the brief, fading in one line after the next when it is new.
 * The lines are sentences, so the summary reads itself out the way the
 * advisor would read it, and the whole brief lands within `BRIEF_SECONDS`
 * however many lines it runs to (`briefLineDelay` in `src/lib/motion.ts`).
 */
export function BriefText({ text, arriving, linesBefore = 0, linesTotal }: BriefTextProps) {
  const reduced = usePrefersReducedMotion();

  if (!arriving) {
    return text;
  }

  const lines = briefLines(text);
  const total = linesTotal ?? linesBefore + lines.length;

  return lines.map((line, index) => (
    <motion.span
      key={`${index}-${line}`}
      initial={{ opacity: 0, y: 4 }}
      animate={{ opacity: 1, y: 0 }}
      transition={transitionFor(reduced, ENTER_SECONDS, briefLineDelay(linesBefore + index, total))}
      className="inline"
    >
      {line}
      {index < lines.length - 1 ? " " : null}
    </motion.span>
  ));
}
