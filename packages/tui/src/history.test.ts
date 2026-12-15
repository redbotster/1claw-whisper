import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { MemoryStore } from "@1claw/whisper-core";
import { MemoryBus, MemoryTransport } from "@1claw/whisper-transport-memory";
import { WhisperAgent } from "@1claw/whisper-sdk";
import { runTui } from "./app.js";

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const f of cleanup.splice(0).reverse()) await f();
});
const until = async (f: () => boolean, ms = 5000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (f()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("timed out");
};

function screen() {
  const stdin = Object.assign(new PassThrough(), { isTTY: false, setRawMode: () => {} }) as unknown as NodeJS.ReadStream;
  let last = "";
  const stdout = Object.assign(new PassThrough(), { columns: 150, rows: 30, write: (d: string) => ((last = d), true) }) as unknown as NodeJS.WriteStream;
  const key = (name: string, str?: string) => stdin.emit("keypress", str, { name });
  // One command at a time: Enter is ignored while the last command still runs.
  const type = async (line: string) => {
    for (const ch of line) key(ch, ch);
    key("return");
    await new Promise((r) => setTimeout(r, 300));
  };
  return { stdin, stdout, key, type, text: () => last.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, ""), input: () => last.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").split("\r\n").at(-1) ?? "" };
}

describe("TUI history", () => {
  it("shows earlier messages after a restart, and recalls earlier commands with Up/Down", async () => {
    const bus = new MemoryBus();
    const store = new MemoryStore();
    const mk = (name: string, s = new MemoryStore()) => WhisperAgent.start({ name, store: s, transports: [new MemoryTransport(bus)] });
    let me = await mk("me", store);
    const bob = await mk("bob");
    cleanup.push(() => bob.stop());
    await me.addContact(bob.cardString, { alias: "bob" });
    await bob.addContact(me.cardString, { alias: "me" });
    await me.sendText("bob", "remember this one", { waitForAck: true, ackTimeoutMs: 2000 });
    await bob.sendText(me.id, "and my reply", { waitForAck: true, ackTimeoutMs: 2000 });
    await me.stop();

    // "Restart": a new process on the same store sees the conversation, marked as earlier.
    me = await mk("me", store);
    cleanup.push(() => me.stop());
    const historyFile = join(mkdtempSync(join(tmpdir(), "whisper-hist-")), "tui-history");
    let s = screen();
    let tui = runTui(me, { stdin: s.stdin, stdout: s.stdout, historyFile });
    await until(() => s.text().includes("and my reply"));
    expect(s.text()).toContain("remember this one");
    expect(s.text()).toContain("earlier: from the encrypted store");
    await s.type("/to bob");
    await s.type("a message, not kept on disk");
    await s.type("/who");
    await s.type("/quit");
    await tui;
    expect(readFileSync(historyFile, "utf8")).toBe("/to bob\n/who\n");

    s = screen();
    tui = runTui(me, { stdin: s.stdin, stdout: s.stdout, historyFile });
    await until(() => s.text().length > 0);
    s.key("up");
    await until(() => s.input().includes("/who"));
    s.key("up");
    await until(() => s.input().includes("/to bob"));
    s.key("down");
    s.key("down");
    await until(() => s.input().trim() === ">");
    await s.type("/quit");
    await tui;
  });
});
