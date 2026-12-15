import { logosFromEnv } from "@1claw/whisper-transport-logos";
const t = logosFromEnv(process.env, { connectTimeoutMs: 15000 });
try { await t.start(); console.log("ok", t.status().detail); } catch (e) { console.log("fail", e.message); }
await t.stop(); process.exit(0);
