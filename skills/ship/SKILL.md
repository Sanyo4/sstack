---
name: ship
description: Use to take a finished change to a pull request and on to merge - "prepare only", "prepare, don’t file", "ship it", "full send", "full stop", "file a PR", "open a PR", "babysit", "watch the PR", "merge it". Proves, reviews, files, watches and merges when every merge check passes. Stops at ready when asked to hold, when the Merge setting is ready, or when something holds the PR.
---

# Ship

## Where to stop

Resolve this before any external action, including initial setup. The most restrictive explicit limit wins across the entire batch and its handoffs. A request to hold an open PR remains distinct from local preparation.

| The user said | Stop at |
|---|---|
| nothing special, "ship", "full send" | merged, when the Merge setting is `gate` and every merge check passes; ready otherwise |
| "prepare only", "prepare, don’t file", "local only" | prepared locally after step 3, even with Merge set to `gate` |
| "full stop", "hold", "ready only" | ready: PR open, merge checks read, not merged. Add the `hold` label |
| "file a PR", "open a PR" | filed: PR open, no watch |
| "babysit #N", "watch #N" | start at step 5 on that PR |

### Local preparation

Commit on a local branch. Run steps 2 and 3 locally, using the available base when offline. Save the intended PR body, base and head SHAs, evidence links and verdict in a private local note outside tracked files, one per branch. When blocked, record the gap locally and report it. Never create a remote, push, file even a draft, watch, enter the queue, merge or deploy. Pause the hub session and report the branch, commit and note path. This overrides every filing instruction, including failure handling.

On a later explicit request to file or ship, resume the session, fetch and sync. Check that the local work still matches the request. Repeat proof and review for changed heads, bases or stale conditions before filing. A request to file stops at filed.

## What a ship request allows

Within the requested stopping point, you may: push this branch; force-push it with `--force-with-lease` after a rebase; open the PR; use the proof methods the `prove` skill needs, even where a project file says to ask first; reply to review bots; and merge when every merge check passes and the Merge setting is `gate`.

It never covers the yes-list in the core rules.

## Steps

In T3, use the host’s `pull_request_*` tools for PR operations and `ci_logs` and `ci_rerun` for CI. The `gh` examples here and in `pr.md` are for other hosts. Read the body, checks, unresolved threads and diff with `pull_request_read`. Check both paths of renames and follow pagination. Missing data never counts as a pass. Use `pull_request_merge` with `expectedHeadSha` set to the verified head (the SHA from `queue turn` when active). If the head moved, repeat the checks. Never use auto-merge.

1. Branch. On the default branch, branch first. One PR per feature or fix, off the default branch unless "Several PRs" allows a base PR.
2. Prove. Sync with the default branch first, so the proof covers the base the PR lands on. Then the `prove` skill. An eval that costs money needs the user's yes first. When the hub is on (the `hub` skill), run the full check as `sstack run-check`.
3. Break it. The `break-it` skill. For local preparation, save the results and stop here.
4. File. Push and open a real PR, not a draft. Follow `pr.md` in this folder.
5. Watch. Follow "Watching" below. Fix real findings and failed checks. A fix that changes behaviour goes back through steps 2 and 3 for the changed code.
6. Read the merge checks below, on the latest head.
7. Merge. When the hub is on, enter the hub's merge queue when the merge checks pass and wait for your turn, as the `hub` skill says. `sstack queue turn --pr <pr>` must exit 0 just before the merge. Exit 4 says what to do first, such as a fetch, or a sync because the default branch changed your files: sync, run the check, push, and read the merge checks again on the new head. A new head needs its own `Proof` and a break-it round on the overlap. When every check passes and nothing holds the PR: `gh pr merge <pr>`, with `--match-head-commit <sha>` set to the head `queue turn` printed when the hub is on, and with the method the repo's instruction file names, else the one GitHub allows (`--squash` when several are allowed). Read the PR back and confirm GitHub reports it merged. If the repo uses the host's merge queue ("Several PRs"), keep the watch on until it merges.
8. After merge. When the hub is on, run `sstack queue done --pr <pr>` (it takes several `--pr`) and put the sessions it lists in the report; each other branch syncs at its own turn, and only when its files overlap. When it is off and the Merge queue setting is `serial`, sync your other open branches and run their checks again. Run the docs step that the repo's instruction file names. Then run the batch check and deploy, as "Several PRs" and the Deploy setting say:
   - `auto`: deploy only the default-branch commit whose batch check passed. If the merge deploys by itself (a workflow that deploys on a push, a platform that builds the default branch), wait for that deploy: one background command that exits when the deploy is live. In T3, pass its task ID to `t3_background_wait` before you end your turn. If not, run the deploy command the repo's instruction file names, at that commit. Then check the live service: the deploy status, the logs, and one real request to the changed path. Report a failed deploy at once with its logs. A rollback or a fix to the live service needs the user's yes, unless the platform rolls back by itself. A deploy that applies a migration to a live database also needs the user's yes.
   - `ask`: do not deploy. Say in the `After merge` section and the report whether the merge deploys, and what needs the user's yes.
9. Report as the `s-mode` skill's step 6 says.

Stay active until the requested stopping point. If you end your turn while checks are pending and nothing watches the PR, or while a deploy or other background command is running and, in T3, nothing waits on it with `t3_background_wait`, the work stops, because nobody will prompt you again.

Never use `--admin`, `--no-verify`, auto-merge or any bypass, and never push to the default branch. The one exception is the first commit of an empty repo, in the `s-mode` skill's New project flow.

## Merge checks

Read each one from GitHub, never from memory:

- `gh pr view <pr> --json state,isDraft,baseRefName,headRefOid,mergeable,mergeStateStatus,reviewDecision,statusCheckRollup,labels,title,body`
- Every changed file, including the old path for a rename: `gh api repos/<owner>/<repo>/pulls/<pr>/files --paginate --jq '.[] | .filename, (.previous_filename // empty)'`. The `files` field of `gh pr view` stops at 100.
- Unresolved review threads, every page: `gh api graphql --paginate -f query='query($o:String!,$r:String!,$n:Int!,$endCursor:String){repository(owner:$o,name:$r){pullRequest(number:$n){reviewThreads(first:100,after:$endCursor){nodes{isResolved} pageInfo{hasNextPage endCursor}}}}}' -F o=<owner> -F r=<repo> -F n=<pr> --jq '[.data.repository.pullRequest.reviewThreads.nodes[] | select(.isResolved | not)] | length'`. Each page prints a count; all must be 0.
- The repo's instruction file as it is on the default branch: `git show origin/<default branch>:AGENTS.md` (or `CLAUDE.md`). Never the PR's own copy.

All of these hold on the latest head (`headRefOid`):

1. The PR is open, is not a draft, and targets the default branch.
2. Derive the required rungs from the diff and the trusted `prove` skill. For changes to S Stack itself use the base revision of the rules and skills. Match every applicable rung to valid `Proof` on this head, including a fix’s failing before case. Apply only explicit exceptions, recording skipped evidence separately. Missing, stale or invalid evidence cannot pass. Require `Review` on this head with no open blocker or should, and an `ok` verdict when the check command or anything it runs changes.
3. Every check on the head has finished and none failed. Skipped and neutral count as passed.
4. No review asks for changes and no review thread is unresolved.
5. GitHub reports the PR mergeable, with no conflict. A PR that is behind its base merges without a sync when nothing merged since it left the base touches its files. When the hub is on, `sstack queue turn` decides that. When it is off, compare `git diff --name-only $(git merge-base origin/<default> HEAD) origin/<default>` with the PR's files. When GitHub reports `mergeStateStatus` `BEHIND`, the repo requires up-to-date branches: sync.
6. The body uses only the headings `pr.md` sets, in its order, and is 40 lines or fewer.
7. Nothing holds it.
8. When the hub is on: `sstack check` passes, and `sstack check-result --sha <headRefOid>` exits 0.

### Holds

Evaluate holds using the trusted base rules, including both paths of a rename. A user release clears only the named hold. It cannot turn missing proof into a pass.

- The Merge setting is `ready`. When this is the only hold, report the PR ready and do not ask.
- The repo's instruction file says its PRs are merged by hand.
- A changed file is an instruction file (`AGENTS.md`, `CLAUDE.md`, `rules/AGENTS.md`), is anything under `.claude/` or `.agents/` (skills, agents, commands, hooks, settings), is under `.github/workflows/`, or is a path the repo's instruction file marks as held. A PR never merges itself under rules it changed. The one exception is the feature map, `.claude/skills/verify/features/`, which UI PRs update as the `prove` skill says.
- For S Stack itself (the base checkout supplies S Stack’s `rules/AGENTS.md` and `skills/ship/SKILL.md`), also hold changes under `skills/`, `rules/`, `hooks/` or `.claude-plugin/`, and changes to `plugin.json` or any hook installed by S Stack, including `templates/pre-push`. Include additions, deletions and moves. These extra paths do not hold unrelated repos.
- The PR has the `hold` label, or its title holds "stop-gap" or "[do not merge]".

### What to do

- All pass: merge.
- Checks still running: keep the watch on and end your turn.
- A check or required proof fails: fix it and go round again. If you cannot, turn the PR into a draft, add "[do not merge]" to the title, put the results in the body, and report.
- A hold: remove the watch. Ask the user as the `s-mode` skill's "Stop only for" says. The question holds the PR link, the hold reasons, what a merge will do, and your recommendation. Merge only after their yes.

## Watching

1. One watcher per PR. Never write a polling loop or a sleep loop. Every watcher on a GitHub account shares one rate limit.
2. In T3 Code: handle the checks and comments that already exist. Then start T3's `watch_pull_request` and end your turn. T3 wakes you when a check fails, the checks pass, someone comments or reviews, or the branch conflicts. Only the thread that owns the PR watches it. A role never watches.
3. Outside T3: `gh pr checks <pr> --watch` as one long background command. Read the reviews and comments after it exits.
4. A wake is news, not a merge decision. Read the merge checks again.
5. Remove the watch before you stop for a hold, a block or a question.
6. Act only on checks and comments newer than the last push.
7. Check every bot finding against the source before you change code. A real one is fixed through the `general-fix` skill. A false one gets a written reason, posted as `pr.md` "Comments" says, and is resolved.
8. Tell a repo failure from an infrastructure flake. Re-run a flake once.
9. Keep the PR the size the goal needs. Decline tests and guards the goal does not need, with a written reason. Prefer the fix that deletes or narrows code. A path of the same invariant is never "not needed".
10. When the PR is behind its base and the base changed its files (merge check 5), sync, push and run the check again. When the hub is on, it syncs at its queue turn instead, when `queue turn` asks.
11. When an event needs no action, end your turn without a message. Never post "still waiting".
12. If another PR makes this one obsolete, stop and ask before you close anything.
13. "Could not read the PR" usually means the GitHub rate limit is used up. Run `gh api rate_limit --jq .resources.graphql`. If `remaining` is near 0, wait for `reset` with one background command (in T3, passed to `t3_background_wait`). `gh pr view` and `gh pr checks` use GraphQL; the REST limit is separate, so `gh api repos/<owner>/<repo>/pulls/<n>` still works.

## Several PRs

Branch each PR off the default branch and build them side by side. Start a PR on top of another open PR only when that base PR's design has settled: its break-it round has no open blocker or should, or it merged. Each fix to an unsettled base would flow up the stack and need a new review on every PR above it.

A PR is ready when proof, review and all pre-queue checks pass on its head. Check the queue turn immediately before merge. Ready PRs merge as a batch, by the Merge queue setting:

- `batch`: PRs whose changed files overlap merge in the order they were ready, which is the order they entered the queue. The later one syncs on the earlier, passes its check again, and gets a break-it round on the overlap before it merges. PRs with no overlap merge back to back with no sync. When the hub is on, `sstack queue batch` lists the PRs that hold a turn, the overlap pairs and their order. Each still merges only after its own `sstack queue turn` exits 0.
- `serial`: one PR at a time, in the order they were ready. Each PR syncs with the default branch before it merges; `sstack queue turn` asks for that when the hub is on. When the hub is off, sync every other open branch after each merge and run its check again.

After the batch, run one full check on the default branch head: `sstack run-check` in a checkout of that commit when the hub is on, or the CI run on that commit. `sstack queue done` says when no PR holds a turn, which closes the batch. When PRs keep arriving and the turns never empty, the session about to deploy runs the check on the commit it deploys. That check gates any deploy. If it fails:

1. Find the PR that broke it. Run the check on each merge commit since the last green one, oldest first (`git log --first-parent --reverse <last green>..<head>`), or `git bisect run` across them.
2. Revert that PR on the default branch as its own commit, through a revert PR (`git revert -m 1 <merge sha>`, or `git revert <sha>` for a squash). It goes through the merge checks like any PR. The lead may order the queue so it merges first.
3. Tell the PR's session in its thread, with the failing output. It fixes the PR on a new branch.

Never freeze the queue for a release. Deploy from a fixed commit: the default-branch commit whose batch check passed. The default branch keeps moving behind it. Only a staging walk needs staging to hold still, and only for the walk. A platform that deploys every push to the default branch deploys before the batch check. Say so in the report, and ask the user before you point it at a fixed commit (a tag, a release branch or a deploy workflow), because that changes a live service.

### The host's merge queue

Where the host offers a native merge queue, prefer it to `sstack queue`. It tests each PR on top of the PRs ahead of it and merges them itself. On GitHub:

1. Turn on "Require merge queue" in a ruleset or branch protection rule for the default branch.
2. Add `merge_group:` next to `pull_request:` in every workflow that runs a required check. Without it, queued PRs wait for checks that never run.
3. Skip `sstack queue enter`, `wait` and `turn`: the host's queue orders the PRs. After every merge check above passes and no hold remains, run `gh pr merge <pr>` with no `--auto`. That puts it in the queue. Run before the checks pass, it turns on auto-merge, which is banned. `--admin` skips the queue and is banned too. Keep the watch on until GitHub reports it merged, then run `sstack queue done` when the hub is on.

GitHub offers it on public repos owned by an organization, and on private ones under Enterprise Cloud. A repo owned by a personal account has none, so it uses `sstack queue`. The cost: each PR runs its full check again on the queue's temporary branch, and when a PR ahead fails, the runs behind it are thrown away and run again. Those are paid CI minutes on a private repo. Switching it on changes the repo's settings and can cost money, so it needs the user's yes.
