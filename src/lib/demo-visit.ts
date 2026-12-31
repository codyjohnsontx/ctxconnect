/**
 * What tells one demo visitor from the next. They all share one account, so
 * the account cannot: the name each sign-in is given, in the signed session, does.
 */
import type { Prisma } from "@/generated/prisma/client";
import { demoUnbriefedCustomerPhone } from "@/lib/demo-fixtures";

type DemoSession = { isDemo?: boolean; visitId?: string | null; signedInAt?: number | null };

/**
 * This demo visit's name, or null for a real account. A session from before
 * sign-ins were named goes by the moment it began.
 */
export function demoVisit(user: DemoSession): string | null {
  return user.isDemo ? (user.visitId ?? String(user.signedInAt ?? "unknown")) : null;
}

/** Holds the visit that has asked for the unbriefed thread's brief. */
export const DEMO_BRIEF_COOKIE = "attend-demo-brief";

export const demoBriefCookieOptions = {
  httpOnly: true,
  sameSite: "lax",
  secure: process.env.NODE_ENV === "production",
  path: "/",
} as const;

/**
 * The customer whose saved brief this visitor has not asked for yet, or null.
 *
 * The brief is only held back from the page; the row stays in the database for
 * the visitors who have asked and as the fallback when the demo's caps are
 * spent or the provider fails. The cookie names the visit rather than just
 * existing, so a second `View demo` in the same browser starts fresh.
 */
export function heldBackBriefPhone(user: DemoSession, briefCookie: string | undefined): string | null {
  const visit = demoVisit(user);

  return visit !== null && briefCookie !== visit ? demoUnbriefedCustomerPhone : null;
}

/** `scope` without the held-back customer's threads, or `scope` itself when nothing is held back. */
export function withoutHeldBack(
  scope: Prisma.ConversationWhereInput,
  heldBackPhone: string | null,
): Prisma.ConversationWhereInput {
  return heldBackPhone === null ? scope : { AND: [scope, { customer: { phone: { not: heldBackPhone } } }] };
}
