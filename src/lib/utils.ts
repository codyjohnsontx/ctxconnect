import { clsx, type ClassValue } from "clsx";
import { extendTailwindMerge } from "tailwind-merge";

const twMerge = extendTailwindMerge({
  extend: {
    theme: {
      text: ["100", "200", "300", "400", "500", "600", "700", "800", "900"],
      shadow: ["low", "mid"],
    },
  },
});

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

export function labelize(value: string) {
  return value
    .toLowerCase()
    .split("_")
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

const timestampStyle = { dateStyle: "medium", timeStyle: "short" } as const;
const timestampFormat = new Intl.DateTimeFormat("en-US", timestampStyle);

/**
 * A date and a time, for facts an admin has to be able to compare - such as
 * when an account lost access against when it was last seen using it. On the
 * reader's clock, or on `timeZone`'s when it is given.
 */
export function formatTimestamp(value: Date, timeZone?: string) {
  const format = timeZone ? new Intl.DateTimeFormat("en-US", { ...timestampStyle, timeZone }) : timestampFormat;

  return format.format(value);
}

export function formatPhone(phone: string) {
  const digits = phone.replace(/\D/g, "");

  if (digits.length === 11 && digits.startsWith("1")) {
    return `(${digits.slice(1, 4)}) ${digits.slice(4, 7)}-${digits.slice(7)}`;
  }

  if (digits.length === 10) {
    return `(${digits.slice(0, 3)}) ${digits.slice(3, 6)}-${digits.slice(6)}`;
  }

  return phone;
}
