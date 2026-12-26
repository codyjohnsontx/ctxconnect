"use client";

import { useState } from "react";
import { LocalTimestamp } from "@/components/local-timestamp";
import { Button } from "@/components/ui/button";
import { CONSENT_HISTORY_SHORT, type ConsentHistoryEntry } from "@/lib/consent-history";
import { cn } from "@/lib/utils";

/**
 * Every event of the customer's consent ledger, oldest first, under the
 * customer's details: what it did, when, how, the evidence and who recorded
 * it. The words and the order come from `consentHistory`, which reads the
 * ledger, so the last line here is what the badge above it rests on.
 *
 * A long history opens on its latest few events, which are the ones the
 * current status follows from, with a button for the earlier ones.
 */
export function ConsentHistory({ entries }: { entries: ConsentHistoryEntry[] | null }) {
  const [showAll, setShowAll] = useState(false);
  const earlier = entries ? Math.max(entries.length - CONSENT_HISTORY_SHORT, 0) : 0;
  const shown = entries && !showAll ? entries.slice(earlier) : (entries ?? []);

  return (
    <section aria-labelledby="consent-history-title" className="space-y-2">
      <h4 id="consent-history-title" className="text-200 font-medium text-text-muted">
        Consent history
      </h4>
      {entries === null ? (
        <p role="status" className="text-200 text-critical">
          The consent history could not be read. Reload the page to try again.
        </p>
      ) : entries.length === 0 ? (
        <p className="text-200 text-text-muted">Nothing recorded yet.</p>
      ) : (
        <>
          {earlier > 0 ? (
            <Button
              type="button"
              variant="tertiary"
              size="sm"
              className="-ml-2"
              aria-expanded={showAll}
              aria-controls="consent-history-list"
              onClick={() => setShowAll((current) => !current)}
            >
              {showAll
                ? `Show only the latest ${CONSENT_HISTORY_SHORT}`
                : `Show ${earlier} earlier ${earlier === 1 ? "event" : "events"}`}
            </Button>
          ) : null}
          {/* The role is said out loud: a list with its markers reset loses it in Safari. */}
          <ol id="consent-history-list" role="list" className="space-y-2.5">
            {shown.map((entry) => (
              <li key={entry.id} className="min-w-0 space-y-0.5 border-l-2 border-border pl-2.5">
                <div className="flex flex-wrap items-baseline gap-x-1.5">
                  <span className={cn("font-medium", entry.tone === "critical" ? "text-critical" : "text-success")}>
                    {entry.label}
                  </span>
                  <span className="text-200 text-text-muted">
                    <LocalTimestamp value={entry.occurredAt} />
                  </span>
                </div>
                <p className="first-letter:uppercase">{entry.reason}</p>
                {entry.evidence ? (
                  <p className="whitespace-pre-wrap break-words text-text-muted">{entry.evidence}</p>
                ) : entry.evidenceWithheld ? (
                  <p className="text-text-muted">The evidence is on a conversation you cannot open.</p>
                ) : null}
                <p className="text-200 text-text-muted">
                  {entry.recordedBy ? (
                    <>
                      Recorded by {entry.recordedBy} on <LocalTimestamp value={entry.recordedAt} />
                    </>
                  ) : (
                    "Recorded by Attend"
                  )}
                </p>
              </li>
            ))}
          </ol>
        </>
      )}
    </section>
  );
}
