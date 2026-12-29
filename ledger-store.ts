import { CATEGORIES } from "./categories.js";
import type { PlanBasis, PlanItem, PlanItemFields, PlanKind, PlanState, PlanStatus } from "./plan.js";
import { parsePlanSchedule } from "./plan-schedule.js";
import {
  dedupeKeys,
  freshByCopy,
  freshByOccurrence,
  headerShape,
  parseLayout,
  uploadLayout,
  type UploadLayout,
} from "./statement.js";

export type TxRow = Record<string, string>;

export type LedgerRecord = {
  id: number;
  payload: TxRow;
  category: string | null;
  // How this row's upload was read. Null only if it could not be parsed.
  layout: UploadLayout | null;
  // The synced account the row came from. Null for an uploaded row.
  accountId: string | null;
};

export type DateRange = {
  startDate: string | null;
  endDate: string | null;
};

export type ReportSummary = {
  loaded: boolean;
  count: number;
  startDate: string | null;
  endDate: string | null;
  uploadedAt: string | null;
};

export type StoredRow = {
  payload: TxRow;
  category: string;
  // Date, header-picked text, and amount. See dedupeKey in statement.ts.
  key: string;
  // This row's copy number of its key within the whole uploaded file (see
  // copyNumbers). Needed when only part of the file is sent. Without it, a
  // row is numbered by its place in the rows sent.
  copy?: number;
};

export type AppendResult =
  | {
      ok: true;
      added: number;
      duplicates: number;
      total: number;
      version: number;
    }
  | { ok: false; total: number };

export type ClearResult = { removed: number; version: number };

export type AccountRole = "cash" | "card" | "ignored";

// An account the aggregator reported. Nothing of it is stored until it has
// the role cash or card.
export type AccountRecord = {
  id: string;
  institution: string;
  name: string;
  currency: string;
  role: AccountRole | null;
  // Card: the bank reports money owed as a negative balance.
  owedIsNegative: boolean;
  // Cash: spendable cash is the available balance, not the balance. True for
  // an account that also holds securities.
  cashIsAvailable: boolean;
  // YYYY-MM-DD of the oldest synced row, or null before the first fetch.
  earliestSynced: string | null;
  hasTransactions: boolean;
  // The latest reading. For a card, `amountCents` is what is owed, positive.
  // For a cash account it is the spendable cash.
  balance: { amountCents: number; balanceDate: string; fetchedAt: string } | null;
};

export type SeenAccount = { id: string; institution: string; name: string; currency: string };

export type SyncedRow = {
  // The bank's own id for the transaction, unique within its account.
  sourceId: string;
  payload: TxRow;
  category: string;
  key: string;
};

// A balance as the bank reported it, in cents.
export type BalanceReading = {
  balanceCents: number;
  availableCents: number | null;
  // ISO time the bank reported it for.
  balanceDate: string;
};

// One day's daily alert: when sending began, and how it went.
export type AlertDay = {
  // YYYY-MM-DD in the alert's time zone.
  day: string;
  recordedAt: string;
  deliveredAt: string | null;
  attempts: number;
  // Why the latest try failed. Null while a try is under way, after a try
  // that was cut short, and once delivered.
  lastError: string | null;
};

export type SyncedAppendResult =
  | { ok: true; added: number; duplicates: number; total: number; version: number }
  | { ok: false; reason: "unknown-account" | "no-role" | "limit"; total: number };

export type SyncProblem = {
  code: string;
  message: string;
  institution: string | null;
  account: string | null;
};

export type SyncRun = {
  startedAt: string;
  finishedAt: string;
  // ok: everything asked for was stored. partial: some accounts were skipped.
  // failed: nothing was stored.
  outcome: "ok" | "partial" | "failed";
  added: number;
  problems: SyncProblem[];
  manual: boolean;
};

// Every synced row is stored with these columns and a signed amount, so the
// rules, reports and questions read it exactly as they read an uploaded row.
export const SYNCED_LAYOUT: UploadLayout = {
  fields: { date: "Date", description: "Description", amount: "Amount" },
  signed: true,
};

// Rows saved before categories existed have a NULL category. "unknown" means
// a later attempt still owes the model a category. Neither is "other".
// 002 adds the dedupe key so a second upload appends instead of replacing.
// 003 saves each upload's columns and sign, and rewrites keys with the
// header-only text column.
// 004 adds synced accounts, their balances, sync runs, and which account a
// row came from.
// 005 adds the monthly plan, each month's status, and the daily alert's
// record and settings. It changes no existing row.
export const LEDGER_MIGRATIONS = [
  "001_category_and_query_intent",
  "002_append_dedupe_key",
  "003_upload_layout_header_key",
  "004_accounts_and_sync",
  "005_plan_and_alerts",
];
export const LEDGER_MIGRATION: string = LEDGER_MIGRATIONS[LEDGER_MIGRATIONS.length - 1] ?? "";

// Rows are inserted in small batches: each row binds 4 parameters.
const INSERT_BATCH = 25;
const ALLOWED = new Set<string>([...CATEGORIES, "unknown"]);

function isRole(value: string | null): value is AccountRole {
  return value === "cash" || value === "card" || value === "ignored";
}

const PLAN_ITEM_COLUMNS =
  "id, name, kind, amount_cents, schedule, match, state, account_id, basis, created_at, updated_at, removed_at";
const PLAN_STATUS_COLUMNS =
  "item_id, month, paid_cents, expected_cents, transaction_id, paid_on, manual, updated_at";

type PlanItemRow = {
  id: number;
  name: string;
  kind: string;
  amount_cents: number;
  schedule: string;
  match: string;
  state: string;
  account_id: string | null;
  basis: string | null;
  created_at: string;
  updated_at: string;
  removed_at: string | null;
};

type PlanStatusRow = {
  item_id: number;
  month: string;
  paid_cents: number;
  expected_cents: number;
  transaction_id: number | null;
  paid_on: string | null;
  manual: string | null;
  updated_at: string;
};

function isPlanKind(value: string): value is PlanKind {
  return value === "bill" || value === "subscription" || value === "card-payment" || value === "income";
}

function storedCategory(value: string): string {
  return ALLOWED.has(value) ? value : "unknown";
}

type SqlValue = string | number | null;

// The few SQL calls the ledger needs. node-ledger.ts supplies them over
// SQLite.
export type Sql = {
  all<T = Record<string, unknown>>(query: string, ...bindings: SqlValue[]): T[];
  // Runs fn so that either all of its writes are kept or none are.
  transaction<T>(fn: () => T): T;
};

export function applyLedgerMigrations(sql: Sql): void {
  sql.all(`
    CREATE TABLE IF NOT EXISTS transactions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      payload TEXT NOT NULL
    )
  `);
  const columns = sql.all<{ name: string }>("PRAGMA table_info(transactions)");
  if (!columns.some((column) => column.name === "category")) {
    // Nullable on purpose. A NOT NULL DEFAULT 'other' made old Chipotle rows
    // look categorized. Rows already stored as other are left alone: that
    // value can be a real classification, and this repo has no deploy of the
    // earlier defaulted schema (see the spike doc).
    sql.all("ALTER TABLE transactions ADD COLUMN category TEXT");
  }
  if (!columns.some((column) => column.name === "dedupe_key")) {
    sql.all("ALTER TABLE transactions ADD COLUMN dedupe_key TEXT");
  }
  if (!columns.some((column) => column.name === "upload_id")) {
    sql.all("ALTER TABLE transactions ADD COLUMN upload_id INTEGER");
  }
  if (!columns.some((column) => column.name === "account_id")) {
    sql.all("ALTER TABLE transactions ADD COLUMN account_id TEXT");
  }
  if (!columns.some((column) => column.name === "source_id")) {
    sql.all("ALTER TABLE transactions ADD COLUMN source_id TEXT");
  }
  sql.all(
    "CREATE INDEX IF NOT EXISTS transactions_dedupe_key ON transactions (dedupe_key)",
  );
  // A bank's transaction is stored once per account. Uploaded rows have no
  // source id and are outside this index.
  sql.all(`
    CREATE UNIQUE INDEX IF NOT EXISTS transactions_source
      ON transactions (account_id, source_id) WHERE source_id IS NOT NULL
  `);
  sql.all(`
    CREATE TABLE IF NOT EXISTS accounts (
      id TEXT PRIMARY KEY,
      institution TEXT NOT NULL,
      name TEXT NOT NULL,
      currency TEXT NOT NULL DEFAULT '',
      role TEXT,
      owed_is_negative INTEGER NOT NULL DEFAULT 1,
      cash_is_available INTEGER NOT NULL DEFAULT 1,
      upload_id INTEGER,
      earliest_synced TEXT,
      first_seen TEXT NOT NULL,
      last_seen TEXT NOT NULL
    )
  `);
  sql.all(`
    CREATE TABLE IF NOT EXISTS balances (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      account_id TEXT NOT NULL,
      balance_cents INTEGER NOT NULL,
      available_cents INTEGER,
      amount_cents INTEGER NOT NULL,
      balance_date TEXT NOT NULL,
      fetched_at TEXT NOT NULL
    )
  `);
  sql.all("CREATE INDEX IF NOT EXISTS balances_account ON balances (account_id, id)");
  sql.all(`
    CREATE TABLE IF NOT EXISTS sync_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      started_at TEXT NOT NULL,
      finished_at TEXT NOT NULL,
      outcome TEXT NOT NULL,
      added INTEGER NOT NULL DEFAULT 0,
      problems TEXT NOT NULL DEFAULT '[]',
      manual INTEGER NOT NULL DEFAULT 0
    )
  `);
  sql.all(`
    CREATE TABLE IF NOT EXISTS plan_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      kind TEXT NOT NULL,
      amount_cents INTEGER NOT NULL,
      schedule TEXT NOT NULL,
      match TEXT NOT NULL DEFAULT '',
      state TEXT NOT NULL,
      account_id TEXT,
      basis TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      removed_at TEXT
    )
  `);
  // One row per item and month. Nothing rewrites an earlier month, so it
  // stays as recorded when its item is edited or removed.
  sql.all(`
    CREATE TABLE IF NOT EXISTS plan_status (
      item_id INTEGER NOT NULL,
      month TEXT NOT NULL,
      paid_cents INTEGER NOT NULL DEFAULT 0,
      expected_cents INTEGER NOT NULL,
      transaction_id INTEGER,
      paid_on TEXT,
      manual TEXT,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (item_id, month)
    )
  `);
  sql.all(`
    CREATE TABLE IF NOT EXISTS plan_dismissed (
      kind TEXT NOT NULL,
      merchant TEXT NOT NULL,
      dismissed_at TEXT NOT NULL,
      PRIMARY KEY (kind, merchant)
    )
  `);
  // The day is recorded before the alert is published, so a restart cannot
  // send it twice.
  sql.all(`
    CREATE TABLE IF NOT EXISTS alerts_sent (
      day TEXT PRIMARY KEY,
      recorded_at TEXT NOT NULL,
      delivered_at TEXT,
      attempts INTEGER NOT NULL DEFAULT 0,
      last_error TEXT
    )
  `);
  sql.all(`
    CREATE TABLE IF NOT EXISTS alert_settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    )
  `);
  sql.all(`
    CREATE TABLE IF NOT EXISTS uploads (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      layout TEXT NOT NULL,
      uploaded_at TEXT
    )
  `);
  sql.all(`
    CREATE TABLE IF NOT EXISTS ledger_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    )
  `);
  sql.all(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE
    )
  `);
  const applied = new Set(
    sql
      .all<{ name: string }>("SELECT name FROM schema_migrations")
      .map((row) => row.name),
  );
  if (!applied.has("003_upload_layout_header_key")) rewriteDedupeKeys(sql);
  backfillDedupeKeys(sql);
  assignLegacyUploads(sql);
  for (const name of LEDGER_MIGRATIONS) {
    sql.all("INSERT OR IGNORE INTO schema_migrations (name) VALUES (?)", name);
  }
}

// Keys from 002 picked the text column by scoring row contents. The new key
// depends only on each row's own headers and values, so recomputing it is
// deterministic. Nothing is deleted.
function rewriteDedupeKeys(sql: Sql): void {
  const stored = sql
    .all<{ id: number; payload: string }>("SELECT id, payload FROM transactions ORDER BY id");
  const keys = dedupeKeys(stored.map((row) => JSON.parse(row.payload) as TxRow));
  stored.forEach((row, index) => {
    sql.all("UPDATE transactions SET dedupe_key = ? WHERE id = ?", keys[index] ?? null, row.id);
  });
}

// Rows saved before uploads were recorded came from one replace-only upload.
// Each header layout among them becomes one upload, so its columns and sign
// are fixed now and later uploads cannot change how they read.
function assignLegacyUploads(sql: Sql): void {
  const legacy = sql
    .all<{ id: number; payload: string }>(
      "SELECT id, payload FROM transactions WHERE upload_id IS NULL ORDER BY id",
    );
  if (!legacy.length) return;
  const groups = new Map<string, { ids: number[]; rows: TxRow[] }>();
  for (const row of legacy) {
    const payload = JSON.parse(row.payload) as TxRow;
    const shape = headerShape(payload);
    const group = groups.get(shape) ?? { ids: [], rows: [] };
    group.ids.push(row.id);
    group.rows.push(payload);
    groups.set(shape, group);
  }
  for (const group of groups.values()) {
    const uploadId = insertUpload(sql, uploadLayout(group.rows), null);
    for (const id of group.ids) {
      sql.all("UPDATE transactions SET upload_id = ? WHERE id = ?", uploadId, id);
    }
  }
}

function insertUpload(sql: Sql, layout: UploadLayout, uploadedAt: string | null): number {
  const row = sql
    .all<{ id: number }>(
      "INSERT INTO uploads (layout, uploaded_at) VALUES (?, ?) RETURNING id",
      JSON.stringify(layout),
      uploadedAt,
    )[0];
  if (!row) throw new Error("upload insert failed");
  return Number(row.id);
}

// Rows stored by the replace-only upload have no key. Fill it in so the next
// upload of the same statement is recognized. Nothing is deleted here, even if
// an old upload stored the same charge twice.
function backfillDedupeKeys(sql: Sql): void {
  const missing = Number(
    sql
      .all<{ n: number }>("SELECT COUNT(*) AS n FROM transactions WHERE dedupe_key IS NULL")[0]?.n ?? 0,
  );
  if (!missing) return;
  const stored = sql
    .all<{ id: number; payload: string; dedupe_key: string | null }>(
      "SELECT id, payload, dedupe_key FROM transactions ORDER BY id",
    );
  const keys = dedupeKeys(stored.map((row) => JSON.parse(row.payload) as TxRow));
  stored.forEach((row, index) => {
    if (row.dedupe_key !== null) return;
    sql.all(
      "UPDATE transactions SET dedupe_key = ? WHERE id = ?",
      keys[index] ?? null,
      row.id,
    );
  });
}

function earlier(a: string | null, b: string | null): string | null {
  if (!a) return b;
  if (!b) return a;
  return a < b ? a : b;
}

function later(a: string | null, b: string | null): string | null {
  if (!a) return b;
  if (!b) return a;
  return a > b ? a : b;
}

// One ledger. Uploads append to it. The statement version bumps on every
// upload that adds rows, and on a clear, which stops a slow query from writing
// the previous question or categories back onto a ledger that changed under
// it. An upload that adds nothing leaves it alone.
export class LedgerStore {
  constructor(private readonly sql: Sql) {
    applyLedgerMigrations(sql);
  }

  migrate(): { columns: string[]; migration: string } {
    applyLedgerMigrations(this.sql);
    const columns = this.sql
      .all<{ name: string }>("PRAGMA table_info(transactions)")
      .map((column) => column.name);
    return { columns, migration: LEDGER_MIGRATION };
  }

  private readMeta(key: string): string | null {
    const row = this.sql
      .all<{ value: string }>(
        "SELECT value FROM ledger_meta WHERE key = ?",
        key,
      )[0];
    return row?.value ?? null;
  }

  private putMeta(key: string, value: string): void {
    this.sql.all(
      `INSERT INTO ledger_meta (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      key,
      value,
    );
  }

  currentVersion(): number {
    return this.sql.transaction(() => this.version());
  }

  private version(): number {
    const raw = this.readMeta("statement_version");
    const parsed = raw === null ? 0 : Number(raw);
    return Number.isInteger(parsed) && parsed >= 0 ? parsed : 0;
  }

  private count(): number {
    return Number(
      this.sql
        .all<{ n: number }>("SELECT COUNT(*) AS n FROM transactions")[0]?.n ?? 0,
    );
  }

  private keyCount(key: string): number {
    return Number(
      this.sql
        .all<{ n: number }>("SELECT COUNT(*) AS n FROM transactions WHERE dedupe_key = ?", key)[0]?.n ?? 0,
    );
  }

  // Which of these file rows (by index) would be new, plus the stored count,
  // so the upload can check the row limit before it categorizes anything.
  plan(keys: string[]): { fresh: number[]; stored: number } {
    return this.sql.transaction(() => ({
      fresh: freshByOccurrence(keys, (key) => this.keyCount(key)),
      stored: this.count(),
    }));
  }

  // Adds the file rows the ledger does not hold yet, counting repeats of one
  // key by each row's copy number in the file (see freshByCopy). Rejects the whole upload, writing nothing,
  // if the ledger would pass maxRows. An upload with no new rows writes
  // nothing either, so a question in flight keeps its version and intent.
  append(
    rows: StoredRow[],
    range: DateRange = { startDate: null, endDate: null },
    rulesVersion: string | null = null,
    maxRows: number = Number.POSITIVE_INFINITY,
    layout: UploadLayout | null = null,
  ): AppendResult {
    const uploadedAt = new Date().toISOString();
    return this.sql.transaction((): AppendResult => {
      const before = this.count();
      const fresh = freshByCopy(
        rows.map((row) => ({ key: row.key, copy: row.copy })),
        (key) => this.keyCount(key),
      ).map((index) => rows[index] as StoredRow);
      const total = before + fresh.length;
      if (total > maxRows) return { ok: false, total };
      if (!fresh.length) {
        return { ok: true, added: 0, duplicates: rows.length, total, version: this.version() };
      }

      const version = this.version() + 1;
      const uploadId = insertUpload(
        this.sql,
        layout ?? uploadLayout(rows.map((row) => row.payload)),
        uploadedAt,
      );
      for (let offset = 0; offset < fresh.length; offset += INSERT_BATCH) {
        const chunk = fresh.slice(offset, offset + INSERT_BATCH);
        const placeholders = chunk.map(() => "(?, ?, ?, ?)").join(", ");
        const bindings = chunk.flatMap((row) => [
          JSON.stringify(row.payload),
          storedCategory(row.category),
          row.key,
          uploadId,
        ]);
        this.sql.all(
          `INSERT INTO transactions (payload, category, dedupe_key, upload_id) VALUES ${placeholders}`,
          ...bindings,
        );
      }
      this.noteRowsAdded(before, version, range, rulesVersion, uploadedAt);
      return {
        ok: true,
        added: fresh.length,
        duplicates: rows.length - fresh.length,
        total,
        version,
      };
    });
  }

  // What changes whenever rows are added: the statement version, the saved
  // question, the date range, and the rules stamp of a ledger that was empty.
  private noteRowsAdded(
    before: number,
    version: number,
    range: DateRange,
    rulesVersion: string | null,
    at: string,
  ): void {
    const text = (key: string) => this.readMeta(key) || null;
    const hadRows = before > 0;
    const startDate = hadRows ? earlier(text("start_date"), range.startDate) : range.startDate;
    const endDate = hadRows ? later(text("end_date"), range.endDate) : range.endDate;
    this.putMeta("statement_version", String(version));
    this.putMeta("intent", "");
    this.putMeta("intent_version", "");
    this.putMeta("uploaded_at", at);
    this.putMeta("start_date", startDate ?? "");
    this.putMeta("end_date", endDate ?? "");
    // Older rows keep their stamp. If it is stale, the next query re-rules
    // the whole ledger, new rows included.
    if (!hadRows) {
      if (rulesVersion) this.putMeta("category_rules_version", rulesVersion);
      else {
        this.sql.all("DELETE FROM ledger_meta WHERE key = 'category_rules_version'");
      }
    }
  }

  // Deletes every stored row and upload for this identity. The version bumps
  // so a question or categorization in flight gets 409 instead of writing
  // onto the empty ledger, and the saved question is dropped.
  clear(): ClearResult {
    return this.sql.transaction((): ClearResult => {
      const removed = this.count();
      const version = this.version() + 1;
      this.sql.all("DELETE FROM transactions");
      this.sql.all("DELETE FROM uploads");
      // Synced accounts keep their roles, and start over: the next sync
      // fetches their history again.
      this.sql.all("DELETE FROM balances");
      this.sql.all("UPDATE accounts SET upload_id = NULL, earliest_synced = NULL");
      this.sql.all("DELETE FROM ledger_meta WHERE key LIKE 'first_fetch:%'");
      // The plan is the owner's and stays, with what each month recorded. Only
      // the link to a row that no longer exists goes.
      this.sql.all("UPDATE plan_status SET transaction_id = NULL");
      this.sql.all(
        "DELETE FROM ledger_meta WHERE key IN ('intent', 'intent_version', 'uploaded_at', 'start_date', 'end_date', 'category_rules_version')",
      );
      this.putMeta("statement_version", String(version));
      return { removed, version };
    });
  }

  // Which upload each uploaded row came in. Synced rows are left out.
  uploadedRowUploads(): Map<number, number> {
    const rows = this.sql.all<{ id: number; upload_id: number }>(
      "SELECT id, upload_id FROM transactions WHERE source_id IS NULL AND upload_id IS NOT NULL ORDER BY id",
    );
    return new Map(rows.map((row) => [Number(row.id), Number(row.upload_id)]));
  }

  // Deletes uploaded rows by id, all or nothing. A synced row is never
  // deleted here: the next sync would only bring it back. The version bumps,
  // as on any change to the rows, and a plan month that pointed at a deleted
  // row loses the link, not what it recorded.
  removeUploadedRows(ids: number[]): { removed: number; version: number } {
    return this.sql.transaction(() => {
      let removed = 0;
      for (const id of ids) {
        const found = this.sql.all<{ id: number }>(
          "SELECT id FROM transactions WHERE id = ? AND source_id IS NULL",
          id,
        );
        if (!found.length) continue;
        this.sql.all("UPDATE plan_status SET transaction_id = NULL WHERE transaction_id = ?", id);
        this.sql.all("DELETE FROM transactions WHERE id = ?", id);
        removed += 1;
      }
      let version = this.version();
      if (removed) {
        version += 1;
        this.putMeta("statement_version", String(version));
      }
      return { removed, version };
    });
  }

  summary(): ReportSummary {
    return this.sql.transaction(() => {
      const count = this.count();
      if (!count) {
        return {
          loaded: false,
          count: 0,
          startDate: null,
          endDate: null,
          uploadedAt: null,
        };
      }
      const text = (key: string) => {
        const value = this.readMeta(key);
        return value ? value : null;
      };
      return {
        loaded: true,
        count,
        startDate: text("start_date"),
        endDate: text("end_date"),
        uploadedAt: text("uploaded_at"),
      };
    });
  }

  load(): {
    records: LedgerRecord[];
    version: number;
    rulesVersion: string | null;
  } {
    return this.sql.transaction(() => {
      const version = this.version();
      const stored = this.sql
        .all<{
          id: number;
          payload: string;
          category: string | null;
          layout: string | null;
          account_id: string | null;
        }>(
          `SELECT t.id, t.payload, t.category, u.layout, t.account_id
             FROM transactions t LEFT JOIN uploads u ON u.id = t.upload_id
            ORDER BY t.id`,
        );
      return {
        version,
        rulesVersion: this.readMeta("category_rules_version"),
        records: stored.map((row) => ({
          id: row.id,
          payload: JSON.parse(row.payload) as TxRow,
          category: row.category ? row.category : null,
          layout: parseLayout(row.layout),
          accountId: row.account_id ?? null,
        })),
      };
    });
  }

  // Writes categories only when this is still the statement the caller read.
  updateCategories(
    updates: { id: number; category: string }[],
    version: number,
    rulesVersion: string | null = null,
  ): boolean {
    return this.sql.transaction(() => {
      if (this.version() !== version) return false;
      for (const update of updates) {
        this.sql.all(
          "UPDATE transactions SET category = ? WHERE id = ?",
          storedCategory(update.category),
          update.id,
        );
      }
      if (rulesVersion) this.putMeta("category_rules_version", rulesVersion);
      return true;
    });
  }

  saveIntent(intent: string, version: number): boolean {
    return this.sql.transaction(() => {
      if (this.version() !== version) return false;
      this.putMeta("intent", intent);
      this.putMeta("intent_version", String(version));
      return true;
    });
  }

  loadRulesVersion(): string | null {
    return this.sql.transaction(() => this.readMeta("category_rules_version"));
  }

  saveRulesVersion(rulesVersion: string, statementVersion: number): boolean {
    return this.sql.transaction(() => {
      if (this.version() !== statementVersion) return false;
      this.putMeta("category_rules_version", rulesVersion);
      return true;
    });
  }

  loadIntent(): { intent: string | null; version: number } {
    return this.sql.transaction(() => {
      const version = this.version();
      const intent = this.readMeta("intent");
      const intentVersion = this.readMeta("intent_version");
      if (!intent || intentVersion !== String(version)) {
        return { intent: null, version };
      }
      return { intent, version };
    });
  }

  // ---- Small settings kept with the ledger (the sync's schedule and counts) ----

  meta(key: string): string | null {
    return this.readMeta(key);
  }

  setMeta(key: string, value: string): void {
    this.putMeta(key, value);
  }

  // ---- Synced accounts ----

  // Which of these bank ids the ledger does not hold yet for this account.
  freshSourceIds(accountId: string, sourceIds: string[]): string[] {
    return this.sql.transaction(() =>
      sourceIds.filter((sourceId) => {
        const stored = this.sql.all<{ n: number }>(
          "SELECT COUNT(*) AS n FROM transactions WHERE account_id = ? AND source_id = ?",
          accountId,
          sourceId,
        )[0];
        return Number(stored?.n ?? 0) === 0;
      }),
    );
  }

  private accountRow(id: string):
    | {
        role: string | null;
        owed_is_negative: number;
        cash_is_available: number;
        upload_id: number | null;
        earliest_synced: string | null;
      }
    | undefined {
    return this.sql.all<{
      role: string | null;
      owed_is_negative: number;
      cash_is_available: number;
      upload_id: number | null;
      earliest_synced: string | null;
    }>(
      "SELECT role, owed_is_negative, cash_is_available, upload_id, earliest_synced FROM accounts WHERE id = ?",
      id,
    )[0];
  }

  // Records the accounts a sync reported. A new one gets no role, so nothing
  // of it is stored until the owner gives it one.
  noteAccounts(seen: SeenAccount[], at: string = new Date().toISOString()): void {
    this.sql.transaction(() => {
      for (const account of seen) {
        this.sql.all(
          `INSERT INTO accounts (id, institution, name, currency, first_seen, last_seen)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             institution = excluded.institution,
             name = excluded.name,
             currency = excluded.currency,
             last_seen = excluded.last_seen`,
          account.id,
          account.institution,
          account.name,
          account.currency,
          at,
          at,
        );
      }
    });
  }

  listAccounts(): AccountRecord[] {
    return this.sql.transaction(() => {
      const rows = this.sql.all<{
        id: string;
        institution: string;
        name: string;
        currency: string;
        role: string | null;
        owed_is_negative: number;
        cash_is_available: number;
        earliest_synced: string | null;
        stored: number;
        amount_cents: number | null;
        balance_date: string | null;
        fetched_at: string | null;
      }>(
        `SELECT a.id, a.institution, a.name, a.currency, a.role, a.owed_is_negative,
                a.cash_is_available, a.earliest_synced,
                (SELECT COUNT(*) FROM transactions t WHERE t.account_id = a.id) AS stored,
                b.amount_cents, b.balance_date, b.fetched_at
           FROM accounts a
           LEFT JOIN balances b
             ON b.id = (SELECT MAX(id) FROM balances WHERE account_id = a.id)
          ORDER BY a.institution, a.name, a.id`,
      );
      return rows.map((row) => ({
        id: row.id,
        institution: row.institution,
        name: row.name,
        currency: row.currency,
        role: isRole(row.role) ? row.role : null,
        owedIsNegative: row.owed_is_negative !== 0,
        cashIsAvailable: row.cash_is_available !== 0,
        earliestSynced: row.earliest_synced || null,
        hasTransactions: Number(row.stored) > 0,
        balance:
          row.amount_cents === null || !row.balance_date || !row.fetched_at
            ? null
            : {
                amountCents: Number(row.amount_cents),
                balanceDate: row.balance_date,
                fetchedAt: row.fetched_at,
              },
      }));
    });
  }

  // Sets an account's role or how its balance is read. Returns false when
  // there is no such account. Setting a role stores nothing by itself: the
  // next sync does the first fetch.
  setAccount(
    id: string,
    change: { role?: AccountRole; owedIsNegative?: boolean; cashIsAvailable?: boolean },
  ): boolean {
    return this.sql.transaction(() => {
      if (!this.accountRow(id)) return false;
      if (change.role !== undefined) {
        this.sql.all("UPDATE accounts SET role = ? WHERE id = ?", change.role, id);
      }
      if (change.owedIsNegative !== undefined) {
        this.sql.all(
          "UPDATE accounts SET owed_is_negative = ? WHERE id = ?",
          change.owedIsNegative ? 1 : 0,
          id,
        );
      }
      if (change.cashIsAvailable !== undefined) {
        this.sql.all(
          "UPDATE accounts SET cash_is_available = ? WHERE id = ?",
          change.cashIsAvailable ? 1 : 0,
          id,
        );
      }
      return true;
    });
  }

  // Adds one account's new transactions and its balance, all or nothing.
  // A transaction the ledger already holds for this account (by the bank's
  // id) is skipped. Refuses an account with no role or the role ignored,
  // writing nothing. The balance is recorded even when no row is new.
  appendSynced(
    accountId: string,
    rows: SyncedRow[],
    balance: BalanceReading | null,
    rulesVersion: string | null = null,
    maxRows: number = Number.POSITIVE_INFINITY,
  ): SyncedAppendResult {
    const at = new Date().toISOString();
    return this.sql.transaction((): SyncedAppendResult => {
      const before = this.count();
      const account = this.accountRow(accountId);
      if (!account) return { ok: false, reason: "unknown-account", total: before };
      if (account.role !== "cash" && account.role !== "card") {
        return { ok: false, reason: "no-role", total: before };
      }
      const seen = new Set<string>();
      const fresh = rows.filter((row) => {
        if (!row.sourceId || seen.has(row.sourceId)) return false;
        seen.add(row.sourceId);
        const stored = this.sql.all<{ n: number }>(
          "SELECT COUNT(*) AS n FROM transactions WHERE account_id = ? AND source_id = ?",
          accountId,
          row.sourceId,
        )[0];
        return Number(stored?.n ?? 0) === 0;
      });
      const total = before + fresh.length;
      if (total > maxRows) return { ok: false, reason: "limit", total };

      let version = this.version();
      if (fresh.length) {
        version += 1;
        // One saved layout per account, made at its first stored row.
        const uploadId = account.upload_id ?? insertUpload(this.sql, SYNCED_LAYOUT, at);
        if (account.upload_id === null) {
          this.sql.all("UPDATE accounts SET upload_id = ? WHERE id = ?", uploadId, accountId);
        }
        const SYNC_BATCH = 16;
        for (let offset = 0; offset < fresh.length; offset += SYNC_BATCH) {
          const chunk = fresh.slice(offset, offset + SYNC_BATCH);
          const placeholders = chunk.map(() => "(?, ?, ?, ?, ?, ?)").join(", ");
          const bindings = chunk.flatMap((row) => [
            JSON.stringify(row.payload),
            storedCategory(row.category),
            row.key,
            uploadId,
            accountId,
            row.sourceId,
          ]);
          this.sql.all(
            `INSERT INTO transactions (payload, category, dedupe_key, upload_id, account_id, source_id) VALUES ${placeholders}`,
            ...bindings,
          );
        }
        const days = fresh
          .map((row) => row.payload.Date ?? "")
          .filter((day) => /^\d{4}-\d{2}-\d{2}$/.test(day))
          .sort();
        const first = days[0] ?? null;
        const last = days[days.length - 1] ?? null;
        this.noteRowsAdded(before, version, { startDate: first, endDate: last }, rulesVersion, at);
        const earliest = earlier(account.earliest_synced, first);
        if (earliest) {
          this.sql.all("UPDATE accounts SET earliest_synced = ? WHERE id = ?", earliest, accountId);
        }
      }
      if (balance) {
        const amount =
          account.role === "card"
            ? account.owed_is_negative !== 0
              ? -balance.balanceCents
              : balance.balanceCents
            : account.cash_is_available !== 0 && balance.availableCents !== null
              ? balance.availableCents
              : balance.balanceCents;
        this.sql.all(
          `INSERT INTO balances (account_id, balance_cents, available_cents, amount_cents, balance_date, fetched_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
          accountId,
          balance.balanceCents,
          balance.availableCents,
          // A card that reports -0 owes nothing.
          amount === 0 ? 0 : amount,
          balance.balanceDate,
          at,
        );
      }
      return {
        ok: true,
        added: fresh.length,
        duplicates: rows.length - fresh.length,
        total,
        version,
      };
    });
  }

  // ---- Sync runs ----

  recordSyncRun(run: SyncRun): void {
    this.sql.all(
      `INSERT INTO sync_runs (started_at, finished_at, outcome, added, problems, manual)
       VALUES (?, ?, ?, ?, ?, ?)`,
      run.startedAt,
      run.finishedAt,
      run.outcome,
      run.added,
      JSON.stringify(run.problems),
      run.manual ? 1 : 0,
    );
    // The history is for the status line, not an archive.
    this.sql.all(
      "DELETE FROM sync_runs WHERE id <= (SELECT MAX(id) FROM sync_runs) - 200",
    );
  }

  // The latest run, and when a run last stored everything it asked for or
  // part of it.
  syncState(): { last: SyncRun | null; lastSuccessAt: string | null } {
    return this.sql.transaction(() => {
      const row = this.sql.all<{
        started_at: string;
        finished_at: string;
        outcome: string;
        added: number;
        problems: string;
        manual: number;
      }>("SELECT started_at, finished_at, outcome, added, problems, manual FROM sync_runs ORDER BY id DESC LIMIT 1")[0];
      const success = this.sql.all<{ finished_at: string }>(
        "SELECT finished_at FROM sync_runs WHERE outcome IN ('ok', 'partial') ORDER BY id DESC LIMIT 1",
      )[0];
      let problems: SyncProblem[] = [];
      try {
        const parsed: unknown = row ? JSON.parse(row.problems) : [];
        if (Array.isArray(parsed)) problems = parsed as SyncProblem[];
      } catch {
        problems = [];
      }
      return {
        last: row
          ? {
              startedAt: row.started_at,
              finishedAt: row.finished_at,
              outcome: row.outcome === "ok" || row.outcome === "partial" ? row.outcome : "failed",
              added: Number(row.added),
              problems,
              manual: row.manual !== 0,
            }
          : null,
        lastSuccessAt: success?.finished_at ?? null,
      };
    });
  }

  // ---- The monthly plan ----

  private readPlanItem(row: PlanItemRow): PlanItem | null {
    let schedule: ReturnType<typeof parsePlanSchedule> = null;
    let basis: PlanBasis | null = null;
    try {
      schedule = parsePlanSchedule(JSON.parse(row.schedule));
      const parsed: unknown = row.basis ? JSON.parse(row.basis) : null;
      if (Array.isArray(parsed)) basis = parsed as PlanBasis;
    } catch {
      return null;
    }
    if (!schedule || !isPlanKind(row.kind)) return null;
    return {
      id: Number(row.id),
      name: row.name,
      kind: row.kind,
      amountCents: Number(row.amount_cents),
      schedule,
      match: row.match,
      state: row.state === "suggested" || row.state === "dismissed" ? row.state : "confirmed",
      accountId: row.account_id || null,
      basis,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      removedAt: row.removed_at || null,
    };
  }

  planItem(id: number): PlanItem | null {
    const row = this.sql.all<PlanItemRow>(`SELECT ${PLAN_ITEM_COLUMNS} FROM plan_items WHERE id = ?`, id)[0];
    return row ? this.readPlanItem(row) : null;
  }

  // The plan in the order it was written. Removed items are left out unless
  // asked for; an earlier month's status still names them by id.
  listPlanItems(options: { includeRemoved?: boolean } = {}): PlanItem[] {
    const rows = this.sql.all<PlanItemRow>(
      `SELECT ${PLAN_ITEM_COLUMNS} FROM plan_items ${
        options.includeRemoved ? "" : "WHERE removed_at IS NULL"
      } ORDER BY id`,
    );
    return rows.flatMap((row) => this.readPlanItem(row) ?? []);
  }

  // Stores an item as given. The rules for what an item may be are in
  // checkPlanItem (plan.ts); callers run it first.
  addPlanItem(
    fields: PlanItemFields,
    options: { state?: PlanState; basis?: PlanBasis | null; at?: string } = {},
  ): PlanItem {
    const at = options.at ?? new Date().toISOString();
    const row = this.sql.all<{ id: number }>(
      `INSERT INTO plan_items (name, kind, amount_cents, schedule, match, state, account_id, basis, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
      fields.name,
      fields.kind,
      fields.amountCents,
      JSON.stringify(fields.schedule),
      fields.match,
      options.state ?? "confirmed",
      fields.accountId,
      options.basis ? JSON.stringify(options.basis) : null,
      at,
      at,
    )[0];
    const item = row ? this.planItem(Number(row.id)) : null;
    if (!item) throw new Error("plan item insert failed");
    return item;
  }

  // Replaces an item's fields, and its state when one is given. Null when
  // there is no such item or it was removed. No month's status is touched: the
  // new amount is what this month and later ones are measured against.
  updatePlanItem(
    id: number,
    fields: PlanItemFields,
    options: { state?: PlanState; at?: string } = {},
  ): PlanItem | null {
    return this.sql.transaction(() => {
      const current = this.planItem(id);
      if (!current || current.removedAt) return null;
      this.sql.all(
        `UPDATE plan_items
            SET name = ?, kind = ?, amount_cents = ?, schedule = ?, match = ?, state = ?, account_id = ?, updated_at = ?
          WHERE id = ?`,
        fields.name,
        fields.kind,
        fields.amountCents,
        JSON.stringify(fields.schedule),
        fields.match,
        options.state ?? current.state,
        fields.accountId,
        options.at ?? new Date().toISOString(),
        id,
      );
      return this.planItem(id);
    });
  }

  // Takes an item out of the plan. Its row and every month's status stay, so
  // earlier months still show what was paid.
  removePlanItem(id: number, at: string = new Date().toISOString()): boolean {
    return this.sql.transaction(() => {
      const current = this.planItem(id);
      if (!current || current.removedAt) return false;
      this.sql.all("UPDATE plan_items SET removed_at = ?, updated_at = ? WHERE id = ?", at, at, id);
      return true;
    });
  }

  // Remembers a suggestion the owner turned down, so it is not made again.
  dismissPlanMerchant(kind: PlanKind, merchant: string, at: string = new Date().toISOString()): void {
    this.sql.all(
      "INSERT OR IGNORE INTO plan_dismissed (kind, merchant, dismissed_at) VALUES (?, ?, ?)",
      kind,
      merchant.trim(),
      at,
    );
  }

  dismissedPlanMerchants(): { kind: string; merchant: string }[] {
    return this.sql
      .all<{ kind: string; merchant: string }>(
        "SELECT kind, merchant FROM plan_dismissed ORDER BY kind, merchant",
      )
      .map((row) => ({ kind: row.kind, merchant: row.merchant }));
  }

  private readPlanStatus(row: PlanStatusRow): PlanStatus {
    return {
      itemId: Number(row.item_id),
      month: row.month,
      paidCents: Number(row.paid_cents),
      expectedCents: Number(row.expected_cents),
      transactionId: row.transaction_id === null ? null : Number(row.transaction_id),
      paidOn: row.paid_on || null,
      manual: row.manual === "paid" || row.manual === "skipped" ? row.manual : null,
      updatedAt: row.updated_at,
    };
  }

  // One month's status, for every item that has any, removed items included.
  planStatus(month: string): PlanStatus[] {
    return this.sql
      .all<PlanStatusRow>(
        `SELECT ${PLAN_STATUS_COLUMNS} FROM plan_status WHERE month = ? ORDER BY item_id`,
        month,
      )
      .map((row) => this.readPlanStatus(row));
  }

  // Ledger rows that paid an item in a month before the given one, so they
  // are not counted again for a later month.
  planTransactionsBefore(month: string): number[] {
    return this.sql
      .all<{ transaction_id: number }>(
        "SELECT transaction_id FROM plan_status WHERE month < ? AND transaction_id IS NOT NULL",
        month,
      )
      .map((row) => Number(row.transaction_id));
  }

  planStatusFor(itemId: number, month: string): PlanStatus | null {
    const row = this.sql.all<PlanStatusRow>(
      `SELECT ${PLAN_STATUS_COLUMNS} FROM plan_status WHERE item_id = ? AND month = ?`,
      itemId,
      month,
    )[0];
    return row ? this.readPlanStatus(row) : null;
  }

  // Records what transactions paid toward an item in a month, with the item's
  // expected amount as it is now. Returns false, writing nothing, when there
  // is no such item, it was removed, or the owner set the month by hand.
  recordPlanPayment(
    itemId: number,
    month: string,
    payment: { paidCents: number; transactionId: number | null; paidOn: string | null },
    at: string = new Date().toISOString(),
  ): boolean {
    return this.sql.transaction(() => {
      const item = this.planItem(itemId);
      if (!item || item.removedAt) return false;
      if (this.planStatusFor(itemId, month)?.manual) return false;
      this.sql.all(
        `INSERT INTO plan_status (item_id, month, paid_cents, expected_cents, transaction_id, paid_on, manual, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, NULL, ?)
         ON CONFLICT(item_id, month) DO UPDATE SET
           paid_cents = excluded.paid_cents,
           expected_cents = excluded.expected_cents,
           transaction_id = excluded.transaction_id,
           paid_on = excluded.paid_on,
           updated_at = excluded.updated_at`,
        itemId,
        month,
        payment.paidCents,
        item.amountCents,
        payment.transactionId,
        payment.paidOn,
        at,
      );
      return true;
    });
  }

  // The owner marks a month paid or skipped by hand, or (null) takes that
  // back. What transactions paid is kept either way. Returns false when there
  // is no such item or it was removed.
  setPlanManual(
    itemId: number,
    month: string,
    manual: "paid" | "skipped" | null,
    at: string = new Date().toISOString(),
  ): boolean {
    return this.sql.transaction(() => {
      const item = this.planItem(itemId);
      if (!item || item.removedAt) return false;
      this.sql.all(
        `INSERT INTO plan_status (item_id, month, paid_cents, expected_cents, manual, updated_at)
         VALUES (?, ?, 0, ?, ?, ?)
         ON CONFLICT(item_id, month) DO UPDATE SET
           manual = excluded.manual,
           updated_at = excluded.updated_at`,
        itemId,
        month,
        item.amountCents,
        manual,
        at,
      );
      return true;
    });
  }

  // ---- The daily alert ----

  // Time of day, time zone and private mode, as the owner set them. A key
  // never set is absent.
  alertSettings(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const row of this.sql.all<{ key: string; value: string }>("SELECT key, value FROM alert_settings")) {
      out[row.key] = row.value;
    }
    return out;
  }

  setAlertSetting(key: string, value: string): void {
    this.sql.all(
      "INSERT INTO alert_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      key,
      value,
    );
  }

  alertDay(day: string): AlertDay | null {
    const row = this.sql.all<{
      day: string;
      recorded_at: string;
      delivered_at: string | null;
      attempts: number;
      last_error: string | null;
    }>("SELECT day, recorded_at, delivered_at, attempts, last_error FROM alerts_sent WHERE day = ?", day)[0];
    if (!row) return null;
    return {
      day: row.day,
      recordedAt: row.recorded_at,
      deliveredAt: row.delivered_at || null,
      attempts: Number(row.attempts),
      lastError: row.last_error || null,
    };
  }

  // Notes that a send for this day is starting, before anything is
  // published. The day's row is made on the first try; every try counts, and
  // clears the last error, so a try that was cut short leaves no error.
  startAlertAttempt(day: string, at: string = new Date().toISOString()): void {
    this.sql.all(
      `INSERT INTO alerts_sent (day, recorded_at, attempts) VALUES (?, ?, 1)
       ON CONFLICT(day) DO UPDATE SET attempts = attempts + 1, last_error = NULL`,
      day,
      at,
    );
  }

  markAlertDelivered(day: string, at: string = new Date().toISOString()): void {
    this.sql.all("UPDATE alerts_sent SET delivered_at = ?, last_error = NULL WHERE day = ?", at, day);
  }

  noteAlertFailure(day: string, error: string): void {
    this.sql.all("UPDATE alerts_sent SET last_error = ? WHERE day = ?", error.slice(0, 200), day);
  }

  // When the most recent daily alert reached the notification service.
  lastAlertDeliveredAt(): string | null {
    const row = this.sql.all<{ at: string | null }>("SELECT MAX(delivered_at) AS at FROM alerts_sent")[0];
    return row?.at || null;
  }
}
