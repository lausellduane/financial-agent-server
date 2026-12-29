import assert from "node:assert/strict";
import { test } from "node:test";
import type { AccountRecord } from "./ledger-store.ts";
import { checkPlanItem, type PlanItem } from "./plan.ts";

function account(id: string, name: string, role: AccountRecord["role"]): AccountRecord {
  return {
    id,
    institution: "Example Bank",
    name,
    currency: "USD",
    role,
    owedIsNegative: true,
    cashIsAvailable: true,
    earliestSynced: null,
    hasTransactions: false,
    balance: null,
  };
}

const ACCOUNTS = [
  account("ACT-cash", "Checking (0001)", "cash"),
  account("ACT-blue", "Blue Card (0002)", "card"),
  account("ACT-green", "Green Card (0003)", "card"),
  account("ACT-new", "New Card (0004)", null),
];

const MONTHLY = { type: "monthly", days: [12] };

function item(id: number, fields: Partial<PlanItem>): PlanItem {
  return {
    id,
    name: "Item",
    kind: "card-payment",
    amountCents: 25_000,
    schedule: { type: "monthly", days: [12] },
    match: "",
    state: "confirmed",
    accountId: null,
    basis: null,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    removedAt: null,
    ...fields,
  };
}

function message(result: ReturnType<typeof checkPlanItem>): string {
  assert.equal(result.ok, false);
  return result.ok ? "" : result.message;
}

test("a bill with a name, an amount and a day is accepted", () => {
  const result = checkPlanItem(
    { name: " Electric ", kind: "bill", amountCents: 12_000, schedule: MONTHLY },
    { accounts: ACCOUNTS, items: [] },
  );
  assert.deepEqual(result, {
    ok: true,
    fields: {
      name: "Electric",
      kind: "bill",
      amountCents: 12_000,
      schedule: { type: "monthly", days: [12] },
      // With no match rule given, the name is what a transaction must carry.
      match: "Electric",
      accountId: null,
    },
  });
  const ruled = checkPlanItem(
    { name: "Electric", kind: "bill", amountCents: 12_000, schedule: MONTHLY, match: "DUKE ENERGY" },
    { accounts: ACCOUNTS, items: [] },
  );
  assert.equal(ruled.ok && ruled.fields.match, "DUKE ENERGY");
});

test("an income item can be paid every two weeks", () => {
  const result = checkPlanItem(
    { name: "Pay", kind: "income", amountCents: 250_000, schedule: { type: "biweekly", anchor: "2026-12-04" } },
    { accounts: ACCOUNTS, items: [] },
  );
  assert.equal(result.ok && result.fields.schedule.type, "biweekly");
});

test("a card payment naming no card is refused, with the card accounts listed", () => {
  const text = message(
    checkPlanItem(
      { name: "Card", kind: "card-payment", amountCents: 25_000, schedule: MONTHLY },
      { accounts: ACCOUNTS, items: [] },
    ),
  );
  assert.match(text, /needs its card/);
  assert.match(text, /Blue Card \(0002\) \(ACT-blue\)/);
  assert.match(text, /Green Card \(0003\) \(ACT-green\)/);
  assert.doesNotMatch(text, /Checking|New Card/);
  assert.match(text, /card that is not synced can be named/);

  const none = message(
    checkPlanItem(
      { name: "Card", kind: "card-payment", amountCents: 25_000, schedule: MONTHLY },
      { accounts: [ACCOUNTS[0] as AccountRecord], items: [] },
    ),
  );
  assert.match(none, /No account has the role card yet/);
});

test("a card payment for an account that is not a card is refused", () => {
  for (const accountId of ["ACT-cash", "ACT-new", "ACT-nope"]) {
    const text = message(
      checkPlanItem(
        { name: "Card", kind: "card-payment", amountCents: 25_000, schedule: MONTHLY, accountId },
        { accounts: ACCOUNTS, items: [] },
      ),
    );
    assert.match(text, /not a card account/);
    assert.match(text, /ACT-blue/);
  }
});

test("a card payment for a synced card is accepted", () => {
  const result = checkPlanItem(
    { name: "Blue", kind: "card-payment", amountCents: 25_000, schedule: MONTHLY, accountId: "ACT-blue" },
    { accounts: ACCOUNTS, items: [] },
  );
  assert.equal(result.ok && result.fields.accountId, "ACT-blue");
  assert.equal(result.ok && result.fields.match, "");
});

test("a card that is not synced is accepted with its name and how its payment reads", () => {
  const result = checkPlanItem(
    { name: "Store Card", kind: "card-payment", amountCents: 10_000, schedule: MONTHLY, match: "STORE CARD PAYMENT" },
    { accounts: ACCOUNTS, items: [] },
  );
  assert.deepEqual(result.ok && result.fields, {
    name: "Store Card",
    kind: "card-payment",
    amountCents: 10_000,
    schedule: { type: "monthly", days: [12] },
    match: "STORE CARD PAYMENT",
    accountId: null,
  });
});

test("a second payment for the same card is refused, and the first can still be edited", () => {
  const blue = item(1, { name: "Blue", accountId: "ACT-blue" });
  const store = item(2, { name: "Store Card", match: "STORE CARD PAYMENT" });
  const items = [blue, store];

  const second = message(
    checkPlanItem(
      { name: "Blue again", kind: "card-payment", amountCents: 5_000, schedule: MONTHLY, accountId: "ACT-blue" },
      { accounts: ACCOUNTS, items },
    ),
  );
  assert.match(second, /already has a payment in the plan \("Blue"\)/);
  assert.match(second, /Edit that item instead/);

  const unsynced = message(
    checkPlanItem(
      { name: "Other name", kind: "card-payment", amountCents: 5_000, schedule: MONTHLY, match: "store card payment" },
      { accounts: ACCOUNTS, items },
    ),
  );
  assert.match(unsynced, /already has a payment in the plan \("Store Card"\)/);

  // Editing the existing item is not a second one.
  for (const [editingId, input] of [
    [1, { name: "Blue", kind: "card-payment", amountCents: 30_000, schedule: MONTHLY, accountId: "ACT-blue" }],
    [2, { name: "Store Card", kind: "card-payment", amountCents: 12_000, schedule: MONTHLY, match: "STORE CARD PAYMENT" }],
  ] as const) {
    assert.equal(checkPlanItem(input, { accounts: ACCOUNTS, items, editingId }).ok, true);
  }
  // Another card is fine, and so is a card whose earlier item was removed or dismissed.
  assert.equal(
    checkPlanItem(
      { name: "Green", kind: "card-payment", amountCents: 5_000, schedule: MONTHLY, accountId: "ACT-green" },
      { accounts: ACCOUNTS, items },
    ).ok,
    true,
  );
  assert.equal(
    checkPlanItem(
      { name: "Blue", kind: "card-payment", amountCents: 5_000, schedule: MONTHLY, accountId: "ACT-blue" },
      { accounts: ACCOUNTS, items: [{ ...blue, removedAt: "2026-12-02T00:00:00.000Z" }] },
    ).ok,
    true,
  );
});

test("a card that was not synced can be pointed at its account once it is", () => {
  const store = item(2, { name: "Store Card", match: "STORE CARD PAYMENT" });
  const result = checkPlanItem(
    { name: "Store Card", kind: "card-payment", amountCents: 10_000, schedule: MONTHLY, match: "STORE CARD PAYMENT", accountId: "ACT-green" },
    { accounts: ACCOUNTS, items: [store], editingId: 2 },
  );
  assert.equal(result.ok && result.fields.accountId, "ACT-green");
});

test("items with missing or wrong fields are refused", () => {
  const good = { name: "Electric", kind: "bill", amountCents: 12_000, schedule: MONTHLY };
  const cases: [unknown, RegExp][] = [
    [null, /an object/],
    [{ ...good, name: "  " }, /needs a name/],
    [{ ...good, kind: "rent" }, /kind is one of/],
    [{ ...good, amountCents: 0 }, /whole number of cents/],
    [{ ...good, amountCents: -5 }, /whole number of cents/],
    [{ ...good, amountCents: 12.5 }, /whole number of cents/],
    [{ ...good, amountCents: "120" }, /whole number of cents/],
    [{ ...good, schedule: { type: "monthly", days: [40] } }, /schedule is monthly/],
    [{ ...good, match: 5 }, /match rule is text/],
    [{ ...good, accountId: "ACT-blue" }, /Only a card payment/],
  ];
  for (const [input, pattern] of cases) {
    assert.match(message(checkPlanItem(input, { accounts: ACCOUNTS, items: [] })), pattern);
  }
});
