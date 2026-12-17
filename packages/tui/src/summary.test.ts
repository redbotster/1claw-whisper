import { describe, expect, it } from "vitest";
import type { Board } from "@1claw/whisper-sdk";
import { runStart, runSummary } from "./summary.js";

const H = 3600_000;
const T0 = Date.UTC(2026, 11, 15, 12);

/** Two runs on one board: the first finished before the second's tasks were added. */
function board(): Board {
  const task = (taskId: string, createdAt: number, updatedAt: number, status = "done") =>
    ({ taskId, title: taskId, createdBy: "lead", assignee: "lib", status, createdAt, updatedAt, notes: [], result: { ok: true, summary: `${taskId} ok` } }) as unknown as Board["tasks"][number];
  const pr = (number: number, taskId: string, openedAt: number, stages: Board["prs"][number]["stages"] = []) =>
    ({ number, taskId, title: `pr ${number}`, author: "lib", state: "merged", openedAt, mergedAt: openedAt + 60_000, updatedAt: openedAt + 60_000, reviews: [{ by: "cli", verdict: "approved", at: openedAt }], stages }) as unknown as Board["prs"][number];
  return {
    groupId: "g", name: "acme/x", members: [], claims: [], superseded: [], rejected: [{ by: "dev", at: T0, type: "x", reason: "old trouble" }], violations: [], activity: [],
    project: { repo: "acme/x", team: { op: { name: "op-laptop", operator: true } } } as unknown as Board["project"],
    operatorKeys: { op: [{ credentialId: "cred1", publicKey: "", alg: -7, label: "MacBook Touch ID" }] },
    tasks: [task("old-1", T0, T0 + H), task("old-2", T0 + 0.5 * H, T0 + 2 * H), task("new-1", T0 + 3 * H, T0 + 30 * H), task("new-2", T0 + 3 * H, T0 + 31 * H)],
    prs: [
      pr(1, "old-1", T0 + 0.5 * H, [{ stage: "human", by: "op", at: T0, ok: true, via: "tui" }]),
      pr(2, "new-1", T0 + 29 * H, [{ stage: "human", by: "op", at: T0 + 29 * H, ok: true, head: "9111428abc", via: "1claw", confirmation: { via: "1claw", approvalId: "f035052f-b59e-41bc", decidedBy: "u1", authMethod: "passkey" } }]),
      pr(3, "new-2", T0 + 30 * H, [{ stage: "human", by: "op", at: T0 + 30 * H, ok: true, via: "passkey", confirmation: { via: "passkey", credentialId: "cred1" } }]),
    ],
    decisions: [
      { decisionId: "D-old", question: "old question?", askedBy: "lib", askedAt: T0, answer: "yes", answeredBy: "op", answeredAt: T0 + 60_000, answeredVia: "tui" },
      { decisionId: "D-new", question: "drop marks?", askedBy: "cli", askedAt: T0 + 4 * H, answer: "b", answeredBy: "op", answeredAt: T0 + 28 * H, answeredVia: "1claw", confirmation: { via: "1claw", approvalId: "813e03c4-82b5", decidedBy: "u1", authMethod: "passkey" } },
      { decisionId: "D-tui", question: "tui question?", askedBy: "lib", askedAt: T0 + 5 * H, answer: "a", answeredBy: "op", answeredAt: T0 + 5 * H + 60_000, answeredVia: "tui" },
    ],
  } as unknown as Board;
}

describe("run summary", () => {
  it("the run starts where every earlier task had finished", () => {
    expect(runStart(board())).toBe(T0 + 3 * H);
    const b = board();
    b.tasks[1]!.updatedAt = T0 + 4 * H; // old-2 still running when new-1 was added: one run
    expect(runStart(b)).toBe(T0);
  });

  it("covers this run only, and says how the person confirmed each answer and approval", () => {
    const s = runSummary(board());
    expect(s).toMatch(/^2 tasks, 2 PRs merged, .* Earlier runs on this board: 2 tasks, 1 PRs merged \(not listed\)\./m);
    expect(s).toContain("new-1");
    expect(s).not.toContain("old-1");
    expect(s).not.toContain("**#1**");
    expect(s).not.toContain("D-old");
    expect(s).not.toContain("old trouble");
    expect(s).toContain("Waiting for a person: D-new took 24.0 h to answer.");
    expect(s).toContain("D-new: drop marks? → **b** (op-laptop, in 1Claw: approval 813e03c4…, passkey step-up, receipt checked; asked by cli)");
    expect(s).toContain("D-tui: tui question? → **a** (op-laptop, in the TUI; asked by lib)");
    expect(s).toContain("a person approved it (op-laptop, in 1Claw: approval f035052f…, passkey step-up, receipt checked, head 9111428)");
    expect(s).toContain("a person approved it (op-laptop, with a passkey (MacBook Touch ID), signature checked)");
  });
});
