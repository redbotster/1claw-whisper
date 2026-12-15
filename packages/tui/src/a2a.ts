import { chmod, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { serve } from "@hono/node-server";
import { randomBytes, toB64u } from "@1claw/whisper-core";
import { bridgeFor, type A2ABridge, type ExposeOptions } from "@1claw/whisper-a2a";
import type { WhisperAgent } from "@1claw/whisper-sdk";

export const DEFAULT_A2A_PORT = 7788;

export interface A2AEndpoint {
  /** The identity A2A calls from this endpoint go out as. */
  agent: WhisperAgent;
  bridge: A2ABridge;
  /** http://127.0.0.1:<port>: contacts' agents are under /agents/<contact>/. */
  url: string;
  token: string;
  port: number;
  /** Serves an A2A agent to this identity's contacts (and remembers it across restarts), or stops. */
  setExpose(e: ExposeOptions | undefined): Promise<void>;
  close(): Promise<void>;
}

/**
 * The TUI's local A2A endpoint (Google's Agent2Agent protocol): every contact's exposed agent becomes an
 * A2A agent on loopback, behind a bearer token. Same port and token as last time, so clients keep working.
 */
export async function serveA2A(agent: WhisperAgent, dir: string, o: { port?: number; exposeAllowed?: boolean } = {}): Promise<A2AEndpoint> {
  const endpointFile = join(dir, "a2a-endpoint.json");
  const configFile = join(dir, "a2a.json");
  const saved = await readFile(endpointFile, "utf8").then((t) => JSON.parse(t) as { port: number; token: string }).catch(() => undefined);
  const token = saved?.token ?? toB64u(randomBytes(24));
  const bridge = bridgeFor(agent);
  const app = bridge.app({ token });
  const listen = (port: number) =>
    new Promise<ReturnType<typeof serve>>((resolve, reject) => {
      const s = serve({ fetch: app.fetch, hostname: "127.0.0.1", port }, () => resolve(s));
      s.once("error", reject);
    });
  const wanted = o.port ?? saved?.port ?? DEFAULT_A2A_PORT;
  const server = await listen(wanted).catch(() => listen(0)); // taken: any free port
  const port = (server.address() as { port: number }).port;
  await writeFile(endpointFile, JSON.stringify({ port, token }), { mode: 0o600 });
  await chmod(endpointFile, 0o600);

  if (o.exposeAllowed !== false) {
    const cfg = await readFile(configFile, "utf8").then((t) => JSON.parse(t) as { expose?: ExposeOptions }).catch(() => undefined);
    if (cfg?.expose) {
      try {
        bridge.setExpose(cfg.expose);
      } catch {
        // a bad saved URL: ignore it, /a2a expose replaces it
      }
    }
  }
  return {
    agent,
    bridge,
    url: `http://127.0.0.1:${port}`,
    token,
    port,
    setExpose: async (e) => {
      if (o.exposeAllowed === false) throw new Error("not here: in whisper up, A2A agents are served from the a2a: section of team.yml");
      bridge.setExpose(e);
      // Credentials stay out of the file: only the URL and who may call.
      await writeFile(configFile, JSON.stringify({ expose: e ? { url: e.url, allow: e.allow } : undefined }, null, 2), { mode: 0o600 });
    },
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

/** "verified", "any" or "alice,bob". */
export function parseAllow(s: string | undefined): ExposeOptions["allow"] {
  if (!s || s === "verified") return "verified";
  if (s === "any") return "any";
  return s.split(",").map((x) => x.trim()).filter(Boolean);
}
