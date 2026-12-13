import path from "node:path";
import { defineConfig } from "vitest/config";

// The disposable runner injects an approved loopback URL. Never load dotenv.
export default defineConfig({ envDir: false, resolve: { alias: { "@": path.resolve("src"), "server-only": path.resolve("node_modules/next/dist/compiled/server-only/empty.js") } },
  test: { setupFiles: ["./scripts/vitest-db-timeouts.setup.ts"], include: ["src/lib/live-purchase-broadcasts.db.test.ts", "src/lib/live-private-chat-storage.db.test.ts"], fileParallelism: false } });
