#!/usr/bin/env node
/**
 * `whisper`: the one command.
 *   whisper up [--repo owner/name] [--machine m] [--join CODE] [--no-start]
 *   whisper init [owner/name]       scaffold .whisper/team.yml
 *   whisper tui | check | agent ... (the older entry points)
 */
import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir, hostname } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { machinesOf, agentsOn, parseTeam, type TeamSpec } from "@1claw/whisper-sdk";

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
      else if (argv[i + 1] && !argv[i + 1]!.startsWith("--") && !["no-start", "help", "check", "no-worktrees"].includes(k)) flags[k] = argv[++i]!;
      else flags[k] = true;
    } else rest.push(a);
  }
  return { flags, rest };
}

const USAGE = `whisper: encrypted agent-to-agent coordination

  whisper up [--repo owner/name] [--machine NAME] [--join CODE]
      Run this machine's agents for a repo with a .whisper/team.yml, in one TUI.
      On the lead's machine it prints a pairing code; on the others pass --join CODE.
      Options: --no-start (don't start the coding agents), --dir PATH (where to clone),
               --check (preflight only)
  whisper init [owner/name]     write a starter .whisper/team.yml in this repo
  whisper tui                   the TUI for one identity (WHISPER_PROFILE=...)
  whisper check                 diagnose this machine (Node, Waku, profile)
`;

const { flags, rest } = parseArgs(process.argv.slice(2));
const cmd = rest.shift() ?? "help";

async function git(args: string[], cwd?: string) {
  return (await run("git", args, { cwd })).stdout.trim();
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

async function up() {
  const home = process.env.WHISPER_HOME ?? join(homedir(), ".whisper");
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
  if (!existsSync(teamFile)) die(`no team file at .whisper/team.yml in ${slug}`, `whisper init ${slug}  (then edit it, commit and push)`);
  let team: TeamSpec;
  try {
    team = parseTeam(await readFile(teamFile, "utf8"), teamFile);
  } catch (e) {
    die((e as Error).message);
  }
  team = team!;
  if (team.project && team.project.toLowerCase() !== slug.toLowerCase()) die(`team.yml is for ${team.project}, but this repo is ${slug}`);

  // 3. Which machine this is.
  const { rememberedMachine, rememberMachine } = await import("./host.js");
  const machines = machinesOf(team);
  let machine = typeof flags.machine === "string" ? flags.machine : await rememberedMachine(home, slug);
  if (!machine) {
    const h = hostname().toLowerCase();
    machine = machines.find((m) => h.includes(m.toLowerCase())) ?? (machines.length === 1 ? machines[0] : undefined);
  }
  if (!machine) die(`which machine is this? The team runs on: ${machines.join(", ")}`, `whisper up --machine <${machines.join("|")}>  (remembered for next time)`);
  if (!machines.includes(machine!)) die(`no agents run on "${machine}" (machines: ${machines.join(", ")})`);
  await rememberMachine(home, slug, machine!);
  const local = agentsOn(team, machine!);

  // 4. Preflight.
  say(c("1", `whisper up: ${slug} on ${machine} (${hostname()}) → ${local.join(", ")}`));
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
  if (bad) die(`${bad} problem${bad > 1 ? "s" : ""} above`, "fix them and run whisper up again (or --no-start to just pair and watch)");
  if (flags.check) {
    say(c("32", "ready"));
    return;
  }

  // 5. Go.
  const { TeamHost } = await import("./host.js");
  const { runTui } = await import("./app.js");
  const { upgradePath } = await import("./upgrade.js");
  say("connecting to Waku (status.prod fleet)…");
  const host = new TeamHost({ repoDir: root, slug, team, machine: machine!, joinCode: typeof flags.join === "string" ? flags.join : undefined, autoStart: !noStart });
  const early: string[] = [];
  const onEarly = (t: string) => early.push(t);
  host.on("log", onEarly);
  const starting = host.start();
  await starting.catch((e) => die(`could not start: ${(e as Error).message}`));
  host.off("log", onEarly);
  const whisperDir = resolve(here, "../../..");
  const supervised = process.env.WHISPER_TUI_SUPERVISED === "1";
  const outcome = await runTui(host.primary.agent, {
    host,
    upgrade: process.env.WHISPER_UPGRADE_CHECK === "0" ? undefined : { ...(await upgradePath(whisperDir, resolve(here, ".."))), canRestart: supervised },
  });
  await host.stop();
  for (const t of early.slice(-3)) say(t);
  process.exit(outcome === "restart" && supervised ? 75 : 0);
}

const TEMPLATE = (slug: string, me: string) => `# Who builds ${slug}, on which machine, and how they work together.
# Commit this file. Then on each machine: whisper up --repo ${slug}
project: ${slug}
spec: SPEC.md              # what to build (agents read it first)
conventions: |
  Small PRs. Every PR gets a review from an agent on the other GitHub account before merging.
lead: lead                 # opens the project, merges PRs, keeps the board current

agents:
  lead:
    machine: laptop        # any name; each machine runs whisper up --machine <name> once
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
`;

async function init() {
  const repo = await repoHere(process.env.INIT_CWD ?? process.cwd());
  const slug = rest[0] ?? repo?.slug;
  if (!slug) die("which repo?", "whisper init owner/name (or run it inside a clone)");
  const dir = join(repo?.root ?? process.env.INIT_CWD ?? process.cwd(), ".whisper");
  const f = join(dir, "team.yml");
  if (existsSync(f) && !flags.force) die(`${f} exists`, "edit it, or pass --force to overwrite");
  const me = await run("gh", ["api", "user", "--jq", ".login"]).then((r) => r.stdout.trim(), () => "your-github");
  await mkdir(dir, { recursive: true });
  await writeFile(f, TEMPLATE(slug!, me));
  parseTeam(TEMPLATE(slug!, me), f); // the template must always be valid
  say(`${c("32", "✓")} wrote ${f}\n  Edit machines, GitHub accounts, roles and tasks; commit and push; then run  whisper up  on each machine.`);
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
  case "tui":
    passthrough("bin.js");
    break;
  case "check":
    passthrough("doctor.js");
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
