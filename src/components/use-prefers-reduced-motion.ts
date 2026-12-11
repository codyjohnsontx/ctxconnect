import { useSyncExternalStore } from "react";

/** The one media query the whole product reads its reduced-motion answer from. */
export const REDUCED_MOTION_QUERY = "(prefers-reduced-motion: reduce)";

/**
 * Whether this browser asks for less motion, right now. Motion's own
 * `useReducedMotion()` reads the setting once, on the first render, so a
 * visitor who turns reduced motion on while a page is open keeps the motion
 * they asked to lose until the page reloads; here the answer follows the
 * setting as it changes.
 *
 * False on the server and during hydration, where the setting is unknown and
 * the HTML has to match what the server sent.
 */
export function usePrefersReducedMotion(): boolean {
  return useSyncExternalStore(subscribeReducedMotion, readsReducedMotion, () => false);
}

/** The list the hook subscribes to, in a browser; nothing anywhere else. */
function reducedMotionList(): MediaQueryList | null {
  return typeof window !== "undefined" && typeof window.matchMedia === "function"
    ? window.matchMedia(REDUCED_MOTION_QUERY)
    : null;
}

export function subscribeReducedMotion(onChange: () => void) {
  const list = reducedMotionList();

  if (!list) {
    return () => {};
  }

  list.addEventListener("change", onChange);

  return () => list.removeEventListener("change", onChange);
}

export function readsReducedMotion(): boolean {
  return reducedMotionList()?.matches ?? false;
}
