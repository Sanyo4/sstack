# Models: why each sits where it does

The `routing` table says which model runs each role. This file holds the reasons, the prices and the quirks. When a model ships, edit both together.

## Codex

Codex starts on GPT-6.3 Astra high. T3 calls the model `gpt-6.3-astra` and the effort option `reasoningEffort`. Set it to `high` explicitly when selecting the model. Check both fields before inheriting the session's settings.

Mixed and Codex share the same Astra high lead. Preserve the selected runtime explicitly. In Mixed, Opus designs and builds, and fresh Astra sessions review code and judge screens. In Codex, Astra handles every role. Reviewers work independently of the lead and builders in both modes.

## Claude

- Opus 5.6 (released 2026-12-21, 1M context, 128K output) is the default Claude builder: same price as Opus 5.5, and far ahead of it on coding (code index at high: 59.0 against 44.0). Its API default effort is medium, so set `high` explicitly. It can start calling tools before it states a plan. It can refuse on biology, cybersecurity, cryptanalysis and LLM pretraining work.
- Sonnet 5.6 (released 2026-12-21) is the speed and cost pick, at Sonnet 5.5's price. Its API default effort is now medium, so set `high` explicitly. T3 no longer lists Sonnet 5.5 or Opus 5.5.
- Haiku 5.5 (released 2026-10-07) is the cheapest and fastest, about 20x cheaper than Sonnet on prompts up to 100K tokens. It is the first Haiku with effort (default medium), and has a 1M context, 128K output and a June 2026 knowledge cutoff. It is far ahead of Haiku 4.5 and close to Sonnet on computer and browser use (OSWorld 72.4% against Sonnet 5.5's 83.9% and Haiku 4.5 15.7%) and on knowledge work (Humanity's Last Exam with tools 57.4% against Sonnet 5.5's 64.5%). It is weak at agentic coding (Terminal-Bench 39.2% against Sonnet 5.5's 70.6%), and Anthropic says Sonnet and Opus stay the better choice there. So Haiku reads, runs, classifies and reports; it does not write code. Its safety classifiers can refuse, including on benign security code, and there is no fallback model: send a refused task to a Sonnet role.
- Fable 5.2 (released 2026-11-09) is the top tier: 2x the Opus price, up to 30% faster than Fable 5.1, 1M context, 128K output. Anthropic says to start most work with Opus 5.6 and move up to Fable for demanding reasoning, or when Opus 5.6 at higher effort still falls short. On the index below, Opus 5.6 high scores above Fable 5.2 high for about a fifth of the cost per task; Fable 5.2 also works well as a planner or orchestrator over cheaper models. It carries extra safeguards for biology, cybersecurity and LLM R&D (refusal categories `cyber`, `bio`, `frontier_llm`, `reasoning_extraction`, `general_harms`). If it refuses, drop back to Opus at high.

### Fable 5.2 compared with 5.1

- It stops early more often at low and medium effort. The architect section of `roles.md` carries a "Finishing work" paragraph that separates ordinary obstacles (work through them) from deliberate blockers (leave them, report them).
- It follows notes and "never" rules closely, so cautions that pile up in memory, briefs and reviewer findings can make it hold back routine work or ask for approvals it does not need. Name the exact actions that need the user's yes, and say which routine steps (retries, re-reads, test runs) need none. Prune stale cautions from memory and briefs.
- Lines that ask it to think less do not work at medium and above. Lower effort instead.
- It responds to what the prompt says about who owns the code. Saying "this codebase is yours" makes it merge repeated code and fix nearby problems, at about 1.5x the output and with changes nobody asked for. Leave the sentence out of briefs by default; add it only to a builder brief whose job is a restructure.
- At xhigh and max it may start subagents to review its own work. The architect role says to start one only when the brief asks.
- It follows style rules closely; the reply paragraph in the architect role already follows a plain technical style, so no extra length limits are needed.

### Prices

Per million tokens (input / output): Fable 5.2 $8 / $40 (Fable 5.1 was $10 / $50), Opus $4 / $20, Sonnet $2 / $10, Haiku 5.5 $0.10 / $0.50 on prompts up to 100K tokens and $0.50 / $2.50 above that. Keep Haiku briefs and the files they read small enough to stay under 100K where it is easy.

### Effort data

Source: `slopalytics.com` (Artificial Analysis), read 2026-12-22. The index was re-run since 2026-11-25, so do not compare these rows with older copies. Tokens per task are output tokens; cost per task is USD.

| Model | Effort | Intelligence index | Code index | Tokens per task | Cost per task |
|---|---|---:|---:|---:|---:|
| Opus 5.6 | low | 58.7 | 58.5 | 30.9K | $1.44 |
| Opus 5.6 | medium | 58.9 | 58.2 | 34.4K | $1.62 |
| Opus 5.6 | high | 61.2 | 59.0 | 44.8K | $2.20 |
| Opus 5.6 | xhigh | 62.0 | 59.4 | 68.2K | $3.48 |
| Opus 5.6 | max | 64.8 | 59.8 | 199.4K | $11.56 |
| GPT-6.3 Astra | low | 38.6 | 33.3 | 3.9K | $0.41 |
| GPT-6.3 Astra | medium | 53.7 | 51.1 | 9.8K | $1.20 |
| GPT-6.3 Astra | high | 57.6 | 52.6 | 17.1K | $2.39 |
| GPT-6.3 Astra | xhigh | 58.9 | 53.5 | 23.9K | $3.37 |
| GPT-6.3 Astra | max | 61.5 | 55.5 | 52.6K | $8.06 |
| Gemini 4 Neon | low | 38.8 | 29.3 | 25.6K | $1.02 |
| Gemini 4 Neon | medium | 50.5 | 44.2 | 57.0K | $2.18 |
| Gemini 4 Neon | high | 56.8 | 51.4 | 102.8K | $4.39 |
| Gemini 4 Neon | xhigh | 59.1 | 52.7 | 157.9K | $7.52 |
| Sonnet 5.6 | low | 45.9 | 45.1 | 24.6K | $0.56 |
| Sonnet 5.6 | medium | 49.1 | 49.8 | 32.1K | $0.74 |
| Sonnet 5.6 | high | 54.2 | 54.3 | 56.7K | $1.42 |
| Sonnet 5.6 | xhigh | 57.4 | 55.3 | 100.2K | $2.83 |
| Sonnet 5.6 | max | 59.1 | 54.4 | 221.1K | $7.89 |
| Haiku 5.5 | low | 17.2 | 9.9 | 39.8K | $0.18 |
| Haiku 5.5 | medium | 22.1 | 15.7 | 70.2K | $0.46 |
| Haiku 5.5 | high | 26.3 | 23.0 | 109.4K | $0.84 |
| Haiku 5.5 | xhigh | 31.2 | 29.5 | 164.1K | $1.33 |
| Haiku 5.5 | max | 34.1 | 34.3 | 281.4K | $2.28 |
| Fable 5.2 | low | 50.6 | 44.9 | 45.8K | $3.74 |
| Fable 5.2 | medium | 53.5 | 46.6 | 55.1K | $4.61 |
| Fable 5.2 | high | 58.1 | 53.5 | 121.6K | $11.00 |
| Fable 5.2 | xhigh | 59.0 | 53.2 | 198.5K | $18.26 |
| Fable 5.2 | max | 61.6 | 53.9 | 333.5K | $32.63 |

Neon high uses about 2.3 times the tokens of Opus 5.6 high per task (102.8K against 44.8K), which matters on the smaller Antigravity plan. Neon high gives most of xhigh's scores at about 65% of the tokens.

### Effort notes

1. Opus roles run at high: the owner set this on 2026-11-10. The lead runs at high too: the owner set this on 2026-11-23. On 2026-11-25 the owner raised worker to Sonnet high; Sonnet 5.6 keeps that level. On 2026-12-28 the owner chose GPT-6.3 Astra high to orchestrate Mixed. Opus 5.6 high retains design, architecture and multi-step builds. Haiku roles stay at medium. Do not drop Haiku to low to save money: its guide says low makes it skip searches and checks and stop early in long prompts, and medium already costs very little.
2. Fable 5.2 defaults to high on the API, and Anthropic's guide puts most of its gain at high for hard coding, research and long unattended runs (code index 53.5 at high, 53.9 at max). On 2026-11-09 the owner set the architect to high.

### Checking a new model

A model alias (`opus`, `sonnet`) follows the newest model. Pin a full ID (for example `claude-opus-5-6`) only to hold a version on purpose. Check which model a subagent really ran from its transcript's `message.model`, not from the agent's own answer. On 2026-11-09 the `fable` alias still ran Fable 5.1 on the day 5.2 shipped, and an old Claude Code ran a subagent pinned to `claude-fable-5-2` as Fable 5.1 because it did not know the ID.

## Gemini

- S Stack uses Gemini 4 Neon on Antigravity (`gemini-4-neon`). Its thinking level is `thought_level`: `low`, `medium`, `high` or `xhigh`. There is no `max`, so `xhigh` is the top of the ladder.
- In Mixed and Claude Code, reserve Neon for writing. Opus researches. In Mixed, Haiku runs `skills/prove/measure.mjs` and separate Astra reviewers judge the screen, explain measurements and critique copy. Ordinary code review uses Astra. Risk review adds an independent Opus seat.
- In the routing table Neon runs at high. When the user explicitly chooses Antigravity as the only vendor, every role runs on Neon: scout and runner at medium, the rest at high.

### Where a level is real

- The native subagent call has no level input. So a role gets its own level only through T3's `delegate_task`, with `target.options.thought_level`. In plain Antigravity every role runs at the session's level, and the report says so.

### What is sent

Antigravity's terms let Google keep, train on and read what is sent. Keep `antigravity` in the Vendors setting only when your code may go there. A repo whose owner does not allow it says so in its instruction file, and the dispatch rule in the `routing` skill keeps its code away from Antigravity.
