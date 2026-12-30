/**
 * How the brief's "Use reply" reaches the message box.
 *
 * The brief and the composer are siblings under a server component, with no
 * client parent to hold the draft between them, so the reply travels as a
 * window event the composer for that thread answers.
 */
import type { Draft } from "@/lib/drafts";
import { blankFor } from "@/lib/templates";

export const USE_REPLY_EVENT = "attend:use-reply";

export type UseReplyDetail = { conversationId: string; reply: string };

/**
 * Hands a reply to the thread's message box. False when no box took it: the
 * one on screen is locked while a text is going out.
 */
export function offerReply(detail: UseReplyDetail): boolean {
  // dispatchEvent answers false when a listener called preventDefault, which
  // is how the composer says it took the reply.
  return !window.dispatchEvent(new CustomEvent<UseReplyDetail>(USE_REPLY_EVENT, { detail, cancelable: true }));
}

/** Whether the reply stands on lines of its own, not as words inside a longer sentence. */
function holdsReply(body: string, reply: string) {
  const lines = (text: string) => `\n${text.trim().replace(/[^\S\n]+\n/g, "\n")}\n`;

  return lines(body).includes(lines(reply));
}

/** The names a brief leaves blank in its reply when they are not on file. */
const BRIEF_BLANKS = [blankFor("dealershipName"), blankFor("customerName")];

/** The draft, holding Send on each blank a brief can leave whenever its text contains it. */
export function withBriefBlanks(draft: Draft): Draft {
  const missing = BRIEF_BLANKS.filter((blank) => draft.body.includes(blank) && !draft.blanks.includes(blank));

  return missing.length > 0 ? { ...draft, blanks: [...draft.blanks, ...missing] } : draft;
}

/**
 * The draft with the suggested reply in it. Words already in the box are never
 * replaced: the reply goes under them, so there is nothing to undo, and the
 * blanks a template left there still hold Send, as do those a brief leaves in
 * the reply for a customer or dealership with no name on file. A second press
 * changes nothing.
 */
export function draftWithReply(draft: Draft, reply: string): Draft {
  if (!draft.body.trim()) {
    return withBriefBlanks({ body: reply, blanks: [] });
  }

  if (holdsReply(draft.body, reply)) {
    return withBriefBlanks(draft);
  }

  return withBriefBlanks({ body: `${draft.body.trimEnd()}\n\n${reply}`, blanks: draft.blanks });
}
