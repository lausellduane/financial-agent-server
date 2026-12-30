// Fetching accounts through SimpleFIN into the ledger.
//
// One sync is: ask SimpleFIN for what changed, note every account it reports,
// and for each account the owner gave a role, add its new posted transactions
// and its balance. An account that failed is skipped and keeps what it had.
import type {
  AccountRecord,
  BalanceReading,
  LedgerStore,
  SyncProblem,
  SyncRun,
  SyncedRow,
  TxRow,
} from "./ledger-store.js";
import {
  SimplefinError,
  type FetchWindow,
  type SimplefinAccount,
  type SimplefinAccountSet,
  type SimplefinTransaction,
} from "./simplefin.js";
import { dedupeKeys, parseAmountCents } from "./statement.js";

const DAY = 86_400;
// Each window overlaps the last by a few days, as SimpleFIN asks, so a
// transaction a bank posts late is not missed. Stored ids make that safe.
export const OVERLAP_DAYS = 5;
// SimpleFIN recommends at most 45 days per request, and warns past that.
export const WINDOW_DAYS = 45;
// The first fetch walks back this many windows: about a year.
export const MAX_BACKFILL_WINDOWS = 8;
// An account's first fetch stops after this many windows in a row with
// nothing in them: 90 quiet days.
export const EMPTY_WINDOWS_TO_STOP = 2;
// SimpleFIN allows about 24 requests a day of each kind. Stay under it.
export const DAILY_REQUEST_BUDGET = 20;

// ---- Rows ----

function isoDay(seconds: number): string {
  // Banks report a posted day as a time on that day in UTC.
  return new Date(seconds * 1000).toISOString().slice(0, 10);
}

export function accountLabel(account: { institution: string; name: string }): string {
  return [account.institution, account.name].filter(Boolean).join(" / ");
}

// A posted transaction as a ledger row. The columns and the signed amount
// match SYNCED_LAYOUT, so the row reads exactly like an uploaded one.
export function toLedgerRow(
  account: { institution: string; name: string },
  tx: SimplefinTransaction,
): TxRow {
  return {
    Date: isoDay(tx.posted),
    Description: tx.description,
    Amount: tx.amount,
    Account: accountLabel(account),
  };
}

// Pending transactions are left out: their id and amount can still change.
export function postedTransactions(account: SimplefinAccount): SimplefinTransaction[] {
  return account.transactions.filter((tx) => !tx.pending && tx.posted > 0);
}

function balanceOf(account: SimplefinAccount): BalanceReading | null {
  if (!account.balance) return null;
  return {
    balanceCents: parseAmountCents(account.balance),
    availableCents:
      account.availableBalance === null ? null : parseAmountCents(account.availableBalance),
    balanceDate: new Date((account.balanceDate || 0) * 1000).toISOString(),
  };
}

// ---- The daily request allowance ----

type RequestCount = { day: string; general: number; account: number };

function readCount(store: LedgerStore, now: Date): RequestCount {
  const day = now.toISOString().slice(0, 10);
  try {
    const parsed = JSON.parse(store.meta("sync_requests") ?? "") as Partial<RequestCount>;
    if (parsed.day === day) {
      return { day, general: Number(parsed.general) || 0, account: Number(parsed.account) || 0 };
    }
  } catch {
    // No count yet, or one that cannot be read: start the day at zero.
  }
  return { day, general: 0, account: 0 };
}

function countRequest(store: LedgerStore, now: Date, kind: "general" | "account"): void {
  const count = readCount(store, now);
  count[kind] += 1;
  store.setMeta("sync_requests", JSON.stringify(count));
}

function nextUtcDay(now: Date): string {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1)).toISOString();
}

// When a sync may next be asked for: null when one is allowed now, or the
// time today's allowance resets.
export function manualSyncAllowedAt(store: LedgerStore, now: Date = new Date()): string | null {
  return readCount(store, now).general >= DAILY_REQUEST_BUDGET ? nextUtcDay(now) : null;
}

// ---- One sync ----

export type SyncDeps = {
  store: LedgerStore;
  // One request to SimpleFIN. Throws SimplefinError when the whole request fails.
  fetchAccounts: (window: FetchWindow) => Promise<SimplefinAccountSet>;
  // Categories for new rows, in order, through the same rules-then-model path
  // an upload uses.
  categorize: (rows: TxRow[]) => Promise<string[]>;
  maxRows: number;
  rulesVersion: string;
  now?: () => Date;
  // Runs once a sync that stored something has finished, for work that
  // follows from new rows. Its failure does not fail the sync.
  afterRun?: () => void | Promise<void>;
};

export type SyncOutcome =
  | { status: "done"; run: SyncRun }
  | { status: "busy" }
  | { status: "over-allowance"; nextAllowedAt: string };

const FIRST_FETCH_DONE = "first_fetch:";

function problemsFrom(set: SimplefinAccountSet): SyncProblem[] {
  return set.problems.map((problem) => ({
    code: problem.code,
    message: problem.message,
    institution: problem.connectionId
      ? (set.connections.find((c) => c.id === problem.connectionId)?.name ?? null)
      : null,
    account: problem.accountId
      ? (set.accounts.find((a) => a.id === problem.accountId)?.name ?? null)
      : null,
  }));
}

// Accounts a reply says not to trust this time: one named by an account
// problem, and every account of a connection that failed.
function failedAccountIds(set: SimplefinAccountSet): Set<string> {
  const failed = new Set<string>();
  for (const problem of set.problems) {
    if (problem.accountId && problem.code.startsWith("act.")) failed.add(problem.accountId);
    if (problem.connectionId && problem.code.startsWith("con.")) {
      for (const account of set.accounts) {
        if (account.connectionId === problem.connectionId) failed.add(account.id);
      }
    }
  }
  return failed;
}

function describeFailure(error: unknown): SyncProblem {
  if (error instanceof SimplefinError) {
    return { code: error.kind, message: error.message, institution: null, account: null };
  }
  // Anything else is ours. Its text is not shown: it could name a row.
  return { code: "internal", message: "The sync stopped on an unexpected error.", institution: null, account: null };
}

let running = false;

export function syncIsRunning(): boolean {
  return running;
}

// Runs one sync. Never throws: a failure is recorded as a failed run.
export async function runSync(deps: SyncDeps, options: { manual: boolean }): Promise<SyncOutcome> {
  const clock = deps.now ?? (() => new Date());
  if (running) return { status: "busy" };
  const started = clock();
  if (readCount(deps.store, started).general >= DAILY_REQUEST_BUDGET) {
    return { status: "over-allowance", nextAllowedAt: nextUtcDay(started) };
  }
  running = true;
  const problems: SyncProblem[] = [];
  let added = 0;
  let skipped = 0;
  let failed = false;
  try {
    const { store } = deps;
    const nowSeconds = Math.floor(started.getTime() / 1000);
    const lastSuccess = store.syncState().lastSuccessAt;
    const since = lastSuccess
      ? Math.floor(new Date(lastSuccess).getTime() / 1000) - OVERLAP_DAYS * DAY
      : nowSeconds - OVERLAP_DAYS * DAY;

    countRequest(store, started, "general");
    const recent = await deps.fetchAccounts({
      // Never more than one window, however long the server was off.
      startDate: Math.max(since, nowSeconds + DAY - WINDOW_DAYS * DAY),
      endDate: nowSeconds + DAY,
    });
    problems.push(...problemsFrom(recent));
    store.noteAccounts(
      recent.accounts.map((account) => ({
        id: account.id,
        institution: account.institution,
        name: account.name,
        currency: account.currency,
      })),
      started.toISOString(),
    );
    const unusable = failedAccountIds(recent);
    const reported = new Map(recent.accounts.map((account) => [account.id, account]));
    const enabled = store
      .listAccounts()
      .filter((account) => account.role === "cash" || account.role === "card");

    // Transactions to store, per account. The recent window to begin with.
    const found = new Map<string, Map<string, SimplefinTransaction>>();
    const collect = (account: SimplefinAccount) => {
      const byId = found.get(account.id) ?? new Map<string, SimplefinTransaction>();
      for (const tx of postedTransactions(account)) byId.set(tx.id, tx);
      found.set(account.id, byId);
    };
    for (const account of recent.accounts) collect(account);

    // The first fetch: an account that has never been fetched in full gets
    // its history, a window at a time, until two windows in a row come back
    // empty.
    const firstFetch = enabled.filter(
      (account) =>
        reported.has(account.id) &&
        !unusable.has(account.id) &&
        !store.meta(FIRST_FETCH_DONE + account.id),
    );
    const fetchedInFull = new Set<string>();
    if (firstFetch.length) {
      let wanted = firstFetch.map((account) => account.id);
      let complete = true;
      const emptyRuns = new Map<string, number>();
      for (let step = 0; step < MAX_BACKFILL_WINDOWS && wanted.length; step += 1) {
        if (readCount(store, started).account >= DAILY_REQUEST_BUDGET) {
          complete = false;
          problems.push({
            code: "allowance",
            message: "Today's request allowance ran out before all history was fetched. The rest follows at the next sync.",
            institution: null,
            account: null,
          });
          break;
        }
        const end = nowSeconds + DAY - step * WINDOW_DAYS * DAY;
        countRequest(store, started, "account");
        const older = await deps.fetchAccounts({
          startDate: end - WINDOW_DAYS * DAY,
          endDate: end,
          accountIds: wanted,
        });
        const olderFailed = failedAccountIds(older);
        for (const id of olderFailed) unusable.add(id);
        for (const problem of problemsFrom(older)) {
          if (!problems.some((known) => known.code === problem.code && known.message === problem.message)) {
            problems.push(problem);
          }
        }
        const stillGoing: string[] = [];
        for (const account of older.accounts) {
          if (!wanted.includes(account.id) || olderFailed.has(account.id)) continue;
          collect(account);
          const empty = postedTransactions(account).length ? 0 : (emptyRuns.get(account.id) ?? 0) + 1;
          emptyRuns.set(account.id, empty);
          if (empty < EMPTY_WINDOWS_TO_STOP) stillGoing.push(account.id);
        }
        wanted = stillGoing;
      }
      if (complete) {
        for (const account of firstFetch) {
          if (!unusable.has(account.id)) fetchedInFull.add(account.id);
        }
      }
    }

    // Only rows the ledger does not hold are categorized, so a model call is
    // never spent on a transaction that is already stored.
    type Pending = { account: AccountRecord; txs: SimplefinTransaction[]; payloads: TxRow[] };
    const pending: Pending[] = [];
    for (const account of enabled) {
      const source = reported.get(account.id);
      if (!source) continue;
      if (unusable.has(account.id)) {
        skipped += 1;
        continue;
      }
      const all = [...(found.get(account.id)?.values() ?? [])].sort((a, b) => a.posted - b.posted);
      const fresh = new Set(store.freshSourceIds(account.id, all.map((tx) => tx.id)));
      const txs = all.filter((tx) => fresh.has(tx.id));
      pending.push({ account, txs, payloads: txs.map((tx) => toLedgerRow(source, tx)) });
    }
    const flat = pending.flatMap((item) => item.payloads);
    const categories = flat.length ? await deps.categorize(flat) : [];
    const keys = dedupeKeys(flat);

    let offset = 0;
    for (const item of pending) {
      const rows: SyncedRow[] = item.txs.map((tx, index) => ({
        sourceId: tx.id,
        payload: item.payloads[index] as TxRow,
        category: categories[offset + index] ?? "unknown",
        key: keys[offset + index] ?? "",
      }));
      offset += item.txs.length;
      const source = reported.get(item.account.id) as SimplefinAccount;
      const result = store.appendSynced(
        item.account.id,
        rows,
        balanceOf(source),
        deps.rulesVersion,
        deps.maxRows,
      );
      if (result.ok) {
        added += result.added;
        if (fetchedInFull.has(item.account.id)) {
          store.setMeta(FIRST_FETCH_DONE + item.account.id, started.toISOString());
        }
      } else {
        skipped += 1;
        problems.push({
          code: result.reason,
          message:
            result.reason === "limit"
              ? `Adding these rows would pass the ledger's limit of ${deps.maxRows} rows, so none were added for this account.`
              : "This account could not be stored.",
          institution: item.account.institution,
          account: item.account.name,
        });
      }
    }
  } catch (error) {
    failed = true;
    problems.push(describeFailure(error));
  } finally {
    running = false;
  }
  const run: SyncRun = {
    startedAt: started.toISOString(),
    finishedAt: clock().toISOString(),
    outcome: failed ? "failed" : problems.length || skipped ? "partial" : "ok",
    added,
    problems,
    manual: options.manual,
  };
  try {
    deps.store.recordSyncRun(run);
  } catch {
    // The run itself is done. A status that could not be saved is not worth failing for.
  }
  if (!failed && deps.afterRun) {
    try {
      await deps.afterRun();
    } catch {
      console.error("The step after the sync failed.");
    }
  }
  return { status: "done", run };
}

// ---- The schedule ----

export type SyncSchedule = { hour: number; minute: number };

// A sync runs four times a day, at a minute picked once at random and kept,
// which is what SimpleFIN asks of scheduled clients.
export function readSchedule(store: LedgerStore, random: () => number = Math.random): SyncSchedule {
  try {
    const parsed = JSON.parse(store.meta("sync_schedule") ?? "") as Partial<SyncSchedule>;
    const hour = Number(parsed.hour);
    const minute = Number(parsed.minute);
    if (Number.isInteger(hour) && hour >= 0 && hour < 6 && Number.isInteger(minute) && minute >= 0 && minute < 60) {
      return { hour, minute };
    }
  } catch {
    // None saved yet.
  }
  const schedule = { hour: Math.floor(random() * 6), minute: Math.floor(random() * 60) };
  store.setMeta("sync_schedule", JSON.stringify(schedule));
  return schedule;
}

// The start of the six-hour slot `now` is in: the latest scheduled time that
// is not in the future.
export function currentSlot(now: Date, schedule: SyncSchedule): Date {
  const SIX_HOURS = 6 * 3600 * 1000;
  const offset = (schedule.hour * 60 + schedule.minute) * 60 * 1000;
  return new Date(Math.floor((now.getTime() - offset) / SIX_HOURS) * SIX_HOURS + offset);
}

// Whether a scheduled sync is due: the current slot has not been run yet.
// After the server was off across a slot, this is true at start, which is the
// catch-up.
export function scheduledSyncDue(store: LedgerStore, now: Date, schedule: SyncSchedule): boolean {
  const slot = currentSlot(now, schedule).toISOString();
  return (store.meta("sync_last_slot") ?? "") < slot;
}

export function markSlotRun(store: LedgerStore, now: Date, schedule: SyncSchedule): void {
  store.setMeta("sync_last_slot", currentSlot(now, schedule).toISOString());
}

// When the next scheduled sync is due.
export function nextScheduledSync(store: LedgerStore, now: Date = new Date()): string {
  const SIX_HOURS = 6 * 3600 * 1000;
  return new Date(currentSlot(now, readSchedule(store)).getTime() + SIX_HOURS).toISOString();
}

// One tick of the schedule: runs a sync when one is due. Call it every minute.
export async function scheduleTick(deps: SyncDeps): Promise<SyncOutcome | null> {
  const now = (deps.now ?? (() => new Date()))();
  const schedule = readSchedule(deps.store);
  if (!scheduledSyncDue(deps.store, now, schedule)) return null;
  const outcome = await runSync(deps, { manual: false });
  // A slot is used up by a run or by an empty allowance. A sync already in
  // progress leaves it for the next tick.
  if (outcome.status !== "busy") markSlotRun(deps.store, now, schedule);
  return outcome;
}
