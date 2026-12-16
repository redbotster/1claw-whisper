import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { randomUUID, timingSafeEqual } from "node:crypto";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import type { WhisperAgent } from "@1claw/whisper-sdk";
import { createMcpServer, type McpServerOptions } from "./server.js";

export interface McpHttpOptions {
  /** Bearer token clients must send. */
  token: string;
  /** 0 picks a free port. */
  port?: number;
  /** Loopback only by default; the token is the only protection. */
  host?: string;
  onSessionChange?: (sessions: number) => void;
  /** Passed to createMcpServer (e.g. the person's confirmation step on an operator endpoint). */
  server?: McpServerOptions;
}

export interface McpHttpHandle {
  url: string;
  port: number;
  sessions(): number;
  close(): Promise<void>;
}

/**
 * Serves the Whisper MCP tools over Streamable HTTP for an agent that is
 * already running (e.g. inside the TUI), so a coding agent can use the same
 * identity, contacts and groups that a human is watching.
 */
export async function serveMcpHttp(agent: WhisperAgent, o: McpHttpOptions): Promise<McpHttpHandle> {
  if (o.token.length < 16) throw new Error("MCP token must be at least 16 characters");
  const host = o.host ?? "127.0.0.1";
  const expected = Buffer.from(`Bearer ${o.token}`);
  const transports = new Map<string, StreamableHTTPServerTransport>();
  /** Last request time per session: clients often exit without closing their session. */
  const lastSeen = new Map<string, number>();
  const ACTIVE_MS = 3 * 60_000;
  const active = () => [...lastSeen.values()].filter((t) => Date.now() - t < ACTIVE_MS).length;
  let reported = 0;
  const report = () => {
    const n = active();
    if (n !== reported) {
      reported = n;
      o.onSessionChange?.(n);
    }
  };
  const sweep = setInterval(() => {
    for (const [id, t] of lastSeen) {
      if (Date.now() - t > 30 * 60_000) {
        lastSeen.delete(id);
        void transports.get(id)?.close().catch(() => {});
        transports.delete(id);
      }
    }
    report();
  }, 15_000);
  sweep.unref();
  let port = o.port ?? 0;

  const authorized = (req: IncomingMessage) => {
    const got = Buffer.from(req.headers.authorization ?? "");
    return got.length === expected.length && timingSafeEqual(got, expected);
  };
  const fail = (res: ServerResponse, status: number, message: string) => {
    res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message }, id: null }));
  };
  const readBody = (req: IncomingMessage) =>
    new Promise<unknown>((resolve, reject) => {
      let size = 0;
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => {
        size += c.length;
        if (size > 1024 * 1024) reject(new Error("body too large"));
        else chunks.push(c);
      });
      req.on("end", () => {
        try {
          resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : undefined);
        } catch (e) {
          reject(e);
        }
      });
      req.on("error", reject);
    });

  const server = createServer(async (req, res) => {
    try {
      if (!req.url?.startsWith("/mcp")) return fail(res, 404, "not found");
      if (!authorized(req)) return fail(res, 401, "unauthorized");
      const sid = req.headers["mcp-session-id"];
      const existing = typeof sid === "string" ? transports.get(sid) : undefined;
      if (existing && typeof sid === "string") {
        lastSeen.set(sid, Date.now());
        report();
      }
      if (req.method === "POST") {
        const body = await readBody(req);
        if (existing) return await existing.handleRequest(req, res, body);
        // Unknown session (e.g. the host restarted): 404 tells the client to start a new session (MCP spec).
        if (sid) return fail(res, 404, "session not found");
        if (!isInitializeRequest(body)) return fail(res, 400, "no valid session");
        const transport: StreamableHTTPServerTransport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => randomUUID(),
          enableDnsRebindingProtection: true,
          allowedHosts: [`127.0.0.1:${port}`, `localhost:${port}`],
          onsessioninitialized: (id) => {
            transports.set(id, transport);
            lastSeen.set(id, Date.now());
            report();
          },
        });
        transport.onclose = () => {
          if (transport.sessionId && transports.delete(transport.sessionId)) {
            lastSeen.delete(transport.sessionId);
            report();
          }
        };
        await createMcpServer(agent, o.server).connect(transport);
        return await transport.handleRequest(req, res, body);
      }
      if ((req.method === "GET" || req.method === "DELETE") && existing) return await existing.handleRequest(req, res);
      return fail(res, sid ? 404 : 400, sid ? "session not found" : "no valid session");
    } catch (e) {
      if (!res.headersSent) fail(res, 400, (e as Error).message);
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => resolve());
  });
  port = (server.address() as { port: number }).port;
  return {
    url: `http://${host}:${port}/mcp`,
    port,
    /** Sessions with a request in the last 3 minutes. */
    sessions: () => active(),
    close: async () => {
      clearInterval(sweep);
      for (const t of transports.values()) await t.close().catch(() => {});
      transports.clear();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}
