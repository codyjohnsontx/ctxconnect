# PRD: The Demo Looks and Moves Like a Product

## Status

Built

## Date

2026-12-11

## Owner

Cody Johnson

## Summary

The second change from the owner's walkthrough of the live demo. The first
([2026-12-10](./2026-12-10-a-quieter-demo-with-live-ai.md)) cut the noise and put
live AI behind the demo; this one is the look and motion pass that PRD named as a
non-goal. The owner's words: "I think there's lots of improvement to be made in terms
of beautiful UI, I think we could implement some pretty animations too that add to the
UI/UX experience." The product calls below are the owner's picks from a suggestion
list; this records them and what was built.

## Problem

The demo proved the idea but did not look or feel like a finished product. The login
page was a headline beside a form, so a visitor had to sign in before the product
explained itself. The queue re-ranked by jumping, so the one thing Attend does - put
the thread that most needs the advisor at the top - happened without anyone seeing it
happen. A brief appeared all at once, the priority pills shouted on every row, and the
theme toggle sat in the side rail where an advisor never needs it mid-shift.

## Target User

A visitor opening the public demo, and the service advisor whose workspace it is. The
visitor needs the product to explain itself before sign-in; the advisor needs a calmer
screen she can read all day and motion that tells her what just changed rather than
decorating it.

## Goal

The product explains itself on the login page, every change on screen is shown rather
than snapped, and the inbox reads as one calm tool: one accent colour, softer surfaces,
an 8px rhythm, and priority as a dot rather than a pill.

## v1 Scope

1. **A designed login page.** The pitch line large and calm on one side; on the other,
   a small animated preview of an inbox re-ranking itself as briefs land, above the
   sign-in card. The preview is the one thing in the product that loops, because it is
   the pitch and nobody works under it. On a phone the preview is left out so the form
   stays in reach.
2. **Light and dark mode, chosen once.** The login page starts light with a visible
   Light / Dark control at the top. After sign-in the control lives on the Settings page
   under Appearance and nowhere else: the side rail and the phone account menu lose
   theirs. The choice persists per browser. Settings opens for every role so the
   advisor can reach it; the staff, dealership and integration sections stay for
   managers and admins.
3. **The inbox re-ranks with motion.** When a brief lands and the order changes, rows
   slide into their new places over about 250ms instead of jumping.
4. **The brief writes itself.** When a new brief arrives in the open thread - from
   `Generate new brief` or from a pass - its Summary, Next action and Suggested reply
   fade in line by line. A brief that was already there when the thread opened does
   not animate; the motion marks arrival, not presence.
5. **A tighter visual system.** The existing tokens in `globals.css` evolve rather than
   restart: softer borders and surfaces, slightly larger radii, more room on each queue
   row, consistent 8px spacing, and priority shown as a small coloured dot with its
   word beside it, on the queue row, the brief's header and the Tasks page.
6. **Thread polish.** Message bubbles fade and rise in as the thread opens or a message
   arrives; `Accept` and `Copy reply` show a short tick with "Accepted" or "Copied" on
   the button itself instead of a banner under the panel.
7. **Reduced motion.** Every animation, Motion's and CSS's, is off for a visitor whose
   system asks for less; the login preview then shows its ranked list still.

## Non-Goals

- Changing the information architecture, the queue's ranking rule, or what any screen
  says.
- A theme stored on the account. The choice is per browser, as it was.
- Entering and leaving animations for queue rows: a thread that appears or drops out
  of the queue still does so without motion.
- Any animation that loops on a screen staff use all day.

## User Flow

1. A visitor lands on `/login`: the pitch on the left, a small inbox preview on the
   right whose top row changes as a brief lands, and the sign-in card under it. A
   Light / Dark control sits at the top of the page.
2. They press `View demo` and land in the ranked inbox. Opening a thread fades its
   messages in. The brief panel shows the thread's brief at once.
3. They press `Generate new brief` or `Run pass`. The brief's three fields write
   themselves in, and any row whose rank changed slides into place in the queue.
4. They press `Copy reply`: the button shows a tick and "Copied" for a moment.
5. They open Settings and switch to Dark; the choice holds across reloads in that
   browser. There is no theme control anywhere else inside the app.

## Requirements

- Motion only through the Motion library (`motion`) and CSS; nothing else animates.
- Every animation reads the system's reduced-motion preference and turns off: Motion
  through `MotionConfig` and a shared transition rule, CSS through one rule in
  `globals.css`. The preference is read live, so turning it on with a page open
  stops that page's motion, the login preview's loop included.
- A brief writes itself in within two seconds whatever its length: lines pack
  closer when there are more than the budget holds.
- Both themes meet WCAG AA contrast for text on every surface they are used on.
- Texts are never sent in demo mode; nothing here touches the send path.

## User Stories

- As a visitor, I want the login page to show me what Attend does, so that I
  understand the product before I sign in.
- As a service advisor, I want to see rows move when the queue re-ranks, so that I
  know what just changed and why the top of my inbox is different.
- As a service advisor, I want a calmer screen with less colour on every row, so that
  the colour that remains tells me something.
- As a visitor who turns motion off on my system, I want Attend to respect that, so
  that the product is usable for me.

## Acceptance Criteria

- Given `/login` in a browser with no stored theme, when it renders, then it is light,
  a Light / Dark control is visible at the top, the pitch is on one side and an
  animated inbox preview is on the other above the sign-in card.
- Given the control set to Dark on `/login`, when the page is reloaded or the visitor
  signs in, then the app is dark.
- Given a signed-in advisor, when any screen inside the app renders, then no theme
  control appears in the side rail or the phone account menu, and `/settings` shows an
  Appearance section with the Light / Dark control.
- Given a service advisor, when they open `/settings`, then they see Appearance and not
  the staff, dealership or integration sections.
- Given the inbox with a thread whose brief re-ranks it, when the brief lands, then the
  rows whose order changed move to their new positions over about 250ms rather than
  appearing there.
- Given an open thread, when a new brief arrives, then Summary, Next action and
  Suggested reply fade in one line after another; when a thread with an existing brief
  is opened, they do not animate.
- Given any queue row, the brief header, or a Tasks row, when it renders, then priority
  is a small coloured dot with its word beside it and not a pill.
- Given `Accept` or `Copy reply`, when it succeeds, then the button shows a tick with
  "Accepted" or "Copied" for a moment and no success banner appears under the panel.
- Given a system with reduced motion on, when any of the above happens, then it
  happens without animation.
- Given a 390px phone and a 1440px desktop in both themes, when login, inbox, thread
  and settings are opened, then nothing overlaps or overflows and text meets AA
  contrast.

## Edge Cases

- A brief that arrives from a pass while the thread is open: the panel adopts it and
  writes it in, which it did not do before (it kept its first brief until the thread
  was reopened).
- A rank that does not change when a brief lands: no row moves.
- A theme stored before this change (`ctx-theme`) is honoured unchanged.
- A browser that refuses storage: the control still switches the page for this visit.
- Reduced motion on: the login preview shows its list fully ranked and stays
  still.

## Data Requirements

No new data. The theme stays in the browser under the existing `ctx-theme` key. No
product event is written for a theme change, a tick or an animation.

## Analytics / Success Metrics

No live usage metrics yet. Expected outcome: a visitor understands the ranking idea
from the login page before signing in, and can see the queue re-rank when a brief lands.
Metric to track after launch: the share of demo visits that press `View demo`, and the
share of signed-in demo visits that generate a brief or run a pass.

## Risks

- The queue is rendered on the server and re-ordered on a refresh, so row motion
  depends on each row keeping its identity across that refresh. Verified in the running
  app; a future change that re-keys rows would silently remove the motion.
- Motion is a new dependency in the client bundle. It is used through a handful of
  small wrappers so it can be replaced from one place.
- Opening Settings to every role widens a page that was manager-only. Every section
  that writes anything is still gated by role, and the server actions behind them
  check again.

## Open Questions

- Whether the theme should follow the account rather than the browser once staff share
  machines. Per browser matches the demo, which is one account shared by every visitor.

## Tickets

Kept inside this PRD; the work shipped as one change.

1. Theme: default light, control at the top of `/login`, Appearance on `/settings`,
   removed from the rail and the account menu, Settings reachable by every role.
2. Motion foundation: `MotionConfig` with reduced motion, a shared transition rule, the
   CSS reduced-motion rule.
3. Queue rows slide on re-rank.
4. The brief writes itself on arrival; `Accept` and `Copy reply` tick.
5. Message bubbles enter with motion.
6. Visual system: tokens, row spacing, priority dot on queue, brief and Tasks.
7. Designed login page with the looping preview.
8. Screenshots, GIF and README.

## Implementation Notes

- Motion lives in a few client wrappers: the queue list and row, the brief's text,
  the message bubble, the confirmation tick and the login preview. Server components
  keep rendering what goes inside them.
- The shared transition rule is a pure function (`src/lib/motion.ts`) so the durations
  and the reduced-motion answer are tested rather than repeated.
- The login preview's re-ranking sequence is a pure function too
  (`src/lib/login-preview.ts`), so the loop is data the component steps through.

## Feature Notes

The product problem was presentation, not function: the demo did everything it claimed
and showed none of it happening. Each pick here is motion or colour in the service of
one fact the advisor needs - what just moved, what just arrived, what is urgent - and
every animation has a reduced-motion answer. The one scope decision worth recording is
the theme: the owner asked for it to start light on the login page and then move to
Settings, which meant opening Settings to the advisor, who could not reach it before.
No live usage metrics yet; the signal to watch is whether demo visitors who see the
login preview go on to press `View demo`.

Captures, in `content/feature-assets/2026-12-11-look-and-motion/`: the login page and
the open thread before and after at 1440x900 in light, the login page after in dark,
the thread after on a 390px phone in both themes, Settings for the advisor, and two
recordings - `login-preview.gif`, one loop of the login preview, and
`rerank-and-brief.gif`, `Generate new brief` on a thread with the row sliding up the
queue as the brief writes itself in. The recordings were made against a freshly seeded
demo and a local stand-in AI provider whose one scripted brief was only ever generated
on the thread being recorded, so the brief text in them is illustrative rather than
model output.
