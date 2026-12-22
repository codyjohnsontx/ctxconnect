"use client";

import { useState, useTransition } from "react";
import { Check, Loader2 } from "lucide-react";
import { updateConversation } from "@/app/actions";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Label, Select } from "@/components/ui/field";
import { ConversationStatus, Department, Priority } from "@/generated/prisma/enums";
import { canAccessConversation } from "@/lib/conversation-access";
import {
  adoptSavedValues,
  type ConversationControlValues,
  handOffReason,
  hasUnsavedControlChanges,
} from "@/lib/conversation-controls-state";
import type { AppUser } from "@/lib/data";
import { labelize } from "@/lib/utils";

const departments = Object.values(Department);
const statuses = Object.values(ConversationStatus);
const priorities = Object.values(Priority);

const UNASSIGNED = "unassigned";

// A control's name beside it rather than above it: four rows she can read
// down, instead of a form.
const rowLabelClass = "text-300 font-normal";

type ConversationControlsProps = {
  conversationId: string;
  users: readonly { id: string; name: string | null }[];
  /** What the database currently holds for this thread. */
  saved: ConversationControlValues;
  currentUser: AppUser;
};

/**
 * The thread's assignee, status, priority and department.
 *
 * These were four uncontrolled selects inside a plain `<form action={...}>`,
 * which React resets once the action resolves. The reset restores the values the
 * selects were mounted with, not the ones that were just saved, so a successful
 * save visibly snapped back - and pressing Save a second time, which is exactly
 * what that looks like it needs, wrote the stale values over the real ones. The
 * draft is held here instead so the panel can only ever show a value the
 * database holds or one the advisor has just picked, and Save is offered only
 * when those two differ.
 */
export function ConversationControls({
  conversationId,
  users,
  saved,
  currentUser,
}: ConversationControlsProps) {
  const [state, setState] = useState({ snapshot: saved, draft: saved });
  const [isPending, startTransition] = useTransition();
  const [savedAt, setSavedAt] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Re-seed from the server during render rather than from an effect, so a save
  // - or a change a colleague made to the same thread - lands in the controls
  // without a frame where they disagree with the rest of the page.
  const reconciled = adoptSavedValues(state, saved);

  if (reconciled !== state) {
    setState(reconciled);
  }

  const draft = reconciled.draft;
  const isDirty = hasUnsavedControlChanges(reconciled, saved);

  // The one save that can take the thread away from the person making it: a
  // parts question routed to Parts leaves a service advisor's reach the moment
  // it lands. Worth saying before the click, not after.
  const losesAccess = !canAccessConversation(currentUser, {
    assignedUserId: draft.assignedUserId === UNASSIGNED ? null : draft.assignedUserId,
    department: draft.department,
  });

  function change(patch: Partial<ConversationControlValues>) {
    setSavedAt(false);
    setError(null);
    setState((current) => ({ ...current, draft: { ...current.draft, ...patch } }));
  }

  function save() {
    const payload = new FormData();
    payload.set("conversationId", conversationId);
    payload.set("assignedUserId", draft.assignedUserId);
    payload.set("status", draft.status);
    payload.set("priority", draft.priority);
    payload.set("department", draft.department);

    setError(null);
    startTransition(async () => {
      try {
        await updateConversation(payload);
        setSavedAt(true);
      } catch {
        // A rejected action otherwise leaves the panel looking like the click
        // did nothing, which is the failure this whole component exists to stop.
        setError("That did not save. Check your connection and try again.");
      }
    });
  }

  return (
    <form
      className="space-y-3"
      onSubmit={(event) => {
        event.preventDefault();
        if (isDirty && !isPending) {
          save();
        }
      }}
    >
      {/* Locked while the save is in flight. The payload is built when she
          presses Save, so a value changed after that would be posted as the old
          one and then overwritten by the server's answer when it lands - the
          same silent revert this panel exists to stop, arriving a different way. */}
      <div className="grid grid-cols-[5.5rem_minmax(0,1fr)] items-center gap-x-2 gap-y-2">
        <Label htmlFor="controls-assignee" className={rowLabelClass}>
          Assignee
        </Label>
        <Select
          id="controls-assignee"
          value={draft.assignedUserId}
          disabled={isPending}
          onChange={(event) => change({ assignedUserId: event.target.value })}
        >
          <option value={UNASSIGNED}>Unassigned</option>
          {users.map((user) => (
            <option key={user.id} value={user.id}>
              {user.name}
            </option>
          ))}
        </Select>
        <Label htmlFor="controls-status" className={rowLabelClass}>
          Status
        </Label>
        <Select
          id="controls-status"
          value={draft.status}
          disabled={isPending}
          onChange={(event) => change({ status: event.target.value })}
        >
          {statuses.map((status) => (
            <option key={status} value={status}>
              {labelize(status)}
            </option>
          ))}
        </Select>
        <Label htmlFor="controls-priority" className={rowLabelClass}>
          Priority
        </Label>
        <Select
          id="controls-priority"
          value={draft.priority}
          disabled={isPending}
          onChange={(event) => change({ priority: event.target.value })}
        >
          {priorities.map((priority) => (
            <option key={priority} value={priority}>
              {labelize(priority)}
            </option>
          ))}
        </Select>
        <Label htmlFor="controls-department" className={rowLabelClass}>
          Department
        </Label>
        <Select
          id="controls-department"
          value={draft.department}
          disabled={isPending}
          onChange={(event) => change({ department: event.target.value })}
        >
          {departments.map((department) => (
            <option key={department} value={department}>
              {labelize(department)}
            </option>
          ))}
        </Select>
      </div>

      {isDirty && losesAccess ? (
        <Alert variant="warning" inline>
          {handOffReason(draft, saved) === "department"
            ? `Saving hands this conversation to ${labelize(draft.department)}.`
            : "Saving takes this conversation off you."}{" "}
          It leaves your inbox and you will not be able to open it again.
        </Alert>
      ) : null}

      {/* Offered only while there is something to save: a disabled button
          on every thread she opens is a control that never does anything. */}
      {isDirty || isPending ? (
        <Button type="submit" variant="secondary" className="w-full" disabled={isPending}>
          {isPending ? (
            <>
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
              Saving
            </>
          ) : (
            "Save controls"
          )}
        </Button>
      ) : null}

      {error ? (
        <p className="text-200 text-critical">{error}</p>
      ) : savedAt && !isDirty ? (
        <p className="flex items-center gap-1 text-200 text-success">
          <Check className="h-3 w-3 shrink-0" />
          Saved.
        </p>
      ) : !isDirty ? (
        <p className="text-200 text-text-muted">Everything here is saved.</p>
      ) : null}
    </form>
  );
}
