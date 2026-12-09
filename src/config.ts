import { existsSync, readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { z } from "zod";

const databasePath = z.string().refine(
  (value) => value.trim().length > 0 && !value.includes("\0"),
  "Expected a non-empty SQLite path without NUL characters",
);
const databaseSchema = z.object({
  // DATABASE_PATH is documented in .env.example. SQLITE_DB_PATH overrides it for explicit runs.
  DATABASE_PATH: databasePath.default("./data/lark-bot.db"),
  SQLITE_DB_PATH: databasePath.optional(),
}).transform(({ DATABASE_PATH, SQLITE_DB_PATH }) => ({
  dbPath: SQLITE_DB_PATH ?? DATABASE_PATH,
}));

const nonBlank = z.string().trim().min(1);
const httpUrl = z.url({ protocol: /^https?$/ });
const dailyCron = z.string().regex(
  /^[0-5]?\d[ \t]+(?:[01]?\d|2[0-3])[ \t]+\*[ \t]+\*[ \t]+\*$/,
  "Expected a daily cron expression M H * * * (minute 0–59, hour 0–23)",
);
const appSchema = z.object({
  NODE_ENV: z.enum(["production", "development", "test"]).default("production"),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),
  CRON_PUSH: dailyCron.default("0 8 * * *"),
  HISTORY_FEISHU_APP_ID: nonBlank,
  HISTORY_FEISHU_APP_SECRET: nonBlank,
  ENGLISH_FEISHU_APP_ID: nonBlank,
  ENGLISH_FEISHU_APP_SECRET: nonBlank,
  LLM_BASE_URL: httpUrl.default("https://api.deepseek.com"),
  LLM_API_KEY: nonBlank,
  LLM_MODEL: nonBlank.default("deepseek-flash"),
  OMNI_BASE_URL: httpUrl.default("https://dashscope.aliyuncs.com/compatible-mode/v1"),
  OMNI_API_KEY: nonBlank,
  OMNI_MODEL: nonBlank.default("qwen3.5-omni-flash"),
  VOLC_TTS_APP_ID: nonBlank,
  VOLC_TTS_ACCESS_TOKEN: nonBlank,
  VOLC_TTS_CLUSTER: nonBlank.default("volcano_tts"),
  HISTORY_TTS_VOICE: nonBlank.default("zh_male_jingqiang_moon_bigtts"),
  ENGLISH_TTS_VOICE: nonBlank.default("en_female_amanda_mars_bigtts"),
});

function readEnv(): NodeJS.ProcessEnv {
  if (!existsSync(".env")) return process.env;
  return { ...parseEnv(readFileSync(".env", "utf8")), ...process.env };
}

export function loadDbConfig(env: NodeJS.ProcessEnv = readEnv()) {
  return databaseSchema.parse(env);
}

export function loadConfig(env: NodeJS.ProcessEnv = readEnv()) {
  const app = appSchema.parse(env);
  return {
    ...loadDbConfig(env),
    nodeEnv: app.NODE_ENV,
    logLevel: app.LOG_LEVEL,
    cronPush: app.CRON_PUSH,
    bots: {
      history: {
        appId: app.HISTORY_FEISHU_APP_ID,
        appSecret: app.HISTORY_FEISHU_APP_SECRET,
        voiceType: app.HISTORY_TTS_VOICE,
      },
      english: {
        appId: app.ENGLISH_FEISHU_APP_ID,
        appSecret: app.ENGLISH_FEISHU_APP_SECRET,
        voiceType: app.ENGLISH_TTS_VOICE,
      },
    },
    llm: { baseURL: app.LLM_BASE_URL, apiKey: app.LLM_API_KEY, model: app.LLM_MODEL },
    omni: { baseURL: app.OMNI_BASE_URL, apiKey: app.OMNI_API_KEY, model: app.OMNI_MODEL },
    volcTts: {
      appId: app.VOLC_TTS_APP_ID,
      accessToken: app.VOLC_TTS_ACCESS_TOKEN,
      cluster: app.VOLC_TTS_CLUSTER,
    },
  };
}
