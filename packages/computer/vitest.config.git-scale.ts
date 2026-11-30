// Workerd-backed runner for git on a large repository: a real Workspace
// in a SQLite-backed Durable Object that holds 20,000 files.

import { resolve } from "node:path";

import { cloudflareTest } from "@cloudflare/vitest-pool-workers";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./tests/wrangler.git-scale.jsonc" },
    }),
  ],
  resolve: {
    alias: [
      // Match the package build.
      { find: "pako", replacement: resolve(import.meta.dirname, "src/git/pako-zlib-shim.ts") },
      {
        find: "sha.js/sha1.js",
        replacement: resolve(import.meta.dirname, "src/git/sha1-crypto-shim.ts"),
      },
    ],
  },
  test: {
    globals: true,
    include: ["tests/git-scale.test.ts"],
    testTimeout: 300_000,
    hookTimeout: 300_000,
  },
});
