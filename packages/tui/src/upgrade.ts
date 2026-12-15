import { spawn } from "node:child_process";

/** What a git checkout of Whisper has waiting upstream. */
export interface UpdateInfo {
  /** Commits on the upstream branch that this checkout doesn't have. */
  behind: number;
  /** Local commits not upstream (an upgrade refuses to run when > 0). */
  ahead: number;
  /** Tracked files with local changes (an upgrade refuses to run when > 0). */
  dirty: number;
  branch: string;
  upstream: string;
  /** Subject lines of the incoming commits, newest first (at most 5). */
  incoming: string[];
}

type Line = (text: string) => void;

function run(cmd: string, args: string[], cwd: string, onLine?: Line): Promise<string> {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { cwd, env: { ...process.env, FORCE_COLOR: "0" }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let tail = "";
    const feed = (b: Buffer) => {
      const s = b.toString();
      out += s;
      tail = (tail + s).slice(-4000);
      if (onLine) for (const l of s.split(/\r?\n/)) if (l.trim()) onLine(l);
    };
    p.stdout.on("data", feed);
    p.stderr.on("data", feed);
    p.on("error", (e) => reject(new Error(`${cmd}: ${e.message}`)));
    p.on("close", (code) => (code === 0 ? resolve(out.trim()) : reject(new Error(`${cmd} ${args.join(" ")} failed (exit ${code})\n${tail.trim()}`))));
  });
}
const git = (dir: string, ...args: string[]) => run("git", ["-C", dir, ...args], dir);

/** Fetches and compares with upstream. Undefined when `dir` isn't a git checkout with an upstream branch. */
export async function checkForUpdate(dir: string): Promise<UpdateInfo | undefined> {
  try {
    const branch = await git(dir, "rev-parse", "--abbrev-ref", "HEAD");
    const upstream = await git(dir, "rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}");
    await git(dir, "fetch", "--quiet", upstream.split("/")[0] ?? "origin");
    const [behind, ahead] = (await git(dir, "rev-list", "--left-right", "--count", "@{u}...HEAD")).split(/\s+/).map(Number);
    const dirty = (await git(dir, "status", "--porcelain", "--untracked-files=no")).split("\n").filter(Boolean).length;
    const incoming = behind ? (await git(dir, "log", "--format=%s", "-5", "HEAD..@{u}")).split("\n").filter(Boolean) : [];
    return { behind: behind ?? 0, ahead: ahead ?? 0, dirty, branch, upstream, incoming };
  } catch {
    return undefined;
  }
}

/**
 * Fast-forwards the checkout to upstream, installs and builds. If anything fails after the pull, the
 * checkout is put back where it was and rebuilt, so the next start still works. Throws with the reason.
 */
export type Step = [cmd: string, args: string[]];
export const DEFAULT_STEPS: Step[] = [
  ["pnpm", ["install", "--frozen-lockfile", "--reporter=append-only"]],
  ["pnpm", ["build"]],
];

export async function applyUpdate(dir: string, onLine: Line, steps: Step[] = DEFAULT_STEPS): Promise<{ from: string; to: string }> {
  const info = await checkForUpdate(dir);
  if (!info) throw new Error(`${dir} is not a git checkout with an upstream branch; update it the way you installed it.`);
  if (info.dirty) throw new Error(`${info.dirty} tracked file(s) have local changes in ${dir}. Commit or stash them, then /upgrade again.`);
  if (info.ahead) throw new Error(`${info.branch} has ${info.ahead} local commit(s) not on ${info.upstream}. Push or rebase them, then /upgrade again.`);
  const from = await git(dir, "rev-parse", "--short", "HEAD");
  if (!info.behind) return { from, to: from };
  onLine(`git: fast-forwarding ${info.branch} by ${info.behind} commit(s)`);
  await run("git", ["-C", dir, "merge", "--ff-only", "--quiet", "@{u}"], dir, onLine);
  const to = await git(dir, "rev-parse", "--short", "HEAD");
  try {
    for (const [cmd, args] of steps) {
      onLine(`${cmd} ${args[0] ?? ""}`);
      await run(cmd, args, dir, onLine);
    }
  } catch (e) {
    onLine(`failed; rolling back to ${from}`);
    await run("git", ["-C", dir, "reset", "--keep", from], dir, onLine).catch(() => {});
    for (const [cmd, args] of steps) await run(cmd, args, dir).catch(() => {});
    throw e;
  }
  return { from, to };
}
