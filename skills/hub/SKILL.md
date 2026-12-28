---
name: hub
description: Use in a repo that has `.sstack/shared.json`, when parallel sessions work in it. Use before editing a shared file, before taking a migration or decision number, before a full check, when a PR is ready to merge, and when resuming a paused session. Also for "sstack", "claim", "take a number", "merge queue", "who holds". Covers checking that the hub is on, registering, claims, numbers, the check slot, the merge queue, exit codes, what only the lead may do, and the way back when the tool is off.
---

# Hub

Parallel sessions on one machine share one state file through the `sstack` tool. It holds the four things that need one winner: area claims, numbers, the merge turns and the full-check slot. Each has at most one holder (for merge turns, one per changed file), and the loser is told at once who holds it. Talk stays in threads. A message to the lead is for a judgement call, never to pass state.

## Is the hub on

Call the tool as `"${SSTACK_BIN:-$HOME/.sstack/bin/sstack}"`. Below, `sstack` means that command.

Run `sstack status` once, at the start of the task, in the repo.

- Exit 0: the hub is on for this repo. Follow this skill.
- Any other exit, or no such command: the hub is off. Work as the repo and your lead say without it. Ask the lead for every number. Ask the lead before you edit a shared file. Run the full check the way the repo says, one at a time. Merge as the `ship` skill's "Several PRs" says.
- A repo with no `.sstack/shared.json` has no hub.

Later in the task, when a command fails in a way its message does not explain, run `sstack status` again. If that fails too, the hub is off from then on: ask your lead, as you would without it. A rollback sets `SSTACK_BIN=/usr/bin/false`, which exits 1 with no message, so every session falls back to the lines above, at the start of a task or in the middle of one. `sstack run-check` ran the check only if it printed `sstack: Took check slot` (or `Already inside a check slot`). Then it exits with the check's own code, so a failing check is a failing check. If it exits without either line, it did not run the check: run `sstack status`. If that fails, the hub is off: run the repo's check yourself. If it passes and `run-check` had printed `Waiting for a check slot`, it was stopped while waiting: run it again in the background. Otherwise send its message to your lead.

## Register

Branch first. Then run `sstack session start <name> [--lead <lead thread>]` from your worktree. Use the session name your brief gives; without one, use your branch name. Run it again to resume after a pause.

The tool knows who is calling from your branch, and in T3 from your thread (`T3CODE_THREAD_ID`). On the default branch outside T3 it cannot tell. There, set `SSTACK_SESSION=<name>` or pass `--as <name>` on each command.

A role never runs `sstack session start`. A builder works on a branch made from its session's branch. The tool then counts the builder's push, `take` and `claim` as that session's, so a builder never clashes with its own lead. Brief each builder to branch from your branch. A builder branched from the default branch looks like a stranger to the tool, and its push clashes with you. For a role, only `take`, `claim`, `run-check` and the push act for its lead. The tool refuses every other command from a role with exit 4. A role runs `sstack run-check` only when its brief names it.

## Areas

An area is a named set of shared paths in `.sstack/shared.json` on the default branch. A `one` area has one holder at a time. A `many` area takes any number of holders. The tool tells each holder about the others and prints how to resolve a conflict.

- Before you edit a file in an area, run `sstack claim <area or path> --note "<what you change>"`. Claim when you start that part, not at the start of the task.
- Exit 0: the area is yours until your branch merges or closes. Read any line it prints about another branch. A merged branch takes no new claim or number: new work needs a new branch.
- Exit 3: another session holds it, and nothing was claimed. Send the printed text to your lead as it is. Work on another part until the lead answers.
- `sstack who <path or area>` shows the holders and every open branch that changes it.
- `sstack release <area>` gives an area back when you drop that part.

The pre-push check claims any area your branch changes that nobody holds. A push that changes an area another session holds fails with exit 3. Send that text to your lead too.

## Numbers

Take every new migration number and decision number with `sstack take <kind>`. It prints the next one, such as `0159` or `D-452`. Never pick a number yourself. A number you took and did not use leaves a gap, and a gap does no harm. `sstack number void <kind> <n>` marks one of yours as never used.

The pre-push check and the repo's number check fail a number the tool did not give you.

## The full check

Run the full check only as `sstack run-check`, as a background command. In T3, pass its task ID to `t3_background_wait`. It waits for a free slot (the Check slots setting), runs the repo's check command, records the result for the commit and frees the slot on any exit. `sstack run-check -- <command>` runs another command in a slot. Its result never counts for `check-result`.

Run it on a clean tree. `sstack check-result` then exits 0 for that commit.

Never stop another session's check. The next waiter clears a stale slot by itself.

## The merge queue

The queue gives each PR its own turn. A PR gets a turn when no PR holding a turn, and no PR ahead of it, changes a file it changes. So under the Merge queue setting `batch`, every PR without an overlap merges at once, and PRs that overlap merge in the order they entered the queue. Under `serial`, every PR overlaps every other, so one PR holds the turn. The tool reads the setting from the core rules, and a repo's instruction file may narrow it to `serial`. A PR in the queue belongs to the session that entered it. Another session's `queue enter`, `wait` or `turn` on it exits 3 with the owner, and its `queue leave` exits 4: that is the lead's call.

A queue entry belongs to its PR's head branch, which the tool reads from GitHub. Enter each PR from the session that owns its head branch. One checkout may enter several PRs, and closing one never closes another.

1. When the `ship` merge checks pass, run `sstack queue enter --pr <n>`. A PR that is only behind its base enters too. Then run `sstack queue wait --pr <n>` as a background command (in T3, pass its task ID to `t3_background_wait`) and end your turn.
2. At your turn, run `sstack queue turn --pr <n>`. It reads the head commit GitHub would merge and the default branch on origin, so a sync counts only once it is pushed. Exit 4 says what to do: fetch, or sync the files the default branch changed since your branch left it, run `sstack run-check`, push, read the `ship` merge checks again on the new head, and run `queue turn` again. You keep the turn while you do. Exit 1 means gh or origin did not answer: run it again.
3. Just before you merge, `sstack queue turn --pr <n>` must exit 0. It prints the head it checked: merge exactly that head with `pull_request_merge` and `expectedHeadSha` in T3, or `gh pr merge <n> --match-head-commit <sha>` elsewhere, so a later push cannot slip in unchecked. Exit 3 names the PR in your way and its session. Run `queue wait` again.
4. Merge. Then run `sstack queue done --pr <n>`. It takes several `--pr` when you merged several. It releases each PR's head branch's claims, marks its numbers landed and hands the turns on. Put the sessions it lists in your final report. Their branches touch the files you merged. When it says no PR holds a turn, the batch is closed: run the full check on the default branch head, as the `ship` skill's "Several PRs" says.
5. If you cannot finish your turn (a check fails, a hold, a question for the user), run `sstack queue leave --pr <n>` first. Enter again when you are ready.

When the repo uses the host's merge queue (the `ship` skill's "Several PRs"), skip `queue enter`, `wait` and `turn`. After GitHub merges the PR, run `sstack queue done --pr <n>` to release its claims and land its numbers.

`sstack queue batch` shows the whole queue: the PRs that hold a turn (marked when they must sync first), the overlap pairs and their order, and what each waiting PR waits for. Anyone may run it. The lead reads it when the user asks what is about to merge.

A turn with no `sstack` command for 45 minutes moves on. `queue turn` tells you before you merge.

## Pause, resume, finish

- After a pause, fetch, then run `sstack catchup`. It lists the PRs merged since your branch left the default branch that touched your files or areas. Read them, then sync.
- Run `sstack session pause --note "<why>"` when you stop for a long time. Your claims stand.
- Run `sstack session done` only when all your PRs have merged or closed. It releases your claims, leaves the queue, voids the numbers you did not use and closes your branches. After it, the tool refuses your new claims, numbers, queue places and pause until you run `sstack session start <name>` again. While work is prepared locally or any PR is open, held or blocked, pause instead. Resume a prepared branch with `session start` before filing.

## The lead's calls

Only the hub session, or a session's own lead, may run these:

- `sstack grant <area> --to <session> --note "<who merges first>"` lets a second session hold a `one` area.
- `sstack queue order --pr <n> --after <m>` makes PR n wait until PR m merges or leaves the queue. It works on a PR already in the queue. Before that, tell the session to enter with `sstack queue enter --pr <n> --after <m>`.
- `sstack release <area> --session <name> --reason "<why>"` ends another session's claim when its holder is gone. It touches no branch or worktree.
- `sstack queue leave --pr <n>` takes another session's PR out of the queue when its session is gone.
- `sstack take <kind> --for <session>` takes a number for a session that cannot reach the tool, such as one on another machine.
- `sstack number import <kind> <n> --for <session>` records a number given out by hand.

Both `--for` calls need the session registered first: `sstack session start <name> --thread <its thread> --lead <your thread>`. Always pass `--thread` when you register another session, or the tool records your own thread on it. With another session's thread, the tool leaves your branch out of it.

The lead registers with `sstack session start hub --hub`, and outside T3 passes `--as hub` on each command. It answers an exit 3 text with `grant`, and with a merge order when the order matters. It reads `sstack status` when the user asks where things stand. It hands out no numbers, keeps no file map and sends no "rebase now" messages.

## Exit codes

- 0: done.
- 1: wrong usage, or an internal error. A `gh` call that failed says so and changed nothing: run the command again.
- 2: no state file, or the repo is not set up. The hub is off.
- 3: a clash. The holder is named, and nothing changed.
- 4: a rule is broken. The fix is named.

## Set up a repo

The lead does this once per repo and machine.

1. Add `.sstack/shared.json` to the default branch. `templates/shared.json` in S Stack shows its shape: the check command, the number kinds and the areas.
2. Run `sstack init` in the repo. It creates the state file and reads the highest number of each kind from every ref.
3. Run `sstack doctor --hook` to install the pre-push hook, and `sstack doctor --vendor` to copy the number check into `.sstack/`.
4. Run `sstack doctor`. It names anything missing.
