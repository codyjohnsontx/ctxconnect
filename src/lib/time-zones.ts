/**
 * Reading a wall clock in a named zone, shared by the two modules that turn an
 * instant into a local time: the dealership's day (`dealership-day.ts`) and the
 * hours a customer may be texted (`contact-window.ts`). It also says which
 * zones a customer card offers. Database-free and safe in the browser.
 */
const formatters = new Map<string, Intl.DateTimeFormat>();

/** Throws a `RangeError` when this runtime does not know `timeZone`. */
export function formatterFor(timeZone: string) {
  const cached = formatters.get(timeZone);

  if (cached) {
    return cached;
  }

  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    // h23 rather than hour12: false, which renders midnight as hour 24 on some
    // runtimes and would push every boundary a day out.
    hourCycle: "h23",
  });

  formatters.set(timeZone, formatter);

  return formatter;
}

/** The wall clock `timeZone` is showing at `instant`. */
export function wallClockAt(instant: Date, timeZone: string) {
  const parts = formatterFor(timeZone).formatToParts(instant);
  const read = (type: Intl.DateTimeFormatPartTypes) =>
    Number(parts.find((part) => part.type === type)?.value);

  return {
    year: read("year"),
    month: read("month"),
    day: read("day"),
    hour: read("hour"),
    minute: read("minute"),
    second: read("second"),
  };
}

/** How far ahead of UTC `timeZone` is at `instant`, in milliseconds. */
export function offsetAt(instant: Date, timeZone: string) {
  const wall = wallClockAt(instant, timeZone);
  const asUtc = Date.UTC(
    wall.year,
    wall.month - 1,
    wall.day,
    wall.hour,
    wall.minute,
    wall.second,
    instant.getUTCMilliseconds(),
  );

  return asUtc - instant.getTime();
}

/**
 * Whether `value` names a zone a wall clock can be read in. A bare offset such
 * as `-06:00` is refused although some runtimes accept it: it has no clock
 * changes, so for most customers it would be an hour wrong for half the year.
 */
export function isTimeZone(value: string) {
  if (/^[+-]/.test(value)) {
    return false;
  }

  try {
    formatterFor(value);
    return true;
  } catch {
    return false;
  }
}

/** The zones most customers are in, by the name an advisor would say. */
export const COMMON_TIME_ZONES: ReadonlyArray<{ id: string; label: string }> = [
  { id: "America/New_York", label: "Eastern" },
  { id: "America/Chicago", label: "Central" },
  { id: "America/Denver", label: "Mountain" },
  { id: "America/Phoenix", label: "Arizona" },
  { id: "America/Los_Angeles", label: "Pacific" },
  { id: "America/Anchorage", label: "Alaska" },
  { id: "Pacific/Honolulu", label: "Hawaii" },
];

/** Every other zone this runtime can list; none on a browser too old to list them. */
export function otherTimeZones(): string[] {
  const all = typeof Intl.supportedValuesOf === "function" ? Intl.supportedValuesOf("timeZone") : [];

  return all.filter((zone) => !COMMON_TIME_ZONES.some(({ id }) => id === zone));
}

export function timeZoneLabel(timeZone: string) {
  return COMMON_TIME_ZONES.find(({ id }) => id === timeZone)?.label ?? timeZone.replaceAll("_", " ");
}
