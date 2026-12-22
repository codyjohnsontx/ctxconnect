"use client";

import { type ReactNode, useState, useTransition } from "react";
import { Loader2, Sparkles } from "lucide-react";
import { runAiBriefPass } from "@/app/actions";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";

/**
 * Lets a person run the ambient AI pass over this queue now. The result line is
 * deliberately plain: a pass that briefed nothing, or failed, says so rather
 * than looking like it worked.
 *
 * Rendered only while AI is configured. Without a key the inbox keeps the
 * briefs it already has and says nothing about the ones it cannot write: a
 * banner naming an environment variable is noise to anyone but the operator.
 *
 * Shares a row with the heading it sits beside, which is why it takes one: the
 * result line goes under the whole row rather than under the button.
 */
export function RunBriefPass({ heading }: { heading: ReactNode }) {
  const [message, setMessage] = useState<string | null>(null);
  const [isPending, startTransition] = useTransition();

  function runPass() {
    setMessage(null);
    startTransition(async () => {
      try {
        setMessage(await runAiBriefPass());
      } catch {
        // A rejected action leaves no result line at all, so the button looks
        // like it did nothing. Session expiry, a dropped connection and a server
        // error all land here and all deserve to be visible. What it must not
        // claim is that nothing ran: the pass commits each brief as it goes, so
        // work may already be saved that this reply never made it back to report.
        setMessage("The pass did not report back, so some briefs may already be saved. Reload to see where it got to.");
      }
    });
  }

  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center justify-between gap-2">
        {heading}
        <Button onClick={runPass} disabled={isPending} variant="secondary" size="sm" className="shrink-0">
          {isPending ? <Loader2 className="size-3.5 animate-spin" /> : <Sparkles className="size-3.5 text-accent" />}
          {isPending ? "Running" : "Run pass"}
        </Button>
      </div>
      {message ? (
        <Alert variant="info" inline>
          {message}
        </Alert>
      ) : null}
    </div>
  );
}
