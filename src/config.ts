import { existsSync, readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { z } from "zod";

const databasePath = z.string().refine(
  (value) => value.trim().length > 0 && !value.includes("\0"),
  "Expected a non-empty SQLite path without NUL characters",
);
const databaseSchema = z.object({
  DATABASE_PATH: databasePath.default("./data/lark-bot.db"),
});

const nonBlank = z.string().trim().min(1);
const optionalNonBlank = z.string().trim().optional().transform((value) => value || undefined);
const httpUrl = z.url({ protocol: /^https?$/ });
const dailyCron = z.string().regex(
  /^[0-5]?\d[ \t]+(?:[01]?\d|2[0-3])[ \t]+\*[ \t]+\*[ \t]+\*$/,
  "Expected a daily cron expression M H * * * (minute 0–59, hour 0–23)",
);
const appSchema = databaseSchema.extend({
  NODE_ENV: z.enum(["production", "development", "test"]).default("production"),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),
  CRON_PUSH: dailyCron.default("0 8 * * *"),
  HISTORY_LIBRARY_PATH: nonBlank.default("./data/history-library"),
  HISTORY_FEISHU_APP_ID: nonBlank,
  HISTORY_FEISHU_APP_SECRET: nonBlank,
  ENGLISH_FEISHU_APP_ID: nonBlank,
  ENGLISH_FEISHU_APP_SECRET: nonBlank,
  HISTORY_BRIEF_FEISHU_APP_ID: optionalNonBlank,
  HISTORY_BRIEF_FEISHU_APP_SECRET: optionalNonBlank,
  LLM_BASE_URL: httpUrl.default("https://api.deepseek.com"),
  LLM_API_KEY: nonBlank,
  LLM_MODEL: nonBlank.default("deepseek-flash"),
  OMNI_BASE_URL: httpUrl.default("https://dashscope.aliyuncs.com/compatible-mode/v1"),
  OMNI_API_KEY: nonBlank,
  OMNI_MODEL: nonBlank.default("qwen3.5-omni-flash"),
  VOLC_TTS_API_KEY: nonBlank,
  VOLC_TTS_RESOURCE_ID: nonBlank.default("seed-tts-2.0"),
  HISTORY_TTS_VOICE: nonBlank.default("zh_male_m191_uranus_bigtts"),
  ENGLISH_TTS_VOICE: nonBlank.default("en_female_dacey_uranus_bigtts"),
  HISTORY_BRIEF_TTS_VOICE: optionalNonBlank,
}).superRefine(({ HISTORY_BRIEF_FEISHU_APP_ID: appId, HISTORY_BRIEF_FEISHU_APP_SECRET: appSecret }, ctx) => {
  if ((appId === undefined) === (appSecret === undefined)) return;
  const missing = appId === undefined ? "HISTORY_BRIEF_FEISHU_APP_ID" : "HISTORY_BRIEF_FEISHU_APP_SECRET";
  ctx.addIssue({ code: "custom", path: [missing], message: `${missing} must be set with the other history-brief credential` });
});

function readEnv(): NodeJS.ProcessEnv {
  if (!existsSync(".env")) return process.env;
  return { ...parseEnv(readFileSync(".env", "utf8")), ...process.env };
}

export function loadDbConfig(env: NodeJS.ProcessEnv = readEnv()) {
  return { dbPath: databaseSchema.parse(env).DATABASE_PATH };
}

export function loadConfig(env: NodeJS.ProcessEnv = readEnv()) {
  const app = appSchema.parse(env);
  const { HISTORY_BRIEF_FEISHU_APP_ID: briefAppId, HISTORY_BRIEF_FEISHU_APP_SECRET: briefAppSecret } = app;
  return {
    dbPath: app.DATABASE_PATH,
    nodeEnv: app.NODE_ENV,
    logLevel: app.LOG_LEVEL,
    cronPush: app.CRON_PUSH,
    historyLibraryPath: app.HISTORY_LIBRARY_PATH,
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
      historyBrief: briefAppId === undefined || briefAppSecret === undefined ? undefined : {
        appId: briefAppId,
        appSecret: briefAppSecret,
        voiceType: app.HISTORY_BRIEF_TTS_VOICE ?? app.HISTORY_TTS_VOICE,
      },
    },
    llm: { baseURL: app.LLM_BASE_URL, apiKey: app.LLM_API_KEY, model: app.LLM_MODEL },
    omni: { baseURL: app.OMNI_BASE_URL, apiKey: app.OMNI_API_KEY, model: app.OMNI_MODEL },
    volcTts: {
      apiKey: app.VOLC_TTS_API_KEY,
      resourceId: app.VOLC_TTS_RESOURCE_ID,
    },
  };
}
