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

/** The draft, holding Send on the dealership name's blank whenever its text contains it. */
export function withDealershipBlank(draft: Draft): Draft {
  const blank = blankFor("dealershipName");

  if (!draft.body.includes(blank) || draft.blanks.includes(blank)) {
    return draft;
  }

  return { ...draft, blanks: [...draft.blanks, blank] };
}

/**
 * The draft with the suggested reply in it. Words already in the box are never
 * replaced: the reply goes under them, so there is nothing to undo, and the
 * blanks a template left there still hold Send, as does the one a brief leaves
 * in the reply when the dealership has no name on file. A second press changes
 * nothing.
 */
export function draftWithReply(draft: Draft, reply: string): Draft {
  if (!draft.body.trim()) {
    return withDealershipBlank({ body: reply, blanks: [] });
  }

  if (holdsReply(draft.body, reply)) {
    return withDealershipBlank(draft);
  }

  return withDealershipBlank({ body: `${draft.body.trimEnd()}\n\n${reply}`, blanks: draft.blanks });
}
