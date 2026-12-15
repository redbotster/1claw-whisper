#!/usr/bin/env node
// Supervisor for the TUI. It runs the real app (main.js) as a child that owns the terminal, and starts
// it again, fresh from disk, when the app exits with RESTART_CODE (after /upgrade rebuilt it).
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const RESTART_CODE = 75;
const main = process.env.WHISPER_TUI_MAIN ?? fileURLToPath(new URL("./main.js", import.meta.url));

// The child has the terminal in raw mode, so Ctrl-C reaches it as a key; ignore the signal here.
process.on("SIGINT", () => {});
let child: ReturnType<typeof spawn> | undefined;
for (const sig of ["SIGTERM", "SIGHUP"] as const) process.on(sig, () => (child ? child.kill(sig) : process.exit(1)));

for (;;) {
  child = spawn(process.execPath, [...process.execArgv, main, ...process.argv.slice(2)], {
    stdio: "inherit",
    env: { ...process.env, WHISPER_TUI_SUPERVISED: "1" },
  });
  const code = await new Promise<number>((r) => child!.on("exit", (c, s) => r(c ?? (s ? 128 : 1))));
  if (code !== RESTART_CODE) process.exit(code);
  process.stderr.write("whisper: restarting with the new build…\n");
}
