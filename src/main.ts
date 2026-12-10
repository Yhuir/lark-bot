import { createEnglishBotPlugin } from "./bots/english/index.js";
import { createHistoryBotPlugin } from "./bots/history/index.js";
import { loadConfig } from "./config.js";
import { createAiClient } from "./platform/ai/llm.js";
import { openDb, runMigrations } from "./platform/db.js";
import { createLogger } from "./platform/logger.js";
import { PlatformRuntime } from "./platform/runtime.js";

const config = loadConfig();
const logger = createLogger(config.logLevel);
const db = openDb(config.dbPath);
let runtimeOwnsDb = false;

try {
  runMigrations(db);
  const ai = createAiClient({ llm: config.llm, omni: config.omni, volcTts: config.volcTts });
  const runtime = new PlatformRuntime({ db, ai, logger });
  runtime.register(createHistoryBotPlugin({ ...config.bots.history, cronPush: config.cronPush }));
  runtime.register(createEnglishBotPlugin({ ...config.bots.english, cronPush: config.cronPush }));

  let stopping = false;
  async function shutdown(signal: NodeJS.Signals): Promise<void> {
    if (stopping) return;
    stopping = true;
    logger.info({ signal }, "Runtime shutdown requested");
    const { timedOut } = await runtime.shutdown(15_000);
    process.exit(timedOut ? 1 : 0);
  }

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  runtimeOwnsDb = true;
  await runtime.start();
} finally {
  if (!runtimeOwnsDb) db.$client.close();
}
