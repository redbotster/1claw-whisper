// Test fixture (not built into dist): a real A2A v1.0 agent made with Google's SDK.
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import express from "express";
import { AGENT_CARD_PATH, A2A_PROTOCOL_VERSION, TaskState, type AgentCard, type Message } from "@a2a-js/sdk";
import { AgentEvent, DefaultRequestHandler, InMemoryTaskStore, type AgentExecutor } from "@a2a-js/sdk/server";
import { agentCardHandler, jsonRpcHandler, restHandler, UserBuilder } from "@a2a-js/sdk/server/express";

const text = (m: Message | undefined) => (m?.parts ?? []).map((p) => (p.content?.$case === "text" ? p.content.value : "")).join("");

/** A real A2A v1.0 agent, built with Google's SDK: replies "echo: <text>" as an artifact. */
/** "slow:<ms> text" waits before answering. */
export async function startEchoAgent(cleanup: Array<() => unknown>, o: { streaming?: boolean } = {}): Promise<string> {
  const executor: AgentExecutor = {
    cancelTask: async () => {},
    async execute(ctx, bus) {
      const { taskId, contextId, userMessage } = ctx;
      const now = () => new Date().toISOString();
      bus.publish(AgentEvent.task({ id: taskId, contextId, status: { state: TaskState.TASK_STATE_SUBMITTED, timestamp: now(), message: undefined }, artifacts: [], history: [userMessage], metadata: {} }));
      bus.publish(AgentEvent.statusUpdate({ taskId, contextId, status: { state: TaskState.TASK_STATE_WORKING, timestamp: now(), message: undefined }, metadata: {} }));
      let input = text(userMessage);
      const slow = /^slow:(\d+) /.exec(input);
      if (slow) {
        await new Promise((r) => setTimeout(r, Number(slow[1])));
        input = input.slice(slow[0].length);
      }
      const reply = input.startsWith("big:") ? "x".repeat(Number(input.slice(4))) : `echo: ${input}`;
      bus.publish(
        AgentEvent.artifactUpdate({
          taskId,
          contextId,
          artifact: { artifactId: "a1", name: "reply", description: "", parts: [{ content: { $case: "text", value: reply }, metadata: undefined, filename: "", mediaType: "text/plain" }], metadata: {}, extensions: [] },
          append: false,
          lastChunk: true,
          metadata: {},
        }),
      );
      bus.publish(AgentEvent.statusUpdate({ taskId, contextId, status: { state: TaskState.TASK_STATE_COMPLETED, timestamp: now(), message: undefined }, metadata: {} }));
      bus.finished();
    },
  };
  const app = express();
  const server: Server = await new Promise((r) => {
    const s = app.listen(0, "127.0.0.1", () => r(s));
  });
  const port = (server.address() as AddressInfo).port;
  const card: AgentCard = {
    name: "Echo",
    description: "Echoes text",
    supportedInterfaces: [
      { url: `http://localhost:${port}/a2a/jsonrpc`, protocolBinding: "JSONRPC", tenant: "", protocolVersion: A2A_PROTOCOL_VERSION },
      { url: `http://localhost:${port}/a2a/rest`, protocolBinding: "HTTP+JSON", tenant: "", protocolVersion: A2A_PROTOCOL_VERSION },
      { url: `localhost:${port + 1}`, protocolBinding: "GRPC", tenant: "", protocolVersion: A2A_PROTOCOL_VERSION },
    ],
    provider: undefined,
    version: "1.0.0",
    capabilities: { streaming: o.streaming ?? true, pushNotifications: true, extensions: [], extendedAgentCard: false },
    securitySchemes: {},
    securityRequirements: [],
    defaultInputModes: ["text"],
    defaultOutputModes: ["text"],
    skills: [],
    documentationUrl: "",
    signatures: [],
  } as unknown as AgentCard;
  const handler = new DefaultRequestHandler(card, new InMemoryTaskStore(), executor);
  app.use(`/${AGENT_CARD_PATH}`, agentCardHandler({ agentCardProvider: handler }));
  app.use("/a2a/jsonrpc", jsonRpcHandler({ requestHandler: handler, userBuilder: UserBuilder.noAuthentication }));
  app.use("/a2a/rest", restHandler({ requestHandler: handler, userBuilder: UserBuilder.noAuthentication }));
  app.get("/secret", (_req, res) => void res.send("should never be reachable"));
  cleanup.push(() => new Promise((r) => server.close(r)));
  return `http://127.0.0.1:${port}`;
}

