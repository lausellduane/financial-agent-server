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
