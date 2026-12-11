/**
 * Which of two briefs is the newer, when the panel has to choose.
 *
 * Two paths hand the AI Ops Brief panel a brief it did not ask for at that
 * moment: a generation request answering after something else changed the
 * brief on show, and a server render adopted after a refresh that started
 * before a generation finished. Both decide the same way, here, so the brief
 * on show can only ever move forward in time.
 */

export type DatedBrief = {
  id: string;
  /** When the brief was written; the server row carries it, and a stand-in may not. */
  createdAt?: string | Date | null;
};

/**
 * Whether the server's clock says `candidate` was written before `shown`.
 * Unknown, and so false, when either brief does not carry the time.
 */
export function writtenBefore(candidate: DatedBrief, shown: DatedBrief | null): boolean {
  if (!shown || !candidate.createdAt || !shown.createdAt) {
    return false;
  }

  return new Date(candidate.createdAt).getTime() < new Date(shown.createdAt).getTime();
}

/**
 * Whether a brief that has just come back from a generation request may take
 * the place of the one on show. A pass can save a newer brief while the
 * request is in flight; the panel adopts that newer one from the server
 * render, and the earlier request's answer then arrives late. Decided on the
 * server's own clock when both briefs carry it, and otherwise only against
 * the brief the request was made from, so a late answer never drops a newer
 * brief.
 */
export function mayReplace(
  arrived: DatedBrief,
  shown: DatedBrief | null,
  requestedFromId: string | null,
): boolean {
  if (!shown || shown.id === arrived.id) {
    return true;
  }

  if (arrived.createdAt && shown.createdAt) {
    return !writtenBefore(arrived, shown);
  }

  return shown.id === requestedFromId;
}
