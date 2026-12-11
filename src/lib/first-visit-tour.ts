/**
 * The first-visit tour: three notes pointing at the three things that make the
 * inbox worth opening, shown once per browser and gone for good the moment it
 * is finished or skipped.
 *
 * The steps live on two screens. The queue is on `/inbox`; the brief and its
 * suggested reply only exist once a thread is open. So the tour is not a fixed
 * sequence of three: it shows whichever step is next and has something on
 * screen to point at, and the one bridge between the screens is opening the
 * thread at the top of the queue. Kept free of the DOM so that rule is tested
 * rather than clicked through.
 */

export const TOUR_STEPS = [
  {
    anchor: "queue",
    title: "Ranked by what needs you",
    body: "Attend reads every conversation and puts the one that most needs you at the top, not the newest.",
  },
  {
    anchor: "brief",
    title: "AI brief",
    body: "Each thread arrives already read: what is going on and the next thing to do. More shows the risk and the reasoning.",
  },
  {
    anchor: "suggested-reply",
    title: "Suggested reply",
    body: "A reply drafted from the thread. Copy it, change what you like, and send it yourself. Nothing goes out on its own.",
  },
] as const;

export const TOUR_DONE = "done" as const;

/** The next step to show, or done. Stored as text in the browser. */
export type TourProgress = number | typeof TOUR_DONE;

export const TOUR_STORAGE_KEY = "attend-tour";

/**
 * Reads what the browser stored. Nothing stored is a first visit. Anything
 * else that is not a step - a value from a later version, a hand edit - is
 * treated as finished, because showing the tour again to someone who has seen
 * it is the failure that costs them something.
 */
export function parseTourProgress(raw: string | null): TourProgress {
  if (raw === null) {
    return 0;
  }

  // Digits only: `Number("")` and `Number(" ")` are 0, which would restart the
  // tour for anyone whose stored value was blanked.
  const step = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;

  return Number.isInteger(step) && step >= 0 && step < TOUR_STEPS.length ? step : TOUR_DONE;
}

/** The first step from `from` on that has something on screen to point at. */
export function firstShowableStep(from: number, isShowable: (step: number) => boolean): number | null {
  for (let step = from; step < TOUR_STEPS.length; step += 1) {
    if (isShowable(step)) {
      return step;
    }
  }

  return null;
}

export type TourAdvance = { kind: "show"; step: number } | { kind: "open-top-thread" } | { kind: "done" };

/**
 * What pressing Next does. A later step on this screen comes first; from the
 * queue with no thread open, the tour opens the thread at the top, which is
 * where the brief it points at next lives. An empty queue has no thread to
 * open, so the tour simply ends.
 */
export function advanceTour(
  current: number,
  isShowable: (step: number) => boolean,
  hasTopThread: boolean,
): TourAdvance {
  const next = firstShowableStep(current + 1, isShowable);

  if (next !== null) {
    return { kind: "show", step: next };
  }

  if (current === 0 && hasTopThread) {
    return { kind: "open-top-thread" };
  }

  return { kind: "done" };
}
