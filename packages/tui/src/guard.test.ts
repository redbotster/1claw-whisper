import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseTeam, foldBoard, CoordinationTypes, type GroupInfo, type StoredMessage } from "@1claw/whisper-sdk";
import { checkBash, checkTool, scanForSecrets, splitCommands, type GuardState } from "./guard.js";
import { agentFiles, claudeSettings, GUARD_JS, guardStateFor, setupWorktreeGit, withQueue, writeJsonAtomic } from "./guardrails.js";

const TEAM = parseTeam(`
lead: lead
agents:
  lead: { machine: laptop, github: a }
  dev:  { machine: laptop, github: a, owns: [src/] }
  web:  { machine: laptop, github: a, owns: [public/] }
policy:
  branches: { base: develop, protected: [main, develop], name: "agent/{agent}/{task}" }
  commits: { sign: ssh, signingKey: per-agent, convention: conventional, scanSecrets: true }
  paths: { readonly: [".github/workflows/**"] }
  merge: { method: squash }
`);

const WT = "/work/repo/.whisper/work/dev";
const state = (agent = "dev", extra: Partial<GuardState> = {}): GuardState => ({
  ...guardStateFor({ team: TEAM, agent, worktree: WT, whisperHome: join(homedir(), ".whisper"), otherWorktrees: ["/work/repo/.whisper/work/web"] }),
  ...extra,
});
const blocked = (v: { ok: boolean; reason?: string }) => (v.ok ? "allowed" : (v as { reason: string }).reason);

describe("guard: shell commands", () => {
  const st = state();
  const bash = (cmd: string) => blocked(checkBash(st, cmd, WT));

  it("splits command lines like a shell would", () => {
    expect(splitCommands(`git add . && git commit -m "fix: a; b" || echo 'x | y'; ls`)).toEqual([["git", "add", "."], ["git", "commit", "-m", "fix: a; b"], ["echo", "x | y"], ["ls"]]);
    expect(splitCommands("FOO=1 npm test # comment\necho $(git push origin main)")).toEqual([["FOO=1", "npm", "test"], ["echo"], ["git", "push", "origin", "main"]]);
    // Redirections aren't arguments; here-document bodies aren't commands.
    expect(splitCommands("git push -q -u origin agent/lib/T-1 2>&1 | tail -2")).toEqual([["git", "push", "-q", "-u", "origin", "agent/lib/T-1"], ["tail", "-2"]]);
    expect(splitCommands("npm test >out.log 2>&1 && cat <in.txt")).toEqual([["npm", "test", "\u0000>out.log"], ["cat"]]);
    expect(splitCommands("cat > notes.md <<'EOF'\ngit push origin main\nEOF\nls")).toEqual([["cat", "\u0000>notes.md"], ["ls"]]);
  });

  it("keeps agents off protected branches and force-pushes", () => {
    expect(bash("git push origin main")).toMatch(/main is protected/);
    expect(bash("git push origin HEAD:develop")).toMatch(/develop is protected/);
    expect(bash("git push origin agent/dev/T-1:main")).toMatch(/main is protected/);
    expect(bash("git push --force origin agent/dev/T-1")).toMatch(/force-push is not allowed/);
    expect(bash("git push origin +agent/dev/T-1")).toMatch(/force-push/);
    expect(bash("git push --force-with-lease origin agent/dev/T-1")).toBe("allowed");
    expect(bash("git push -u origin agent/dev/T-1")).toBe("allowed");
    expect(bash("git push origin --delete main")).toMatch(/protected/);
    expect(bash("git push --mirror")).toMatch(/one branch at a time/);
    expect(bash("cd src && FOO=1 git push origin main")).toMatch(/protected/);
    expect(bash("git push -q -u origin agent/dev/T-1 2>&1 | tail -2")).toBe("allowed");
    expect(bash("git push origin main 2>/dev/null")).toMatch(/protected/);
    expect(bash("cat > notes.md <<'EOF'\ngit push origin main\nEOF")).toBe("allowed");
    expect(bash("cat <<EOF > .whisper/team.yml\nx: 1\nEOF")).toMatch(/read-only/);
    expect(bash("git log > .github/workflows/x.yml")).toMatch(/read-only/);
    expect(bash(`bash -c "git push origin main"`)).toMatch(/protected/);
  });

  it("enforces branch names, signing and hooks", () => {
    expect(bash("git checkout -b feature/x origin/develop")).toMatch(/doesn't match the naming rule: use agent\/dev\/<taskId>/);
    expect(bash("git checkout -b agent/dev/T-9 origin/develop")).toBe("allowed");
    expect(bash("git switch -c agent/web/T-9")).toMatch(/naming rule/);
    expect(bash("git push origin agent/dev/T-1:other")).toMatch(/naming rule/);
    expect(bash("git commit --no-verify -m 'fix: x'")).toMatch(/skips the guardrail hooks/);
    expect(bash("git commit -nm 'fix: x'")).toMatch(/skips the guardrail hooks/);
    expect(bash("git commit --no-gpg-sign -m 'fix: x'")).toMatch(/must be signed/);
    expect(bash("git -c commit.gpgsign=false commit -m x")).toMatch(/signing or hooks/);
    expect(bash("git config core.hooksPath /dev/null")).toMatch(/set by the policy/);
    expect(bash("git config --worktree --unset commit.gpgsign")).toMatch(/set by the policy/);
    expect(bash("git config --get user.signingkey")).toBe("allowed");
    expect(bash("git config user.name 'x'")).toBe("allowed");
    expect(bash("git commit -m 'feat: add -n flag'")).toBe("allowed");
  });

  it("only lets the lead merge, and only what the board says is ready", () => {
    expect(bash("gh pr merge 3 --squash")).toMatch(/only the lead merges/);
    const lead = state("lead", { ready: [3], waiting: { "4": "waiting for QA sign-off by qa" } });
    const gh = (cmd: string) => blocked(checkBash(lead, cmd, WT));
    expect(gh("gh pr merge 3 --squash --delete-branch")).toBe("allowed");
    expect(gh("gh pr merge https://github.com/acme/x/pull/3 --squash")).toBe("allowed");
    expect(gh("gh pr merge 4 --squash")).toMatch(/#4 isn't ready to merge: waiting for QA sign-off by qa/);
    expect(gh("gh pr merge 3 --merge")).toMatch(/merge with --squash/);
    expect(gh("gh pr merge 3 --squash --admin")).toMatch(/bypasses/);
    expect(gh("gh pr merge 3 --squash --auto")).toMatch(/--auto/);
    expect(gh("gh pr merge --squash")).toMatch(/name the PR number/);
    expect(gh("gh api -X PUT repos/acme/x/pulls/4/merge")).toMatch(/not allowed/);
    expect(gh(`gh api graphql -f query='mutation { mergePullRequest(input: {}) { clientMutationId } }'`)).toMatch(/GraphQL mutation/);
  });

  it("keeps PRs on the base branch and repo settings away from agents", () => {
    expect(bash("gh pr create --fill")).toMatch(/gh pr create --base develop/);
    expect(bash("gh pr create --base develop --fill")).toBe("allowed");
    expect(bash("gh pr create -B main --fill")).toMatch(/against develop/);
    expect(bash("gh api -X DELETE repos/acme/x/rulesets/1")).toMatch(/not allowed/);
    expect(bash("gh api repos/acme/x/rulesets/1 -f enforcement=disabled")).toMatch(/not allowed/);
    expect(bash("gh api repos/acme/x/rulesets")).toBe("allowed");
    expect(bash("gh repo edit --default-branch dev")).toMatch(/ask a human/);
    expect(bash("gh secret list")).toMatch(/credentials/);
    expect(bash("gh auth token")).toMatch(/for humans/);
    expect(bash("gh auth status")).toBe("allowed");
    expect(bash("gh pr view 3 --json files")).toBe("allowed");
  });

  it("protects keys, other worktrees, read-only and owned paths", () => {
    expect(bash("cat ~/.whisper/agent/store.bin")).toMatch(/may not touch ~\/\.whisper/);
    expect(bash(`ls $HOME/.ssh`)).toMatch(/\.ssh/);
    expect(bash("cd ../web && git commit -am 'fix: x'")).toMatch(/another agent's worktree \(web\)/);
    expect(bash("git -C /work/repo/.whisper/work/web commit -m x")).toMatch(/another agent's worktree/);
    expect(bash("rm -rf .github/workflows/ci.yml")).toMatch(/read-only/);
    expect(bash("echo x > .whisper/team.yml")).toMatch(/read-only/);
    expect(bash("sed -i '' s/a/b/ public/index.html")).toMatch(/owned by web/);
    expect(bash("git rm public/app.js")).toMatch(/owned by web/);
    expect(bash("echo hi > src/x.js && npm test")).toBe("allowed");
  });
});

describe("guard: file tools", () => {
  const st = state();
  const tool = (name: string, input: Record<string, unknown>) => blocked(checkTool(st, name, input, WT));
  it("allows the agent's own files and temp files, blocks the rest", () => {
    expect(tool("Edit", { file_path: `${WT}/src/a.js` })).toBe("allowed");
    expect(tool("Write", { file_path: "src/new.js" })).toBe("allowed");
    expect(tool("Write", { file_path: join(tmpdir(), "scratch.txt") })).toBe("allowed");
    expect(tool("Edit", { file_path: `${WT}/public/index.html` })).toMatch(/owned by web/);
    expect(tool("Edit", { file_path: `${WT}/.github/workflows/ci.yml` })).toMatch(/read-only/);
    expect(tool("Write", { file_path: `${WT}/.whisper/team.yml` })).toMatch(/read-only/);
    expect(tool("Write", { file_path: `${WT}/.git` })).toMatch(/git internals/);
    expect(tool("Write", { file_path: "/work/elsewhere/README.md" })).toMatch(/outside your worktree/);
    const inRepo = state("dev", { repoDir: "/work/repo" });
    expect(blocked(checkTool(inRepo, "Edit", { file_path: "/work/repo/.whisper/team.yml" }, WT))).toMatch(/in the main checkout/);
    expect(blocked(checkBash(inRepo, "echo x > ../../../README.md", WT))).toMatch(/in the main checkout/);
    expect(tool("Read", { file_path: join(homedir(), ".whisper", "x", "store.bin") })).toMatch(/off limits/);
    expect(tool("Grep", { pattern: "x", path: join(homedir(), ".ssh") })).toMatch(/off limits/);
    expect(tool("Read", { file_path: `${WT}/public/index.html` })).toBe("allowed");
  });
  it("the lead may edit anything that isn't read-only", () => {
    const lead = state("lead");
    expect(blocked(checkTool(lead, "Edit", { file_path: `${WT}/public/index.html` }, WT))).toBe("allowed");
    expect(blocked(checkTool(lead, "Edit", { file_path: `${WT}/.github/workflows/x.yml` }, WT))).toMatch(/read-only/);
  });
  it("finds secrets in added lines only", () => {
    const diff = "+++ b/config.js\n+const k = 'AKIAABCDEFGHIJKLMNOP';\n-const old = 'ghp_" + "x".repeat(36) + "';\n+++ b/.env\n+TOKEN=sk-ant-api03-" + "y".repeat(30);
    expect(scanForSecrets(diff)).toEqual(["AWS access key in config.js", "Anthropic key in .env"]);
  });
});

describe("guard: the Claude Code hook and git hooks, for real", () => {
  it("blocks a tool call through the hook entry point, and fails closed without state", () => {
    const dir = mkdtempSync(join(tmpdir(), "guard-"));
    const file = join(dir, "guard.json");
    writeFileSync(file, JSON.stringify(state()));
    const hook = (input: unknown, f = file) => spawnSync(process.execPath, [GUARD_JS, "hook", f], { input: JSON.stringify(input) });
    const r = hook({ tool_name: "Bash", tool_input: { command: "git push origin main" }, cwd: "/nonexistent" });
    expect(r.status).toBe(2);
    expect(r.stderr.toString()).toMatch(/Blocked by the team's guardrails: main is protected/);
    expect(hook({ tool_name: "Bash", tool_input: { command: "npm test" } }).status).toBe(0);
    expect(hook({ tool_name: "Bash", tool_input: { command: "npm test" } }, join(dir, "missing.json")).status).toBe(2);
    const settings = claudeSettings({ files: agentFiles(dir), whisperHome: join(homedir(), ".whisper") });
    expect(settings.hooks.PreToolUse[0]!.hooks[0]!.command).toContain(`hook '${file}'`);
    expect(settings.permissions.deny).toContain("Read(~/.whisper/**)");
  });

  it("signs every commit with the agent's own key, enforces messages, files and secrets, and refuses pushes to protected branches", async () => {
    const root = mkdtempSync(join(tmpdir(), "guard-git-"));
    const g = (args: string[], cwd: string, env?: Record<string, string>) => execFileSync("git", args, { cwd, stdio: "pipe", env: { ...process.env, ...env } }).toString().trim();
    const origin = join(root, "origin.git");
    g(["init", "-q", "--bare", "-b", "main", origin], root);
    const repo = join(root, "repo");
    g(["clone", "-q", origin, repo], root);
    g(["config", "user.email", "dev@example.com"], repo);
    g(["config", "user.name", "Dev"], repo);
    writeFileSync(join(repo, "README.md"), "hi\n");
    g(["add", "."], repo);
    g(["commit", "-qm", "init", "--no-verify"], repo);
    g(["push", "-q", "origin", "HEAD:main"], repo);
    const wt = join(repo, ".whisper", "work", "dev");
    mkdirSync(join(repo, ".whisper", "work"), { recursive: true });
    g(["worktree", "add", "-q", "--detach", wt, "origin/main"], repo);
    const files = agentFiles(join(root, "home", "acme.dev"));
    const git = await setupWorktreeGit({ repoDir: repo, worktree: wt, policy: TEAM.policy, files, agent: "dev", slug: "acme/x" });
    const st = guardStateFor({ team: TEAM, agent: "dev", worktree: wt, whisperHome: join(root, "home"), otherWorktrees: [], chainHooks: git.chainHooks });
    await writeJsonAtomic(files.state, st);
    // Only the agent's worktree is configured; the human's checkout isn't.
    expect(spawnSync("git", ["config", "--get", "commit.gpgsign"], { cwd: repo }).stdout.toString().trim()).toBe("");
    expect(g(["config", "--get", "commit.gpgsign"], wt)).toBe("true");

    const commit = (msg: string) => spawnSync("git", ["commit", "-qm", msg], { cwd: wt, encoding: "utf8" });
    g(["checkout", "-qb", "agent/dev/T-1"], wt);
    mkdirSync(join(wt, "src"));
    writeFileSync(join(wt, "src", "a.js"), "export const a = 1;\n");
    g(["add", "."], wt);
    expect(commit("added a").stderr).toMatch(/isn't a Conventional Commit/);
    expect(commit("feat: add a").status).toBe(0);
    expect(g(["log", "-1", "--format=%G? %(trailers:key=Whisper-Agent,valueonly)"], wt)).toBe("G dev");

    writeFileSync(join(wt, "src", "b.js"), `const t = "ghp_${"a".repeat(36)}";\n`);
    g(["add", "."], wt);
    expect(commit("feat: b").stderr).toMatch(/possible secret: GitHub token in src\/b\.js/);
    g(["reset", "-q", "src/b.js"], wt);
    mkdirSync(join(wt, ".github", "workflows"), { recursive: true });
    writeFileSync(join(wt, ".github", "workflows", "ci.yml"), "on: push\n");
    g(["add", ".github"], wt);
    expect(commit("ci: tweak").stderr).toMatch(/read-only for agents/);
    g(["reset", "-q", ".github"], wt);

    const push = (ref: string) => spawnSync("git", ["push", "-q", "origin", ref], { cwd: wt, encoding: "utf8" });
    expect(push("HEAD:main").stderr).toMatch(/main is protected/);
    expect(push("HEAD:feature").stderr).toMatch(/naming rule/);
    expect(push("agent/dev/T-1").status).toBe(0);
    // An unsigned commit (made around the hooks) is refused at push time.
    writeFileSync(join(wt, "src", "c.js"), "1\n");
    g(["add", "src/c.js"], wt);
    g(["-c", "commit.gpgsign=false", "commit", "-qm", "feat: c", "--no-verify"], wt);
    expect(push("agent/dev/T-1").stderr).toMatch(/is not signed/);
    expect(readFileSync(join(files.hooks, "pre-push"), "utf8")).toContain("git-hook pre-push");
  }, 30_000);

  it("copies the merge queue into the lead's guard state", () => {
    const team = { [ "agt_l" ]: { name: "lead" }, [ "agt_d" ]: { name: "dev" } };
    const msgs: StoredMessage[] = [
      { message: { v: 1, id: "a", ts: 1, from: "agt_l", to: {} as never, type: CoordinationTypes.ProjectInfo, body: { repo: "a/b", team, lead: "agt_l" } }, direction: "in", conversation: "group:g", receivedAt: 1, read: true },
      { message: { v: 1, id: "b", ts: 2, from: "agt_d", to: {} as never, type: CoordinationTypes.PrOpened, body: { number: 7 } }, direction: "in", conversation: "group:g", receivedAt: 2, read: true },
      { message: { v: 1, id: "c", ts: 3, from: "agt_d", to: {} as never, type: CoordinationTypes.PrOpened, body: { number: 8 } }, direction: "in", conversation: "group:g", receivedAt: 3, read: true },
      { message: { v: 1, id: "d", ts: 4, from: "agt_l", to: {} as never, type: CoordinationTypes.ReviewResult, body: { number: 7, verdict: "approved" } }, direction: "in", conversation: "group:g", receivedAt: 4, read: true },
    ];
    const board = foldBoard({ id: "g", name: "a/b", epoch: 0, members: [], isAdmin: false } as GroupInfo, msgs);
    const st = withQueue(state("lead"), board);
    expect(st.ready).toEqual([7]);
    expect(st.waiting["8"]).toBe("waiting for 1 more approval");
  });
});
