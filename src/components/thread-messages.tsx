"use client";

import { useCallback, useEffect, useRef, type ReactNode } from "react";
import { DemoReplyBubble, useDemoReplies } from "@/components/demo-replies";
import { threadInOrder } from "@/lib/demo-replies";
import {
  CONVERSATION_PANEL_ATTRIBUTE,
  isShowingLatest,
  scrollTopShowingEnd,
  scrollsItself,
  shouldFollowNewMessage,
} from "@/lib/thread-scroll";

type ThreadMessagesProps = {
  conversationId: string;
  /** The demo visit whose simulated replies join the thread; null for a real account. */
  demoVisit: string | null;
  /** The signed-in advisor, whose name a simulated reply carries. */
  demoSenderName: string;
  /** The saved messages, oldest first, and whether the signed-in advisor wrote each. */
  messages: Array<{ id: string; createdAt: Date; isHers: boolean }>;
  className?: string;
  /** One bubble for each of `messages`, in the same order. */
  children: ReactNode[];
};

/** Where the last message ends, or where the list ends when there are none. */
function endOfThread(box: HTMLElement) {
  return (box.lastElementChild ?? box).getBoundingClientRect().bottom;
}

/** The nearest thing that scrolls, starting with the message list itself. */
function scrollerFor(box: HTMLElement): HTMLElement | null {
  for (let element: HTMLElement | null = box; element; element = element.parentElement) {
    if (scrollsItself(getComputedStyle(element).overflowY)) {
      return element;
    }
  }

  return null;
}

/**
 * The bottom of the part of a scroller the advisor can actually see. The phone
 * layout keeps a band of padding under the page for the bottom bar that floats
 * over it, and content scrolled into that band is behind the bar.
 */
function visibleBottomOf(scroller: HTMLElement) {
  const padding = Number.parseFloat(getComputedStyle(scroller).paddingBottom) || 0;
  return scroller.getBoundingClientRect().bottom - padding;
}

/** Put the newest message on screen, whichever way this layout scrolls. */
function showLatest(box: HTMLElement) {
  const scroller = scrollerFor(box);

  if (!scroller) {
    return;
  }

  if (scroller === box) {
    // Its own window: the end of the box is the end of the conversation.
    box.scrollTop = box.scrollHeight;
    return;
  }

  // Part of the page. The reply box sits directly under the conversation, so
  // bringing the end of that whole panel up to the bottom of the screen lands
  // her on the newest message with the box to answer it already under her
  // thumb - rather than on the end of the page, two panels further down.
  const panel = box.closest<HTMLElement>(`[${CONVERSATION_PANEL_ATTRIBUTE}]`) ?? box;
  scroller.scrollTop = scrollTopShowingEnd(scroller.scrollTop, {
    contentBottom: panel.getBoundingClientRect().bottom,
    viewportBottom: visibleBottomOf(scroller),
  });
}

/**
 * The thread's messages, opened on the newest one.
 *
 * The messages themselves are still rendered on the server and passed straight
 * through as children - this owns the scroll position, which a server render
 * cannot decide, and the demo's simulated replies, which the server never has.
 */
export function ThreadMessages({
  conversationId,
  demoVisit,
  demoSenderName,
  messages,
  className,
  children,
}: ThreadMessagesProps) {
  const demoReplies = useDemoReplies(demoVisit, conversationId);
  const entries = threadInOrder(
    messages.map((message, index) => ({ ...message, bubble: children[index] })),
    demoReplies,
  );
  const latest = entries.at(-1);
  const latestMessageIsHers = latest !== undefined && ("sentAt" in latest || latest.isHers);
  const threadEnd = `${latest?.id ?? ""}:${demoReplies.length}`;
  const box = useRef<HTMLDivElement | null>(null);
  const shownThreadEnd = useRef<string | null>(null);
  const showingLatest = useRef(true);

  // A ref callback runs during the commit, before the browser paints, so the
  // conversation is already at its newest message the first time she sees it.
  // The same line in an effect would paint the top of an eight-hour-old thread
  // and then jump.
  //
  // Its identity has to stay stable across renders: React detaches and
  // re-attaches a ref callback whose identity changed, so an inline one would
  // run this on every re-render and drag her back down mid-scroll every time a
  // control on the thread saved.
  const attach = useCallback((element: HTMLDivElement) => {
    box.current = element;
    showLatest(element);
    showingLatest.current = true;

    // Whichever element scrolled is the one that decides what is on screen, so
    // both candidates are listened to and the event names the answer. That also
    // survives a phone being turned sideways past the wide-screen breakpoint,
    // where the conversation stops scrolling with the page and starts scrolling
    // itself.
    const watchScroll = (event: Event) => {
      const scroller = event.currentTarget as HTMLElement;
      showingLatest.current = isShowingLatest({
        contentBottom: endOfThread(element),
        viewportBottom: visibleBottomOf(scroller),
      });
    };

    const watched = new Set<HTMLElement>([element]);
    const ancestor = element.parentElement ? scrollerFor(element.parentElement) : null;

    if (ancestor) {
      watched.add(ancestor);
    }

    for (const target of watched) {
      target.addEventListener("scroll", watchScroll, { passive: true });
    }

    return () => {
      for (const target of watched) {
        target.removeEventListener("scroll", watchScroll);
      }

      box.current = null;
    };
  }, []);

  useEffect(() => {
    const element = box.current;

    if (!element) {
      return;
    }

    // On the first run after mount this is the message the ref callback has
    // already scrolled to, so the jump below is a no-op that only records it.
    const latestChanged = shownThreadEnd.current !== threadEnd;
    shownThreadEnd.current = threadEnd;

    if (
      !shouldFollowNewMessage({
        latestChanged,
        wasShowingLatest: showingLatest.current,
        latestIsHers: latestMessageIsHers,
      })
    ) {
      return;
    }

    showLatest(element);
    showingLatest.current = true;
  }, [threadEnd, latestMessageIsHers]);

  return (
    <div ref={attach} className={className}>
      {entries.map((entry, index) =>
        "sentAt" in entry ? (
          <DemoReplyBubble
            key={entry.id}
            reply={entry}
            fromEnd={entries.length - 1 - index}
            senderName={demoSenderName}
          />
        ) : (
          entry.bubble
        ),
      )}
    </div>
  );
}
