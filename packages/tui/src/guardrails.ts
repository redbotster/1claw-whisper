// Turns a team's policy into enforcement on this machine: the guard state and Claude Code settings each
// agent runs under, git config and hooks in its worktree, and its commit-signing key.
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { branchFor, branchRegex, globRegex, mergeQueue, type Board, type TeamPolicy, type TeamSpec } from "@1claw/whisper-sdk";
import type { GuardState } from "./guard.js";

const run = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
/** The built guard script (from src/ under the test runner, the build next door). */
export const GUARD_JS = existsSync(join(here, "guard.js")) ? join(here, "guard.js") : join(here, "..", "dist", "guard.js");

/** Paths agents never edit, policy or not: the team file and Whisper's own config live here. */
const ALWAYS_READONLY = [".whisper/"];

export interface AgentFiles {
  dir: string;
  state: string;
  settings: string;
  hooks: string;
}

export const agentFiles = (profileDir: string): AgentFiles => ({
  dir: profileDir,
  state: join(profileDir, "guard.json"),
  settings: join(profileDir, "claude-settings.json"),
  hooks: join(profileDir, "git-hooks"),
});

export function guardStateFor(o: {
  team: TeamSpec;
  agent: string;
  worktree: string;
  repoDir?: string;
  whisperHome: string;
  otherWorktrees: string[];
  chainHooks?: string;
  board?: Board;
}): GuardState {
  const p = o.team.policy;
  const me = o.team.agents[o.agent]!;
  const isLead = o.agent === o.team.lead;
  const claimAny = isLead || (me.can ?? []).includes("claim-any");
  const others = claimAny ? [] : Object.entries(o.team.agents).filter(([n]) => n !== o.agent).flatMap(([n, a]) => (a.owns ?? []).map((g) => ({ re: globRegex(g), owner: n })));
  const st: GuardState = {
    v: 1,
    agent: o.agent,
    worktree: o.worktree,
    repoDir: o.repoDir,
    secretDirs: [o.whisperHome, join(homedir(), ".ssh"), join(homedir(), ".gnupg"), join(homedir(), ".config", "gh")],
    otherWorktrees: o.otherWorktrees,
    tmpDirs: [tmpdir(), "/tmp", "/private/tmp", "/var/folders"].filter((d, i, a) => a.indexOf(d) === i),
    protectedBranches: p?.branches.protected ?? ["main"],
    base: p?.branches.base,
    branchRe: branchRegex(p, o.agent),
    branchHint: p?.branches.name ? branchFor(p, o.agent, "<taskId>") : undefined,
    readonly: [...ALWAYS_READONLY, ...(p?.paths.readonly ?? [])].map(globRegex),
    others,
    canMerge: isLead || (me.can ?? []).includes("merge"),
    mergeMethod: p?.merge.method ?? "squash",
    deleteBranch: p?.merge.deleteBranch ?? false,
    ready: [],
    waiting: {},
    sign: p?.commits.sign ?? "off",
    conventional: p?.commits.convention === "conventional",
    scanSecrets: p?.commits.scanSecrets ?? false,
    chainHooks: o.chainHooks,
    updatedAt: Date.now(),
  };
  if (o.board) withQueue(st, o.board);
  return st;
}

/** Copies the board's merge queue into the state: what may merge now and why the rest may not. */
export function withQueue(st: GuardState, board: Board): GuardState {
  const q = mergeQueue(board);
  st.ready = q.filter((x) => x.ready).map((x) => x.pr.number);
  st.waiting = Object.fromEntries(q.filter((x) => !x.ready).map((x) => [String(x.pr.number), `waiting for ${x.waitingFor.join("; ")}`]));
  for (const p of board.prs) if (p.state === "merged") st.waiting[String(p.number)] = "already merged";
  st.updatedAt = Date.now();
  return st;
}

export async function writeJsonAtomic(file: string, data: unknown) {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
  await rename(tmp, file);
}

/**
 * Claude Code settings for one agent: deny rules for the obvious cases, and the guard as a PreToolUse hook
 * for everything else (both apply even with --dangerously-skip-permissions).
 */
export function claudeSettings(o: { files: AgentFiles; whisperHome: string }) {
  const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
  const home = (p: string) => (p.startsWith(homedir()) ? `~${p.slice(homedir().length)}` : p);
  const secret = [o.whisperHome, join(homedir(), ".ssh"), join(homedir(), ".gnupg")].map(home);
  return {
    permissions: {
      deny: [
        // Edit rules cover every file-editing tool. Repo paths are left to the guard: a settings file's
        // "/path" rules are relative to the settings file, which lives outside the worktree.
        ...secret.flatMap((d) => [`Read(${d}/**)`, `Edit(${d}/**)`]),
        "Bash(git push --force:*)", "Bash(git push -f:*)", "Bash(git commit --no-verify:*)", "Bash(gh pr merge --admin:*)",
        "Bash(gh auth:*)", "Bash(gh secret:*)", "Bash(gh ssh-key:*)", "Bash(gh repo delete:*)",
      ],
    },
    hooks: {
      PreToolUse: [{ matcher: "Bash|Edit|Write|MultiEdit|NotebookEdit|Read|Grep|Glob", hooks: [{ type: "command", command: `${q(process.execPath)} ${q(GUARD_JS)} hook ${q(o.files.state)}`, timeout: 20 }] }],
    },
  };
}

// ------------------------------------------------------------------ git

async function git(args: string[], cwd: string) {
  return (await run("git", args, { cwd })).stdout.trim();
}

/** The hooks directory the repo used before ours (its own core.hooksPath, or .git/hooks), to chain to. */
async function repoHooksDir(repoDir: string, worktree: string, ours: string): Promise<string | undefined> {
  const configured = await git(["config", "--local", "--get", "core.hooksPath"], repoDir).catch(() => "");
  if (configured && resolve(worktree, configured) !== ours) return isAbsolute(configured) ? configured : resolve(worktree, configured);
  const common = await git(["rev-parse", "--git-common-dir"], repoDir);
  return resolve(repoDir, common, "hooks");
}

export interface SigningKey {
  privateKey: string;
  publicKey: string;
  /** "ssh-ed25519 AAAA…" without the comment. */
  key: string;
}

/** The agent's own SSH signing key (made once, kept in its profile). */
export async function ensureSigningKey(profileDir: string, comment: string): Promise<SigningKey> {
  const privateKey = join(profileDir, "signing_ed25519");
  if (!existsSync(privateKey)) {
    await mkdir(profileDir, { recursive: true, mode: 0o700 });
    await run("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", comment, "-f", privateKey]);
    await chmod(privateKey, 0o600);
  }
  const pub = (await readFile(`${privateKey}.pub`, "utf8")).trim();
  return { privateKey, publicKey: `${privateKey}.pub`, key: pub.split(/\s+/).slice(0, 2).join(" ") };
}

/** Puts the agent's signing key on its GitHub account, so its commits show as Verified. */
export async function registerSigningKey(k: SigningKey, title: string): Promise<{ ok: boolean; added?: boolean; hint?: string }> {
  const listed = await run("gh", ["api", "user/ssh_signing_keys", "--paginate", "--jq", ".[].key"], { timeout: 20_000 }).then((r) => r.stdout, (e: Error & { stderr?: string }) => e);
  if (listed instanceof Error) {
    return { ok: false, hint: /scope|403|404/i.test(`${listed.stderr ?? listed.message}`) ? "gh auth refresh -h github.com -s admin:ssh_signing_key" : (listed.stderr ?? listed.message).split("\n")[0] };
  }
  if (listed.split("\n").some((l) => l.trim().split(/\s+/).slice(0, 2).join(" ") === k.key)) return { ok: true, added: false };
  const added = await run("gh", ["api", "-X", "POST", "user/ssh_signing_keys", "-f", `title=${title}`, "-f", `key=${k.key}`], { timeout: 20_000 }).then(() => true, (e: Error & { stderr?: string }) => e);
  if (added instanceof Error) return { ok: false, hint: /scope|403|404/i.test(`${added.stderr ?? added.message}`) ? "gh auth refresh -h github.com -s admin:ssh_signing_key" : (added.stderr ?? added.message).split("\n")[0] };
  return { ok: true, added: true };
}

/**
 * Configures one agent's worktree: hooks (via a per-worktree core.hooksPath, chaining to the repo's own),
 * and commit signing. Only this worktree's config changes; the human's checkout and global config don't.
 */
export async function setupWorktreeGit(o: { repoDir: string; worktree: string; policy?: TeamPolicy; files: AgentFiles; agent: string; slug: string; signing?: SigningKey }): Promise<{ chainHooks?: string; notes: string[] }> {
  const notes: string[] = [];
  await git(["config", "extensions.worktreeConfig", "true"], o.repoDir);
  const wt = (k: string, v: string) => git(["config", "--worktree", k, v], o.worktree);
  const chainHooks = await repoHooksDir(o.repoDir, o.worktree, o.files.hooks);
  await mkdir(o.files.hooks, { recursive: true, mode: 0o700 });
  const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
  for (const h of ["pre-commit", "commit-msg", "pre-push"]) {
    const f = join(o.files.hooks, h);
    await writeFile(f, `#!/bin/sh\n# written by whisper up: the team's guardrails for ${o.agent}\nexec ${q(process.execPath)} ${q(GUARD_JS)} git-hook ${h} ${q(o.files.state)} "$@"\n`, { mode: 0o755 });
  }
  await wt("core.hooksPath", o.files.hooks);
  const sign = o.policy?.commits.sign ?? "off";
  if (sign === "off") {
    await git(["config", "--worktree", "--unset", "commit.gpgsign"], o.worktree).catch(() => {});
    return { chainHooks, notes };
  }
  if (o.policy?.commits.signingKey === "per-agent" && sign === "ssh") {
    const k = o.signing ?? (await ensureSigningKey(o.files.dir, `whisper ${o.slug} ${o.agent}`));
    const email = await git(["config", "user.email"], o.worktree).catch(() => "");
    const allowed = join(o.files.dir, "allowed_signers");
    await writeFile(allowed, `${email || "*"} namespaces="git" ${k.key}\n`, { mode: 0o600 });
    await wt("gpg.format", "ssh");
    await wt("user.signingkey", k.privateKey);
    await wt("gpg.ssh.allowedSignersFile", allowed);
  } else {
    await wt("gpg.format", sign === "gpg" ? "openpgp" : "ssh");
    const key = await git(["config", "user.signingkey"], o.worktree).catch(() => "");
    if (!key && sign === "ssh") notes.push(`commits.sign is ssh with your own key, but git has no user.signingkey: set one (git config --global user.signingkey ~/.ssh/id_ed25519.pub)`);
  }
  await wt("commit.gpgsign", "true");
  await wt("tag.gpgsign", "true");
  return { chainHooks, notes };
}

/** True if a test commit in the worktree gets signed (catches a missing key or agent before agents start). */
export async function signingWorks(worktree: string): Promise<{ ok: boolean; error?: string }> {
  const r = await run("git", ["commit-tree", "-S", "-m", "whisper signing check", "4b825dc642cb6eb9a060e54bf8d69288fbee4904"], { cwd: worktree, timeout: 20_000 }).then(() => ({ ok: true }), (e: Error & { stderr?: string }) => ({ ok: false, error: (e.stderr ?? e.message).trim().split("\n").slice(-2).join(" ") }));
  return r;
}
