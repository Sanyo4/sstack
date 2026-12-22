---
name: prove
description: Use before any change is called done, before a PR is filed, and whenever asked to verify, test, reproduce, screenshot or check that something works. Covers the proof ladder, the repo's verify skill and feature map, driving the real UI, judging screenshots with vision, and recording the proof in the PR.
---

# Prove

Proof is something you watched happen in this session: command output, a reproduction, a screenshot you looked at. A green mocked test does not prove that the screen works. "It compiles" proves nothing.

CI is slow. Local proof comes first, and CI confirms it.

## The ladder

Climb as far as the change reaches. Every rung can fail.

| Rung | What it proves | How |
|---|---|---|
| 1. Reproduce | the problem is real (fixes) | run the failing case before you change anything, and keep the output |
| 2. Static | types and encoded rules hold | the repo's typecheck and lint |
| 3. Tests | the behaviour holds | the related tests, run freely while you work, and one new test that fails without the change |
| 4. Check | nothing else broke | the repo's check command, the one CI runs, as a background command |
| 5. Run it | the real thing works | drive the real surface with the repo's verify skill: UI, CLI or API |
| 6. See it | the screen is right | the page measured, and screenshots from rung 5 judged with vision against the goal |
| 7. Use it | a person can do the task, gets it right, and at what cost | walk the whole flow as the user, decide each step from the screen alone, score against the right answers, record the effort per decision |
| 8. Evals | model behaviour holds | the repo's eval command |

Which rungs a change needs:

- Rungs 2 to 4, always, when the repo has a check command. A repo with code and no check command gets one first, through the New project flow in the `s-mode` skill. A repo with no code to check (only docs or prompts) has no rungs 2 to 4: say so in `Proof`, and climb rung 5 by running what the change describes.
- Rungs 5 and 6, when the diff touches anything a user sees.
- Rung 5, for any change to a CLI or an API.
- Rung 7, when the diff adds or changes a flow where a person decides something: a choice, a review, a confirm.
- Rung 8, when the diff touches prompts, model calls or the evals themselves. An eval that costs money needs the user's yes first.
- Rung 1, for every fix.

How to drive, what to look at and what counts as right are your call.

### Where the check command comes from

The first of these that gives a command wins:

1. The check command the repo's instruction file names.
2. Something named check: a `check` script in `package.json`, run with the repo's package manager; a `check` target in the `Makefile`; a `check` recipe in the `justfile`.
3. The ecosystem's tests: the `typecheck`, `lint` and `test` scripts in `package.json` that exist, in that order (npm's placeholder `test` does not count); a `test` target in the `Makefile`; `Cargo.toml`; `go.mod`; a pytest config; `deno.json`; `mix.exs`; `gradlew`; `pom.xml`; `Package.swift`; a `.sln` file.

A monorepo or a mixed repo adds a root `check` script or a `check` make target in a normal PR.

## Rung 5: run it

1. Find the repo's verify skill at `.claude/skills/verify/SKILL.md`. If there is none, write one first, as `verify-skill.md` in this folder says. A repo with a UI and no verify skill cannot pass rung 5.
2. Find the feature files whose `paths` match the diff. Read them. They name the entry points and the end states.
3. Run the skill's Doctor step. A proof against a stale build is not proof.
4. Drive every entry point the feature file lists that the change can affect, and the success, cancel, error and empty paths. Use the real user path: clicks, keys, routes, commands. An internal function or a test-only endpoint is not the proof.
5. Capture the action and the end state. Load the largest count of items a real user has, not 3 rows, and take full-page screenshots, so rung 6 judges the page a real user scrolls. Shoot each folded group closed and open. Check the side effects too: rows written, files made, messages queued.
6. Dispatch `runner` for a long click-through, with the exact steps. You read its report.
7. Run the skill's Cleanup step. Evidence survives cleanup.

Drive only the data that the verify skill's Data section allows. If that section says the instance holds real customer data and names no synthetic scope, stop and ask.

## Rung 6: see it

1. Save each screenshot where the verify skill's Evidence section says.
2. Measure the page. Dispatch `runner` (on the model the routing table names for measuring) with the exact commands: `node <S Stack>/skills/prove/measure.mjs --url <page> --viewport <WxH>`, run from inside the repo, with the sign-in as `--sign-in <module>` or `--storage-state <file>`, and `--wait <selector>` for an element the loaded data fills. The brief says the sign-in uses the verify skill's synthetic test account, which the user approved for proofs; a runner signs in only on that. Run it on the change and, where the page exists there, on the default branch, at the same count and viewport. Pass `--repeat-min <n>` when the repo's instruction file tunes check 4. Ask for the printed output as it is. It gives the repeat ratio of labels and buttons, the repeat ratio of row data (dates, amounts, names and states that differ between rows of a list or table; text the same in every row counts as a label), the strings that repeat, controls per screen, screens of height, and the controls that are laid out but invisible or shown only by a hover or focus rule. Exit 2 means it measured nothing: fix the sign-in or the URL, never report a number from it.
3. Dispatch `reviewer` (on the model the routing table names for judging screenshots) with the screenshot paths, the goal in one sentence and the feature file. Ask what each screenshot shows, whether it meets the goal, and what is broken or odd anywhere on the page, not only in the changed part. Give the goal, not the answer you hope for.
4. For a dense screen, send crops as well as the full page.
5. Then dispatch the overwhelm critic: a second `reviewer`, on the model the routing table names for overwhelm. When the `routing` skill drops that role ("When Antigravity is out"), skip the first part below and `design` checks 12 and 13, which need someone who has not seen the goal. Answer the rest of the second part yourself. Say so in `Proof`; it does not hold the PR. The critic explains the numbers; it does not give an opinion in their place. Brief it in two parts, because the first answers are spoiled once it has seen the rest:
   - First, only the first-screen shot and each folded group's closed shot, with no goal. Ask what the page is for and what to do first (check 13), and what each folded line holds (check 12). Compare the answers with the goal yourself.
   - Then a follow-up to the same role, or a new dispatch that carries the first answers: the goal, the measured output for both heads, the full-page shots, the open folds, the crops, the viewport size and the item count. Write the `design` skill's "Say it once" and "Decisions" rules and its checks 4 to 12 into it; a role cannot load the skill. Ask, for each number, what on the page makes it and, where it rose against the default branch, whether the change earns the rise. Then pass or fail per check, with the evidence: each repeated string with its count, each row line that restates a neighbour or the group, the controls per decision, each hidden control and whether a person needs it, the disclosure depth, and each fold against what it expected.
   If both reviewers ran in one model family, including in Codex mode, say so in `Proof`.
6. Write down each verdict, and the numbers as one line per head. A rise in the labels-and-buttons repeat ratio, controls per screen, screens of height or hidden controls needs its reason in `Proof`. The data repeat ratio is reported, not a gate; the critic still reads its list for a constant that belongs in a heading.
7. A fail from either reviewer goes back to the build. Never judge the same screenshot again to get a pass.

Run the "Before shipping" check from the `design` skill on the real page here.

## Rung 7: use it

Rung 6 asks whether the screen looks right. Rung 7 asks whether a person can do their job with it. A screen can pass rung 6 and still give a person nothing to decide with.

1. Set up the user's real task on the real surface, with data whose right answers you know: a fixture, an answer key, a seeded case. Use a fresh account or test data the verify skill allows.
2. Walk the whole flow in a browser the session controls, from the first screen to the end state, the way the user would. Do not skip steps by calling the API.
3. At each point where the person decides something, decide from what the screen shows, before you look at the right answer. Then record one row: the screen, what you chose, why, the right answer, and what the decision cost: presses (clicks and keys), screens scrolled, and places read (each separate part of the screen you had to look at). Mark a row where you accepted a pre-filled value without seeing its evidence.
4. Score it: right, wrong, and "couldn't tell from the screen". Every wrong answer and every "couldn't tell" is a finding for the build. So is a pre-filled value accepted without its evidence. Add up the cost for the whole flow. Where the flow exists on the default branch, a fresh walker, with the same task in the same words, walks it there too; a walker that has seen the answers reads less. A total that rises fails unless the person now gets more answers right, or the rise clears a "couldn't tell" or a pre-filled value accepted without its evidence. `Proof` says which. Note anything slow, repeated or confusing on the way.
5. The walker is a judging role (`reviewer`), never the builder, and never sees the code or the answer key until it has decided. Brief it with the user's task in their words, not the design.

Put the table, the score and the cost totals in `Proof`. A flow with any wrong answer, or a "couldn't tell" the design meant to answer, does not pass.

## Record it

The proof goes in the PR body's `Proof` section, as `ship/pr.md` says: one line per rung, the head commit it ran on, and for a fix the failing and the passing output. Proof from an older head does not count for a newer one. After a sync with the default branch, run rung 4 again.

## Keep the map true

- A PR that changes a mapped screen updates its feature file in the same PR.
- A changed UI path that no feature file claims gets added to one, or a new file.
- When the map and the app disagree, the app is right. Fix the map and say so in the PR.
- A full pass over the map is in `verify-skill.md`, "Maintenance pass". Run it when asked, or when three PRs in a row had to correct the map.

## When you cannot prove it

Say which rung you could not reach and why. Do not file a ready PR. Ask the user, or file a draft with "[do not merge]" and the results.

## Report

One line per rung climbed: what you ran, what you saw, the link. For a fix, give the failing output and the passing output. Never hand the user a check you could run.
