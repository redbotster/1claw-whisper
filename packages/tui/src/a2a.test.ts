import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { MemoryStore } from "@1claw/whisper-core";
import { MemoryBus, MemoryTransport } from "@1claw/whisper-transport-memory";
import { WhisperAgent } from "@1claw/whisper-sdk";
import { a2aSend, bridgeFor } from "@1claw/whisper-a2a";
import { startEchoAgent } from "../../a2a/src/echo.fixture.js";
import { serveA2A } from "./a2a.js";
import { runTui } from "./app.js";

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const f of cleanup.splice(0).reverse()) await f();
});
const until = async (f: () => boolean | Promise<boolean>, ms = 10_000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await f()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("timed out");
};

describe("A2A in the TUI", () => {
  it("serves a local A2A endpoint, exposes an agent with /a2a expose, and calls one with /a2a send", async () => {
    const bus = new MemoryBus();
    const mk = async (name: string) => {
      const a = await WhisperAgent.start({ name, store: new MemoryStore(), transports: [new MemoryTransport(bus)] });
      cleanup.push(() => a.stop());
      return a;
    };
    const [me, them] = [await mk("me"), await mk("them")];
    await me.addContact(them.cardString, { alias: "them", trust: "verified" });
    await them.addContact(me.cardString, { alias: "me", trust: "verified" });
    const echo = await startEchoAgent(cleanup);
    const theirs = bridgeFor(them);
    theirs.setExpose({ url: `${echo}/a2a` });
    cleanup.push(() => theirs.stop());

    const dir = mkdtempSync(join(tmpdir(), "whisper-a2a-"));
    const ep = await serveA2A(me, dir, { port: 0 });
    cleanup.push(() => (ep.bridge.stop(), ep.close()));
    // The endpoint: token required; lists contacts with their A2A URLs.
    expect((await fetch(`${ep.url}/agents`)).status).toBe(401);
    const list = (await (await fetch(`${ep.url}/agents`, { headers: { authorization: `Bearer ${ep.token}` } })).json()) as { agents: Array<{ url: string }> };
    expect(list.agents[0]!.url).toBe(`${ep.url}/agents/them/`);

    const stdin = Object.assign(new PassThrough(), { isTTY: false, setRawMode: () => {} }) as unknown as NodeJS.ReadStream;
    let screen = "";
    const stdout = Object.assign(new PassThrough(), { columns: 160, rows: 30, write: (d: string) => ((screen = d), true) }) as unknown as NodeJS.WriteStream;
    const plain = () => screen.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
    const tui = runTui(me, { stdin, stdout, a2a: ep });
    const type = (line: string) => {
      for (const ch of line) stdin.emit("keypress", ch, { name: ch });
      stdin.emit("keypress", undefined, { name: "return" });
    };
    await until(() => plain().length > 0);

    type("/a2a send them hello there");
    await until(() => plain().includes("echo: hello there"));

    type(`/a2a expose ${echo}/a2a`);
    await until(() => plain().includes("Serving the A2A agent"));
    const r = await a2aSend(theirs, "me", { text: "calling you" });
    expect(r.artifacts).toEqual(["reply: echo: calling you"]);
    await until(() => plain().includes("them → your agent"));

    // Remembered across restarts (without credentials), and /a2a off stops it.
    ep.bridge.setExpose(undefined);
    const again = await serveA2A(me, dir, { port: 0 }).catch((e) => e as Error);
    expect(again instanceof Error ? again.message : "").toBe(""); // same bridge, reopened
    if (!(again instanceof Error)) {
      expect(again.bridge.exposed?.url).toBe(`${echo}/a2a`);
      await again.close();
    }
    type("/a2a off");
    await until(() => plain().includes("No longer serving"));
    expect(ep.bridge.exposed).toBeUndefined();
    type("/quit");
    expect(await tui).toBe("quit");
  }, 30_000);
});
