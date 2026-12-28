"use client";

import { useActionState } from "react";
import { updateStaffUserStatus } from "@/app/actions";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";

/**
 * Deactivate or Reactivate, on one staff row in Settings. A client component so
 * a change that did not save says so on the row it was pressed on, rather than
 * on Next's error page.
 */
export function StaffStatusForm({ userId, active }: { userId: string; active: boolean }) {
  const [result, submit, isPending] = useActionState(updateStaffUserStatus, null);

  return (
    <form action={submit} className="grid gap-2">
      <input type="hidden" name="userId" value={userId} />
      <input type="hidden" name="active" value={active ? "false" : "true"} />
      <Button type="submit" variant="secondary" className="w-full" disabled={isPending}>
        {active ? "Deactivate" : "Reactivate"}
      </Button>
      {result && !result.ok ? (
        <Alert variant="critical" inline role="alert">
          {result.message}
        </Alert>
      ) : null}
    </form>
  );
}
