#!/usr/bin/env node
/**
 * `pnpm check`: checks everything Whisper needs on this machine and says how to fix what is missing.
 * Safe to run while a TUI is open: it never opens the profile's store.
 */
import { execFile } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { randomBytes, toHex } from "@1claw/whisper-core";
import { profileDir } from "@1claw/whisper-sdk";
import { logosFromEnv } from "@1claw/whisper-transport-logos";

const env = process.env;
const color = process.stdout.isTTY;
const c = (code: string, s: string) => (color ? `\x1b[${code}m${s}\x1b[0m` : s);
let problems = 0;
const ok = (s: string) => console.log(`  ${c("32", "✓")} ${s}`);
const info = (s: string) => console.log(`  ${c("90", "-")} ${c("90", s)}`);
const bad = (s: string, fix: string) => {
  problems++;
  console.log(`  ${c("31", "✗")} ${s}\n      ${c("33", "fix:")} ${fix}`);
};
const run = (cmd: string, args: string[]) =>
  new Promise<{ ok: boolean; out: string }>((r) => execFile(cmd, args, { timeout: 10_000 }, (e, out, err) => r({ ok: !e, out: `${out}${err}`.trim() })));
const exists = (p: string) => stat(p).then(() => true, () => false);

const profile = env.WHISPER_PROFILE ?? "default";
console.log(c("1", `Whisper check (profile "${profile}")`));

// ------------------------------------------------------------------ runtime
const major = Number(process.versions.node.split(".")[0]);
major >= 22 ? ok(`Node ${process.versions.node}`) : bad(`Node ${process.versions.node} is too old`, "install Node 22 or newer");

// ------------------------------------------------------------------ profile + TUI
const dir = profileDir(env);
if (await exists(join(dir, "store.bin"))) ok(`identity stored in ${dir}`);
else info(`no identity yet in ${dir}: one is created the first time you run the TUI or MCP server`);

const mcpFile = join(dir, "mcp.json");
const cfg = await readFile(mcpFile, "utf8").then((t) => JSON.parse(t) as { mcpServers: { whisper: { url: string } } }).catch(() => undefined);
if (cfg) {
  const url = cfg.mcpServers.whisper.url;
  const res = await fetch(url, { method: "POST", signal: AbortSignal.timeout(3000) }).catch(() => undefined);
  if (res?.status === 401) ok(`TUI running, agents can attach at ${url} (/mcp in the TUI shows how)`);
  else bad(`${mcpFile} exists but nothing answers at ${url}`, `the TUI exited uncleanly: start it again (WHISPER_PROFILE=${profile} pnpm tui)`);
} else info(`no TUI running for this profile (start one with WHISPER_PROFILE=${profile} WHISPER_NAME=<name> pnpm tui)`);

// ------------------------------------------------------------------ tools agents use
const claude = await run("claude", ["--version"]);
claude.ok ? ok(`Claude Code ${claude.out.split("\n")[0]}`) : bad("Claude Code CLI not found", "npm install -g @anthropic-ai/claude-code, then run 'claude' once to sign in");
const gh = await run("gh", ["api", "user", "-q", ".login"]);
if (gh.ok) ok(`gh signed in as ${gh.out}`);
else if (/ENOENT|not found/i.test(gh.out)) bad("GitHub CLI (gh) not found", "brew install gh && gh auth login (agents use it for branches and PRs)");
else bad("gh is not signed in", "gh auth login");

// ------------------------------------------------------------------ network
if ((env.WHISPER_TRANSPORTS ?? "logos").split(",").some((t) => t.trim() === "logos" || t.trim() === "waku")) {
  console.log(c("90", "  … connecting to Logos (up to 25 s)"));
  const t0 = Date.now();
  const logos = logosFromEnv(env, { connectTimeoutMs: 25_000 });
  try {
    await logos.start();
    ok(`Logos peers found in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
    // Round trip on a throwaway topic: proves both sending (LightPush) and receiving (Filter) work from here.
    const topic = `doctor-${toHex(randomBytes(8))}`;
    const got = new Promise<number>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timeout")), 15_000);
      void logos.subscribe(topic, () => {
        clearTimeout(timer);
        resolve(Date.now());
      });
    });
    await new Promise((r) => setTimeout(r, 1500)); // let the filter subscription settle
    const sent = Date.now();
    await logos.publish(topic, randomBytes(64));
    const at = await got.catch(() => 0);
    at ? ok(`Logos round trip in ${at - sent} ms (send and receive both work)`) : bad("sent a test message but it never came back", "the Filter peer may be flaky: run doctor again; if it persists, run your own node (see \"Your own node\" in the README)");
  } catch (e) {
    bad(`could not reach Logos: ${(e as Error).message}`, "outbound wss on port 443 must be allowed (corporate VPNs and some Wi-Fi block it); or run your own node: docker compose up -d, then set WHISPER_LOGOS_PEERS, _CLUSTER and _SHARD as the README's \"Your own node\" says");
  } finally {
    await logos.stop().catch(() => {});
  }
}

console.log(problems ? c("31", `\n${problems} problem(s) found.`) : c("32", "\nAll good."));
process.exit(problems ? 1 : 0);
