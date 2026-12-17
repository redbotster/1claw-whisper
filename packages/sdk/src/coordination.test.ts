import { afterEach, describe, expect, it } from "vitest";
import { MemoryStore } from "@1claw/whisper-core";
import { MemoryBus, MemoryTransport } from "@1claw/whisper-transport-memory";
import { Coordinator, pathsOverlap, WhisperAgent } from "./index.js";

const running: WhisperAgent[] = [];
afterEach(async () => Promise.all(running.splice(0).map((a) => a.stop())));
const settle = (ms = 40) => new Promise((r) => setTimeout(r, ms));

async function duo() {
  const bus = new MemoryBus();
  const mk = async (name: string) => {
    const a = await WhisperAgent.start({ name, store: new MemoryStore(), transports: [new MemoryTransport(bus)] });
    running.push(a);
    return a;
  };
  const [alice, bob] = [await mk("alice"), await mk("bob")];
  await alice.addContact(bob.cardString);
  await bob.addContact(alice.cardString);
  const ca = new Coordinator(alice);
  const cb = new Coordinator(bob);
  const joined = new Promise((r) => bob.once("group", r));
  await ca.openProject({ repo: "acme/widget", members: ["bob"] });
  await joined;
  await settle();
  return { alice, bob, ca, cb };
}

describe("pathsOverlap", () => {
  it("matches directory prefixes, not string prefixes", () => {
    expect(pathsOverlap("src/auth/", "src/auth/token.ts")).toBe(true);
    expect(pathsOverlap("./src/auth", "src/auth")).toBe(true);
    expect(pathsOverlap("src/auth", "src/authz.ts")).toBe(false);
    expect(pathsOverlap("README.md", "docs/README.md")).toBe(false);
  });
});

describe("Coordinator", () => {
  it("shares a board: project info, tasks, assignment, results", async () => {
    const { alice, bob, ca, cb } = await duo();
    expect((await cb.board("acme/widget")).project?.repo).toBe("acme/widget");

    const { taskId } = await ca.createTask("acme/widget", { title: "Add OAuth login", files: ["src/auth/"] });
    await settle();
    await cb.updateTask("acme/widget", taskId, "accepted", "on it");
    await settle();
    const ba = await ca.board("acme/widget");
    expect(ba.tasks[0]).toMatchObject({ taskId, status: "accepted", assignee: bob.id, branch: `task/${taskId}` });

    // Alice is the creator, so she may still update it; a third party could not.
    await cb.completeTask("acme/widget", taskId, { ok: true, summary: "PR opened", artifacts: [{ kind: "pr", ref: "https://github.com/acme/widget/pull/7" }] });
    await settle();
    const done = (await ca.board("acme/widget")).tasks[0]!;
    expect(done.status).toBe("done");
    expect(done.result?.artifacts?.[0]?.ref).toContain("/pull/7");
    expect(alice.id).not.toBe(bob.id);
  });

  it("refuses overlapping claims and releases them", async () => {
    const { ca, cb } = await duo();
    const first = await ca.claim("acme/widget", { paths: ["src/auth/"], branch: "task/a" });
    expect(first.claimed).toBe(true);
    await settle();
    const clash = await cb.claim("acme/widget", { paths: ["src/auth/session.ts"] });
    expect(clash.claimed).toBe(false);
    expect(clash.conflicts[0]?.paths).toEqual(["src/auth/"]);
    expect((await cb.claim("acme/widget", { paths: ["src/ui/"] })).claimed).toBe(true);

    await ca.release("acme/widget");
    await settle();
    expect((await cb.claim("acme/widget", { paths: ["src/auth/session.ts"] })).claimed).toBe(true);
  });

  it("settles simultaneous claims the same way on both sides", async () => {
    const { ca, cb } = await duo();
    // Both claim before seeing each other's claim.
    const [x, y] = await Promise.all([ca.claim("acme/widget", { paths: ["package.json"] }), cb.claim("acme/widget", { paths: ["package.json"] })]);
    expect(x.claimed && y.claimed).toBe(true);
    await settle();
    const [ba, bb] = [await ca.board("acme/widget"), await cb.board("acme/widget")];
    expect(ba.claims.map((c) => c.claimId)).toEqual(bb.claims.map((c) => c.claimId));
    expect(ba.claims).toHaveLength(1);
    expect(ba.superseded).toHaveLength(1);
  });

  it("only the assignee or creator can move a task", async () => {
    const { ca, cb } = await duo();
    const { taskId } = await cb.createTask("acme/widget", { title: "Write docs", assignee: "bob" });
    await settle();
    await expect(ca.updateTask("acme/widget", taskId, "done")).rejects.toThrow(/assigned/);
  });
});

describe("named boards", () => {
  it("board: in team.yml names the board key; generations come from --fresh", async () => {
    const { parseTeam, boardKey, boardGeneration } = await import("./index.js");
    const base = "lead: a\nagents:\n  a: { machine: m }\n";
    expect(parseTeam(`board: demo-qa\n${base}`).board).toBe("demo-qa");
    expect(parseTeam(base).board).toBeUndefined();
    expect(() => parseTeam(`board: Demo QA\n${base}`)).toThrow(/board must be a short name/);
    expect(boardKey("acme/x", "demo-qa")).toBe("acme/x#demo-qa");
    expect(boardKey("acme/x")).toBe("acme/x");
    expect(boardGeneration("acme/x#demo-qa", "acme/x#demo-qa")).toBe(1);
    expect(boardGeneration("acme/x#demo-qa@3", "acme/x#demo-qa")).toBe(3);
    expect(boardGeneration("acme/x#demo-qa-2", "acme/x#demo-qa")).toBe(-1);
    expect(boardGeneration("acme/x", "acme/x#demo-qa")).toBe(-1);
    expect(boardGeneration("acme/x#demo-qa@2", "acme/x")).toBe(-1);
  });
});
