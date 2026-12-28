import { DurableObject } from "cloudflare:workers";
import {
  LedgerStore,
  type AppendResult,
  type ClearResult,
  type DateRange,
  type LedgerRecord,
  type ReportSummary,
  type Sql,
  type StoredRow,
} from "./ledger-store.js";
import type { UploadLayout } from "./statement.js";

export {
  LEDGER_MIGRATION,
  LEDGER_MIGRATIONS,
  type AppendResult,
  type ClearResult,
  type DateRange,
  type LedgerRecord,
  type ReportSummary,
  type StoredRow,
  type TxRow,
} from "./ledger-store.js";

function durableSql(ctx: DurableObjectState): Sql {
  return {
    all: <T>(query: string, ...bindings: (string | number | null)[]) =>
      ctx.storage.sql.exec(query, ...bindings).toArray() as T[],
    transaction: (fn) => ctx.storage.transactionSync(fn),
  };
}

// One object per Access identity. The ledger rules live in LedgerStore, which
// the Node server also runs on a file database. This class only gives it the
// object's SQL storage and exposes its methods to the Worker.
export class Ledger extends DurableObject {
  private store!: LedgerStore;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.store = new LedgerStore(durableSql(ctx));
    });
  }

  async migrate(): Promise<{ columns: string[]; migration: string }> {
    return this.store.migrate();
  }

  async currentVersion(): Promise<number> {
    return this.store.currentVersion();
  }

  async plan(keys: string[]): Promise<{ fresh: number[]; stored: number }> {
    return this.store.plan(keys);
  }

  async append(
    rows: StoredRow[],
    range: DateRange = { startDate: null, endDate: null },
    rulesVersion: string | null = null,
    maxRows: number = Number.POSITIVE_INFINITY,
    layout: UploadLayout | null = null,
  ): Promise<AppendResult> {
    return this.store.append(rows, range, rulesVersion, maxRows, layout);
  }

  async clear(): Promise<ClearResult> {
    return this.store.clear();
  }

  async summary(): Promise<ReportSummary> {
    return this.store.summary();
  }

  async load(): Promise<{
    records: LedgerRecord[];
    version: number;
    rulesVersion: string | null;
  }> {
    return this.store.load();
  }

  async updateCategories(
    updates: { id: number; category: string }[],
    version: number,
    rulesVersion: string | null = null,
  ): Promise<boolean> {
    return this.store.updateCategories(updates, version, rulesVersion);
  }

  async saveIntent(intent: string, version: number): Promise<boolean> {
    return this.store.saveIntent(intent, version);
  }

  async loadRulesVersion(): Promise<string | null> {
    return this.store.loadRulesVersion();
  }

  async saveRulesVersion(rulesVersion: string, statementVersion: number): Promise<boolean> {
    return this.store.saveRulesVersion(rulesVersion, statementVersion);
  }

  async loadIntent(): Promise<{ intent: string | null; version: number }> {
    return this.store.loadIntent();
  }
}
