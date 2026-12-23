# PRD: The Inbox Reads as a Product

## Status

Built

## Date

2026-12-21

## Owner

Cody Johnson

## Summary

The owner's words: "I feel the UI could be improved greatly. I want to update it with a
modern clean aesthetic that is still easy to use and understand." Asked what bothered
them most, the owner picked "looks plain or generic" over density or hierarchy. This is
the first slice: the inbox and the open thread, on desktop and phone, in both themes.
The product calls below are the owner's picks from a mockup approved on 2026-12-21;
this records them and what was built. Tasks, Customers, Command Center, Templates, Settings
and Login follow in later slices on the same system.

## Problem

Attend works, and after the 2026-12-11 look and motion pass it is calm, but it still
reads as a default admin template: gray on white, one thin border after another, and no
brand presence beyond the Send button. The one thing Attend does - rank the queue and
say what to do next - is drawn as a small dot and a line of blue text, so the idea does
not show at a glance. The thread's right-hand panel is seven stacked sections, two of
them forms that sit open whether or not she is using them.

## Target User

The service advisor who works in the inbox all day, and a visitor opening the public
demo who decides in the first screen whether this is a finished product.

## Goal

The inbox looks like Attend and nothing else, the rank and the next step are the first
things read on a row, and the thread's panel holds what she reads rather than forms she
is not filling in. Nothing she can do today is removed.

## Background

The name, the teal accent, Inter and the token system in `globals.css` stay. The owner
chose "evolve it" over a new visual direction.

## v1 Scope

1. **A branded nav rail.** The side rail is a deep teal-ink field in light mode, with
   the same links, alerts and account block.
2. **Rank chips.** Each queue row leads with its position in the queue as a number,
   coloured by the rank on that row. The rank's word takes the same colour.
3. **The next step as a block.** The brief's next action on a row is a tinted block in
   Attend's accent rather than a line of text.
4. **A thread header that names the bike.** The customer's initials, name and consent
   on one line, then the unit and the subject. The phone number moves to the customer
   section of the panel. The header sizes to its own column: in a narrow one the
   initials drop out and `Mark unread` becomes its icon.
5. **Bubbles that say who is talking.** A sent text is the accent colour on the right,
   a customer's text is a plain surface on the left, an internal note keeps the warning
   tint with a dashed edge. An undelivered reply keeps its critical look.
6. **One composer with two modes.** A `Text customer / Internal note` switch replaces
   the panel's separate "Add internal note" form. Note mode turns the box to the note
   tint and its button to `Save note`. The template picker moves into the composer's
   toolbar.
7. **A brief card.** The AI Ops Brief is a tinted card that leads the panel, with
   `Use reply` as its primary action under the suggested reply. `Accept` and `Use note`
   share a row; `Dismiss` and `Generate new brief` sit under them, quieter.
8. **A shorter panel.** Conversation controls become label and value rows, and `Save
   controls` appears only once something has changed; customer details and the unit
   share one section; "Create follow-up" becomes a `New` action on the Follow-ups
   section that opens the same form.
9. **The next step on a phone.** A strip under the phone's thread header carries the
   brief's next action and a `Brief` link that jumps to the full brief.
10. **Pill badges.** Badges across the app become borderless pills.

## Non-Goals

- Tasks, Customers, Command Center, Templates, Settings and Login. They pick up the
  shared primitives (badge, radius) and nothing else in this slice.
- Changing the ranking rule, what a brief says, the send path, consent or any data.
- Day separators in the thread. The mockup showed them; timestamps stay relative.
- Vehicle photos.

## User Flow

1. She opens the inbox. Each row shows its number in the queue, the customer, the rank
   and state, the latest words, and the next step in a tinted block.
2. She opens the top thread. The header names the customer and the bike. The brief card
   on the right gives the summary, the next action and a suggested reply.
3. She presses `Use reply`. The reply lands in the composer, which is in
   `Text customer` mode. She edits and presses `Send`.
4. She switches the composer to `Internal note`. The box turns to the note tint and
   says only staff see it. She writes a note and presses `Save note`.
5. She presses `New` on Follow-ups. The create form opens there. She adds the
   follow-up and the form closes.
6. On a phone she opens a thread and reads the next step in the strip under the header.
   `Brief` takes her to the full brief below the conversation.

## Requirements

- Every colour comes from a token in `globals.css`; both themes meet WCAG AA for text.
- A note can never be sent as a text and a text can never be saved as a note: the two
  modes are two separate forms, and the composer opens in `Text customer` every time a
  thread is opened.
- The brief's `Use note` and `Use as follow-up` still fill the note and the follow-up
  title, and open the place each now lives.
- A half-written note survives a switch to `Text customer` and back.
- Texts are never sent in demo mode; nothing here touches the send path.
- All motion keeps honouring reduced motion.

## User Stories

- As a service advisor, I want to see where a thread sits in my queue and what to do
  about it without reading the row, so that I start with the right customer.
- As a service advisor, I want one place to write, for a text or a note, so that the
  panel shows me the customer rather than empty forms.
- As a visitor, I want the demo to look like a finished product, so that I take the
  idea seriously.

## Acceptance Criteria

- Given the inbox, when it renders, then each row leads with its position number in a
  chip coloured by that row's rank, and a row with a brief shows the next action in a
  tinted block.
- Given a wide screen in light mode, when any app page renders, then the side rail is
  the dark teal-ink field with the same links, alert list and account block as before.
- Given an open thread, when it renders, then the header shows the customer's initials,
  name and consent badge, and the unit and subject under them.
- Given an open thread, when she presses `Use reply`, then the suggested reply is in
  the composer in `Text customer` mode.
- Given the composer, when she switches to `Internal note`, then the box takes the note
  tint, says only staff see it, and its button reads `Save note`; saving adds an
  internal note to the thread and sends nothing.
- Given the brief, when she presses `Use note`, then the composer switches to
  `Internal note` with the next action in the box.
- Given the Follow-ups section, when she presses `New`, then the create form opens in
  that section; when the follow-up is added, the form closes and the follow-up is
  listed.
- Given the brief, when she presses `Use as follow-up`, then the create form opens with
  the title filled.
- Given a 390px phone, when a thread with a brief is open, then a strip under the
  header shows the next action and a `Brief` link that scrolls to the brief.
- Given a 390px phone and a 1440px desktop in both themes, when the inbox and a thread
  are opened, then nothing overlaps or overflows and text meets AA contrast.
- Given a 1024px desktop, when a thread is opened, then the header, the composer and
  the brief's buttons stay inside their columns.

## Edge Cases

- A thread with no brief: no next-step block on the row, no strip on the phone, and
  the panel offers `Generate brief` as before.
- A dismissed brief: the row falls back to the staff rank and shows no block.
- An earlier brief: the block says "Earlier brief:" and the chip is neutral.
- A customer with no vehicle: the header shows the subject alone.
- A blocked send: `Text customer` is disabled as before; `Internal note` still works.
- A filtered or searched queue: the number is the row's position in what is listed.

## Data Requirements

No new data. No migration. No new product event.

## Analytics / Success Metrics

No live usage metrics yet. The signal to watch is the share of demo visits that open a
thread and press `Use reply` or `Send`.

## Risks

- One box for texts and notes is the classic way to send a note to a customer. The two
  modes are separate forms with separate buttons and a different colour, and the box
  resets to `Text customer` on every thread.
- This reverses two calls from 2026-12-11: sent texts were gray so that colour in a
  thread only meant something, and the rank's word was muted. See
  [the decision log](../decisions/2026-12-21-colour-says-whose-turn-it-is.md).
- The login page's inbox preview still draws the old rows, and `login.png` in the
  README was not recaptured, until the Login slice.

## Open Questions

- Whether the phone bar should take the rail's dark field too. It stays light for now.

## Tickets

Kept inside this PRD; the work ships as one change.

1. Tokens: rail palette, sent bubble, larger control radius.
2. Nav rail.
3. Queue rows: rank chip, coloured rank word, next-step block.
4. Thread header and bubbles.
5. Composer card with the mode switch and the note form.
6. Brief card.
7. Panel: control rows, customer and unit, Follow-ups with `New`.
8. Phone next-step strip.
9. Pill badges.

## Implementation Notes

- The rail is the dark token set applied to a subtree, with only its surfaces
  overridden, so every component inside it keeps using the ordinary utilities.
- `Use note` and `Use as follow-up` reach the composer and the follow-up form the same
  way `Use reply` does: a window event the owner of the form answers.

## Feature Notes

The product problem was that Attend's one idea, a ranked queue that says what to do
next, was drawn as a dot and a line of blue text, so the screen read as a generic admin
template. The slice makes the rank and the next step the first things on a row and
gives the product a colour of its own, without removing anything the advisor could do.

Three things came out of building it that the mockup did not show:

- The thread column is narrower on a 1024px laptop (276px) than on a phone, so the
  header and the composer size to their own width rather than the screen's. The queue
  and panel minimums came down (320 to 288, 264 to 248) to give the thread that room;
  before this slice it had 220px there.
- The "done" tick on `Use reply` was green, which vanished on the accent button. It now
  takes the button's own text colour there.
- The customer rows' screen-reader labels sat outside the panel's scroll box and made
  the whole screen scroll past its foot. The panel is now their positioning parent.

Verified on 2026-12-21 against a freshly seeded local demo in headless Chrome, signed
in as the seeded service advisor: `Use reply`, `Use note`, `Save note`, a simulated
send, `Use as follow-up`, `New`, `Cancel` and an empty-title submit, the first-visit
tour on both screens, and the inbox and a thread at 1440, 1280 and 1024 wide and on an
emulated 390px phone in both themes, with no console errors and no overflow. Not
verified: a real (non-demo) send, and a live `Generate new brief` or `Run pass` (no
provider key locally; the buttons were checked for layout only).

Contrast was computed from the token values for every text and surface pair this slice
introduces or newly combines. The lowest in light is the meta line under a bubble
(4.8:1) and in dark the rail's faint text (5.2:1); a sent text is 6.0:1 in light and
7.5:1 in dark. All clear the 4.5:1 that AA asks of body text.

No live usage metrics yet. Metric to track after launch: the share of demo visits that
open a thread and press `Use reply` or `Send`.

Captures, in `content/feature-assets/2026-12-21-inbox-redesign/`: the inbox and the
open thread before and after at 1440x900 in light, the thread before and after on a
390px phone, the thread after in dark on both, the inbox after on a phone, and the
composer in `Internal note` mode. `inbox.png` and `tasks.png` in `public/screenshots/`
were recaptured the same day.
