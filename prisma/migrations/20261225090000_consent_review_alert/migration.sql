-- The alert for a text that may be a stop request in other words (src/lib/consent-review.ts).
-- Additive: no row and no column changes. It has to run before the code that writes the value,
-- which `pnpm build` does (`prisma migrate deploy`, then `next build`).
ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'CONSENT_REVIEW';
