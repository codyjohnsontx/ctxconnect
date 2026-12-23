"use client";

import { useCallback, useMemo, useSyncExternalStore } from "react";
import { formatDistanceToNow } from "date-fns";
import { MessageBubble } from "@/components/message-bubble";
import { Bubble } from "@/components/ui/bubble";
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
    <MessageBubble fromEnd={fromEnd}>
      <Bubble
        kind="outbound"
        meta={`${senderName} · ${formatDistanceToNow(new Date(reply.sentAt), { addSuffix: true })} · ${DEMO_REPLY_LABEL}`}
      >
        <p className="whitespace-pre-wrap break-words">{reply.body}</p>
      </Bubble>
    </MessageBubble>
  );
}
