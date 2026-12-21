"use client";

import { useCallback, useMemo, useSyncExternalStore } from "react";
import { formatDistanceToNow } from "date-fns";
import { MessageCircle } from "lucide-react";
import { MessageBubble } from "@/components/message-bubble";
import {
  DEMO_REPLY_LABEL,
  type DemoReply,
  demoRepliesKey,
  parseDemoReplies,
  readDemoReplies,
  subscribeToDemoReplies,
} from "@/lib/demo-replies";

const nothingOnTheServer = () => null;

/** The replies this visitor has simulated on a thread; always empty outside the demo. */
export function useDemoReplies(visit: string | null, conversationId: string): DemoReply[] {
  const key = visit === null ? null : demoRepliesKey(visit, conversationId);
  const read = useCallback(() => (key === null ? null : readDemoReplies(key)), [key]);
  const raw = useSyncExternalStore(subscribeToDemoReplies, read, nothingOnTheServer);

  return useMemo(() => parseDemoReplies(raw), [raw]);
}

/** A sent bubble that says, where the delivery status goes, that nothing was sent. */
export function DemoReplyBubble({ reply, fromEnd, senderName }: { reply: DemoReply; fromEnd: number; senderName: string }) {
  return (
    <MessageBubble fromEnd={fromEnd} className="flex justify-end">
      <div className="max-w-(--size-thread-max) rounded-lg border border-border bg-surface-strong px-3 py-2">
        <div className="mb-1 flex items-center gap-1 text-200 text-text-muted">
          <MessageCircle className="size-3" aria-hidden="true" />
          <span>{senderName}</span>
        </div>
        <p className="whitespace-pre-wrap break-words leading-5">{reply.body}</p>
        <div className="mt-1 text-100 text-text-faint">
          {formatDistanceToNow(new Date(reply.sentAt), { addSuffix: true })} · {DEMO_REPLY_LABEL}
        </div>
      </div>
    </MessageBubble>
  );
}
