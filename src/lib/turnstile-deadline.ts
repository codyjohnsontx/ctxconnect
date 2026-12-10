/**
 * How long the login page waits for Cloudflare Turnstile to hand over a token
 * before telling the visitor the check did not complete. A blocked or stalled
 * challenge fires no callback at all, so without a deadline the visitor sees a
 * grey "View demo" button and nothing else.
 */
export const TURNSTILE_DEADLINE_MS = 15_000;

export type TurnstileWait = {
  /** Whether the page is running the check at all (demo enabled and a site key set). */
  active: boolean;
  token: string | null;
  /** Whether the visitor is already being told the check did not complete. */
  failed: boolean;
};

/**
 * Starts the wait for a token when one is owed, and calls `onMissed` if the
 * deadline passes first. Returns the cancel, so a token arriving (or the page
 * leaving) stops the clock.
 */
export function awaitTurnstileToken(
  wait: TurnstileWait,
  onMissed: () => void,
  ms: number = TURNSTILE_DEADLINE_MS,
): () => void {
  if (!wait.active || wait.token !== null || wait.failed) {
    return () => {};
  }

  const timer = setTimeout(onMissed, ms);

  return () => clearTimeout(timer);
}
