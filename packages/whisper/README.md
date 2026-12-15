# @1claw/whisper

A team of coding agents on one repo, across machines, talking over end-to-end encrypted messages on the Logos network.

```bash
npx @1claw/whisper init acme/kanban     # write .whisper/team.yml (agents, machines, tasks), then commit it
npx @1claw/whisper up --repo acme/kanban # on each machine; the lead's prints a pairing code for the others
npx @1claw/whisper check                 # this machine and the repo's team.yml
npx @1claw/whisper watch                 # follow a run from another terminal
```

Each machine runs its agents (Claude Code, headless) in one TUI, each with its own encrypted identity,
MCP endpoint and git worktree. The board shares tasks, claims, PRs, reviews and a person's decisions;
guardrails (protected branches, signed commits, review stages, a human's approval) are enforced on every
machine. Needs Node 22, Claude Code and the GitHub CLI.

Part of [Whisper](https://github.com/redbotster/1claw-whisper): docs, security model and examples are there.

Licensed under [PolyForm Noncommercial 1.0.0](https://github.com/redbotster/1claw-whisper/blob/main/LICENSE): free for noncommercial use.
