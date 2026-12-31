import { AsyncLocalStorage } from "node:async_hooks";
import { createRequire } from "node:module";
import { encode } from "next-auth/jwt";

/**
 * One browser, for a test that calls a route handler directly.
 *
 * Outside a request Next's `cookies()` and `headers()` throw, so they are
 * swapped for this browser's own. Everything behind them is real: the session
 * is a signed NextAuth token and the account is read from the database, so a
 * route decides who is asking exactly as it does in the app. `revalidatePath()`
 * throws there too, and has no page cache to clear.
 */
const require = createRequire(import.meta.url);
(require("next/cache") as Record<string, unknown>).revalidatePath = () => {};
const nextHeaders = require("next/headers") as Record<string, unknown>;

export type Browser = Map<string, string>;

// Per call rather than one for the module, so several browsers can ask at once.
const asking = new AsyncLocalStorage<Browser>();
const jar = () => asking.getStore() ?? new Map<string, string>();

nextHeaders.headers = async () => new Headers();
nextHeaders.cookies = async () => {
  const browser = jar();

  return {
    get: (name: string) => (browser.has(name) ? { name, value: browser.get(name) as string } : undefined),
    getAll: () => [...browser].map(([name, value]) => ({ name, value })),
    set: (name: string, value: string) => void browser.set(name, value),
  };
};

/** A browser signed in as this account, at this moment. */
export async function signIn(account: { id: string; isDemo: boolean; signedInAt?: number }): Promise<Browser> {
  process.env.NEXTAUTH_SECRET = "test-secret";
  process.env.NEXTAUTH_URL = "http://localhost";

  const token = await encode({
    secret: "test-secret",
    token: { id: account.id, isDemo: account.isDemo, signedInAt: account.signedInAt ?? Date.now() },
  });

  return new Map([["next-auth.session-token", token]]);
}

/** Runs a server action or a page as that browser, keeping any cookie it sets. */
export function runAs<Result>(browser: Browser, run: () => Promise<Result>): Promise<Result> {
  return asking.run(browser, run);
}

/** Calls a route's POST as that browser, keeping any cookie the route sets. */
export function postAs(browser: Browser, post: (request: Request) => Promise<Response>, body: unknown) {
  return runAs(browser, () => post(new Request("http://localhost/", { method: "POST", body: JSON.stringify(body) })));
}
