---
name: design
description: How Attend's interface is built and how to make a new or changed screen match it - tokens, primitives, what each colour means, the layout rules, and the traps that have already cost time. Read before changing anything that renders (src/components, src/app pages, globals.css).
---

# Building Attend's interface

The look was approved by the owner from a mockup on 2026-12-21. Fonts, the teal
accent, the token values and the logo tile are settled: ask before changing any
of them. What you are free to do is build new screens out of what is here.

The Inbox and the open thread carry the whole system. Tasks, Customers, Command
Center, Templates, Settings, Coverage and Login carry only the shared primitives
(badge, radius, rail) and are waiting for their own pass. The login page's inbox
preview (`src/components/inbox-preview.tsx`) still draws the older row.

Why it looks the way it does:
`content/prds/2026-12-21-the-inbox-reads-as-a-product.md` and
`content/decisions/2026-12-21-colour-says-whose-turn-it-is.md`.

## Tokens

Every colour, size and radius is a token in `src/app/globals.css`; its header
comment explains how a token becomes a utility. The rules that follow from it:

- Write the token utility (`bg-surface`, `text-text-muted`, `rounded-md`,
  `text-400`). Never a hex value, a Tailwind palette colour or a `dark:` twin:
  a colour utility reads the variable, so the dark theme comes for free.
- A new colour is a new token with a light and a dark value, added in both
  places, and its text and surface pair has to clear 4.5:1 (3:1 for a focus
  mark or an icon that is the only signal). Compute it; do not judge by eye.
- Type is the seven-step scale `text-100` to `text-700` (11px to 22px).
  `text-800` and `text-900` are the login pitch and nothing else. Body text in
  the app is `text-300` or `text-400`.
- Radius: `rounded-md` on controls, `rounded-lg` on cards, `rounded-bubble` on
  a message, `rounded-full` on a badge or an avatar.
- Flat by default. `shadow-low` and `shadow-mid` are for things that float.

## What each colour means

Colour is meaning here, decided once so nobody decides per screen. The full
list is the comment on `Badge` in `src/components/ui/badge.tsx`; in short:

| Tone | Means |
| --- | --- |
| accent (teal) | Attend itself: the primary action, the selected or active thing, what the brief says to do, a text that was sent |
| critical | Urgent, a failed send, waiting on staff, overdue, no consent, a possible stop request |
| warning | High, an internal note, an open follow-up, waiting on the customer |
| info | an open thread, the AI's Normal rank |
| success | consent granted, closed, a confirmation |
| neutral | a department, a tag, an ordinary staff rank, a brief that no longer describes the thread |

One accent button per region of a view. If two things in a region both want to
be the accent button, one of them is a secondary.

## Primitives

Build from `src/components/ui` before writing a class list by hand:

- `Button` and `ButtonLink` - `primary`, `secondary`, `tertiary`, `critical`;
  sizes `sm` (28px), `md` (32px), `icon`.
- `Input`, `Textarea`, `Select`, `Label`, `Checkbox` in `field.tsx`.
- `Badge` - a borderless pill; `count` for a number.
- `SectionHeader` - a title with at most one count or action beside it.
- `Alert` - a message with a tone; `inline` inside a form.
- `Bubble` and `bubbleKind` - one message in a thread. `bubbleKind` owns the
  order that keeps a failed text from wearing the sent colour.
- `PriorityDot` - a rank as a dot and a muted word (the brief, Tasks).

And the inbox's own pieces, which the other screens should reuse rather than
redraw: `RowRank` and `RankChip` (`src/components/row-rank.tsx`),
`ConsentBadge`, `TickButtonLabel` (`src/components/confirmation-tick.tsx`),
`NewFollowUp` for a form that opens from a section's `New` action.

Patterns to copy:

- **A tinted card for what Attend is telling her**: `rounded-lg bg-accent-surface
  p-3.5`, heading in `text-accent`, the words she can act on set on `bg-surface`
  inside it. See `AiOpsBrief`.
- **A next-step block**: `rounded-md bg-accent-surface text-accent px-2.5 py-2
  text-200 font-medium`, and `bg-surface-strong text-text-muted` once it is an
  earlier brief. See the queue row in `inbox-view.tsx`.
- **Label and value rows** for a panel of settings: a two-column grid, label in
  `text-300` muted. See `ConversationControls`.
- **Icon rows** for facts about a person, each with an `sr-only` label. See
  `CustomerProfile`.
- **A form that is not always open**: mounted, `hidden` until asked for, closed
  again when its action resolves. See `NewFollowUp`.
- **Two things written in one box**: two forms in one card, one hidden, each
  with its own button and colour. See `MessageComposer`. A note must never
  share a form with Send; `tests/thread-bubble.test.ts` pins that.

## Layout

- The shell is `src/components/app-shell.tsx`: a dark rail on the left from `lg`
  up, a bottom bar below it. The rail is the dark token set applied to a
  subtree (`dark nav-rail`), so components inside it use the ordinary
  utilities and need no rail-specific classes.
- Column widths are the `--layout-*` tokens. The thread column is what is left
  after the rail, the queue and the panel: 276px at 1024 wide, which is
  narrower than a phone.
- So a component in the thread column sizes to its container, not the screen:
  put `@container` on it and use `@xs:` / `@md:` variants. The thread header
  and the composer both do. A `lg:` variant there answers the wrong question.
- A page scrolls inside its columns on a wide screen and as one page on a
  phone. The document itself should never scroll on a wide screen.
- Components talk across the panel with window events, not props:
  `src/lib/use-reply.ts` and `src/lib/brief-forms.ts`. The owner of a form
  listens and opens itself.

## Motion

All timing comes from `src/lib/motion.ts`, and every animated component asks
`usePrefersReducedMotion()` and passes the answer to `transitionFor`. No inline
durations, and nothing that moves without a reduced-motion answer.

## Traps

Each of these has already cost time here.

- **A `text-*` or `font-*` utility on a `<button>` or form control does
  nothing.** The `font: inherit` reset in `globals.css` is unlayered and wins.
  Size the text on a child `<span>`, or use the `ui-control-text*` classes.
- **An `sr-only` element inside a scrolling box needs a positioned ancestor
  inside that box.** Otherwise it hangs off the page and the whole screen
  scrolls past its foot. The thread panel's `<aside>` is `relative` for this.
- **A green confirmation tick vanishes on an accent button.** Pass
  `tone="inherit"` to `TickButtonLabel` on a `primary` button.
- **A `<select>` in a wrapping flex row will not shrink without `min-w-0`**: its
  longest option sets its minimum width.
- **A focus ring is the only focus mark on a link that drops its outline.** On
  a dark field the default `--color-focus-ring` is too faint; the rail sets
  its own.
- **A constant exported from a `"use client"` module cannot be imported by a
  server component.** Shared class strings and helpers live in a plain module
  (`src/components/ui`, `src/lib`).
- **Some class lists are pinned by tests** that read the source:
  `tests/phone-layout.test.ts`, `tests/templates.test.ts`,
  `tests/row-rank.test.ts`, `tests/thread-bubble.test.ts`. If one fails after
  a restyle, read what it protects before touching the test.

## Checking a screen

Run the app the way `.claude/skills/verify/SKILL.md` describes, then look at
every screen you touched:

1. At 1440, 1280 and 1024 wide, and on an emulated 390px phone (a narrowed
   window is not a phone).
2. In light and in dark. The theme is `localStorage["ctx-theme"]` and the
   `dark` class on `<html>`, not the system colour scheme.
3. With `localStorage["attend-tour"] = "done"`, and once without it if you
   moved anything the first-visit tour points at (`data-tour` attributes).
4. With `OPENAI_API_KEY` set to any placeholder, so `Run pass` and
   `Generate new brief` are on screen for layout. Do not press them.
5. For page overflow: `document.scrollingElement.scrollHeight` should equal
   `innerHeight` on a wide screen, and `scrollWidth` should equal `innerWidth`
   everywhere.
6. With the browser console open. A hydration warning is a defect.

Then the paperwork this repo expects for a visible change: a PRD and its index
row, a decision log when a settled call is reversed, before and after captures
under `content/feature-assets/`, and fresh `public/screenshots/` if a README
image went stale (the recipe is in `README.md`).
