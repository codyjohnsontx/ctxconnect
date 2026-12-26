/**
 * Asking the server again once texting opens, for a thread left open through
 * quiet hours. The server decides whether it has; this only picks the moments
 * to ask, and goes on until the caller stops it.
 */

/** How long after the opening the first question is asked. */
const SETTLE_MS = 5_000;
/** The least time between two questions. */
const ASK_AGAIN_MS = 30_000;
/** The longest one timer runs, because a sleeping laptop holds its timers. */
const LONGEST_WAIT_MS = 60_000;

/**
 * `reach` rejects while the server cannot be reached. It is asked first because
 * a router refresh with no network replaces the page with the browser's own
 * error, and whatever is being written goes with it.
 */
export function askOnceTextingOpens(
  opensAtMs: number,
  { reach, refresh }: { reach: () => Promise<unknown>; refresh: () => void },
): () => void {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout>;

  function wait() {
    const untilOpen = opensAtMs + SETTLE_MS - Date.now();

    timer = setTimeout(ask, untilOpen > 0 ? Math.min(untilOpen, LONGEST_WAIT_MS) : ASK_AGAIN_MS);
  }

  async function ask() {
    if (Date.now() >= opensAtMs + SETTLE_MS) {
      const reached = await reach().then(
        () => true,
        () => false,
      );

      if (stopped) {
        return;
      }

      if (reached) {
        refresh();
      }
    }

    wait();
  }

  wait();

  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}
