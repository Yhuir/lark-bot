import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { createEnglishBotPlugin } from "./bots/english/index.js";
import { createHistoryBriefBotPlugin } from "./bots/history-brief/index.js";
import { createHistoryBotPlugin } from "./bots/history/index.js";
import { loadHistoryLibraryFromEntries } from "./bots/history/library.js";
import { loadConfig } from "./config.js";
import { createAiClient } from "./platform/ai/llm.js";
import { openDb, runMigrations } from "./platform/db.js";
import { createLogger } from "./platform/logger.js";
import { PlatformRuntime } from "./platform/runtime.js";

const config = loadConfig();
const logger = createLogger(config.logLevel);
const libraryPath = config.historyLibraryPath;
const libraryFiles = statSync(libraryPath, { throwIfNoEntry: false }) === undefined ? []
  : readdirSync(libraryPath, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
    .map(({ name }) => name).sort();
if (libraryFiles.length === 0) {
  logger.warn({ path: libraryPath }, "历史分集库尚未导入，请运行 pnpm history:import。");
}
const library = loadHistoryLibraryFromEntries(libraryFiles.map((fileName) => ({
  fileName, rawText: readFileSync(join(libraryPath, fileName), "utf8"),
})));
const db = openDb(config.dbPath);
let runtimeOwnsDb = false;

try {
  runMigrations(db);
  const ai = createAiClient({ llm: config.llm, omni: config.omni, volcTts: config.volcTts });
  const runtime = new PlatformRuntime({ db, ai, logger });
  runtime.register(createHistoryBotPlugin({ ...config.bots.history, cronPush: config.cronPush, library }));
  runtime.register(createEnglishBotPlugin({ ...config.bots.english, cronPush: config.cronPush }));
  if (config.bots.historyBrief) {
    runtime.register(createHistoryBriefBotPlugin({ ...config.bots.historyBrief, cronPush: config.cronPush }));
  } else {
    logger.info({ botId: "history-brief" }, "未配置 HISTORY_BRIEF_FEISHU_APP_ID / HISTORY_BRIEF_FEISHU_APP_SECRET，跳过启动。");
  }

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
