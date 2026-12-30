import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, test } from "node:test";
import { SYNCED_LAYOUT, type LedgerStore } from "./ledger-store.ts";
import { setCompleteChatForTests, type ChatTurn } from "./llm.ts";
import { openNodeLedger } from "./node-ledger.ts";
import { app, resetMemoryLedgerForTests, syncDeps } from "./server.ts";
import { SimplefinError, readAccountSet, type FetchWindow, type SimplefinAccountSet } from "./simplefin.ts";
import { uploadLayout } from "./statement.ts";
import {
  DAILY_REQUEST_BUDGET,
  currentSlot,
  postedTransactions,
  readSchedule,
  runSync,
  scheduleTick,
  toLedgerRow,
  type SyncDeps,
} from "./sync.ts";

const DAY = 86_400;
// 2026-12-29 12:00:00 UTC
const NOW = new Date("2026-12-29T12:00:00.000Z");
const nowS = Math.floor(NOW.getTime() / 1000);
const at = (daysAgo: number) => nowS - daysAgo * DAY;

type Tx = { id: string; posted: number; amount: string; description: string; pending?: boolean };

function account(id: string, conn: string, name: string, balance: string, available: string | null, txs: Tx[] = []) {
  return {
    id,
    name,
    conn_id: conn,
    currency: "USD",
    balance,
    ...(available === null ? {} : { "available-balance": available }),
    "balance-date": nowS,
    transactions: txs,
  };
}

const CONNECTIONS = [
  { conn_id: "CON-1", name: "Example Brokerage" },
  { conn_id: "CON-2", name: "Example Card Bank" },
];

function reply(accounts: unknown[], errlist: unknown[] = []): SimplefinAccountSet {
  return readAccountSet({ errlist, connections: CONNECTIONS, accounts });
}

type Harness = {
  deps: SyncDeps;
  store: LedgerStore;
  windows: FetchWindow[];
  categorized: Record<string, string>[][];
  close: () => void;
};

// A sync against a ledger in memory. `answer` plays SimpleFIN.
async function harness(
  answer: (window: FetchWindow, call: number) => SimplefinAccountSet | Promise<SimplefinAccountSet>,
  now: () => Date = () => NOW,
): Promise<Harness> {
  const { store, close } = await openNodeLedger(":memory:");
  const windows: FetchWindow[] = [];
  const categorized: Record<string, string>[][] = [];
  const deps: SyncDeps = {
    store,
    fetchAccounts: async (window) => {
      windows.push(window);
      return answer(window, windows.length);
    },
    categorize: async (rows) => {
      categorized.push(rows);
      return rows.map(() => "other");
    },
    maxRows: 20_000,
    rulesVersion: "rules-test",
    now,
  };
  return { deps, store, windows, categorized, close };
}

const CASH_TXS: Tx[] = [
  { id: "F1", posted: at(3), amount: "-33.04", description: "DEBIT CARD PURCHASE CHIPOTLE 1234 (Cash)" },
  { id: "F2", posted: at(2), amount: "2785.11", description: "DIRECT DEPOSIT Acme IncPAYROLL (Cash)" },
  { id: "F3", posted: 0, amount: "-5.00", description: "PENDING COFFEE", pending: true },
];
const CARD_TXS: Tx[] = [
  { id: "C1", posted: at(4), amount: "-18.50", description: "CAFFE EXAMPLE" },
  { id: "C2", posted: at(1), amount: "250.00", description: "ONLINE PAYMENT - THANK YOU" },
];

function bothAccounts() {
  return [
    account("ACT-cash", "CON-1", "Cash Management (0001)", "9000.00", "2790.00", CASH_TXS),
    account("ACT-card", "CON-2", "Rewards Card (0002)", "-1250.40", "0.00", CARD_TXS),
  ];
}

afterEach(() => {
  setCompleteChatForTests(null);
  delete process.env.SIMPLEFIN_ACCESS_URL;
});

test("a posted transaction becomes a row that reads like an uploaded one", () => {
  const source = { institution: "Example Brokerage", name: "Cash Management (0001)" };
  const set = reply(bothAccounts());
  const cash = set.accounts[0];
  assert.ok(cash);
  const rows = postedTransactions(cash).map((tx) => toLedgerRow(source, tx));
  assert.deepEqual(rows, [
    { Date: "2026-12-26", Description: "DEBIT CARD PURCHASE CHIPOTLE 1234 (Cash)", Amount: "-33.04", Account: "Example Brokerage / Cash Management (0001)" },
    { Date: "2026-12-27", Description: "DIRECT DEPOSIT Acme IncPAYROLL (Cash)", Amount: "2785.11", Account: "Example Brokerage / Cash Management (0001)" },
  ]);
  // A CSV with these columns and rows would be read with the same layout.
  assert.deepEqual(uploadLayout(rows), SYNCED_LAYOUT);
});

test("a new account is listed with no role and nothing of it is stored", async () => {
  const h = await harness(() => reply(bothAccounts()));
  const outcome = await runSync(h.deps, { manual: false });
  assert.equal(outcome.status, "done");
  assert.equal(outcome.status === "done" && outcome.run.outcome, "ok");
  assert.deepEqual(h.store.listAccounts().map((a) => [a.id, a.role, a.hasTransactions, a.balance]), [
    ["ACT-cash", null, false, null],
    ["ACT-card", null, false, null],
  ]);
  assert.equal(h.store.load().records.length, 0);
  // One request, and no history asked for an account nobody enabled.
  assert.equal(h.windows.length, 1);
  assert.equal(h.categorized.length, 0);
  h.close();
});

test("an account with a role gets its rows and balance; an ignored one gets nothing", async () => {
  const h = await harness((window) => (window.accountIds ? reply(bothAccounts().filter((a) => window.accountIds?.includes(a.id)).map((a) => ({ ...a, transactions: [] }))) : reply(bothAccounts())));
  await runSync(h.deps, { manual: false });
  h.store.setAccount("ACT-cash", { role: "cash" });
  h.store.setAccount("ACT-card", { role: "ignored" });
  const outcome = await runSync(h.deps, { manual: true });
  assert.deepEqual(outcome.status === "done" && [outcome.run.outcome, outcome.run.added, outcome.run.manual], ["ok", 2, true]);
  const records = h.store.load().records;
  assert.deepEqual(records.map((r) => [r.accountId, r.payload.Description]), [
    ["ACT-cash", "DEBIT CARD PURCHASE CHIPOTLE 1234 (Cash)"],
    ["ACT-cash", "DIRECT DEPOSIT Acme IncPAYROLL (Cash)"],
  ]);
  const accounts = new Map(h.store.listAccounts().map((a) => [a.id, a]));
  // Spendable cash is the available balance, not the account's whole value.
  assert.equal(accounts.get("ACT-cash")?.balance?.amountCents, 279_000);
  assert.equal(accounts.get("ACT-cash")?.earliestSynced, "2026-12-26");
  assert.equal(accounts.get("ACT-card")?.balance, null);
  assert.equal(accounts.get("ACT-card")?.hasTransactions, false);
  h.close();
});

test("the same transactions fetched again add nothing and are not categorized again", async () => {
  const h = await harness((window) => (window.accountIds ? reply([account("ACT-cash", "CON-1", "Cash Management (0001)", "9000.00", "2790.00")]) : reply(bothAccounts())));
  await runSync(h.deps, { manual: false });
  h.store.setAccount("ACT-cash", { role: "cash" });
  await runSync(h.deps, { manual: false });
  const version = h.store.currentVersion();
  const calls = h.categorized.length;
  const again = await runSync(h.deps, { manual: false });
  assert.deepEqual(again.status === "done" && [again.run.outcome, again.run.added], ["ok", 0]);
  assert.equal(h.store.load().records.length, 2);
  assert.equal(h.store.currentVersion(), version);
  assert.equal(h.categorized.length, calls);
  h.close();
});

test("each sync asks from five days before the last success, never more than 45 days", async () => {
  let clock = NOW;
  const h = await harness(() => reply([]), () => clock);
  await runSync(h.deps, { manual: false });
  assert.equal(h.windows[0]?.startDate, nowS - 5 * DAY);
  assert.equal(h.windows[0]?.endDate, nowS + DAY);
  // Six hours later: from five days before the first run finished.
  clock = new Date(NOW.getTime() + 6 * 3600 * 1000);
  await runSync(h.deps, { manual: false });
  assert.equal(h.windows[1]?.startDate, nowS - 5 * DAY);
  // After a year off, the request spans the 45 days SimpleFIN recommends.
  clock = new Date(NOW.getTime() + 365 * DAY * 1000);
  await runSync(h.deps, { manual: false });
  const later = Math.floor(clock.getTime() / 1000);
  assert.equal(h.windows[2]?.startDate, later + DAY - 45 * DAY);
  assert.equal((h.windows[2]?.endDate ?? 0) - (h.windows[2]?.startDate ?? 0), 45 * DAY);
  h.close();
});

test("the first fetch walks back until two windows in a row are empty, then is not repeated", async () => {
  const older: Tx[] = [
    { id: "F-60", posted: at(60), amount: "-10.00", description: "OLD A" },
    // Past one empty window: a single quiet stretch does not end the walk.
    { id: "F-150", posted: at(150), amount: "-11.00", description: "OLD B" },
  ];
  const h = await harness((window) => {
    if (!window.accountIds) return reply(bothAccounts());
    const inWindow = [...CASH_TXS, ...older].filter(
      (tx) => tx.posted >= (window.startDate ?? 0) && tx.posted < (window.endDate ?? 0),
    );
    return reply([account("ACT-cash", "CON-1", "Cash Management (0001)", "9000.00", "2790.00", inWindow)]);
  });
  await runSync(h.deps, { manual: false });
  h.store.setAccount("ACT-cash", { role: "cash" });
  h.windows.length = 0;
  const outcome = await runSync(h.deps, { manual: false });
  assert.equal(outcome.status === "done" && outcome.run.added, 4);
  // The recent request, then 45-day windows: 90-135 is empty, 135-180 is
  // not, and the empty 180-225 and 225-270 end it.
  const history = h.windows.filter((w) => w.accountIds);
  assert.equal(history.length, 6);
  assert.ok(history.every((w) => w.accountIds?.join() === "ACT-cash"));
  assert.deepEqual(
    history.map((w) => [(nowS + DAY - (w.endDate ?? 0)) / DAY, (nowS + DAY - (w.startDate ?? 0)) / DAY]),
    [[0, 45], [45, 90], [90, 135], [135, 180], [180, 225], [225, 270]],
  );
  assert.equal(h.store.listAccounts().find((a) => a.id === "ACT-cash")?.earliestSynced, "2026-08-01");
  // The next sync is one request: the history is not fetched again.
  h.windows.length = 0;
  await runSync(h.deps, { manual: false });
  assert.equal(h.windows.length, 1);
  h.close();
});

test("the first fetch stops at about a year, and an unused account is done after two looks", async () => {
  // A bank that always has something older to give.
  const h = await harness((window) => {
    if (!window.accountIds) return reply(bothAccounts());
    const end = window.endDate ?? 0;
    return reply(
      (window.accountIds ?? []).map((id) =>
        id === "ACT-cash"
          ? account("ACT-cash", "CON-1", "Cash Management (0001)", "9000.00", "2790.00", [
              { id: `H-${end}`, posted: end - 2 * DAY, amount: "-1.00", description: "EVERY WINDOW" },
            ])
          : account("ACT-card", "CON-2", "Rewards Card (0002)", "0.00", "0.00"),
      ),
    );
  });
  await runSync(h.deps, { manual: false });
  h.store.setAccount("ACT-cash", { role: "cash" });
  h.store.setAccount("ACT-card", { role: "card" });
  h.windows.length = 0;
  await runSync(h.deps, { manual: false });
  const history = h.windows.filter((w) => w.accountIds);
  // Eight windows, and the card with no history drops out after the second.
  assert.deepEqual(history.map((w) => w.accountIds), [
    ["ACT-cash", "ACT-card"],
    ["ACT-cash", "ACT-card"],
    ...Array.from({ length: 6 }, () => ["ACT-cash"]),
  ]);
  assert.ok(history.every((w) => (w.endDate ?? 0) - (w.startDate ?? 0) === 45 * DAY));
  h.windows.length = 0;
  await runSync(h.deps, { manual: false });
  assert.equal(h.windows.length, 1);
  h.close();
});

test("an account that failed is skipped and keeps what it had; the others are stored", async () => {
  let fail = false;
  const h = await harness((window) => {
    if (window.accountIds) {
      return reply(bothAccounts().filter((a) => window.accountIds?.includes(a.id)).map((a) => ({ ...a, transactions: [] })));
    }
    const accounts = bothAccounts();
    if (!fail) return reply(accounts);
    // Later: the card bank needs a sign-in, and there is a new card purchase.
    const card = accounts[1];
    assert.ok(card);
    card.transactions = [...CARD_TXS, { id: "C3", posted: at(0), amount: "-99.00", description: "NEW PURCHASE" }];
    card.balance = "-1349.40";
    const cash = accounts[0];
    assert.ok(cash);
    cash.transactions = [...CASH_TXS, { id: "F9", posted: at(0), amount: "-7.00", description: "DEBIT CARD PURCHASE BAKERY (Cash)" }];
    return reply(accounts, [{ code: "con.auth", msg: "Authentication failed for Example Card Bank", conn_id: "CON-2" }]);
  });
  await runSync(h.deps, { manual: false });
  h.store.setAccount("ACT-cash", { role: "cash" });
  h.store.setAccount("ACT-card", { role: "card" });
  await runSync(h.deps, { manual: false });
  const before = h.store.listAccounts().find((a) => a.id === "ACT-card");
  assert.equal(before?.balance?.amountCents, 125_040);
  const cardRows = () => h.store.load().records.filter((r) => r.accountId === "ACT-card").length;
  assert.equal(cardRows(), 2);

  fail = true;
  const outcome = await runSync(h.deps, { manual: false });
  assert.equal(outcome.status, "done");
  if (outcome.status !== "done") return;
  assert.equal(outcome.run.outcome, "partial");
  assert.equal(outcome.run.added, 1);
  assert.deepEqual(outcome.run.problems, [
    { code: "con.auth", message: "Authentication failed for Example Card Bank", institution: "Example Card Bank", account: null },
  ]);
  // The card kept its rows and its balance. The cash account moved on.
  assert.equal(cardRows(), 2);
  assert.equal(h.store.listAccounts().find((a) => a.id === "ACT-card")?.balance?.amountCents, 125_040);
  assert.ok(h.store.load().records.some((r) => r.payload.Description === "DEBIT CARD PURCHASE BAKERY (Cash)"));
  // A partial run still counts as the last time data came in.
  assert.equal(h.store.syncState().lastSuccessAt, outcome.run.finishedAt);
  h.close();
});

test("an account with an incomplete listing is skipped by its own id", async () => {
  const h = await harness((window) =>
    window.accountIds
      ? reply(bothAccounts().filter((a) => window.accountIds?.includes(a.id)).map((a) => ({ ...a, transactions: [] })))
      : reply(bothAccounts(), [{ code: "act.missingdata", msg: "Incomplete transaction listing. Try again later.", account_id: "ACT-cash" }]),
  );
  await runSync(h.deps, { manual: false });
  h.store.setAccount("ACT-cash", { role: "cash" });
  h.store.setAccount("ACT-card", { role: "card" });
  const outcome = await runSync(h.deps, { manual: false });
  assert.equal(outcome.status === "done" && outcome.run.outcome, "partial");
  assert.deepEqual(outcome.status === "done" && outcome.run.problems[0], {
    code: "act.missingdata",
    message: "Incomplete transaction listing. Try again later.",
    institution: null,
    account: "Cash Management (0001)",
  });
  const records = h.store.load().records;
  assert.ok(records.length > 0);
  assert.ok(records.every((r) => r.accountId === "ACT-card"));
  // Its history is still owed: the first fetch was not marked done.
  h.windows.length = 0;
  h.deps.fetchAccounts = async (window) => {
    h.windows.push(window);
    return window.accountIds ? reply([account("ACT-cash", "CON-1", "Cash Management (0001)", "9000.00", "2790.00")]) : reply(bothAccounts());
  };
  await runSync(h.deps, { manual: false });
  assert.ok(h.windows.some((w) => w.accountIds?.includes("ACT-cash")));
  h.close();
});

test("revoked access or a lapsed subscription fails the run and changes nothing", async () => {
  for (const [kind, text] of [["revoked", "refused the access"], ["payment", "payment is required"]] as const) {
    let broken = false;
    const h = await harness((window) => {
      if (broken) throw new SimplefinError(kind, `SimpleFIN ${text}.`);
      return window.accountIds ? reply([account("ACT-cash", "CON-1", "Cash Management (0001)", "9000.00", "2790.00")]) : reply(bothAccounts());
    });
    await runSync(h.deps, { manual: false });
    h.store.setAccount("ACT-cash", { role: "cash" });
    const good = await runSync(h.deps, { manual: false });
    const lastGood = good.status === "done" ? good.run.finishedAt : "";
    const rows = h.store.load().records.length;
    const version = h.store.currentVersion();

    broken = true;
    const outcome = await runSync(h.deps, { manual: false });
    assert.equal(outcome.status === "done" && outcome.run.outcome, "failed");
    assert.deepEqual(outcome.status === "done" && outcome.run.problems, [
      { code: kind, message: `SimpleFIN ${text}.`, institution: null, account: null },
    ]);
    assert.equal(h.store.load().records.length, rows);
    assert.equal(h.store.currentVersion(), version);
    const state = h.store.syncState();
    assert.equal(state.last?.outcome, "failed");
    assert.equal(state.lastSuccessAt, lastGood);
    h.close();
  }
});

test("an unexpected error is recorded without its text", async () => {
  const h = await harness(() => {
    throw new Error("secret detail about row 12");
  });
  const outcome = await runSync(h.deps, { manual: false });
  assert.deepEqual(outcome.status === "done" && outcome.run.problems, [
    { code: "internal", message: "The sync stopped on an unexpected error.", institution: null, account: null },
  ]);
  h.close();
});

test("only one sync runs at a time", async () => {
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const h = await harness(async () => {
    await gate;
    return reply([]);
  });
  const first = runSync(h.deps, { manual: false });
  const second = await runSync(h.deps, { manual: true });
  assert.deepEqual(second, { status: "busy" });
  release();
  assert.equal((await first).status, "done");
  // Only the first made a request.
  assert.equal(h.windows.length, 1);
  h.close();
});

test("a sync is refused once the day's allowance is used, and allowed again the next day", async () => {
  let clock = NOW;
  const h = await harness(() => reply([]), () => clock);
  for (let i = 0; i < DAILY_REQUEST_BUDGET; i += 1) {
    assert.equal((await runSync(h.deps, { manual: true })).status, "done");
  }
  const refused = await runSync(h.deps, { manual: true });
  assert.deepEqual(refused, { status: "over-allowance", nextAllowedAt: "2026-12-30T00:00:00.000Z" });
  assert.equal(h.windows.length, DAILY_REQUEST_BUDGET);
  clock = new Date("2026-12-30T00:05:00.000Z");
  assert.equal((await runSync(h.deps, { manual: true })).status, "done");
  h.close();
});

test("the schedule runs four syncs in a day, at a minute picked once and kept", async () => {
  let clock = new Date("2026-12-29T00:00:00.000Z");
  const h = await harness(() => reply([]), () => clock);
  const schedule = readSchedule(h.store, () => 0.5);
  assert.deepEqual(schedule, { hour: 3, minute: 30 });
  // Read again with another random source: the saved one is kept.
  assert.deepEqual(readSchedule(h.store, () => 0.9), schedule);
  assert.equal(currentSlot(new Date("2026-12-29T09:29:00.000Z"), schedule).toISOString(), "2026-12-29T03:30:00.000Z");
  assert.equal(currentSlot(new Date("2026-12-29T09:30:00.000Z"), schedule).toISOString(), "2026-12-29T09:30:00.000Z");

  // The first tick after a start is the catch-up for the slot already under way.
  const ranAt: string[] = [];
  for (let minute = 0; minute < 24 * 60; minute += 1) {
    clock = new Date(Date.parse("2026-12-29T00:00:00.000Z") + minute * 60_000);
    const outcome = await scheduleTick(h.deps);
    if (outcome?.status === "done") ranAt.push(clock.toISOString().slice(11, 16));
  }
  assert.deepEqual(ranAt, ["00:00", "03:30", "09:30", "15:30", "21:30"]);
  // Over a full day after that first catch-up: exactly four.
  ranAt.length = 0;
  for (let minute = 0; minute < 24 * 60; minute += 1) {
    clock = new Date(Date.parse("2026-12-30T00:00:00.000Z") + minute * 60_000);
    const outcome = await scheduleTick(h.deps);
    if (outcome?.status === "done") ranAt.push(clock.toISOString().slice(11, 16));
  }
  assert.deepEqual(ranAt, ["03:30", "09:30", "15:30", "21:30"]);
  h.close();
});

test("without SimpleFIN set up there is nothing to sync and no request is made", async () => {
  delete process.env.SIMPLEFIN_ACCESS_URL;
  assert.equal(await syncDeps(), null);
  process.env.SIMPLEFIN_ACCESS_URL = "   ";
  assert.equal(await syncDeps(), null);
});

test("through the real server: rules decide, only merchant names reach the model, and reports add up", async () => {
  resetMemoryLedgerForTests();
  process.env.SIMPLEFIN_ACCESS_URL = "https://demo-user:demo-pass@bridge.example/simplefin";
  const deps = await syncDeps();
  assert.ok(deps);
  const month = (day: number) => Math.floor(Date.parse(`2026-12-${String(day).padStart(2, "0")}T12:00:00.000Z`) / 1000);
  const cash = account("ACT-cash", "CON-1", "Cash Management (0001)", "9000.00", "2790.00", [
    { id: "F1", posted: month(2), amount: "-40.00", description: "DEBIT CARD PURCHASE FOOD LION RALEIGH (Cash)" },
    { id: "F2", posted: month(3), amount: "-250.00", description: "DIRECT DEBIT AMEX EPAYMENT ACH PMT (Cash)" },
    { id: "F3", posted: month(4), amount: "-500.00", description: "PURCHASE INTO CORE ACCOUNT FDIC INSURED DEPOSIT AT WELLS FARGO BK (QPIQQ) (Cash)" },
    { id: "F4", posted: month(5), amount: "500.00", description: "REDEMPTION FROM CORE ACCOUNT FDIC INSURED DEPOSIT AT WELLS FARGO BK (QPIQQ) (Cash)" },
    { id: "F5", posted: month(6), amount: "2785.11", description: "DIRECT DEPOSIT Acme IncPAYROLL (Cash)" },
    { id: "F6", posted: month(7), amount: "-12.34", description: "DEBIT CARD PURCHASE ZOOPLEX SNACKBAR 4471 (Cash)" },
  ]);
  const card = account("ACT-card", "CON-2", "Rewards Card (0002)", "-1250.40", "0.00", [
    { id: "C1", posted: month(8), amount: "-18.50", description: "CHIPOTLE 1234" },
    { id: "C2", posted: month(9), amount: "250.00", description: "ONLINE PAYMENT - THANK YOU" },
    { id: "C3", posted: month(10), amount: "-39.00", description: "LATE FEE" },
  ]);
  deps.now = () => new Date("2026-12-20T12:00:00.000Z");
  deps.fetchAccounts = async (window) =>
    reply([cash, card].filter((a) => !window.accountIds || window.accountIds.includes(a.id)).map((a) => (window.accountIds && (window.endDate ?? 0) < month(1) ? { ...a, transactions: [] } : a)));

  const prompts: string[] = [];
  setCompleteChatForTests(async (messages: ChatTurn[]) => {
    prompts.push(messages.map((message) => message.content).join("\n"));
    // Answer for whatever merchants were asked about, exactly as they were sent.
    const asked = [...(messages[1]?.content ?? "").matchAll(/^\d+\. (.+)$/gm)].map((match) => match[1] ?? "");
    return JSON.stringify({ items: asked.map((merchant) => ({ merchant, category: "dining" })) });
  });

  await runSync(deps, { manual: false });
  deps.store.setAccount("ACT-cash", { role: "cash" });
  deps.store.setAccount("ACT-card", { role: "card" });
  const outcome = await runSync(deps, { manual: false });
  assert.deepEqual(outcome.status === "done" && [outcome.run.outcome, outcome.run.added], ["ok", 9]);

  // The model was asked once, about the one merchant the rules do not know,
  // and saw no amount, date or account name.
  assert.equal(prompts.length, 1);
  const prompt = prompts[0] ?? "";
  assert.equal([...prompt.matchAll(/^\d+\. /gm)].length, 1);
  assert.match(prompt, /ZOOPLEX SNACKBAR/);
  for (const hidden of ["12.34", "2026-12", "Cash Management", "Rewards Card", "FOOD LION", "PAYROLL", "CORE ACCOUNT", "PAYMENT - THANK"]) {
    assert.ok(!prompt.includes(hidden), `the model was sent ${hidden}`);
  }

  const byId = new Map(deps.store.load().records.map((r) => [r.payload.Description, r.category]));
  assert.equal(byId.get("DIRECT DEBIT AMEX EPAYMENT ACH PMT (Cash)"), "credit-cards");
  assert.equal(byId.get("ONLINE PAYMENT - THANK YOU"), "credit-cards");
  assert.equal(byId.get("PURCHASE INTO CORE ACCOUNT FDIC INSURED DEPOSIT AT WELLS FARGO BK (QPIQQ) (Cash)"), "transfers");
  assert.equal(byId.get("REDEMPTION FROM CORE ACCOUNT FDIC INSURED DEPOSIT AT WELLS FARGO BK (QPIQQ) (Cash)"), "transfers");
  assert.equal(byId.get("DIRECT DEPOSIT Acme IncPAYROLL (Cash)"), "income");
  assert.equal(byId.get("LATE FEE"), "other");

  // The report reads synced rows like uploaded ones. Spending is groceries,
  // the snack bar, the card purchase and the fee. The card payment is not
  // spending on either side, and the sweep is neither spending nor a deposit.
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  try {
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const report = (await (await fetch(`${base}/api/report`)).json()) as {
      count: number;
      months: { month: string; totalCents: number; categories: { name: string; cents: number }[] }[];
    };
    assert.equal(report.count, 9);
    const december = report.months.find((m) => m.month === "2026-12");
    assert.ok(december);
    assert.equal(december.totalCents, 4000 + 1234 + 1850 + 3900);
    const names = new Map(december.categories.map((c) => [c.name, c.cents]));
    assert.equal(names.get("Groceries"), 4000);
    assert.equal(names.get("Eating out"), 1234 + 1850);
    assert.equal(names.get("Other"), 3900);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    resetMemoryLedgerForTests();
  }
  const accounts = new Map(deps.store.listAccounts().map((a) => [a.id, a.balance?.amountCents]));
  assert.equal(accounts.get("ACT-cash"), 279_000);
  assert.equal(accounts.get("ACT-card"), 125_040);
});
