import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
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

test("keeps history-brief disabled when its Feishu credentials are unset or blank", () => {
  assert.equal(loadConfig(requiredEnv).bots.historyBrief, undefined);
  assert.equal(loadConfig({
    ...requiredEnv, HISTORY_BRIEF_FEISHU_APP_ID: "", HISTORY_BRIEF_FEISHU_APP_SECRET: " \t ",
    HISTORY_BRIEF_TTS_VOICE: "unused-voice",
  }).bots.historyBrief, undefined);
});

test("enables history-brief with both Feishu credentials and inherits or overrides the history voice", () => {
  const env = {
    ...requiredEnv, HISTORY_BRIEF_FEISHU_APP_ID: " cli_brief ", HISTORY_BRIEF_FEISHU_APP_SECRET: " brief-secret ",
  };
  assert.deepEqual(loadConfig(env).bots.historyBrief, {
    appId: "cli_brief", appSecret: "brief-secret", voiceType: loadConfig(requiredEnv).bots.history.voiceType,
  });
  assert.equal(loadConfig({
    ...env, HISTORY_TTS_VOICE: "history-custom", HISTORY_BRIEF_TTS_VOICE: "  ",
  }).bots.historyBrief?.voiceType, "history-custom");
  assert.equal(loadConfig({
    ...env, HISTORY_TTS_VOICE: "history-custom", HISTORY_BRIEF_TTS_VOICE: " brief-custom ",
  }).bots.historyBrief?.voiceType, "brief-custom");
});

test("reports the missing variable when only one history-brief credential is set", () => {
  assert.throws(() => loadConfig({
    ...requiredEnv, HISTORY_BRIEF_FEISHU_APP_ID: "cli_brief", HISTORY_BRIEF_FEISHU_APP_SECRET: " ",
  }), /HISTORY_BRIEF_FEISHU_APP_SECRET/);
  assert.throws(() => loadConfig({
    ...requiredEnv, HISTORY_BRIEF_FEISHU_APP_SECRET: "brief-secret",
  }), /HISTORY_BRIEF_FEISHU_APP_ID/);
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

test("opens a real file in WAL mode and applies the five-table migrations twice safely", () => {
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
    assert.deepEqual(sqlite.prepare('SELECT count(*) AS total FROM "__drizzle_migrations"').get(), { total: 2 });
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
      botId: "history", openId: history.openId, trackId: history.id, cardKey: "key", prompt: "question", reference: "answer", dueAt: 1,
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
    const dueIndex = db.$client.prepare<[], { name: string }>("PRAGMA index_info('idx_fsrs_bot_user_due')").all();
    assert.deepEqual(dueIndex.map(({ name }) => name), ["bot_id", "open_id", "due_at"]);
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

test("upgrades populated 0000 atomically, backfills card owners and preserves every FSRS field", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "lark-legacy-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "meta"));
  const journal = JSON.parse(readFileSync(new URL("../../drizzle/meta/_journal.json", import.meta.url), "utf8"));
  writeFileSync(join(dir, "meta/_journal.json"), JSON.stringify({ ...journal, entries: journal.entries.slice(0, 1) }));
  copyFileSync(new URL("../../drizzle/0000_initial.sql", import.meta.url), join(dir, "0000_initial.sql"));
  const db = openDb(join(dir, "legacy.db"));
  const sqlite = db.$client;
  t.after(() => sqlite.close());
  migrate(db, { migrationsFolder: dir });
  sqlite.exec(`
    INSERT INTO learning_tracks (id, bot_id, open_id, chat_id, topic, status, created_at, updated_at)
    VALUES (10,'history','alice','a','old','archived',1,1), (20,'history','bob','b','current','active',2,2);
    INSERT INTO learning_episodes (id,track_id,bot_id,order_index,title,focus_summary,due_card_ids_json)
    VALUES (71,10,'history',1,'episode','focus','[42]');
    INSERT INTO learning_fsrs_cards (id,bot_id,track_id,episode_id,card_key,prompt,reference,due_at,
      stability,difficulty,elapsed_days,scheduled_days,reps,lapses,state,last_review_at,learning_steps)
    VALUES (42,'history',10,71,'key','prompt','ref',9100,4.25,3.75,8,12,19,2,3,8100,1),
           (81,'history',20,NULL,'other','q','r',9200,0,0,0,0,0,0,0,NULL,0);
  `);
  const cards = () => sqlite.prepare<[], Record<string, unknown>>("SELECT * FROM learning_fsrs_cards ORDER BY id").all();
  const versions = () => sqlite.prepare("SELECT count(*) FROM __drizzle_migrations").pluck().get();
  const before = cards();
  const episodes = sqlite.prepare("SELECT * FROM learning_episodes").all();
  // A bot mismatch is a logical orphan even when the numeric foreign key is valid.
  sqlite.exec("UPDATE learning_fsrs_cards SET bot_id='english' WHERE id=81");
  const orphaned = cards();
  assert.throws(() => runMigrations(db), (error: unknown) => {
    assert.ok(error instanceof Error && error.cause instanceof Error);
    assert.match(error.cause.message, /NOT NULL constraint failed: __new_learning_fsrs_cards.open_id/);
    return true;
  });
  assert.equal(versions(), 1);
  assert.deepEqual(cards(), orphaned);
  assert.equal(sqlite.prepare("SELECT name FROM sqlite_master WHERE name='uq_tracks_active_bot'").pluck().get(),
    "uq_tracks_active_bot");
  assert.equal(sqlite.prepare("SELECT name FROM pragma_table_info('learning_tracks') WHERE name='daily_push_minute'").get(), undefined);
  sqlite.exec("UPDATE learning_fsrs_cards SET bot_id='history' WHERE id=81");
  runMigrations(db);
  assert.equal(versions(), 2);
  assert.deepEqual(cards(), [{ ...before[0], open_id: "alice" }, { ...before[1], open_id: "bob" }]);
  assert.deepEqual(sqlite.prepare("SELECT * FROM learning_episodes").all(), episodes);
  assert.deepEqual(sqlite.prepare("SELECT daily_push_minute FROM learning_tracks").pluck().all(), [null, null]);
  assert.deepEqual(sqlite.pragma("foreign_key_check"), []);
});
