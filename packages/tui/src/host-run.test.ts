import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MemoryBus, MemoryTransport } from "@1claw/whisper-transport-memory";
import { challengeOf, Coordinator, oneClawActionOf, parseTeam, receiptKeyId, type HumanAction, type PasskeyKey, type PasskeyProof } from "@1claw/whisper-sdk";
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { OneClaw } from "./oneclaw.js";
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

/** Touch ID stand-in: real P-256 WebAuthn assertions from "the browser" on http://localhost. */
function softPasskey() {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const key: PasskeyKey = { credentialId: randomBytes(16).toString("base64url"), publicKey: publicKey.export({ format: "der", type: "spki" }).toString("base64url"), alg: -7, label: "test" };
  const assert = (action: HumanAction): PasskeyProof => {
    const clientDataJSON = Buffer.from(JSON.stringify({ type: "webauthn.get", challenge: challengeOf(action), origin: "http://localhost:1234" }));
    const authenticatorData = Buffer.concat([createHash("sha256").update("localhost").digest(), Buffer.from([0x05, 0, 0, 0, 1])]);
    const signature = sign("sha256", Buffer.concat([authenticatorData, createHash("sha256").update(clientDataJSON).digest()]), { key: privateKey, dsaEncoding: "der" });
    return { kind: "passkey", credentialId: key.credentialId, authenticatorData: authenticatorData.toString("base64url"), clientDataJSON: clientDataJSON.toString("base64url"), signature: signature.toString("base64url") };
  };
  return { key, assert };
}

/** What the confirmation page's script posts back, as the browser would (Host and Origin set). */
async function postPage(url: string, body: unknown, o: { host?: string; origin?: string } = {}) {
  const u = new URL(url);
  const { request } = await import("node:http");
  return new Promise<{ status: number; text: string }>((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port: u.port, path: u.pathname, method: body === undefined ? "GET" : "POST", headers: { host: o.host ?? u.host, origin: o.origin ?? u.origin, "content-type": "application/json" } }, (res) => {
      let t = "";
      res.on("data", (c) => (t += c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, text: t }));
    });
    req.on("error", reject);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

async function host(text = yml(), extra: Partial<ConstructorParameters<typeof TeamHost>[0]> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "whisper-run-"));
  const logs: string[] = [];
  const h = new TeamHost({ repoDir: dir, slug: "acme/x", team: parseTeam(text), machine: "laptop", env: { WHISPER_HOME: join(dir, "home") }, transport: (() => { const bus = new MemoryBus(); return () => new MemoryTransport(bus); })(), agentCommand: fakeAgent, worktrees: false, openBrowser: false, ...extra, ...(extra.env ? { env: { WHISPER_HOME: join(dir, "home"), ...extra.env } } : {}) });
  h.on("log", (t) => logs.push(t));
  hosts.push(h);
  await h.start();
  await until(() => [...h.agents.values()].every((a) => a.state === "done"));
  return { h, dir, logs, coord: (n: string) => new Coordinator(h.agents.get(n)!.agent) };
}

describe("whisper up while it runs", () => {
  it("board: NAME keeps its own identities, logs and board; --fresh opens the next generation", async () => {
    const text = `board: demo-hitl\n${yml()}`;
    const { h, dir } = await host(text);
    expect(h.key).toBe("acme/x#demo-hitl");
    const first = (await h.board())!;
    expect((await h.projectGroup(h.agents.get("lead")!.agent))!.name).toBe("acme/x#demo-hitl");
    expect(first.tasks.map((t) => t.key)).toEqual(["t1"]);
    expect(readdirSync(join(dir, "home")).filter((f) => f.endsWith(".lead"))).toEqual(["acme_x_demo-hitl.lead"]);
    expect(readdirSync(join(dir, ".whisper", "logs", "demo-hitl"))).toContain("timeline.jsonl");
    await expect(h.reload(parseTeam(yml()))).rejects.toThrow(/board/);
    await h.stop();
    hosts.splice(hosts.indexOf(h), 1);
    // The same machine, --fresh: same identities, a new board with the tasks again.
    const bus = new MemoryBus();
    const again = (fresh: boolean) => new TeamHost({ repoDir: dir, slug: "acme/x", team: parseTeam(text), machine: "laptop", env: { WHISPER_HOME: join(dir, "home") }, transport: () => new MemoryTransport(bus), agentCommand: fakeAgent, worktrees: false, openBrowser: false, fresh });
    const h2 = again(true);
    hosts.push(h2);
    await h2.start();
    await until(async () => (await h2.projectGroup(h2.agents.get("lead")!.agent))?.name === "acme/x#demo-hitl@2");
    await until(async () => (await h2.board())?.tasks.length === 1);
    const second = (await h2.board())!;
    expect(second.groupId).not.toBe(first.groupId);
    expect(second.tasks[0]!.taskId).not.toBe(first.tasks[0]!.taskId);
    await h2.stop();
    hosts.splice(hosts.indexOf(h2), 1);
    // Without --fresh, it resumes the newest board.
    const h3 = again(false);
    hosts.push(h3);
    await h3.start();
    await until(async () => (await h3.board())?.groupId === second.groupId);
    expect((await h3.board())!.tasks).toHaveLength(1);
  }, 30_000);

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
    // Without a passkey or 1Claw set up, a remote client (an assistant, this shell) can't answer for the person.
    const refusedCli = await promisify(execFile)(process.execPath, [cli, "decide", "1", "b", "--repo", "acme/x"], { env }).catch((e: { stderr: string }) => e);
    expect((refusedCli as { stderr: string }).stderr).toMatch(/needs the person's confirmation.*passkey add.*do it in the whisper up TUI/s);
    expect((await h.board())!.decisions[0]!.answer).toBeUndefined();
    // The TUI still answers at once (policy.confirm allows tui by default).
    await h.decide("1", "b");
    await until(async () => (await h.board())!.decisions[0]!.answer === "no");
    await until(() => logs.some((l) => /dev: starting again for new work: decided D-.*: no \(you asked\)/.test(l)));
  }, 20_000);

  it("with a passkey, any client can ask and the person confirms on this machine; the board checks the signature", async () => {
    const text = yml("policy:\n  confirm: [passkey]\n  stages:\n    - review\n    - human\n");
    const { h, dir, logs, coord } = await host(text);
    const pk = softPasskey();
    // /passkey add: the page creates the passkey and posts its public key.
    const reg = await h.addPasskey();
    expect((await postPage(reg.url, undefined)).text).toContain("Create passkey");
    expect((await postPage(reg.url, { ...pk.key }, { origin: "http://evil.example" })).status).toBe(403);
    expect((await postPage(reg.url, undefined, { host: "evil.example:80" })).status).toBe(421);
    expect((await postPage(reg.url, { ...pk.key })).status).toBe(200);
    await reg.done;
    const op = h.operator!.id;
    await until(async () => ((await h.board())!.operatorKeys[op] ?? []).length === 1);

    const board = (await h.board())!;
    await coord("dev").ask(board.groupId, { question: "Is a lone U+FE0F a word?", options: ["yes", "no"] });
    await until(() => logs.some((l) => l.includes("question for you (1)")));
    // An assistant on the operator endpoint (here: whisper decide) asks; nothing is sent yet.
    const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
    const env = { ...process.env, WHISPER_HOME: join(dir, "home") };
    const asked = await promisify(execFile)(process.execPath, [cli, "decide", "1", "b", "--repo", "acme/x"], { env });
    expect(asked.stdout).toMatch(/Not sent yet.*passkey: http:\/\/localhost:\d+\/c\//s);
    const url = /(http:\/\/localhost:\d+\/c\/[A-Za-z0-9_-]+)/.exec(asked.stdout)![1]!;
    expect(h.confirmations.size).toBe(1);
    // The page shows what the board says, and what gets signed.
    const pageText = (await postPage(url, undefined)).text;
    expect(pageText).toContain("Is a lone U+FE0F a word?");
    expect(pageText).toContain("Your answer: no");
    // The model can't skip the page with a raw message on the operator endpoint.
    const client = new Client({ name: "t", version: "0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(h.operatorMcp!.url), { requestInit: { headers: { Authorization: `Bearer ${h.operatorMcp!.token}` } } }));
    const raw = (await client.callTool({ name: "whisper_send_group", arguments: { group: board.groupId, type: "decision.answer", body: { decisionId: board.decisions[0]?.decisionId ?? "x", answer: "yes" } } })) as { content: Array<{ text: string }>; isError?: boolean };
    await client.close();
    expect(raw.isError).toBe(true);
    expect(raw.content[0]!.text).toMatch(/needs the person's confirmation/);
    // The person touches the passkey: the page posts the assertion.
    const d = (await h.board())!.decisions[0]!;
    expect((await postPage(url, pk.assert({ kind: "decide", group: board.groupId, decisionId: d.decisionId, answer: "no" }))).status).toBe(200);
    await until(async () => (await coord("dev").board(board.groupId)).decisions[0]!.answer === "no");
    expect((await coord("dev").board(board.groupId)).decisions[0]!.answeredVia).toBe("passkey");
    expect(h.confirmations.size).toBe(0);
    // Even in the TUI, this policy needs the passkey.
    await coord("dev").ask(board.groupId, { question: "Second?" });
    await until(async () => (await h.board())!.decisions.length === 2);
    const tui = await h.humanDecide("2", "fine", "tui");
    expect(tui.pending?.via).toBe("passkey");
    h.cancelConfirmation(tui.pending!.id);
    await expect(tui.done).rejects.toThrow(/cancelled/);
    expect((await h.board())!.decisions[1]!.answer).toBeUndefined();
  }, 30_000);

  it("with 1Claw, the person approves in 1Claw; the signed receipt is checked; agents never see the 1Claw key", async () => {
    // A stand-in for 1Claw: real Ed25519 receipts over the challenge whisper up sends.
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const x = (publicKey.export({ format: "jwk" }) as { x: string }).x;
    const kid = receiptKeyId(x);
    const approver = "8d1c3a52-6f0e-4b7a-9c1d-2e3f4a5b6c7d";
    const enc = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
    const receiptFor = (id: string, action: HumanAction, challenge: string) => {
      const head = enc({ alg: "EdDSA", kid, typ: "1claw-approval-receipt+jwt" });
      const body = enc({ v: 1, approval_id: id, org_id: "org-1", agent_id: "ag", action: oneClawActionOf(action), target_type: "pull_request", target_id: "acme/x#7", challenge, summary_sha256: "0".repeat(64), decision: "approved", decided_by: approver, decided_at: "2026-12-16T17:00:00Z", auth_method: "passkey", risk_tier: 2, iat: 1797440400 });
      return `${head}.${body}.${sign(null, Buffer.from(`${head}.${body}`), privateKey).toString("base64url")}`;
    };
    const calls: string[] = [];
    const approvals = new Map<string, { action: HumanAction; challenge: string; decided: boolean; receipt: boolean }>();
    const fake: typeof fetch = async (input, init) => {
      const u = new URL(String(input));
      calls.push(`${init?.method ?? "GET"} ${u.pathname}${u.search}`);
      const j = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } });
      if (u.pathname === "/v1/auth/agent-token") return j({ access_token: "jwt", expires_in: 900 });
      if (u.pathname === "/v1/approvals/request") {
        const b = JSON.parse(String(init?.body));
        expect(b).toMatchObject({ action: "whisper.approve", declared_risk_tier: 2, payload: { repo: "acme/x", kind: "stage", ok: true } });
        expect(b.summary.title).toContain(`Approve PR #${b.payload.number}`);
        const { kind, group, number, ok, head } = b.payload;
        const action = { kind, group, number, ok, ...(head ? { head } : {}) } as HumanAction;
        expect(b.challenge).toBe(challengeOf(action));
        const id = `apr_${number}`;
        approvals.set(id, { action, challenge: b.challenge, decided: false, receipt: number === 7 });
        return j({ id, risk_tier: 2 }, 202);
      }
      const m = /^\/v1\/approvals\/(apr_\d+)\/status$/.exec(u.pathname);
      const a = m && approvals.get(m[1]!);
      if (a) {
        expect(u.searchParams.get("wait")).toBe("30");
        return j({ id: m![1], status: a.decided ? "approved" : "pending", decided_by: approver, risk_tier: 2, ...(a.decided && a.receipt ? { receipt: receiptFor(m![1]!, a.action, a.challenge), receipt_kid: kid } : {}) });
      }
      return j({}, 404);
    };
    const text = yml(`policy:\n  confirm: [1claw]\n  oneclaw:\n    approvers: [${approver}]\n    keys:\n      - {kid: ${kid}, x: ${x}}\n  stages:\n    - review\n    - human\n`);
    const dir0 = mkdtempSync(join(tmpdir(), "whisper-env-"));
    const envProbe = { bin: process.execPath, args: () => ["-e", `require("fs").writeFileSync(${JSON.stringify(join(dir0, "env.txt"))}, process.env.ONECLAW_AGENT_API_KEY ?? "none"); console.log(JSON.stringify({type:"result",subtype:"success"}))`] };
    const { h, coord } = await host(text, { oneClaw: new OneClaw({ apiKey: "ocv_x", baseUrl: "https://api.1claw.test" }, { fetch: fake, pollMs: 20 }), env: { ONECLAW_AGENT_API_KEY: "ocv_secret" }, agentCommand: envProbe });
    expect(readFileSync(join(dir0, "env.txt"), "utf8")).toBe("none");
    const board = (await h.board())!;
    for (const n of [7, 8]) {
      await coord("lead").prOpened(board.groupId, { number: n, title: "lib", reviewer: "dev" });
      await until(async () => (await h.board())!.prs.length === n - 6);
      await coord("dev").review(board.groupId, n, "approved", "ok");
      await until(async () => (await h.board())!.prs.find((p) => p.number === n)!.reviews.length === 1);
    }
    const r = await h.humanApprove(7, true, undefined, "remote");
    expect(r.pending?.via).toBe("1claw");
    expect(r.text).toMatch(/approves it in 1Claw/);
    await until(() => [...h.confirmations.values()].some((c) => c.approvalId === "apr_7"));
    expect((await h.board())!.prs[0]!.stages).toHaveLength(0);
    approvals.get("apr_7")!.decided = true;
    await r.done;
    // Every machine checked the receipt: the lead's board shows it confirmed with 1Claw.
    await until(async () => (await coord("lead").board(board.groupId)).prs[0]!.stages.some((s) => s.stage === "human" && s.via === "1claw"));
    expect(calls).toContain("POST /v1/approvals/request");
    // 1Claw approves #8 but sends no receipt: the policy needs one, so nothing is sent.
    const r8 = await h.humanApprove(8, true, undefined, "remote");
    await until(() => approvals.has("apr_8"));
    approvals.get("apr_8")!.decided = true;
    await expect(r8.done).rejects.toThrow(/no signed receipt/);
    expect((await h.board())!.prs.find((p) => p.number === 8)!.stages).toHaveLength(0);
  }, 30_000);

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
