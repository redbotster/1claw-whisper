import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { applyUpdate, checkForUpdate, type Step } from "./upgrade.js";

const sh = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: "pipe" }).toString().trim();
const commit = (dir: string, file: string, text: string, msg: string) => {
  writeFileSync(join(dir, file), text);
  sh(dir, "add", file);
  sh(dir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", msg);
};

/** An upstream repo, a checkout of it, and a second clone to push new commits from. */
function setup() {
  const root = mkdtempSync(join(tmpdir(), "whisper-upgrade-"));
  const origin = join(root, "origin.git");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  const pusher = join(root, "pusher");
  execFileSync("git", ["clone", "-q", origin, pusher], { stdio: "pipe" });
  commit(pusher, "version.txt", "1\n", "v1");
  sh(pusher, "push", "-q", "origin", "HEAD:main");
  const checkout = join(root, "checkout");
  execFileSync("git", ["clone", "-q", origin, checkout], { stdio: "pipe" });
  const release = (v: string) => {
    commit(pusher, "version.txt", `${v}\n`, `v${v}`);
    sh(pusher, "push", "-q", "origin", "HEAD:main");
  };
  return { checkout, release };
}
const ok: Step[] = [["node", ["-e", "require('fs').writeFileSync('built.txt', require('fs').readFileSync('version.txt'))"]]];
const lines: string[] = [];
const log = (l: string) => lines.push(l);

describe("self-upgrade", () => {
  it("sees new upstream commits and fast-forwards + builds", async () => {
    const { checkout, release } = setup();
    expect((await checkForUpdate(checkout))?.behind).toBe(0);
    release("2");
    release("3");
    const u = await checkForUpdate(checkout);
    expect(u).toMatchObject({ behind: 2, ahead: 0, dirty: 0, branch: "main", upstream: "origin/main" });
    expect(u?.incoming).toEqual(["v3", "v2"]);
    const r = await applyUpdate(checkout, log, ok);
    expect(r.from).not.toBe(r.to);
    expect(readFileSync(join(checkout, "built.txt"), "utf8")).toBe("3\n");
    expect((await checkForUpdate(checkout))?.behind).toBe(0);
    expect(await applyUpdate(checkout, log, ok)).toEqual({ from: r.to, to: r.to }); // nothing to do
  });

  it("refuses local changes and local commits", async () => {
    const { checkout, release } = setup();
    release("2");
    writeFileSync(join(checkout, "version.txt"), "mine\n");
    await expect(applyUpdate(checkout, log, ok)).rejects.toThrow(/local changes/);
    sh(checkout, "checkout", "--", "version.txt");
    commit(checkout, "local.txt", "x", "local work");
    await expect(applyUpdate(checkout, log, ok)).rejects.toThrow(/local commit/);
  });

  it("force rebuilds without pulling when there are local changes, and rebuilds when there is nothing to pull", async () => {
    const { checkout, release } = setup();
    release("2");
    writeFileSync(join(checkout, "version.txt"), "mine\n");
    const r = await applyUpdate(checkout, log, ok, { force: true });
    expect(r).toMatchObject({ rebuilt: true });
    expect(r.from).toBe(r.to); // not pulled
    expect(readFileSync(join(checkout, "built.txt"), "utf8")).toBe("mine\n"); // built what's on disk, changes kept
    sh(checkout, "checkout", "--", "version.txt");
    await applyUpdate(checkout, log, ok); // normal: pulls v2
    writeFileSync(join(checkout, "built.txt"), "stale");
    expect(await applyUpdate(checkout, log, ok, { force: true })).toMatchObject({ rebuilt: true });
    expect(readFileSync(join(checkout, "built.txt"), "utf8")).toBe("2\n");
  });

  it("rolls back to the old commit when the build fails", async () => {
    const { checkout, release } = setup();
    const before = sh(checkout, "rev-parse", "HEAD");
    release("2");
    const failing: Step[] = [["node", ["-e", "process.exit(require('fs').readFileSync('version.txt','utf8').trim()==='2'?3:0)"]]];
    await expect(applyUpdate(checkout, log, failing)).rejects.toThrow(/exit 3/);
    expect(sh(checkout, "rev-parse", "HEAD")).toBe(before);
    expect(readFileSync(join(checkout, "version.txt"), "utf8")).toBe("1\n");
  });

  it("is a no-op outside a git checkout", async () => {
    expect(await checkForUpdate(mkdtempSync(join(tmpdir(), "whisper-nogit-")))).toBeUndefined();
  });
});

describe("supervisor", () => {
  it("starts the app again after exit code 75, and passes other exit codes through", () => {
    const dir = mkdtempSync(join(tmpdir(), "whisper-sup-"));
    const fake = join(dir, "main.mjs");
    const counter = join(dir, "runs");
    writeFileSync(counter, "0");
    // Exits 75 twice (as after /upgrade), then 7.
    writeFileSync(fake, `import fs from "node:fs"; const n = +fs.readFileSync(${JSON.stringify(counter)}, "utf8") + 1;
fs.writeFileSync(${JSON.stringify(counter)}, String(n)); if (process.env.WHISPER_TUI_SUPERVISED !== "1") process.exit(9); process.exit(n < 3 ? 75 : 7);`);
    const bin = fileURLToPath(new URL("../dist/bin.js", import.meta.url));
    const r = spawnSync(process.execPath, [bin], { env: { ...process.env, WHISPER_TUI_MAIN: fake }, encoding: "utf8" });
    expect(r.status).toBe(7);
    expect(readFileSync(counter, "utf8")).toBe("3");
    expect(r.stderr.match(/restarting with the new build/g)).toHaveLength(2);
  });
});
