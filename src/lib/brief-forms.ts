/**
 * How the brief's "Use note" and "Use as follow-up" bring the form each one
 * fills into view.
 *
 * The note box lives in the composer and the follow-up form behind the
 * Follow-ups section's New button, both closed until asked for and neither a
 * child of the brief. The brief fills the field, as it always has, and then
 * says so here; the form's owner opens it and puts the cursor in it. Same
 * shape as `use-reply.ts`, for the same reason: siblings under a server
 * component with no client parent between them.
 */
export const SHOW_NOTE_EVENT = "attend:show-note";
export const SHOW_FOLLOW_UP_FORM_EVENT = "attend:show-follow-up-form";

/** Asks the composer to show its internal note box. */
export function showNoteBox() {
  window.dispatchEvent(new Event(SHOW_NOTE_EVENT));
}

/** Asks the Follow-ups section to show its create form. */
export function showFollowUpForm() {
  window.dispatchEvent(new Event(SHOW_FOLLOW_UP_FORM_EVENT));
}
