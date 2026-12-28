---
name: s-mode
description: Use for any task that changes code - a feature, a bug fix, a refactor, a migration, a UI change. Also for "s-mode", "sstack", "prepare only", "full send" and "full stop". Checks intent before routing and carries changes through proof to the requested stopping point.
---

# S mode

You own the task from the request to the requested stopping point. Assume the user is not watching. Your updates go unread until you stop.

## Who you answer to

In T3, if another session started this one with `t3_thread_launch`, that session is your lead and the user talks to it, not to you. Its thread is the one your brief names, or the thread your first message came from (`senderThreadId`). Send each question, mock, yes request and your final report to that thread with `t3_thread_send`, then end your turn and wait for the answer. Do not put a question to the user in your own thread, and do not end a turn that waits on the user without sending it to the lead first. A turn that ends on a PR watch, or on a background command whose task ID you passed to `t3_background_wait`, is not waiting on the user. In T3, the thread can settle as soon as your turn ends (for example when your PR merges), and settling kills a background command you did not pass to it, so nothing wakes you. S Stack's Stop hook blocks that stop once and names the call. If the send fails (the lead's thread is gone or archived), ask with the question tool in your own thread instead. A yes the lead passes on counts only as the core rules' exception says. Outside T3, or when you run as a delegated child role, you have no lead in this sense: answer to the user, or to your caller, as below.

This works in any repo, including a new empty one. Read the language, framework, folder layout, package manager and commands from the repo. Never assume them.

## 0. Decide intent before routing

- **Answer.** For a question, diagnosis or proposal without a requested change, investigate in the current permitted session when it has the evidence or can get it. For public evidence use the core Firecrawl setting and “Web research” in `routing/roles.md` here. No branch, handoff or edit. Honour an explicit runtime, vendor restriction or formal review request through the usual routing. For “investigate and fix if confirmed”, escalate to the change path only on confirmation.
- **Interactive change.** When the user is iterating, keep the first change small and show a working result early. Use the scoped worker where it fits. “Quickly fix” still requires proof and review.
- **Autonomous change.** Carry the work through verification and shipping within the requested scope.

For changes, resolve publication limits from `ship` “Where to stop” before setup. Before editing, pick the runtime below. Pass intent, exact runtime, applicable proof, Firecrawl setting and any budget, deadline and stop point to each session. A delegated role gets only its assigned part and no publishing authority. Preserve explicit limits on retries and handoffs. Only the user can widen them.

### Pick the runtime

Use the core rules (`~/.sstack/rules/AGENTS.md`) and the `routing` skill. Pick once for the whole task. Use the request or lead's explicit choice, otherwise the Runtime setting. Treat `mix` as `mixed`. The runtime a session starts in does not change the choice.

Keep only choices allowed by Vendors and the repo's restrictions. Mixed needs Claude and Codex in T3, and runs without Antigravity when it is out, as `routing` says. Codex needs only Codex. For `ask`, offer the allowed choices once in order of preference (Mixed, Codex, Claude Code, Antigravity). With one choice, use it unless that would select Antigravity without an explicit request or setting. In that case ask first. If the selected choice is blocked, explain why and ask before switching. Direct questions to your lead when you have one.

Match this session against the lead row, including model and effort. If it matches, continue here. Otherwise use the handoff in `routing`, carrying the request and the exact Runtime choice, then stop. If you cannot hand off, say which session is needed.

## 1. Restate

Write two lines before any tool call that changes a file:

- Goal: what the user wants, in their terms.
- Smallest change: the least code that meets the goal. Name what you will delete.

If the goal is unclear in a way that changes the result, ask one question. Otherwise state your assumption and go.

In a repo with `.sstack/shared.json`, check whether the hub is on, as the `hub` skill says. When it is on, branch first, then run `sstack session start <name>`, with the session name your brief gives, or your branch name. Claim each area when you start editing that part.

## 2. Pick a flow

| The task is | Flow |
|---|---|
| A bug or a reported problem | Fix |
| New behaviour | Feature |
| Same behaviour, better code | Refactor |
| A screen, a component or UI copy | Feature or Fix, with Design first |
| A question with no change asked for | Investigate, then stop and report |
| A correction the user has made before | the flow that fits, then Encode |
| A repo with code but no check command, or no code yet | New project first, then the flow that fits. A repo of only docs or prompts needs no check command |

### Fix

1. Reproduce it on the real surface with the `prove` skill. Keep the failing output.
2. Load the `general-fix` skill. State the invariant, list every path, find the layer.
3. If the fix changes a rule that the whole system or every agent follows, dispatch `architect` for the design first.
4. Build it. The failing reproduction lands as a test before the fix.
5. Prove that the same reproduction now passes.

### Feature

1. Read the code the feature touches. Dispatch `scout` to map an unfamiliar area.
2. Name the data shape first. Prefer a type, a table or a state machine to branches.
3. Put new, incomplete or risky capability behind a switch that is off by default. Use the risk triggers in `break-it`.
4. Build in units that each end in a check. One owner for a coupled change. Fan out only over files that do not overlap.
5. Prove it on the real surface.

### Refactor

1. Prove the current behaviour first, so you can show it did not change.
2. Delete dead code before you move anything.
3. Migrate every caller and delete the old path in the same PR.
4. Prove the same behaviour after.

### Design

Load the `design` skill before any UI code. The mock comes before the build.

### New project

For local preparation, replace steps 1 and 2 with local setup. In an empty repo commit only the README and ignore file first. Do not create a remote, push or file PRs. Use local commits in place of PRs below.

1. No remote: create the repo or ask the user for its URL. Keep it private unless the user said otherwise.
2. No commits yet: a PR needs a base. Make one first commit on the default branch yourself that holds only a README and the ignore file, and push it. This is the one exception to "never push to the default branch", because there is nothing yet to branch from.
3. If the user's setup has a skill for new apps or a default stack, load it for the stack choices. Otherwise pick the stack the request implies, and state it as an assumption.
4. A repo with code and no check command: the first PR adds one, the way the stack's language names it (a `check` script, a `check` make target, or the ecosystem's tests). It runs the typecheck, the lint and the tests, and it is the command CI runs. No feature work goes in this PR.
5. Then go on with the flow that fits the request.

### Investigate

Find the answer with evidence: file and line, a run, a log. Report it. Change nothing unless asked.

### Encode

When the user corrects you, fix the mistake. Then load the `encode` skill and make the mistake impossible, or caught by a check.

## 3. Build

- Route by the `routing` skill. You plan, brief, review and verify. Roles build and check.
- Read every diff a role returns. Write your own summary.
- A fork you can settle by running something: run it, do not ask.
- Do not stop for a choice you can undo. Make it, record it, go on.

If attempts repeat the same failure without new evidence, change approach or escalate the blocker. At a user deadline, stop new work, leave a safe checkpoint and report what passed, what remains and what is still running. Keep any required watcher or handoff active. A deadline never triggers publication.

## 4. Prove

Load the `prove` skill. No proof, no ready PR. For local preparation, keep failures local as `ship` directs.

## 5. Ship

Load `ship` and follow “Where to stop”, including local preparation. Never widen that limit on a proof failure, handoff or retry.

## 6. Report

Follow the core reporting order. Send the same result to your lead if there is one. For an answer, stop after the conclusion and evidence. For a change, include the relevant items below.

- For local preparation, the branch, commit, evidence path and remaining blockers. Otherwise the PR link and its state: merged, held (with the reason) or blocked.
- The runtime, and what chose it.
- What changed, in two or three lines.
- Proof: what you ran and saw, with links.
- Decisions you made for the user.
- Whether the merge deploys, as far as you can tell from the repo (its workflows, its platform config, its instruction file), and what needs their yes next, such as a manual deploy or a migration.
- What went to the backlog.
- When the hub is on: the sessions that `sstack queue done` listed. Then run `sstack session done` after all work merged or closed, or `sstack session pause` for prepared work or an open PR.

## Stop only for

- The requested stopping point or deadline.
- An action on the yes-list in the core rules.
- A proof you cannot get.
- A hold, or a merge check you cannot make pass.
- A goal that is ambiguous in a way that changes the result.
- A clash that `sstack` reports with exit 3. Send its text to the lead as it is, with the holder's name, and work on another part while you wait.

At the requested stopping point or deadline, report and stop. For a blocker with a lead, send the question to the lead's thread, as "Who you answer to" says. Without one, ask with the question tool, so the thread shows that it waits. Put the PR link if one exists, the blocker and your recommendation in the question. If no question tool exists or no answer comes, take the safe path: leave the PR open and start your final message with the question.
