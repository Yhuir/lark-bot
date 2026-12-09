import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { eq, lt } from "drizzle-orm";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const processedEvents = sqliteTable("processed_events", {
  eventId: text("event_id").primaryKey(),
  botId: text("bot_id").notNull(),
  processedAt: integer("processed_at").notNull(),
}, (table) => [index("idx_processed_events_at").on(table.processedAt)]);

export function openDb(dbPath: string) {
  if (dbPath !== ":memory:") mkdirSync(dirname(dbPath), { recursive: true });

  const sqlite = new Database(dbPath);
  let initialized = false;
  try {
    sqlite.pragma("busy_timeout = 5000");
    sqlite.pragma("journal_mode = WAL");
    sqlite.pragma("synchronous = NORMAL");
    sqlite.pragma("foreign_keys = ON");
    sqlite.pragma("temp_store = MEMORY");
    const db = drizzle(sqlite);
    initialized = true;
    return db;
  } finally {
    if (!initialized) sqlite.close();
  }
}

export type AppDb = ReturnType<typeof openDb>;

export function runMigrations(db: AppDb): void {
  migrate(db, { migrationsFolder: fileURLToPath(new URL("../../drizzle/", import.meta.url)) });
}

function messageEventId(botId: string, messageId: string): string {
  return `${botId}:msg:${messageId}`;
}

export function hasProcessedEvent(db: Pick<AppDb, "select">, botId: string, messageId: string): boolean {
  return db.select({ eventId: processedEvents.eventId }).from(processedEvents)
    .where(eq(processedEvents.eventId, messageEventId(botId, messageId))).get() !== undefined;
}

export function recordProcessedEvent(
  db: Pick<AppDb, "insert">,
  botId: string,
  messageId: string,
  processedAt = Date.now(),
): boolean {
  return db.insert(processedEvents)
    .values({ eventId: messageEventId(botId, messageId), botId, processedAt })
    .onConflictDoNothing({ target: processedEvents.eventId }).run().changes === 1;
}

export function pruneProcessedEvents(db: Pick<AppDb, "delete">, now = Date.now()): number {
  const cutoff = now - 7 * 86_400_000;
  return db.delete(processedEvents).where(lt(processedEvents.processedAt, cutoff)).run().changes;
}
