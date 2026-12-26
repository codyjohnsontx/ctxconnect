/**
 * The hours of the day the store may start a conversation, on the customer's
 * own wall clock. Which hours is one line in `send-gate.ts`; this is the rule
 * that reads them. Every day of the week is the same.
 *
 * It asks the wall clock rather than adding hours to an instant, so a day the
 * clocks change on opens and closes at the hour its clocks show.
 */
import type { ContactWindowPolicy } from "@/lib/send-gate";
import { offsetAt, wallClockAt } from "@/lib/time-zones";

/** Open from `opensAtHour` o'clock up to, and not including, `closesAtHour` o'clock. */
export function dailyWindow({ opensAtHour, closesAtHour }: { opensAtHour: number; closesAtHour: number }): ContactWindowPolicy {
  return (now, timeZone) => {
    const { year, month, day, hour } = wallClockAt(now, timeZone);

    if (hour >= opensAtHour && hour < closesAtHour) {
      return { open: true };
    }

    // Before opening it is today's; after closing it is tomorrow's, and
    // Date.UTC carries a day past the month's end into the next one.
    const openingWallMs = Date.UTC(year, month - 1, hour < opensAtHour ? day : day + 1, opensAtHour);
    // The offset is read twice because the clocks can change overnight.
    const guess = new Date(openingWallMs - offsetAt(now, timeZone));

    return { open: false, opensAt: new Date(openingWallMs - offsetAt(guess, timeZone)) };
  };
}
