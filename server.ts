import express, { type Express, type Request, type Response } from "express";
import cors from "cors";
import multer from "multer";
import fs from "fs";
import path from "path";
import process from "node:process";
import { fileURLToPath } from "url";
import { accessMiddleware, accessRequired } from "./access.js";
import {
  CATEGORY_BATCH,
  buildCategoryMessages,
  CATEGORY_RULES_VERSION,
  categorizeNarrative,
  clampModelCategory,
  incomeCentsFor,
  isCategory,
  parseCategoryAssignments,
  type Category,
} from "./categories.js";
import { SYNCED_LAYOUT, type LedgerStore } from "./ledger-store.js";
import { SimplefinError, fetchAccounts, parseAccessUrl } from "./simplefin.js";
import {
  manualSyncAllowedAt,
  nextScheduledSync,
  runSync,
  scheduleTick,
  syncIsRunning,
  type SyncDeps,
} from "./sync.js";
import { openNodeLedger, type NodeLedger } from "./node-ledger.js";
import { MAX_LEDGER_ROWS, MAX_UPLOAD_BYTES, PORT } from "./constants.js";
import { completeChat, llmProvider, ollamaModel, workersAiModel } from "./llm.js";
import {
  buildIntentMessages,
  formatAnswer,
  intentFromModel,
  interpretQuestion,
  selectTransactions,
  validateIntent,
  type QueryIntent,
  type TxView,
} from "./query-intent.js";
import { buildMonthlySpend, type MonthSpend, type SpendEvent } from "./monthly-spend.js";
import { spendCentsFor } from "./spend-cents.js";
import { alertTick, readAlertSettings, type AlertDeps } from "./alert-run.js";
import { readNtfyConfig } from "./notify.js";
import { publishNotification, registerPlanRoutes } from "./plan-routes.js";
import type { PlanTx } from "./plan.js";
import { recordPlanMatches } from "./plan-match.js";
import { todayIn } from "./plan-schedule.js";
import { findUploadRepeats } from "./upload-repeats.js";
import type { SyncedRepeatRow, UploadedRow } from "./upload-repeats.js";
import {
  bareReturnMatchesPurchase,
  cleanMerchantName,
  purchaseMerchants,
  signedCreditMatchesPurchase,
  columnStats,
  dedupeKeys,
  formatSignedCents,
  copyNumbers,
  normalizeDate,
  parseAmountCents,
  parseCsv,
  isTransactionRow,
  pickDisplayFields,
  rowNarrative,
  shapeFields,
  statementDateRange,
  uniqueMerchants,
  uploadLayout,
  type ShapeFields,
  type UploadLayout,
} from "./statement.js";

export { parseCsv } from "./statement.js";

export type ReportSummary = {
  loaded: boolean;
  count: number;
  startDate: string | null;
  endDate: string | null;
  uploadedAt: string | null;
  months: MonthSpend[];
};

type DateRange = { startDate: string | null; endDate: string | null };

type LedgerRecord = {
  id: number;
  payload: Record<string, string>;
  category: string | null;
  // Columns and sign saved with the row's upload. Null only for a legacy row.
  layout: UploadLayout | null;
  // The synced account the row is on. Absent or null for an uploaded row.
  accountId?: string | null;
};

// The server keeps one ledger. It is not split by identity: this server has
// one owner, and the Access policy decides who may sign in. LEDGER_DB names
// the SQLite file that holds it. With LEDGER_DB unset the ledger lives in
// memory and is gone on restart, which is what local development and the
// tests use.
let nodeLedger: Promise<NodeLedger> | null = null;

function ledgerLocation(): string {
  return process.env.LEDGER_DB?.trim() || ":memory:";
}

async function nodeStore(): Promise<LedgerStore> {
  nodeLedger ??= openNodeLedger(ledgerLocation());
  return (await nodeLedger).store;
}

// For tests that seed or inspect the ledger directly.
export function nodeLedgerForTests(): Promise<NodeLedger> {
  nodeLedger ??= openNodeLedger(ledgerLocation());
  return nodeLedger;
}

// Node tests share one process. Each test starts from an empty ledger.
export function resetMemoryLedgerForTests(): void {
  const open = nodeLedger;
  nodeLedger = null;
  void open?.then((ledger) => ledger.close()).catch(() => {});
}

const moduleUrl = import.meta.url;
const __filename =
  typeof moduleUrl === "string" && moduleUrl.length > 0
    ? fileURLToPath(moduleUrl)
    : "";

const app: Express = express();

const LOCAL_DEV_ORIGINS = ["http://localhost:8081", "http://localhost:19006"];

function allowedOrigins(): string[] | false {
  const configured = (process.env.CORS_ORIGIN ?? "")
    .split(",")
    .map((origin) => origin.trim())
    .filter((origin) => origin.length > 0 && origin !== "*");
  if (configured.length > 0) return configured;
  // A hosted server serves the app from its own origin, so CORS stays off.
  return accessRequired() ? false : LOCAL_DEV_ORIGINS;
}

app.use((req, res, next) => {
  const origin = allowedOrigins();
  // Production traffic is same-origin, so origin is false and CORS stays off.
  // Dev still allows localhost (or CORS_ORIGIN) and must echo credentials.
  cors(
    origin === false
      ? { origin: false }
      : {
          origin,
          credentials: true,
          allowedHeaders: ["Content-Type"],
        },
  )(req, res, next);
});
app.use(express.json());
app.use("/api", accessMiddleware);

// The CSV is held in memory (5 MB at most), so the server needs no writable
// folder beside its code.
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_UPLOAD_BYTES },
});

function needsCategory(category: string | null): boolean {
  return category === null || category === "unknown";
}

type RuleContext = (record: LedgerRecord) => ShapeFields;

// Columns and sign come from the layout saved with each upload, so two banks'
// exports can share one ledger, even with the same header row, and a later
// upload never changes how earlier rows read. Only a row with no saved layout
// falls back to its header row among the other such rows.
function ruleContext(records: LedgerRecord[]): RuleContext {
  let legacy: ((payload: Record<string, string>) => ShapeFields) | null = null;
  return (record) => {
    if (record.layout) return record.layout;
    legacy ??= shapeFields(
      records.filter((item) => !item.layout).map((item) => item.payload),
    );
    return legacy(record.payload);
  };
}

function creditMatch(record: LedgerRecord, context: RuleContext, purchases: Set<string>): boolean {
  const { fields, signed } = context(record);
  return signedCreditMatchesPurchase(
    rowNarrative(record.payload, fields.description),
    parseAmountCents(fields.amount ? record.payload[fields.amount] : undefined),
    signed,
    purchases,
  );
}

function ruledCategory(
  record: LedgerRecord,
  context: RuleContext,
  purchases: Set<string>,
): ReturnType<typeof categorizeNarrative> {
  const { fields, signed } = context(record);
  const narrative = rowNarrative(record.payload, fields.description);
  const cents = parseAmountCents(
    fields.amount ? record.payload[fields.amount] : undefined,
  );
  return categorizeNarrative(narrative, cents, signed, creditMatch(record, context, purchases));
}

// A merchant rule replaces a stored category that disagrees with it, including
// one the model previously saved. "other" with no matching rule stays put.
// The sign and columns come from each row's saved upload layout.
// After a rules bump, a row stored as income is resolved again whenever the
// new rules no longer call it income, including when the result is unknown
// (then the model decides). That covers old prefix and catch-all credits
// (a generic DIRECT DEPOSIT, an unmatched money-in) and refund rows that an
// older rule version stored as income (a signed money-in RETURN or DEBIT
// CARD RETURN with no merchant rule), so old ledgers pick up return netting.
function recordsToResolve(
  records: LedgerRecord[],
  context: RuleContext,
  stale: boolean,
  purchases: Set<string>,
): LedgerRecord[] {
  return records.filter((record) => {
    if (!stale) return needsCategory(record.category);
    const ruled = ruledCategory(record, context, purchases);
    if (ruled !== "unknown") return ruled !== record.category;
    // Stored income that the rules no longer call income, refunds included,
    // goes through the normal unknown/AI path used for other rechecks.
    if (record.category === "income") return true;
    return needsCategory(record.category);
  });
}

async function classifyUnknown(narratives: string[]): Promise<Map<string, Category>> {
  const assigned = new Map<string, Category>();
  for (let offset = 0; offset < narratives.length; offset += CATEGORY_BATCH) {
    const batch = narratives.slice(offset, offset + CATEGORY_BATCH);
    try {
      const raw = await completeChat(buildCategoryMessages(batch));
      for (const [merchant, category] of parseCategoryAssignments(raw, batch)) {
        assigned.set(merchant, category);
      }
    } catch (error) {
      console.error(
        "Category model failed:",
        error instanceof Error ? error.message : "unknown",
      );
    }
  }
  return assigned;
}

// `purchases` are the purchase merchants of the ledger (or the uploaded file),
// so a signed credit from one of them nets as a merchant credit.
async function resolveCategories(
  records: LedgerRecord[],
  context: RuleContext,
  purchases: Set<string>,
): Promise<LedgerRecord[]> {
  if (!records.length) return [];
  const draft = records.map((record) => {
    const { fields, signed } = context(record);
    return {
      record,
      narrative: rowNarrative(record.payload, fields.description),
      amountCents: parseAmountCents(fields.amount ? record.payload[fields.amount] : undefined),
      signed,
      creditMatch: creditMatch(record, context, purchases),
      ruled: ruledCategory(record, context, purchases),
    };
  });
  const pending = [
    ...new Set(
      draft
        .filter((item) => item.ruled === "unknown" && item.narrative.trim())
        .map((item) => item.narrative),
    ),
  ];
  const assigned = pending.length ? await classifyUnknown(pending) : new Map<string, Category>();
  return draft.map((item) => {
    if (item.ruled !== "unknown") {
      return { ...item.record, category: item.ruled };
    }
    const fromModel = assigned.get(item.narrative);
    // The model never decides income or deposits, and never turns a refund
    // into a non-spending row.
    const category = fromModel
      ? clampModelCategory(
          fromModel,
          item.narrative,
          item.amountCents,
          item.signed,
          item.creditMatch,
        )
      : "unknown";
    return { ...item.record, category };
  });
}

async function readLedger(): Promise<{
  records: LedgerRecord[];
  version: number;
  rulesVersion: string | null;
}> {
  return (await nodeStore()).load();
}

type AppendOutcome =
  | { ok: true; added: number; duplicates: number; total: number; version: number }
  | { ok: false; total: number };

// File rows (by index) the ledger does not hold yet, and the stored count, so
// the upload only categorizes rows it will keep and checks the row limit
// before any model call.
async function planUpload(keys: string[]): Promise<{ fresh: number[]; stored: number }> {
  return (await nodeStore()).plan(keys);
}

// Adds the file's new rows to the ledger. The ledger repeats the duplicate
// and row-limit checks in its own transaction, so two uploads racing cannot
// store a row twice or pass the limit. An upload that adds no
// rows leaves the version and the saved question alone.
async function appendLedger(
  rows: { payload: Record<string, string>; category: string; key: string; copy: number }[],
  range: DateRange,
  layout: UploadLayout,
): Promise<AppendOutcome> {
  return (await nodeStore()).append(rows, range, CATEGORY_RULES_VERSION, MAX_LEDGER_ROWS, layout);
}

// Removes every stored row and bumps the version, so work in flight gets 409
// and the saved question is gone.
async function clearLedger(): Promise<{ removed: number }> {
  return { removed: (await nodeStore()).clear().removed };
}

async function updateCategories(
  updates: { id: number; category: string }[],
  version: number,
  rulesVersion: string | null = null,
): Promise<boolean> {
  if (!updates.length && !rulesVersion) return true;
  return (await nodeStore()).updateCategories(updates, version, rulesVersion);
}

async function readIntent(version: number): Promise<QueryIntent | null> {
  const loaded = (await nodeStore()).loadIntent();
  const raw = loaded.version === version ? loaded.intent : null;
  if (!raw) return null;
  try {
    return validateIntent(JSON.parse(raw), "stored");
  } catch {
    return null;
  }
}

async function writeIntent(intent: QueryIntent, version: number): Promise<boolean> {
  return (await nodeStore()).saveIntent(JSON.stringify(intent), version);
}

async function saveRulesVersion(version: string, statementVersion: number): Promise<boolean> {
  return (await nodeStore()).saveRulesVersion(version, statementVersion);
}

async function hydrate(): Promise<{
  records: LedgerRecord[];
  version: number;
  unknown: number;
}> {
  const loaded = await readLedger();
  if (!loaded.records.length) {
    return { records: [], version: loaded.version, unknown: 0 };
  }
  const context = ruleContext(loaded.records);
  const stale = loaded.rulesVersion !== CATEGORY_RULES_VERSION;
  const purchases = ledgerPurchases(loaded.records, context);
  const pending = recordsToResolve(loaded.records, context, stale, purchases);
  let records = loaded.records;
  if (pending.length) {
    const resolved = await resolveCategories(pending, context, purchases);
    const updates = resolved
      .filter((record) => record.category !== null)
      .map((record) => ({ id: record.id, category: record.category ?? "unknown" }));
    const wrote = await updateCategories(
      updates,
      loaded.version,
      stale ? CATEGORY_RULES_VERSION : null,
    );
    if (!wrote) throw new StatementChanged();
    const byId = new Map(resolved.map((record) => [record.id, record.category]));
    records = loaded.records.map((record) => {
      const category = byId.get(record.id);
      return category === undefined ? record : { ...record, category };
    });
  } else if (stale) {
    const stamped = await saveRulesVersion(CATEGORY_RULES_VERSION, loaded.version);
    if (!stamped) throw new StatementChanged();
  }
  return {
    records,
    version: loaded.version,
    unknown: records.filter((record) => needsCategory(record.category)).length,
  };
}

// Purchase merchants across the whole ledger, so an unsigned bare RETURN can
// net against a purchase uploaded in the same or an earlier file. Report and
// query both use this, so they agree.
function ledgerPurchases(records: LedgerRecord[], fieldsFor: RuleContext): Set<string> {
  return purchaseMerchants(
    records.map((record) => {
      const { fields, signed } = fieldsFor(record);
      return {
        narrative: rowNarrative(record.payload, fields.description),
        amountCents: parseAmountCents(
          fields.amount ? record.payload[fields.amount] : undefined,
        ),
        signedLedger: signed,
      };
    }),
  );
}

// Categories for rows a sync is about to add, in order. It is the path an
// upload takes: the rules first, and the model only for merchants the rules
// do not know. The ledger's purchases are included, so a credit from a
// merchant already bought from reads as a refund.
export async function categorizeSyncedRows(payloads: Record<string, string>[]): Promise<string[]> {
  if (!payloads.length) return [];
  const stored = (await readLedger()).records;
  const drafts: LedgerRecord[] = payloads.map((payload, index) => ({
    id: -1 - index,
    payload,
    category: null,
    layout: SYNCED_LAYOUT,
  }));
  const all = [...stored, ...drafts];
  const context = ruleContext(all);
  const resolved = await resolveCategories(drafts, context, ledgerPurchases(all, context));
  return resolved.map((record) => record.category ?? "unknown");
}

// Tests set this to stand in for SimpleFIN, so no test makes a live request.
let testSimplefin: SyncDeps["fetchAccounts"] | null = null;

export function setSimplefinForTests(fetchImpl: SyncDeps["fetchAccounts"] | null): void {
  testSimplefin = fetchImpl;
}

function syncConfigured(): boolean {
  return !!process.env.SIMPLEFIN_ACCESS_URL?.trim();
}

// What a sync needs, or null when SimpleFIN is not set up on this server.
export async function syncDeps(): Promise<SyncDeps | null> {
  const raw = process.env.SIMPLEFIN_ACCESS_URL?.trim();
  if (!raw) return null;
  const access = parseAccessUrl(raw);
  return {
    store: await nodeStore(),
    fetchAccounts: testSimplefin ?? ((window) => fetchAccounts(access, window)),
    categorize: categorizeSyncedRows,
    maxRows: MAX_LEDGER_ROWS,
    rulesVersion: CATEGORY_RULES_VERSION,
    afterRun: async () => {
      try {
        await removeUploadRepeats();
      } catch {
        console.error("Removing uploaded rows the sync repeats failed.");
      }
      await matchPlanNow();
    },
  };
}

// Stored rows as the plan reads them: a date, the cleaned merchant, and an
// amount that is positive for money leaving the account. On a file with no
// signs, only income and other money in count as arriving.
export function toPlanTxs(records: LedgerRecord[]): PlanTx[] {
  if (!records.length) return [];
  const fieldsFor = ruleContext(records);
  const purchases = ledgerPurchases(records, fieldsFor);
  const txs: PlanTx[] = [];
  for (const record of records) {
    const { fields, signed } = fieldsFor(record);
    const narrative = rowNarrative(record.payload, fields.description);
    const amountCents = parseAmountCents(fields.amount ? record.payload[fields.amount] : undefined);
    if (!amountCents) continue;
    const category: Category | "unknown" =
      record.category && !needsCategory(record.category) ? (record.category as Category) : "unknown";
    const purchaseMatch = bareReturnMatchesPurchase(narrative, signed, purchases);
    let outCents: number;
    if (signed) outCents = -amountCents;
    else if (category === "income" || category === "money-in") outCents = -Math.abs(amountCents);
    else outCents = spendCentsFor(narrative, amountCents, signed, category, purchaseMatch);
    txs.push({
      id: record.id,
      date: normalizeDate(fields.date ? String(record.payload[fields.date] ?? "") : ""),
      merchant: cleanMerchantName(narrative, amountCents, signed, purchaseMatch),
      narrative,
      category,
      outCents,
      accountId: record.accountId ?? null,
    });
  }
  return txs;
}

// Marks plan items paid from the rows now in the ledger. Runs after each sync
// and each upload that stored something.
export async function matchPlanNow(): Promise<void> {
  const store = await nodeStore();
  if (!store.listPlanItems().length) return;
  recordPlanMatches(store, toPlanTxs(store.load().records), todayIn(readAlertSettings(store).zone));
}

// Removes uploaded rows that a synced account now holds too, and says how
// many went. Runs after each sync and each upload that stored something, so
// one transaction is counted once whichever way it arrived first.
export async function removeUploadRepeats(): Promise<number> {
  const store = await nodeStore();
  const uploads = store.uploadedRowUploads();
  if (!uploads.size) return 0;
  const uploaded: UploadedRow[] = [];
  const synced: SyncedRepeatRow[] = [];
  for (const tx of toPlanTxs(store.load().records)) {
    const row = { id: tx.id, date: tx.date, outCents: tx.outCents };
    const uploadId = uploads.get(tx.id);
    if (tx.accountId) synced.push({ ...row, accountId: tx.accountId });
    else if (uploadId !== undefined) uploaded.push({ ...row, uploadId });
  }
  const repeats = findUploadRepeats(uploaded, synced);
  if (!repeats.length) return 0;
  const { removed } = store.removeUploadedRows(repeats);
  if (removed) console.log(`Removed ${removed} uploaded rows that a synced account also holds.`);
  return removed;
}

// Removes uploaded rows that are not transactions: the blank lines and notes
// that uploads stored before they were filtered out. Runs once at start.
export async function removeNonTransactionRows(): Promise<number> {
  const store = await nodeStore();
  const uploads = store.uploadedRowUploads();
  if (!uploads.size) return 0;
  const records = store.load().records;
  const fieldsFor = ruleContext(records);
  const ids = records
    .filter((record) => uploads.has(record.id) && !isTransactionRow(record.payload, fieldsFor(record)))
    .map((record) => record.id);
  if (!ids.length) return 0;
  const { removed } = store.removeUploadedRows(ids);
  if (removed) console.log(`Removed ${removed} uploaded rows that are not transactions.`);
  return removed;
}

async function planTxs(): Promise<PlanTx[]> {
  return toPlanTxs((await nodeStore()).load().records);
}

// What the daily alert needs. The sync beforehand is offered only when sync
// is set up and today's allowance has room.
export async function alertDeps(): Promise<AlertDeps> {
  const store = await nodeStore();
  let sync: AlertDeps["sync"];
  try {
    const deps = await syncDeps();
    if (deps && manualSyncAllowedAt(store) === null) sync = () => runSync(deps, { manual: false });
  } catch {
    // Sync settings that cannot be read: the alert goes out on what is stored.
  }
  const click = process.env.ALERT_CLICK_URL?.trim();
  return {
    store,
    txs: planTxs,
    ntfy: readNtfyConfig(),
    publish: publishNotification,
    ...(sync ? { sync } : {}),
    ...(click ? { click } : {}),
  };
}

type OmittedRows = {
  zeroCount: number;
  unknownCount: number;
  unknownCents: number;
};

function toViews(records: LedgerRecord[]): { views: TxView[]; omitted: OmittedRows } {
  const omitted: OmittedRows = { zeroCount: 0, unknownCount: 0, unknownCents: 0 };
  if (!records.length) return { views: [], omitted };
  const fieldsFor = ruleContext(records);
  const purchases = ledgerPurchases(records, fieldsFor);
  const views: TxView[] = [];
  for (const record of records) {
    const { fields, signed } = fieldsFor(record);
    const rawDescription = String(record.payload[fields.description] ?? "");
    const narrative = rowNarrative(record.payload, fields.description);
    const amountCents = parseAmountCents(
      fields.amount ? record.payload[fields.amount] : undefined,
    );
    const spendCategory: Category | "unknown" =
      record.category && !needsCategory(record.category)
        ? (record.category as Category)
        : "unknown";
    const purchaseMatch = bareReturnMatchesPurchase(narrative, signed, purchases);
    const spendCents = spendCentsFor(
      narrative,
      amountCents,
      signed,
      spendCategory,
      purchaseMatch,
    );
    if (needsCategory(record.category)) {
      if (amountCents !== 0) {
        omitted.unknownCount += 1;
        omitted.unknownCents += Math.abs(amountCents);
      } else {
        omitted.zeroCount += 1;
      }
      continue;
    }
    if (!amountCents) {
      omitted.zeroCount += 1;
      continue;
    }
    let merchant = cleanMerchantName(narrative, amountCents, signed, purchaseMatch);
    // Only a placeholder description is renamed. "CHIPOTLE PENDING" keeps Chipotle.
    if (/^(pending|processing|process)$/i.test(rawDescription.trim())) {
      merchant = "Pending";
    } else if (merchant === "Unknown merchant") {
      merchant = "Unknown merchant";
    }
    views.push({
      date: normalizeDate(fields.date ? String(record.payload[fields.date] ?? "") : ""),
      merchant,
      narrative: narrative || rawDescription.toUpperCase(),
      amountCents,
      spendCents,
      incomeCents: incomeCentsFor(narrative, amountCents, signed),
      category: record.category as Category,
    });
  }
  if (omitted.zeroCount || omitted.unknownCount) {
    console.log("Rows left out of the total:", omitted);
  }
  return { views, omitted };
}

// Chart and quick-question totals. Uncategorized charges are kept as "other"
// so they can appear in the Other bar. Income, transfers, and credit-cards
// stay in the event list and are dropped later by buildMonthlySpend.
function toSpendEvents(records: LedgerRecord[]): SpendEvent[] {
  if (!records.length) return [];
  const fieldsFor = ruleContext(records);
  const purchases = ledgerPurchases(records, fieldsFor);
  const events: SpendEvent[] = [];
  for (const record of records) {
    const { fields, signed } = fieldsFor(record);
    const rawDescription = String(record.payload[fields.description] ?? "");
    const narrative = rowNarrative(record.payload, fields.description);
    const amountCents = parseAmountCents(
      fields.amount ? record.payload[fields.amount] : undefined,
    );
    if (!amountCents) continue;
    const spendCategory: Category | "unknown" =
      record.category && !needsCategory(record.category)
        ? (record.category as Category)
        : "unknown";
    const purchaseMatch = bareReturnMatchesPurchase(narrative, signed, purchases);
    const spendCents = spendCentsFor(
      narrative,
      amountCents,
      signed,
      spendCategory,
      purchaseMatch,
    );
    let merchant = cleanMerchantName(narrative, amountCents, signed, purchaseMatch);
    if (/^(pending|processing|process)$/i.test(rawDescription.trim())) {
      merchant = "Pending";
    }
    events.push({
      date: normalizeDate(fields.date ? String(record.payload[fields.date] ?? "") : ""),
      merchant,
      spendCents,
      category: spendCategory === "unknown" ? "other" : spendCategory,
    });
  }
  return events;
}

function omissionNote(omitted: OmittedRows): string {
  const lines: string[] = [];
  if (omitted.zeroCount) {
    const noun = omitted.zeroCount === 1 ? "row" : "rows";
    lines.push(
      `Not included in this total: ${omitted.zeroCount} zero-amount ${noun}.`,
    );
  }
  if (omitted.unknownCount) {
    const noun = omitted.unknownCount === 1 ? "charge" : "charges";
    lines.push(
      `Not included in this total: ${omitted.unknownCount} uncategorized ${noun} (${formatSignedCents(omitted.unknownCents)}).`,
    );
  }
  return lines.join("\n");
}

class StatementChanged extends Error {
  constructor() {
    super("statement-changed");
  }
}

async function isCurrent(version: number): Promise<boolean> {
  return (await nodeStore()).currentVersion() === version;
}

function statementConflict(res: Response): void {
  res.status(409).json({
    error: "The statement changed while this question was running. Ask again.",
  });
}

type IntentResolution = {
  intent: QueryIntent | null;
  invalidDateRange: boolean;
  invalidCalendarDate: boolean;
  // "since ..." that neither code nor the model could place on a calendar.
  unplacedDate?: boolean;
};

async function resolveIntent(
  question: string,
  previous: QueryIntent | null,
  known: string[],
  latestDate: string | null,
): Promise<IntentResolution> {
  const interpreted = interpretQuestion(question, previous, known, latestDate);
  if (interpreted?.invalidCalendarDate) {
    return { intent: null, invalidDateRange: false, invalidCalendarDate: true };
  }
  if (interpreted?.invalidDateRange) {
    return { intent: null, invalidDateRange: true, invalidCalendarDate: false };
  }
  if (interpreted?.confident) {
    return {
      intent: interpreted.intent,
      invalidDateRange: false,
      invalidCalendarDate: false,
    };
  }

  let modelIntent: QueryIntent | null = null;
  try {
    const raw = await completeChat(buildIntentMessages(question, previous));
    modelIntent = intentFromModel(raw, question);
  } catch (error) {
    console.error(
      "Intent model failed:",
      error instanceof Error ? error.message : "unknown",
    );
  }
  if (
    modelIntent &&
    interpreted?.unrecognized &&
    modelIntent.scope === "all-spending"
  ) {
    modelIntent = null;
  }
  // An unplaced "since" must not fall back to every row: without a start
  // date the answer would quietly cover the whole ledger.
  if (interpreted?.unplacedSince && !modelIntent?.dateFrom) {
    return {
      intent: null,
      invalidDateRange: false,
      invalidCalendarDate: false,
      unplacedDate: true,
    };
  }
  if (modelIntent) {
    return { intent: modelIntent, invalidDateRange: false, invalidCalendarDate: false };
  }
  if (
    interpreted &&
    (interpreted.intent.categories.length > 0 ||
      interpreted.intent.merchants.length > 0 ||
      interpreted.intent.excludeMerchants.length > 0)
  ) {
    return {
      intent: interpreted.intent,
      invalidDateRange: false,
      invalidCalendarDate: false,
    };
  }
  return { intent: null, invalidDateRange: false, invalidCalendarDate: false };
}

function withMonths(
  summary: {
    loaded: boolean;
    count: number;
    startDate: string | null;
    endDate: string | null;
    uploadedAt: string | null;
  },
  records: LedgerRecord[],
): ReportSummary {
  return {
    ...summary,
    months: summary.loaded ? buildMonthlySpend(toSpendEvents(records)) : [],
  };
}

async function reportFor(): Promise<ReportSummary> {
  const store = await nodeStore();
  return withMonths(store.summary(), store.load().records);
}

export function indexesInRange(indexes: unknown, length: number): number[] {
  if (!Array.isArray(indexes) || length < 1) return [];
  const picked: number[] = [];
  for (const index of indexes) {
    if (typeof index !== "number" || !Number.isInteger(index)) continue;
    if (index < 1 || index > length) continue;
    picked.push(index);
  }
  return picked;
}

app.post(
  "/api/upload",
  upload.single("file"),
  async (req: Request, res: Response) => {
    if (!req.file) {
      res.status(400).json({ error: "No file uploaded" });
      return;
    }

    try {
      let rawCsv: string;
      if (req.file.buffer) {
        rawCsv = req.file.buffer.toString("utf8");
      } else if (req.file.path) {
        const targetPath = path.resolve(req.file.path);
        rawCsv = fs.readFileSync(targetPath, "utf8");
        try {
          fs.unlinkSync(targetPath);
        } catch (err) {
          console.error("File lock warning on Windows: ", err);
        }
      } else {
        res.status(400).json({ error: "No file uploaded" });
        return;
      }

      // Blank lines and the notes under a bank's export are not stored.
      const parsed = await parseCsv(rawCsv);
      const parsedLayout = uploadLayout(parsed);
      const rows = parsed.filter((row) => isTransactionRow(row, parsedLayout));
      const ignored = parsed.length - rows.length;
      if (rows.length > MAX_LEDGER_ROWS) {
        res.status(413).json({
          error: `Statement has ${rows.length} rows. The limit is ${MAX_LEDGER_ROWS}.`,
        });
        return;
      }
      // A row the ledger already holds is skipped. Two identical rows in one
      // file are both kept unless the ledger already has both.
      const keys = dedupeKeys(rows);
      const plan = await planUpload(keys);
      if (plan.stored + plan.fresh.length > MAX_LEDGER_ROWS) {
        res.status(413).json({
          error: `This upload would bring the ledger to ${plan.stored + plan.fresh.length} rows. The limit is ${MAX_LEDGER_ROWS}.`,
        });
        return;
      }
      // Columns and sign come from the whole file, duplicates included, and
      // are saved with this upload.
      const layout = uploadLayout(rows);
      // Each new row keeps its copy number from the whole file, so the append
      // compares copy 2 of a fare with the one copy already stored instead of
      // treating it as copy 1 of a shorter list.
      const copies = copyNumbers(keys);
      const pending = plan.fresh.map((index) => ({
        payload: rows[index] ?? {},
        key: keys[index] ?? "",
        copy: copies[index] ?? 1,
      }));
      const uploadedRows: LedgerRecord[] = pending.map((row) => ({
        id: 0,
        payload: row.payload,
        category: null,
        layout,
      }));
      // Purchases from the whole file, rows already stored included, so a
      // merchant credit nets even when its purchase was uploaded before.
      const filePurchases = ledgerPurchases(
        rows.map((payload) => ({ id: 0, payload, category: null, layout })),
        () => layout,
      );
      const categorized = await resolveCategories(uploadedRows, () => layout, filePurchases);
      const range = rows.length ? statementDateRange(rows) : { startDate: null, endDate: null };
      const saved = await appendLedger(
        categorized.map((record, index) => ({
          payload: record.payload,
          category: record.category ?? "unknown",
          key: pending[index]?.key ?? "",
          copy: pending[index]?.copy ?? 1,
        })),
        range,
        layout,
      );
      if (!saved.ok) {
        res.status(413).json({
          error: `This upload would bring the ledger to ${saved.total} rows. The limit is ${MAX_LEDGER_ROWS}.`,
        });
        return;
      }
      // Rows dated inside a period the sync already covers may repeat synced
      // transactions. A bank export and the sync word one charge differently,
      // so one row cannot be matched by itself. The upload goes through.
      // Where the upload is plainly a synced account's statement, its paired
      // rows are removed again and the warning counts only what is left.
      let repeats = 0;
      if (saved.added) {
        try {
          repeats = await removeUploadRepeats();
        } catch {
          console.error("Removing uploaded rows the sync repeats failed.");
        }
      }
      const added = Math.max(0, saved.added - repeats);
      const inSyncedDates = saved.added ? await syncedOverlap(pending.map((row) => row.payload), layout) : null;
      const overlap =
        inSyncedDates && inSyncedDates.rows > repeats
          ? { rows: inSyncedDates.rows - repeats, since: inSyncedDates.since }
          : null;
      if (saved.added) {
        try {
          await matchPlanNow();
        } catch {
          console.error("Plan matching after the upload failed.");
        }
      }
      const fields = rows[0] ? Object.keys(rows[0]) : [];
      const displayFields = rows.length ? pickDisplayFields(rows) : null;
      const columns = fields.map((field) => columnStats(rows, field));
      const uncategorized = categorized.filter((record) =>
        needsCategory(record.category),
      ).length;
      const categoryCounts: Record<string, number> = {};
      for (const record of categorized) {
        const key = record.category ?? "unknown";
        categoryCounts[key] = (categoryCounts[key] ?? 0) + 1;
      }
      console.log("Upload categorized:", {
        count: categorized.length,
        categoryCounts,
        uncategorized,
      });
      res.json({
        message: "Data ingested successfully!",
        count: rows.length,
        added,
        duplicates: rows.length - added,
        total: saved.total - repeats,
        ...(repeats ? { repeatsRemoved: repeats } : {}),
        ...(ignored ? { ignored } : {}),
        uncategorized,
        ...(overlap
          ? {
              syncedOverlap: overlap,
              warning: `${overlap.rows} of these rows are dated on or after ${overlap.since}, where accounts are already synced, and may repeat synced transactions.`,
            }
          : {}),
        fields,
        mappedFields: displayFields,
        columns,
        sampleRows: rows.slice(0, 3),
        sampleMerchants: displayFields?.description
          ? uniqueMerchants(rows, displayFields.description, 15)
          : [],
      });
    } catch (error) {
      console.error("Upload parse failed:", error);
      res.status(500).json({ error: "Failed to read the uploaded report." });
    }
  },
);

app.post("/api/query", async (req: Request, res: Response): Promise<void> => {
  try {
    const question = String(req.body?.question ?? "").trim();
    // Reject a bad calendar token before hydrate. Hydrate classifies unknown
    // merchants and would call the model even though the question cannot run.
    if (question) {
      const preview = interpretQuestion(question, null, []);
      if (preview?.invalidCalendarDate) {
        res.status(400).json({ error: "That is not a valid calendar date." });
        return;
      }
      if (preview?.invalidDateRange) {
        res.status(400).json({ error: "The start date is after the end date." });
        return;
      }
    }
    const hydrated = await hydrate();
    if (!hydrated.records.length) {
      res.status(400).json({ error: "Please upload a transaction report first." });
      return;
    }
    if (!question) {
      res.json({
        answer: "I couldn't tell which category or merchant you meant.",
      });
      return;
    }
    if (!(await isCurrent(hydrated.version))) {
      statementConflict(res);
      return;
    }
    const { views, omitted } = toViews(hydrated.records);
    const known = views.flatMap((view) => [view.narrative, view.merchant]);
    // The stored summary covers every row, uncategorized and zero rows too.
    const latestDate =
      (await reportFor()).endDate ??
      views.reduce<string | null>(
        (latest, view) => (view.date && (!latest || view.date > latest) ? view.date : latest),
        null,
      );
    const previous = await readIntent(hydrated.version);
    const resolved = await resolveIntent(question, previous, known, latestDate);
    if (!(await isCurrent(hydrated.version))) {
      statementConflict(res);
      return;
    }
    if (resolved.invalidCalendarDate) {
      res.status(400).json({ error: "That is not a valid calendar date." });
      return;
    }
    if (resolved.invalidDateRange) {
      res.status(400).json({ error: "The start date is after the end date." });
      return;
    }
    if (resolved.unplacedDate) {
      res.json({
        answer:
          "I couldn't place that date. Try a month and year or a full date, like since March 2026 or since 2026-03-15.",
      });
      return;
    }
    const intent = resolved.intent;
    if (!intent) {
      const note = omissionNote(omitted);
      res.json({
        answer: note
          ? `I couldn't tell which category or merchant you meant.\n${note}`
          : "I couldn't tell which category or merchant you meant.",
      });
      return;
    }
    const saved = await writeIntent(intent, hydrated.version);
    if (!saved || !(await isCurrent(hydrated.version))) {
      statementConflict(res);
      return;
    }
    const matched = selectTransactions(views, intent);
    const note = omissionNote(omitted);
    const answer = note ? `${formatAnswer(matched, intent)}\n${note}` : formatAnswer(matched, intent);
    res.json({ answer });
  } catch (error) {
    if (error instanceof StatementChanged) {
      statementConflict(res);
      return;
    }
    console.error("Agent Execution Bug: ", error);
    res.status(500).json({ error: "Failed to process financial array accurately." });
  }
});

// Deletes the caller's whole ledger so a bad upload can be removed and a full
// ledger can start over. Same Access check as every /api route.
app.delete("/api/ledger", async (_req: Request, res: Response) => {
  res.set("Cache-Control", "no-store");
  try {
    const cleared = await clearLedger();
    res.json({ ok: true, removed: cleared.removed, total: 0 });
  } catch (error) {
    console.error("Ledger clear failed:", error);
    res.status(500).json({ error: "Internal server error." });
  }
});

app.get("/api/report", async (_req: Request, res: Response) => {
  res.set("Cache-Control", "no-store");
  try {
    res.json(await reportFor());
  } catch (error) {
    console.error("Report lookup failed:", error);
    res.status(500).json({ error: "Internal server error." });
  }
});

// How many uploaded rows fall on or after the earliest synced date of any
// account, or null when none do or nothing is synced.
async function syncedOverlap(
  payloads: Record<string, string>[],
  layout: UploadLayout,
): Promise<{ rows: number; since: string } | null> {
  const synced = (await nodeStore())
    .listAccounts()
    .map((account) => account.earliestSynced)
    .filter((day): day is string => !!day)
    .sort();
  const since = synced[0];
  const dateField = layout.fields.date;
  if (!since || !dateField) return null;
  const rows = payloads.filter((payload) => {
    const day = normalizeDate(String(payload[dateField] ?? ""));
    return !!day && day >= since;
  }).length;
  return rows ? { rows, since } : null;
}

// ---- Synced accounts ----

app.get("/api/accounts", async (_req: Request, res: Response) => {
  res.set("Cache-Control", "no-store");
  try {
    res.json({ accounts: (await nodeStore()).listAccounts() });
  } catch (error) {
    console.error("Accounts lookup failed:", error instanceof Error ? error.message : "unknown error");
    res.status(500).json({ error: "Internal server error." });
  }
});

// Sets what an account is used for, and how its balance is read. Nothing is
// fetched here: the next sync brings a newly enabled account's history.
app.put("/api/accounts/:id", async (req: Request, res: Response) => {
  res.set("Cache-Control", "no-store");
  try {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const change: { role?: "cash" | "card" | "ignored"; owedIsNegative?: boolean; cashIsAvailable?: boolean } = {};
    if (body.role !== undefined) {
      if (body.role !== "cash" && body.role !== "card" && body.role !== "ignored") {
        res.status(400).json({ error: "The role must be cash, card or ignored." });
        return;
      }
      change.role = body.role;
    }
    for (const flag of ["owedIsNegative", "cashIsAvailable"] as const) {
      if (body[flag] === undefined) continue;
      if (typeof body[flag] !== "boolean") {
        res.status(400).json({ error: `${flag} must be true or false.` });
        return;
      }
      change[flag] = body[flag];
    }
    if (!Object.keys(change).length) {
      res.status(400).json({ error: "Nothing to change. Send role, owedIsNegative or cashIsAvailable." });
      return;
    }
    const store = await nodeStore();
    const id = String(req.params.id ?? "");
    if (!store.setAccount(id, change)) {
      res.status(404).json({ error: "There is no such account." });
      return;
    }
    res.json({ account: store.listAccounts().find((account) => account.id === id) });
  } catch (error) {
    console.error("Account update failed:", error instanceof Error ? error.message : "unknown error");
    res.status(500).json({ error: "Internal server error." });
  }
});

// How the sync is doing. Never includes anything of the SimpleFIN access.
app.get("/api/sync", async (_req: Request, res: Response) => {
  res.set("Cache-Control", "no-store");
  try {
    const store = await nodeStore();
    const state = store.syncState();
    const configured = syncConfigured();
    res.json({
      configured,
      running: syncIsRunning(),
      lastSuccessAt: state.lastSuccessAt,
      last: state.last,
      nextScheduledAt: configured ? nextScheduledSync(store) : null,
      nextManualAllowedAt: configured ? manualSyncAllowedAt(store) : null,
    });
  } catch (error) {
    console.error("Sync status failed:", error instanceof Error ? error.message : "unknown error");
    res.status(500).json({ error: "Internal server error." });
  }
});

// A first sync can take a while. The request answers when the sync is done,
// or after this long with "running", and the sync carries on by itself.
const SYNC_WAIT_MS = 20_000;

app.post("/api/sync", async (_req: Request, res: Response) => {
  res.set("Cache-Control", "no-store");
  try {
    let deps: SyncDeps | null;
    try {
      deps = await syncDeps();
    } catch (error) {
      // A saved access that cannot be read. The message never repeats it.
      res.status(503).json({
        error: error instanceof SimplefinError ? error.message : "Sync is not set up correctly on this server.",
      });
      return;
    }
    if (!deps) {
      res.status(503).json({ error: "Sync is not set up on this server." });
      return;
    }
    const pending = runSync(deps, { manual: true });
    let timer: NodeJS.Timeout | undefined;
    const waited = new Promise<"waiting">((resolve) => {
      timer = setTimeout(() => resolve("waiting"), SYNC_WAIT_MS);
    });
    const outcome = await Promise.race([pending, waited]);
    clearTimeout(timer);
    if (outcome === "waiting") {
      res.status(202).json({ status: "running" });
      return;
    }
    if (outcome.status === "busy") {
      res.status(409).json({ error: "A sync is already running." });
      return;
    }
    if (outcome.status === "over-allowance") {
      res.status(429).json({
        error: "Today's sync allowance is used up.",
        nextAllowedAt: outcome.nextAllowedAt,
      });
      return;
    }
    res.json({ status: "done", run: outcome.run });
  } catch (error) {
    console.error("Sync request failed:", error instanceof Error ? error.message : "unknown error");
    res.status(500).json({ error: "Internal server error." });
  }
});

registerPlanRoutes(app, { store: nodeStore, txs: planTxs });

app.get("/api/health", (_req: Request, res: Response) => {
  const provider = llmProvider();
  res.json({
    ok: true,
    runtime: "node",
    llm: provider,
    model: provider === "workers-ai" ? workersAiModel() : ollamaModel(),
    ledger: ledgerLocation() === ":memory:" ? "memory" : "sqlite",
  });
});

app.use(
  (
    error: unknown,
    _req: Request,
    res: Response,
    next: (error?: unknown) => void,
  ) => {
    if (error instanceof multer.MulterError && error.code === "LIMIT_FILE_SIZE") {
      res.status(413).json({ error: "File is larger than 5 MB." });
      return;
    }
    next(error);
  },
);

app.use((error: unknown, _req: Request, res: Response, _next: (error?: unknown) => void) => {
  console.error(
    "Request failed:",
    error instanceof Error ? error.message : "unknown error",
  );
  if (res.headersSent) return;
  res.status(500).json({ error: "Internal server error." });
});

export { app };

const entry = process.argv[1];
const isNodeEntry = !!entry && !!__filename && path.resolve(entry) === __filename;

if (isNodeEntry) {
  const port = Number(process.env.PORT ?? PORT);
  // HOST=127.0.0.1 keeps a hosted server reachable only through its proxy.
  const host = process.env.HOST?.trim();
  const ready = () =>
    console.log(`Backend active on http://${host || "localhost"}:${port}`);
  // Open a ledger file before taking requests, so a bad path stops the
  // service at start instead of failing the first upload.
  if (ledgerLocation() !== ":memory:") {
    nodeStore()
      .catch((error: unknown) => {
        console.error(
          "Could not open the ledger:",
          error instanceof Error ? error.message : "unknown error",
        );
        process.exit(1);
      })
      .then(() => removeNonTransactionRows())
      .catch(() => console.error("Removing uploaded rows that are not transactions failed."));
  }
  if (host) app.listen(port, host, ready);
  else app.listen(port, ready);
  // Fetch from the banks on the schedule. The check runs each minute and does
  // nothing unless a sync is due. Without SimpleFIN set up it never fetches.
  const tick = () => {
    syncDeps()
      .then((deps) => (deps ? scheduleTick(deps) : null))
      .then((outcome) => {
        if (outcome?.status === "done") {
          const { run } = outcome;
          console.log(`Sync ${run.outcome}: ${run.added} new rows, ${run.problems.length} problems`);
        }
      })
      .catch((error: unknown) => {
        // The message of a settings error never repeats the setting.
        console.error("Sync could not start:", error instanceof Error ? error.message : "unknown error");
      });
  };
  setTimeout(tick, 15_000).unref();
  setInterval(tick, 60_000).unref();
  // The daily alert shares the minute tick. Its first check at start is what
  // sends a morning alert the server was down for.
  const alert = () => {
    alertDeps()
      .then((deps) => alertTick(deps))
      .catch(() => {
        console.error("The daily alert check failed.");
      });
  };
  setTimeout(alert, 20_000).unref();
  setInterval(alert, 60_000).unref();
  // Close the ledger file cleanly when the service is stopped or restarted.
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.once(signal, () => {
      const open = nodeLedger;
      const done = () => process.exit(0);
      if (!open) done();
      else open.then((ledger) => ledger.close()).then(done, done);
    });
  }
}
