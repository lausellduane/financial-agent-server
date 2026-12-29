import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { openNodeLedger } from "./node-ledger.ts";
import { dedupeKeys, uploadLayout } from "./statement.ts";

const rows = [
  { Date: "2026-03-01", Description: "CHIPOTLE 1234", Amount: "-12.50" },
  { Date: "2026-03-02", Description: "SHELL OIL", Amount: "-40.00" },
];

function stored(payloads: Record<string, string>[]) {
  const keys = dedupeKeys(payloads);
  return payloads.map((payload, index) => ({
    payload,
    category: "dining",
    key: keys[index] ?? "",
  }));
}

function withFile<T>(run: (file: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(path.join(tmpdir(), "ledger-"));
  return run(path.join(dir, "ledger.db")).finally(() =>
    rmSync(dir, { recursive: true, force: true }),
  );
}

test("a file ledger keeps its rows, version and question across a restart", async () => {
  await withFile(async (file) => {
    const first = await openNodeLedger(file);
    const range = { startDate: "2026-03-01", endDate: "2026-03-02" };
    const added = first.store.append(stored(rows), range, "rules-1", 100, uploadLayout(rows));
    assert.deepEqual(added, { ok: true, added: 2, duplicates: 0, total: 2, version: 1 });
    assert.equal(first.store.saveIntent('{"op":"sum"}', 1), true);
    first.close();

    const second = await openNodeLedger(file);
    const loaded = second.store.load();
    assert.equal(loaded.version, 1);
    assert.equal(loaded.rulesVersion, "rules-1");
    assert.deepEqual(
      loaded.records.map((record) => record.payload),
      rows,
    );
    assert.ok(loaded.records.every((record) => record.layout !== null));
    assert.deepEqual(second.store.loadIntent(), { intent: '{"op":"sum"}', version: 1 });
    assert.deepEqual(second.store.summary(), {
      loaded: true,
      count: 2,
      startDate: "2026-03-01",
      endDate: "2026-03-02",
      uploadedAt: second.store.summary().uploadedAt,
    });

    // The same file again adds nothing and leaves the version alone.
    const again = second.store.append(stored(rows), range, "rules-1", 100, uploadLayout(rows));
    assert.deepEqual(again, { ok: true, added: 0, duplicates: 2, total: 2, version: 1 });
    second.close();
  });
});

test("an upload past the row limit writes nothing", async () => {
  await withFile(async (file) => {
    const ledger = await openNodeLedger(file);
    const result = ledger.store.append(stored(rows), undefined, null, 1, uploadLayout(rows));
    assert.deepEqual(result, { ok: false, total: 2 });
    assert.equal(ledger.store.load().records.length, 0);
    assert.equal(ledger.store.currentVersion(), 0);
    ledger.close();
  });
});

test("a failed write inside a transaction is rolled back", async () => {
  await withFile(async (file) => {
    const ledger = await openNodeLedger(file);
    ledger.store.append(stored(rows), undefined, "rules-1", 100, uploadLayout(rows));
    const [first] = ledger.store.load().records;
    assert.ok(first);
    // An id that is an object cannot be bound, so the second update throws.
    assert.throws(() =>
      ledger.store.updateCategories(
        [
          { id: first.id, category: "groceries" },
          { id: {} as unknown as number, category: "groceries" },
        ],
        1,
      ),
    );
    assert.equal(ledger.store.load().records[0]?.category, "dining");
    ledger.close();
  });
});

test("clearing bumps the version and drops rows, uploads and the saved question", async () => {
  await withFile(async (file) => {
    const ledger = await openNodeLedger(file);
    ledger.store.append(stored(rows), undefined, "rules-1", 100, uploadLayout(rows));
    ledger.store.saveIntent('{"op":"sum"}', 1);
    assert.deepEqual(ledger.store.clear(), { removed: 2, version: 2 });
    assert.equal(ledger.store.saveIntent('{"op":"list"}', 1), false);
    assert.deepEqual(ledger.store.loadIntent(), { intent: null, version: 2 });
    assert.equal(ledger.store.summary().loaded, false);
    ledger.close();
  });
});

// ---- Synced accounts, balances and sync runs ----

const CASH = { id: "ACT-cash", institution: "Example Brokerage", name: "Cash Management (0001)", currency: "USD" };
const CARD = { id: "ACT-card", institution: "Example Card Bank", name: "Rewards Card (0002)", currency: "USD" };

function synced(sourceId: string, date: string, description: string, amount: string, category = "dining") {
  const payload = { Date: date, Description: description, Amount: amount, Account: "x" };
  return { sourceId, payload, category, key: dedupeKeys([payload])[0] ?? "" };
}

test("a ledger from before sync migrates with its rows unchanged", async () => {
  await withFile(async (file) => {
    const { DatabaseSync } = await import("node:sqlite");
    // The schema as migration 003 left it, with one stored row.
    const old = new DatabaseSync(file);
    old.exec(`
      CREATE TABLE transactions (id INTEGER PRIMARY KEY AUTOINCREMENT, payload TEXT NOT NULL, category TEXT, dedupe_key TEXT, upload_id INTEGER);
      CREATE TABLE uploads (id INTEGER PRIMARY KEY AUTOINCREMENT, layout TEXT NOT NULL, uploaded_at TEXT);
      CREATE TABLE ledger_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE schema_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE);
      INSERT INTO schema_migrations (name) VALUES ('001_category_and_query_intent'), ('002_append_dedupe_key'), ('003_upload_layout_header_key');
      INSERT INTO ledger_meta (key, value) VALUES ('statement_version', '4'), ('category_rules_version', 'rules-1');
    `);
    const layout = JSON.stringify(uploadLayout(rows));
    old.prepare("INSERT INTO uploads (layout, uploaded_at) VALUES (?, ?)").run(layout, "2026-12-01T00:00:00.000Z");
    const key = dedupeKeys(rows)[0] ?? "";
    old.prepare("INSERT INTO transactions (payload, category, dedupe_key, upload_id) VALUES (?, ?, ?, 1)").run(JSON.stringify(rows[0]), "dining", key);
    old.close();

    const ledger = await openNodeLedger(file);
    const loaded = ledger.store.load();
    assert.equal(loaded.version, 4);
    assert.equal(loaded.rulesVersion, "rules-1");
    assert.equal(loaded.records.length, 1);
    assert.deepEqual(loaded.records[0]?.payload, rows[0]);
    assert.equal(loaded.records[0]?.category, "dining");
    assert.equal(loaded.records[0]?.accountId, null);
    assert.equal(ledger.store.migrate().migration, "005_plan_and_alerts");
    assert.deepEqual(ledger.store.listAccounts(), []);
    assert.deepEqual(ledger.store.syncState(), { last: null, lastSuccessAt: null });
    // An upload still works, and still skips the row it already holds.
    const again = ledger.store.append(stored(rows), undefined, "rules-1", 100, uploadLayout(rows));
    assert.deepEqual(again, { ok: true, added: 1, duplicates: 1, total: 2, version: 5 });
    ledger.close();
  });
});

test("a new account is listed with no role, and nothing of it is stored", async () => {
  await withFile(async (file) => {
    const { store, close } = await openNodeLedger(file);
    store.noteAccounts([CASH, CARD], "2026-12-29T00:00:00.000Z");
    const listed = store.listAccounts();
    assert.deepEqual(listed.map((a) => [a.id, a.role, a.hasTransactions, a.balance]), [
      ["ACT-cash", null, false, null],
      ["ACT-card", null, false, null],
    ]);
    const balance = { balanceCents: 100, availableCents: null, balanceDate: "2026-12-29T00:00:00.000Z" };
    const refused = store.appendSynced("ACT-cash", [synced("T1", "2026-12-01", "CHIPOTLE", "-10.00")], balance);
    assert.deepEqual(refused, { ok: false, reason: "no-role", total: 0 });
    store.setAccount("ACT-card", { role: "ignored" });
    assert.deepEqual(
      store.appendSynced("ACT-card", [synced("T1", "2026-12-01", "CHIPOTLE", "-10.00")], balance),
      { ok: false, reason: "no-role", total: 0 },
    );
    assert.deepEqual(
      store.appendSynced("ACT-nope", [synced("T1", "2026-12-01", "CHIPOTLE", "-10.00")], balance),
      { ok: false, reason: "unknown-account", total: 0 },
    );
    assert.equal(store.load().records.length, 0);
    assert.ok(store.listAccounts().every((a) => a.balance === null && !a.hasTransactions));
    assert.equal(store.currentVersion(), 0);
    // Seeing the account again keeps its role and takes its new name.
    store.noteAccounts([{ ...CARD, name: "Renamed Card (0002)" }]);
    const card = store.listAccounts().find((a) => a.id === "ACT-card");
    assert.equal(card?.role, "ignored");
    assert.equal(card?.name, "Renamed Card (0002)");
    assert.equal(store.setAccount("ACT-nope", { role: "cash" }), false);
    close();
  });
});

test("synced rows are stored once by the bank's id, and look-alikes are both kept", async () => {
  await withFile(async (file) => {
    const { store, close } = await openNodeLedger(file);
    store.noteAccounts([CASH]);
    store.setAccount("ACT-cash", { role: "cash" });
    // Two fares on one day with the same text and amount, and different ids.
    const first = store.appendSynced(
      "ACT-cash",
      [
        synced("T1", "2026-12-02", "METRO FARE", "-2.75", "other"),
        synced("T2", "2026-12-02", "METRO FARE", "-2.75", "other"),
        synced("T3", "2026-12-01", "CHIPOTLE", "-10.00"),
      ],
      null,
      "rules-1",
    );
    assert.deepEqual(first, { ok: true, added: 3, duplicates: 0, total: 3, version: 1 });
    // An overlapping window: two known ids, one new, and one id sent twice.
    const second = store.appendSynced("ACT-cash", [
      synced("T2", "2026-12-02", "METRO FARE", "-2.75", "other"),
      synced("T3", "2026-12-01", "CHIPOTLE", "-10.00"),
      synced("T4", "2026-12-03", "SHELL OIL", "-40.00", "gas/auto"),
      synced("T4", "2026-12-03", "SHELL OIL", "-40.00", "gas/auto"),
    ]);
    assert.deepEqual(second, { ok: true, added: 1, duplicates: 3, total: 4, version: 2 });
    // Nothing new leaves the version alone.
    const third = store.appendSynced("ACT-cash", [synced("T1", "2026-12-02", "METRO FARE", "-2.75", "other")], null);
    assert.deepEqual(third, { ok: true, added: 0, duplicates: 1, total: 4, version: 2 });

    const loaded = store.load();
    assert.equal(loaded.rulesVersion, "rules-1");
    assert.ok(loaded.records.every((record) => record.accountId === "ACT-cash"));
    assert.ok(loaded.records.every((record) => record.layout?.signed === true));
    assert.equal(loaded.records.filter((record) => record.payload.Description === "METRO FARE").length, 2);
    const account = store.listAccounts()[0];
    assert.equal(account?.earliestSynced, "2026-12-01");
    assert.equal(account?.hasTransactions, true);
    assert.deepEqual(store.summary(), {
      loaded: true,
      count: 4,
      startDate: "2026-12-01",
      endDate: "2026-12-03",
      uploadedAt: store.summary().uploadedAt,
    });
    close();
  });
});

test("the same bank id on two accounts is two transactions", async () => {
  await withFile(async (file) => {
    const { store, close } = await openNodeLedger(file);
    store.noteAccounts([CASH, CARD]);
    store.setAccount("ACT-cash", { role: "cash" });
    store.setAccount("ACT-card", { role: "card" });
    store.appendSynced("ACT-cash", [synced("T1", "2026-12-01", "PAYMENT TO CARD", "-250.00", "credit-cards")], null);
    const onCard = store.appendSynced("ACT-card", [synced("T1", "2026-12-01", "PAYMENT - THANK YOU", "250.00", "credit-cards")], null);
    assert.deepEqual(onCard, { ok: true, added: 1, duplicates: 0, total: 2, version: 2 });
    close();
  });
});

test("an account's rows and balance are written together or not at all", async () => {
  await withFile(async (file) => {
    const { store, close } = await openNodeLedger(file);
    store.noteAccounts([CASH]);
    store.setAccount("ACT-cash", { role: "cash" });
    store.appendSynced("ACT-cash", [synced("T1", "2026-12-01", "CHIPOTLE", "-10.00")], {
      balanceCents: 5000,
      availableCents: 4000,
      balanceDate: "2026-12-01T12:00:00.000Z",
    });
    // The balance cannot be bound, so the write fails after the rows went in.
    assert.throws(() =>
      store.appendSynced("ACT-cash", [synced("T2", "2026-12-02", "SHELL OIL", "-40.00", "gas/auto")], {
        balanceCents: {} as unknown as number,
        availableCents: null,
        balanceDate: "2026-12-02T12:00:00.000Z",
      }),
    );
    assert.equal(store.load().records.length, 1);
    assert.equal(store.currentVersion(), 1);
    assert.equal(store.listAccounts()[0]?.balance?.amountCents, 4000);
    // The row limit refuses the whole account and writes nothing.
    const over = store.appendSynced("ACT-cash", [synced("T2", "2026-12-02", "A", "-1.00"), synced("T3", "2026-12-02", "B", "-1.00")], null, null, 2);
    assert.deepEqual(over, { ok: false, reason: "limit", total: 3 });
    assert.equal(store.load().records.length, 1);
    close();
  });
});

test("a card's amount owed is positive, and a cash account records spendable cash", async () => {
  await withFile(async (file) => {
    const { store, close } = await openNodeLedger(file);
    const other = { id: "ACT-card2", institution: "Other Card Bank", name: "Other Card", currency: "USD" };
    const plain = { id: "ACT-check", institution: "Plain Bank", name: "Checking", currency: "USD" };
    store.noteAccounts([CASH, CARD, other, plain]);
    store.setAccount("ACT-cash", { role: "cash" });
    store.setAccount("ACT-card", { role: "card" });
    store.setAccount("ACT-card2", { role: "card", owedIsNegative: false });
    store.setAccount("ACT-check", { role: "cash", cashIsAvailable: false });
    const at = "2026-12-29T12:00:00.000Z";
    // A brokerage cash account: the balance includes securities.
    store.appendSynced("ACT-cash", [], { balanceCents: 900_000, availableCents: 279_000, balanceDate: at });
    // A card that reports owed as negative, with a meaningless zero available.
    store.appendSynced("ACT-card", [], { balanceCents: -125_040, availableCents: 0, balanceDate: at });
    // A card that reports owed as positive.
    store.appendSynced("ACT-card2", [], { balanceCents: 30_000, availableCents: null, balanceDate: at });
    // A cash account read from its balance, by the owner's choice.
    store.appendSynced("ACT-check", [], { balanceCents: 50_000, availableCents: 45_000, balanceDate: at });
    const amounts = new Map(store.listAccounts().map((a) => [a.id, a.balance?.amountCents]));
    assert.equal(amounts.get("ACT-cash"), 279_000);
    assert.equal(amounts.get("ACT-card"), 125_040);
    assert.equal(amounts.get("ACT-card2"), 30_000);
    assert.equal(amounts.get("ACT-check"), 50_000);
    // With no available balance given, a cash account falls back to its balance.
    store.appendSynced("ACT-cash", [], { balanceCents: 900_000, availableCents: null, balanceDate: at });
    assert.equal(store.listAccounts().find((a) => a.id === "ACT-cash")?.balance?.amountCents, 900_000);
    // A card with nothing owed reads zero, not minus zero.
    store.appendSynced("ACT-card", [], { balanceCents: 0, availableCents: 0, balanceDate: at });
    assert.ok(Object.is(store.listAccounts().find((a) => a.id === "ACT-card")?.balance?.amountCents, 0));
    // A balance alone adds no rows and leaves the version alone.
    assert.equal(store.currentVersion(), 0);
    close();
  });
});

test("clearing the ledger keeps roles and makes synced accounts start over", async () => {
  await withFile(async (file) => {
    const { store, close } = await openNodeLedger(file);
    store.noteAccounts([CASH]);
    store.setAccount("ACT-cash", { role: "cash" });
    store.appendSynced("ACT-cash", [synced("T1", "2026-12-01", "CHIPOTLE", "-10.00")], {
      balanceCents: 5000,
      availableCents: 4000,
      balanceDate: "2026-12-01T12:00:00.000Z",
    });
    assert.deepEqual(store.clear(), { removed: 1, version: 2 });
    const account = store.listAccounts()[0];
    assert.equal(account?.role, "cash");
    assert.equal(account?.earliestSynced, null);
    assert.equal(account?.hasTransactions, false);
    assert.equal(account?.balance, null);
    // The same transaction can be stored again after a clear.
    const again = store.appendSynced("ACT-cash", [synced("T1", "2026-12-01", "CHIPOTLE", "-10.00")], null);
    assert.deepEqual(again, { ok: true, added: 1, duplicates: 0, total: 1, version: 3 });
    assert.equal(store.load().records[0]?.layout?.signed, true);
    close();
  });
});

test("sync runs are remembered, with the last success kept apart from the last attempt", async () => {
  await withFile(async (file) => {
    const first = await openNodeLedger(file);
    first.store.recordSyncRun({
      startedAt: "2026-12-29T06:17:00.000Z",
      finishedAt: "2026-12-29T06:17:04.000Z",
      outcome: "partial",
      added: 12,
      problems: [{ code: "con.auth", message: "Authentication failed", institution: "Example Card Bank", account: null }],
      manual: false,
    });
    first.store.recordSyncRun({
      startedAt: "2026-12-29T12:17:00.000Z",
      finishedAt: "2026-12-29T12:17:01.000Z",
      outcome: "failed",
      added: 0,
      problems: [{ code: "revoked", message: "Access was revoked", institution: null, account: null }],
      manual: true,
    });
    first.close();
    const second = await openNodeLedger(file);
    const state = second.store.syncState();
    assert.equal(state.lastSuccessAt, "2026-12-29T06:17:04.000Z");
    assert.equal(state.last?.outcome, "failed");
    assert.equal(state.last?.manual, true);
    assert.deepEqual(state.last?.problems, [
      { code: "revoked", message: "Access was revoked", institution: null, account: null },
    ]);
    second.close();
  });
});

test("a ledger from before the plan migrates with its rows, accounts and sync runs unchanged", async () => {
  await withFile(async (file) => {
    const first = await openNodeLedger(file);
    first.store.noteAccounts([CASH]);
    first.store.setAccount("ACT-cash", { role: "cash" });
    first.store.appendSynced("ACT-cash", [synced("T1", "2026-12-01", "CHIPOTLE", "-10.00")], {
      balanceCents: 5000,
      availableCents: 4000,
      balanceDate: "2026-12-01T12:00:00.000Z",
    });
    first.store.append(stored(rows), undefined, "rules-1", 100, uploadLayout(rows));
    const before = {
      loaded: first.store.load(),
      accounts: first.store.listAccounts(),
      sync: first.store.syncState(),
    };
    first.close();

    // Take the file back to how migration 004 left it.
    const { DatabaseSync } = await import("node:sqlite");
    const old = new DatabaseSync(file);
    old.exec(`
      DROP TABLE plan_items; DROP TABLE plan_status; DROP TABLE plan_dismissed;
      DROP TABLE alerts_sent; DROP TABLE alert_settings;
      DELETE FROM schema_migrations WHERE name = '005_plan_and_alerts';
    `);
    old.close();

    const second = await openNodeLedger(file);
    assert.equal(second.store.migrate().migration, "005_plan_and_alerts");
    assert.deepEqual(second.store.load(), before.loaded);
    assert.deepEqual(second.store.listAccounts(), before.accounts);
    assert.deepEqual(second.store.syncState(), before.sync);
    assert.deepEqual(second.store.listPlanItems(), []);
    assert.deepEqual(second.store.planStatus("2026-12"), []);
    second.close();
  });
});

const ELECTRIC = {
  name: "Electric",
  kind: "bill" as const,
  amountCents: 12_000,
  schedule: { type: "monthly" as const, days: [12] },
  match: "DUKE ENERGY",
  accountId: null,
};

test("plan items are added, listed, edited and kept across a restart", async () => {
  await withFile(async (file) => {
    const first = await openNodeLedger(file);
    const at = "2026-12-29T00:00:00.000Z";
    const bill = first.store.addPlanItem(ELECTRIC, { at });
    assert.deepEqual(bill, {
      id: 1,
      ...ELECTRIC,
      state: "confirmed",
      basis: null,
      createdAt: at,
      updatedAt: at,
      removedAt: null,
    });
    const pay = first.store.addPlanItem(
      { name: "Pay", kind: "income", amountCents: 250_000, schedule: { type: "biweekly", anchor: "2026-12-04" }, match: "PAYROLL", accountId: null },
      { state: "suggested", basis: [{ date: "2026-11-20", amountCents: 250_000 }], at },
    );
    assert.equal(pay.state, "suggested");
    assert.deepEqual(pay.basis, [{ date: "2026-11-20", amountCents: 250_000 }]);
    first.close();

    const second = await openNodeLedger(file);
    assert.deepEqual(second.store.listPlanItems().map((item) => [item.id, item.name, item.state]), [
      [1, "Electric", "confirmed"],
      [2, "Pay", "suggested"],
    ]);
    const later = "2026-12-30T00:00:00.000Z";
    const edited = second.store.updatePlanItem(2, { ...pay, amountCents: 260_000 }, { state: "confirmed", at: later });
    assert.equal(edited?.amountCents, 260_000);
    assert.equal(edited?.state, "confirmed");
    assert.equal(edited?.createdAt, at);
    assert.equal(edited?.updatedAt, later);
    assert.deepEqual(edited?.schedule, { type: "biweekly", anchor: "2026-12-04" });
    assert.equal(second.store.updatePlanItem(9, ELECTRIC), null);
    second.close();
  });
});

test("editing or removing an item leaves earlier months as recorded", async () => {
  await withFile(async (file) => {
    const { store, close } = await openNodeLedger(file);
    const item = store.addPlanItem(ELECTRIC);
    assert.equal(
      store.recordPlanPayment(item.id, "2026-11", { paidCents: 14_100, transactionId: 7, paidOn: "2026-11-13" }, "2026-11-13T10:00:00.000Z"),
      true,
    );
    const november = store.planStatusFor(item.id, "2026-11");
    assert.deepEqual(november, {
      itemId: item.id,
      month: "2026-11",
      paidCents: 14_100,
      expectedCents: 12_000,
      transactionId: 7,
      paidOn: "2026-11-13",
      manual: null,
      updatedAt: "2026-11-13T10:00:00.000Z",
    });

    // Raising the amount changes what December is measured against, not November.
    store.updatePlanItem(item.id, { ...ELECTRIC, amountCents: 15_000 });
    assert.deepEqual(store.planStatusFor(item.id, "2026-11"), november);
    store.recordPlanPayment(item.id, "2026-12", { paidCents: 0, transactionId: null, paidOn: null });
    assert.equal(store.planStatusFor(item.id, "2026-12")?.expectedCents, 15_000);

    assert.equal(store.removePlanItem(item.id), true);
    assert.deepEqual(store.listPlanItems(), []);
    assert.equal(store.listPlanItems({ includeRemoved: true })[0]?.name, "Electric");
    assert.deepEqual(store.planStatus("2026-11"), [november]);
    // A removed item takes no more edits, payments or marks.
    assert.equal(store.removePlanItem(item.id), false);
    assert.equal(store.updatePlanItem(item.id, ELECTRIC), null);
    assert.equal(store.recordPlanPayment(item.id, "2027-01", { paidCents: 1, transactionId: null, paidOn: null }), false);
    assert.equal(store.setPlanManual(item.id, "2027-01", "paid"), false);
    assert.deepEqual(store.planStatus("2027-01"), []);
    close();
  });
});

test("a month marked by hand is not overwritten by a payment, and the mark can be taken back", async () => {
  await withFile(async (file) => {
    const { store, close } = await openNodeLedger(file);
    const item = store.addPlanItem(ELECTRIC);
    assert.equal(store.setPlanManual(item.id, "2026-12", "skipped"), true);
    assert.equal(store.planStatusFor(item.id, "2026-12")?.manual, "skipped");
    assert.equal(
      store.recordPlanPayment(item.id, "2026-12", { paidCents: 12_000, transactionId: 3, paidOn: "2026-12-12" }),
      false,
    );
    assert.equal(store.planStatusFor(item.id, "2026-12")?.paidCents, 0);
    // Marking paid after a payment was recorded keeps the payment.
    store.recordPlanPayment(item.id, "2027-01", { paidCents: 5_000, transactionId: 4, paidOn: "2027-01-12" });
    store.setPlanManual(item.id, "2027-01", "paid");
    assert.deepEqual(
      [store.planStatusFor(item.id, "2027-01")?.manual, store.planStatusFor(item.id, "2027-01")?.paidCents],
      ["paid", 5_000],
    );
    store.setPlanManual(item.id, "2027-01", null);
    assert.equal(store.planStatusFor(item.id, "2027-01")?.manual, null);
    assert.equal(store.recordPlanPayment(item.id, "2027-01", { paidCents: 12_000, transactionId: 5, paidOn: "2027-01-14" }), true);
    assert.equal(store.setPlanManual(99, "2027-01", "paid"), false);
    close();
  });
});

test("clearing the ledger keeps the plan and what each month recorded", async () => {
  await withFile(async (file) => {
    const { store, close } = await openNodeLedger(file);
    const item = store.addPlanItem(ELECTRIC);
    store.recordPlanPayment(item.id, "2026-11", { paidCents: 14_100, transactionId: 7, paidOn: "2026-11-13" });
    store.clear();
    assert.equal(store.listPlanItems().length, 1);
    const status = store.planStatusFor(item.id, "2026-11");
    assert.equal(status?.paidCents, 14_100);
    assert.equal(status?.paidOn, "2026-11-13");
    // The row that paid it is gone with the rest.
    assert.equal(status?.transactionId, null);
    close();
  });
});

test("a dismissed suggestion is remembered across a restart", async () => {
  await withFile(async (file) => {
    const first = await openNodeLedger(file);
    first.store.dismissPlanMerchant("subscription", " Netflix ");
    first.store.dismissPlanMerchant("subscription", "Netflix");
    first.store.dismissPlanMerchant("income", "Bonus");
    first.close();
    const second = await openNodeLedger(file);
    assert.deepEqual(second.store.dismissedPlanMerchants(), [
      { kind: "income", merchant: "Bonus" },
      { kind: "subscription", merchant: "Netflix" },
    ]);
    second.close();
  });
});
