import path from "node:path";
import { defineConfig } from "vitest/config";
import { assertLocalTestDatabase } from "./scripts/local-database-safety";

const databaseUrl = process.env.DATABASE_URL;
const directUrl = process.env.DIRECT_URL;
const schema = process.env.G7_ANALYTICS_AUTHENTICITY_SCHEMA;

assertLocalTestDatabase("DATABASE_URL", databaseUrl);
assertLocalTestDatabase("DIRECT_URL", directUrl);
if (!schema || !/^g7_13_[a-f0-9]{16}$/u.test(schema)) {
  throw new Error("[g7_analytics_authenticity_db] disposable schema marker is invalid");
}
if (new URL(databaseUrl).searchParams.get("schema") !== schema || new URL(directUrl).searchParams.get("schema") !== schema) {
  throw new Error("[g7_analytics_authenticity_db] database URLs do not match the disposable schema marker");
}

export default defineConfig({
  envDir: false,
  resolve: { alias: { "@": path.resolve(__dirname, "src"), "server-only": path.resolve(__dirname, "node_modules/next/dist/compiled/server-only/empty.js") } },
  test: {
    setupFiles: ["./scripts/vitest-db-timeouts.setup.ts"],
    include: ["src/lib/analytics-authenticity.db.test.ts"],
    fileParallelism: false,
    env: {
      DATABASE_URL: databaseUrl,
      DIRECT_URL: directUrl,
      G7_ANALYTICS_AUTHENTICITY_SCHEMA: schema,
    },
  },
});
