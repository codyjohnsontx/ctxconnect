import { Prisma } from "@/generated/prisma/client";

type DriverCause = { originalCode?: unknown; constraint?: { fields?: unknown } };

/** What Postgres itself said, which the driver adapter carries inside Prisma's error, or as its own. */
function driverCause(error: unknown): DriverCause | undefined {
  if (error instanceof Prisma.PrismaClientKnownRequestError) {
    return (error.meta?.driverAdapterError as { cause?: DriverCause } | undefined)?.cause;
  }

  return error instanceof Error ? (error.cause as DriverCause | undefined) : undefined;
}

/**
 * Whether Postgres refused a write as a duplicate, and, when a column is named,
 * whether that column's own unique constraint is the one that refused it.
 *
 * A raw statement reports the refusal as P2010 with the SQLSTATE inside; only a
 * model query translates it to P2002. The driver adapter leaves `meta.target`
 * unset and names the columns as Postgres prints them, a mixed-case one quoted.
 */
export function isUniqueViolation(error: unknown, column?: string) {
  const cause = driverCause(error);

  if (!(error instanceof Prisma.PrismaClientKnownRequestError)) {
    return false;
  }

  if (error.code !== "P2002" && cause?.originalCode !== "23505") {
    return false;
  }

  const fields = cause?.constraint?.fields;

  return !column || (Array.isArray(fields) && fields.length === 1 && fields[0].replaceAll('"', "") === column);
}

/**
 * Prisma's code and Postgres' SQLSTATE, whichever there are, or the error's
 * name. The only part of a database error that is safe to log: its message and
 * details can quote the row that was refused, and with it a customer's words.
 */
export function databaseErrorCode(error: unknown) {
  const codes = [(error as { code?: unknown } | null)?.code, driverCause(error)?.originalCode].filter(
    (code) => typeof code === "string",
  );

  return codes.join("/") || (error instanceof Error ? error.name : "unknown");
}
