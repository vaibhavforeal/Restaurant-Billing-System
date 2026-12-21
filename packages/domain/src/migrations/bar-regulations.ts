import type { Migration } from "../migrate.js";

export const barRegulations: Migration = {
  version: 70, name: "bar-regulations",
  up(db) {
    db.exec(`CREATE TABLE bar_regulations (
      state_code TEXT PRIMARY KEY, version INTEGER NOT NULL, envelope TEXT NOT NULL, checked_at INTEGER NOT NULL
    )`);
  },
};
