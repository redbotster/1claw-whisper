import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MemoryBus, MemoryTransport } from "@1claw/whisper-transport-memory";
import { Coordinator, parseTeam } from "@1claw/whisper-sdk";
import { TeamHost } from "./host.js";
import { checkTeam } from "./teamcheck.js";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const yml = (extra = "", tasks = "  - { id: t1, title: First, assignee: dev }\n") => `
lead: lead
agents:
  lead: { machine: laptop, github: a }
  dev:  { machine: laptop, github: b, can: [review] }
tasks:
${tasks}${extra}`;

// Stands in for Claude Code: says something and finishes at once.
const fakeAgent = { bin: process.execPath, args: () => ["-e", `console.log(JSON.stringify({type:"result",subtype:"success"}))`] };

const hosts: TeamHost[] = [];
afterEach(async () => {
  for (const h of hosts.splice(0)) await h.stop();
});
const until = async (f: () => Promise<boolean> | boolean, ms = 8000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await f()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("timed out");
};

async function host(text = yml()) {
  const dir = mkdtempSync(join(tmpdir(), "whisper-run-"));
  const logs: string[] = [];
  const h = new TeamHost({ repoDir: dir, slug: "acme/x", team: parseTeam(text), machine: "laptop", env: { WHISPER_HOME: join(dir, "home") }, transport: (() => { const bus = new MemoryBus(); return () => new MemoryTransport(bus); })(), agentCommand: fakeAgent, worktrees: false });
  h.on("log", (t) => logs.push(t));
  hosts.push(h);
  await h.start();
  await until(() => [...h.agents.values()].every((a) => a.state === "done"));
  return { h, dir, logs, coord: (n: string) => new Coordinator(h.agents.get(n)!.agent) };
}

describe("whisper up while it runs", () => {
  it("/reload adds new tasks by key and wakes the finished agent they're for; refuses team changes", async () => {
    const { h, dir, logs } = await host();
    const changes = await h.reload(parseTeam(yml("", "  - { id: t1, title: First, assignee: dev }\n  - { id: t2, title: Second, assignee: dev }\n")));
    expect(changes.join(" ")).toContain("1 new task: t2");
    await until(async () => (await h.board())!.tasks.length === 2);
    expect((await h.board())!.tasks.map((t) => t.key)).toEqual(["t1", "t2"]);
    await until(() => logs.some((l) => /dev: starting again for new work: task t2 \(Second\)/.test(l)));
    // A changed title is the same task (matched by key), not a new one.
    await h.reload(parseTeam(yml("", "  - { id: t1, title: First (renamed), assignee: dev }\n  - { id: t2, title: Second, assignee: dev }\n")));
    await new Promise((r) => setTimeout(r, 300));
    expect((await h.board())!.tasks).toHaveLength(2);
    await expect(h.reload(parseTeam(yml().replace("dev:  { machine: laptop", "qa: { machine: laptop, github: c }\n  dev:  { machine: laptop")))).rejects.toThrow(/restart/);
  });

  it("an agent's question reaches the person; the answer wakes the agent; /reopen wakes the assignee", async () => {
    const { h, logs, coord } = await host();
    const board = (await h.board())!;
    await coord("dev").ask(board.groupId, { question: "Is naïve one word?", options: ["yes", "no"] });
    await until(() => logs.some((l) => l.includes("question for you (1) from dev: Is naïve one word?  a) yes  b) no  → /decide 1")));
    expect((await h.decide("1", "a")).answer).toBe("yes");
    await until(() => logs.some((l) => /dev: starting again for new work: decided D-.*: yes \(you asked\)/.test(l)));
    await until(() => h.agents.get("dev")!.state === "done");
    await h.reopen("t1", { note: "again" });
    await until(() => logs.filter((l) => l.startsWith("dev: starting again")).length === 2);
  });

  it("the person answers from their own MCP or the shell (whisper decide); an agent's MCP can't", async () => {
    const { h, dir, logs, coord } = await host();
    const board = (await h.board())!;
    await coord("dev").ask(board.groupId, { question: "Is a lone U+FE0F a word?", options: ["yes", "no"] });
    await until(() => logs.some((l) => l.includes("question for you (1)")));
    const call = async (url: string, token: string, args: Record<string, unknown>) => {
      const client = new Client({ name: "t", version: "0" });
      await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
      const r = (await client.callTool({ name: "whisper_decide", arguments: args })) as { content: Array<{ text: string }>; isError?: boolean };
      await client.close();
      return { text: r.content[0]!.text, isError: !!r.isError };
    };
    const dev = h.agents.get("dev")!.mcp;
    const refused = await call(dev.url, dev.token, { project: "acme/x", decision: "1", answer: "a" });
    expect(refused.isError).toBe(true);
    expect(refused.text).toMatch(/only a person/);
    const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
    const env = { ...process.env, WHISPER_HOME: join(dir, "home") };
    const list = await promisify(execFile)(process.execPath, [cli, "decide", "--repo", "acme/x"], { env });
    expect(list.stdout).toContain("1. D-");
    expect(list.stdout).toContain("Is a lone U+FE0F a word?");
    expect(list.stdout).toContain("b) no");
    const done = await promisify(execFile)(process.execPath, [cli, "decide", "1", "b", "--repo", "acme/x"], { env });
    expect(done.stdout).toMatch(/Decided D-.*: no/);
    await until(async () => (await h.board())!.decisions[0]!.answer === "no");
    await until(() => logs.some((l) => /dev: starting again for new work: decided D-.*: no \(you asked\)/.test(l)));
  }, 20_000);

  it("writes a timeline and, once every task is done, a run summary", async () => {
    const { h, dir, coord } = await host();
    const b = (await h.board())!;
    const t = b.tasks[0]!;
    await coord("dev").completeTask(b.groupId, t.taskId, { ok: true, summary: "did it" });
    const summaryText = () => {
      const f = readdirSync(join(dir, ".whisper", "logs")).find((x) => x.startsWith("summary-"));
      return f ? readFileSync(join(dir, ".whisper", "logs", f), "utf8") : "";
    };
    await until(() => summaryText().includes("## Tasks"));
    const summary = summaryText();
    expect(summary).toContain("| t1: First | dev | did it | none |");
    const read = () => readFileSync(join(dir, ".whisper", "logs", "timeline.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    await until(() => read().some((e) => e.kind === "summary")); // appended just after the summary file
    const timeline = read();
    expect(timeline.some((e) => e.kind === "board" && e.by === "dev" && e.text.includes("done: did it"))).toBe(true);
    expect(timeline.some((e) => e.kind === "summary")).toBe(true);
  });

  it("runs an A2A service's command only after the person allows it, and restarts it when it dies", async () => {
    const port = 42000 + Math.floor(Math.random() * 2000);
    const server = `require("http").createServer((q,r)=>{r.setHeader("content-type","application/json");r.end(JSON.stringify({name:"svc",supportedInterfaces:[]}))}).listen(${port})`;
    const text = yml(`a2a:\n  svc: { machine: laptop, url: "http://127.0.0.1:${port}", command: ${JSON.stringify(`${process.execPath} -e '${server}'`)} }\n`);
    const { h, logs } = await host(text);
    const svc = h.services.get("svc")!;
    expect(svc.proc).toBeUndefined();
    expect(svc.why).toContain("/a2a allow svc");
    expect(logs.some((l) => l.includes("team.yml asks this machine to run"))).toBe(true);
    await h.allowServiceCommand("svc");
    expect(logs.some((l) => l.includes(`svc: up at http://127.0.0.1:${port}`))).toBe(true);
    const pid = svc.proc!.pid!;
    process.kill(-pid, "SIGKILL");
    await until(() => logs.some((l) => /svc: its command exited .* restarting in/.test(l)));
    await until(() => !!svc.proc && svc.proc.pid !== pid, 10_000);
    await until(async () => (await fetch(`http://127.0.0.1:${port}/.well-known/agent-card.json`).catch(() => undefined))?.ok === true, 10_000);
  }, 30_000);
});

describe("whisper check (team.yml)", () => {
  it("finds what would only fail mid-run, and says what each setting loses", () => {
    const t = parseTeam(`
spec: SPEC.md
lead: lead
agents:
  lead: { machine: a, github: x, owns: [src/] }
  dev:  { machine: a, github: y, owns: [test/] }
tasks:
  - { id: t, title: T, assignee: dev, files: [src/a.js, SPEC.md] }
policy:
  paths: { readonly: [SPEC.md] }
  commits: { sign: ssh }
  merge: { method: squash }
`);
    const items = checkTeam(mkdtempSync(join(tmpdir(), "whisper-chk-")), t);
    const text = items.map((i) => `${i.level}: ${i.text}`);
    expect(text).toContain("error: spec: SPEC.md doesn't exist");
    expect(text).toContain("error: task t: dev can't claim src/a.js (owned by lead)");
    expect(text).toContain("error: task t: SPEC.md is read-only for agents (policy.paths.readonly)");
    expect(text.some((l) => l.startsWith("warn: commits are signed, but merge: squash"))).toBe(true);
    expect(text.some((l) => l.startsWith("warn: a person (or anything else with push access)"))).toBe(true);
  });
});
