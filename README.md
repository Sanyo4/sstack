# S Stack

How I build with coding agents. Nine skills and one page of core rules, in plain Markdown, plus one small command-line tool. They work in Codex, Claude Code and Antigravity. Mixed uses [T3 Code](https://github.com/pingdotgg/t3code) to run roles across all three.

## Choose models

**Mixed** is the default. Start in Codex on GPT-6.3 Astra high in T3 Code. Astra orchestrates. Claude Opus 5.6 high handles architecture, design, research and multi-step builds. Sonnet 5.6 high handles scoped changes. Haiku 5.5 medium scouts and runs tests. A fresh Astra reviews code, joined by a fresh Opus for higher-risk changes. Separate Astra sessions judge screens, interpret measurements and critique copy.

Mixed and Claude Code use Gemini 4 Neon high only for product copy and requested writing. The lead handles routine PR summaries. If Neon is unavailable, the lead writes the copy and the independent critic still reviews it. Choosing Antigravity explicitly runs its own workflow with Neon as lead.

Say **“Use Codex for this task”** for Astra high on every role, including both seats on a risk review. Say **“Use Mixed”** or **“Use mix”** to select Mixed explicitly. The choice travels with the task. Both start on Astra high. The choice determines who does the work and reviews it.

## Working with S Stack

- **“Why is status slow?”** gets an investigation in the current allowed session. **“Quickly fix status”** gets a small change with the usual proof and review. A named runtime still wins.
- **“Prepare only”** keeps the commits, proof and review local, even on failure. **“File a PR”** publishes it after refreshing stale evidence. **“Hold”** opens a PR and stops before merge. A deadline applies to the whole task and never authorizes publication.
- To guide product copy, name an approved writing sample in the repo’s instruction file. Both writer and critic use it. For narrated feedback, include the recording. Reviewers tie observations to timestamps and disclose any missing audio.
- Proof covers ordinary actions that may have slowed down, recordings with and without reduced motion for motion changes, and comparable conditions for evals. Missing proof blocks readiness. Material limitations come first in the report.

## Skills

| Skill | Say | What it does |
|---|---|---|
| `s-mode` | "s-mode", "full send" | Chooses the flow by intent and carries a change to the requested stopping point |
| `ship` | "ship it", "full stop", "babysit" | Files the PR, watches checks and bots, and merges when every merge check passes |
| `prove` | "prove it", "verify" | The proof ladder, from a reproduction to screenshots judged by a second model |
| `break-it` | "break it", "review this PR" | Adversarial review where a finding counts only when a run proves it |
| `general-fix` | (automatic on bugs) | Fix the class, not the case: find the invariant, every path, and the layer they share |
| `encode` | (automatic on corrections) | Turns a repeated correction into structure: architecture, then types, then a check |
| `design` | "design this", "mock it" | Keep only what leaves the person worse off without it: research real apps, mock the page, say it once, measure it |
| `routing` | (automatic on delegation) | Roles, the model table, the role briefs, and how to dispatch in each runtime |
| `hub` | "sstack", "claim", "take a number" | Parallel sessions on one machine share area claims, numbers, the merge turns and the check slot through `bin/sstack` |

`rules/AGENTS.md` holds the always-on rules: working style, shipping, what needs your yes, parallel sessions, and your settings.

## Install

You need git, the GitHub CLI signed in (`gh auth login`) and Node 22.13 or later. The `sstack` tool uses Node's built-in SQLite and has no other dependencies. It is tested on macOS; on Windows the check slot cannot see a process group. Clone the repo once:

```sh
git clone https://github.com/Sanyo4/sstack ~/.sstack
```

On Windows: `git clone https://github.com/Sanyo4/sstack "%USERPROFILE%\.sstack"` in cmd, or `"$HOME\.sstack"` in PowerShell. The `claude` commands below expand `~` themselves on every OS.

### Codex

Link the skills once on macOS or Linux. Codex will pick up changes in this clone.

```sh
mkdir -p ~/.agents/skills
ln -s ~/.sstack/skills ~/.agents/skills/sstack
```

On Windows, link the same directories with a directory junction. Start a new Codex session and look for `sstack:s-mode`. It reads the core rules from the clone. For standalone Codex outside T3, choose `codex` and start with GPT-6.3 Astra at high effort.

### Claude Code

```sh
claude plugin marketplace add ~/.sstack
claude plugin install sstack@sstack
```

Then add this line to `~/.claude/CLAUDE.md`, so the rules are always on:

```md
@~/.sstack/rules/AGENTS.md
```

The plugin also adds two MCP servers that need no key: Exa for web search and Context7 for library docs. The `Exa` and `Context7` settings in `rules/AGENTS.md` turn their use off.

The keyless Exa server has one rate limit for every session on the machine. For a higher limit, add your own server with a free Exa key, `claude mcp add --transport http -s user exa "https://mcp.exa.ai/mcp?exaApiKey=<key>"`, then block the keyless one in every project by adding `"deniedMcpServers": [{ "serverName": "plugin:sstack:exa" }]` to `~/.claude/settings.json`. The `/mcp` toggle turns it off in one project only.

Firecrawl needs your account. In Claude Code, add it with `claude mcp add --transport http -s user firecrawl https://mcp.firecrawl.dev/v2/mcp-oauth` and sign in through `/mcp`. In other runtimes connect the Firecrawl tools through the host.

### Antigravity

Add the clone's absolute path to `entries` in `~/.gemini/config/plugins.json`. Under T3 Code, add it to `~/.t3/userdata/providers/antigravity/<id>/config/plugins.json` too. Antigravity rejects `~`, so write the full path:

```json
{ "entries": [{ "path": "/Users/you/.sstack" }] }
```

On Windows, write the path with forward slashes, such as `C:/Users/you/.sstack`.

Antigravity loads the skills and `rules/AGENTS.md` from there.

On Antigravity and other agents, add `https://mcp.exa.ai/mcp` and `https://mcp.context7.com/mcp` to its MCP config, or under T3 Code add them as T3's managed MCP servers.

### Any other agent

Copy `skills/*` into its skills folder and paste `rules/AGENTS.md` into its instruction file.

### Update

```sh
git -C ~/.sstack pull
```

On Windows: `git -C "%USERPROFILE%\.sstack" pull` in cmd, or `git -C "$HOME\.sstack" pull` in PowerShell. The Codex link and Antigravity path point directly at the clone.

## Make it yours

Fork it and edit. The `Settings` section at the top of `rules/AGENTS.md` holds the choices that are personal:

- `Merge: gate` lets the agent merge its own PR when every check passes. Set `ready` if you want to press merge yourself.
- `Merge queue: batch` merges ready PRs together, and only PRs that change the same files wait for each other. Set `serial` to merge one PR at a time. Where GitHub offers its own merge queue, the `ship` skill says how to use it instead.
- `Deploy: auto` lets the agent deploy a merged PR and check it is live. Set `ask` to approve each deploy.
- `Copy: lead` lets the lead approve new or changed product words, after an independent critique, while you still see each mock. Set `user` to approve every line yourself. Legal text, and emails the product sends by itself, always need your yes.
- `Runtime` accepts `mixed` (or `mix`), `codex`, `claude`, `antigravity` or `ask` to choose once per task. `Vendors` restricts which vendors may see your code. Mixed requires Claude and Codex. Antigravity is optional for writing. `Mobbin` controls design research.
- `Firecrawl` defaults to `use` wherever it can help with public web research. That includes searches, page extraction, competitor research, docs, scoped crawls, batches and structured data. S Stack sets no per-task credit cap. Account limits still apply. Extra charges need your approval and only you can accept provider terms. Set `Firecrawl: off` to disable it or give a task a smaller budget.
- The model table in `skills/routing/SKILL.md` says which model runs each role.

To override the Runtime choice without editing the clone, put the setting in your global instructions (`~/.codex/AGENTS.md`, `~/.claude/CLAUDE.md` or Antigravity's global rules). A repo's own instruction file can only narrow a setting, never widen one.

## Guardrails

S Stack holds changes to its own active skills, hooks, instructions and plugin configuration for human review. The skills tell the agent never to push to the default branch, skip hooks or force a merge. Two things back that up outside the prompt.

On GitHub, protect the default branch: require a pull request and passing checks. A rule there holds whatever an agent tries. Protected branches on a private repo need a paid GitHub plan.

In Claude Code, add deny rules to `~/.claude/settings.json`:

```json
{
  "permissions": {
    "deny": [
      "Bash(git push * main)",
      "Bash(git push * main *)",
      "Bash(git push *:main*)",
      "Bash(git push * master)",
      "Bash(git push * master *)",
      "Bash(git push *:master*)",
      "Bash(git * --no-verify*)",
      "Bash(gh pr merge *--admin*)",
      "Bash(gh pr merge *--auto*)",
      "Bash(gh api *pulls/*/merge*)"
    ]
  }
}
```

These catch the common forms of a push to the default branch, a hook skip, an admin or auto merge, and a REST merge. They miss others, such as a bare `git push` with the default branch checked out, `git -C <dir> push`, `git commit -n` and a GraphQL merge. Branch protection is the real guard. With `Merge: ready`, add `"Bash(gh pr merge*)"` as well.

## Rules

| Rule | Enforced by |
|---|---|
| In T3 Code, a session never ends its turn while a background command it waits on still runs, unless the task ID went to `t3_background_wait` (T3 settles a thread on its own and kills unmarked commands, by design) | `hooks/background-wait.mjs` (Stop hook, Claude Code only; tests in `hooks/background-wait.test.mjs`, run with `node --test hooks/`) |
| One full check at a time on the machine, up to the Check slots setting | `sstack run-check` (slot table in the state file; tests in `test/run-check.test.mjs`) |
| At most one holder of a `one` area, and the loser is told who holds it | `sstack claim` and the pre-push hook `sstack check` (unique index on claims; tests in `test/races.test.mjs`) |
| Every migration and decision number comes from the tool, and none is used twice | `sstack take`, `sstack check` at push, and `checks/number-collisions.mjs` in the repo's check and CI |
| No two PRs that change the same file hold a merge turn at once; with `Merge queue: serial`, one PR at a time | `sstack queue` (`advanceQueue` in one write transaction; tests in `test/batch.test.mjs` and `test/queue.test.mjs`), read by the `ship` merge checks |
| A PR merges only on a base that holds every change the default branch made to its files | `sstack queue turn` reads the head commit GitHub would merge and exits 4 until it syncs; no answer from gh, no go-ahead (`test/batch.test.mjs`) |
| A queue entry belongs to its PR's own head branch, and closing one PR never closes another | `sstack queue enter` reads the head from GitHub; unique index `queue_one_per_branch`; `endBranch` ends queue entries by PR (`test/batch.test.mjs`) |

## Credits

S Stack builds on [tstack](https://github.com/t3dotgg/tstack) by Theo Browne, pstack by Lauren Tan, and pstack-claude by Michael Denyer, each under the MIT licence. See [NOTICE.md](NOTICE.md).

## License

[MIT](LICENSE)
