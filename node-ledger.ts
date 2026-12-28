import { LedgerStore, type Sql } from "./ledger-store.js";

export type NodeLedger = { store: LedgerStore; close: () => void };

// The ledger on the Node server: one SQLite database. Give a file path to keep
// it across restarts, or ":memory:" for a ledger that lasts as long as the
// process (local development and the Node tests).
//
// node:sqlite is loaded here, at call time, so the Worker bundle never needs it.
export async function openNodeLedger(location: string): Promise<NodeLedger> {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(location);
  if (location !== ":memory:") {
    // WAL keeps the nightly copy from blocking a write. Wait instead of
    // failing if that copy holds the file for a moment.
    db.exec("PRAGMA journal_mode = WAL");
    db.exec("PRAGMA busy_timeout = 5000");
  }
  let depth = 0;
  const sql: Sql = {
    all: <T>(query: string, ...bindings: (string | number | null)[]) =>
      db.prepare(query).all(...bindings) as T[],
    transaction: <T>(fn: () => T): T => {
      if (depth > 0) return fn();
      db.exec("BEGIN IMMEDIATE");
      depth += 1;
      try {
        const result = fn();
        db.exec("COMMIT");
        return result;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      } finally {
        depth -= 1;
      }
    },
  };
  return { store: new LedgerStore(sql), close: () => db.close() };
}
