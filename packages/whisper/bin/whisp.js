#!/usr/bin/env node
// `npx @1claw/whisper up`: the whisp CLI (also installed as whisp-link) from @1claw/whisper-tui.
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
const pkg = createRequire(import.meta.url).resolve("@1claw/whisper-tui/package.json");
await import(pathToFileURL(join(dirname(pkg), "dist", "cli.js")).href);
