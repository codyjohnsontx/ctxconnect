"use client";

import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import Script from "next/script";
import { signIn } from "next-auth/react";
import { useRouter, useSearchParams } from "next/navigation";
import { Button } from "@/components/ui/button";
import { Input, Label } from "@/components/ui/field";
import { awaitTurnstileToken } from "@/lib/turnstile-deadline";

type TurnstileRenderOptions = {
  sitekey: string;
  callback?: (token: string) => void;
  "expired-callback"?: () => void;
  "error-callback"?: () => void;
  "before-interactive-callback"?: () => void;
};

declare global {
  interface Window {
    turnstile?: {
      render: (element: HTMLElement, options: TurnstileRenderOptions) => string;
      reset: (widgetId?: string) => void;
    };
  }
}

type LoginFormProps = {
  demoEnabled: boolean;
  turnstileSiteKey: string | null;
};

export function LoginForm({ demoEnabled, turnstileSiteKey }: LoginFormProps) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [demoLoading, setDemoLoading] = useState(false);
  const [turnstileToken, setTurnstileToken] = useState<string | null>(null);
  const [turnstileFailed, setTurnstileFailed] = useState(false);
  const [turnstileInteractive, setTurnstileInteractive] = useState(false);
  const turnstileRef = useRef<HTMLDivElement | null>(null);
  const widgetIdRef = useRef<string | null>(null);

  const requestedCallbackUrl = searchParams.get("callbackUrl");
  const staffCallbackUrl = requestedCallbackUrl ?? "/inbox";
  // The demo signs in as the service advisor and lands in her inbox, because
  // the service advisor is the product's primary user.
  const demoCallbackUrl = requestedCallbackUrl ?? "/inbox";
  const turnstileActive = demoEnabled && Boolean(turnstileSiteKey);
  const demoReady = !turnstileActive || Boolean(turnstileToken);

  const renderTurnstile = useCallback(() => {
    if (
      !turnstileActive ||
      !turnstileSiteKey ||
      !turnstileRef.current ||
      !window.turnstile ||
      widgetIdRef.current !== null
    ) {
      return;
    }

    widgetIdRef.current = window.turnstile.render(turnstileRef.current, {
      sitekey: turnstileSiteKey,
      callback: (token: string) => {
        setTurnstileToken(token);
        setTurnstileFailed(false);
      },
      "expired-callback": () => {
        setTurnstileToken(null);
        setTurnstileInteractive(false);
      },
      // A challenge waiting on the visitor's click has not failed, so stop the
      // deadline and drop a line it may already have shown.
      "before-interactive-callback": () => {
        setTurnstileInteractive(true);
        setTurnstileFailed(false);
      },
      "error-callback": () => {
        setTurnstileToken(null);
        setTurnstileFailed(true);
      },
    });
  }, [turnstileActive, turnstileSiteKey]);

  useEffect(() => {
    renderTurnstile();
  }, [renderTurnstile]);

  // A check that never completes fires no callback, so give it a deadline.
  useEffect(
    () =>
      awaitTurnstileToken(
        {
          active: turnstileActive,
          token: turnstileToken,
          failed: turnstileFailed,
          interactive: turnstileInteractive,
        },
        () => setTurnstileFailed(true),
      ),
    [turnstileActive, turnstileToken, turnstileFailed, turnstileInteractive],
  );

  function resetTurnstile() {
    setTurnstileToken(null);
    setTurnstileFailed(false);
    setTurnstileInteractive(false);

    if (turnstileActive && window.turnstile && widgetIdRef.current !== null) {
      window.turnstile.reset(widgetIdRef.current);
    }
  }

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const formData = new FormData(event.currentTarget);

    setLoading(true);
    setError(null);

    const result = await signIn("credentials", {
      email: String(formData.get("email") ?? ""),
      password: String(formData.get("password") ?? ""),
      redirect: false,
      callbackUrl: staffCallbackUrl,
    });

    setLoading(false);

    if (result?.error) {
      setError("Invalid email or password.");
      return;
    }

    router.push(result?.url ?? staffCallbackUrl);
    router.refresh();
  }

  async function onDemoClick() {
    setDemoLoading(true);
    setError(null);

    try {
      const result = await signIn("demo", {
        turnstileToken: turnstileToken ?? "",
        redirect: false,
        callbackUrl: demoCallbackUrl,
      });

      if (result?.error) {
        setError("Demo sign-in failed. Please try again.");
        resetTurnstile();
        return;
      }

      router.push(result?.url ?? demoCallbackUrl);
      router.refresh();
    } catch {
      setError("Demo sign-in failed. Please try again.");
      resetTurnstile();
    } finally {
      setDemoLoading(false);
    }
  }

  return (
    <form onSubmit={onSubmit} className="space-y-4">
      <div className="space-y-2">
        <Label htmlFor="email">Email</Label>
        <Input id="email" name="email" type="email" required />
      </div>
      <div className="space-y-2">
        <Label htmlFor="password">Password</Label>
        <Input id="password" name="password" type="password" required />
      </div>
      {error ? <p className="text-200 text-critical">{error}</p> : null}
      <Button type="submit" className="w-full" disabled={loading}>
        {loading ? "Signing in..." : "Sign in"}
      </Button>
      {demoEnabled ? (
        <>
          <div className="flex items-center gap-3 text-200 text-text-muted">
            <span className="h-px flex-1 bg-border" />
            or
            <span className="h-px flex-1 bg-border" />
          </div>
          <Button
            type="button"
            variant="secondary"
            className="w-full"
            onClick={onDemoClick}
            disabled={demoLoading || !demoReady}
          >
            {demoLoading ? "Opening demo..." : "View demo"}
          </Button>
          {turnstileFailed ? (
            <p role="alert" className="text-200 text-critical">
              The security check did not complete. Reload the page or try another browser.
            </p>
          ) : null}
          <p className="text-200 text-text-muted">
            Signs you in as a service advisor and opens her ranked inbox. Seeded data; no account needed.
          </p>
          {turnstileActive ? (
            <>
              <div ref={turnstileRef} className="flex justify-center" />
              <Script
                src="https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit"
                strategy="afterInteractive"
                onLoad={renderTurnstile}
                onError={() => setTurnstileFailed(true)}
              />
            </>
          ) : null}
        </>
      ) : null}
    </form>
  );
}
