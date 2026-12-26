"use client";

import { type ReactNode, useState, useSyncExternalStore, useTransition } from "react";
import { Check, Clock, Loader2, type LucideIcon, Mail, MessageCircle, Phone, ShieldCheck, StickyNote, UserPen } from "lucide-react";
import { updateCustomerProfile } from "@/app/actions";
import { LocalTimestamp } from "@/components/local-timestamp";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input, Label, Select, Textarea } from "@/components/ui/field";
import type { ConsentDescription } from "@/lib/consent";
import {
  CUSTOMER_NAME_MAX_LENGTH,
  CUSTOMER_NOTES_MAX_LENGTH,
  UNNAMED_CUSTOMER_PROMPT,
  checkCustomerProfile,
  customerProfileDraft,
  isSameCustomerProfile,
  isUnnamedCustomer,
  preferredContactLabel,
} from "@/lib/customer-identity";
import { COMMON_TIME_ZONES, timeZoneLabel } from "@/lib/time-zones";
import { formatPhone } from "@/lib/utils";

type CustomerProfileCustomer = {
  id: string;
  name: string;
  phone: string;
  email: string | null;
  notes: string | null;
  timeZone: string | null;
  preferredContactMethod: string;
};

type CustomerProfileProps = {
  customer: CustomerProfileCustomer;
  /** From `describeConsent`, the same description the thread header's badge shows. */
  consent: ConsentDescription;
};

/**
 * The customer's own details, and the only place in Attend they can be
 * corrected. It opens straight into the form while the customer is still
 * carrying the name the inbound webhook made up for them, because that name is
 * about to be texted back to them by every template.
 */
export function CustomerProfile({ customer, consent }: CustomerProfileProps) {
  const saved = customerProfileDraft(customer);
  const unnamed = isUnnamedCustomer(customer.name, customer.phone);

  const [snapshot, setSnapshot] = useState(saved);
  const [draft, setDraft] = useState(saved);
  const [isEditing, setIsEditing] = useState(unnamed);
  const [isPending, startTransition] = useTransition();
  const [justSaved, setJustSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Re-seeded during render rather than from an effect, so a save - or a
  // colleague's edit landing on the same customer - is in the fields before
  // they are painted rather than a frame after. This is the same trap the
  // conversation controls fell into: an uncontrolled form restores the values
  // it mounted with, so a saved name snaps back and a second press writes the
  // stale one over the real one.
  if (!isSameCustomerProfile(snapshot, saved)) {
    setSnapshot(saved);
    setDraft(saved);
  }

  const isDirty = !isSameCustomerProfile(draft, saved);

  function change(patch: Partial<typeof draft>) {
    setJustSaved(false);
    setError(null);
    setDraft((current) => ({ ...current, ...patch }));
  }

  function save() {
    const checked = checkCustomerProfile(draft);

    if (!checked.ok) {
      setError(checked.message);
      return;
    }

    const payload = new FormData();
    payload.set("customerId", customer.id);
    payload.set("name", draft.name);
    payload.set("email", draft.email);
    payload.set("notes", draft.notes);
    payload.set("timeZone", draft.timeZone);

    setError(null);
    startTransition(async () => {
      try {
        const result = await updateCustomerProfile(payload);

        if (!result.ok) {
          setError(result.message);
          return;
        }

        setJustSaved(true);
        setIsEditing(false);
      } catch {
        setError("That did not save. Check your connection and try again.");
      }
    });
  }

  if (!isEditing) {
    return (
      <div className="flex flex-col gap-2">
        <IconDetail icon={Phone} label="Phone">
          {formatPhone(customer.phone)}
        </IconDetail>
        <IconDetail icon={Mail} label="Email">
          {customer.email ?? <span className="text-text-muted">No email</span>}
        </IconDetail>
        <IconDetail icon={MessageCircle} label="Preferred contact">
          Prefers {preferredContactLabel(customer.preferredContactMethod).toLowerCase()}
        </IconDetail>
        <IconDetail icon={Clock} label="Time zone">
          {customer.timeZone?.trim() ? `${timeZoneLabel(customer.timeZone.trim())} time` : "Same time zone as the store"}
        </IconDetail>
        <IconDetail icon={ShieldCheck} label="SMS consent">
          <ConsentDetail consent={consent} />
        </IconDetail>
        <IconDetail icon={StickyNote} label="Notes">
          <span className="whitespace-pre-wrap">
            {customer.notes ?? <span className="text-text-muted">No notes yet.</span>}
          </span>
        </IconDetail>
        <div className="flex items-center gap-2">
          <Button type="button" variant="tertiary" size="sm" className="-ml-2" onClick={() => setIsEditing(true)}>
            <UserPen className="h-3.5 w-3.5" />
            Edit details
          </Button>
          {justSaved ? (
            <span className="flex items-center gap-1 text-200 text-success">
              <Check className="h-3 w-3 shrink-0" />
              Saved.
            </span>
          ) : null}
        </div>
      </div>
    );
  }

  return (
    <form
      className="space-y-3 rounded-lg border border-border bg-surface-raised p-3"
      onSubmit={(event) => {
        event.preventDefault();
        if (!isPending) {
          save();
        }
      }}
    >
      {unnamed ? (
        <Alert variant="warning" inline>
          {UNNAMED_CUSTOMER_PROMPT}
        </Alert>
      ) : null}

      <div className="space-y-1.5">
        <Label htmlFor="customer-name">Name</Label>
        <Input
          id="customer-name"
          name="name"
          value={draft.name}
          maxLength={CUSTOMER_NAME_MAX_LENGTH}
          autoComplete="off"
          placeholder="Who is this?"
          onChange={(event) => change({ name: event.target.value })}
        />
      </div>

      <div className="space-y-1.5">
        <Label htmlFor="customer-email">Email</Label>
        <Input
          id="customer-email"
          name="email"
          type="email"
          value={draft.email}
          autoComplete="off"
          placeholder="Optional"
          onChange={(event) => change({ email: event.target.value })}
        />
      </div>

      <div className="space-y-1.5">
        <Label htmlFor="customer-time-zone">Time zone</Label>
        <TimeZoneSelect value={draft.timeZone} onChange={(timeZone) => change({ timeZone })} />
        <p id="customer-time-zone-hint" className="text-200 text-text-muted">
          The store can start a text only during texting hours on their clock.
        </p>
      </div>

      <div className="space-y-1.5">
        <Label htmlFor="customer-notes">Notes</Label>
        <Textarea
          id="customer-notes"
          name="notes"
          value={draft.notes}
          maxLength={CUSTOMER_NOTES_MAX_LENGTH}
          placeholder="What the next person picking up this thread should know."
          onChange={(event) => change({ notes: event.target.value })}
        />
      </div>

      <Detail label="Phone" value={formatPhone(customer.phone)} />
      <Detail label="Preferred contact" value={preferredContactLabel(customer.preferredContactMethod)} />
      <Detail label="SMS consent" value={<ConsentDetail consent={consent} />} />

      <div className="flex items-center gap-2">
        <Button type="submit" variant="secondary" size="sm" disabled={!isDirty || isPending}>
          {isPending ? (
            <>
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
              Saving
            </>
          ) : (
            "Save details"
          )}
        </Button>
        {/* Not offered while the customer is still un-named: there is nothing
            to go back to, and a cancel that leaves "Unknown 9911" on the thread
            reads as a way to keep it. */}
        {unnamed ? null : (
          <Button
            type="button"
            variant="tertiary"
            size="sm"
            disabled={isPending}
            onClick={() => {
              setDraft(saved);
              setError(null);
              setIsEditing(false);
            }}
          >
            Cancel
          </Button>
        )}
      </div>

      {error ? <p className="text-200 text-critical">{error}</p> : null}
    </form>
  );
}

const noStoreToSubscribeTo = () => () => {};
const NO_ZONES: readonly string[] = [];
let otherZones: readonly string[] | null = null;

/** Every other zone this browser knows, read once so the list is one stable value. */
function readOtherZones() {
  otherZones ??= Intl.supportedValuesOf("timeZone").filter((zone) => !COMMON_TIME_ZONES.some(({ id }) => id === zone));

  return otherZones;
}

/**
 * The store's zone, the common US ones, then every other zone. The long list is
 * the browser's own and is filled in after hydration, because the server's may
 * differ and the form can be open on the first render.
 */
function TimeZoneSelect({ value, onChange }: { value: string; onChange: (timeZone: string) => void }) {
  const others = useSyncExternalStore(noStoreToSubscribeTo, readOtherZones, () => NO_ZONES);
  // A stored zone neither list has - an older alias, or one nobody can read -
  // is still what is saved, so the control says so instead of showing the store's.
  const listed = !value || COMMON_TIME_ZONES.some(({ id }) => id === value) || others.includes(value);

  return (
    <Select
      id="customer-time-zone"
      name="timeZone"
      aria-describedby="customer-time-zone-hint"
      value={value}
      onChange={(event) => onChange(event.target.value)}
    >
      <option value="">Same as the store</option>
      {listed ? null : <option value={value}>{timeZoneLabel(value)}</option>}
      <optgroup label="United States">
        {COMMON_TIME_ZONES.map(({ id, label }) => (
          <option key={id} value={id}>
            {label}
          </option>
        ))}
      </optgroup>
      <optgroup label="Other time zones">
        {others.map((zone) => (
          <option key={zone} value={zone}>
            {timeZoneLabel(zone)}
          </option>
        ))}
      </optgroup>
    </Select>
  );
}

/**
 * One fact about the customer as an icon and its value. The icon stands in
 * for the label a sighted advisor no longer needs on every thread; the label
 * is still there for a screen reader.
 */
function IconDetail({ icon: Icon, label, children }: { icon: LucideIcon; label: string; children: ReactNode }) {
  return (
    <div className="flex items-start gap-2.5">
      <Icon className="mt-0.5 size-3.5 shrink-0 text-text-faint" aria-hidden="true" />
      <span className="sr-only">{label}:</span>
      <div className="min-w-0 break-words">{children}</div>
    </div>
  );
}

function Detail({ label, value }: { label: string; value: ReactNode }) {
  return (
    <div>
      <div className="text-200 text-text-muted">{label}</div>
      <div className="break-words">{value}</div>
    </div>
  );
}

// "Texting allowed since <when> - they texted first". The moment is printed on
// the reader's clock, never the server's.
function ConsentDetail({ consent }: { consent: ConsentDescription }) {
  return (
    <span className={consent.tone === "critical" ? "text-critical" : undefined}>
      {consent.label}
      {consent.since ? (
        <>
          {" since "}
          <LocalTimestamp value={consent.since} />
        </>
      ) : null}
      {consent.reason ? ` - ${consent.reason}` : null}
    </span>
  );
}
