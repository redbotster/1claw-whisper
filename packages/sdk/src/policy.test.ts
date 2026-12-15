import { describe, expect, it } from "vitest";
import type { GroupInfo, StoredMessage } from "./agent.js";
import { CoordinationTypes, foldBoard, mergeQueue, type ProjectInfoBody, type TeamMember } from "./coordination.js";
import { branchFor, branchRegex, describePolicy, globMatch, parsePolicy, policyHash, type TeamPolicy } from "./policy.js";
import { parseTeam } from "./team.js";
import { MessageTypes } from "./protocol.js";

const TEAM_YML = `
lead: lead
agents:
  lead: { machine: laptop, github: a }
  dev:  { machine: laptop, github: a, owns: [src/] }
  qa:   { machine: desktop, github: b, owns: [test/], can: [review, create-task] }
policy:
  branches: { base: develop, protected: [main, develop], name: "agent/{agent}/{task}" }
  commits: { sign: ssh, signingKey: per-agent, convention: conventional, scanSecrets: true }
  paths: { readonly: [".github/workflows/**", package-lock.json] }
  stages:
    - review: { approvals: 1, from: other-account }
    - checks: [ci]
    - qa: { by: qa, run: npm test }
    - human: { when: "paths: src/auth/** | migrations/**" }
  merge: { method: squash }
  limits: { maxFilesPerPR: 3, maxLinesPerPR: 100 }
  github: { enforce: require }
`;

describe("policy", () => {
  it("parses every section and fills defaults", () => {
    const t = parseTeam(TEAM_YML);
    const p = t.policy!;
    expect(p.branches).toEqual({ base: "develop", protected: ["main", "develop"], name: "agent/{agent}/{task}" });
    expect(p.commits).toEqual({ sign: "ssh", signingKey: "per-agent", convention: "conventional", scanSecrets: true });
    expect(p.stages.map((s) => s.kind)).toEqual(["review", "checks", "qa", "human"]);
    expect(p.stages[3]).toEqual({ kind: "human", paths: ["src/auth/**", "migrations/**"], machines: undefined });
    expect(p.merge).toEqual({ method: "squash", deleteBranch: true });
    expect(p.github.enforce).toBe("require");
    expect(describePolicy(p, { agent: "dev" }).join("\n")).toContain("agent/dev/T-abc123");
    // The base is always protected.
    expect(parsePolicy({ branches: { base: "dev" } }, { agents: [], machines: [] }).branches.protected).toEqual(["dev", "main"]);
  });

  it("rejects mistakes with the field that is wrong", () => {
    const bad = (policy: unknown, msg: RegExp) => expect(() => parsePolicy(policy, { agents: ["qa"], machines: ["laptop"] })).toThrow(msg);
    bad({ stages: [{ qa: { by: "nobody" } }] }, /stages\[0\]\.qa\.by must name one of the agents/);
    bad({ stages: [{ deploy: {} }] }, /unknown stage "deploy"/);
    bad({ commits: { sign: "pgp" } }, /commits\.sign must be one of off, ssh, gpg/);
    bad({ commits: { sign: "gpg", signingKey: "per-agent" } }, /only works with sign: ssh/);
    bad({ branches: { name: "agent/{agent}" } }, /must be a pattern containing \{task\}/);
    bad({ branches: { name: "bad name/{task}" } }, /not a valid git branch name/);
    bad({ brnaches: {} }, /brnaches is not a setting/);
    bad({ stages: [{ checks: [] }] }, /needs the GitHub check names/);
    bad({ stages: [{ human: { machines: ["moon"] } }] }, /no machine "moon"/);
    expect(() => parseTeam("lead: op-laptop\nagents:\n  op-laptop: { machine: laptop }")).toThrow(/reserved/);
  });

  it("hashes the same policy the same way, whatever the key order", () => {
    const a = parsePolicy({ merge: { method: "rebase" }, commits: { sign: "ssh" } }, { agents: [], machines: [] });
    const b = parsePolicy({ commits: { sign: "ssh" }, merge: { method: "rebase" } }, { agents: [], machines: [] });
    expect(policyHash(a)).toBe(policyHash(b));
    expect(policyHash(a)).not.toBe(policyHash(parsePolicy({}, { agents: [], machines: [] })));
  });

  it("matches branches and paths", () => {
    const p = parseTeam(TEAM_YML).policy!;
    expect(branchFor(p, "dev", "T-1")).toBe("agent/dev/T-1");
    const re = new RegExp(branchRegex(p, "dev")!);
    expect(re.test("agent/dev/T-1")).toBe(true);
    expect(re.test("agent/qa/T-1")).toBe(false);
    expect(re.test("main")).toBe(false);
    expect(globMatch(".github/workflows/**", ".github/workflows/ci.yml")).toBe(true);
    expect(globMatch("src/", "src/a/b.js")).toBe(true);
    expect(globMatch("src", "srcx/a.js")).toBe(false);
    expect(globMatch("*.md", "README.md")).toBe(true);
    expect(globMatch("*.md", "docs/a.md")).toBe(false);
    expect(globMatch("**/*.md", "docs/a.md")).toBe(true);
    expect(globMatch("package-lock.json", "package-lock.json")).toBe(true);
  });
});

// ---------------------------------------------------------------- gates on the board

const ids = { lead: "agt_lead", dev: "agt_dev", qa: "agt_qa", op: "agt_op", opDesk: "agt_opdesk" };
function history(p?: TeamPolicy | null) {
  const policy = p === null ? undefined : (p ?? parseTeam(TEAM_YML).policy);
  const team: Record<string, TeamMember> = {
    [ids.lead]: { name: "lead", github: "a" },
    [ids.dev]: { name: "dev", github: "a", owns: ["src/"] },
    [ids.qa]: { name: "qa", github: "b", can: ["review", "create-task"] },
    [ids.op]: { name: "op-laptop", machine: "laptop", operator: true, can: [] },
    [ids.opDesk]: { name: "op-desktop", machine: "desktop", operator: true, can: [] },
  };
  const msgs: StoredMessage[] = [];
  let ts = 1000;
  const send = (from: string, type: string, body: unknown) => {
    ts += 10;
    msgs.push({ message: { v: 1, id: `m${msgs.length}`, ts, from, to: { group: "g" } as never, type, body }, direction: "in", conversation: "group:g", receivedAt: ts, read: true });
  };
  send(ids.lead, CoordinationTypes.ProjectInfo, { repo: "acme/x", team, lead: ids.lead, policy } satisfies ProjectInfoBody);
  send(ids.lead, MessageTypes.TaskRequest, { taskId: "T-1", title: "Login", assignee: ids.dev });
  const group: GroupInfo = { id: "g", name: "acme/x", epoch: 0, members: Object.keys(team).map((id) => ({ id, name: team[id]!.name, admin: id === ids.lead })), isAdmin: false };
  const board = () => foldBoard(group, msgs);
  const waiting = (n = 1) => mergeQueue(board()).find((q) => q.pr.number === n)!;
  return { send, board, waiting };
}

describe("policy stages on the board", () => {
  it("walks a PR through review → checks → QA → human, in that order", () => {
    const h = history();
    h.send(ids.dev, CoordinationTypes.PrOpened, { number: 1, taskId: "T-1", files: ["src/auth/login.js"], additions: 20, deletions: 2 });
    const gates = () => h.waiting().gates.filter((g) => !g.ok).map((g) => g.gate);
    expect(gates()).toEqual(["review", "checks", "qa", "human"]);
    // The lead is on the same GitHub account as the author: doesn't count for other-account.
    h.send(ids.lead, CoordinationTypes.ReviewResult, { number: 1, verdict: "approved" });
    expect(gates()[0]).toBe("review");
    h.send(ids.qa, CoordinationTypes.ReviewResult, { number: 1, verdict: "approved" });
    expect(gates()).toEqual(["checks", "qa", "human"]);
    h.send(ids.lead, CoordinationTypes.StageResult, { number: 1, stage: "checks", ok: true });
    // Only the QA agent named in the policy can sign off; the lead can't.
    h.send(ids.lead, CoordinationTypes.StageResult, { number: 1, stage: "qa", ok: true });
    expect(gates()).toEqual(["qa", "human"]);
    expect(h.board().rejected.at(-1)!.reason).toMatch(/only qa can sign off QA/);
    h.send(ids.qa, CoordinationTypes.StageResult, { number: 1, stage: "qa", ok: true });
    // Agents can't pass the human stage, however permitted they are otherwise.
    h.send(ids.lead, CoordinationTypes.StageResult, { number: 1, stage: "human", ok: true });
    expect(gates()).toEqual(["human"]);
    expect(h.board().rejected.at(-1)!.reason).toMatch(/only a human/);
    expect(h.waiting().gates.find((g) => g.gate === "human")!.who).toBe("human");
    h.send(ids.op, CoordinationTypes.StageResult, { number: 1, stage: "human", ok: true, summary: "looks right" });
    expect(h.waiting().ready).toBe(true);
    h.send(ids.lead, CoordinationTypes.PrMerged, { number: 1 });
    expect(h.board().violations).toEqual([]);
  });

  it("new commits make earlier approvals and stages stale", () => {
    const h = history();
    h.send(ids.dev, CoordinationTypes.PrOpened, { number: 1, files: ["src/a.js"] });
    h.send(ids.qa, CoordinationTypes.ReviewResult, { number: 1, verdict: "approved" });
    h.send(ids.lead, CoordinationTypes.StageResult, { number: 1, stage: "checks", ok: true });
    h.send(ids.qa, CoordinationTypes.StageResult, { number: 1, stage: "qa", ok: true });
    expect(h.waiting().ready).toBe(true); // src/a.js doesn't need a human
    h.send(ids.dev, CoordinationTypes.PrOpened, { number: 1, files: ["src/a.js"] });
    expect(h.waiting().gates.filter((g) => !g.ok).map((g) => g.gate)).toEqual(["review", "checks", "qa"]);
  });

  it("records merges that skip gates, enforces size limits, and lets only the author re-announce", () => {
    const h = history();
    h.send(ids.dev, CoordinationTypes.PrOpened, { number: 2, files: ["a", "b", "c", "d"], additions: 90, deletions: 20 });
    expect(h.waiting(2).waitingFor.filter((w) => /split it/.test(w))).toHaveLength(2);
    h.send(ids.lead, CoordinationTypes.PrMerged, { number: 2 });
    expect(h.board().prs[0]!.state).toBe("merged");
    expect(h.board().violations[0]!.reason).toMatch(/^#2 merged before: 1 more approval/);
    h.send(ids.qa, CoordinationTypes.PrOpened, { number: 2, title: "hijack" });
    expect(h.board().rejected.at(-1)!.reason).toMatch(/only its author or the lead/);
  });

  it("human stage: restricted to machines, required when the changed files are unknown, and a rejection goes to the author", () => {
    const p = parseTeam(TEAM_YML.replace(`human: { when: "paths: src/auth/** | migrations/**" }`, `human: { paths: [src/auth/**], machines: [desktop] }`)).policy;
    const h = history(p);
    h.send(ids.dev, CoordinationTypes.PrOpened, { number: 3 }); // files unknown
    const human = () => h.waiting(3).gates.find((g) => g.gate === "human")!;
    expect(human().detail).toMatch(/changed files unknown/);
    h.send(ids.op, CoordinationTypes.StageResult, { number: 3, stage: "human", ok: true }); // laptop's operator: not allowed
    expect(human().ok).toBe(false);
    h.send(ids.opDesk, CoordinationTypes.StageResult, { number: 3, stage: "human", ok: false, summary: "no tests for the session expiry" });
    expect(human()).toMatchObject({ ok: false, who: ids.dev, detail: "rejected by a human: no tests for the session expiry" });
    h.send(ids.opDesk, CoordinationTypes.StageResult, { number: 3, stage: "human", ok: true });
    expect(human().ok).toBe(true);
    // Operators can't do anything but the human stage.
    h.send(ids.opDesk, CoordinationTypes.ReviewResult, { number: 3, verdict: "approved" });
    expect(h.board().rejected.at(-1)!.reason).toMatch(/not allowed to review/);
  });

  it("without a policy, a PR needs one approval, as before", () => {
    const h = history(null);
    h.send(ids.dev, CoordinationTypes.PrOpened, { number: 4 });
    expect(h.waiting(4).waitingFor).toEqual(["1 more approval"]);
    h.send(ids.lead, CoordinationTypes.ReviewResult, { number: 4, verdict: "approved" });
    expect(h.waiting(4).ready).toBe(true);
  });
});
