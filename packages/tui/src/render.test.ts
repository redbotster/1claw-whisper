import { afterEach, describe, expect, it } from "vitest";
import { MemoryStore } from "@1claw/whisper-core";
import { MemoryBus, MemoryTransport } from "@1claw/whisper-transport-memory";
import { Coordinator, WhisperAgent, type WireEvent } from "@1claw/whisper-sdk";
import { fit, renderFrame, type FrameState } from "./render.js";

const agents: WhisperAgent[] = [];
afterEach(async () => Promise.all(agents.splice(0).map((a) => a.stop())));
const settle = () => new Promise((r) => setTimeout(r, 50));

describe("TUI render", () => {
  it("fit truncates and pads by visible width", () => {
    expect(fit([["hello", "bold"], [" world", ""]], 8, false)).toBe("hello w…");
    expect(fit([["hi", ""]], 5, false)).toBe("hi   ");
  });

  it("renders wire and plaintext side by side, never showing group secrets", async () => {
    const bus = new MemoryBus();
    const mk = async (name: string) => {
      const a = await WhisperAgent.start({ name, store: new MemoryStore(), transports: [new MemoryTransport(bus)] });
      agents.push(a);
      return a;
    };
    const [laptop, desktop] = [await mk("laptop"), await mk("desktop")];
    await laptop.addContact(desktop.cardString, { alias: "desktop" });
    await desktop.addContact(laptop.cardString, { alias: "laptop" });
    const rows: WireEvent[] = [];
    laptop.on("wire", (e) => rows.push(e));

    await laptop.sendText("desktop", "hello from the laptop", { waitForAck: true, ackTimeoutMs: 2000 });
    const joined = new Promise((r) => desktop.once("group", r));
    const b = await new Coordinator(laptop).openProject({ repo: "acme/widget", members: ["desktop"] });
    await joined;
    await settle();
    await new Coordinator(desktop).claim("acme/widget", { paths: ["src/auth/"] });
    await settle();

    const names = new Map([[desktop.id, "desktop"], [`group:${b.groupId}`, "acme/widget"]]);
    const seq = new Map(rows.filter((r) => r.messageId).map((r) => [r.messageId!, r.seq]));
    const st: FrameState = {
      header: { name: "laptop", id: laptop.id, fingerprint: laptop.fingerprint, transport: "memory", target: "desktop" },
      rows, showNoise: false, view: "split", scroll: 0, notices: [], input: "hi", selfId: laptop.id,
      names: (id) => names.get(id) ?? id.slice(0, 8), seqOf: (id) => seq.get(id),
    };
    const frame = renderFrame(st, 150, 32, false);
    console.log(frame.join("\n"));
    const text = frame.join("\n");
    expect(frame).toHaveLength(32);
    expect(frame.every((l) => [...l].length === 150)).toBe(true);
    expect(text).toContain("hello from the laptop");
    expect(text).toMatch(/delivered: #\d+/);
    expect(text).toContain("secret hidden");
    expect(text).toContain("src/auth/");
    const secret = (await laptop.store.get<{ secrets: Record<string, string> }>(`group/${b.groupId}`))!.secrets["0"]!;
    expect(text).not.toContain(secret.slice(0, 12));

    // Ctrl-E: decrypted on the left. In the messages view the ciphertext moves to the right; next to the
    // agents view, the left pane is plaintext only.
    const half = (f: string[], side: "l" | "r") => f.map((l) => (side === "l" ? l.slice(0, 74) : l.slice(75))).join("\n");
    const swapped = renderFrame({ ...st, leftMode: "plain" }, 150, 32, false);
    expect(half(swapped, "l")).toContain("hello from the laptop");
    expect(half(swapped, "l")).not.toMatch(/OUT dm/);
    expect(half(swapped, "r")).toMatch(/OUT dm/);
    expect(half(swapped, "r")).not.toContain("hello from the laptop");
    const withAgents = renderFrame({ ...st, leftMode: "plain", view: "agents", agentsPanel: [[["TEAM x", "bold"]]] }, 150, 32, false);
    expect(half(withAgents, "l")).toContain("hello from the laptop");
    expect(half(withAgents, "r")).toContain("TEAM x");
    expect(half(renderFrame(st, 150, 32, false), "l")).toMatch(/OUT dm/);
  });
});

describe("terminal widths", () => {
  it("counts emoji and CJK as two columns, so lines never spill into the next row", async () => {
    const { fit, textWidth } = await import("./render.js");
    expect(textWidth("💬 hi")).toBe(5);
    expect(textWidth("⚑ PR #5")).toBe(7);
    expect(textWidth("✓ ok")).toBe(4);
    expect(textWidth("日本")).toBe(4);
    expect(textWidth("👩‍💻")).toBe(2);
    expect(textWidth("❤️")).toBe(2);
    for (const w of [5, 10, 11, 40]) {
      const line = fit([["💬 Now the CLI tests and the CLI itself. 日本語 ", ""], ["→ ✓", "gray"]], w, false);
      expect(textWidth(line)).toBe(w);
    }
  });
});
