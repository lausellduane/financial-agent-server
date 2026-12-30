import assert from "node:assert/strict";
import { test } from "node:test";
import { openNodeLedger } from "./node-ledger.ts";
import { ACCOUNTS, item, tx } from "./plan-fixtures.ts";
import { dueOccurrences, matchPlan, monthTotals, recordPlanMatches, unpairedCashCardPayments } from "./plan-match.ts";
import type { PlanItem, PlanTx } from "./plan.ts";
import { toPlanTxs } from "./server.ts";
import { readAccountSet } from "./simplefin.ts";
import { runSync, type SyncDeps } from "./sync.ts";

const ELECTRIC = item(1, { name: "Electric", amountCents: 12_000, match: "Duke Energy", schedule: { type: "monthly", days: [12] } });
const BLUE = item(2, { name: "Blue Card", kind: "card-payment", amountCents: 25_000, accountId: "ACT-blue", schedule: { type: "monthly", days: [20] } });
const STORE = item(3, { name: "Store Card", kind: "card-payment", amountCents: 10_000, match: "STORE CARD", schedule: { type: "monthly", days: [22] } });

function december(items: PlanItem[], txs: PlanTx[]) {
  return matchPlan({ items, txs, accounts: ACCOUNTS, months: ["2026-12"] });
}

test("a bill is paid by its merchant's transaction near its day, with the amount that posted", () => {
  const paid = tx("2026-12-13", "Duke Energy", 14_100, "utilities/telecom");
  const [entry] = december([ELECTRIC], [paid]);
  assert.deepEqual(entry?.occurrences, [
    { date: "2026-12-12", paidCents: 14_100, transactionId: paid.id, paidOn: "2026-12-13" },
  ]);
  assert.equal(entry?.paidCents, 14_100);
  // The expected amount is the owner's figure and does not move.
  assert.equal(entry?.item.amountCents, 12_000);
  assert.deepEqual(dueOccurrences(entry as NonNullable<typeof entry>), []);
});

test("the window is 7 days before to 10 days after the item's day", () => {
  const unpaid = (date: string) =>
    december([ELECTRIC], [tx(date, "Duke Energy", 12_000, "utilities/telecom")])[0]?.paidCents === 0;
  assert.equal(unpaid("2026-12-04"), true);
  assert.equal(unpaid("2026-12-05"), false);
  assert.equal(unpaid("2026-12-22"), false);
  assert.equal(unpaid("2026-12-23"), true);
  // A refund from the merchant, or another merchant, pays nothing.
  assert.equal(december([ELECTRIC], [tx("2026-12-12", "Duke Energy", -12_000, "utilities/telecom")])[0]?.paidCents, 0);
  assert.equal(december([ELECTRIC], [tx("2026-12-12", "Water Co", 12_000, "utilities/telecom")])[0]?.paidCents, 0);
  const [entry] = december([ELECTRIC], []);
  assert.deepEqual(dueOccurrences(entry as NonNullable<typeof entry>), [{ date: "2026-12-12", dueCents: 12_000 }]);
});

test("the match rule can be the merchant or text the row carries", () => {
  const row: PlanTx = { ...tx("2026-12-12", "Duke Energy", 12_000, "utilities/telecom"), narrative: "ACH DEBIT DUKE ENERGY CORP 4421" };
  for (const match of ["duke energy", "ENERGY CORP"]) {
    assert.equal(december([{ ...ELECTRIC, match }], [row])[0]?.paidCents, 12_000, match);
  }
  assert.equal(december([{ ...ELECTRIC, match: "DU" }], [row])[0]?.paidCents, 0);
});

test("a card is paid when payments arriving on it in the month reach its amount", () => {
  const rows = [
    tx("2026-12-05", "Payment Thank You", -10_000, "credit-cards", "ACT-blue"),
    tx("2026-12-19", "Payment Thank You", -15_000, "credit-cards", "ACT-blue"),
    // Not payments to this card: a refund, a charge, another card, another month.
    tx("2026-12-06", "Shoe Shop", -4_000, "shopping", "ACT-blue"),
    tx("2026-12-07", "Shoe Shop", 4_000, "shopping", "ACT-blue"),
    tx("2026-12-08", "Payment Thank You", -9_000, "credit-cards", "ACT-green"),
    tx("2026-11-30", "Payment Thank You", -9_000, "credit-cards", "ACT-blue"),
  ];
  const [entry] = december([BLUE], rows);
  assert.equal(entry?.paidCents, 25_000);
  assert.equal(entry?.paidOn, "2026-12-19");
  assert.deepEqual(dueOccurrences(entry as NonNullable<typeof entry>), []);
});

test("part of a card payment leaves the rest due", () => {
  const [entry] = december([BLUE], [tx("2026-12-05", "Payment Thank You", -10_000, "credit-cards", "ACT-blue")]);
  assert.equal(entry?.paidCents, 10_000);
  assert.deepEqual(dueOccurrences(entry as NonNullable<typeof entry>), [{ date: "2026-12-20", dueCents: 15_000 }]);
});

test("a card that is not synced is paid from the cash side", () => {
  const rows = [
    tx("2026-12-03", "Store Card Payment", 6_000, "credit-cards"),
    tx("2026-12-21", "Store Card Payment", 4_000, "credit-cards"),
    // The same words on a row that is not a card payment do not count.
    tx("2026-12-10", "Store Card Shop", 3_000, "shopping"),
  ];
  const [entry] = december([STORE], rows);
  assert.equal(entry?.paidCents, 10_000);
  assert.deepEqual(dueOccurrences(entry as NonNullable<typeof entry>), []);
});

test("a cash-side payment that also arrives on a synced card is never counted for a card that is not synced", () => {
  const sent = tx("2026-12-03", "Card Payment", 25_000, "credit-cards");
  const got = tx("2026-12-04", "Payment Thank You", -25_000, "credit-cards", "ACT-blue");
  const other = tx("2026-12-09", "Card Payment", 10_000, "credit-cards");
  assert.deepEqual(unpairedCashCardPayments([sent, got, other], ACCOUNTS), [other]);
  // A rule loose enough to read both rows still counts only the one that arrived nowhere.
  const loose = { ...STORE, match: "CARD PAYMENT" };
  const [blue, store] = december([BLUE, loose], [sent, got, other]);
  assert.equal(blue?.paidCents, 25_000);
  assert.equal(store?.paidCents, 10_000);
  // One arriving payment cancels one leaving payment, not two.
  const twin = tx("2026-12-03", "Card Payment", 25_000, "credit-cards");
  assert.deepEqual(unpairedCashCardPayments([sent, twin, got], ACCOUNTS), [twin]);
});

test("a subscription charged to a card is never due from cash: the card's payment covers it", () => {
  const stream = item(6, { name: "Stream", kind: "subscription", amountCents: 1_549, match: "Streamco", schedule: { type: "monthly", days: [14] } });
  // Last month's charge was on the card, and this month's has not posted.
  const before = [tx("2026-11-14", "Streamco", 1_549, "subscriptions", "ACT-blue")];
  const [waiting] = december([stream], before);
  assert.equal(waiting?.onCard, "ACT-blue");
  assert.deepEqual(waiting?.occurrences, [{ date: "2026-12-14", paidCents: null, transactionId: null, paidOn: null }]);
  assert.deepEqual(dueOccurrences(waiting as NonNullable<typeof waiting>), []);

  // Posted or not, it adds nothing to what is due or paid from cash.
  const charged = tx("2026-12-14", "Streamco", 1_549, "subscriptions", "ACT-blue");
  const entries = december([ELECTRIC, stream], [...before, charged]);
  assert.equal(entries[1]?.paidCents, 1_549);
  assert.deepEqual(monthTotals(entries), { dueCents: 12_000, paidCents: 0 });
});

test("the latest charge decides: a bill moved from a card to cash is due from cash again", () => {
  const stream = item(6, { name: "Stream", kind: "subscription", amountCents: 1_549, match: "Streamco", schedule: { type: "monthly", days: [14] } });
  const [entry] = december(
    [stream],
    [tx("2026-10-14", "Streamco", 1_549, "subscriptions", "ACT-blue"), tx("2026-11-14", "Streamco", 1_549, "subscriptions")],
  );
  assert.equal(entry?.onCard, null);
  assert.deepEqual(dueOccurrences(entry as NonNullable<typeof entry>), [{ date: "2026-12-14", dueCents: 1_549 }]);
});

test("only a bill or subscription can be on a card, and one with no charge yet is due", () => {
  const fresh = item(7, { name: "New bill", amountCents: 5_000, match: "Brand New", schedule: { type: "monthly", days: [20] } });
  const entries = december([fresh, BLUE], [tx("2026-12-06", "Online payment", -25_000, "credit-cards", "ACT-blue")]);
  assert.deepEqual(entries.map((entry) => entry.onCard), [null, null]);
  assert.equal(dueOccurrences(entries[0] as NonNullable<(typeof entries)[0]>).length, 1);
});

test("one transaction marks only one item paid", () => {
  const first = item(1, { name: "Netflix", match: "Netflix", schedule: { type: "monthly", days: [14] } });
  const second = item(2, { name: "Netflix again", match: "Netflix", schedule: { type: "monthly", days: [15] } });
  const one = tx("2026-12-14", "Netflix", 1549, "subscriptions");
  const [a, b] = december([first, second], [one]);
  assert.equal(a?.transactionId, one.id);
  assert.equal(b?.transactionId, null);
  const two = tx("2026-12-16", "Netflix", 1549, "subscriptions");
  const both = december([first, second], [one, two]);
  assert.deepEqual(both.map((entry) => entry.transactionId), [one.id, two.id]);
});

test("each payday in a month is matched to its own deposit, earliest first", () => {
  const pay = item(1, { name: "Pay", kind: "income", amountCents: 250_000, match: "Acme Payroll", schedule: { type: "biweekly", anchor: "2026-12-04" } });
  const first = tx("2026-12-04", "Acme Payroll", -250_000, "income");
  const second = tx("2026-12-18", "Acme Payroll", -251_000, "income");
  const [entry] = december([pay], [second, first]);
  assert.deepEqual(entry?.occurrences.map((o) => [o.date, o.transactionId, o.paidCents]), [
    ["2026-12-04", first.id, 250_000],
    ["2026-12-18", second.id, 251_000],
  ]);
  // Income is never due, and money leaving does not match it.
  assert.deepEqual(dueOccurrences(december([pay], [])[0] as never), []);
  assert.equal(december([pay], [tx("2026-12-04", "Acme Payroll", 100, "other")])[0]?.paidCents, 0);
});

test("suggested, dismissed and removed items are not matched", () => {
  const rows = [tx("2026-12-12", "Duke Energy", 12_000, "utilities/telecom")];
  assert.deepEqual(december([{ ...ELECTRIC, state: "suggested" }], rows), []);
  assert.deepEqual(december([{ ...ELECTRIC, removedAt: "2026-12-01T00:00:00.000Z" }], rows), []);
});

test("the month's totals: what is still due and what is paid", () => {
  const mortgage = item(1, { name: "Mortgage", amountCents: 140_000, match: "Home Loans", schedule: { type: "monthly", days: [1] } });
  const bill = item(2, { name: "Electric", amountCents: 12_000, match: "Duke Energy", schedule: { type: "monthly", days: [22] } });
  const card = item(3, { ...BLUE, id: 3 });
  const pay = item(4, { name: "Pay", kind: "income", amountCents: 250_000, match: "Acme Payroll" });
  const rows = [
    tx("2026-12-01", "Home Loans", 140_000, "housing/mortgage"),
    tx("2026-12-05", "Payment Thank You", -10_000, "credit-cards", "ACT-blue"),
    tx("2026-12-11", "Acme Payroll", -250_000, "income"),
  ];
  assert.deepEqual(monthTotals(december([mortgage, bill, card, pay], rows)), { dueCents: 27_000, paidCents: 150_000 });
});

test("a month marked by hand is not due", () => {
  const status = (manual: "paid" | "skipped") => [
    { itemId: 1, month: "2026-12", paidCents: 0, expectedCents: 12_000, transactionId: null, paidOn: null, manual, updatedAt: "" },
  ];
  for (const manual of ["paid", "skipped"] as const) {
    const [entry] = matchPlan({ items: [ELECTRIC], txs: [], accounts: ACCOUNTS, months: ["2026-12", "2027-01"], status: status(manual) });
    assert.deepEqual(dueOccurrences(entry as NonNullable<typeof entry>), []);
  }
  const months = matchPlan({ items: [ELECTRIC], txs: [], accounts: ACCOUNTS, months: ["2026-12", "2027-01"], status: status("paid") });
  // Next month it is due again.
  assert.deepEqual(dueOccurrences(months[1] as never), [{ date: "2027-01-12", dueCents: 12_000 }]);
  assert.deepEqual(monthTotals([months[0] as never]), { dueCents: 0, paidCents: 12_000 });
  const skipped = matchPlan({ items: [ELECTRIC], txs: [], accounts: ACCOUNTS, months: ["2026-12"], status: status("skipped") });
  assert.deepEqual(monthTotals(skipped), { dueCents: 0, paidCents: 0 });
});

// ---- Recording ----

async function ledger() {
  const { store, close } = await openNodeLedger(":memory:");
  store.noteAccounts(ACCOUNTS.map(({ id, institution, name, currency }) => ({ id, institution, name, currency })));
  for (const account of ACCOUNTS) if (account.role) store.setAccount(account.id, { role: account.role });
  return { store, close };
}

const fields = (source: PlanItem) => ({
  name: source.name,
  kind: source.kind,
  amountCents: source.amountCents,
  schedule: source.schedule,
  match: source.match,
  accountId: source.accountId,
});

test("matches are recorded for last month and this one, and a transaction pays once", async () => {
  const { store, close } = await ledger();
  const electric = store.addPlanItem(fields(ELECTRIC), { at: "2026-09-01T00:00:00.000Z" });
  const november = tx("2026-11-20", "Duke Energy", 11_000, "utilities/telecom");
  recordPlanMatches(store, [november], "2026-11-25", "2026-11-25T00:00:00.000Z");
  assert.equal(store.planStatusFor(electric.id, "2026-11")?.transactionId, november.id);

  // By January, November is no longer looked at, and its transaction is not
  // taken for December even though it falls in December's window.
  const late = tx("2026-12-05", "Duke Energy", 11_500, "utilities/telecom");
  store.recordPlanPayment(electric.id, "2026-11", { paidCents: 11_500, transactionId: late.id, paidOn: late.date }, "2026-12-06T00:00:00.000Z");
  recordPlanMatches(store, [november, late], "2027-01-03", "2027-01-03T00:00:00.000Z");
  assert.equal(store.planStatusFor(electric.id, "2026-11")?.transactionId, late.id);
  assert.equal(store.planStatusFor(electric.id, "2026-12"), null);
  assert.equal(store.planStatusFor(electric.id, "2027-01"), null);

  const december = tx("2026-12-14", "Duke Energy", 12_300, "utilities/telecom");
  recordPlanMatches(store, [november, late, december], "2027-01-04", "2027-01-04T00:00:00.000Z");
  assert.equal(store.planStatusFor(electric.id, "2026-12")?.paidCents, 12_300);
  // Running it again with nothing new writes nothing.
  recordPlanMatches(store, [november, late, december], "2027-01-05", "2027-01-05T00:00:00.000Z");
  assert.equal(store.planStatusFor(electric.id, "2026-12")?.updatedAt, "2027-01-04T00:00:00.000Z");
  close();
});

test("a card linked later is paid from the card side from then on, and earlier months stay as recorded", async () => {
  const { store, close } = await ledger();
  const card = store.addPlanItem(fields(STORE), { at: "2026-09-01T00:00:00.000Z" });
  const rows = [
    tx("2026-11-21", "Store Card Payment", 10_000, "credit-cards"),
    tx("2026-12-21", "Store Card Payment", 4_000, "credit-cards"),
  ];
  recordPlanMatches(store, rows, "2026-12-22", "2026-12-22T00:00:00.000Z");
  const november = store.planStatusFor(card.id, "2026-11");
  assert.equal(november?.paidCents, 10_000);
  assert.equal(store.planStatusFor(card.id, "2026-12")?.paidCents, 4_000);

  // The card is now synced as the green card, and the owner points the item at it.
  store.updatePlanItem(card.id, { ...fields(STORE), accountId: "ACT-green" }, { at: "2026-12-23T00:00:00.000Z" });
  const synced = [
    ...rows,
    // The card's own history arrives, including November's payment at another amount.
    tx("2026-11-22", "Payment Thank You", -9_999, "credit-cards", "ACT-green"),
    tx("2026-12-22", "Payment Thank You", -4_000, "credit-cards", "ACT-green"),
    tx("2026-12-24", "Payment Thank You", -6_000, "credit-cards", "ACT-green"),
  ];
  recordPlanMatches(store, synced, "2026-12-24", "2026-12-24T00:00:00.000Z");
  assert.deepEqual(store.planStatusFor(card.id, "2026-11"), november);
  assert.equal(store.planStatusFor(card.id, "2026-12")?.paidCents, 10_000);
  close();
});

test("a status set by hand survives a sync, and the sync marks the rest", async () => {
  const { store, close } = await ledger();
  const electric = store.addPlanItem(fields(ELECTRIC), { at: "2026-09-01T00:00:00.000Z" });
  const water = store.addPlanItem(
    { ...fields(ELECTRIC), name: "Water", match: "WATER CO", amountCents: 4_000 },
    { at: "2026-09-01T00:00:00.000Z" },
  );
  store.setPlanManual(electric.id, "2026-12", "skipped", "2026-12-10T00:00:00.000Z");
  const now = new Date("2026-12-15T12:00:00.000Z");
  const posted = (day: string) => Math.floor(Date.parse(`${day}T12:00:00Z`) / 1000);
  const deps: SyncDeps = {
    store,
    fetchAccounts: async () =>
      readAccountSet({
        errlist: [],
        connections: [{ conn_id: "CON-1", name: "Example Bank" }],
        accounts: [
          {
            id: "ACT-cash",
            name: "Checking (0001)",
            conn_id: "CON-1",
            currency: "USD",
            balance: "900.00",
            "balance-date": posted("2026-12-15"),
            transactions: [
              { id: "T1", posted: posted("2026-12-12"), amount: "-120.00", description: "DUKE ENERGY" },
              { id: "T2", posted: posted("2026-12-13"), amount: "-41.00", description: "WATER CO" },
            ],
          },
        ],
      }),
    categorize: async (rows) => rows.map(() => "utilities/telecom"),
    maxRows: 20_000,
    rulesVersion: "rules-test",
    now: () => now,
    afterRun: () => {
      recordPlanMatches(store, toPlanTxs(store.load().records), "2026-12-15", now.toISOString());
    },
  };
  const outcome = await runSync(deps, { manual: false });
  assert.equal(outcome.status === "done" && outcome.run.added, 2);
  assert.deepEqual(
    [store.planStatusFor(electric.id, "2026-12")?.manual, store.planStatusFor(electric.id, "2026-12")?.paidCents],
    ["skipped", 0],
  );
  assert.equal(store.planStatusFor(water.id, "2026-12")?.paidCents, 4_100);
  assert.equal(store.planStatusFor(water.id, "2026-12")?.paidOn, "2026-12-13");

  // A failing step after the sync does not fail the sync.
  const broken = await runSync({ ...deps, afterRun: () => { throw new Error("boom"); } }, { manual: false });
  assert.equal(broken.status, "done");
  close();
});
