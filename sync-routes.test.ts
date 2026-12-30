import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { after, afterEach, before, beforeEach, test } from "node:test";
import { setCompleteChatForTests } from "./llm.ts";
import { app, nodeLedgerForTests, removeNonTransactionRows, resetMemoryLedgerForTests, setSimplefinForTests } from "./server.ts";
import { SimplefinError, readAccountSet, type FetchWindow } from "./simplefin.ts";

// Invented credentials. Nothing here is a real token.
const USER = "demo-user-7f3a";
const PASSWORD = "demo-pass-91c2e";
const ACCESS_URL = `https://${USER}:${PASSWORD}@bridge.example/simplefin`;

let base = "";
let server: http.Server;

before(async () => {
  server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

beforeEach(() => {
  resetMemoryLedgerForTests();
  setCompleteChatForTests(async () => "{}");
});

afterEach(() => {
  setSimplefinForTests(null);
  setCompleteChatForTests(null);
  delete process.env.SIMPLEFIN_ACCESS_URL;
  delete process.env.ACCESS_REQUIRED;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const nowS = Math.floor(Date.now() / 1000);
const DAY = 86_400;
const day = (daysAgo: number) => new Date((nowS - daysAgo * DAY) * 1000).toISOString().slice(0, 10);

function bank(window: FetchWindow) {
  const recent = (window.endDate ?? 0) > nowS - DAY;
  const accounts = [
    {
      id: "ACT-cash",
      name: "Cash Management (0001)",
      conn_id: "CON-1",
      currency: "USD",
      balance: "9000.00",
      "available-balance": "2790.00",
      "balance-date": nowS,
      transactions: recent
        ? [
            { id: "F1", posted: nowS - 10 * DAY, amount: "-40.00", description: "DEBIT CARD PURCHASE FOOD LION RALEIGH (Cash)" },
            { id: "F2", posted: nowS - 3 * DAY, amount: "-18.50", description: "DEBIT CARD PURCHASE CHIPOTLE 1234 (Cash)" },
          ]
        : [],
    },
    {
      id: "ACT-card",
      name: "Rewards Card (0002)",
      conn_id: "CON-2",
      currency: "USD",
      balance: "-1250.40",
      "available-balance": "0.00",
      "balance-date": nowS,
      transactions: [],
    },
  ];
  return readAccountSet({
    errlist: [],
    connections: [
      { conn_id: "CON-1", name: "Example Brokerage" },
      { conn_id: "CON-2", name: "Example Card Bank" },
    ],
    accounts: accounts.filter((a) => !window.accountIds || window.accountIds.includes(a.id)),
  });
}

async function call(method: string, path: string, body?: unknown): Promise<{ status: number; body: any; text: string }> {
  const response = await fetch(`${base}${path}`, {
    method,
    ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
  });
  const text = await response.text();
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = null;
  }
  return { status: response.status, body: parsed, text };
}

function noSecret(text: string): void {
  assert.ok(!text.includes(USER), "leaked the user");
  assert.ok(!text.includes(PASSWORD), "leaked the password");
  assert.ok(!text.includes("bridge.example"), "leaked the address");
}

async function upload(csv: string): Promise<{ status: number; body: any }> {
  const form = new FormData();
  form.set("file", new File([csv], "statement.csv", { type: "text/csv" }));
  const response = await fetch(`${base}/api/upload`, { method: "POST", body: form });
  return { status: response.status, body: await response.json() };
}

test("with sync not set up, the status says so and a sync is refused", async () => {
  const status = await call("GET", "/api/sync");
  assert.equal(status.status, 200);
  assert.deepEqual(status.body, {
    configured: false,
    running: false,
    lastSuccessAt: null,
    last: null,
    nextScheduledAt: null,
    nextManualAllowedAt: null,
  });
  const run = await call("POST", "/api/sync");
  assert.equal(run.status, 503);
  assert.deepEqual(run.body, { error: "Sync is not set up on this server." });
  assert.deepEqual((await call("GET", "/api/accounts")).body, { accounts: [] });
});

test("accounts are listed, given roles, and synced on request", async () => {
  process.env.SIMPLEFIN_ACCESS_URL = ACCESS_URL;
  const windows: FetchWindow[] = [];
  setSimplefinForTests(async (window) => {
    windows.push(window);
    return bank(window);
  });

  // The first sync lists the accounts and stores nothing.
  const first = await call("POST", "/api/sync");
  assert.equal(first.status, 200);
  assert.equal(first.body.status, "done");
  assert.deepEqual([first.body.run.outcome, first.body.run.added, first.body.run.manual], ["ok", 0, true]);
  const listed = await call("GET", "/api/accounts");
  assert.deepEqual(
    listed.body.accounts.map((a: any) => [a.id, a.institution, a.name, a.role, a.hasTransactions, a.balance]),
    [
      ["ACT-cash", "Example Brokerage", "Cash Management (0001)", null, false, null],
      ["ACT-card", "Example Card Bank", "Rewards Card (0002)", null, false, null],
    ],
  );

  // Roles. The reply is the account as it now is.
  const cash = await call("PUT", "/api/accounts/ACT-cash", { role: "cash" });
  assert.equal(cash.status, 200);
  assert.equal(cash.body.account.role, "cash");
  assert.equal(cash.body.account.hasTransactions, false);
  const card = await call("PUT", "/api/accounts/ACT-card", { role: "card", owedIsNegative: true });
  assert.equal(card.body.account.role, "card");

  // The next sync brings the history and the balances.
  const second = await call("POST", "/api/sync");
  assert.deepEqual([second.body.run.outcome, second.body.run.added], ["ok", 2]);
  const after = new Map<string, any>((await call("GET", "/api/accounts")).body.accounts.map((a: any) => [a.id, a]));
  assert.equal(after.get("ACT-cash").hasTransactions, true);
  assert.equal(after.get("ACT-cash").earliestSynced, day(10));
  assert.equal(after.get("ACT-cash").balance.amountCents, 279_000);
  assert.equal(after.get("ACT-card").balance.amountCents, 125_040);

  const status = await call("GET", "/api/sync");
  assert.equal(status.body.configured, true);
  assert.equal(status.body.running, false);
  assert.equal(status.body.last.outcome, "ok");
  assert.equal(status.body.lastSuccessAt, status.body.last.finishedAt);
  assert.equal(status.body.nextManualAllowedAt, null);
  assert.ok(Date.parse(status.body.nextScheduledAt) > Date.now());
  assert.ok(Date.parse(status.body.nextScheduledAt) <= Date.now() + 6 * 3600 * 1000);

  // The report reads the synced rows.
  const report = await call("GET", "/api/report");
  assert.equal(report.body.count, 2);

  // Nothing any route returned carries the access.
  for (const reply of [first, listed, cash, card, second, status, report]) noSecret(reply.text);
});

test("a role change is checked before anything is stored", async () => {
  process.env.SIMPLEFIN_ACCESS_URL = ACCESS_URL;
  setSimplefinForTests(async (window) => bank(window));
  await call("POST", "/api/sync");
  const cases: [unknown, number, RegExp][] = [
    [{ role: "savings" }, 400, /cash, card or ignored/],
    [{ role: "card", owedIsNegative: "yes" }, 400, /owedIsNegative must be true or false/],
    [{}, 400, /Nothing to change/],
  ];
  for (const [body, status, message] of cases) {
    const reply = await call("PUT", "/api/accounts/ACT-card", body);
    assert.equal(reply.status, status);
    assert.match(reply.body.error, message);
  }
  const missing = await call("PUT", "/api/accounts/ACT-nope", { role: "cash" });
  assert.equal(missing.status, 404);
  const account = (await call("GET", "/api/accounts")).body.accounts.find((a: any) => a.id === "ACT-card");
  assert.equal(account.role, null);
  // An ignored account stores nothing at the next sync.
  await call("PUT", "/api/accounts/ACT-cash", { role: "ignored" });
  const run = await call("POST", "/api/sync");
  assert.equal(run.body.run.added, 0);
  assert.equal((await call("GET", "/api/report")).body.count, 0);
});

test("a failed sync is reported in the bank's words and never with the access", async () => {
  process.env.SIMPLEFIN_ACCESS_URL = ACCESS_URL;
  setSimplefinForTests(async () => {
    throw new SimplefinError("revoked", "SimpleFIN refused the access: it was revoked or is no longer valid. Claim a new setup token.");
  });
  const run = await call("POST", "/api/sync");
  assert.equal(run.status, 200);
  assert.equal(run.body.run.outcome, "failed");
  assert.equal(run.body.run.problems[0].code, "revoked");
  const status = await call("GET", "/api/sync");
  assert.equal(status.body.last.outcome, "failed");
  assert.equal(status.body.lastSuccessAt, null);
  noSecret(run.text);
  noSecret(status.text);
});

test("a saved access that cannot be read is refused without repeating it", async () => {
  process.env.SIMPLEFIN_ACCESS_URL = `http://${USER}:${PASSWORD}@bridge.example/simplefin`;
  const run = await call("POST", "/api/sync");
  assert.equal(run.status, 503);
  assert.match(run.body.error, /must be an https URL/);
  noSecret(run.text);
});

test("a second request while a sync runs is refused", async () => {
  process.env.SIMPLEFIN_ACCESS_URL = ACCESS_URL;
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  setSimplefinForTests(async (window) => {
    await gate;
    return bank(window);
  });
  const first = call("POST", "/api/sync");
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal((await call("GET", "/api/sync")).body.running, true);
  const second = await call("POST", "/api/sync");
  assert.equal(second.status, 409);
  assert.deepEqual(second.body, { error: "A sync is already running." });
  release();
  assert.equal((await first).status, 200);
  assert.equal((await call("GET", "/api/sync")).body.running, false);
});

test("an upload that overlaps synced dates goes through with a warning and a count", async () => {
  process.env.SIMPLEFIN_ACCESS_URL = ACCESS_URL;
  setSimplefinForTests(async (window) => bank(window));
  await call("POST", "/api/sync");
  await call("PUT", "/api/accounts/ACT-cash", { role: "cash" });
  await call("POST", "/api/sync");
  const since = day(10);

  // Wholly before the earliest synced date: no warning.
  const older = await upload(["Date,Description,Amount", `${day(40)},SHELL OIL,-20.00`, `${day(30)},NETFLIX.COM,-15.49`].join("\n"));
  assert.equal(older.status, 200);
  assert.equal(older.body.added, 2);
  assert.equal(older.body.syncedOverlap, undefined);
  assert.equal(older.body.warning, undefined);

  // Two of three rows fall on or after it.
  const overlapping = await upload(
    ["Date,Description,Amount", `${day(20)},COSTCO WHSE,-86.20`, `${since},FOOD LION,-40.00`, `${day(2)},PUBLIX,-12.00`].join("\n"),
  );
  assert.equal(overlapping.status, 200);
  assert.equal(overlapping.body.added, 3);
  assert.deepEqual(overlapping.body.syncedOverlap, { rows: 2, since });
  assert.match(overlapping.body.warning, new RegExp(`^2 of these rows are dated on or after ${since}`));

  // The same file again adds nothing, so there is nothing to warn about.
  const again = await upload(
    ["Date,Description,Amount", `${day(20)},COSTCO WHSE,-86.20`, `${since},FOOD LION,-40.00`, `${day(2)},PUBLIX,-12.00`].join("\n"),
  );
  assert.equal(again.body.added, 0);
  assert.equal(again.body.syncedOverlap, undefined);
});

// A cash account with four transactions, for the tests on repeats.
function busyBank(window: FetchWindow) {
  const recent = (window.endDate ?? 0) > nowS - DAY;
  return readAccountSet({
    errlist: [],
    connections: [{ conn_id: "CON-1", name: "Example Brokerage" }],
    accounts: [
      {
        id: "ACT-cash",
        name: "Cash Management (0001)",
        conn_id: "CON-1",
        currency: "USD",
        balance: "9000.00",
        "available-balance": "2790.00",
        "balance-date": nowS,
        transactions: recent
          ? [
              { id: "B1", posted: nowS - 12 * DAY, amount: "-40.00", description: "DEBIT CARD PURCHASE FOOD LION RALEIGH (Cash)" },
              { id: "B2", posted: nowS - 9 * DAY, amount: "-18.50", description: "DEBIT CARD PURCHASE CHIPOTLE 1234 (Cash)" },
              { id: "B3", posted: nowS - 6 * DAY, amount: "-86.20", description: "DEBIT CARD PURCHASE COSTCO WHSE (Cash)" },
              { id: "B4", posted: nowS - 3 * DAY, amount: "2500.00", description: "DIRECT DEPOSIT EXAMPLE EMPLOYER (Cash)" },
            ]
          : [],
      },
    ].filter((a) => !window.accountIds || window.accountIds.includes(a.id)),
  });
}

// The same four as the bank's own export words them, and one only the file has.
const busyStatement = () =>
  [
    "Date,Description,Amount",
    `${day(12)},FOOD LION #1234,-40.00`,
    `${day(9)},CHIPOTLE ONLINE,-18.50`,
    `${day(6)},COSTCO WHOLESALE,-86.20`,
    `${day(3)},EXAMPLE EMPLOYER PAYROLL,2500.00`,
    `${day(5)},PUBLIX,-12.00`,
  ].join("\n");

test("a statement uploaded after its account is synced keeps only the rows the sync lacks", async () => {
  process.env.SIMPLEFIN_ACCESS_URL = ACCESS_URL;
  setSimplefinForTests(async (window) => busyBank(window));
  await call("POST", "/api/sync");
  await call("PUT", "/api/accounts/ACT-cash", { role: "cash" });
  const synced = await call("POST", "/api/sync");
  assert.equal(synced.body.run.added, 4);

  const first = await upload(busyStatement());
  assert.equal(first.status, 200);
  assert.equal(first.body.added, 1);
  assert.equal(first.body.duplicates, 4);
  assert.equal(first.body.repeatsRemoved, 4);
  assert.equal(first.body.total, 5);
  // One row is left inside the synced dates, and the warning counts only it.
  assert.deepEqual(first.body.syncedOverlap, { rows: 1, since: day(12) });

  // The same file again does not bring the four back.
  const again = await upload(busyStatement());
  assert.equal(again.body.added, 0);
  assert.equal(again.body.total, 5);
});

test("a sync removes the rows of a statement that was uploaded first", async () => {
  const first = await upload(busyStatement());
  assert.equal(first.body.added, 5);
  assert.equal(first.body.repeatsRemoved, undefined);

  process.env.SIMPLEFIN_ACCESS_URL = ACCESS_URL;
  setSimplefinForTests(async (window) => busyBank(window));
  await call("POST", "/api/sync");
  await call("PUT", "/api/accounts/ACT-cash", { role: "cash" });
  const synced = await call("POST", "/api/sync");
  assert.equal(synced.body.run.added, 4);

  // Four synced rows and the one only the file had. An older row shows the total.
  const older = await upload(["Date,Description,Amount", `${day(60)},SHELL OIL,-20.00`].join("\n"));
  assert.equal(older.body.added, 1);
  assert.equal(older.body.total, 6);
});

test("an upload with nothing synced has no warning", async () => {
  const plain = await upload(["Date,Description,Amount", `${day(2)},PUBLIX,-12.00`].join("\n"));
  assert.equal(plain.status, 200);
  assert.equal(plain.body.syncedOverlap, undefined);
});

// A bank's export ends with a blank line and notes that land in the first column.
const withFooter = () =>
  [
    "Date,Description,Amount",
    `${day(2)},PUBLIX,-12.00`,
    `${day(3)},PENDING CHARGE,`,
    ",,",
    '"The data and information in this file is provided for your convenience."',
    '"Date downloaded 12/29/2026"',
  ].join("\n");

test("an upload does not store blank lines or the notes under the export", async () => {
  const result = await upload(withFooter());
  assert.equal(result.status, 200);
  // The dated row with no amount is kept: it has a date.
  assert.equal(result.body.added, 2);
  assert.equal(result.body.total, 2);
  assert.equal(result.body.ignored, 3);
  const plain = await upload(["Date,Description,Amount", `${day(4)},KROGER,-9.00`].join("\n"));
  assert.equal(plain.body.ignored, undefined);
});

test("rows stored before uploads were filtered are removed, and nothing else", async () => {
  const { store } = await nodeLedgerForTests();
  const layout = { fields: { date: "Date", description: "Description", amount: "Amount" }, signed: true };
  const stored = store.append(
    [
      { payload: { Date: day(2), Description: "PUBLIX", Amount: "-12.00" }, category: "groceries", key: "a", copy: 1 },
      { payload: {}, category: "other", key: "b", copy: 1 },
      { payload: { Date: "The data and information in this file is provided for your convenience." }, category: "other", key: "c", copy: 1 },
    ],
    { startDate: null, endDate: null },
    null,
    1000,
    layout,
  );
  assert.equal(stored.ok && stored.added, 3);
  assert.equal(await removeNonTransactionRows(), 2);
  const left = store.load().records;
  assert.deepEqual(left.map((record) => record.payload.Description), ["PUBLIX"]);
  // A second pass finds nothing.
  assert.equal(await removeNonTransactionRows(), 0);
});

test("on a hosted server, every sync route refuses a request with no sign-in", async () => {
  process.env.SIMPLEFIN_ACCESS_URL = ACCESS_URL;
  let called = 0;
  setSimplefinForTests(async (window) => {
    called += 1;
    return bank(window);
  });
  process.env.ACCESS_REQUIRED = "1";
  const quiet = console.error;
  console.error = () => {};
  try {
    for (const [method, path, body] of [
      ["GET", "/api/accounts", undefined],
      ["PUT", "/api/accounts/ACT-cash", { role: "cash" }],
      ["GET", "/api/sync", undefined],
      ["POST", "/api/sync", undefined],
    ] as const) {
      const reply = await call(method, path, body);
      assert.equal(reply.status, 401, `${method} ${path}`);
      assert.deepEqual(reply.body, { error: "Unauthorized" });
    }
  } finally {
    console.error = quiet;
  }
  assert.equal(called, 0);
});
