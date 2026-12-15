import { defineConfig } from "vitest/config";
import { fileURLToPath } from "node:url";

const pkg = (name: string) => fileURLToPath(new URL(`./packages/${name}/src/index.ts`, import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      "@1claw/whisper-core": pkg("core"),
      "@1claw/whisper-transport-memory": pkg("transport-memory"),
      "@1claw/whisper-transport-logos": pkg("transport-logos"),
      "@1claw/whisper-sdk": pkg("sdk"),
      "@1claw/whisper-api": pkg("api"),
      "@1claw/whisper-a2a": pkg("a2a"),
      "@1claw/whisper-mcp": pkg("mcp"),
      "@1claw/whisper-tui": pkg("tui"),
    },
  },
  test: { include: ["packages/*/src/**/*.test.ts", "test/**/*.test.ts"], testTimeout: 15000 },
});
