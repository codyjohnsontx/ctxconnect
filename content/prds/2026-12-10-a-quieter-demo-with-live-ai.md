# PRD: A Quieter Demo With Live AI

## Status

Built

## Date

2026-12-10

## Summary

A visitor walking the live demo met a login headline that assumed the advisor's pronoun,
an inbox that announced "AI is not configured" in place of the product's main idea, and
a screen stacked with banners, open filter controls, status lines and up to seven tags
per row. This change puts live AI behind the demo on a free model, says "demo" once in
one quiet strip, and cuts the inbox and the brief down to what an advisor acts on. The
product calls were the owner's; this records them.

## Problem

The demo is how people meet Attend, and it was showing them the scaffolding instead of
the product. The one sentence the product exists to prove - Attend reads every
conversation and tells the advisor what to do next - was buried under notices about the
demo, the AI configuration and the pass's coverage, and the AI that should have been the
point was switched off.

## Target User

A visitor opening the public demo, who is looking at the service advisor's workspace.
The advisor herself benefits from the same cuts: fewer tags and fewer status lines are
less to scan at the write-up desk.

## Goal

A visitor lands in a ranked inbox that reads as one calm tool, sees real AI briefs, and
is pointed at the three things that matter - the ranking, the brief, the suggested reply
- without reading a single banner about configuration.

## v1 Scope

1. **Pitch pronoun.** The login headline, and the same line in `CLAUDE.md`, `AGENTS.md`
   and the demo script, read "tells them what to do next". Dated decision and PRD
   records keep the words they were written with.
2. **Live AI on a free model.** The brief call moves from OpenAI's Responses API to chat
   completions, the format every OpenAI-compatible provider implements, with a strict
   `json_schema` response format - the structured-output form Gemini's OpenAI-compatible
   endpoint documents. `OPENAI_BASE_URL` points it at any such provider; the demo uses
   Gemini Flash on Google AI Studio's free tier. `OPENAI_API_KEY` and `OPENAI_MODEL` keep
   their names. The brief's shape and validation are unchanged.
3. **Demo guardrails.** New briefs for the demo account are capped per rolling hour
   (`DEMO_AI_HOURLY_LIMIT`, default 5), server-side, replacing the daily cap. Briefs are
   stored, and a thread is only briefed again when something new happens in it, so
   every brief already written is shown without counting against the cap. Asking the
   demo for a new brief on a thread whose brief is still current returns the stored one
   with "Brief is up to date." and spends nothing, unless that brief was dismissed: a
   rejected brief is never served back, so asking again generates a new one against the
   cap. Real accounts always generate.
4. **No key, no banner.** Without a key the inbox shows the briefs it already has and
   simply does not offer `Run pass` or `Generate new brief`.
5. **One demo strip.** "Demo dealership. Texts are not sent." at the top of every screen
   for the demo account, replacing the AI banner and the composer's demo-mode banner.
   The send route still refuses the demo account; the strip is only the notice.
6. **Filters behind one button.** Search plus one `Filters` button; every other control
   is in a panel under it, and the button carries the active count.
7. **Two tags per row.** Priority (the AI's risk, or the staff priority when nothing
   current rates the thread) and one status (`Escalate` when the brief says so,
   otherwise the conversation status). Department, follow-up and tags move to the
   thread header.
8. **No header status lines.** The "N conversations, ranked by..." line, the "4 of 5
   briefed, newest brief..." line and the `Shared` badge are gone.
9. **First-visit tour.** Three notes - "Ranked by what needs you", "AI brief",
   "Suggested reply" - shown once per browser, skippable, closable with Escape. From
   the queue, its first note opens the top thread, where the other two live.
10. **A shorter brief.** Summary, Next action and Suggested reply up front; Customer
    need, Risk, Escalation and Follow-up (with `Use as follow-up`) behind `More`.

## Non-Goals

- The look and motion pass: a designed login page, the light/dark toggle, rows
  re-ranking with motion, briefs fading in, a tighter visual system, thread polish and
  reduced motion. That is a separate change.
- Sending texts from the demo.
- A per-visitor AI allowance. The demo is one shared account; the cap is shared too.
- Tracking tour completion as a product event.

## Acceptance Criteria

- Given the login page, when it renders, then the headline reads "...and tells them what
  to do next."
- Given `OPENAI_BASE_URL` and `OPENAI_API_KEY` for an OpenAI-compatible provider, when a
  brief is generated, then a chat completion with a strict `json_schema` response format
  is sent to that base URL and the answer is validated against the brief schema before
  it is saved.
- Given the demo account has generated `DEMO_AI_HOURLY_LIMIT` new briefs in the last
  hour, when it asks for another, then the request is refused with a 429 and no
  provider call is made; already stored briefs still show.
- Given the demo account and a thread whose brief is newer than its last message and not
  dismissed, when it presses `Generate new brief`, then the stored brief comes back with
  "Brief is up to date.", no provider call is made and no quota is spent, even at the
  hourly limit. A dismissed brief is not served back; a new one is generated against
  the cap.
- Given no `OPENAI_API_KEY`, when the inbox renders, then no AI banner appears, seeded
  briefs show, and neither `Run pass` nor `Generate new brief` is offered.
- Given the demo account, when any screen renders, then one strip reads "Demo
  dealership. Texts are not sent." and the composer shows no demo banner; sending is
  still refused by the server.
- Given the inbox, when it renders, then the header holds the heading, search and one
  `Filters` button, and no coverage line or `Shared` badge.
- Given any queue row, when it renders, then it carries at most two tags.
- Given a first visit in a browser, when the inbox opens, then the tour's first note
  shows; when it is skipped or finished, then it never shows again in that browser.
- Given an open thread with a brief, when the panel renders, then Summary, Next action
  and Suggested reply are visible and the rest is under `More`.
- Given a 390px phone and a desktop, when each screen above is opened, then nothing
  overlaps or overflows.

## Risks / Open Questions

- The hourly cap is read then spent with no reservation, so simultaneous `Run pass`
  presses on the shared account can overspend it; the README's known limit applies,
  now against a free tier.
- Gemini's free tier has its own rate limits. A burst beyond them fails as a provider
  failure: the thread keeps its earlier brief and nothing is fabricated.
- With a Gemini key set in production, the nightly reseed regenerates the seeded briefs
  through Gemini too, unless `SEED_AI_BRIEFS=false`.
- The tour is per browser, so a visitor on a second device sees it again. Accepted:
  the demo is one shared account, so per-account memory would show it to nobody after
  the first visitor.

## Feature Notes

The problem was not a missing feature but too many visible ones. Every cut here was
chosen against one test: does a service advisor - or a visitor looking over her
shoulder - need this on screen to decide what to do next? The status lines, the badges
and the banners each told the truth, but none of them helped her act. The AI switch is
the other half: moving to the provider-neutral chat format turned "the AI is off in the
demo" into a configuration choice, and a small server-side hourly cap with stored briefs
made a free tier safe to put in front of strangers. No live usage metrics yet; the
signal to watch after launch is whether demo visitors open a thread and expand `More`
or copy a suggested reply.
