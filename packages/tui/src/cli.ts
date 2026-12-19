#!/usr/bin/env node
/**
 * `whisp` (fallback name `whisp-link`): the one command.
 *   whisp up [--repo owner/name] [--machine m] [--join CODE] [--no-start]
 *   whisp init [owner/name]       scaffold .whisper/team.yml
 *   whisp tui | check | agent ... (the older entry points)
 */
import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir, hostname } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { agentsOn, boardKey, machinesOf, operatorName, parseTeam, type TeamSpec } from "@1claw/whisper-sdk";

const run = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
const color = process.stdout.isTTY;
const c = (code: string, s: string) => (color ? `\x1b[${code}m${s}\x1b[0m` : s);
const say = (s: string) => process.stderr.write(`${s}\n`);
const die = (msg: string, fix?: string): never => {
  say(`${c("31", "✗")} ${msg}${fix ? `\n  ${c("33", "fix:")} ${fix}` : ""}`);
  process.exit(1);
};

function parseArgs(argv: string[]) {
  const flags: Record<string, string | true> = {};
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a.startsWith("--")) {
      const [k, v] = a.slice(2).split("=", 2) as [string, string | undefined];
      if (v !== undefined) flags[k] = v;
      else if (argv[i + 1] && !argv[i + 1]!.startsWith("--") && !["no-start", "help", "check", "no-worktrees", "ci", "summary", "all", "reject", "fresh", "force"].includes(k)) flags[k] = argv[++i]!;
      else flags[k] = true;
    } else rest.push(a);
  }
  return { flags, rest };
}

const USAGE = `whisp: Whisper, encrypted agent-to-agent coordination (also installed as whisp-link)

  whisp up [--repo owner/name] [--machine NAME] [--join CODE]
      Run this machine's agents for a repo with a .whisper/team.yml, in one TUI.
      On the lead's machine it prints a pairing code; on the others pass --join CODE.
      Options: --no-start (don't start the coding agents), --dir PATH (where to clone),
               --check (preflight only), --fresh (lead's machine: start a new board, e.g. to
               replay a demo; the old one stays readable), --force (start even if another
               computer is running this machine's agents)
      One computer per machine: whisp up checks that no other computer is running the same one.
      A team.yml with board: NAME gets its own board, agents, worktrees and logs, so several
      teams (e.g. one per branch) can work in one repo.
  whisp init [owner/name]     write a starter .whisper/team.yml in this repo
  whisp policy [show|check|apply] [--repo owner/name]
      show: the guardrails in team.yml, check: whether GitHub enforces them,
      apply: create or update the repo's "whisper" ruleset (needs admin)
  whisp check [--ci]          diagnose this machine (Node, Logos, profile) and, in a repo, its team.yml:
      problems that would only show mid-run, and where each guardrail is enforced.
      --ci: only team.yml, offline; exits 1 on errors (for a GitHub Actions step)
  whisp watch [--summary] [--all]
      follow a running whisp up from another terminal: this machine's log and the board's
      activity from every machine. --summary: the last finished run's summary
  whisp decide [N ANSWER...] [--repo owner/name]
      the questions agents asked a person; with N and ANSWER, answer one (an option letter or your
      own words). Needs whisp up running on this machine: it answers as this machine's person,
      after you confirm with your passkey (a browser page opens) or in 1Claw.
  whisp approve <PR> [--reject] [NOTE...] [--repo owner/name]
      pass (or send back) a PR's human stage, confirmed the same way
  whisp tui                   the TUI for one identity (WHISPER_PROFILE=...)
`;

const { flags, rest } = parseArgs(process.argv.slice(2));
const cmd = rest.shift() ?? "help";

async function git(args: string[], cwd?: string) {
  return (await run("git", args, { cwd })).stdout.trim();
}

/** The board team.yml names in a checkout (board: NAME), if any. */
async function boardIn(dir: string): Promise<string | undefined> {
  const t = await readFile(join(dir, ".whisper", "team.yml"), "utf8").catch(() => "");
  return /^board:\s*["']?([a-z0-9][a-z0-9-]*)["']?\s*(#.*)?$/m.exec(t)?.[1];
}

/** The branches (local and on origin, after a fetch) that have a .whisper/team.yml, by short name, leaving out agents' work branches. */
async function teamBranches(dir: string): Promise<string[]> {
  await run("git", ["fetch", "-q", "--prune", "origin"], { cwd: dir, timeout: 30_000 }).catch(() => {});
  const refs = await git(["for-each-ref", "--format=%(refname)", "refs/heads", "refs/remotes/origin"], dir).catch(() => "");
  const found = new Set<string>();
  for (const ref of refs.split("\n").filter(Boolean)) {
    if (ref === "refs/remotes/origin/HEAD") continue;
    const name = ref.replace(/^refs\/heads\//, "").replace(/^refs\/remotes\/origin\//, "");
    if (found.has(name) || /^(agent|task)\//.test(name)) continue; // agents' work branches carry a copy
    const has = await run("git", ["cat-file", "-e", `${ref}:.whisper/team.yml`], { cwd: dir }).then(() => true, () => false);
    if (has) found.add(name);
  }
  // Demo branches first, then the rest, each alphabetically.
  return [...found].sort((a, b) => Number(!a.startsWith("demo/")) - Number(!b.startsWith("demo/")) || a.localeCompare(b));
}

/** owner/name from a git remote URL. */
function slugOf(url: string): string | undefined {
  return url.match(/github\.com[:/]([^/]+\/[^/.]+?)(?:\.git)?\/?$/)?.[1];
}

async function repoHere(dir: string): Promise<{ root: string; slug?: string } | undefined> {
  const root = await git(["rev-parse", "--show-toplevel"], dir).catch(() => undefined);
  if (!root) return undefined;
  const url = await git(["remote", "get-url", "origin"], root).catch(() => "");
  return { root, slug: slugOf(url) };
}

async function have(bin: string, args = ["--version"]) {
  return run(bin, args, { timeout: 15_000 }).then((r) => r.stdout.trim() || true, () => false);
}

/** The repo (this one, or --repo cloned) and its team file. */
async function repoAndTeam(): Promise<{ root: string; slug: string; team: TeamSpec }> {
  // 1. The repo: this one, or clone --repo.
  const cwd = process.env.INIT_CWD ?? process.cwd(); // pnpm runs scripts from the Whisper checkout
  let repo = await repoHere(cwd);
  const want = typeof flags.repo === "string" ? flags.repo : undefined;
  if (want && repo?.slug?.toLowerCase() !== want.toLowerCase()) {
    const dir = resolve(typeof flags.dir === "string" ? flags.dir : join(homedir(), basename(want)));
    const there = existsSync(dir) ? await repoHere(dir) : undefined;
    if (there?.slug?.toLowerCase() === want.toLowerCase()) repo = there;
    else {
      if (existsSync(dir)) die(`${dir} exists and isn't a clone of ${want}`, `pass --dir <empty folder>`);
      say(`cloning ${want} into ${dir}…`);
      const gh = await have("gh", ["auth", "status"]);
      await (gh ? run("gh", ["repo", "clone", want, dir]) : run("git", ["clone", `https://github.com/${want}.git`, dir])).catch((e) =>
        die(`could not clone ${want}: ${(e as Error).message.split("\n").slice(-2).join(" ")}`, `check you have access: gh repo view ${want}  (private repos need an invite from the owner)`),
      );
      repo = await repoHere(dir);
    }
  }
  if (!repo) die("not inside a git repo", "cd into your project, or pass --repo owner/name to clone it");
  if (!repo!.slug) die(`${repo!.root} has no GitHub origin`, "git remote add origin git@github.com:owner/name.git");
  const { root, slug } = repo as { root: string; slug: string };
  await git(["pull", "-q", "--ff-only"], root).catch(() => {});

  // 2. The team.
  const teamFile = join(root, ".whisper", "team.yml");
  if (!existsSync(teamFile)) {
    const branch = await git(["branch", "--show-current"], root).catch(() => "");
    const others = await teamBranches(root);
    if (others.length) {
      const list = others.slice(0, 12).map((b) => `\n    ${b}`).join("") + (others.length > 12 ? `\n    … and ${others.length - 12} more` : "");
      die(
        `no team file at .whisper/team.yml on ${branch ? `branch ${branch}` : "this checkout"} of ${slug}, but these branches have one:${list}`,
        `git switch ${others[0]}  (or another one above), then whisp up again`,
      );
    }
    die(`no team file at .whisper/team.yml in ${slug}`, `whisp init ${slug}  (then edit it, commit and push)`);
  }
  let team: TeamSpec;
  try {
    team = parseTeam(await readFile(teamFile, "utf8"), teamFile);
  } catch (e) {
    die((e as Error).message);
  }
  team = team!;
  if (team.project && team.project.toLowerCase() !== slug.toLowerCase()) die(`team.yml is for ${team.project}, but this repo is ${slug}`);
  return { root, slug, team };
}

/** Checks GitHub against the policy; applies it when the policy says so (lead's machine) or when asked. */
async function githubGuardrails(slug: string, team: TeamSpec, o: { apply: boolean; quiet?: boolean }): Promise<{ ok: boolean }> {
  const { checkGithub, applyGithub } = await import("./github.js");
  const chk = await checkGithub(slug, team);
  for (const n of chk.notes) if (!o.quiet) say(`  ${c("2", "·")} ${n}`);
  if (!chk.gaps.length) {
    say(`  ${c("32", "✓")} GitHub enforces the policy on ${team.policy!.branches.protected.join(", ")} (ruleset "whisper")`);
    return { ok: true };
  }
  if (o.apply) {
    if (!chk.admin) say(`  ${c("31", "✗")} GitHub is missing protections, and only a repo admin can add them`);
    else {
      const r = await applyGithub(slug, team, chk);
      say(`  ${r.ok ? c("32", "✓") : c("31", "✗")} ${r.message}`);
      if (r.ok) return { ok: true };
    }
  }
  say(`  ${c("33", "!")} GitHub doesn't enforce the policy yet:\n${chk.gaps.map((g) => `      - ${g}`).join("\n")}`);
  if (!o.apply && !chk.gaps.every((g) => /free plan/.test(g))) say(`      ${c("33", "fix:")} whisp policy apply${chk.admin ? "" : `  (needs a repo admin of ${slug})`}`);
  return { ok: false };
}

async function up() {
  const home = process.env.WHISPER_HOME ?? join(homedir(), ".whisper");
  const { root, slug, team } = await repoAndTeam();

  // 3. Which machine this is.
  const { rememberedMachine, rememberMachine } = await import("./host.js");
  const machines = machinesOf(team);
  let machine = typeof flags.machine === "string" ? flags.machine : await rememberedMachine(home, slug);
  if (!machine) {
    const { guessMachine } = await import("./slot.js");
    const g = guessMachine(hostname(), machines);
    machine = g.machine;
    if (!machine && g.candidates.length > 1)
      die(`which machine is this? The hostname ${hostname()} could be ${g.candidates.join(" or ")}`, `whisp up --machine <${g.candidates.join("|")}>  (remembered for next time)`);
  }
  if (!machine) die(`which machine is this? The team runs on: ${machines.join(", ")}`, `whisp up --machine <${machines.join("|")}>  (remembered for next time)`);
  if (!machines.includes(machine!)) die(`no agents run on "${machine}" (machines: ${machines.join(", ")})`);
  await rememberMachine(home, slug, machine!);
  const local = agentsOn(team, machine!);

  // 4. Preflight.
  say(c("1", `whisp up: ${slug} on ${machine} (${hostname()}) → ${local.join(", ")}`));
  let bad = 0;
  const check = (okay: boolean, label: string, fix: string) => {
    say(`  ${okay ? c("32", "✓") : c("31", "✗")} ${label}${okay ? "" : `\n      ${c("33", "fix:")} ${fix}`}`);
    if (!okay) bad++;
  };
  const noStart = flags["no-start"] === true;
  if (!noStart) {
    const claude = await have(process.env.WHISPER_AGENT_BIN ?? "claude");
    check(!!claude, `Claude Code ${typeof claude === "string" ? claude.split("\n")[0] : ""}`, "npm i -g @anthropic-ai/claude-code, then run claude once to sign in");
  }
  const ghUser = await run("gh", ["api", "user", "--jq", ".login"], { timeout: 15_000 }).then((r) => r.stdout.trim(), () => "");
  check(!!ghUser, `gh signed in${ghUser ? ` as ${ghUser}` : ""}`, "gh auth login");
  if (ghUser) {
    const push = await run("gh", ["api", `repos/${slug}`, "--jq", ".permissions.push"], { timeout: 15_000 }).then((r) => r.stdout.trim() === "true", () => false);
    check(push, `${ghUser} can push to ${slug}`, `ask the owner to add ${ghUser} as a collaborator, then accept the invite: gh api user/repository_invitations`);
    const expected = local.map((n) => team.agents[n]!.github).filter((g): g is string => !!g && g.toLowerCase() !== ghUser.toLowerCase());
    if (expected.length) say(`  ${c("33", "!")} team.yml says ${[...new Set(expected)].join(", ")} for agents here, but gh is signed in as ${ghUser}. Reviews between them may be refused by GitHub.`);
  }
  if (team.policy) {
    const { policyHash, describePolicy } = await import("@1claw/whisper-sdk");
    say(`  ${c("36", "◆")} guardrails ${policyHash(team.policy)}: ${describePolicy(team.policy).length} rules (whisp policy show)`);
    const p = team.policy;
    if (p.commits.sign === "ssh") check(existsSync("/usr/bin/ssh-keygen") || !!(await have("which", ["ssh-keygen"])), "ssh-keygen for commit signing", "install OpenSSH");
    if (p.commits.sign === "gpg") check(!!(await have("gpg")), "gpg for commit signing", "install GnuPG and set user.signingkey");
    if (ghUser && p.github.enforce !== "off") {
      const isLeadMachine = local.includes(team.lead);
      const r = await githubGuardrails(slug, team, { apply: p.github.enforce === "apply" && isLeadMachine });
      if (!r.ok && p.github.enforce === "require") check(false, "GitHub enforces the policy (github.enforce: require)", "whisp policy apply (repo admin), or set github.enforce: warn");
    }
  }
  {
    const { checkTeam, formatChecks } = await import("./teamcheck.js");
    const items = checkTeam(root, team).filter((i) => i.level === "error" || i.level === "warn");
    for (const l of formatChecks(items, !!color)) say(l);
    bad += items.filter((i) => i.level === "error").length;
  }
  if (bad) die(`${bad} problem${bad > 1 ? "s" : ""} above`, "fix them and run whisp up again (or --no-start to just pair and watch)");
  if (flags.check) {
    say(c("32", "ready"));
    return;
  }

  // 5. Go.
  const { TeamHost } = await import("./host.js");
  const { runTui } = await import("./app.js");
  const { upgradePath } = await import("./upgrade.js");
  const { serveA2A } = await import("./a2a.js");
  say("connecting to Logos (status.prod fleet)…");
  const host = new TeamHost({ repoDir: root, slug, team, machine: machine!, joinCode: typeof flags.join === "string" ? flags.join : undefined, autoStart: !noStart, fresh: flags.fresh === true, force: flags.force === true });
  const early: string[] = [];
  const onEarly = (t: string) => early.push(t);
  host.on("log", onEarly);
  const starting = host.start();
  await starting.catch((e) => die(`could not start: ${(e as Error).message}`, (e as { fix?: string }).fix));
  host.off("log", onEarly);
  const whisperDir = resolve(here, "../../..");
  const supervised = process.env.WHISPER_TUI_SUPERVISED === "1";
  // The person at this TUI calls A2A agents as the operator; the team's own A2A agents come from team.yml.
  const a2a =
    process.env.WHISPER_A2A === "0" || !host.operator
      ? undefined
      : await serveA2A(host.operator, host.operatorPath, { exposeAllowed: false, port: process.env.WHISPER_A2A_PORT ? Number(process.env.WHISPER_A2A_PORT) : undefined }).catch((e) => {
          say(`A2A endpoint not started: ${(e as Error).message}`);
          return undefined;
        });
  const outcome = await runTui(host.primary.agent, {
    host,
    a2a,
    historyFile: join(host.operatorPath, "tui-history"),
    upgrade: process.env.WHISPER_UPGRADE_CHECK === "0" ? undefined : { ...(await upgradePath(whisperDir, resolve(here, ".."))), canRestart: supervised },
  });
  await a2a?.close();
  await host.stop();
  for (const t of early.slice(-3)) say(t);
  process.exit(outcome === "restart" && supervised ? 75 : 0);
}

const TEMPLATE = (slug: string, me: string) => `# Who builds ${slug}, on which machine, and how they work together.
# Commit this file. Then on each machine: whisp up --repo ${slug}
project: ${slug}
spec: SPEC.md              # what to build (agents read it first)
conventions: |
  Small PRs. Every PR gets a review from an agent on the other GitHub account before merging.
lead: lead                 # opens the project, merges PRs, keeps the board current

agents:
  lead:
    machine: laptop        # any name; each machine runs whisp up --machine <name> once
    github: ${me}
    role: Architect. Owns the entry point and README; merges in merge-queue order.
    owns: [README.md, package.json]
  backend:
    machine: laptop
    github: ${me}
    role: Builds the server and data layer.
    owns: [src/]
  frontend:
    machine: desktop
    github: other-account
    role: Builds the browser UI.
    owns: [public/]
  qa:
    machine: desktop
    github: other-account
    role: Writes tests from the spec first; reviews every PR from the other machine; files bugs as tasks.
    owns: [test/]
    can: [review, create-task]

tasks:
  - { id: store,  title: "Data store (src/store.js)",   assignee: backend,  files: [src/store.js] }
  - { id: server, title: "HTTP API (src/server.js)",    assignee: backend,  files: [src/server.js], dependsOn: [store] }
  - { id: ui,     title: "Browser UI (public/)",        assignee: frontend, files: [public/] }
  - { id: tests,  title: "API tests from the spec",      assignee: qa,       files: [test/] }
  - { id: docs,   title: "README and entry point",       assignee: lead,     files: [README.md], dependsOn: [server] }

# When everything is merged, the lead runs this on main and posts the result.
finish: npm test

# Guardrails, enforced on GitHub, in each agent's tools and git hooks, and on the board.
# Uncomment what you want (whisp policy show explains the result).
# policy:
#   branches: { protected: [main], name: "agent/{agent}/{task}" }
#   commits: { sign: ssh, signingKey: per-agent, convention: conventional, scanSecrets: true }
#   paths: { readonly: [".github/workflows/**"] }
#   stages:
#     - review: { approvals: 1, from: other-account }
#     - qa: { by: qa, run: npm test }
#     - human: { when: "paths: src/auth/**" }
#   merge: { method: squash }
#   github: { enforce: warn }

# A2A agents (Google's Agent2Agent protocol) the team can call, each served from one machine over
# Whisper. The agents use them with whisper_a2a_send; no ports are opened.
# a2a:
#   search: { machine: laptop, url: "http://localhost:41241", description: "Searches the docs" }
`;

async function init() {
  const repo = await repoHere(process.env.INIT_CWD ?? process.cwd());
  const slug = rest[0] ?? repo?.slug;
  if (!slug) die("which repo?", "whisp init owner/name (or run it inside a clone)");
  const dir = join(repo?.root ?? process.env.INIT_CWD ?? process.cwd(), ".whisper");
  const f = join(dir, "team.yml");
  if (existsSync(f) && !flags.force) die(`${f} exists`, "edit it, or pass --force to overwrite");
  const me = await run("gh", ["api", "user", "--jq", ".login"]).then((r) => r.stdout.trim(), () => "your-github");
  await mkdir(dir, { recursive: true });
  await writeFile(f, TEMPLATE(slug!, me));
  parseTeam(TEMPLATE(slug!, me), f); // the template must always be valid
  say(`${c("32", "✓")} wrote ${f}\n  Edit machines, GitHub accounts, roles and tasks; commit and push; then run  whisp up  on each machine.`);
}

async function policy() {
  const sub = rest[0] ?? "show";
  const { slug, team } = await repoAndTeam();
  const { describePolicy, policyHash } = await import("@1claw/whisper-sdk");
  if (!team.policy) die(`.whisper/team.yml in ${slug} has no policy: section`, "add one (see the README: Guardrails), commit and push");
  const p = team.policy!;
  if (sub === "show") {
    say(c("1", `guardrails for ${slug} (policy ${policyHash(p)})`));
    for (const l of describePolicy(p)) say(`  - ${l.replace(/`/g, "")}`);
    say(`  - GitHub: ${p.github.enforce === "off" ? "not checked" : p.github.enforce === "apply" ? "the lead's machine creates the ruleset if it's missing" : p.github.enforce === "require" ? "whisp up refuses to start if the ruleset is missing" : "whisp up warns if the ruleset is missing"}`);
    say(`  - On each machine: agents run with a guard hook and deny rules, their worktrees have the hooks${p.commits.sign !== "off" ? " and signing" : ""}; .whisper/ is read-only to them.`);
    return;
  }
  if (sub === "check" || sub === "apply") {
    say(c("1", `GitHub guardrails for ${slug}`));
    const r = await githubGuardrails(slug, team, { apply: sub === "apply" });
    if (sub === "check" && !r.ok) process.exit(1);
    if (sub === "apply" && !r.ok) process.exit(1);
    return;
  }
  die(`unknown: whisp policy ${sub}`, "whisp policy show | check | apply");
}

/** whisp check: this machine (doctor), then the team file of the repo here, if any. */
async function checkCmd() {
  const repo = await repoHere(process.env.INIT_CWD ?? process.cwd());
  const teamFile = repo && join(repo.root, ".whisper", "team.yml");
  const { checkTeam, formatChecks } = await import("./teamcheck.js");
  const teamPart = async () => {
    if (!teamFile || !existsSync(teamFile)) {
      if (flags.ci) die("no .whisper/team.yml here");
      return 0;
    }
    say(c("1", `team.yml (${repo!.slug ?? repo!.root})`));
    let team: TeamSpec;
    try {
      team = parseTeam(await readFile(teamFile, "utf8"), teamFile);
    } catch (e) {
      say(`  ${c("31", "✗")} ${(e as Error).message}`);
      return 1;
    }
    const items = checkTeam(repo!.root, team);
    for (const l of formatChecks(items, !!color)) say(l);
    const errors = items.filter((i) => i.level === "error").length;
    say(errors ? c("31", `${errors} error${errors > 1 ? "s" : ""}`) : c("32", "team.yml: no errors"));
    return errors;
  };
  if (flags.ci) process.exit((await teamPart()) ? 1 : 0);
  const doctor = await new Promise<number>((res) => spawn(process.execPath, [join(here, "doctor.js"), ...rest], { stdio: "inherit" }).on("exit", (code) => res(code ?? 0)));
  say("");
  const errors = await teamPart();
  process.exit(doctor || errors ? 1 : 0);
}

/** whisp watch: follows .whisper/logs/timeline.jsonl that whisp up writes. */
async function watch() {
  const repo = await repoHere(process.env.INIT_CWD ?? process.cwd());
  const dir = typeof flags.dir === "string" ? flags.dir : repo?.root ?? (typeof flags.repo === "string" ? join(homedir(), basename(flags.repo)) : undefined);
  if (!dir) die("not in a repo", "run it inside the repo whisp up runs for (or --repo owner/name)");
  const board = await boardIn(dir!);
  const logs = board ? join(dir!, ".whisper", "logs", board) : join(dir!, ".whisper", "logs");
  const { readdir, stat, open } = await import("node:fs/promises");
  if (flags.summary) {
    const last = (await readdir(logs).catch(() => [] as string[])).filter((f) => /^summary-.*\.md$/.test(f)).sort().at(-1);
    if (!last) die("no finished run yet", "the summary is written when every task on the board is done");
    process.stdout.write(await readFile(join(logs, last!), "utf8"));
    return;
  }
  const file = join(logs, "timeline.jsonl");
  if (!existsSync(file)) die(`nothing to watch: ${file} doesn't exist`, "start whisp up for this repo first (on this machine)");
  const time = (t: number) => new Date(t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  const tone: Record<string, string> = { good: "32", warn: "33", bad: "31", info: "0" };
  const show = (line: string) => {
    let e: { at: number; kind: string; level?: string; text?: string; by?: string; machine?: string; file?: string };
    try {
      e = JSON.parse(line);
    } catch {
      return;
    }
    const t = c("2", time(e.at));
    if (e.kind === "board") process.stdout.write(`${t} ${c("36", "▸")} ${c("1", e.by ?? "?")}: ${e.text}\n`);
    else if (e.kind === "summary") process.stdout.write(`${t} ${c("32", "■ run finished:")} whisp watch --summary  (${e.file})\n`);
    else if (e.kind === "start") process.stdout.write(`${t} ${c("35", "●")} ${e.text}\n`);
    else process.stdout.write(`${t} ${c("2", e.machine ?? "")} ${c(tone[e.level ?? "info"] ?? "0", e.text ?? "")}\n`);
  };
  const text = await readFile(file, "utf8");
  const lines = text.split("\n").filter(Boolean);
  for (const l of flags.all ? lines : lines.slice(-40)) show(l);
  say(c("2", `— following ${file} (Ctrl-C to stop)`));
  let pos = (await stat(file)).size;
  let partial = "";
  for (;;) {
    await new Promise((r) => setTimeout(r, 500));
    const size = (await stat(file).catch(() => ({ size: pos }))).size;
    if (size < pos) pos = 0; // rotated
    if (size === pos) continue;
    const fh = await open(file, "r");
    const buf = Buffer.alloc(size - pos);
    await fh.read(buf, 0, buf.length, pos);
    await fh.close();
    pos = size;
    const chunk = partial + buf.toString("utf8");
    const parts = chunk.split("\n");
    partial = parts.pop() ?? "";
    for (const l of parts) if (l.trim()) show(l);
  }
}

/** Calls a tool on this machine's operator endpoint (the running whisp up). */
async function operatorTool(name: string, args: (slug: string) => Record<string, unknown>): Promise<string> {
  const repo = await repoHere(process.env.INIT_CWD ?? process.cwd());
  const slug = typeof flags.repo === "string" ? flags.repo : repo?.slug;
  if (!slug) die("which repo?", "run it inside the repo whisp up runs for, or pass --repo owner/name");
  const home = process.env.WHISPER_HOME ?? join(homedir(), ".whisper");
  const key = boardKey(slug!, repo?.root ? await boardIn(repo.root) : undefined);
  // The operator's folder: <key>.op-<machine> on a computer that changed machines, else <key>.operator.
  const { rememberedMachine } = await import("./host.js");
  const machine = typeof flags.machine === "string" ? flags.machine : await rememberedMachine(home, slug!);
  const prefix = key.replace(/[^A-Za-z0-9._-]/g, "_");
  const dirs = [...(machine ? [`${prefix}.${operatorName(machine)}`] : []), `${prefix}.operator`];
  let ep: { port: number; token: string } | undefined;
  for (const d of dirs) {
    ep = await readFile(join(home, d, "mcp-endpoint.json"), "utf8").then((t) => JSON.parse(t) as { port: number; token: string }).catch(() => undefined);
    if (ep) break;
  }
  if (!ep) die(`whisp up hasn't run for ${slug} on this machine`, "start it: whisp up");
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { StreamableHTTPClientTransport } = await import("@modelcontextprotocol/sdk/client/streamableHttp.js");
  const client = new Client({ name: "whisper-decide", version: "0" });
  const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${ep!.port}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${ep!.token}` } } });
  await client.connect(transport).catch(() => die(`whisp up for ${slug} isn't running on this machine`, "start it: whisp up"));
  const r = (await client.callTool({ name, arguments: args(slug!) })) as { content: Array<{ text: string }>; isError?: boolean };
  await client.close();
  const text = r.content[0]?.text ?? "";
  if (r.isError) die(text.replace(/^(error: |[A-Z_]+: )/, ""));
  return text;
}

/** Answers (or lists) the agents' questions through the running whisp up, as this machine's operator. */
async function decideCmd() {
  const [decision, ...words] = rest;
  const text = await operatorTool("whisper_decide", (project) => ({ project, ...(decision ? { decision, answer: words.join(" ") } : {}) }));
  process.stdout.write(`${text}\n`);
  if (!decision && /open/.test(text)) say(c("2", "answer: whisp decide <N> <letter or your words>"));
}

async function approveCmd() {
  const [n, ...words] = rest;
  const number = Number(String(n ?? "").replace(/^#/, ""));
  if (!Number.isInteger(number) || number <= 0) die("usage: whisp approve <PR number> [--reject] [note]");
  if (flags.reject && !words.length) die("say why, so the author can fix it: whisp approve <PR> --reject <why>");
  const text = await operatorTool("whisper_approve", (project) => ({ project, number, ok: !flags.reject, ...(words.length ? { note: words.join(" ") } : {}) }));
  process.stdout.write(`${text}\n`);
}

function passthrough(file: string) {
  const p = spawn(process.execPath, [join(here, file), ...rest], { stdio: "inherit" });
  p.on("exit", (code) => process.exit(code ?? 0));
}

switch (cmd) {
  case "up":
    // Run under the supervisor, so /upgrade can restart into the new build in this terminal.
    if (process.env.WHISPER_TUI_SUPERVISED !== "1" && process.stdin.isTTY && !flags.check) {
      const p = spawn(process.execPath, [join(here, "bin.js"), "up", ...process.argv.slice(3)], { stdio: "inherit", env: { ...process.env, WHISPER_TUI_MAIN: fileURLToPath(import.meta.url) } });
      process.on("SIGINT", () => {});
      p.on("exit", (code) => process.exit(code ?? 0));
      break;
    }
    await up();
    break;
  case "init":
    await init();
    break;
  case "policy":
    await policy();
    break;
  case "tui":
    passthrough("bin.js");
    break;
  case "check":
    await checkCmd();
    break;
  case "watch":
    await watch();
    break;
  case "decide":
    await decideCmd();
    break;
  case "approve":
    await approveCmd();
    break;
  case "help":
  case "--help":
  case "-h":
    process.stdout.write(USAGE);
    break;
  default:
    process.stdout.write(USAGE);
    process.exit(1);
}
