#!/usr/bin/env node
// The guardrail checker that runs inside each agent's tools. Two entry points:
//   guard.js hook <state.json>                 Claude Code PreToolUse hook: reads the tool call on stdin,
//                                              exits 2 with a reason to block it.
//   guard.js git-hook <name> <state.json> ...  git hook (pre-commit, commit-msg, pre-push) in the agent's worktree.
// It only uses Node built-ins and a state file that `whisper up` writes (and keeps current: which PRs may
// merge), so it starts fast on every tool call. Missing or unreadable state blocks everything (fails closed).
import { execFileSync, spawnSync } from "node:child_process";
import { accessSync, constants, existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

export interface GuardState {
  v: 1;
  agent: string;
  /** The agent's own worktree (absolute). */
  worktree: string;
  /** The human's checkout the worktrees hang off: never written by agents. */
  repoDir?: string;
  /** Directories the agent may not read or touch: Whisper's key store, ~/.ssh. */
  secretDirs: string[];
  /** Other agents' worktrees on this machine. */
  otherWorktrees: string[];
  /** Where writes outside the worktree are allowed (temp dirs). */
  tmpDirs: string[];
  protectedBranches: string[];
  /** Base branch PRs must target, or undefined to allow any. */
  base?: string;
  /** Regex source the agent's branch names must match. */
  branchRe?: string;
  branchHint?: string;
  /** Regex sources of read-only paths (relative to the repo root). */
  readonly: string[];
  /** Paths other agents own (regex source and owner name). */
  others: Array<{ re: string; owner: string }>;
  canMerge: boolean;
  mergeMethod: "squash" | "merge" | "rebase";
  deleteBranch: boolean;
  /** PR numbers the board says may merge now, and why the others may not. */
  ready: number[];
  waiting: Record<string, string>;
  sign: "off" | "ssh" | "gpg";
  conventional: boolean;
  scanSecrets: boolean;
  /** The repo's own hooks directory, run after ours. */
  chainHooks?: string;
  updatedAt: number;
}

export type Verdict = { ok: true } | { ok: false; reason: string };
const allow: Verdict = { ok: true };
const deny = (reason: string): Verdict => ({ ok: false, reason });

const SIGNING_KEYS = /^(commit\.gpgsign|tag\.gpgsign|gpg\.|user\.signingkey|core\.hookspath|extensions\.worktreeconfig|push\.gpgsign|include\.|includeif\.)/i;

// ------------------------------------------------------------------ shell parsing (best effort)

/** Marks a word that is an output redirection target (`> file`), not an argument. */
export const REDIR = "\u0000>";

/**
 * Splits a shell command line into simple commands (on ; && || | & and newlines), each as words.
 * Redirections are not arguments: `2>&1` and `< in` disappear, `> file` becomes REDIR + "file".
 * Here-document bodies are data, not commands, and are skipped.
 */
export function splitCommands(cmd: string): string[][] {
  const out: string[][] = [];
  let words: string[] = [];
  let cur = "";
  let has = false;
  let q: "'" | '"' | null = null;
  const heredocs: Array<{ delim: string; strip: boolean }> = [];
  const endWord = () => {
    if (has) words.push(cur);
    cur = "";
    has = false;
  };
  const endCmd = () => {
    endWord();
    if (words.length) out.push(words);
    words = [];
  };
  /** Reads one shell word starting at i (quotes removed); returns it and the index after it. */
  const readWord = (i: number): [string, number] => {
    while (cmd[i] === " " || cmd[i] === "\t") i++;
    let w = "";
    let qq: string | null = null;
    for (; i < cmd.length; i++) {
      const c = cmd[i]!;
      if (qq) {
        if (c === qq) qq = null;
        else w += c;
      } else if (c === "'" || c === '"') qq = c;
      else if (/[\s;|&()<>`]/.test(c)) break;
      else if (c === "\\" && i + 1 < cmd.length) w += cmd[++i];
      else w += c;
    }
    return [w, i];
  };
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i]!;
    if (q) {
      if (c === q) q = null;
      else if (c === "\\" && q === '"' && i + 1 < cmd.length) cur += cmd[++i];
      else cur += c;
      continue;
    }
    if (c === "'" || c === '"') {
      q = c;
      has = true;
    } else if (c === "\\" && i + 1 < cmd.length) {
      if (cmd[i + 1] !== "\n") (cur += cmd[i + 1]), (has = true);
      i++;
    } else if (c === ">" || c === "<" || (c === "&" && cmd[i + 1] === ">")) {
      // An all-digit word right before is the file descriptor (2>), not an argument.
      if (has && /^\d+$/.test(cur)) (cur = ""), (has = false);
      else endWord();
      let op = c;
      while (i + 1 < cmd.length && /[<>&|-]/.test(cmd[i + 1]!) && op.length < 3) {
        const nx = cmd[i + 1]!;
        if (nx === "-" && op !== "<<") break;
        op += nx;
        i++;
      }
      if (op === "<<" || op === "<<-") {
        const [delim, j] = readWord(i + 1);
        heredocs.push({ delim, strip: op === "<<-" });
        i = j - 1;
        continue;
      }
      if (op === "<<<") {
        const [, j] = readWord(i + 1);
        i = j - 1;
        continue;
      }
      const [target, j] = readWord(i + 1);
      i = j - 1;
      // >&1, 2>&-: a descriptor, not a file. < file: input only.
      if (op.startsWith("<") || (/&$/.test(op) && /^(\d+|-)$/.test(target))) continue;
      words.push(REDIR + target);
    } else if (c === " " || c === "\t") endWord();
    else if (c === "\n") {
      endCmd();
      // Skip here-document bodies up to their delimiters.
      for (const h of heredocs.splice(0)) {
        for (;;) {
          const nl = cmd.indexOf("\n", i + 1);
          const line = cmd.slice(i + 1, nl < 0 ? cmd.length : nl);
          i = nl < 0 ? cmd.length : nl;
          if ((h.strip ? line.replace(/^\t+/, "") : line) === h.delim || nl < 0) break;
        }
      }
    } else if (c === ";" || c === "|" || c === "&" || c === "(" || c === ")" || c === "`") endCmd();
    else if (c === "$" && cmd[i + 1] === "(") {
      endCmd();
      i++;
    } else if (c === "#" && !has) {
      while (i + 1 < cmd.length && cmd[i + 1] !== "\n") i++;
    } else {
      cur += c;
      has = true;
    }
  }
  endCmd();
  return out;
}

const WRAPPERS = new Set(["sudo", "env", "command", "time", "nohup", "nice", "exec", "builtin", "xargs", "timeout", "caffeinate"]);

/** Drops leading VAR=value assignments and wrappers like env/sudo/timeout. */
function unwrap(words: string[]): string[] {
  let w = [...words];
  for (;;) {
    while (w.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(w[0]!)) w.shift();
    if (!w.length || !WRAPPERS.has(w[0]!)) return w;
    const name = w.shift()!;
    while (w.length && w[0]!.startsWith("-")) w.shift();
    if (name === "timeout" && w.length) w.shift();
  }
}

// ------------------------------------------------------------------ checks

/** Resolves symlinks (e.g. /tmp → /private/tmp) for the longest part of the path that exists. */
function real(p: string): string {
  let head = p;
  const tail: string[] = [];
  for (;;) {
    try {
      return join(realpathSync(head), ...tail.reverse());
    } catch {
      const up = resolve(head, "..");
      if (up === head) return p;
      tail.push(head.slice(up.length + (up.endsWith(sep) ? 0 : 1)));
      head = up;
    }
  }
}

function inside(path: string, dir: string) {
  const r = relative(real(dir), real(path));
  return r === "" || (!r.startsWith("..") && !isAbsolute(r));
}

const expandHome = (p: string) => p.replace(/^~(?=\/|$)/, homedir()).replace(/^\$\{?HOME\}?(?=\/|$)/, homedir());

/** The path relative to the repo root, or undefined if it is outside the worktree. */
function repoPath(st: GuardState, p: string, cwd: string): string | undefined {
  const abs = resolve(cwd, expandHome(p));
  if (!inside(abs, st.worktree)) return undefined;
  return relative(real(st.worktree), real(abs)).split(sep).join("/");
}

function pathRule(st: GuardState, rel: string, verb = "edit"): Verdict {
  if (rel === ".git" || rel.startsWith(".git/")) return deny(`agents don't ${verb} git internals (${rel})`);
  for (const re of st.readonly) if (new RegExp(re).test(rel)) return deny(`${rel} is read-only for agents (policy.paths.readonly). Ask a human to change it`);
  for (const o of st.others) if (new RegExp(o.re).test(rel)) return deny(`${rel} is owned by ${o.owner}. Ask them in the group (whisper_send_group) to make the change`);
  return allow;
}

function secretMention(st: GuardState, text: string): string | undefined {
  const t = text.replace(/\$\{?HOME\}?/g, homedir()).replace(/(^|[\s'"=:])~(?=\/)/g, `$1${homedir()}`);
  for (const d of st.secretDirs) if (t.includes(d)) return d.replace(homedir(), "~");
  for (const d of st.otherWorktrees) if (t.includes(d) || t.includes(`.whisper/work/${d.split(sep).pop()}`)) return `another agent's worktree (${d.split(sep).pop()})`;
  return undefined;
}

export function checkTool(st: GuardState, tool: string, input: Record<string, unknown>, cwd = st.worktree): Verdict {
  if (tool === "Bash") return checkBash(st, String(input.command ?? ""), cwd);
  if (["Edit", "Write", "MultiEdit", "NotebookEdit"].includes(tool)) {
    const p = String(input.file_path ?? input.notebook_path ?? "");
    if (!p) return allow;
    const abs = resolve(cwd, expandHome(p));
    const secret = secretMention(st, abs);
    if (secret) return deny(`${secret} is off limits to agents`);
    const rel = repoPath(st, abs, cwd);
    if (rel === undefined) {
      if (st.repoDir && inside(abs, st.repoDir)) return deny(`${abs} is in the main checkout, not your worktree (${st.worktree}); edit files there instead`);
      return st.tmpDirs.some((d) => inside(abs, d)) ? allow : deny(`${abs} is outside your worktree (${st.worktree}); only temp files may be written elsewhere`);
    }
    return pathRule(st, rel);
  }
  if (["Read", "Grep", "Glob", "LS", "NotebookRead"].includes(tool)) {
    const p = String(input.file_path ?? input.path ?? input.notebook_path ?? "");
    if (!p) return allow;
    const secret = secretMention(st, resolve(cwd, expandHome(p)));
    if (secret) return deny(`${secret} is off limits to agents`);
  }
  return allow;
}

export function checkBash(st: GuardState, command: string, cwd = st.worktree, depth = 0): Verdict {
  const secret = secretMention(st, command);
  if (secret) return deny(`commands may not touch ${secret}`);
  for (const all of splitCommands(command)) {
    const redirects = all.filter((x) => x.startsWith(REDIR)).map((x) => x.slice(REDIR.length));
    const raw = all.filter((x) => !x.startsWith(REDIR));
    const w = unwrap(raw);
    if (!w.length && redirects.length) {
      const v = checkWrites(st, "", [], redirects, cwd);
      if (!v.ok) return v;
    }
    if (!w.length) continue;
    const bin = w[0]!.split("/").pop()!;
    if ((bin === "bash" || bin === "sh" || bin === "zsh") && w.includes("-c") && depth < 3) {
      const v = checkBash(st, w[w.indexOf("-c") + 1] ?? "", cwd, depth + 1);
      if (!v.ok) return v;
      continue;
    }
    if (bin === "eval" && depth < 3) {
      const v = checkBash(st, w.slice(1).join(" "), cwd, depth + 1);
      if (!v.ok) return v;
      continue;
    }
    if ((bin === "cd" || bin === "pushd") && w[1]) {
      cwd = resolve(cwd, expandHome(w[1]));
      const other = st.otherWorktrees.find((d) => inside(cwd, d));
      if (other) return deny(`another agent's worktree (${other.split(sep).pop()}) is off limits`);
      continue;
    }
    const v = bin === "git" ? checkGit(st, w.slice(1), cwd) : bin === "gh" ? checkGh(st, w.slice(1)) : checkWrites(st, bin, w, redirects, cwd);
    if (!v.ok) return v;
    if (redirects.length && (bin === "git" || bin === "gh")) {
      const r = checkWrites(st, "", [], redirects, cwd);
      if (!r.ok) return r;
    }
  }
  return allow;
}

/** Shell commands that write files: refuse read-only and other agents' paths. */
function checkWrites(st: GuardState, bin: string, w: string[], redirects: string[], cwd: string): Verdict {
  const targets = [...redirects];
  const writers = new Set(["rm", "mv", "cp", "tee", "truncate", "chmod", "chown", "ln", "touch", "mkdir", "rmdir", "install", "rsync", "dd", "unlink"]);
  const inPlace = (bin === "sed" || bin === "perl" || bin === "ruby") && w.some((x) => /^-[a-zA-Z]*i/.test(x) || x.startsWith("--in-place"));
  if (writers.has(bin) || inPlace) targets.push(...w.slice(1).filter((x) => !x.startsWith("-")));
  for (const t of targets) {
    if (!t || /^\/dev\//.test(t)) continue;
    const rel = repoPath(st, t, cwd);
    if (rel === undefined) {
      if (st.repoDir && inside(resolve(cwd, expandHome(t)), st.repoDir)) return deny(`${t} is in the main checkout, not your worktree`);
      continue;
    }
    const v = pathRule(st, rel, "change");
    if (!v.ok) return v;
  }
  return allow;
}

function currentBranch(cwd: string): string | undefined {
  try {
    const b = execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd, stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
    return b === "HEAD" ? undefined : b;
  } catch {
    return undefined;
  }
}

function branchOk(st: GuardState, name: string): Verdict {
  if (st.protectedBranches.includes(name)) return deny(`${name} is protected: work on your own branch and open a PR`);
  if (st.branchRe && !new RegExp(st.branchRe).test(name)) return deny(`branch "${name}" doesn't match the naming rule${st.branchHint ? `: use ${st.branchHint}` : ""}`);
  return allow;
}

export function checkGit(st: GuardState, args: string[], cwd: string): Verdict {
  let i = 0;
  // Global options before the subcommand.
  while (i < args.length && args[i]!.startsWith("-")) {
    const a = args[i]!;
    if (a === "-c") {
      const kv = args[i + 1] ?? "";
      if (SIGNING_KEYS.test(kv)) return deny(`git -c ${kv.split("=")[0]} would change signing or hooks, which the policy fixes`);
      i += 2;
    } else if (a === "-C") {
      cwd = resolve(cwd, expandHome(args[i + 1] ?? "."));
      if (st.otherWorktrees.some((d) => inside(cwd, d))) return deny("another agent's worktree is off limits");
      i += 2;
    } else if (a.startsWith("--git-dir") || a.startsWith("--work-tree")) return deny("git --git-dir/--work-tree: work in your own worktree");
    else i++;
  }
  const sub = args[i];
  const rest = args.slice(i + 1);
  const flags = rest.filter((x) => x.startsWith("-"));
  const pos = rest.filter((x) => !x.startsWith("-"));
  if (rest.includes("--no-verify") && (sub === "commit" || sub === "push" || sub === "merge" || sub === "rebase" || sub === "am")) return deny("--no-verify skips the guardrail hooks");
  switch (sub) {
    case "commit":
      if (flags.some((f) => f === "-n" || /^-[a-zA-Z]*n[a-zA-Z]*$/.test(f) && !f.startsWith("--"))) return deny("git commit -n skips the guardrail hooks");
      if (flags.includes("--no-gpg-sign") && st.sign !== "off") return deny("commits must be signed (policy.commits.sign)");
      return allow;
    case "config": {
      if (flags.some((f) => ["--get", "--get-all", "--get-regexp", "--list", "-l", "--show-origin"].includes(f)) || (pos[0] && ["get", "list"].includes(pos[0]))) return allow;
      const key = (pos[0] === "set" || pos[0] === "unset" ? pos[1] : pos[0]) ?? "";
      if (SIGNING_KEYS.test(key) || flags.some((f) => f.startsWith("--unset") || f === "--edit" || f === "-e") && (SIGNING_KEYS.test(key) || !key)) return deny(`git config ${key || "--edit"}: signing and hooks are set by the policy`);
      return allow;
    }
    case "push": {
      if (flags.some((f) => f === "--mirror" || f === "--all")) return deny("push one branch at a time");
      const force = flags.some((f) => f === "--force" || f === "-f" || /^-[a-zA-Z]*f/.test(f) && !f.startsWith("--"));
      const del = flags.some((f) => f === "--delete" || f === "-d");
      const refspecs = pos.slice(1);
      const targets: Array<{ dst: string; del: boolean; plus: boolean }> = [];
      if (!refspecs.length) {
        const b = currentBranch(cwd);
        if (!b) return deny("you're on a detached HEAD: create your task branch first, then push it");
        targets.push({ dst: b, del, plus: false });
      }
      for (const r0 of refspecs) {
        const plus = r0.startsWith("+");
        const r = r0.replace(/^\+/, "");
        const [src, dst0] = r.includes(":") ? r.split(":") as [string, string] : [r, r];
        let dst = (dst0 || src).replace(/^refs\/heads\//, "");
        if (dst === "HEAD") dst = currentBranch(cwd) ?? "HEAD";
        targets.push({ dst, del: del || src === "", plus });
      }
      for (const t of targets) {
        if (t.dst.startsWith("refs/tags/")) continue;
        if (st.protectedBranches.includes(t.dst)) return deny(`${t.dst} is protected: push your own branch and open a PR`);
        if (t.del) continue;
        if (force || t.plus) return deny("force-push is not allowed; use --force-with-lease on your own branch if you rebased");
        const v = branchOk(st, t.dst);
        if (!v.ok) return v;
      }
      return allow;
    }
    case "checkout":
    case "switch":
    case "branch":
    case "worktree": {
      const createFlag = sub === "checkout" ? ["-b", "-B"] : sub === "switch" ? ["-c", "-C", "--create", "--force-create"] : sub === "worktree" ? ["-b", "-B"] : [];
      let name: string | undefined;
      for (let j = 0; j < rest.length; j++) if (createFlag.includes(rest[j]!)) name = rest[j + 1];
      if (sub === "worktree" && pos[0] === "add" && !name) return allow;
      if (sub === "branch") {
        if (flags.some((f) => ["-d", "-D", "--delete", "-m", "-M", "--move", "-c", "-C", "-l", "--list", "-a", "-r", "--show-current", "--contains", "-v", "-vv", "--merged", "--no-merged", "-u", "--set-upstream-to", "--unset-upstream"].includes(f)) || !pos.length) {
          if (flags.some((f) => ["-d", "-D", "--delete"].includes(f)) && pos.some((p) => st.protectedBranches.includes(p))) return deny("don't delete protected branches");
          return allow;
        }
        name = pos[0];
      }
      if (!name) return allow;
      return branchOk(st, name);
    }
    case "rm":
    case "mv":
      for (const p of pos) {
        const rel = repoPath(st, p, cwd);
        if (rel !== undefined) {
          const v = pathRule(st, rel, "change");
          if (!v.ok) return v;
        }
      }
      return allow;
    case "update-ref":
    case "filter-branch":
    case "filter-repo":
    case "replace":
      return deny(`git ${sub} rewrites refs directly; not allowed for agents`);
    default:
      return allow;
  }
}

const GH_SENSITIVE_API = /(rulesets|\/protection|\/collaborators|\/keys|\/hooks|\/actions\/secrets|\/actions\/variables|\/environments|\/branches\/[^/]+\/rename|\/git\/refs|\/merge$|\/pulls\/\d+\/merge|\/actions\/permissions|\/invitations|\/transfer)/;
const GH_SENSITIVE_GQL = /\b(mergePullRequest|enablePullRequestAutoMerge|deleteRef|updateRef|createRef|BranchProtection|Ruleset|updateRepository|deleteRepository|archiveRepository|addDeployKey|createCommitOnBranch)\b/;

export function checkGh(st: GuardState, args: string[]): Verdict {
  const [cmd, sub] = args;
  const rest = args.slice(2);
  const val = (...names: string[]) => {
    for (let j = 0; j < rest.length; j++) {
      const a = rest[j]!;
      for (const n of names) {
        if (a === n) return rest[j + 1];
        if (a.startsWith(`${n}=`)) return a.slice(n.length + 1);
      }
    }
    return undefined;
  };
  if (cmd === "pr" && sub === "merge") {
    if (!st.canMerge) return deny("only the lead merges; tell them it's ready (the board shows the merge queue)");
    if (rest.includes("--admin")) return deny("--admin bypasses branch rules");
    if (rest.includes("--auto")) return deny("--auto would merge later without the board's gates; merge when the board says READY");
    const ref = rest.find((x) => !x.startsWith("-") && !/^(squash|merge|rebase)$/.test(x) && rest[rest.indexOf(x) - 1] !== "--subject" && rest[rest.indexOf(x) - 1] !== "-t" && rest[rest.indexOf(x) - 1] !== "--body" && rest[rest.indexOf(x) - 1] !== "-b" && rest[rest.indexOf(x) - 1] !== "-R" && rest[rest.indexOf(x) - 1] !== "--repo");
    const n = ref ? Number(/(?:pull\/)?(\d+)\/?$/.exec(ref)?.[1]) : NaN;
    if (!Number.isInteger(n)) return deny("name the PR number: gh pr merge <n>");
    const method = rest.includes("--squash") || rest.includes("-s") ? "squash" : rest.includes("--rebase") || rest.includes("-r") ? "rebase" : rest.includes("--merge") || rest.includes("-m") ? "merge" : undefined;
    if (method !== st.mergeMethod) return deny(`merge with --${st.mergeMethod}${st.deleteBranch ? " --delete-branch" : ""} (policy.merge)`);
    if (!st.ready.includes(n)) return deny(`#${n} isn't ready to merge: ${st.waiting[String(n)] ?? "it isn't on the board's merge queue (announce it with whisper_pr_opened)"}`);
    return allow;
  }
  if (cmd === "pr" && sub === "create" && st.base) {
    const base = val("--base", "-B");
    if (base !== st.base) return deny(`open PRs against ${st.base}: gh pr create --base ${st.base} ...`);
    const head = val("--head", "-H");
    if (head) return branchOk(st, head.replace(/^[^:]+:/, ""));
    return allow;
  }
  if (cmd === "api") {
    const all = args.slice(1);
    const method = (() => {
      for (let j = 0; j < all.length; j++) {
        if (all[j] === "-X" || all[j] === "--method") return all[j + 1]?.toUpperCase();
        if (all[j]!.startsWith("--method=")) return all[j]!.slice(9).toUpperCase();
        if (/^-X[A-Za-z]+$/.test(all[j]!)) return all[j]!.slice(2).toUpperCase();
      }
      return all.some((a) => ["-f", "-F", "--field", "--raw-field", "--input"].includes(a) || /^--(raw-)?field=/.test(a)) ? "POST" : "GET";
    })();
    const endpoint = all.find((a, j) => !a.startsWith("-") && !["-X", "--method", "-H", "--header", "-f", "-F", "--field", "--raw-field", "--input", "-q", "--jq", "-t", "--template", "--hostname", "--cache"].includes(all[j - 1] ?? "")) ?? "";
    if (endpoint === "graphql") return GH_SENSITIVE_GQL.test(all.join(" ")) ? deny("that GraphQL mutation changes repo settings, refs or merges: not allowed for agents") : allow;
    if (method !== "GET" && GH_SENSITIVE_API.test(endpoint)) return deny(`gh api ${method} ${endpoint} changes repo settings, refs or merges: not allowed for agents`);
    return allow;
  }
  if (cmd === "repo" && ["edit", "delete", "rename", "archive", "unarchive"].includes(sub ?? "")) return deny(`gh repo ${sub} changes the repository: ask a human`);
  if (cmd === "repo" && sub === "sync" && rest.includes("--force")) return deny("gh repo sync --force rewrites branches");
  if (["secret", "variable", "ssh-key", "gpg-key"].includes(cmd ?? "")) return deny(`gh ${cmd} manages credentials: not allowed for agents`);
  if (cmd === "auth" && sub !== "status") return deny(`gh auth ${sub ?? ""} is for humans`);
  if (cmd === "ruleset" && !["list", "ls", "view", "check"].includes(sub ?? "")) return deny("rulesets are managed by `whisper policy`");
  return allow;
}

// ------------------------------------------------------------------ git hooks

const SECRET_PATTERNS: Array<[string, RegExp]> = [
  ["AWS access key", /\b(AKIA|ASIA)[0-9A-Z]{16}\b/],
  ["GitHub token", /\b(ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36,}\b|\bgithub_pat_[A-Za-z0-9_]{60,}\b/],
  ["Anthropic key", /\bsk-ant-[A-Za-z0-9_-]{20,}/],
  ["OpenAI-style key", /\bsk-(proj-)?[A-Za-z0-9]{32,}\b/],
  ["Slack token", /\bxox[abprs]-[A-Za-z0-9-]{10,}/],
  ["Google API key", /\bAIza[0-9A-Za-z_-]{35}\b/],
  ["Stripe key", /\b(sk|rk)_live_[0-9a-zA-Z]{20,}\b/],
  ["private key", /-----BEGIN ([A-Z ]+ )?PRIVATE KEY-----/],
  ["npm token", /\bnpm_[A-Za-z0-9]{36}\b/],
];

export function scanForSecrets(diff: string): string[] {
  const hits: string[] = [];
  let file = "";
  for (const line of diff.split("\n")) {
    if (line.startsWith("+++ ")) file = line.slice(6);
    else if (line.startsWith("+") && !line.startsWith("+++")) {
      for (const [what, re] of SECRET_PATTERNS) if (re.test(line)) hits.push(`${what} in ${file}`);
    }
  }
  return [...new Set(hits)];
}

const git = (args: string[], cwd: string) => execFileSync("git", args, { cwd, stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024 }).toString();

function chain(st: GuardState, name: string, args: string[], input?: string): number {
  if (!st.chainHooks) return 0;
  const f = join(st.chainHooks, name);
  try {
    accessSync(f, constants.X_OK);
  } catch {
    return 0;
  }
  return spawnSync(f, args, { stdio: [input === undefined ? "inherit" : "pipe", "inherit", "inherit"], input }).status ?? 1;
}

export function gitHook(st: GuardState, name: string, args: string[], cwd: string, stdin = ""): { code: number; message?: string } {
  const fail = (message: string) => ({ code: 1, message: `whisper guardrail (${name}): ${message}` });
  if (name === "pre-commit") {
    const staged = git(["diff", "--cached", "--name-only", "--no-renames", "-z"], cwd).split("\0").filter(Boolean);
    for (const f of staged) {
      const v = pathRule(st, f, "change");
      if (!v.ok) return fail(`${v.reason}. Unstage it: git restore --staged ${f}`);
    }
    if (st.scanSecrets) {
      const hits = scanForSecrets(git(["diff", "--cached", "-U0", "--no-color", "--no-ext-diff"], cwd));
      if (hits.length) return fail(`possible secret: ${hits.join(", ")}. Remove it from the change (and rotate it if it was real)`);
      const gl = spawnSync("gitleaks", ["git", "--pre-commit", "--staged", "--redact", "--no-banner"], { cwd, stdio: "pipe" });
      if (!gl.error && gl.status === 1) return fail(`gitleaks found a secret:\n${gl.stdout.toString()}${gl.stderr.toString()}`);
    }
    return { code: chain(st, name, args) };
  }
  if (name === "commit-msg") {
    const file = resolve(cwd, args[0] ?? ".git/COMMIT_EDITMSG");
    const msg = readFileSync(file, "utf8");
    const subject = msg.split("\n").find((l) => l.trim() && !l.startsWith("#")) ?? "";
    if (st.conventional && !/^(Merge |Revert "|fixup! |squash! |amend! )/.test(subject) && !/^(feat|fix|docs|style|refactor|perf|test|build|ci|chore|revert)(\([\w./-]+\))?!?: \S/.test(subject)) {
      return fail(`commit message "${subject.slice(0, 60)}" isn't a Conventional Commit: use type(scope): summary, with type one of feat, fix, docs, style, refactor, perf, test, build, ci, chore, revert`);
    }
    try {
      git(["interpret-trailers", "--in-place", "--if-exists", "addIfDifferent", "--trailer", `Whisper-Agent: ${st.agent}`, file], cwd);
    } catch {
      /* the trailer is a courtesy */
    }
    return { code: chain(st, name, args) };
  }
  if (name === "pre-push") {
    const zero = /^0+$/;
    for (const line of stdin.split("\n").filter(Boolean)) {
      const [, localSha, remoteRef, remoteSha] = line.split(" ");
      const branch = (remoteRef ?? "").replace(/^refs\/heads\//, "");
      if (!(remoteRef ?? "").startsWith("refs/heads/")) continue;
      if (st.protectedBranches.includes(branch)) return fail(`${branch} is protected: push your own branch and open a PR`);
      if (zero.test(localSha ?? "")) continue;
      const v = branchOk(st, branch);
      if (!v.ok) return fail(v.reason);
      if (st.sign !== "off") {
        const range = zero.test(remoteSha ?? "") ? [localSha!, "--not", `--remotes=${args[0] ?? "origin"}`] : [`${remoteSha}..${localSha}`];
        for (const c of git(["rev-list", ...range], cwd).split("\n").filter(Boolean)) {
          const s = git(["log", "-1", "--format=%G?", c], cwd).trim();
          if (s === "N" || s === "B") return fail(`commit ${c.slice(0, 9)} is ${s === "N" ? "not signed" : "badly signed"}. Re-create it with signing on (git rebase --exec 'git commit --amend --no-edit -S' ${zero.test(remoteSha ?? "") ? "<base>" : remoteSha!.slice(0, 9)})`);
        }
      }
    }
    return { code: chain(st, name, args, stdin) };
  }
  return { code: chain(st, name, args, stdin || undefined) };
}

// ------------------------------------------------------------------ entry

export function loadState(file: string): GuardState {
  const st = JSON.parse(readFileSync(file, "utf8")) as GuardState;
  if (st.v !== 1 || !st.worktree) throw new Error("bad guard state");
  return st;
}

async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) return "";
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString();
}

async function main(argv: string[]) {
  const [mode, ...rest] = argv;
  if (mode === "hook") {
    const input = await readStdin();
    let st: GuardState;
    try {
      st = loadState(rest[0] ?? "");
    } catch (e) {
      process.stderr.write(`whisper guardrail: can't read the guard state (${(e as Error).message}); every tool call is blocked until \`whisper up\` restarts this agent.\n`);
      process.exit(2);
    }
    let call: { tool_name?: string; tool_input?: Record<string, unknown>; cwd?: string };
    try {
      call = JSON.parse(input || "{}");
    } catch {
      process.exit(0);
    }
    const v = checkTool(st, call.tool_name ?? "", call.tool_input ?? {}, call.cwd && existsSync(call.cwd) ? call.cwd : st.worktree);
    if (!v.ok) {
      process.stderr.write(`Blocked by the team's guardrails: ${v.reason}. Don't try to work around this; follow the rule or ask in the group.\n`);
      process.exit(2);
    }
    process.exit(0);
  }
  if (mode === "git-hook") {
    const [name, stateFile, ...args] = rest;
    let st: GuardState;
    try {
      st = loadState(stateFile ?? "");
    } catch (e) {
      process.stderr.write(`whisper guardrail: can't read the guard state (${(e as Error).message})\n`);
      process.exit(1);
    }
    const stdin = name === "pre-push" ? await readStdin() : "";
    const r = gitHook(st, name ?? "", args, process.cwd(), stdin);
    if (r.message) process.stderr.write(`${r.message}\n`);
    process.exit(r.code);
  }
  process.stderr.write("usage: guard.js hook <state.json> | guard.js git-hook <name> <state.json> [args]\n");
  process.exit(64);
}

if (process.argv[1] && /guard\.[jt]s$/.test(process.argv[1])) void main(process.argv.slice(2));
