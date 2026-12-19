import { existsSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { z } from "zod";
import { MIGRATIONS, migrate, openDb } from "@masalapos/domain";
import { lockDataDirectory } from "../apps/server/src/data-lock.js";
import { steps } from "./forkflow-steps.js";

function check(db: Database.Database) {
  if (db.pragma("integrity_check", { simple: true }) !== "ok" || (db.pragma("foreign_key_check") as unknown[]).length) {
    throw new Error("Database integrity check failed");
  }
}

export async function upgradeForkFlow(from: string, to: string) {
  const source = realpathSync(from);
  const target = resolve(to);
  if (existsSync(target)) throw new Error("Destination already exists");
  const parent = realpathSync(dirname(target));
  const path = relative(source, parent);
  if (!isAbsolute(path) && path !== ".." && !path.startsWith(".." + sep)) throw new Error("Destination must be outside the source");
  const release = await lockDataDirectory(source, "forkflow");
  try {
    const identity = readFileSync(join(source, "installation.json"), "utf8");
    z.object({ installationId: z.string().uuid() }).parse(JSON.parse(identity));
    const stage = mkdtempSync(join(parent, ".masalapos-upgrade-"));
    try {
      const file = join(stage, "masalapos.db");
      const original = new Database(join(source, "forkflow.db"), { readonly: true, fileMustExist: true });
      try {
        const version = original.pragma("user_version", { simple: true }) as number;
        if (version < 25 || version > MIGRATIONS.at(-1)!.version) throw new Error("Unsupported ForkFlow schema " + version);
        await original.backup(file); // Includes committed writes still in the SQLite WAL.
      } finally {
        original.close();
      }
      const db = openDb(file);
      try {
        check(db);
        migrate(db, steps);
        migrate(db, MIGRATIONS);
        db.exec("DELETE FROM sessions");
        check(db);
      } finally {
        db.close();
      }
      writeFileSync(join(stage, "installation.json"), identity, { mode: 0o600 });
      if (existsSync(target)) throw new Error("Destination already exists");
      renameSync(stage, target);
    } catch (error) {
      rmSync(stage, { recursive: true, force: true });
      throw error;
    }
  } finally {
    await release();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [, , from, to] = process.argv;
  if (!from || !to || process.argv.length !== 4) throw new Error("Usage: tsx tools/upgrade-forkflow.ts OLD_DATA NEW_DATA");
  await upgradeForkFlow(from, to);
  console.log("Upgrade complete. Check the installation, login, plan and billing history before trading.");
}
