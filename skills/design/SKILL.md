---
name: design
description: Use whenever building or changing any user interface - web pages, apps, components, dashboards, landing pages, interactive widgets - and whenever writing UI copy (hints, captions, subtitles, helper text, empty states, labels). Also for "design this screen", "mock", "mock it up" and "Mobbin". The test for every line and control is whether the person would be worse off without it; an interface shows how it works instead of explaining itself. Covers how to design a screen (research how real apps solve it on Mobbin and the web, the product's design language, judging the whole page, a mock for comments), saying a thing once, decisions (controls, a recommended option, confidence), what to cut, what to show instead, motion and haptics, and a check before shipping with measured numbers.
---

# Design

Every line and every control on a screen must pass one test: would the person be worse off without it? If not, it goes. Generated pages fail this most often by adding words: text that explains the interface ("Scroll the stubs, or use the arrow keys"), restates a heading, or repeats on every row. An interface should show how it works instead.

This works in any repo and on any surface. Read the product's stack, components and design language from the repo. Never assume a framework.

## Show, don't tell

The screen shows the true state. When a state should not exist, fix the state. Never explain around it.

## Say it once

A page that repeats itself overwhelms, even when every line on it is true. Say a thing once, at the highest level where it is true: a fact about every row goes in the group's heading, a fact about the whole page goes in the page's heading. A row shows only what differs from its neighbours. Detail lives on demand, in a side pane or on focus. Design for the largest count a real user has, not for 3 rows. Checks 4 to 14 in "Before shipping" test this section and "Decisions".

- Context needed to decide is never cut. It moves to the lowest place that is still in view when the person acts: the group's heading, or the pane for the row in hand. Say it there once. For each decision, name the evidence the person needs; it must be on screen when they act.
- Exceptions first. When most items in a list are routine, fold the routine ones behind one line with a count and one bulk action, and show only the items that need a person. The folded line says what it hides, and the bulk action can be undone.
- At most two levels of disclosure: the row, then its pane. A third level, such as a dialog opened from a pane, needs a reason in `Proof`.
- Nothing a person needs is reachable only on hover. Touch has no hover, and 30 rows are 30 hovers. Hover may repeat what focus, a press or the pane already shows.

## Decisions

A decision is any point where the person chooses: an option, a value, a confirm.

- At most 3 controls per decision in view. More needs a reason in `Proof`. Name the recommended option. Pre-select it only when there is evidence for it.
- A pre-filled judgement shows where it came from and, when the system has one, how sure it is. A suggestion the person would confirm, that is wrong in a way the screen could not show, is a finding.

The numbers in this skill (3 rows, 3 controls, 2 levels, one screen) are tunable defaults, not laws. Each marks where research and past walks found people slow down or get lost. Change one for a product in its repo's instruction file, with the reason.

## Cut on sight

- Usage instructions: "Scroll to...", "Click to...", "Tap to...", "Hover to...", "Swipe...", "Drag...", "Use the arrow keys...".
- Captions that narrate the interaction: "The map updates as you scroll", "fills in as you go", "Select a flight to see its route".
- Subtitles that restate the heading, and stacks of eyebrow label plus title plus standfirst plus hint over one component.
- Filler invitations: "Explore", "Discover", "Here you can...", "Take a look", "Learn more" with nothing specific behind it.

Text that explains around a confusing state ("Saved. We will carry on from here." on an order that will never ship) is a bug report, not copy. Fix the state, then show it plainly. the `general-fix` skill covers how.

Keep text a person needs in order to act or to stay safe: form errors, a confirm on a destructive action, a legal line. Keep accessible names (`aria-label`, `.sr-only` text): they are for screen readers, not visual chatter, and removing the visible hint must never remove the accessible one.

## Show it instead

| Instead of saying | Show |
|---|---|
| "Scroll sideways" | Let the next item peek past the edge. Give the row one small nudge the first time it comes into view. Put a track under it (ticks, a belt, a conveyor) that bobs while idle and runs with the scroll. Snap points. |
| "Click or tap to open" | Hover and press states, a pointer cursor, a + or chevron that turns. |
| "Drag" | A grab cursor, a visible handle, a slight wobble on first view. |
| "This updates live" | Let it update, and animate the change. |
| "Use the keyboard" | A visible focus ring and keys that just work (arrows, Home, End). |
| "You can feel it" | Haptics on discrete steps. |

## Motion and haptics rules

- One idle hint at most, and it stops for good once the person interacts. No looping attention-grabbers.
- `prefers-reduced-motion`: no nudge, no bob. The still state must read on its own.
- Haptics only after a user gesture, only on discrete events (an item snapping to centre, a toggle), short (5 to 10 ms), throttled to one per ~45 ms, never continuous. Android: `navigator.vibrate(8)`, wrapped in try. iOS Safari has no Vibration API; from iOS 18, clicking a hidden `<label><input type="checkbox" switch></label>` gives a system haptic. Keep it `aria-hidden`, off screen, and restore keyboard focus after the click. Say plainly that phone haptics are untested until someone has felt them on a device.
- Without JS the page must still make sense with no instruction text: plain lists and headings.

The web names above are for a web UI. On another surface, use that platform's own reduced-motion setting, haptics and accessible names, under the same rules.

## How to design a screen

Use this method for every build or change that touches a UI. The mock comes before the build. In Mixed the lead orchestrates and briefs the `architect` as designer. In Codex the lead designs the screen or briefs the `architect`. Research, copy and review go where the `routing` skill sends them. Whoever designs or builds a screen never gives the verdict on it.

1. Check the plan three ways: a design critique (hierarchy, consistency, usability), a UX copy pass (every string earns its place, under the rules above), and an accessibility review (contrast, keyboard, focus, touch target size, screen reader names). Use the runtime's design critique, UX copy and accessibility skills when it has them. If not, do the three checks yourself. They improve the draft. They are not the verdict, which comes from the reviewers after the build.
2. Look at how real apps solve the same screen before you design it. Dispatch `researcher` with the screen's job in one sentence and the platform, or do this step yourself when the `routing` skill drops that role. Ask for patterns with their sources, never for a design.
   - If the Mobbin setting in the core rules is `use` and the session lists the Mobbin tools, the brief says to use them: search screens, flows and sections for the same job; save each pick worth citing to one collection per screen, made or found by name; add a note to each pick on what to take from it; and return the collection's contents with links.
   - Otherwise (the setting is `off`, or the session lists no Mobbin tools), the brief asks for web search instead, and your report says the research used web search and why.
   - Never describe a screen you did not open. A pattern with no source is left out.
3. Fit the product's own design language. Read the brand and design docs that the repo's instruction file names before you propose anything. If it names none, read the existing screens and shared components, and match them.
4. Judge the whole page, not one component. Show the component inside the real page, with whatever sits above and below it. A part that looks right alone can clash with what sits under it, and the fix is often to merge the two.
5. Give each page one purpose. Check every proposal against the product's page map, and do not repeat one page's job on another.
6. Show the full page as a mock in the real app frame, that the user can open in a browser. Cite the saved picks it draws on. If the user asked to review the mock, post it and stop as the `s-mode` skill "Stop only for" says. Otherwise post it, and build from it. To post is to show it in the thread, never to publish it. The words on it follow the Copy setting in the core rules. With `lead`, the user is not asked about wording.
7. A role or another session cannot see this skill. Do step 2 before you brief it, and put the findings in the brief, so the role dispatches nobody. Write steps 1 and 3 to 6 into the brief of any role that builds or changes UI, with "Say it once", "Decisions" and their checks, and the other rules of this skill that the work touches.

After the build, prove it with the `prove` skill rung 6: the page measured, screenshots of the real page judged with vision against the goal and the mock by a fresh reviewer, and the numbers explained, by a separate critic when the routing table has one. When motion changed, the reviewer also gets a recording of a real interaction and one with reduced motion on. When a person decides something on the screen, also climb rung 7: walk the flow as the user, decide each step from the screen alone, and record what each decision cost.

## Copy a customer reads

Copy a customer reads never casts them as late or holding things up, however soft the words. State the facts (a state, a chip, a count) and cut sentences that nudge or remind.

When the user or the repo supplies a short human-written sample or approved passages, put the same sample in the brief of the copy writer and of the copy critic. Ask the critic which line sounds out of place beside it, and why. The sample sets the voice. It is not a source of facts, and it approves nothing: new words still follow the Copy setting, and legal text and emails the product sends by itself still need the user's yes. Leave out a sample that holds a customer's private text or that the vendor may not see. With no sample, use the product's existing copy. Never write one yourself and call it human.

## Patterns to avoid

These read as generated. Do not use them unless the product's design language already does:

- a cream or off-white page background;
- italic accent words in headlines;
- numbered labels such as 01, 02, 03;
- monospace labels;
- pill-shaped buttons.

## Before shipping

Run these on the real page during the `prove` skill rung 6.

1. Read every visible string and control on the page. For each, ask whether someone who never sees it would be worse off. If not, delete it.
2. Grep the built page's visible copy for: scroll, click, tap, hover, swipe, drag, "use the", "as you", "here you can". Each hit needs a reason to stay.
3. Check the replacement affordance actually shows: open the page cold, do not touch anything for two seconds, and see whether it is obvious what moves.
4. Load the page with the largest count a real user has. Find every visible string that appears in 3 or more rows and is not that row's own data (its name, amount, date or state when it differs). Cut it, or lift it to the group's heading. A link or button on every row counts: make the row itself the target, or give the group one action.
5. Cut per-row metadata that restates the row's label or its group, such as "Ready" on each row under a heading that says "26 ready".
6. Measure the page height in screens at that count. Each screen past the first needs a reason: something on it the person would miss. Fold, group or move the rest to a side pane.
7. Count the lines of text in each row. Each line past the first must differ from the rows around it.
8. Size each input to its answer: a few words get a one-line field, not a multi-line box.
9. For each decision, count the controls in view. More than 3 needs a reason. The recommended option is named.
10. Find anything a person needs that shows only on hover. The measure lists the controls hidden until a hover or focus. Make each one a person needs show on focus, in the pane or in the row.
11. Count the levels of disclosure to reach each fact. More than 2 needs a reason.
12. For each folded group, write down what you expect inside from its line alone, then open it. A mismatch fails. The line says what it hides, and its bulk action can be undone.
13. Five-second check: look at only the first screen and say what the page is for and what to do first. A wrong answer fails.
14. Measure the page with `measure.mjs` in the `prove` skill's folder, at the largest count and the real viewport, on the change and, where the page exists there, on the default branch. Put the numbers in `Proof`. A rise in any number but the data repeat ratio needs a stated reason. Checks 4 and 6 read their lists from it.
15. When scrolling, dragging, a transition or an animation changed, watch the recordings from `prove` rung 6. The motion must settle, and the idle hint must stop after the first interaction. With reduced motion on, there is no nudge or bob, and the still state reads on its own.
