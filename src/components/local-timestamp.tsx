"use client";

import { useSyncExternalStore } from "react";
import { isTimeZone } from "@/lib/time-zones";
import { formatTimestamp } from "@/lib/utils";

function subscribe() {
  return () => {};
}

/**
 * A moment on the reader's own clock rather than the server's.
 *
 * An admin reading an access record, or an advisor reading when a follow-up
 * comes due, is comparing it against the clock on the wall, and a server render
 * has no idea what that clock says - a deployed Node process defaults to UTC.
 * So the value is formatted in the browser, and the server pass renders a
 * placeholder rather than a time that would visibly change once the page
 * hydrates. The exact instant is in the markup either way.
 */
export function LocalTimestamp({ value }: { value: Date }) {
  const formatted = useSyncExternalStore<string | null>(
    subscribe,
    () => formatTimestamp(value),
    () => null,
  );

  return <time dateTime={value.toISOString()}>{formatted ?? "…"}</time>;
}

/** What follows the opening time on the reader's clock: the customer's, when this browser can read it. */
export function customerClockSuffix(value: Date, customerTimeZone: string | null) {
  if (!customerTimeZone || !isTimeZone(customerTimeZone)) {
    return " your time";
  }

  const theirs = formatTimestamp(value, customerTimeZone);

  return theirs === formatTimestamp(value) ? " your time and theirs" : ` your time, ${theirs} theirs`;
}

/**
 * When a customer may be texted again, on the reader's clock and on the
 * customer's. Said once when the two clocks agree.
 */
export function TextingOpensAt({ value, customerTimeZone }: { value: Date; customerTimeZone: string | null }) {
  const suffix = useSyncExternalStore(
    subscribe,
    () => customerClockSuffix(value, customerTimeZone),
    () => " your time",
  );

  return (
    <>
      <LocalTimestamp value={value} />
      {suffix}
    </>
  );
}
