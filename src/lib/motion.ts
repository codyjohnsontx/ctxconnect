/**
 * How long anything in Attend moves, and when it does not.
 *
 * Every animation in the product reads its timing from here, so there is one
 * answer to "how fast does a row slide" and one place a reduced-motion
 * preference is turned into no motion at all. The components that animate
 * (the queue rows, the brief's text, the message bubbles, the confirmation
 * tick, the login preview) ask `useReducedMotion()` from Motion and hand the
 * answer in; this module stays free of React so the rule is tested as data.
 *
 * Durations are in seconds, which is what Motion's `transition` takes.
 */

/** A row sliding into its new place in the queue. */
export const REORDER_SECONDS = 0.25;

/** Something arriving on screen: a bubble, a line of the brief. */
export const ENTER_SECONDS = 0.2;

/** The gap between one line of a brief and the next as it writes itself in. */
export const LINE_STAGGER_SECONDS = 0.09;

/** How long a confirmation tick stays on a button before the label returns. */
export const CONFIRMATION_MS = 1600;

/** The one easing curve: quick to start, soft to land. */
export const EASE_OUT: [number, number, number, number] = [0.22, 1, 0.36, 1];

export type Transition = {
  duration: number;
  delay?: number;
  ease: typeof EASE_OUT;
};

/**
 * The transition to hand Motion for a movement of `seconds`, after `delay`.
 *
 * Under reduced motion both go to zero: the change still happens, it just does
 * not travel. A zero duration rather than a skipped animation, because Motion
 * still needs to land the element on its final values either way.
 */
export function transitionFor(reduced: boolean, seconds: number, delay = 0): Transition {
  return {
    duration: reduced ? 0 : seconds,
    delay: reduced ? 0 : delay,
    ease: EASE_OUT,
  };
}

/**
 * Splits a brief field into the lines it writes itself in with: sentences, or
 * the lines the model already broke it into. One sentence is one line; a field
 * that is a single sentence fades in as a whole.
 */
export function briefLines(text: string): string[] {
  return text
    .split(/(?<=[.!?])\s+|\n+/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}
