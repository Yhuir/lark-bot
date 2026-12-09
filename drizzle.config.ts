import { defineConfig } from "drizzle-kit";
import { loadDbConfig } from "./src/config.js";

export default defineConfig({
  dialect: "sqlite",
  schema: ["./src/platform/db.ts", "./src/capabilities/learning/schema.ts"],
  out: "./drizzle",
  dbCredentials: { url: loadDbConfig().dbPath },
});
