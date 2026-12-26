import Link from "next/link";
import { formatDistanceToNow } from "date-fns";
import {
  AlertTriangle,
  ArrowLeft,
  ChevronRight,
  Clock3,
  Mail,
  MessageCircle,
  Motorbike,
  Search,
  Sparkles,
  StickyNote,
} from "lucide-react";
import { markConversationUnread, updateTaskStatus } from "@/app/actions";
import { AiOpsBrief } from "@/components/ai-ops-brief";
import { ConsentBadge } from "@/components/consent-badge";
import { ConversationControls } from "@/components/conversation-controls";
import { ConsentHistory } from "@/components/consent-history";
import { CustomerConsent } from "@/components/customer-consent";
import { CustomerProfile } from "@/components/customer-profile";
import { FirstVisitTour } from "@/components/first-visit-tour";
import { InboxFiltersPopover } from "@/components/inbox-filters-popover";
import { MarkReadOnOpen } from "@/components/mark-read-on-open";
import { MessageBubble } from "@/components/message-bubble";
import { MessageComposer } from "@/components/message-composer";
import { NewFollowUp } from "@/components/new-follow-up";
import { QueueList, QueueRow } from "@/components/queue-motion";
import { RankChip, RowRank } from "@/components/row-rank";
import { RescheduleFollowUp } from "@/components/reschedule-follow-up";
import { RunBriefPass } from "@/components/run-brief-pass";
import { ThreadMessages } from "@/components/thread-messages";
import { Alert } from "@/components/ui/alert";
import { Badge, type BadgeVariant } from "@/components/ui/badge";
import { Bubble, bubbleKind } from "@/components/ui/bubble";
import { Button } from "@/components/ui/button";
import { Checkbox, Input, Select } from "@/components/ui/field";
import { SectionHeader } from "@/components/ui/section-header";
import { ConversationStatus, Department, MessageDirection, TaskStatus } from "@/generated/prisma/client";
import { accountInitials } from "@/lib/account-identity";
import { hasCurrentBrief } from "@/lib/ai/ambient-pass";
import { cachedConsentState, describeConsent } from "@/lib/consent";
import type { ConsentHistoryEntry } from "@/lib/consent-history";
import type { LatestStopRequest, StopReview } from "@/lib/consent-review";
import { handOffReasons } from "@/lib/conversation-controls-state";
import { isUnnamedCustomer } from "@/lib/customer-identity";
import type { AppUser, getInboxData } from "@/lib/data";
import { INBOX_FILTER_KEYS, clearFiltersHref, clearSearchHref, countActiveFilters } from "@/lib/inbox-filters";
import { canUpdateTask } from "@/lib/permissions";
import { containsTerm } from "@/lib/search";
import {
  UNDELIVERED_HEADLINE,
  UNDELIVERED_ROW_LABEL,
  hasUndeliveredReply,
  isUndelivered,
  lastUndeliveredOutbound,
  undeliveredDetail,
} from "@/lib/message-delivery";
import { type PreviewAuthor, previewAttribution } from "@/lib/message-preview";
import { locksDraft } from "@/lib/send-answer";
import type { SendBlock } from "@/lib/send-gate";
import { CONVERSATION_PANEL_ATTRIBUTE } from "@/lib/thread-scroll";
import { cn, labelize } from "@/lib/utils";

type InboxData = Awaited<ReturnType<typeof getInboxData>>;

const departments = Object.values(Department);
const statuses = Object.values(ConversationStatus);

const statusTone: Record<ConversationStatus, BadgeVariant> = {
  OPEN: "info",
  WAITING_ON_CUSTOMER: "warning",
  WAITING_ON_STAFF: "critical",
  FOLLOW_UP_NEEDED: "warning",
  CLOSED: "success",
};

// A previewed message that is not the customer's gets a label in the voice's
// own colour: warning for a note, matching the note bubble in the thread, and
// plain muted for a staff reply, which is ordinary rather than notable.
const authorTone: Record<PreviewAuthor, string> = {
  staff: "text-text-muted",
  note: "text-warning",
};

// The one link style for leaving a search or a filter behind.
const linkClass = "text-200 font-medium text-accent underline-offset-2 hover:underline";
const mutedLinkClass =
  "inline-flex items-center gap-1 text-200 font-medium text-text-muted underline-offset-2 transition-colors hover:text-text hover:underline";

// Every section of the right-hand panel: one rule under it, the same padding,
// and whatever it holds stacked at the same gap.
const panelSectionClass = "flex flex-col gap-3 border-b border-border p-4";

type InboxViewProps = InboxData & {
  selectedId?: string;
  searchParams: Record<string, string | undefined>;
  /** This demo visit, from `demoVisit`; null for a real account. */
  demoVisit: string | null;
  currentUser: AppUser & { name?: string | null };
  /** The send gate's answer for the open thread, from `previewSendBlock`. */
  sendBlock?: SendBlock | null;
  /** The customer's open possible stop request, from `stopReviewFor`. */
  stopReview?: StopReview | null;
  /** Their newest unanswered one, open or behind an opt-out, from the same read. */
  latestStopRequest?: LatestStopRequest | null;
  /** The customer's consent ledger, from `getConsentHistory`; null when it could not be read. */
  consentHistory?: ConsentHistoryEntry[] | null;
};

// Origins that a conversation can be opened from, with the label/href for the
// contextual back link. Navigating within the inbox list drops this origin.
const BACK_TARGETS: Record<string, { href: string; label: string }> = {
  tasks: { href: "/tasks", label: "Back to tasks" },
  customers: { href: "/customers", label: "Back to customers" },
};

// Query keys that describe one navigation or one save rather than a filter, so
// a link to another thread has to leave them behind: `from` because clicking a
// sibling thread in the list means she is navigating within the inbox and not
// still coming from tasks/customers, and the hand-off pair because they describe
// the save she just made and would otherwise re-assert that notice on every
// thread she opens afterwards.
const ONE_SAVE_PARAMS = new Set(["from", "movedTo", "handOff"]);

// Read the clock once per request, outside any component render, so every
// follow-up is compared against the same instant and the render stays pure.
// Same reason and same shape as the tasks page's overdue check.
function nowTimestamp() {
  return Date.now();
}

function buildHref(conversationId: string, searchParams: Record<string, string | undefined>) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(searchParams)) {
    if (value && !ONE_SAVE_PARAMS.has(key)) {
      params.set(key, value);
    }
  }
  const query = params.toString();
  return `/inbox/${conversationId}${query ? `?${query}` : ""}`;
}

export function InboxView({
  conversations,
  selectedConversation,
  users,
  tags,
  templates,
  dealershipSettings,
  aiConfigured,
  search,
  searchParams,
  demoVisit,
  currentUser,
  sendBlock = null,
  stopReview = null,
  latestStopRequest = null,
  consentHistory = null,
}: InboxViewProps) {
  const selectedVehicle = selectedConversation?.customer.vehicles[0];
  // null rather than a stand-in word: a template that names the bike should ask
  // for it, not text the customer about "your unit".
  const unit = selectedVehicle
    ? `${selectedVehicle.year} ${selectedVehicle.make} ${selectedVehicle.model}`
    : null;
  // null for the same reason as the unit above: an unassigned thread has no
  // advisor to name, and "the team" texted the customer a stand-in where a
  // person belongs. The template already knows how to ask - it leaves
  // `[advisor name]` and holds Send - but only if nothing answers for it first.
  const advisorName = selectedConversation?.assignedUser?.name ?? null;
  // And the same again for the customer: a number nobody has met is stored
  // under "Unknown 4821", which is a label for the queue, not a name to open a
  // text with. The placeholder check lives with the webhook that writes it.
  const customerName =
    selectedConversation && !isUnnamedCustomer(selectedConversation.customer.name, selectedConversation.customer.phone)
      ? selectedConversation.customer.name
      : null;
  const consent = selectedConversation
    ? describeConsent(cachedConsentState(selectedConversation.customer), stopReview)
    : null;
  const selectedBriefIsCurrent = selectedConversation ? hasCurrentBrief(selectedConversation) : true;
  const selectedInsight = selectedConversation?.aiInsights[0] ?? null;
  const backTarget = searchParams.from ? BACK_TARGETS[searchParams.from] ?? null : null;
  // Validated against the enum rather than printed: it arrives on the URL, and
  // the banner should never render whatever a hand-typed query string says. The
  // reason is checked the same way, and an unrecognised one reads as the
  // department move the named department already points at.
  const movedTo = departments.find((department) => department === searchParams.movedTo) ?? null;
  const movedWhy = handOffReasons.find((reason) => reason === searchParams.handOff) ?? "department";
  const searchTerm = search.term;
  // Leaving the search keeps the filters she also set, and keeps her place: a
  // search that came up empty is not a reason to throw away either.
  const clearSearchTarget = clearSearchHref(searchParams, selectedConversation?.id);
  const now = nowTimestamp();
  // Formatted here rather than in the brief panel so the duplicate warning and
  // the "Open follow-ups" list below it read the same due date the same way.
  const openFollowUps = (selectedConversation?.tasks ?? []).map((task) => ({
    id: task.id,
    title: task.title,
    dueLabel: formatDistanceToNow(task.dueDate, { addSuffix: true }),
    // The instant itself, for the reschedule panel to read into its picker in
    // the advisor's own timezone rather than the server's.
    dueAt: task.dueDate.toISOString(),
    // Every follow-up in this list is still open, so a due date in the past is
    // overdue with nothing else to ask.
    isOverdue: task.dueDate.getTime() < now,
    assigneeName: task.assignedUser?.name ?? "Unassigned",
    department: task.department,
    // A thread can carry a follow-up another department owns, and offering a
    // button the write would refuse is worse than not offering one.
    canComplete: canUpdateTask(currentUser, task),
  }));
  const activeFilterCount = countActiveFilters(searchParams);
  const clearFiltersTarget = clearFiltersHref(searchParams, selectedConversation?.id);
  // The caption names the order once, for anyone past the first-visit tour; a
  // search replaces it with its own count just below.
  const inboxHeading = (
    <div className="min-w-0">
      <h1 className="text-700 font-semibold tracking-tight">Inbox</h1>
      {searchTerm ? null : <p className="text-200 text-text-muted">Ranked by what needs you</p>}
    </div>
  );
  const filterControlsKey = INBOX_FILTER_KEYS.map((key) => searchParams[key] ?? "").join("|");

  // Exactly the space between the demo strip and the phone's bottom bar (4rem,
  // the shell's own padding for it), so neither the page nor the strip scrolls:
  // the queue and the thread scroll inside it.
  return (
    <div className="grid h-[calc(100dvh-var(--demo-strip,0px)-4rem)] min-h-0 lg:h-[calc(100dvh-var(--demo-strip,0px))] grid-rows-[minmax(0,1fr)] lg:grid-cols-[var(--layout-queue-width)_minmax(0,1fr)] lg:grid-rows-1">
      <section className={cn("min-h-0 flex-col border-r border-border bg-surface", selectedConversation ? "hidden lg:flex" : "flex")}>
        <div className="relative z-10 flex shrink-0 flex-col gap-3 border-b border-border bg-surface px-4 pt-4 pb-3">
          {/* No status lines under the heading: the order of the queue is the
              status. What the pass has covered is the pass's business, and it
              reports that itself when someone runs it. */}
          {aiConfigured ? <RunBriefPass heading={inboxHeading} /> : inboxHeading}
          {searchTerm ? (
            <p className="text-text-muted">
              {`${conversations.length} ${conversations.length === 1 ? "match" : "matches"} for “${searchTerm}”`}
            </p>
          ) : null}
          {/* Set by a save that moved a thread out of this advisor's reach.
              Without it the save silently swaps her open conversation for a bare
              404, which reads like the app lost her place. It says which of the
              two things happened for the same reason the panel's warning does:
              an assignment can carry the thread off without the department
              moving anywhere. */}
          {movedTo ? (
            <Alert variant="info" inline>
              {movedWhy === "department"
                ? `Handed off to ${labelize(movedTo)}. That conversation has left your inbox.`
                : "That conversation was taken off you. It has left your inbox."}
            </Alert>
          ) : null}
          {/* The search leads, because a customer on the phone is the one
              moment the advisor cannot scroll a queue, and the filters cannot
              narrow to a person at all. Everything else that narrows the queue
              waits behind one button beside it. */}
          <div className="flex items-start gap-2">
            {/* Keyed by the term for the same reason the filter panel is keyed:
                the box is uncontrolled, so across a same-page navigation React
                would keep showing the term she has just cleared. Enter submits
                it; the glyph says what the box is for. */}
            <form key={`search-${searchTerm}`} className="relative min-w-0 flex-1" action="/inbox">
              {/* The filters she already set survive a search, the same way the
                  search survives pressing Filter. */}
              {INBOX_FILTER_KEYS.map((key) =>
                searchParams[key] ? (
                  <input key={key} type="hidden" name={key} value={searchParams[key]} />
                ) : null,
              )}
              <Search
                className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-text-faint"
                aria-hidden="true"
              />
              <Input
                type="search"
                name="q"
                defaultValue={searchTerm}
                placeholder="Name, phone, or text"
                aria-label="Search conversations"
                className="pl-8"
              />
            </form>
            {/* Remounted whenever the URL's filters change. The controls are
                uncontrolled, so React would otherwise reuse the existing DOM
                nodes across a same-page navigation and `defaultValue` and
                `defaultChecked` would keep showing the filters she just left. */}
            <InboxFiltersPopover key={filterControlsKey} activeCount={activeFilterCount}>
              <form className="flex flex-col gap-2" action="/inbox">
                {/* Same reason the search carries the filters: filtering while a
                    search is in effect must narrow those results, not abandon the
                    customer she was looking for. */}
                {searchTerm ? <input type="hidden" name="q" value={searchTerm} /> : null}
                <Select name="department" defaultValue={searchParams.department ?? ""} aria-label="Department filter">
                  <option value="">All departments</option>
                  {departments.map((department) => (
                    <option key={department} value={department}>
                      {labelize(department)}
                    </option>
                  ))}
                </Select>
                <Select name="status" defaultValue={searchParams.status ?? ""} aria-label="Status filter">
                  <option value="">All statuses</option>
                  {statuses.map((status) => (
                    <option key={status} value={status}>
                      {labelize(status)}
                    </option>
                  ))}
                </Select>
                <Select name="assigned" defaultValue={searchParams.assigned ?? ""} aria-label="Assignee filter">
                  <option value="">Anyone</option>
                  <option value="unassigned">Unassigned</option>
                  {users.map((user) => (
                    <option key={user.id} value={user.id}>
                      {user.name}
                    </option>
                  ))}
                </Select>
                <Select name="tag" defaultValue={searchParams.tag ?? ""} aria-label="Tag filter">
                  <option value="">Any tag</option>
                  {tags.map((tag) => (
                    <option key={tag.id} value={tag.id}>
                      {tag.name}
                    </option>
                  ))}
                </Select>
                <div className="flex flex-wrap gap-x-3 gap-y-2">
                  <Checkbox name="unread" value="true" defaultChecked={searchParams.unread === "true"} label="Unread" />
                  <Checkbox name="failed" value="true" defaultChecked={searchParams.failed === "true"} label="Failed" />
                  <Checkbox
                    name="needsAction"
                    value="true"
                    defaultChecked={searchParams.needsAction === "true"}
                    label="Needs action"
                  />
                </div>
                <Button type="submit" variant="secondary">
                  Apply filters
                </Button>
              </form>
            </InboxFiltersPopover>
          </div>
          {/* The ways back out sit under the row, not inside the panel: with the
              controls out of sight, a narrowed queue has to say so where she
              is looking. Clear filters only shows while the filters left
              something to look at - a queue filtered to nothing carries its own
              way out in the empty state just below, and two of them together
              read as two different exits. */}
          {searchTerm || (activeFilterCount > 0 && conversations.length > 0) ? (
            <div className="flex justify-end gap-3">
              {searchTerm ? (
                <Link href={clearSearchTarget} className={linkClass}>
                  Clear search
                </Link>
              ) : null}
              {activeFilterCount > 0 && conversations.length > 0 ? (
                <Link href={clearFiltersTarget} className={linkClass}>
                  Clear {activeFilterCount === 1 ? "filter" : `${activeFilterCount} filters`}
                </Link>
              ) : null}
            </div>
          ) : null}
        </div>

        {/* Relative so the rows' screen-reader-only labels, which are
            absolutely positioned, scroll with the queue instead of stretching
            the page past the phone's bottom bar. The list itself is the scroll
            box, so the rows' motion is measured through it: see
            components/queue-motion.tsx. */}
        <QueueList className="relative min-h-0 flex-1 overflow-y-auto">
          {conversations.length === 0 ? (
            <div className="p-6 text-text-muted">
              {searchTerm ? (
                // Named as the cause, with the way out beside it: a search that
                // came up empty behind a filter she forgot about is the one dead
                // end an advisor reads as "the customer isn't here".
                <>
                  Nothing in your inbox matches “{searchTerm}”.{" "}
                  <Link href={clearSearchTarget} className="font-medium text-accent hover:underline">
                    Clear search
                  </Link>
                  .
                </>
              ) : activeFilterCount > 0 ? (
                <>
                  No conversations match these filters.{" "}
                  <Link href={clearFiltersTarget} className="font-medium text-accent hover:underline">
                    Clear filters
                  </Link>{" "}
                  to see the whole queue.
                </>
              ) : (
                // Nothing is searched and nothing is filtered, so the queue
                // itself is empty. Blaming filters here would send her looking
                // for a control to undo that is not set.
                "No conversations yet."
              )}
            </div>
          ) : (
            // Each row keeps its conversation id as its key across a refresh,
            // which is what lets a re-ranked row slide to its new place
            // rather than appear there. See components/queue-motion.tsx.
            <>
              {conversations.map((conversation, index) => {
                // The newest message somebody's voice is in: the query loads
                // one message and leaves out the notes Attend wrote itself, so
                // a book just handed over does not arrive as rows all
                // previewing the same sentence about the hand-off.
                const lastMessage = conversation.messages[0] ?? null;
                // Asked of the last reply staff sent, not of the message being
                // previewed. A note or a customer message written afterwards
                // takes over the preview without undoing the failure, and a row
                // that goes quiet then is worse than one that never spoke: this
                // is the surface she scans to decide what to skip.
                const undeliveredReply = hasUndeliveredReply(conversation.newestReply);
                // Whose words the preview is. An inbound message gets nothing:
                // the customer's voice is what a row is read as by default, and
                // her name is already in bold on the line above.
                const previewAuthor = previewAttribution(lastMessage, currentUser.id);
                const selected = selectedConversation?.id === conversation.id;
                const insight = conversation.aiInsights[0];
                // The freshness rule the brief panel uses, read from the one
                // place that defines it. A row that presented a brief older than
                // the thread's newest message as the current read would contradict
                // the panel that marks the same brief as earlier.
                const briefIsCurrent = hasCurrentBrief(conversation);

                const showsBrief = Boolean(insight && !insight.dismissedAt);
                // No current opinion from the AI means the rank on the row is
                // what staff set. Dismissing the AI's opinion must not erase
                // the human's.
                const rank =
                  insight && showsBrief
                    ? ({ level: insight.riskLevel, by: "ai", earlier: !briefIsCurrent } as const)
                    : ({ level: conversation.priority, by: "staff" } as const);

                return (
                  <QueueRow key={conversation.id}>
                    {/* The selected row takes the accent: a left edge and the
                        accent surface. */}
                    <Link
                      href={buildHref(conversation.id, searchParams)}
                      data-tour-row
                      className={cn(
                        "flex gap-3 border-b border-l-3 border-border border-l-transparent py-3.5 pr-4 pl-3.5 transition-colors hover:bg-surface-raised",
                        selected && "border-l-accent bg-accent-surface hover:bg-accent-surface",
                      )}
                    >
                      {/* Where she is in the queue as it is listed, so a search
                          or a filter numbers what it left. */}
                      <RankChip position={index + 1} rank={rank} />
                      <div className="flex min-w-0 flex-1 flex-col gap-1.5">
                        <div className="flex items-baseline justify-between gap-2">
                          <span className={cn("flex min-w-0 items-center gap-2 text-400", conversation.unread ? "font-bold" : "font-semibold")}>
                            {conversation.unread ? (
                              <>
                                <span className="size-2 shrink-0 rounded-full bg-accent" aria-hidden="true" />
                                <span className="sr-only">Unread</span>
                              </>
                            ) : null}
                            <span className="truncate">{conversation.customer.name}</span>
                          </span>
                          <span className="shrink-0 text-200 text-text-faint">
                            {formatDistanceToNow(conversation.lastMessageAt, { addSuffix: true })}
                          </span>
                        </div>
                        {/* Two marks at most, always in the same two places: how
                            much the thread matters as a word in its colour, then
                            the one state it is in as a tag. Department, tags and
                            follow-ups are in the thread, where there is room to
                            read them. */}
                        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                          <RowRank {...rank} />
                          {/* Escalation is the strongest thing the brief can say, so it
                              takes the status slot while the brief stands behind it. */}
                          {insight?.escalationRecommended && showsBrief ? (
                            <Badge variant={briefIsCurrent ? "critical" : "neutral"}>
                              {briefIsCurrent ? "Escalate" : "Escalate · earlier brief"}
                            </Badge>
                          ) : (
                            <Badge variant={statusTone[conversation.status]}>{labelize(conversation.status)}</Badge>
                          )}
                        </div>
                        {undeliveredReply ? (
                          // Its own line above the preview rather than a prefix on it:
                          // the failed reply is usually no longer the text being
                          // previewed, and a prefix would read as though whatever is
                          // previewed had failed.
                          <p className="flex items-center gap-1 text-200 font-semibold text-critical">
                            <AlertTriangle className="size-3.5 shrink-0" />
                            {UNDELIVERED_ROW_LABEL}
                          </p>
                        ) : null}
                        <p className="line-clamp-2 break-words text-text-muted">
                          {previewAuthor ? (
                            <span className={cn("font-semibold", authorTone[previewAuthor.author])}>
                              {previewAuthor.label}{" "}
                            </span>
                          ) : null}
                          {lastMessage?.body ?? conversation.subject ?? "No messages yet"}
                        </p>
                        {/* Only when the preview does not already carry the term: a
                            row matched on an older message otherwise looks like a
                            result the search made up. */}
                        {searchTerm &&
                        search.snippets[conversation.id] &&
                        !containsTerm(lastMessage?.body ?? "", searchTerm) ? (
                          <p className="line-clamp-2 break-words text-200 text-text-muted">
                            <span className="font-medium">Matched message:</span>{" "}
                            {search.snippets[conversation.id]}
                          </p>
                        ) : null}
                        {insight && showsBrief ? (
                          // What Attend says to do, in Attend's colour, as the one
                          // block on the row. On the selected row it steps onto the
                          // plain surface so it does not dissolve into the accent
                          // around it; a brief the thread has outrun goes neutral.
                          <p
                            className={cn(
                              "mt-0.5 flex gap-2 rounded-md px-2.5 py-2 text-200 font-medium",
                              briefIsCurrent ? "bg-accent-surface text-accent" : "bg-surface-strong text-text-muted",
                              selected && "bg-surface",
                            )}
                          >
                            <Sparkles className="mt-0.5 size-3 shrink-0" aria-hidden="true" />
                            <span className="line-clamp-3">
                              {briefIsCurrent
                                ? insight.suggestedNextAction
                                : `Earlier brief: ${insight.suggestedNextAction}`}
                            </span>
                          </p>
                        ) : null}
                      </div>
                    </Link>
                  </QueueRow>
                );
              })}
            </>
          )}
        </QueueList>
      </section>

      {selectedConversation ? (
        <section className="flex min-h-0 flex-col overflow-y-auto lg:grid lg:grid-cols-[minmax(0,1fr)_var(--layout-panel-width)] lg:overflow-hidden">
          {/* The conversation and the box she answers it in, as one panel: on a
              phone it is what the page scrolls to, so both land on screen
              together. See components/thread-messages.tsx. */}
          <div {...{ [CONVERSATION_PANEL_ATTRIBUTE]: "" }} className="flex min-h-0 shrink-0 flex-col bg-page">
            {/* The name has first claim on the width: the consent badge
                shares its line and drops under it whenever the two cannot
                both fit, however long the name and however narrow the column.
                The line under them names the bike before the paperwork,
                because the bike is how she knows which customer this is. */}
            {/* A container, so the header sizes to its own width and not the
                screen's: this column is narrower on a small laptop than on a
                phone, and the avatar and the button's label come and go with
                the room there is. */}
            <header className="@container sticky top-0 z-10 border-b border-border bg-surface lg:static">
              <div className="flex flex-col gap-2.5 px-4 py-3 lg:px-5">
                {backTarget ? (
                  <Link href={backTarget.href} className={mutedLinkClass}>
                    <ArrowLeft className="size-3.5" />
                    {backTarget.label}
                  </Link>
                ) : null}
                <div className="flex items-center gap-3">
                  {backTarget ? null : (
                    // On a phone the queue is hidden while a thread is open,
                    // so a thread opened from the inbox needs its way back.
                    <Link
                      href="/inbox"
                      aria-label="Back to inbox"
                      className="-ml-1 flex size-8 shrink-0 items-center justify-center rounded-md text-text-muted transition-colors hover:bg-surface-strong hover:text-text lg:hidden"
                    >
                      <ArrowLeft className="size-4" aria-hidden="true" />
                    </Link>
                  )}
                  <span
                    aria-hidden="true"
                    className="hidden size-10 shrink-0 items-center justify-center rounded-full bg-accent-surface text-400 font-bold text-accent @xs:flex"
                  >
                    {accountInitials(selectedConversation.customer.name)}
                  </span>
                  <div className="min-w-0 grow">
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                      <h2 className="min-w-0 break-words text-600 font-semibold tracking-tight">{selectedConversation.customer.name}</h2>
                      {consent ? <ConsentBadge consent={consent} /> : null}
                    </div>
                    {unit || selectedConversation.subject ? (
                      <p className="text-text-muted [contain:inline-size]">
                        {[unit, selectedConversation.subject].filter(Boolean).join(" · ")}
                      </p>
                    ) : null}
                  </div>
                  {/* The way to hand a thread back to the floor. Reading clears
                      the marker, so without this the advisor loses the only way
                      she has to say "someone still needs to pick this up". */}
                  {selectedConversation.unread ? (
                    <span className="inline-flex shrink-0 items-center gap-1 text-200 font-medium text-accent">
                      <span className="size-2 rounded-full bg-accent" aria-hidden="true" />
                      Unread
                    </span>
                  ) : (
                    <form action={markConversationUnread} className="shrink-0">
                      <input type="hidden" name="conversationId" value={selectedConversation.id} />
                      <Button type="submit" variant="secondary" size="sm">
                        <Mail className="size-3.5" aria-hidden="true" />
                        <span className="sr-only @md:not-sr-only">Mark unread</span>
                      </Button>
                    </form>
                  )}
                </div>
                {/* What the queue row leaves out to stay at two tags. */}
                <div className="flex flex-wrap items-center gap-1.5">
                  <Badge>{labelize(selectedConversation.department)}</Badge>
                  <Badge variant={statusTone[selectedConversation.status]}>{labelize(selectedConversation.status)}</Badge>
                  {selectedConversation.tasks.length > 0 ? (
                    <Badge variant="warning">
                      <Clock3 className="size-3" aria-hidden="true" />
                      Follow-up
                    </Badge>
                  ) : null}
                  {/* A tag is a label, not a status, so it takes the neutral
                      badge rather than a colour of its own. */}
                  {selectedConversation.tags.map(({ tag }) => (
                    <Badge key={tag.id}>{tag.name}</Badge>
                  ))}
                </div>
              </div>
              {/* On a phone the brief is a screen and a half below the
                  conversation, so what it says to do rides under the header,
                  with the way down to the rest of it. */}
              {selectedInsight && !selectedInsight.dismissedAt ? (
                <a
                  href="#brief"
                  className="flex items-center gap-2.5 border-t border-accent-border bg-accent-surface px-4 py-2 text-accent lg:hidden"
                >
                  <Sparkles className="size-3.5 shrink-0" aria-hidden="true" />
                  <span className="line-clamp-2 min-w-0 flex-1 text-200 font-semibold">
                    {selectedBriefIsCurrent
                      ? selectedInsight.suggestedNextAction
                      : `Earlier brief: ${selectedInsight.suggestedNextAction}`}
                  </span>
                  <span className="inline-flex shrink-0 items-center gap-0.5 rounded-md bg-surface px-2 py-1 text-200 font-semibold">
                    Brief
                    <ChevronRight className="size-3" aria-hidden="true" />
                  </span>
                </a>
              ) : null}
            </header>

            {/* Opening the thread is what makes it read - see the action. */}
            <MarkReadOnOpen
              conversationId={selectedConversation.id}
              unread={selectedConversation.unread}
            />

            {/* Keyed by conversation so opening another thread remounts the box
                and lands on that thread's newest message rather than keeping
                the scroll position of the one she just left. Prefixed because
                the composer below is a sibling keyed by the same conversation,
                and React wants the two keys to differ. */}
            <ThreadMessages
              key={`messages-${selectedConversation.id}`}
              conversationId={selectedConversation.id}
              demoVisit={demoVisit}
              demoSenderName={currentUser.name ?? "Staff"}
              messages={selectedConversation.messages.map((message) => ({
                id: message.id,
                createdAt: message.createdAt,
                isHers: message.senderUserId === currentUser.id,
              }))}
              // On a phone the conversation is part of the page rather than a
              // window inside it: a fixed-height box gave a 390x844 screen a
              // 287px porthole onto the thread, with its own scrollbar inside a
              // page that scrolled separately. On a wide screen the thread
              // column has room to be its own scrolling box, so it is.
              className="flex flex-none flex-col gap-4 p-4 lg:flex-1 lg:overflow-y-auto lg:px-5"
            >
              {selectedConversation.messages.map((message, index, messages) => {
                const internal = message.direction === MessageDirection.INTERNAL;
                const outbound = message.direction === MessageDirection.OUTBOUND;
                const undelivered = isUndelivered(message);
                const undeliveredCause = undelivered ? undeliveredDetail(message.errorMessage) : null;

                return (
                  // Keyed by message so a bubble already on screen stays put
                  // across a refresh and only a new one makes an entrance.
                  <MessageBubble key={message.id} fromEnd={messages.length - 1 - index}>
                    <Bubble
                      kind={bubbleKind({ internal, outbound, undelivered })}
                      meta={
                        <>
                          {internal ? null : `${outbound ? message.sender?.name ?? "Staff" : selectedConversation.customer.name} · `}
                          {formatDistanceToNow(message.createdAt, { addSuffix: true })}
                          {internal ? " · Only staff see this" : outbound ? ` · ${labelize(message.deliveryStatus)}` : null}
                        </>
                      }
                    >
                      {internal ? (
                        <div className="mb-1 flex items-center gap-1.5 text-200 font-semibold text-warning">
                          <StickyNote className="size-3" aria-hidden="true" />
                          <span>Internal note by {message.sender?.name ?? "staff"}</span>
                        </div>
                      ) : null}
                      {/* break-words because a customer sending a photo link is
                          ordinary, and one unbroken word is wider than the bubble:
                          the URL ran off the right and the middle of it could not
                          be read at all. */}
                      <p className="whitespace-pre-wrap break-words">{message.body}</p>
                      {undelivered ? (
                        <div className="mt-2 flex items-start gap-1 text-200 font-semibold text-critical">
                          <AlertTriangle className="mt-px size-3.5 shrink-0" aria-hidden="true" />
                          <span>
                            {UNDELIVERED_HEADLINE}
                            {undeliveredCause ? (
                              <span className="block font-normal text-text-muted">{undeliveredCause}</span>
                            ) : null}
                          </span>
                        </div>
                      ) : null}
                    </Bubble>
                  </MessageBubble>
                );
              })}
            </ThreadMessages>

            <MessageComposer
              key={selectedConversation.id}
              conversationId={selectedConversation.id}
              userId={currentUser.id}
              customerName={customerName}
              advisorName={advisorName}
              dealershipName={dealershipSettings.dealershipName}
              unit={unit}
              department={selectedConversation.department}
              templates={templates}
              sendBlock={sendBlock}
              demoVisit={demoVisit}
              unsentBody={lastUndeliveredOutbound(selectedConversation.messages)?.body ?? null}
            />
          </div>

          {/* Positioned so the screen-reader-only labels inside scroll with
              the panel. Unpositioned, they hang off the page itself and make
              the whole screen scroll past its own foot. */}
          <aside className="relative min-h-0 shrink-0 border-t border-border bg-surface lg:overflow-y-auto lg:border-t-0 lg:border-l">
            {/* The phone's next-step strip lands here. */}
            <section id="brief" className={panelSectionClass}>
              <AiOpsBrief
                key={selectedConversation.id}
                conversationId={selectedConversation.id}
                initialInsight={selectedInsight}
                openFollowUps={openFollowUps}
                briefIsCurrent={selectedBriefIsCurrent}
                aiConfigured={aiConfigured}
                canReply={!locksDraft(sendBlock)}
              />
            </section>

            <section className={panelSectionClass}>
              <SectionHeader title="Conversation" />
              <ConversationControls
                key={selectedConversation.id}
                conversationId={selectedConversation.id}
                users={users}
                saved={{
                  assignedUserId: selectedConversation.assignedUserId ?? "unassigned",
                  status: selectedConversation.status,
                  priority: selectedConversation.priority,
                  department: selectedConversation.department,
                }}
                currentUser={currentUser}
              />
            </section>

            {/* Who she is and what she rides, as one section: the unit is a
                fact about the customer, not a list of its own. */}
            <section className={panelSectionClass}>
              <SectionHeader title="Customer" />
              <CustomerProfile
                key={`customer-profile-${selectedConversation.customer.id}`}
                customer={{
                  id: selectedConversation.customer.id,
                  name: selectedConversation.customer.name,
                  phone: selectedConversation.customer.phone,
                  email: selectedConversation.customer.email,
                  notes: selectedConversation.customer.notes,
                  timeZone: selectedConversation.customer.timeZone,
                  preferredContactMethod: selectedConversation.customer.preferredContactMethod,
                }}
                consent={describeConsent(cachedConsentState(selectedConversation.customer), stopReview)}
              />
              <CustomerConsent
                key={`customer-consent-${selectedConversation.customer.id}`}
                customerId={selectedConversation.customer.id}
                status={selectedConversation.customer.smsConsent}
                since={selectedConversation.customer.smsConsentEvent?.occurredAt ?? null}
                eventId={selectedConversation.customer.smsConsentEventId}
                review={stopReview}
                latestRequest={latestStopRequest}
              />
              <ConsentHistory
                key={`consent-history-${selectedConversation.customer.id}`}
                entries={consentHistory}
              />
              {selectedConversation.customer.vehicles.map((vehicle) => (
                <div key={vehicle.id} className="flex items-center gap-3 rounded-lg border border-border bg-surface-raised p-2.5">
                  <span
                    aria-hidden="true"
                    className="flex size-9 shrink-0 items-center justify-center rounded-md bg-surface-strong text-text-muted"
                  >
                    <Motorbike className="size-4.5" />
                  </span>
                  <div className="min-w-0">
                    <div className="font-semibold">
                      {vehicle.year} {vehicle.make} {vehicle.model}
                    </div>
                    <div className="text-200 text-text-muted">
                      {labelize(vehicle.relationship)} · {vehicle.mileage?.toLocaleString() ?? 0} mi
                    </div>
                    <div className="break-all text-200 text-text-muted">VIN {vehicle.vin ?? "n/a"}</div>
                    <div className="text-200 text-text-muted">Stock {vehicle.stockNumber ?? "n/a"}</div>
                  </div>
                </div>
              ))}
            </section>

            <section className={panelSectionClass}>
              <NewFollowUp
                key={selectedConversation.id}
                customerId={selectedConversation.customerId}
                conversationId={selectedConversation.id}
                openCount={openFollowUps.length}
                users={users}
                defaults={{
                  assignedUserId: selectedConversation.assignedUserId ?? "unassigned",
                  department: selectedConversation.department,
                  priority: selectedConversation.priority,
                }}
              />
              {openFollowUps.length === 0 ? (
                <p className="rounded-lg border border-dashed border-border p-3 text-text-muted">No open follow-ups.</p>
              ) : (
                openFollowUps.map((followUp) => (
                  // The brief's "See the follow-up" lands here, so the card
                  // needs an anchor and room to clear the sticky header. The
                  // warning tint marks the one she was sent to, the same tone
                  // as any open follow-up; overdue says so in its own words.
                  <div
                    key={followUp.id}
                    id={`follow-up-${followUp.id}`}
                    className="scroll-mt-6 rounded-lg border border-border p-3 target:border-warning-border target:bg-warning-surface"
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-semibold">{followUp.title}</span>
                      {followUp.isOverdue ? <Badge variant="critical">Overdue</Badge> : null}
                    </div>
                    <div className="mt-1 text-200 text-text-muted">
                      <span className={followUp.isOverdue ? "font-medium text-critical" : undefined}>
                        Due {followUp.dueLabel}
                      </span>{" "}
                      · {followUp.assigneeName}
                    </div>
                    {followUp.canComplete ? (
                      // Closing the loop belongs where the work happens.
                      // Sending her to the tasks list to find this row again
                      // is how a finished follow-up stays open and the queue
                      // stops meaning anything.
                      <div className="mt-2 flex flex-wrap items-start gap-2">
                        <form action={updateTaskStatus}>
                          <input type="hidden" name="taskId" value={followUp.id} />
                          <input type="hidden" name="status" value={TaskStatus.DONE} />
                          <Button type="submit" variant="secondary" size="sm">
                            Mark done
                          </Button>
                        </form>
                        {/* The customer moving the plan is something she is
                            told here, in the thread - so this is where the
                            follow-up has to be able to move with it, rather
                            than being marked done to get it off the queue. */}
                        <RescheduleFollowUp taskId={followUp.id} dueAt={followUp.dueAt} />
                      </div>
                    ) : (
                      <p className="mt-2 text-200 text-text-muted">
                        {labelize(followUp.department)} closes this one.
                      </p>
                    )}
                  </div>
                ))
              )}
            </section>
          </aside>
        </section>
      ) : (
        <section className="hidden min-h-0 items-center justify-center bg-page p-8 lg:flex">
          <div className="max-w-sm text-center">
            <MessageCircle className="mx-auto mb-4 size-10 text-text-faint" aria-hidden="true" />
            <h2 className="text-500 font-semibold tracking-tight">Select a conversation</h2>
            <p className="mt-2 text-text-muted">
              Open a customer thread to view messages, profile context, templates, and follow-ups.
            </p>
          </div>
        </section>
      )}
      <FirstVisitTour />
    </div>
  );
}
