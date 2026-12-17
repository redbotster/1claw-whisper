import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MemoryBus, MemoryTransport } from "@1claw/whisper-transport-memory";
import { parseTeam } from "@1claw/whisper-sdk";
import { clashMessage, guessMachine, openBeacon, sealBeacon, slotChannel, SlotGuard, type SlotClash } from "./slot.js";
import { TeamHost } from "./host.js";

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const guards: SlotGuard[] = [];
const hosts: TeamHost[] = [];
afterEach(async () => {
  for (const g of guards.splice(0)) await g.stop();
  for (const h of hosts.splice(0)) await h.stop();
});

async function guard(bus: MemoryBus, o: { slot?: string; computer?: string; host?: string; onClash?: (c: SlotClash) => void; key?: string } = {}) {
  const t = new MemoryTransport(bus);
  await t.start();
  const g = new SlotGuard(t, { boardKey: o.key ?? "acme/x#demo", slot: o.slot ?? "laptop", computer: o.computer ?? "c1", host: o.host ?? "kevins-mbp", onClash: o.onClash });
  guards.push(g);
  return { g, t };
}

describe("machine slots", () => {
  it("guesses the slot from the hostname, preferring the longer name, and asks when it can't tell", () => {
    const m = ["laptop", "laptop2", "desktop"];
    expect(guessMachine("Kevins-Laptop2.local", m)).toEqual({ machine: "laptop2", candidates: ["laptop2"] });
    expect(guessMachine("kevins-laptop.local", m).machine).toBe("laptop");
    expect(guessMachine("desktop", m).machine).toBe("desktop");
    expect(guessMachine("laptop2", ["laptop", "laptop2"]).machine).toBe("laptop2");
    expect(guessMachine("laptop-and-desktop", m)).toEqual({ machine: undefined, candidates: ["laptop", "desktop"] });
    expect(guessMachine("secure.local", m)).toEqual({ machine: undefined, candidates: [] });
    expect(guessMachine("secure.local", ["laptop"]).machine).toBe("laptop"); // the only machine
  });

  it("beacons are sealed with a key from the board, so another board's can't be read", () => {
    const a = slotChannel("acme/x#demo");
    const b = slotChannel("acme/x#other");
    expect(a.topic).toMatch(/^slot-[0-9a-f]{24}$/);
    expect(a.topic).not.toBe(b.topic);
    expect(slotChannel("Acme/X#demo").topic).toBe(a.topic);
    const sealed = sealBeacon(a.key, { v: 1, t: "here", slot: "laptop", computer: "c1", instance: "i1", host: "h", at: 1 });
    expect(openBeacon(a.key, sealed)?.slot).toBe("laptop");
    expect(openBeacon(b.key, sealed)).toBeUndefined();
  });

  it("a second computer starting the same slot sees the running one; another slot doesn't", async () => {
    const bus = new MemoryBus();
    const { g: running } = await guard(bus, { computer: "c1", host: "kevins-mbp" });
    await running.begin();
    await running.run({ lead: "id-1" });

    const { g: newcomer } = await guard(bus, { computer: "c2", host: "other-mbp" });
    await newcomer.begin();
    await wait(50);
    const c = newcomer.clash();
    expect(c).toMatchObject({ slot: "laptop", host: "kevins-mbp", live: true, sameComputer: false });
    expect(clashMessage(c!, ["laptop", "desktop"]).fix).toMatch(/whisp up --machine <desktop>.*--force/);

    const { g: desktop } = await guard(bus, { slot: "desktop", computer: "c3" });
    await desktop.begin();
    await wait(50);
    expect(desktop.clash()).toBeUndefined();

    // Another board's beacons are on another topic.
    const { g: elsewhere } = await guard(bus, { computer: "c2", key: "acme/x#other" });
    await elsewhere.begin();
    await wait(50);
    expect(elsewhere.clash()).toBeUndefined();
  });

  it("a second whisp up on the same computer counts only while the first is running", async () => {
    const bus = new MemoryBus();
    const { g: first } = await guard(bus, { computer: "c1" });
    await first.begin();
    await first.run();
    const { g: second } = await guard(bus, { computer: "c1" });
    await second.begin();
    await wait(50);
    expect(second.clash()).toMatchObject({ live: true, sameComputer: true });
    expect(clashMessage(second.clash()!, ["laptop"]).message).toMatch(/another whisp up on this computer is running/);

    // A restart: the first one stopped, so its old beacons don't count.
    await first.stop();
    await second.stop();
    const { g: again } = await guard(bus, { computer: "c1" });
    await again.begin();
    await wait(50);
    expect(again.clash()).toBeUndefined();
  });

  it("another computer that went away without saying so counts for a while; one that stopped doesn't", async () => {
    const bus = new MemoryBus();
    const { g: crashed, t } = await guard(bus, { computer: "c1", host: "old-mbp" });
    await crashed.begin();
    await crashed.run();
    await t.stop(); // gone without a "gone"
    const { g: newcomer } = await guard(bus, { computer: "c2" });
    await newcomer.begin();
    await wait(50);
    expect(newcomer.clash()).toMatchObject({ host: "old-mbp", live: false });
    expect(clashMessage(newcomer.clash()!, ["laptop"]).message).toMatch(/was running \d+ s ago/);

    const bus2 = new MemoryBus();
    const { g: stopped } = await guard(bus2, { computer: "c1" });
    await stopped.begin();
    await stopped.run();
    await stopped.stop();
    const { g: next } = await guard(bus2, { computer: "c2" });
    await next.begin();
    await wait(50);
    expect(next.clash()).toBeUndefined();
  });

  it("the running one is told when another starts anyway (--force)", async () => {
    const bus = new MemoryBus();
    const seen: SlotClash[] = [];
    const { g: running } = await guard(bus, { computer: "c1", onClash: (c) => seen.push(c) });
    await running.begin();
    await running.run();
    const { g: forced } = await guard(bus, { computer: "c2", host: "other-mbp" });
    await forced.begin();
    await forced.run();
    await wait(50);
    expect(seen).toEqual([expect.objectContaining({ host: "other-mbp", live: true, sameComputer: false })]);
  });

  it("whisp up refuses to start a machine another computer is running, unless --force", async () => {
    const team = parseTeam(`
lead: lead
board: demo
agents:
  lead: { machine: laptop, github: a }
  dev:  { machine: desktop, github: b }
tasks:
  - { id: t1, title: First, assignee: lead }
`);
    const bus = new MemoryBus();
    const fakeAgent = { bin: process.execPath, args: () => ["-e", `console.log(JSON.stringify({type:"result",subtype:"success"}))`] };
    const make = (home: string, extra: Partial<ConstructorParameters<typeof TeamHost>[0]> = {}) => {
      const dir = mkdtempSync(join(tmpdir(), "whisper-slot-"));
      const h = new TeamHost({ repoDir: dir, slug: "acme/x", team, machine: "laptop", env: { WHISPER_HOME: join(dir, home) }, transport: () => new MemoryTransport(bus), agentCommand: fakeAgent, worktrees: false, openBrowser: false, ...extra });
      hosts.push(h);
      return h;
    };
    const first = make("home-a");
    await first.start();
    const second = make("home-b");
    const err = await second.start().then(() => undefined, (e: Error & { fix?: string }) => e);
    expect(err?.message).toMatch(/another computer \(.+\) is running the "laptop" machine on this board/);
    expect(err?.fix).toMatch(/--machine <desktop>.*--force/);

    const warned: string[] = [];
    first.on("log", (l: { text?: string } | string) => warned.push(typeof l === "string" ? l : (l.text ?? "")));
    const forced = make("home-c", { force: true });
    await forced.start();
    await wait(100);
    expect(warned.join("\n")).toMatch(/another computer .* just started the "laptop" machine/);
  });
});
