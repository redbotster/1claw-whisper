/**
 * A minimal A2A v1.0 agent (Google's @a2a-js/sdk) to try the bridge with: it answers "echo: <text>".
 *   pnpm tsx examples/a2a-echo-agent.ts        # http://localhost:41241
 *   whisper-a2a --expose http://localhost:41241
 */
import express from "express";
import { AGENT_CARD_PATH, A2A_PROTOCOL_VERSION, TaskState, type AgentCard } from "@a2a-js/sdk";
import { AgentEvent, DefaultRequestHandler, InMemoryTaskStore, type AgentExecutor } from "@a2a-js/sdk/server";
import { agentCardHandler, jsonRpcHandler, restHandler, UserBuilder } from "@a2a-js/sdk/server/express";

const port = Number(process.env.PORT ?? 41241);
const base = `http://localhost:${port}`;

const executor: AgentExecutor = {
  cancelTask: async () => {},
  async execute({ taskId, contextId, userMessage }, bus) {
    const now = () => new Date().toISOString();
    const input = userMessage.parts.map((p) => (p.content?.$case === "text" ? p.content.value : "")).join("");
    bus.publish(AgentEvent.task({ id: taskId, contextId, status: { state: TaskState.TASK_STATE_WORKING, timestamp: now(), message: undefined }, artifacts: [], history: [userMessage], metadata: {} }));
    bus.publish(
      AgentEvent.artifactUpdate({
        taskId,
        contextId,
        artifact: { artifactId: "reply", name: "reply", description: "", parts: [{ content: { $case: "text", value: `echo: ${input}` }, metadata: undefined, filename: "", mediaType: "text/plain" }], metadata: {}, extensions: [] },
        append: false,
        lastChunk: true,
        metadata: {},
      }),
    );
    bus.publish(AgentEvent.statusUpdate({ taskId, contextId, status: { state: TaskState.TASK_STATE_COMPLETED, timestamp: now(), message: undefined }, metadata: {} }));
    bus.finished();
  },
};

const card = {
  name: "Echo",
  description: "Answers every message with echo: <your text>",
  supportedInterfaces: [
    { url: `${base}/a2a/jsonrpc`, protocolBinding: "JSONRPC", tenant: "", protocolVersion: A2A_PROTOCOL_VERSION },
    { url: `${base}/a2a/rest`, protocolBinding: "HTTP+JSON", tenant: "", protocolVersion: A2A_PROTOCOL_VERSION },
  ],
  version: "1.0.0",
  capabilities: { streaming: true, pushNotifications: false, extensions: [], extendedAgentCard: false },
  securitySchemes: {},
  securityRequirements: [],
  defaultInputModes: ["text"],
  defaultOutputModes: ["text"],
  skills: [{ id: "echo", name: "Echo", description: "Repeats your text", tags: ["demo"], examples: ["hello"], inputModes: ["text"], outputModes: ["text"], securityRequirements: [] }],
  documentationUrl: "",
  signatures: [],
} as unknown as AgentCard;

const handler = new DefaultRequestHandler(card, new InMemoryTaskStore(), executor);
const app = express();
app.use(`/${AGENT_CARD_PATH}`, agentCardHandler({ agentCardProvider: handler }));
app.use("/a2a/jsonrpc", jsonRpcHandler({ requestHandler: handler, userBuilder: UserBuilder.noAuthentication }));
app.use("/a2a/rest", restHandler({ requestHandler: handler, userBuilder: UserBuilder.noAuthentication }));
app.listen(port, () => console.log(`Echo A2A agent on ${base}  (card: ${base}/${AGENT_CARD_PATH})`));
