// Live check of `whisper up` over the real Logos network: two "machines" (two hosts, two Logos nodes)
// pair by invite code, the lead opens the project with team + tasks, and every agent starts.
// The coding agent is a stand-in that reads its MCP config, so no Claude Code is needed.
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Coordinator, parseTeam } from "@1claw/whisper-sdk";
import { TeamHost } from "../packages/tui/dist/index.js";

const team = parseTeam(`
lead: lead
agents:
  lead: { machine: laptop, github: a }
  backend: { machine: laptop, github: a, owns: [src/] }
  qa: { machine: desktop, github: b, owns: [test/], can: [review, create-task] }
tasks:
  - { id: store, title: Store, assignee: backend }
  - { id: tests, title: Tests, assignee: qa, dependsOn: [store] }
`);
const root = mkdtempSync(join(tmpdir(), "whisper-up-smoke-"));
const origin = join(root, "o.git");
execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
const seed = join(root, "seed");
execFileSync("git", ["clone", "-q", origin, seed], { stdio: "pipe" });
writeFileSync(join(seed, "README.md"), "x\n");
execFileSync("git", ["-C", seed, "add", "."]);
execFileSync("git", ["-C", seed, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "i"]);
execFileSync("git", ["-C", seed, "push", "-q", "origin", "HEAD:main"]);
const clone = (n: string) => (execFileSync("git", ["clone", "-q", origin, join(root, n)], { stdio: "pipe" }), join(root, n));
const fake = { bin: process.execPath, args: () => ["-e", `console.log(JSON.stringify({type:"result",subtype:"success"}))`] };
const slug = `smoke/up-${Date.now().toString(36)}`;
const t0 = Date.now();
const s = () => `${((Date.now() - t0) / 1000).toFixed(1)} s`;

const laptop = new TeamHost({ repoDir: clone("laptop"), slug, team, machine: "laptop", env: { WHISPER_HOME: join(root, "h1") }, agentCommand: fake });
const code = new Promise<string>((r) => laptop.on("invite", (i) => r(i.code)));
laptop.on("log", (t) => console.log(`[laptop  ${s()}] ${t}`));
await laptop.start();
const c = await code;
const desktop = new TeamHost({ repoDir: clone("desktop"), slug, team, machine: "desktop", env: { WHISPER_HOME: join(root, "h2") }, agentCommand: fake, joinCode: c });
desktop.on("log", (t) => console.log(`[desktop ${s()}] ${t}`));
await desktop.start();
const all = [...laptop.agents.values(), ...desktop.agents.values()];
const deadline = Date.now() + 90_000;
const qa = new Coordinator(desktop.agents.get("qa")!.agent);
const board = () => qa.board(slug).catch(() => undefined);
while (Date.now() < deadline && !(all.every((h) => h.state === "done") && (await board())?.tasks.length === 2)) await new Promise((r) => setTimeout(r, 250));
const b = (await board()) ?? { tasks: [], project: undefined };
console.log(`\nall agents started+finished: ${all.every((h) => h.state === "done")} (${s()})`);
console.log(`qa sees tasks: ${b.tasks.map((t) => `${t.title}${t.blockedBy?.length ? " (blocked)" : ""}`).join(", ")}; team: ${Object.values(b.project?.team ?? {}).map((m) => m.name).join(", ")}`);
await laptop.stop();
await desktop.stop();
process.exit(all.every((h) => h.state === "done") && b.tasks.length === 2 ? 0 : 1);
