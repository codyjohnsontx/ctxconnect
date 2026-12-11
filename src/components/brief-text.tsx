"use client";

import { motion, useReducedMotion } from "motion/react";
import { ENTER_SECONDS, LINE_STAGGER_SECONDS, briefLines, transitionFor } from "@/lib/motion";

type BriefTextProps = {
  text: string;
  /**
   * Whether this text has just arrived. A brief that was already there when
   * the thread opened is printed as it is; only a new one writes itself in.
   */
  arriving: boolean;
  /** How many lines of the brief come before this field, so the fields follow on. */
  linesBefore?: number;
};

/** The number of lines this text takes, for the field after it to wait on. */
export function briefLineCount(text: string) {
  return briefLines(text).length;
}

/**
 * A field of the brief, fading in one line after the next when it is new.
 * The lines are sentences, so the summary reads itself out the way the
 * advisor would read it, and the whole brief lands in under two seconds.
 */
export function BriefText({ text, arriving, linesBefore = 0 }: BriefTextProps) {
  const reduced = useReducedMotion() ?? false;

  if (!arriving) {
    return text;
  }

  return briefLines(text).map((line, index) => (
    <motion.span
      key={`${index}-${line}`}
      initial={{ opacity: 0, y: 4 }}
      animate={{ opacity: 1, y: 0 }}
      transition={transitionFor(reduced, ENTER_SECONDS, (linesBefore + index) * LINE_STAGGER_SECONDS)}
      className="inline"
    >
      {line}
      {index < briefLines(text).length - 1 ? " " : null}
    </motion.span>
  ));
}
