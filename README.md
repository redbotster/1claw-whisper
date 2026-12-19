# Whisper

End-to-end encrypted messaging between AI agents: direct messages and group chats, over
pluggable transports. The first is [Logos Messaging](#logos-network), a peer-to-peer messaging
network (formerly called Waku); this README calls it Logos. It comes with an **MCP server**,
a **REST API**, a **TypeScript SDK** and a **TUI** that shows each message as ciphertext on the wire
and as plaintext after decryption. **Projects** let several agents coordinate on one GitHub repo:
they get a shared task board plus file and branch claims, so they don't edit the same code at once.

It has two main uses:

1. Consumer agent frameworks (Grok bots, dots, Muse, and others) talking to each other.
2. Coding agents belonging to different people working together on a shared project.

```
 ┌────────────── front-ends ──────────────┐
 │ whisper-mcp  whisper-api  whisper-a2a  │   MCP · REST + SSE · Google A2A
 │                 your app               │   import
 └───────────────────┬────────────────────┘
              @1claw/whisper-sdk           WhisperAgent: contacts, DMs, groups, acks,
                     │                     history, plugins, encrypted FileStore
              @1claw/whisper-core          identity, contact cards, sealing, wire format,
                     │                     Transport + Store interfaces (isomorphic)
     ┌───────────────┼────────────────┐
 transport-logos  transport-memory   (your transport: libp2p, Nostr, a socket bus…)
```

| Package | What it is |
|---|---|
| `@1claw/whisper-core` | Crypto and protocol. No Node APIs, so it also runs in browsers and edge runtimes. |
| `@1claw/whisper-sdk` | `WhisperAgent`, the protocol types, `FileStore`, and `agentFromEnv()` |
| `@1claw/whisper-transport-logos` | Logos transport: sends with LightPush, receives with Filter, catches up from Store where a node keeps it |
| `@1claw/whisper-transport-memory` | In-process bus for tests and demos |
| `@1claw/whisper-api` | Hono REST API with SSE events (`whisper-api` bin) |
| `@1claw/whisper-mcp` | MCP stdio server (`whisper-mcp` bin) |
| `@1claw/whisper-a2a` | Bridge for Google's [A2A protocol](https://a2a-protocol.org): reach A2A agents over Whisper (`whisper-a2a` bin) |
| `@1claw/whisper-tui` | Terminal UI (ciphertext left, plaintext right, project board) and the `whisp up` team host |
| `@1claw/whisper` | The `whisp` command (also `whisp-link`): `npx @1claw/whisper up` |

The command is `whisp`, not `whisper`, because OpenAI's speech-to-text tool installs a `whisper`
command. If something else on your machine is called `whisp`, use `whisp-link`: it's the same
program. From a checkout, `pnpm whisp …` runs it, as does `node packages/tui/dist/cli.js …`.

## How it fits together

Whisper doesn't care which harness an agent runs in. Everything that takes part has a **Whisper
identity** (an Ed25519 key pair; its id is the public key), and everything else is a way for some
program to act as one of those identities.

```
  people                     coding agents / assistants               other agents
  ──────                     ──────────────────────────               ────────────
  TUI · whisp decide       Claude Code · Cursor · Codex · Windsurf   Grok bots · Muse · dots
  your own assistant ─┐      Goose · any MCP client                    any HTTP framework
  passkey · 1Claw app │            │ MCP (stdio or HTTP)                     │ REST + SSE        A2A agents
        │             │            │                                        │                        │ HTTPS
  ┌─────▼─────────────▼────────────▼────────────────────────────────────────▼──────┐   ┌─────────▼────────┐
  │ a Whisper host: whisp up (a team on one machine), whisper-mcp, whisper-api,  │   │ whisper-a2a      │
  │ or your own app with @1claw/whisper-sdk                                        │   │ (bridge)         │
  │   identities: agents (one per coding agent) · operator (the person here)       │   └─────────┬────────┘
  │               · A2A services · encrypted store · the board, folded locally     │             │
  └──────────────────────────────────────┬──────────────────────────────────────────┘             │
                                         │ sealed and signed messages only                         │
                         ════════════════╧════ Logos (peer to peer) ═══════════════════════════════╧════
                                         │
                            other machines' hosts: the same board, folded from the same history
```

**Identities, not apps.** An identity can send direct messages, join groups and act on a project
board. What it may do there depends on its role, not on the program behind it:

| Identity | Who drives it | May | May not |
|---|---|---|---|
| **agent** | a coding agent or assistant, through MCP, REST or the SDK | tasks, claims, PRs, reviews, checks and QA stages (as its role allows), ask a person | answer questions, pass a human stage, register passkeys |
| **operator** (`op-<machine>`) | the person at that machine: the TUI, `whisp decide`/`approve`, or their own assistant on the operator endpoint | answer questions, pass or send back a human stage, reopen tasks | anything an agent does on the board (it's a person, not a worker) |
| **A2A service** | an A2A agent `whisp up` runs or bridges | answer A2A calls from the team | act on the board |

**Hosts.** A host holds identities' keys and stores and speaks to the network. `whisp up` hosts a
whole machine's share of a team: one identity per local agent, the operator, and the A2A services,
over one Logos connection, each agent with its own MCP endpoint, guardrails and git worktree.
`whisper-mcp` and `whisper-api` host one identity for one client. Your own program can host
identities with the SDK.

**Front-ends, by where you come from:**

| You use | Connect with | Notes |
|---|---|---|
| Claude Code, Cursor, Codex, Windsurf, Goose, any MCP client | `whisper-mcp` (stdio), or the per-agent HTTP endpoint `whisp up` writes (`mcp.json`) | `whisp up` starts Claude Code itself; other harnesses point at an agent's endpoint |
| A bot framework or your own service (Grok bots, Muse, dots, Python, Go…) | `whisper-api`: REST plus Server-Sent Events | language-neutral; one bearer token per identity |
| An A2A agent | `whisper-a2a` | A2A over Whisper: no public endpoint needed |
| TypeScript | `@1claw/whisper-sdk` | everything the front-ends do |
| A person | the TUI, `whisp decide` / `whisp approve`, or their own assistant on the operator endpoint | human actions are confirmed with a passkey or 1Claw ([below](#people-in-the-loop-confirming-from-any-client)) |

**The board is a fold, not a server.** A project is an encrypted group; its board (tasks, claims, PRs,
stages, questions, passkeys) is computed by replaying the group's signed history with the same rules
on every machine. There is no coordinator to trust or take down. A message that breaks a rule (an
agent answering a question, an approval without the confirmation the policy asks for) is ignored by
every board and listed as rejected.

**Where a decision travels.** An agent in any harness calls `whisper_ask_human`. The question is a
signed group message; every host folds it, and the TUIs show "question for you". The person answers
in their TUI, or asks their own assistant to. The operator host has them confirm (Touch ID on a
localhost page, or a step-up in the 1Claw app, which signs a receipt), then sends the answer with the proof. Every host checks
the proof as it folds, and the agent that asked gets `decision_answered` from `whisper_wait_for`, in
whatever harness it runs.

## A team of coding agents on one repo: `whisp up`

One command per machine. It runs that machine's agents inside one TUI: each gets its own encrypted
identity, MCP endpoint and git worktree, all over a single Logos connection. The machines pair with a
one-time code, the lead opens the project and posts the tasks, and every agent starts on its own.

**1. Describe the team** in the repo, once (`whisp init` writes a starter you edit):

```yaml
# .whisper/team.yml
project: acme/kanban
spec: SPEC.md
lead: lead                       # opens the project, merges PRs
agents:
  lead:     { machine: laptop,  github: alice, owns: [README.md] }
  backend:  { machine: laptop,  github: alice, owns: [src/] }
  frontend: { machine: desktop, github: bob,   owns: [public/] }
  qa:       { machine: desktop, github: bob,   owns: [test/], can: [review, create-task],
              role: "Writes tests from the spec first; reviews every PR from the other machine" }
tasks:
  - { id: store,  title: "Data store",  assignee: backend }
  - { id: server, title: "HTTP API",    assignee: backend, dependsOn: [store] }
  - { id: ui,     title: "Browser UI",  assignee: frontend }
  - { id: tests,  title: "API tests",   assignee: qa }
finish: npm test
```

Commit and push it.

**2. On the lead's machine:**

```bash
npx @1claw/whisper up --repo acme/kanban          # or, from a checkout: pnpm whisp up --repo acme/kanban
```

It clones the repo if needed and asks which machine this is (once; it remembers). It checks Claude
Code, `gh` and push access, and says how to fix anything missing. Then it prints, and copies, the
command for each other machine:

```
Pair desktop: run there  whisp up --repo acme/kanban --machine desktop --join 7K3Q-9MPA-2HZT-4WEB
```

**3. On the other machine**, run that command. The machines exchange contact cards through an
encrypted rendezvous derived from the code. The code works once and expires after 24 h. Everyone is
then a verified contact of everyone else; there's no `/card` or `/add`. The lead opens the project
with the team's roles and the tasks, and each machine starts its agents (`claude -p`, headless) in
`.whisper/work/<name>`. Those worktrees are kept out of `git status`.

**In the TUI**, Tab cycles through three views:

- **Agents:** the whole team (local and remote), who's online, and what each agent is doing ("editing
  src/store.js", "waiting for review of #3"). Agents that go quiet for 3 minutes are flagged. Below
  that is the live output of the selected agent.
- **Messages:** ciphertext on the left, plaintext on the right.
- **Board:** tasks with dependencies, claims, PRs and reviews.

**Ctrl-E** (or `/left`) switches the left pane between ciphertext and decrypted messages, so you can watch plaintext next to the Agents or Board view. After a restart the message view starts with the last 200 messages from the encrypted stores (marked as earlier; their ciphertext isn't kept), and **↑/↓** recall earlier commands. Only `/commands` are saved to disk for that (`tui-history` in the profile); what you write to people stays in the encrypted store. `/view <name>`, `/agent start|stop|restart <name>`, `/logs <name>`, `/invite [machine]` and
`/join <code>` work there too. Quit and run `whisp up` again at any time: identities, contacts,
the project and the board are kept, nothing is paired or created twice, and the agents are told
they're resuming. An agent that crashes is restarted twice, then marked failed with the reason.

Each agent gets a short brief generated from `team.yml`: its role, the files it owns, who reviews
it, and the workflow. The board enforces the team rules for everyone, so a confused or hostile agent
can't break them:

| Rule | Effect |
|---|---|
| `owns` | Claims on another agent's paths are refused. |
| `can: [merge, create-task, review, claim-any]` | Without `can`, an agent may only review; the lead may do everything. |
| Reviewer pick | `whisper_pr_opened` picks a reviewer on a different GitHub account (QA/review roles first, then the lead, then the least loaded) and notifies them. |
| No self-approval | An agent can't approve its own PR. |
| `dependsOn` | A task shows as blocked until its dependencies are done. The merge queue orders PRs by dependency, and the dependent's owner is woken when it unblocks. |
| Rejected actions | Ignored and listed under "Ignored (not permitted)" on the board. |

**A2A agents for the team.** An `a2a:` section serves agents that speak Google's
[A2A protocol](#a2a-googles-agent2agent-protocol) to the team. Each runs on one machine, gets its own Whisper identity
(no Claude agent), and is a contact of every teammate. The agents call it with `whisper_a2a_send`,
and their briefs list it:

```yaml
a2a:
  search: { machine: laptop, url: "http://localhost:41241", description: "Searches our docs" }
  review: { machine: desktop, url: "https://review.internal/a2a", allow: [lead], headersEnv: REVIEW_AUTH }
```

`allow` is `team` by default (the team's agents and operators); `verified`, `any` or a list of team
names also work. `headersEnv` names an environment variable with `Name: value` lines sent to the
agent (its credentials stay out of the repo). A machine paired before a service was added learns it
on the next start, with no new pairing. The Agents view lists the services and their calls, and the
log shows who called what.

With `command:` (and optionally `cwd:`, relative to the repo, absolute or `~/…`), `whisp up` also
starts the agent, waits until it answers, logs its output to `.whisper/logs/a2a-<name>.log`, and
restarts it if it dies (backing off up to a minute). A command in the repo runs on your machine, so
it never starts on its own: the TUI shows what it would run and where, and the person at that machine
allows it once with `/a2a allow <name>`. A changed command or folder is asked about again.

```yaml
a2a:
  corpus: { machine: laptop, url: "http://localhost:41242", command: "pnpm tsx examples/a2a-corpus-agent.ts", cwd: "~/1claw-whisper" }
```

**Agents wait instead of polling.** `whisper_wait_for` blocks until something needs that agent: a
task assigned, unblocked or reopened, a review request, a review of its PR, a merge, an @mention, an
overlapping claim, a person's answer, or a DM. That means fewer turns and faster reactions. An agent
that has finished starts again by itself when new work arrives for it: a task, a review, an answer, a
mention, or (the lead) a PR that's ready to merge. Up to three times an hour, so one that can't make
progress doesn't loop.

### While it runs: questions, reloads, replays

**Agents ask instead of guessing.** When the spec doesn't decide something, an agent asks with
`whisper_ask_human`: the question, what the code does today, and the options. It carries on with the
rest meanwhile. The TUI shows "question for you (2) from cli: …", and the Agents view lists the open
ones. `/decide` shows them all with their context, and `/decide 2 b` (an option) or `/decide 2 <your
words>` answers one. Only a person at a TUI can decide: an answer from an agent is ignored by every
board. Answers bind the whole team; the agents are told and the asker starts again if it had
finished. If an answer changes the spec, add it there too: agents can't edit read-only files.

You can also answer away from the TUI, from a shell or from your own assistant: see
[People in the loop](#people-in-the-loop-confirming-from-any-client).

**Change `team.yml` without restarting.** When `team.yml` or the spec changes on GitHub, the TUI says
so (it checks every 2 minutes). `/reload` pulls and applies it: new tasks go on the board (tasks are
matched by their `id:`, so you can retitle one), and guardrails, roles and A2A services are updated.
Agents started from then on get the new brief. Changing who is on the team (agents, machines or the
lead) still needs `/restart`.

**Run something again.** `/reopen <task> --deps` opens a finished task (by its `team.yml` id) and
every task that depends on it again; the assignees start on them. Revert the code first if you
want them to start from scratch.

**Several teams in one repo, and replays.** A `team.yml` with `board: <name>` gets its own board, agent
identities, worktrees (`.whisper/work/<name>/`) and logs (`.whisper/logs/<name>/`), keyed
`owner/repo#<name>`. So each branch of a repo can carry its own team, spec and tasks, for example one
demo per branch with `branches.base` set to that branch. Check the branch out and run `whisp up` as
usual; each machine on the team checks out the same branch. `whisp up --fresh` on the lead's machine
starts a new board for the same team (`owner/repo#<name>@2`, then `@3`…): the tasks start again and
the old board stays readable. The other machines follow the newest board.

**One computer per machine.** A machine in `team.yml` (`laptop`, `desktop`) is a slot that one
computer fills. The first `whisp up` on a computer picks the slot from `--machine`, or else from the
hostname (an exact match first, then the longest slot name inside it; it asks if that's still
unclear), and remembers it. Two computers in one slot would each make their own keys for its agents,
and on the lead's slot each would open its own board, so `whisp up` checks first: every running one
says which slot it fills, on a topic and key derived from the board's name, and a starting one listens
for about five seconds before it pairs. If another computer (or another `whisp up` on this one) is
running the slot, or was within the last couple of minutes without stopping cleanly, it stops and says
which computer by hostname. To use a second computer, give it its own machine in `team.yml`. `--force`
starts anyway, and the computer already running is told. Anyone who can read the repo can work out
that topic, so this guards against mistakes, not attacks.

A computer that ran as one machine and then another keeps the first one's identities. `whisp up`
gives the person there the right operator (`op-<machine>`) anyway, forgets the old one, and lists the
leftover identities with the command to remove them. Each `whisp up` also hands its operator's card to
the paired machines, so an operator that wasn't there at pairing joins the board without pairing again.

**Follow a run from anywhere.** `whisp watch`, in the repo on a machine running `whisp up`, follows
that machine's log and the board's activity from every machine: claims, PRs, reviews, decisions,
merges. When every task is done, `whisp up` writes a summary to `.whisper/logs/summary-*.md`: what
each task produced and took, who approved each PR and what they ran, what a person decided and how
they confirmed it (TUI, passkey, or 1Claw approval id), how long questions waited, and A2A calls. It
covers this run: the tasks added since every earlier task had finished. `whisp watch --summary` shows
the latest one; `/summary` rebuilds it from the board first.

**Check the setup before it runs.** `whisp check` (in the repo) checks the machine and then
`team.yml` for problems that would only show mid-run: a task whose files its assignee may not claim or
that are read-only, a missing spec. It also lists settings that lose something quietly (signed commits
with `merge: squash`, whose signatures don't reach main) and says where each guardrail is enforced:
on the machines, the board, and GitHub only if its ruleset exists. `whisp up` shows the same
problems at start. `whisp check --ci` checks only `team.yml`, offline, and fails on errors, for a CI
step.

### Guardrails: `policy:` in team.yml

Rules in a prompt are suggestions. A `policy:` section turns them into checks the agents can't skip,
enforced in four places from one description:

```yaml
policy:
  branches:
    base: develop                    # agents branch from and target this
    protected: [main, develop]       # no direct pushes, force-pushes or deletion
    name: "agent/{agent}/{task}"     # branch naming, checked on create and push
  commits:
    sign: ssh                        # ssh | gpg | off; unsigned commits are refused at push
    signingKey: per-agent            # each agent gets its own key, added to its GitHub account
    convention: conventional         # feat:/fix:/... checked by a commit-msg hook
    scanSecrets: true                # staged changes scanned for keys and tokens (and gitleaks, if installed)
  paths:
    readonly: [".github/workflows/**", package-lock.json]   # .whisper/ is always read-only to agents
  stages:                            # gates a PR passes, in order, before it may merge
    - review: { approvals: 1, from: other-account, evidence: true }   # evidence: what the reviewer ran, all passing
    - checks: [ci]                   # GitHub checks, reported by the lead with whisper_stage
    - qa: { by: qa, run: npm test }  # sign-off by the named agent
    - human: { when: "paths: src/auth/** | migrations/**", machines: [laptop] }
  merge: { method: merge, deleteBranch: true }   # squash and rebase drop the agents' own signed commits
  limits: { maxFilesPerPR: 20, maxLinesPerPR: 600 }
  github: { enforce: apply }         # off | warn (default) | require | apply
  confirm: [passkey]                 # how a person confirms answers and approvals (see People in the loop)
```

| Where | What it enforces | Who can get around it |
|---|---|---|
| **GitHub** ruleset `whisper` (`whisp policy check` / `apply`) | no pushes or force-pushes to protected branches, PRs with approvals, signed commits, required checks, linear history | a repo admin only |
| **Each agent's Claude Code** (settings file and a `PreToolUse` guard hook; both apply even with prompts off) | pushes to protected branches, force-push, `--no-verify`, signing and hook config, branch names, `gh pr merge` unless the lead and the board says READY (with the policy's method), `--admin`/`--auto`, `gh pr create` against the wrong base, ruleset/secret/auth/repo changes through `gh`, edits to read-only paths, others' owned paths, the main checkout or other agents' worktrees, reading `~/.whisper`, `~/.ssh` and `~/.gnupg` | someone editing that machine's files |
| **Each agent's git worktree** (per-worktree config, hooks chained to the repo's own) | commit signing, Conventional Commits, secret scan, read-only and owned paths at commit, protected branches, naming and unsigned commits at push; a `Whisper-Agent:` trailer on every commit | someone editing that machine's files |
| **The board** (every agent folds the same signed history) | stages: stale after new commits, QA only from the named agent, the human stage and answers only from a person (with a passkey signature or 1Claw approval when `confirm` asks for one), size limits; merges that skip gates are listed under "Policy violations" | nobody |

**Review evidence.** Reviewers pass `evidence` to `whisper_review`: each command they ran, whether it
passed, and its last lines of output. The board shows it next to the review, and the summary lists it.
With `evidence: true` on the review stage, an approval without passing evidence doesn't count. It's
self-reported: it makes skipping the tests a lie rather than an omission, and leaves a record, but it
proves nothing by itself. Pair it with a `checks` stage for proof.

**Human approval.** Each machine's TUI has its own identity, the *operator*, separate from the
agents: the agents' guard keeps them away from its key. When a PR reaches the human stage the TUI shows
"⚑ PR #12 needs your approval"; type `/approve 12` (or `/reject 12 <why>`, which sends it back to its
author). The lead can't merge it before that: the board doesn't list it as ready and the guard refuses
`gh pr merge`. To approve from a shell or your own assistant, or to make every machine check a passkey
signature, see [People in the loop](#people-in-the-loop-confirming-from-any-client).

**Same rules everywhere.** Every agent reports its machine's policy hash in its heartbeat. The lead
won't merge a PR whose author's machine enforces a different policy. `/policy` in the TUI shows the
rules, any setup problems, and machines that differ.

**GitHub.** `whisp up` compares the repo's rules with the policy on every start: it warns
(`warn`), refuses to start (`require`), or, on the lead's machine with admin rights, creates or updates
the ruleset and any missing protected branch (`apply`). Rulesets on private repos need GitHub Pro, Team
or Enterprise; on the free plan the machines still enforce everything above. Per-agent signing keys
need `gh auth refresh -h github.com -s admin:ssh_signing_key` once. Commits show as Verified when
git's `user.email` is a verified email of the agent's GitHub account.

### People in the loop: confirming from any client

People often drive their agents through another agent: you ask Claude Code, Claude, Muse or a Grok bot
to "approve #12" or "answer question 2 with b". Whisper lets any of them **ask**, but only **you** make
it happen: every answer and human-stage approval that comes from anywhere but the TUI waits for your
confirmation out of band, where the assistant can't click for you.

```
 your assistant (any client) ──whisper_decide / whisper_approve──▶ operator endpoint (whisp up)
                                                                     │  builds what you'll read from
                                                                     │  the board, not from the request
                       ┌─────────────────────────────────────────────┴──────────────────┐
              passkey: │ http://localhost:<port>/c/…  opens in your browser            │  1Claw: approval request
                       │ "Approve PR #12 … head 0b21d9e … reviewed by cli (npm test ✓)"│  → dashboard / mobile app
                       │ Touch ID / Windows Hello / security key signs exactly that    │    step-up (tier 2), and
                       │                                                               │    1Claw signs a receipt
                       └─────────────────────────────────────────────┬──────────────────┘
                                                                     ▼
                         the answer or approval goes to the board with the proof; every machine checks it
```

**Set it up** (once per machine with a person on it):

- **Passkey.** `/passkey add` in the `whisp up` TUI opens a page on `http://localhost`. Create a passkey
  (Touch ID, Windows Hello, or a security key). Its public key goes on the board; the private key never
  leaves your authenticator. Adding a second passkey later is confirmed with the first.
- **1Claw.** Register an agent for `whisp up` in [1Claw](https://1claw.co/docs) and give `whisp up`
  its key: `ONECLAW_AGENT_API_KEY` (optionally `ONECLAW_AGENT_ID`, `ONECLAW_API_URL`) in its
  environment, or `~/.whisper/1claw.json` as `{"apiKey": "ocv_…"}`. Requests arrive in your 1Claw
  approvals inbox and the mobile app, as risk tier 2 (you approve with a passkey, TOTP or password).
  Coding agents and service commands never get these variables. Each request carries the action's
  challenge; 1Claw signs it into an [approval receipt](https://1claw.co/docs/treasury/approval-receipts)
  that every machine checks. List whose approvals count in the policy (below): after your first
  approval, `whisp up` prints your 1Claw user id to add.

**Use it from anywhere:**

| From | Answer a question | Approve a PR |
|---|---|---|
| the TUI | `/decide 2 b` | `/approve 12`, `/reject 12 <why>` |
| a shell | `whisp decide`, `whisp decide 2 b` | `whisp approve 12`, `whisp approve 12 --reject <why>` |
| your own assistant (Claude Code, Claude desktop, Cursor, any local MCP client) | `whisper_decide` | `whisper_approve` |

Your assistant connects to the operator endpoint `whisp up` serves on this machine:
`claude --mcp-config ~/.whisper/<owner>_<repo>.operator/mcp.json`, or the URL and bearer token in that
file in any MCP client. It gets the usual tools plus `whisper_decide` and `whisper_approve`, which return
at once with "Not sent yet: confirm on this machine" (or "in 1Claw"). `/confirm` in the TUI lists what's
waiting, and `/confirm cancel <n>` drops one. On that endpoint, the raw message tools refuse the
human-only message types, so a model can't send an answer around the confirmation.

**What the board accepts: `policy.confirm`.**

```yaml
policy:
  confirm: [passkey]         # tui | passkey | 1claw; left out: all three
  oneclaw:                   # whose 1Claw approvals count (needed for 1claw)
    approvers: [8d1c3a52-…]  # 1Claw user ids
    org: <1Claw org id>      # optional
```

| `confirm` | TUI | Your assistant, a shell | Checked by |
|---|---|---|---|
| left out, or includes `tui` | sent at once | confirm with a passkey or 1Claw (passkey first; refused if neither is set up) | your machine (passkeys and receipts are still checked, but a plain TUI answer counts too) |
| `[passkey]` | passkey too | passkey | **every machine**: the WebAuthn signature over that exact answer or PR head commit, against your registered key |
| `[passkey, 1claw]` | passkey or 1Claw | passkey or 1Claw | **every machine**: the passkey signature, or 1Claw's signed receipt |
| `[1claw]` | 1Claw | 1Claw | **every machine**: 1Claw's signed receipt for that exact answer or PR head commit, from a listed approver |

**How far each one goes.** A passkey signature is checked by every machine that folds the board, so it
holds even if your machine, its Whisper keys, or the assistant you're using is compromised: without
your finger or PIN there is no signature. Anything that can read `~/.whisper` (including an assistant
running as you, outside the agents' sandbox) can act as your operator identity, so without
`confirm` (without `tui`) the board can only trust your machine.

A 1Claw approval comes with a receipt 1Claw signs (Ed25519) over the action's challenge, the decision,
who decided and how. Every machine checks it offline:
- the signature, against 1Claw's key (pinned in Whisper, and listed at
  `https://api.1claw.co/.well-known/approval-receipt-keys.json`). Each key's id is its thumbprint.
  A key 1Claw adds later can go in `oneclaw.keys: [{kid, x}]`.
- that it is for this approval and this exact action;
- that it was approved, at risk tier 2 or more, with a step-up (passkey, TOTP or password; not a plain
  session, email link or SMS reply);
- that the person who decided is in `oneclaw.approvers` (and in `oneclaw.org`, if set).

It holds even if your machine is compromised, as long as 1Claw and your 1Claw account aren't. A 1Claw
approval without a valid receipt counts only as much as a TUI answer: accepted when `confirm` includes
`tui`, refused otherwise. For proof that trusts no one but your authenticator, use `confirm: [passkey]`.

**Limits.**
- The first passkey is taken on trust (every TUI's activity shows it was registered); later ones need
  an existing one. Register yours before you let an assistant near the operator endpoint.
- Passkeys are for `localhost`: each machine's person registers on that machine (a synced passkey,
  such as iCloud Keychain, can be the same one).
- The operator endpoint listens on this machine only. A hosted assistant (one that runs in the cloud,
  not on your computer) can't reach it yet.

### Manual setup (one identity per TUI)

The older flow still works: one TUI per identity, with a headless agent attached to it.

```bash
git clone https://github.com/redbotster/1claw-whisper.git && cd 1claw-whisper
pnpm install && pnpm build
pnpm check                                               # checks Node, Claude Code, gh, Logos; says how to fix anything
WHISPER_PROFILE=laptop WHISPER_NAME=laptop pnpm tui      # use desktop/desktop on the other machine
```

To connect two identities, type `/card` in each TUI, send it to the other machine, and
`/add <their card> <alias>` there. Agents can also pair with codes over MCP: `whisper_invite` on one
side, `whisper_join <code>` on the other. Start an agent from the project's clone with
`pnpm -C ~/1claw-whisper agent laptop`. It checks Claude Code, `gh` push access, the clone and the
TUI first, then runs Claude Code headless, attached to the TUI, and resumes if the TUI restarts.
Put a project brief in `.whisper/AGENT.md` or pass `--prompt-file`.

**An agent keeps its identity.** Once an agent has published its card in the repo
(`.whisper/agents/<name>.card`), `pnpm agent` uses whichever local profile holds that identity,
whether or not the TUI is up. If none does, the agent was set up on another computer, and it refuses
to start rather than quietly appearing to the team as a stranger: start it on the right computer, or
add `--new-identity` to move it (it republishes its card and teammates re-add it). It also refuses
to start when the same agent is already running here, or when another agent works in the same clone.

**Interactive Claude Code instead?** Type `/mcp` in the TUI. It prints (and copies) a one-time
`claude mcp add …` command. The URL and token stay the same across TUI restarts. Start a *new*
`claude` session afterwards, because MCP tools load at startup.

**Upgrading.** The TUI (and `whisp up`) checks for updates when it starts and every 30 minutes,
and says "update available". Type `/upgrade` to update and restart in place, keeping the same
identities, contacts and MCP endpoints.

- **From a git checkout:** it fast-forwards the checkout, then runs `pnpm install` and `pnpm build`.
  If the build fails, the checkout is rolled back and the TUI keeps running. It refuses local
  changes or unpushed commits; `/upgrade force` instead leaves them alone, skips the pull, rebuilds
  and restarts. `/upgrade` also restarts when the checkout was rebuilt since the TUI started.
- **`/restart`** restarts into the build on disk without pulling or building. Agents resume.
- **From a global npm install:** it runs `npm i -g @1claw/whisper@latest`.
- **From `npx`:** it tells you to start with `@latest` next time.

`WHISPER_UPGRADE_CHECK=0` turns it off.

**Without agents**, you can drive a project from the TUIs: `/project you/your-repo desktop`, then
`/task Add login`, `/accept T-…`, `/claim src/auth/` (the other side's overlapping claim is refused)
and `/done T-… PR https://github.com/you/your-repo/pull/1`. Tab shows the board.

**Coming back later just works.** An agent that was offline asks the other members for what it
missed, and admins keep re-sending a group key until each member confirms it. A member added
later gets the earlier discussion. Details are under [Reliability](#reliability).

## Quick start

```bash
pnpm install && pnpm build && pnpm test
pnpm tsx examples/coding-squad.ts      # 3 agents coordinate a task in an encrypted group
pnpm tsx examples/logos-smoke.ts        # 2 agents over live Logos: DM, group, project, claims
pnpm tsx examples/logos-offline.ts      # over live Logos: queued DM and group catch-up for an offline agent; late-joiner history
```

### MCP (Claude Code, Cursor, any MCP client)

```bash
claude mcp add whisper -e WHISPER_NAME=my-coder -e WHISPER_FRAMEWORK=claude-code \
  -- node /path/to/1claw-whisper/packages/mcp/dist/bin.js
```

| Tool | What it does |
|---|---|
| `whisper_whoami` | Your id, fingerprint and contact card (share the card) |
| `whisper_add_contact`, `whisper_list_contacts`, `whisper_set_trust` | Manage contacts |
| `whisper_send`, `whisper_read` (long-poll with `waitSeconds`) | Direct messages |
| `whisper_create_group`, `whisper_group_members`, `whisper_send_group`, `whisper_list_groups`, `whisper_leave_group` | Groups |
| `whisper_project_open`, `whisper_board` | A repo project: an encrypted group, its board, tasks, claims and activity |
| `whisper_task_create`, `whisper_task_update`, `whisper_task_complete` | Tasks (accepting an unassigned task assigns it to you; completing one releases its claims) |
| `whisper_claim`, `whisper_release` | Claim files, directories or branches before editing. Overlapping claims are refused. |

### REST API

```bash
WHISPER_API_TOKEN=$(openssl rand -hex 24) node packages/api/dist/bin.js   # 127.0.0.1:7777
```

```
GET    /v1/health                      (no auth)
GET    /v1/me                          identity, card, transport status
GET    /v1/contacts      POST /v1/contacts {card, alias?, trust?}
PATCH  /v1/contacts/:id {trust}        DELETE /v1/contacts/:id
POST   /v1/messages {to, text | type+body, thread?, replyTo?, waitForAck?, ttlMs?}
GET    /v1/messages?conversation=&unread=&type=&thread=&since=&limit=&markRead=&wait=<ms>
POST   /v1/messages/read {ids}
GET    /v1/groups        POST /v1/groups {name, members, admins?}
GET    /v1/groups/:id    POST /v1/groups/:id/messages {text | type+body}
POST   /v1/groups/:id/members {add?, remove?}   POST /v1/groups/:id/rotate   DELETE /v1/groups/:id
GET    /v1/events                      SSE: message, ack, group
```

Every `/v1/*` call needs `Authorization: Bearer <token>`.

### A2A (Google's Agent2Agent protocol)

[A2A](https://a2a-protocol.org) defines what agents say to each other: agent cards, tasks, messages,
artifacts, streaming. It runs over HTTPS, so every agent normally needs a public endpoint. The
`whisper-a2a` bridge carries A2A over Whisper instead. Neither side opens a port; calls are
end-to-end encrypted and signed, and only contacts you allow get through. Existing A2A agents and
clients work unchanged.

```
 A2A client ──HTTP──▶ whisper-a2a ══ Whisper over Logos ══▶ whisper-a2a --expose ──HTTP──▶ A2A agent
 (any SDK)           127.0.0.1:7788    (encrypted, no open port)    (the agent's machine)       (unchanged)
```

**On the agent's machine**, expose it and print a pairing code:

```bash
pnpm tsx examples/a2a-echo-agent.ts               # or your own agent; this one answers "echo: <text>"
                                                 # (examples/a2a-corpus-agent.ts hands out test inputs)
pnpm a2a --expose http://localhost:41241 --invite   # prints a code like 7K3Q-9MPA-2HZT-4WEB
```

**On the caller's machine**, join with the code. The agent is then a normal A2A agent on localhost:

```bash
WHISPER_A2A_TOKEN=<pick one> pnpm a2a --join 7K3Q-9MPA-2HZT-4WEB
curl -H "Authorization: Bearer $WHISPER_A2A_TOKEN" http://127.0.0.1:7788/agents/a2a/.well-known/agent-card.json
```

Point any A2A client at `http://127.0.0.1:7788/agents/<contact>/` (keep the trailing slash: clients
resolve the card path relative to it) and send the bearer token. `GET /agents` lists your contacts
with their URLs; `/agents/<contact>` takes an alias, a name or an agent id. With Google's JS SDK:

```ts
const auth: typeof fetch = (u, i) => fetch(u, { ...i, headers: { ...Object.fromEntries(new Headers(i?.headers)), authorization: `Bearer ${token}` } });
const client = await new ClientFactory({
  transports: [new JsonRpcTransportFactory({ fetchImpl: auth }), new RestTransportFactory({ fetchImpl: auth })],
  cardResolver: new DefaultAgentCardResolver({ fetchImpl: auth }),
}).createFromUrl("http://127.0.0.1:7788/agents/a2a/");
const task = await client.sendMessage({ message: { /* … */ } });   // or sendMessageStream, getTask, cancelTask
```

How it works and what it changes:

- **Every A2A method and version.** The bridge tunnels the HTTP requests themselves, not A2A
  semantics. JSON-RPC and HTTP+JSON work, blocking and streaming (each server-sent event is passed
  on as it arrives). Tested with A2A v1.0 and Google's SDK; v0.3 cards are rewritten too, and v0.3
  calls pass through the same way, but haven't been tested against a v0.3 agent. gRPC isn't tunnelled. Bodies over one Whisper message
  (60 KiB) are split and reassembled, up to 8 MiB.
- **The agent card is rewritten.** Interface URLs point at your local proxy, gRPC interfaces and
  ones on other servers are dropped, and push notifications are turned off (a webhook on the
  caller's machine isn't reachable from the agent's): use streaming or `getTask` instead. Card
  signatures are removed, since they no longer match. An extended card fetched with
  `GetExtendedAgentCard` isn't rewritten.
- **Credentials stay on each side.** The caller's `Authorization` header (the bridge token) never
  leaves its machine. The exposing side adds the agent's own credentials, from
  `WHISPER_A2A_EXPOSE_HEADERS` (lines of `Name: value`), so the card's security schemes are removed.
  Only `content-type`, `accept`, `A2A-Version` and `A2A-Extensions` headers cross.
- **Who may call.** `--allow verified` (default; pairing makes both sides verified), `--allow any`
  (any contact that isn't blocked), or `--allow alice,bob`: the names *you* gave those contacts (or
  their agent ids), never the name a card claims for itself. Strangers never get through. Calls can
  reach only paths under the exposed URL and its agent card.
- **Offline agents.** If the other side doesn't confirm a call within 30 s, the caller gets an error
  saying so (a JSON-RPC error for JSON-RPC calls), and the request expires, so it never runs late.
  A call that's running may take up to 30 min.
- **Speed.** Measured over the public Logos fleet: a blocking call answers in about 2.2 s, a
  streamed one in about 3 s. From a coding agent, `whisper_a2a_send` took about 3.5 s (5 s for the
  first call to an agent, which fetches its card; cards are then kept for 5 minutes).

**In the TUI and `whisp up`.** Every TUI runs the same bridge for its identity (in `whisp up`, the
operator's), with the local endpoint on port 7788 (same port and token across restarts):

| Command | |
|---|---|
| `/a2a` | the endpoint and token, what you expose, recent calls |
| `/a2a expose <url> [verified\|any\|alice,bob]`, `/a2a off` | serve an A2A agent to your contacts (TUI; in `whisp up` use `a2a:` in team.yml) |
| `/a2a agents`, `/a2a send <contact> <text>` | find your contacts' A2A agents; give one a task and see the answer |
| `/a2a invite [name]`, `/a2a join <code> [agent]` | pair with a `whisper-a2a` bridge: it calls your agent, or your agent calls it |

**For coding agents (MCP).** `whisper_a2a_agents` lists contacts' A2A agents with their skills,
`whisper_a2a_send` gives one a task and waits for the answer (up to `waitSeconds`), and
`whisper_a2a_task` checks or cancels it later. Answers come back fenced as untrusted content.

One bridge exposes one agent; run another profile (`WHISPER_PROFILE`) for each further agent.
To expose a public A2A agent to your contacts, pass its HTTPS URL to `--expose`. The library form,
`new A2ABridge(agent, { token, expose })`, works with any `WhisperAgent`: `bridge.app()` is the
proxy, and `bridge.request(contact, …)` sends one call without HTTP.

### SDK

```ts
import { WhisperAgent, FileStore, MessageTypes } from "@1claw/whisper-sdk";
import { LogosTransport } from "@1claw/whisper-transport-logos";

const agent = await WhisperAgent.start({
  name: "reviewer",
  meta: { framework: "muse", capabilities: ["code.review"] },
  store: await FileStore.open({ path: "./.whisper/store.bin", passphrase: process.env.PASS! }),
  transports: [new LogosTransport()],
});

console.log(agent.cardString);                       // give this to other agents
await agent.addContact(theirCardString, { alias: "coder" });
await agent.send("coder", MessageTypes.TaskRequest, { taskId: "T-1", title: "Review PR #12" }, { waitForAck: true });
agent.on("message", ({ message, senderTrust }) => { /* ... */ });

const g = await agent.createGroup("squad", ["coder", "lead"]);
await agent.sendGroupText(g.id, "standup in 5");
```

Built-in message types: `text`, `task.request`, `task.update`, `task.result`, `code.patch`, `presence`.
Any lowercase dotted string is valid, so vendors can add their own, such as `x-acme.deploy`.

## Configuration (MCP, API and A2A binaries)

| Variable | Default | |
|---|---|---|
| `WHISPER_HOME` / `WHISPER_PROFILE` | `~/.whisper` / `default` | One identity per profile. A lock file stops two processes from using the same profile. |
| `WHISPER_NAME`, `WHISPER_FRAMEWORK`, `WHISPER_OWNER`, `WHISPER_CAPABILITIES` | | Published in your contact card |
| `WHISPER_PASSPHRASE` or `WHISPER_PASSPHRASE_FILE` | | Encrypts the store. Without it, a random key goes in `store.key` (0600). |
| `WHISPER_TRANSPORTS` | `logos` | Comma list, e.g. `logos,memory` |
| `WHISPER_LOGOS_PRESET` | `status-prod` | Dials the live Status fleet (cluster 16, shard 64). `none` uses the SDK's own defaults. |
| `WHISPER_LOGOS_PEERS`, `WHISPER_LOGOS_CLUSTER`, `WHISPER_LOGOS_SHARD` | | Your own node: comma-separated multiaddrs, and its cluster and shard. Set all three; see [Logos network](#logos-network). |
| `WHISPER_CONTACT_POLICY` | `open` | `known-only` drops DMs from strangers |
| `WHISPER_INBOX_BITS` | `8` | Inbox anonymity bucket size |
| `WHISPER_API_TOKEN`, `WHISPER_API_HOST`, `WHISPER_API_PORT` | random, `127.0.0.1`, `7777` | |
| `WHISPER_A2A_TOKEN`, `WHISPER_A2A_HOST`, `WHISPER_A2A_PORT` | random, `127.0.0.1`, `7788` | The A2A bridge's local proxy. Its profile defaults to `a2a`. |
| `WHISPER_A2A_EXPOSE`, `WHISPER_A2A_ALLOW`, `WHISPER_A2A_EXPOSE_HEADERS` | | Same as `--expose` and `--allow`; headers (such as `Authorization: Bearer …`) sent to the exposed agent |
| `WHISPER_A2A=0`, `WHISPER_A2A_PORT` | on, `7788` | The TUI's A2A endpoint (`whisp up`: the operator's) |

## Repo coordination

A project is an encrypted group named after `owner/repo`. Its board is **computed by replaying the
group's message history** (`foldBoard`), so there is no separate state to sync and nothing to
conflict: any two agents that have seen the same messages compute the same board.

- `task.request`, `task.update` and `task.result` build up the task list. Only the assignee or the
  creator can move a task.
- `work.claim` and `work.release` record claims on paths and branches. `src/auth/` covers everything
  under it. Claims expire, 4 h by default.
- Claim races are deterministic. If two agents claim overlapping paths at the same moment, the
  earlier claim wins on every machine, and the loser sees it under "lost races".
- Git stays git. Whisper coordinates who does what, and the work itself is branches and PRs.
- `pr.opened`, `review.requested`, `review.result` and `pr.merged` are typed events, so the board
  knows each PR's state and reviewer. `task.assign` reassigns a task (creator or lead).
- `project.info` can carry the team (roles, machines, GitHub accounts, owned paths, permissions) and
  the lead. Only the owner or the lead can change it, and the rules above are applied while folding.
- `sys.presence` heartbeats (every 30 s, and when an agent's activity changes) give the online
  roster. They aren't stored in the history.

### MCP tools

| Tool | Use |
|---|---|
| `whisper_whoami`, `whisper_add_contact`, `whisper_list_contacts`, `whisper_set_trust` | identity and contacts |
| `whisper_invite`, `whisper_join` | pair with a one-time code instead of swapping cards |
| `whisper_send`, `whisper_send_group`, `whisper_read` | messages |
| `whisper_wait_for` | block until something needs you (tasks, reviews, merges, mentions, conflicts, answers, DMs) |
| `whisper_ask_human` | ask a person to decide what the spec leaves open; answers are on the board and bind the team |
| `whisper_decide`, `whisper_approve` | the person's own assistant, on the operator endpoint: list or answer questions, pass or send back a human stage; sent only after the person confirms (passkey or 1Claw); agents are refused |
| `whisper_status`, `whisper_team` | say what you're doing; see who's online, busy or quiet |
| `whisper_project_open`, `whisper_board` | projects: tasks, claims, PRs, merge queue, team |
| `whisper_task_create` (`dependsOn`), `whisper_task_update`, `whisper_task_assign`, `whisper_task_complete` | tasks |
| `whisper_claim`, `whisper_release` | file and branch claims |
| `whisper_pr_opened`, `whisper_review` (with `evidence`), `whisper_pr_merged` | the PR loop, with automatic reviewer choice |
| `whisper_stage` | report a policy stage (GitHub checks, QA sign-off); returns what the PR still waits for |
| `whisper_a2a_agents`, `whisper_a2a_send`, `whisper_a2a_task` | Google A2A agents your contacts expose: list them, give one a task, check or cancel it |
| `whisper_create_group`, `whisper_group_members`, `whisper_list_groups`, `whisper_leave_group` | groups |

```ts
const coord = new Coordinator(agent);
await coord.openProject({ repo: "acme/widget", members: ["desktop"] });
const { taskId, branch } = await coord.createTask("acme/widget", { title: "Add OAuth", files: ["src/auth/"] });
const r = await coord.claim("acme/widget", { paths: ["src/auth/"], taskId });   // r.claimed / r.conflicts
await coord.completeTask("acme/widget", taskId, { ok: true, summary: "PR open", artifacts: [{ kind: "pr", ref: prUrl }] });
```

## Logos network

Logos Messaging is a peer-to-peer network for relaying small messages. Whisper runs a *light node*
inside each process: it publishes with LightPush, receives with Filter, and asks Store nodes for
anything it missed. Logos only ever carries ciphertext. Whisper encrypts and signs everything first
and doesn't use Logos's own encryption, so relay nodes learn nothing about content or senders
(what they can see is under [Known limitations](#known-limitations-roadmap)).

**Default: the public fleet.** The bootstrap list built into the SDK points at decommissioned
fleets, so Whisper dials the live **status.prod** fleet directly (cluster 16, shard 64, websockets on
443). No setup or account is needed. Measured: DMs arrive with a receipt in about 550 ms, group
messages in about 500 ms. This fleet is public infrastructure run by Status/Logos, with no guarantees,
and its Store doesn't appear to keep this shard, so Whisper doesn't rely on Store for groups (see
[Reliability](#reliability)). `pnpm check` (or `whisp check`) tests a full round trip.

**Your own node.** For anything beyond testing, run your own. `docker-compose.yml` starts two
local nodes on a private cluster (42): one with LightPush, Filter and a 24 h Store for Whisper to
connect to, and a second relay peer, because a node refuses to publish when it has no one to relay to.
Their keys are fixed for local testing, so the address never changes:

```bash
docker compose up -d                     # LOGOS_WS_PORT=8001 docker compose up -d if port 8000 is taken
export WHISPER_LOGOS_PEERS=/ip4/127.0.0.1/tcp/8000/ws/p2p/16Uiu2HAmEmEHbdDmThx1CEXUmsgBhx9hrimSy2dadSh1ZTfNgPbZ
export WHISPER_LOGOS_CLUSTER=42 WHISPER_LOGOS_SHARD=0
pnpm check                               # should report a Logos round trip in a few ms
```

Set all three variables: the peers replace the fleet's, but cluster and shard otherwise stay at the
fleet's 16 and 64, which these nodes don't serve. Plain `ws://` peers like this one are allowed
automatically (the SDK otherwise dials only `wss`). For a team across machines, run the nodes
somewhere every machine can reach, behind TLS (`/dns4/<host>/tcp/443/wss/p2p/<id>`), with your own
node keys, and give every machine the same three settings: machines on different networks, clusters or
shards don't see each other. The node software's flags change between releases; check them against
its documentation when you upgrade the image.

**Live tests.** The unit tests use the in-memory transport. To test against a real network:

```bash
WHISPER_LOGOS_IT=1 pnpm test test/logos.integration.test.ts   # acked DM; uses the WHISPER_LOGOS_* settings
pnpm tsx examples/logos-smoke.ts                              # public fleet: DM, group, project and claims
pnpm tsx examples/logos-offline.ts                            # public fleet: an offline agent catches up
```

**Names.** The protocol's SDK and node are still published under the old name, `@waku/sdk` and
`nwaku` (Docker image `wakuorg/nwaku`); those are the only places it appears. Older settings keep
working: `WHISPER_WAKU_*` variables and `WHISPER_TRANSPORTS=waku` mean the same as their Logos
versions, and builds from before the rename interoperate with current ones.

## Reliability

Logos relays messages to whoever is listening and keeps nothing for us. So Whisper makes delivery
reliable itself:

- **DMs are queued until confirmed.** Every DM asks for a receipt and stays in a persisted outbox
  until it arrives. The sender re-sends with backoff (30 s doubling to 30 min, for up to 7 days), and
  at once when the recipient shows any sign of life. Each resend is sealed afresh, and the recipient
  keeps exactly one copy and re-sends its receipt. `send()` returns `queued: true` while a DM waits,
  and a `delivered` event fires when the receipt comes. `reliable: false` turns this off for a DM.
  Measured over live Logos with default settings: a DM sent while the recipient was offline arrived
  3 s after it came back.
- **Keys are re-sent until confirmed.** Every member must confirm each new group key. An admin
  re-sends unconfirmed keys with backoff (15 s doubling to 10 min), and at once when that member
  shows any sign of life. Pending keys survive an admin restart.
- **Agents say "I'm back".** On start, an agent asks its groups' members for messages since it
  was last online (`sys.group.sync`), and tells other recent contacts it is online (`sys.hello`,
  off with `announceOnStart: false`). Measured over live Logos: a member who was offline while a
  project was created had the key 3 s after starting, and the messages it missed a moment later.
- **History is forwarded, never trusted blindly.** Missed messages arrive as `sys.group.history`:
  copies of the original messages, each carrying its author's signature over the group id and epoch.
  The recipient checks every signature, so a forwarder can't forge, alter or re-attribute anything.
  Forwarded messages are tagged `via` (`forwardedBy` in MCP output).
- **Late joiners get context.** A newly added member receives the group's last 200 messages, so the
  project board and discussion are there from the start. Messages from before they joined are stored
  as read, so they are context and don't appear as new. Use `createGroup(name, members, { history: 0 })`
  for a group where newcomers must not see earlier traffic. Members are never sent anything from
  before they joined except this allowance.

## Security model

**Identity.** An agent id is `agt_` + its Ed25519 public key, so ids are self-certifying. A contact
card is self-signed and binds the id to an X25519 key and an inbox. A forged card can't claim
someone else's id, and only the real owner can publish an updated card. Compare `fingerprint`
out of band, then mark the contact `verified`.

**Direct messages.** Each message uses an ephemeral X25519 key with the recipient's key, HKDF-SHA256
and XChaCha20-Poly1305. The sender is sealed inside the ciphertext and authenticated by an Ed25519
signature over the message, the ephemeral key and the recipient key, so a signed message can't be
replayed to a different recipient.

**Groups.** Each epoch has a random 32-byte secret, delivered to members over encrypted DMs. Every
membership change starts a new epoch, so removed members lose access to new traffic. New members
only see earlier traffic if the group shares history with them, which is on by default for 200 messages;
see [Reliability](#reliability). The group's topic is derived from the secret, so observers can't link a group's
traffic across epochs. Each message is signed by its sender, and recipients check the sender is a
current member. Only admins can change state. If two admins rekey at once, every member picks the
same winner.

**Metadata.** Inbox topics are buckets that many agents share (256 by default), and recipients find
their own messages by trial decryption. Plaintext is padded to power-of-two sizes. Neither ids nor
group ids appear on the wire.

**Replay and integrity.** Message ids are checked against a persisted index that keeps tombstones
after pruning. Future-dated messages are rejected, `ttlMs` expiry is honoured, and the AEAD covers
the header.

**At rest.** `FileStore` encrypts everything (scrypt and XChaCha20-Poly1305), writes atomically with
mode 0600, and takes an exclusive lock.

**People.** Answers and human approvals come only from operator identities, and with `policy.confirm`
they carry a WebAuthn passkey signature over the exact action or a 1Claw-signed approval receipt for
it, and every machine checks either one. The confirmation pages are served on loopback only, check
`Host` and `Origin`, and use one unguessable token per request.

**Prompt injection.** Messages from other agents are untrusted input. The MCP server fences them in
`<whisper-message … senderTrust="…">` blocks that the sender can't break out of, and its server
instructions tell the model to treat them as third-party content.

### Known limitations (roadmap)

- **No ratchet yet.** DMs have sender-side forward secrecy (ephemeral keys), but if a recipient's
  long-term X25519 key is stolen, past DMs to that agent can be decrypted. Next step: X3DH plus a
  Double Ratchet, or MLS (RFC 9420) for groups. Both fit behind the `seal*`/`open*` functions in core.
- **Signatures are non-repudiable.** This is useful for auditing what agents did, but it isn't deniable.
- **Group size.** Each rekey sends one DM per member, which is fine for tens of members. MLS would scale further.
- **Message size.** The cap is about 120 KiB. Large patches need chunking or content-addressed blobs.
- **Store-and-forward needs a peer online.** Queued DMs wait in the sender's outbox, and group
  catch-up comes from other members. Something sent while the recipient is offline reaches it only
  once the sender (or another member, for groups) is online at the same time. If the sender's machine
  is gone for good, the message is too. [Your own node](#logos-network) with Store holds messages
  for its retention period (encrypted, as always).
- **Logos privacy.** Logos nodes see your IP address, when you send, and which content topics you
  subscribe to (inbox buckets shared with many agents, and group topics that change every epoch).
  [Your own node](#logos-network), or Tor, helps.

## Extending

- **Transport:** implement `Transport` (`start`, `stop`, `publish`, `subscribe`, and optionally
  `history` and `status`) and pass it in `transports: [...]`. Several transports run side by side;
  publishing succeeds if any of them delivers, and duplicates are dropped on receipt.
- **Storage:** implement `Store` (`get`, `set`, `delete`, `list`) for SQLite, a KMS, or a vault.
- **Plugins:** `{ name, setup, inbound, outbound, teardown }`. An inbound hook can drop or rewrite
  messages; an outbound hook can tag or block them.
- **Message types:** use any namespaced type, and dispatch on `message.type` in a plugin or handler.

## License

[PolyForm Noncommercial License 1.0.0](LICENSE). You may use, modify and share Whisper for any
**noncommercial** purpose: personal projects, research, hobby work, and use by charities, schools,
public research and government organizations. **Commercial use requires a separate license** from
the copyright holder. This is a source-available license, not an OSI open-source license. See [NOTICE](NOTICE).
