/**
 * The texts a demo visitor "sent". Nothing was texted and nothing was saved:
 * every visitor shares one demo account and one database, so a stored message
 * would turn up in the next visitor's thread. They live in the visitor's own
 * browser tab instead, under the sign-in they were written in.
 */

/** Said on every simulated bubble, where a real one says its delivery status. */
export const DEMO_REPLY_LABEL = "Demo, not texted";

export type DemoReply = { id: string; body: string; sentAt: string };

const KEY_PREFIX = "attend:demo-replies:v1";

export function demoRepliesKey(visit: string, conversationId: string) {
  return `${KEY_PREFIX}:${visit}:${conversationId}`;
}

/**
 * The thread as it reads, oldest first: each simulated reply among the saved
 * messages by its time. Without replies this is the saved messages, untouched.
 */
export function threadInOrder<Saved extends { createdAt: Date }>(
  saved: Saved[],
  replies: DemoReply[],
): Array<Saved | DemoReply> {
  const at = (entry: Saved | DemoReply) =>
    "sentAt" in entry ? Date.parse(entry.sentAt) : entry.createdAt.getTime();

  return replies.length === 0 ? saved : [...saved, ...replies].sort((a, b) => at(a) - at(b));
}

/** What the tab holds, or nothing when it cannot be read. */
export function parseDemoReplies(raw: string | null): DemoReply[] {
  if (!raw) {
    return [];
  }

  try {
    const parsed: unknown = JSON.parse(raw);

    return Array.isArray(parsed) ? parsed.filter(isDemoReply) : [];
  } catch {
    return [];
  }
}

export function isDemoReply(value: unknown): value is DemoReply {
  const reply = value as Partial<DemoReply> | null;

  return (
    typeof reply?.id === "string" &&
    typeof reply.body === "string" &&
    typeof reply.sentAt === "string" &&
    !Number.isNaN(Date.parse(reply.sentAt))
  );
}

// Also what a browser that refuses storage falls back to: the reply still
// shows, and is gone on a reload.
const held = new Map<string, string>();
const listeners = new Set<() => void>();

export function subscribeToDemoReplies(listener: () => void) {
  listeners.add(listener);

  return () => {
    listeners.delete(listener);
  };
}

/** The raw entry rather than the list, so React can compare two reads. */
export function readDemoReplies(key: string): string | null {
  const inMemory = held.get(key);

  if (inMemory !== undefined) {
    return inMemory;
  }

  try {
    return window.sessionStorage.getItem(key);
  } catch {
    return null;
  }
}

export function addDemoReply(key: string, reply: DemoReply) {
  const next = JSON.stringify([...parseDemoReplies(readDemoReplies(key)), reply]);

  held.set(key, next);

  try {
    window.sessionStorage.setItem(key, next);
  } catch {
    // Kept in memory above.
  }

  for (const listener of listeners) {
    listener();
  }
}
