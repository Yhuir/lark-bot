import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  learningEpisodes, learningFsrsCards, learningSubmissions, learningTracks,
} from "../../src/capabilities/learning/schema.js";
import { loadConfig, loadDbConfig } from "../../src/config.js";
import {
  type AppDb, hasProcessedEvent, openDb, processedEvents, pruneProcessedEvents,
  recordProcessedEvent, runMigrations,
} from "../../src/platform/db.js";

const requiredEnv = {
  HISTORY_FEISHU_APP_ID: "cli_history",
  HISTORY_FEISHU_APP_SECRET: "history-test-secret",
  ENGLISH_FEISHU_APP_ID: "cli_english",
  ENGLISH_FEISHU_APP_SECRET: "english-test-secret",
  LLM_API_KEY: "llm-test-key",
  OMNI_API_KEY: "omni-test-key",
  VOLC_TTS_API_KEY: "tts-test-key",
};

test("reports missing credentials and invalid database paths together by variable name", () => {
  assert.throws(() => loadConfig({ DATABASE_PATH: "  " }), (error: unknown) => {
    assert.ok(error instanceof Error);
    for (const key of Object.keys(requiredEnv)) assert.match(error.message, new RegExp(key));
    assert.match(error.message, /DATABASE_PATH/);
    return true;
  });
  assert.throws(() => loadConfig({ ...requiredEnv, OMNI_API_KEY: "  " }), /OMNI_API_KEY/);
  assert.throws(() => loadConfig({ ...requiredEnv, LLM_BASE_URL: "ftp://example.com" }), /LLM_BASE_URL/);
});

test("uses the Volcengine 2.0 resource and speaker defaults and validates credentials", () => {
  const config = loadConfig(requiredEnv);
  assert.deepEqual(config.volcTts, { apiKey: "tts-test-key", resourceId: "seed-tts-2.0" });
  assert.equal(config.bots.history.voiceType, "zh_male_m191_uranus_bigtts");
  assert.equal(config.bots.english.voiceType, "en_female_dacey_uranus_bigtts");
  assert.equal(loadConfig({ ...requiredEnv, VOLC_TTS_RESOURCE_ID: " seed-icl-2.0 " }).volcTts.resourceId, "seed-icl-2.0");
  assert.throws(() => loadConfig({ ...requiredEnv, VOLC_TTS_API_KEY: "  " }), /VOLC_TTS_API_KEY/);
  assert.throws(() => loadConfig({ ...requiredEnv, VOLC_TTS_RESOURCE_ID: "  " }), /VOLC_TTS_RESOURCE_ID/);
});

test("allows only a single daily cron at a concrete minute and hour", () => {
  assert.equal(loadConfig(requiredEnv).cronPush, "0 8 * * *");
  for (const cron of ["0 0 * * *", "59 23 * * *"]) {
    assert.equal(loadConfig({ ...requiredEnv, CRON_PUSH: cron }).cronPush, cron);
  }
  for (const cron of ["", "0 24 * * *", "60 8 * * *", "*/15 8 * * *", "0 8 * * 1", "0 0 8 * * *"]) {
    assert.throws(() => loadConfig({ ...requiredEnv, CRON_PUSH: cron }), /CRON_PUSH/, cron);
  }
});

test("resolves the database path without requiring service credentials", () => {
  assert.deepEqual(loadDbConfig({}), { dbPath: "./data/lark-bot.db" });
  assert.equal(loadConfig(requiredEnv).dbPath, "./data/lark-bot.db");
  const env = { DATABASE_PATH: "configured.db" };
  assert.equal(loadDbConfig(env).dbPath, "configured.db");
  assert.equal(loadConfig({ ...requiredEnv, ...env }).dbPath, "configured.db");
  assert.throws(() => loadDbConfig({ DATABASE_PATH: "invalid\0.db" }), /DATABASE_PATH/);
});

function withFileDb(check: (db: AppDb) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "lark-bot-db-"));
  try {
    const { dbPath } = loadDbConfig({ DATABASE_PATH: join(dir, "nested", "test.db") });
    const db = openDb(dbPath);
    try {
      runMigrations(db);
      check(db);
    } finally {
      db.$client.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("opens a real file in WAL mode and applies the single five-table migration twice safely", () => {
  withFileDb((db) => {
    runMigrations(db);
    const sqlite = db.$client;
    assert.equal(sqlite.pragma("journal_mode", { simple: true }), "wal");
    assert.equal(sqlite.pragma("synchronous", { simple: true }), 1);
    assert.equal(sqlite.pragma("foreign_keys", { simple: true }), 1);
    assert.equal(sqlite.pragma("busy_timeout", { simple: true }), 5_000);
    assert.equal(sqlite.pragma("temp_store", { simple: true }), 2);
    const applicationTables = sqlite.prepare<[], { name: string }>(`
      SELECT name FROM sqlite_master
      WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name != '__drizzle_migrations'
      ORDER BY name
    `).all().map(({ name }) => name);
    assert.deepEqual(applicationTables, [
      "learning_episodes", "learning_fsrs_cards", "learning_submissions", "learning_tracks", "processed_events",
    ]);
    assert.deepEqual(sqlite.prepare('SELECT count(*) AS total FROM "__drizzle_migrations"').get(), { total: 1 });
  });
});

test("stores strategy-defined levels on tracks and episodes", () => {
  withFileDb((db) => {
    const track = db.insert(learningTracks).values({
      botId: "japanese", chatId: "chat", openId: "open", topic: "topic", level: "N5", createdAt: 1, updatedAt: 1,
    }).returning().get();
    const episode = db.insert(learningEpisodes).values({
      trackId: track.id, botId: track.botId, orderIndex: 1, title: "title", focusSummary: "summary", generatedLevel: "N5",
    }).returning().get();
    assert.equal(track.level, "N5");
    assert.equal(episode.generatedLevel, "N5");
  });
});

test("enforces foreign keys and scoped unique keys in the migrated tables", () => {
  withFileDb((db) => {
    const track = { botId: "history", chatId: "chat", openId: "open", topic: "topic", createdAt: 1, updatedAt: 1 };
    const history = db.insert(learningTracks).values(track).returning().get();
    assert.equal(history.status, "active");
    assert.throws(() => db.insert(learningTracks).values(track).run(), { code: "SQLITE_CONSTRAINT_UNIQUE" });
    db.insert(learningTracks).values([
      { ...track, status: "archived" }, { ...track, status: "archived" }, { ...track, status: "completed" },
    ]).run();
    const english = db.insert(learningTracks).values({ ...track, botId: "english" }).returning().get();

    const episode = { trackId: history.id, botId: "history", orderIndex: 1, title: "title", focusSummary: "summary" };
    const first = db.insert(learningEpisodes).values(episode).returning().get();
    assert.equal(first.status, "planned");
    assert.throws(() => db.insert(learningEpisodes).values(episode).run(), { code: "SQLITE_CONSTRAINT_UNIQUE" });
    db.insert(learningEpisodes).values({ ...episode, trackId: english.id, botId: "english" }).run();
    assert.throws(() => db.insert(learningEpisodes).values({ ...episode, trackId: -1 }).run(), {
      code: "SQLITE_CONSTRAINT_FOREIGNKEY",
    });

    const submission = {
      episodeId: first.id, botId: "history", kind: "text", contentText: "answer", sourceMessageId: "msg", createdAt: 1,
    } as const;
    db.insert(learningSubmissions).values(submission).run();
    assert.throws(() => db.insert(learningSubmissions).values({ ...submission, episodeId: -1 }).run(), {
      code: "SQLITE_CONSTRAINT_FOREIGNKEY",
    });

    const card = {
      botId: "history", trackId: history.id, cardKey: "key", prompt: "question", reference: "answer", dueAt: 1,
    };
    assert.equal(db.insert(learningFsrsCards).values(card).returning().get().episodeId, null);
    assert.throws(() => db.insert(learningFsrsCards).values(card).run(), { code: "SQLITE_CONSTRAINT_UNIQUE" });
    db.insert(learningFsrsCards).values({ ...card, botId: "english", trackId: english.id }).run();
    assert.throws(() => db.insert(learningFsrsCards).values({ ...card, cardKey: "other", trackId: -1 }).run(), {
      code: "SQLITE_CONSTRAINT_FOREIGNKEY",
    });
    assert.throws(() => db.insert(learningFsrsCards).values({ ...card, cardKey: "other", episodeId: -1 }).run(), {
      code: "SQLITE_CONSTRAINT_FOREIGNKEY",
    });
    const dueIndex = db.$client.prepare<[], { name: string }>("PRAGMA index_info('idx_fsrs_bot_due')").all();
    assert.deepEqual(dueIndex.map(({ name }) => name), ["bot_id", "due_at"]);
  });
});

test("deduplicates per Bot, rolls back with the caller, and expires events older than seven days", () => {
  withFileDb((db) => {
    assert.equal(hasProcessedEvent(db, "history", "message"), false);
    assert.throws(() => db.transaction((tx) => {
      assert.equal(recordProcessedEvent(tx, "history", "message", 1), true);
      assert.equal(hasProcessedEvent(tx, "history", "message"), true);
      throw new Error("rollback");
    }), /rollback/);
    assert.equal(hasProcessedEvent(db, "history", "message"), false);

    assert.equal(recordProcessedEvent(db, "history", "message", 1), true);
    assert.equal(recordProcessedEvent(db, "history", "message", 2), false);
    assert.equal(recordProcessedEvent(db, "english", "message", 2), true);
    assert.deepEqual(db.select().from(processedEvents).orderBy(processedEvents.processedAt).all(), [
      { eventId: "history:msg:message", botId: "history", processedAt: 1 },
      { eventId: "english:msg:message", botId: "english", processedAt: 2 },
    ]);
    assert.equal(pruneProcessedEvents(db, 7 * 86_400_000 + 2), 1);
    assert.equal(hasProcessedEvent(db, "history", "message"), false);
    assert.equal(hasProcessedEvent(db, "english", "message"), true);
  });
});
