import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterEach, test } from "node:test";
import { setCompleteChatForTests } from "./llm.ts";
import { ACCOUNTS, item, tx } from "./plan-fixtures.ts";
import { suggestPlan } from "./plan-suggest.ts";
import type { PlanTx } from "./plan.ts";

const TODAY = "2026-12-29";
// A row early in September, so September, October and November are full months.
const START = tx("2026-09-01", "Corner Shop", 500, "shopping");

function suggest(txs: PlanTx[], extra: Partial<Parameters<typeof suggestPlan>[0]> = {}) {
  return suggestPlan({ txs: [START, ...txs], today: TODAY, accounts: ACCOUNTS, items: [], dismissed: [], ...extra });
}

afterEach(() => setCompleteChatForTests(null));

test("a charge in each of the last three months for the same amount is suggested", () => {
  const result = suggest([
    tx("2026-09-14", "Netflix", 1549, "subscriptions"),
    tx("2026-10-14", "Netflix", 1549, "subscriptions"),
    tx("2026-11-15", "Netflix", 1549, "subscriptions"),
    // This month is not a full month and is not looked at.
    tx("2026-12-14", "Netflix", 9999, "subscriptions"),
  ]);
  assert.equal(result.enoughHistory, true);
  assert.deepEqual(result.months, ["2026-09", "2026-10", "2026-11"]);
  assert.deepEqual(result.suggestions, [
    {
      kind: "subscription",
      name: "Netflix",
      match: "Netflix",
      amountCents: 1549,
      schedule: { type: "monthly", days: [14] },
      basis: [
        { date: "2026-09-14", amountCents: 1549 },
        { date: "2026-10-14", amountCents: 1549 },
        { date: "2026-11-15", amountCents: 1549 },
      ],
    },
  ]);
});

test("a charge made on a card is not suggested: the card's payment covers it", () => {
  const result = suggest([
    tx("2026-09-14", "Netflix", 1549, "subscriptions", "ACT-blue"),
    tx("2026-10-14", "Netflix", 1549, "subscriptions", "ACT-blue"),
    tx("2026-11-15", "Netflix", 1549, "subscriptions", "ACT-blue"),
    // The same kind of charge from cash is still suggested.
    tx("2026-09-20", "Gym", 3000, "subscriptions"),
    tx("2026-10-20", "Gym", 3000, "subscriptions"),
    tx("2026-11-20", "Gym", 3000, "subscriptions"),
  ]);
  assert.deepEqual(result.suggestions.map((one) => one.name), ["Gym"]);
});

test("a merchant seen in one month is not suggested", () => {
  assert.deepEqual(suggest([tx("2026-10-20", "Sofa Store", 89_900, "home")]).suggestions, []);
});

test("a bill that varies within 20% is suggested at its median, and a wider one is not", () => {
  const result = suggest([
    tx("2026-09-12", "Duke Energy", 10_000, "utilities/telecom"),
    tx("2026-10-13", "Duke Energy", 11_800, "utilities/telecom"),
    tx("2026-11-12", "Duke Energy", 11_000, "utilities/telecom"),
    tx("2026-10-05", "Water Co", 4_000, "utilities/telecom"),
    tx("2026-11-05", "Water Co", 5_000, "utilities/telecom"),
  ]);
  assert.deepEqual(
    result.suggestions.map((s) => [s.kind, s.name, s.amountCents, s.schedule]),
    [["bill", "Duke Energy", 11_000, { type: "monthly", days: [12] }]],
  );
});

test("several charges a month from one merchant is shopping, not a bill", () => {
  const result = suggest([
    tx("2026-10-03", "Grocer", 8_000, "groceries"),
    tx("2026-10-17", "Grocer", 8_100, "groceries"),
    tx("2026-11-04", "Grocer", 8_050, "groceries"),
  ]);
  assert.deepEqual(result.suggestions, []);
});

test("transfers, card payments and refunds are never suggested as bills", () => {
  const result = suggest([
    tx("2026-10-03", "Savings", 50_000, "transfers"),
    tx("2026-11-03", "Savings", 50_000, "transfers"),
    tx("2026-10-09", "Blue Card Payment", 25_000, "credit-cards"),
    tx("2026-11-09", "Blue Card Payment", 25_000, "credit-cards"),
    tx("2026-10-11", "Shoe Shop", -4_000, "shopping"),
    tx("2026-11-11", "Shoe Shop", -4_000, "shopping"),
    tx("2026-10-12", "Mystery", 4_000, "unknown"),
    tx("2026-11-12", "Mystery", 4_000, "unknown"),
  ]);
  assert.deepEqual(result.suggestions, []);
});

test("less than two full months gives no suggestions and says more history is needed", () => {
  const rows = [
    tx("2026-11-10", "Netflix", 1549, "subscriptions"),
    tx("2026-12-10", "Netflix", 1549, "subscriptions"),
  ];
  const result = suggestPlan({ txs: rows, today: TODAY, accounts: ACCOUNTS, items: [], dismissed: [] });
  assert.equal(result.enoughHistory, false);
  assert.match(result.message ?? "", /More history is needed/);
  assert.deepEqual(result.suggestions, []);
  assert.deepEqual(result.unsyncedCards, []);
  // Cards still need their payment set.
  assert.equal(result.cardsNeedingPayment.length, 2);

  const empty = suggestPlan({ txs: [], today: TODAY, accounts: [], items: [], dismissed: [] });
  assert.equal(empty.enoughHistory, false);
});

test("two full months are enough", () => {
  const rows = [
    tx("2026-10-02", "Netflix", 1549, "subscriptions"),
    tx("2026-11-02", "Netflix", 1549, "subscriptions"),
  ];
  const result = suggestPlan({ txs: rows, today: TODAY, accounts: ACCOUNTS, items: [], dismissed: [] });
  assert.deepEqual(result.months, ["2026-10", "2026-11"]);
  assert.equal(result.suggestions.length, 1);
});

test("pay every two weeks is suggested as a biweekly payday", () => {
  const dates = ["2026-09-04", "2026-09-18", "2026-10-02", "2026-10-16", "2026-10-30", "2026-11-13", "2026-11-27"];
  const result = suggest(dates.map((date) => tx(date, "Acme Payroll", -250_000, "income")));
  assert.deepEqual(
    result.suggestions.map((s) => [s.kind, s.name, s.amountCents, s.schedule, s.basis.length]),
    [["income", "Acme Payroll", 250_000, { type: "biweekly", anchor: "2026-11-27" }, 7]],
  );
});

test("pay on the 15th and the last day is suggested as two days a month", () => {
  const dates = ["2026-09-15", "2026-09-30", "2026-10-15", "2026-10-31", "2026-11-16", "2026-11-30"];
  const result = suggest(dates.map((date) => tx(date, "Acme Payroll", -250_000, "income")));
  assert.deepEqual(result.suggestions[0]?.schedule, { type: "monthly", days: [15, 31] });
});

test("pay once a month is suggested with its usual day, and a one-off deposit is not", () => {
  const result = suggest([
    tx("2026-09-01", "Pension", -180_000, "income"),
    tx("2026-10-01", "Pension", -180_000, "income"),
    tx("2026-11-02", "Pension", -181_000, "income"),
    tx("2026-10-20", "Bonus", -90_000, "income"),
  ]);
  assert.deepEqual(
    result.suggestions.map((s) => [s.name, s.schedule]),
    [["Pension", { type: "monthly", days: [1] }]],
  );
});

test("a dismissed merchant and one already in the plan are not suggested again", () => {
  const rows = [
    tx("2026-10-14", "Netflix", 1549, "subscriptions"),
    tx("2026-11-14", "Netflix", 1549, "subscriptions"),
    tx("2026-10-20", "Gym", 3000, "subscriptions"),
    tx("2026-11-20", "Gym", 3000, "subscriptions"),
    tx("2026-10-12", "Duke Energy", 11_000, "utilities/telecom"),
    tx("2026-11-12", "Duke Energy", 11_000, "utilities/telecom"),
  ];
  assert.equal(suggest(rows).suggestions.length, 3);
  const result = suggest(rows, {
    dismissed: [{ kind: "subscription", merchant: "netflix" }],
    items: [item(1, { name: "Electric", match: "DUKE ENERGY" })],
  });
  assert.deepEqual(result.suggestions.map((s) => s.name), ["Gym"]);
  // A removed item's merchant can be suggested again.
  const removed = suggest(rows, { items: [item(1, { match: "Duke Energy", removedAt: "2026-12-01T00:00:00.000Z" })] });
  assert.equal(removed.suggestions.length, 3);
});

test("card payments are never guessed: each card without one is listed with no amount", () => {
  const rows = [
    tx("2026-10-09", "Payment Thank You", -25_000, "credit-cards", "ACT-blue"),
    tx("2026-11-09", "Payment Thank You", -25_000, "credit-cards", "ACT-blue"),
  ];
  const result = suggest(rows, {
    items: [item(1, { kind: "card-payment", name: "Green", accountId: "ACT-green" })],
  });
  assert.ok(result.suggestions.every((s) => (s.kind as string) !== "card-payment"));
  assert.deepEqual(result.cardsNeedingPayment, [
    { accountId: "ACT-blue", label: "Example Bank / Blue Card (0002)" },
  ]);
});

test("payments leaving cash that arrive on no synced card are listed as a card that is not synced", () => {
  const rows = [
    // Arrives on the blue card two days later: a synced card.
    tx("2026-10-09", "Blue Card Payment", 25_000, "credit-cards"),
    tx("2026-10-11", "Payment Thank You", -25_000, "credit-cards", "ACT-blue"),
    tx("2026-11-09", "Blue Card Payment", 25_000, "credit-cards"),
    tx("2026-11-10", "Payment Thank You", -25_000, "credit-cards", "ACT-blue"),
    // Arrives nowhere the ledger can see.
    tx("2026-10-20", "Store Card Payment", 10_000, "credit-cards"),
    tx("2026-11-20", "Store Card Payment", 12_500, "credit-cards"),
    // Seen in one month only.
    tx("2026-11-25", "Other Card Payment", 5_000, "credit-cards"),
  ];
  const result = suggest(rows);
  assert.deepEqual(result.unsyncedCards, [
    {
      match: "Store Card Payment",
      basis: [
        { date: "2026-10-20", amountCents: 10_000 },
        { date: "2026-11-20", amountCents: 12_500 },
      ],
    },
  ]);
  assert.ok(!("amountCents" in (result.unsyncedCards[0] ?? {})));
  // Once it is in the plan, or dismissed, it is not listed again.
  const planned = suggest(rows, {
    items: [item(1, { kind: "card-payment", name: "Store Card", match: "store card payment" })],
  });
  assert.deepEqual(planned.unsyncedCards, []);
  // A shorter rule that reads the same rows counts too.
  const loose = suggest(rows, { items: [item(1, { kind: "card-payment", name: "Store Card", match: "STORE CARD" })] });
  assert.deepEqual(loose.unsyncedCards, []);
  const dismissed = suggest(rows, { dismissed: [{ kind: "card-payment", merchant: "Store Card Payment" }] });
  assert.deepEqual(dismissed.unsyncedCards, []);
});

test("suggestions never reach the model", () => {
  let calls = 0;
  setCompleteChatForTests(async () => {
    calls += 1;
    throw new Error("the model must not be called for suggestions");
  });
  const result = suggest([
    tx("2026-10-14", "Netflix", 1549, "subscriptions"),
    tx("2026-11-14", "Netflix", 1549, "subscriptions"),
    tx("2026-10-20", "Store Card Payment", 10_000, "credit-cards"),
    tx("2026-11-20", "Store Card Payment", 10_000, "credit-cards"),
    tx("2026-10-02", "Acme Payroll", -250_000, "income"),
    tx("2026-11-02", "Acme Payroll", -250_000, "income"),
  ]);
  assert.equal(result.suggestions.length, 2);
  assert.equal(calls, 0);
  // And the path has no way to: none of its modules imports the model client.
  for (const file of ["plan-suggest.ts", "plan-match.ts", "plan.ts", "plan-schedule.ts"]) {
    const source = readFileSync(new URL(`./${file}`, import.meta.url), "utf8");
    assert.doesNotMatch(source, /from "\.\/(llm|workers-ai-text|categories)\.js"/, file);
  }
});
