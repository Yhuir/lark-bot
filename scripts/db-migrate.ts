import { loadDbConfig } from "../src/config.js";
import { openDb, runMigrations } from "../src/platform/db.js";

const db = openDb(loadDbConfig().dbPath);
try {
  runMigrations(db);
} finally {
  db.$client.close();
}
