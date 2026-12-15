import { describe, expect, it } from "vitest";
import type { Board } from "@1claw/whisper-sdk";
import { renderBoard } from "./server.js";

describe("renderBoard", () => {
  it("shows what to do for tasks still ahead, not for finished ones", () => {
    const task = (taskId: string, status: string) => ({ taskId, title: taskId.toUpperCase(), status, description: `How to do ${taskId}\nstep two` });
    const b = { name: "p", groupId: "g", members: [], tasks: [task("open", "open"), task("done", "done")], prs: [], claims: [], superseded: [], rejected: [], violations: [], activity: [], decisions: [] } as unknown as Board;
    const out = renderBoard(b, new Map());
    expect(out).toContain('open "OPEN"');
    expect(out).toContain("    How to do open\n    step two");
    expect(out).not.toContain("How to do done");
  });
});
