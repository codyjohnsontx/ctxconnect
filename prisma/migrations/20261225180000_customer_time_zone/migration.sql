-- The zone the customer's own clock is in, for quiet hours (src/lib/contact-window.ts).
-- NULL means the dealership's zone, so every existing customer keeps the store's hours.
-- Additive: one nullable column, no row is rewritten. It has to run before the code that reads it.
ALTER TABLE "Customer" ADD COLUMN IF NOT EXISTS "timeZone" TEXT;
