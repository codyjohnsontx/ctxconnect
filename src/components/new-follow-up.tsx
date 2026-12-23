"use client";

import { useEffect, useId, useRef, useState } from "react";
import { Plus } from "lucide-react";
import { createTask } from "@/app/actions";
import { FollowUpDueDate } from "@/components/follow-up-due-date";
import { Button } from "@/components/ui/button";
import { Input, Select, Textarea } from "@/components/ui/field";
import { SectionHeader } from "@/components/ui/section-header";
import { Department, Priority } from "@/generated/prisma/enums";
import { SHOW_FOLLOW_UP_FORM_EVENT } from "@/lib/brief-forms";
import { labelize } from "@/lib/utils";

const departments = Object.values(Department);
const priorities = Object.values(Priority);

type NewFollowUpProps = {
  customerId: string;
  conversationId: string;
  /** How many follow-ups are open on this thread, shown beside the title. */
  openCount: number;
  users: readonly { id: string; name: string | null }[];
  /** What the form starts on: the thread's own assignee, department and priority. */
  defaults: { assignedUserId: string; department: string; priority: string };
};

/**
 * The Follow-ups section's heading and the form behind its New button.
 *
 * The form used to sit open at the foot of the panel whether or not she was
 * writing a follow-up. It is the same form with the same fields; it stays
 * mounted while closed so the brief's "Use as follow-up" has a title field to
 * fill, and it closes once the follow-up is written because the card that
 * appears in the list under it is the confirmation.
 */
export function NewFollowUp({ customerId, conversationId, openCount, users, defaults }: NewFollowUpProps) {
  const [open, setOpen] = useState(false);
  const formId = useId();
  const titleRef = useRef<HTMLInputElement>(null);

  function show() {
    setOpen(true);
    // After the render that unhides the form, so the field can take focus.
    requestAnimationFrame(() => titleRef.current?.focus());
  }

  useEffect(() => {
    window.addEventListener(SHOW_FOLLOW_UP_FORM_EVENT, show);

    return () => window.removeEventListener(SHOW_FOLLOW_UP_FORM_EVENT, show);
  }, []);

  async function add(formData: FormData) {
    await createTask(formData);
    setOpen(false);
  }

  return (
    <>
      <SectionHeader
        title={
          <>
            Follow-ups
            {openCount > 0 ? <span className="ml-1 font-normal text-text-muted">{openCount}</span> : null}
          </>
        }
        trailing={
          <Button
            variant="tertiary"
            size="sm"
            aria-expanded={open}
            aria-controls={formId}
            onClick={() => (open ? setOpen(false) : show())}
          >
            <Plus className="size-3.5" aria-hidden="true" />
            New
          </Button>
        }
      />
      <form id={formId} hidden={!open} action={add} className="flex flex-col gap-2 rounded-lg border border-border bg-surface-raised p-3">
        <input type="hidden" name="customerId" value={customerId} />
        <input type="hidden" name="conversationId" value={conversationId} />
        <input type="hidden" name="aiInsightId" data-ai-follow-up-insight />
        <Input ref={titleRef} name="title" placeholder="Task title" aria-label="Task title" required />
        <Textarea name="description" placeholder="Optional details" aria-label="Details" className="min-h-8" />
        <Select name="assignedUserId" defaultValue={defaults.assignedUserId} aria-label="Assignee">
          <option value="unassigned">Unassigned</option>
          {users.map((user) => (
            <option key={user.id} value={user.id}>
              {user.name}
            </option>
          ))}
        </Select>
        <div className="grid grid-cols-2 gap-2">
          <Select name="department" defaultValue={defaults.department} aria-label="Department">
            {departments.map((department) => (
              <option key={department} value={department}>
                {labelize(department)}
              </option>
            ))}
          </Select>
          <Select name="priority" defaultValue={defaults.priority} aria-label="Priority">
            {priorities.map((priority) => (
              <option key={priority} value={priority}>
                {labelize(priority)}
              </option>
            ))}
          </Select>
        </div>
        {/* Her clock, not the server's: the picker's value carries no
            offset, so both the default and the conversion belong in the
            browser. */}
        <FollowUpDueDate />
        <div className="flex gap-2">
          <Button type="submit" variant="secondary" className="flex-1">
            Add follow-up
          </Button>
          <Button variant="tertiary" onClick={() => setOpen(false)}>
            Cancel
          </Button>
        </div>
      </form>
    </>
  );
}
