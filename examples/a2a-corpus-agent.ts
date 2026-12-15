/**
 * "corpus": an A2A agent (Google's @a2a-js/sdk) that hands out test material for text tools:
 * tricky inputs, grouped by what they probe, and public-domain sample texts. Deterministic, no LLM.
 *   pnpm tsx examples/a2a-corpus-agent.ts        # http://localhost:41242
 * Ask it "edge cases" (optionally naming areas: tokenize, count, phrases) or "sample pride" / "sample raven".
 */
import express from "express";
import { AGENT_CARD_PATH, A2A_PROTOCOL_VERSION, TaskState, type AgentCard } from "@a2a-js/sdk";
import { AgentEvent, DefaultRequestHandler, InMemoryTaskStore, type AgentExecutor } from "@a2a-js/sdk/server";
import { agentCardHandler, jsonRpcHandler, restHandler, UserBuilder } from "@a2a-js/sdk/server/express";

const port = Number(process.env.PORT ?? 41242);
const base = `http://localhost:${port}`;

/** Inputs only: what the right answer is depends on the caller's spec. Each note says what it probes. */
const EDGE = {
  tokenize: [
    { id: "E-TOK-1", input: "Don't stop—believin'", probes: "an em dash between words; a trailing apostrophe" },
    { id: "E-TOK-2", input: "'tis the season ''' ok", probes: "leading and trailing apostrophes; a token that is only apostrophes" },
    { id: "E-TOK-3", input: "Café CAFÉ café", probes: "lowercasing precomposed accented letters" },
    { id: "E-TOK-4", input: "naïve naïve", probes: "a decomposed letter (i + combining diaeresis U+0308) next to the precomposed one: is a combining mark a letter?" },
    { id: "E-TOK-5", input: "İstanbul ISTANBUL", probes: "capital I with dot above: lowercasing in the \"en\" locale adds a combining dot (U+0307); does that happen before or after splitting?" },
    { id: "E-TOK-6", input: "x² 3.14 1,000 ½", probes: "superscript and fraction digits (Unicode category N); decimal points and thousands separators" },
    { id: "E-TOK-7", input: "I ❤️ JS 🚀!", probes: "emoji and variation selectors between words" },
    { id: "E-TOK-8", input: "東京 is 東京", probes: "CJK letters with no spaces inside a word" },
    { id: "E-TOK-9", input: "’Tis curly’s", probes: "typographic apostrophes (U+2019) instead of ASCII '" },
    { id: "E-TOK-10", input: " \n\t   ", probes: "whitespace only, including a no-break space" },
  ],
  count: [
    { id: "E-CNT-1", input: "b a c a b c", probes: "three-way tie: order among equal counts" },
    { id: "E-CNT-2", input: "zebra école apple", probes: "tie order with an accented word: locale order vs code-point order" },
    { id: "E-CNT-3", input: "The the THE cat", options: { stopwords: ["The"] }, probes: "a stop word given in mixed case" },
    { id: "E-CNT-4", input: "a bb ccc", options: [{ top: 0 }, { top: 1.5 }, { minLength: 0 }, { top: "2" }], probes: "invalid options: each should be rejected, naming the option" },
    { id: "E-CNT-5", input: "a a bb", options: { top: 5 }, probes: "top larger than the number of distinct words" },
  ],
  phrases: [
    { id: "E-PHR-1", input: "the end. Start again", options: { n: 2 }, probes: "a phrase across a sentence boundary" },
    { id: "E-PHR-2", input: "one two three four", options: { n: 5 }, probes: "fewer words than n" },
    { id: "E-PHR-3", input: "the cat sat on the mat", options: { n: 2, stopwords: "english" }, probes: "phrases that contain a stop word" },
    { id: "E-PHR-4", input: "a b c", options: [{ n: 1 }, { n: 6 }, { n: 2.5 }, { n: "2" }], probes: "n out of range or not an integer" },
    { id: "E-PHR-5", input: "Go go GO go", options: { n: 2 }, probes: "repeated phrases that differ only in case" },
  ],
};

const SAMPLES: Record<string, { title: string; text: string }> = {
  pride: {
    title: "Jane Austen, Pride and Prejudice (1813), opening (public domain)",
    text: "It is a truth universally acknowledged, that a single man in possession of a good fortune, must be in want of a wife. However little known the feelings or views of such a man may be on his first entering a neighbourhood, this truth is so well fixed in the minds of the surrounding families, that he is considered the rightful property of some one or other of their daughters.",
  },
  raven: {
    title: "Edgar Allan Poe, The Raven (1845), first stanza (public domain)",
    text: "Once upon a midnight dreary, while I pondered, weak and weary,\nOver many a quaint and curious volume of forgotten lore—\nWhile I nodded, nearly napping, suddenly there came a tapping,\nAs of some one gently rapping, rapping at my chamber door.\n“’Tis some visitor,” I muttered, “tapping at my chamber door—\nOnly this and nothing more.”",
  },
};

/** JSON with every non-ASCII character as \uXXXX: combining marks and look-alikes can't get lost in copying. */
const asciiJson = (v: unknown) => JSON.stringify(v, null, 2).replace(/[^\x20-\x7e\n]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);

function answer(question: string): { name: string; text: string } {
  const q = question.toLowerCase();
  const sample = /sample\s+(\w+)/.exec(q)?.[1];
  if (sample) {
    const s = SAMPLES[sample];
    return s ? { name: `sample-${sample}`, text: `${s.title}\n\n${s.text}` } : { name: "error", text: `No sample "${sample}". Samples: ${Object.keys(SAMPLES).join(", ")}.` };
  }
  if (/edge|tricky|test/.test(q)) {
    const areas = (Object.keys(EDGE) as Array<keyof typeof EDGE>).filter((a) => q.includes(a) || q.includes(a.slice(0, 5)));
    const pick = areas.length ? areas : (Object.keys(EDGE) as Array<keyof typeof EDGE>);
    const cases = Object.fromEntries(pick.map((a) => [a, EDGE[a]]));
    return {
      name: "edge-cases",
      text: `Edge cases (${pick.join(", ")}). Inputs only: work out the expected result from your own spec. JSON strings use escapes, so U+0308 and friends survive copying.\n\n${asciiJson(cases)}`,
    };
  }
  return {
    name: "help",
    text: `I hand out test material for text tools. Ask for "edge cases" (all areas, or name some: ${Object.keys(EDGE).join(", ")}), or "sample <name>" (${Object.keys(SAMPLES).join(", ")}).`,
  };
}

const executor: AgentExecutor = {
  cancelTask: async () => {},
  async execute({ taskId, contextId, userMessage }, bus) {
    const now = () => new Date().toISOString();
    const q = userMessage.parts.map((p) => (p.content?.$case === "text" ? p.content.value : "")).join(" ");
    bus.publish(AgentEvent.task({ id: taskId, contextId, status: { state: TaskState.TASK_STATE_WORKING, timestamp: now(), message: undefined }, artifacts: [], history: [userMessage], metadata: {} }));
    const a = answer(q);
    console.log(`${now()} "${q.slice(0, 80)}" → ${a.name}`);
    bus.publish(
      AgentEvent.artifactUpdate({
        taskId,
        contextId,
        artifact: { artifactId: a.name, name: a.name, description: "", parts: [{ content: { $case: "text", value: a.text }, metadata: undefined, filename: "", mediaType: "text/plain" }], metadata: {}, extensions: [] },
        append: false,
        lastChunk: true,
        metadata: {},
      }),
    );
    bus.publish(AgentEvent.statusUpdate({ taskId, contextId, status: { state: TaskState.TASK_STATE_COMPLETED, timestamp: now(), message: undefined }, metadata: {} }));
    bus.finished();
  },
};

const skill = (id: string, name: string, description: string, examples: string[]) => ({ id, name, description, tags: ["testing", "text"], examples, inputModes: ["text"], outputModes: ["text"], securityRequirements: [] });
const card = {
  name: "corpus",
  description: "Test material for text tools: tricky inputs by area, and public-domain sample texts",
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
  skills: [
    skill("edge-cases", "Edge cases", "Tricky inputs for tokenizing, counting and phrases, each with what it probes (inputs only)", ["edge cases", "edge cases for tokenize and phrases"]),
    skill("samples", "Sample texts", "Short public-domain passages: pride, raven", ["sample pride", "sample raven"]),
  ],
  documentationUrl: "",
  signatures: [],
} as unknown as AgentCard;

const handler = new DefaultRequestHandler(card, new InMemoryTaskStore(), executor);
const app = express();
app.use(`/${AGENT_CARD_PATH}`, agentCardHandler({ agentCardProvider: handler }));
app.use("/a2a/jsonrpc", jsonRpcHandler({ requestHandler: handler, userBuilder: UserBuilder.noAuthentication }));
app.use("/a2a/rest", restHandler({ requestHandler: handler, userBuilder: UserBuilder.noAuthentication }));
app.listen(port, () => console.log(`corpus A2A agent on ${base}  (card: ${base}/${AGENT_CARD_PATH})`));
