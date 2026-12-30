import assert from "node:assert/strict";
import { test } from "node:test";
import { buildAlert, money, type AlertInputs } from "./alert.ts";
import { ACCOUNTS, item, tx } from "./plan-fixtures.ts";
import { matchPlan } from "./plan-match.ts";
import type { PlanItem, PlanStatus, PlanTx } from "./plan.ts";

// A Tuesday.
const TODAY = "2026-12-15";
const NOW = "2026-12-15T13:00:00.000Z";

const PAY = item(1, { name: "Pay", kind: "income", amountCents: 250_000, match: "Acme Payroll", schedule: { type: "monthly", days: [8, 22] } });
const MORTGAGE = item(2, { name: "Mortgage", amountCents: 100_000, match: "Home Loans", schedule: { type: "monthly", days: [18] } });
const BLUE = item(3, { name: "Blue Card", kind: "card-payment", amountCents: 24_000, accountId: "ACT-blue", schedule: { type: "monthly", days: [20] } });
const GREEN = item(4, { name: "Green Card", kind: "card-payment", amountCents: 5_000, accountId: "ACT-green", schedule: { type: "monthly", days: [28] } });
const CARDS = [
  { id: "ACT-blue", label: "Blue Card (0002)" },
  { id: "ACT-green", label: "Green Card (0003)" },
];

function inputs(over: {
  items?: PlanItem[];
  txs?: PlanTx[];
  cashCents?: number | null;
  cards?: AlertInputs["cards"];
  sync?: AlertInputs["sync"];
  status?: PlanStatus[];
  today?: string;
  balanceDate?: string | null;
}): AlertInputs {
  const today = over.today ?? TODAY;
  const txs = over.txs ?? [];
  return {
    cash: [{ id: "ACT-cash", label: "Checking (0001)", amountCents: over.cashCents === undefined ? 200_000 : over.cashCents, balanceDate: over.balanceDate ?? null }],
    cards: over.cards ?? CARDS,
    plan: matchPlan({
      items: over.items ?? [PAY, MORTGAGE, BLUE, GREEN],
      txs,
      accounts: ACCOUNTS,
      months: [today.slice(0, 7), today.slice(0, 5) === "2026-" && today.slice(5, 7) === "12" ? "2027-01" : "2026-12"],
      ...(over.status ? { status: over.status } : {}),
    }),
    txs,
    sync: over.sync ?? { lastSuccessAt: "2026-12-15T12:56:00.000Z", problems: [] },
    now: NOW,
    zone: "America/New_York",
  };
}

// ---- Cash spoken for ----

test("comfortably covered: 62% spoken for and $760 free until the payday", () => {
  const alert = buildAlert(inputs({}), TODAY);
  // Due before Dec 22: the mortgage and the blue card. The green card is after payday.
  assert.equal(alert.figures.nextPayday, "2026-12-22");
  assert.equal(alert.figures.horizonEnd, "2026-12-21");
  assert.equal(alert.figures.cashCents, 200_000);
  assert.equal(alert.figures.dueCents, 124_000);
  assert.equal(alert.figures.spokenForPct, 62);
  assert.equal(alert.figures.freeCents, 76_000);
  assert.deepEqual(alert.figures.dueItems.map((due) => [due.name, due.date, due.dueCents, due.overdue]), [
    ["Mortgage", "2026-12-18", 100_000, false],
    ["Blue Card", "2026-12-20", 24_000, false],
  ]);
  assert.equal(alert.title, "62% of cash is spoken for");
  assert.match(alert.body, /^\$760 free until payday on Tue, Dec 22\. Cash \$2,000, due \$1,240\./);
  assert.match(alert.body, /Due: Mortgage \$1,000 \(Dec 18\), Blue Card \$240 \(Dec 20\)\./);
  assert.equal(alert.priority, "default");
  assert.equal(alert.warning, null);
});

test("short before payday: the alert leads with how much", () => {
  const alert = buildAlert(inputs({ cashCents: 100_000, items: [PAY, { ...MORTGAGE, amountCents: 106_000 }, BLUE, GREEN] }), TODAY);
  assert.equal(alert.figures.dueCents, 130_000);
  assert.equal(alert.figures.freeCents, -30_000);
  assert.equal(alert.title, "$300 short before payday");
  assert.match(alert.body, /^Cash \$1,000 does not cover \$1,300 due before payday on Tue, Dec 22\./);
  assert.equal(alert.priority, "high");
});

test("an unpaid item from earlier this month is still due and named as overdue", () => {
  const electric = item(5, { name: "Electric", amountCents: 12_000, match: "Duke Energy", schedule: { type: "monthly", days: [3] } });
  const alert = buildAlert(inputs({ items: [PAY, MORTGAGE, electric] }), TODAY);
  assert.equal(alert.figures.dueCents, 112_000);
  assert.deepEqual(alert.figures.dueItems[0], {
    itemId: 5,
    name: "Electric",
    kind: "bill",
    date: "2026-12-03",
    dueCents: 12_000,
    overdue: true,
  });
  assert.match(alert.body, /Electric \$120 \(Dec 3, overdue\)/);
  // Once it is paid, skipped or marked paid, it is not.
  const paid = buildAlert(inputs({ items: [PAY, MORTGAGE, electric], txs: [tx("2026-12-04", "Duke Energy", 14_100, "utilities/telecom")] }), TODAY);
  assert.equal(paid.figures.dueCents, 100_000);
  const skipped = buildAlert(
    inputs({
      items: [PAY, MORTGAGE, electric],
      status: [{ itemId: 5, month: "2026-12", paidCents: 0, expectedCents: 12_000, transactionId: null, paidOn: null, manual: "skipped", updatedAt: "" }],
    }),
    TODAY,
  );
  assert.equal(skipped.figures.dueCents, 100_000);
});

test("a subscription charged to a card is left out of what is due", () => {
  const stream = item(6, { name: "Stream", kind: "subscription", amountCents: 1_549, match: "Streamco", schedule: { type: "monthly", days: [3] } });
  const charge = tx("2026-11-03", "Streamco", 1_549, "subscriptions", "ACT-blue");
  const onCard = buildAlert(inputs({ items: [PAY, MORTGAGE, stream], txs: [charge] }), TODAY);
  assert.equal(onCard.figures.dueCents, 100_000);
  assert.doesNotMatch(onCard.body, /Stream/);
  // The same subscription paid from cash is due, and overdue.
  const fromCash = buildAlert(inputs({ items: [PAY, MORTGAGE, stream], txs: [tx("2026-11-03", "Streamco", 1_549, "subscriptions")] }), TODAY);
  assert.equal(fromCash.figures.dueCents, 101_549);
});

test("a part-paid card counts its remainder", () => {
  const alert = buildAlert(inputs({ txs: [tx("2026-12-05", "Payment Thank You", -10_000, "credit-cards", "ACT-blue")] }), TODAY);
  assert.equal(alert.figures.dueCents, 114_000);
  assert.match(alert.body, /Blue Card \$140 \(Dec 20\)/);
});

test("no cash at all: the amounts, and no percentage", () => {
  for (const cashCents of [0, -5_000]) {
    const alert = buildAlert(inputs({ cashCents }), TODAY);
    assert.equal(alert.figures.spokenForPct, null);
    assert.doesNotMatch(`${alert.title}\n${alert.body}`, /%/);
    assert.match(alert.body, /\$1,240/);
  }
  const nothingDue = buildAlert(inputs({ cashCents: 0, items: [PAY, GREEN] }), TODAY);
  assert.equal(nothingDue.title, "Cash $0, due $0");
  assert.doesNotMatch(nothingDue.body, /%/);
});

test("the notification names four due items and counts the rest", () => {
  const bills = [5, 6, 7, 8, 9, 10].map((id) =>
    item(id, { name: `Bill ${id}`, amountCents: 1_000, match: `Biller ${id}`, schedule: { type: "monthly", days: [16] } }),
  );
  const alert = buildAlert(inputs({ items: [PAY, ...bills] }), TODAY);
  assert.match(alert.body, /Due: Bill 5 \$10 \(Dec 16\), Bill 6 .*Bill 8 \$10 \(Dec 16\), and 2 more\./);
  assert.equal(alert.figures.dueItems.length, 6);
});

// ---- The horizon ----

test("payday is today: the period runs to the payday after it", () => {
  const today = "2026-12-22";
  const alert = buildAlert(inputs({ today }), today);
  assert.equal(alert.figures.nextPayday, "2027-01-08");
  assert.equal(alert.figures.horizonEnd, "2027-01-07");
  // Cash is the balance as synced: pay that has not arrived is not in it.
  assert.equal(alert.figures.cashCents, 200_000);
  // The mortgage and blue card are overdue; the green card (Dec 28) is now inside the period.
  assert.deepEqual(alert.figures.dueItems.map((due) => [due.name, due.overdue]), [
    ["Mortgage", true],
    ["Blue Card", true],
    ["Green Card", false],
  ]);
});

test("the period reaches into next month when the next payday is there", () => {
  const monthly = { ...PAY, schedule: { type: "monthly" as const, days: [10] } };
  const rent = item(6, { name: "Rent", amountCents: 90_000, match: "Landlord", schedule: { type: "monthly", days: [1] } });
  const today = "2026-12-29";
  const alert = buildAlert(inputs({ today, items: [monthly, rent], txs: [tx("2026-12-01", "Landlord", 90_000, "housing/mortgage")] }), today);
  assert.equal(alert.figures.nextPayday, "2027-01-10");
  // December's rent is paid; January's falls before the payday.
  assert.deepEqual(alert.figures.dueItems.map((due) => [due.name, due.date, due.overdue]), [["Rent", "2027-01-01", false]]);
});

test("no payday in the plan: the period ends with the month and the alert says so", () => {
  const alert = buildAlert(inputs({ items: [MORTGAGE, BLUE, GREEN] }), TODAY);
  assert.equal(alert.figures.nextPayday, null);
  assert.equal(alert.figures.horizonEnd, "2026-12-31");
  assert.equal(alert.figures.dueCents, 129_000);
  assert.match(alert.body, /No payday is set, so this runs to the end of the month\./);
  assert.match(alert.body, /free until Thu, Dec 31, the end of the month/);
});

// ---- Card movement ----

const CHARGES = [
  tx("2026-12-02", "Grocer", 50_000, "groceries", "ACT-blue"),
  tx("2026-12-09", "Shoe Shop", 40_000, "shopping", "ACT-green"),
  tx("2026-12-10", "Payment Thank You", -60_000, "credit-cards", "ACT-blue"),
  // Not this month, not a card, and not yet happened.
  tx("2026-11-30", "Grocer", 7_700, "groceries", "ACT-blue"),
  tx("2026-12-03", "Grocer", 8_800, "groceries", "ACT-cash"),
  tx("2026-12-16", "Grocer", 9_900, "groceries", "ACT-blue"),
];

test("charging more than paying: cards are up by the difference", () => {
  const alert = buildAlert(inputs({ txs: CHARGES }), TODAY);
  assert.deepEqual(alert.figures.cards, { chargedCents: 90_000, paidCents: 60_000, changeCents: 30_000 });
  assert.match(alert.body, /Cards this month: charged \$900, paid \$600\. Up \$300\./);
});

test("paying more than charging: cards are down by the difference", () => {
  const alert = buildAlert(inputs({ txs: [...CHARGES, tx("2026-12-11", "Shoe Shop", -50_000, "shopping", "ACT-green")] }), TODAY);
  // The refund lowers what was charged and is not counted as paid.
  assert.deepEqual(alert.figures.cards, { chargedCents: 40_000, paidCents: 60_000, changeCents: -20_000 });
  assert.match(alert.body, /charged \$400, paid \$600\. Down \$200\./);
});

test("interest and fees on a card count as charged", () => {
  const alert = buildAlert(inputs({ txs: [tx("2026-12-05", "Interest Charge", 2_150, "other", "ACT-blue")] }), TODAY);
  assert.equal(alert.figures.cards?.chargedCents, 2_150);
  assert.match(alert.body, /charged \$21\.50, paid \$0\. Up \$21\.50\./);
});

test("a card that is not synced is named as left out of the card totals", () => {
  const store = item(7, { name: "Store Card", kind: "card-payment", amountCents: 10_000, match: "STORE CARD", schedule: { type: "monthly", days: [28] } });
  const alert = buildAlert(
    inputs({ items: [PAY, BLUE, GREEN, store], txs: [...CHARGES, tx("2026-12-04", "Store Card Payment", 10_000, "credit-cards")] }),
    TODAY,
  );
  assert.deepEqual(alert.figures.cards, { chargedCents: 90_000, paidCents: 60_000, changeCents: 30_000 });
  assert.deepEqual(alert.figures.cardsLeftOut, ["Store Card"]);
  assert.match(alert.body, /Not counted: Store Card \(not synced\)\./);
});

test("no card is synced: no charged and paid totals, and the alert says why", () => {
  const alert = buildAlert(inputs({ cards: [], items: [PAY, MORTGAGE], txs: CHARGES }), TODAY);
  assert.equal(alert.figures.cards, null);
  assert.doesNotMatch(alert.body, /charged \$/);
  assert.match(alert.body, /No card is synced, so there is no charged and paid total\./);
});

// ---- When it cannot be trusted ----

test("stale data: the alert starts by saying when the numbers are from", () => {
  const alert = buildAlert(inputs({ sync: { lastSuccessAt: "2026-12-13T18:56:00.000Z", problems: [] } }), TODAY);
  assert.equal(alert.title, "Numbers are from Dec 13");
  assert.match(alert.body, /^These numbers are from Dec 13: no sync has worked since\.\n\$760 free/);
  assert.match(alert.warning ?? "", /^These numbers are from Dec 13/);
  assert.equal(alert.priority, "high");
  // 36 hours is still current; a little more is not.
  const edge = (lastSuccessAt: string) => buildAlert(inputs({ sync: { lastSuccessAt, problems: [] } }), TODAY).warning;
  assert.equal(edge("2026-12-14T01:00:00.000Z"), null);
  assert.match(edge("2026-12-14T00:59:00.000Z") ?? "", /These numbers are from Dec 13/);
  const never = buildAlert(inputs({ sync: { lastSuccessAt: null, problems: [] } }), TODAY);
  assert.equal(never.title, "No current numbers");
  assert.match(never.body, /^No sync has worked yet/);
});

test("a bank that needs a sign-in is named", () => {
  const problems = [
    { code: "con.auth", message: "Authentication failed", institution: "Example Card Bank", account: null },
    { code: "con.other", message: "Something else", institution: "Example Brokerage", account: null },
    { code: "act.failed", message: "One account", institution: "Example Brokerage", account: "Cash" },
  ];
  const alert = buildAlert(inputs({ sync: { lastSuccessAt: "2026-12-15T12:56:00.000Z", problems } }), TODAY);
  assert.equal(alert.title, "Example Card Bank: sign in again");
  assert.match(alert.body, /^Example Card Bank needs you to sign in again on SimpleFIN\. The connection to Example Brokerage failed, so its numbers may be old\.\n/);
  assert.equal(alert.priority, "high");
});

test("a cash account with no balance is said, not counted as zero in silence", () => {
  const alert = buildAlert(inputs({ cashCents: null }), TODAY);
  assert.match(alert.body, /^No balance for Checking \(0001\), so cash is understated\./);
  assert.equal(alert.figures.cashCents, 0);
  const none = buildAlert({ ...inputs({}), cash: [] }, TODAY);
  assert.match(none.body, /^No account has the role cash/);
});

test("no plan yet: says the plan needs confirming, gives cash, and no percentage", () => {
  for (const items of [[], [PAY], [{ ...MORTGAGE, state: "suggested" as const }]]) {
    const alert = buildAlert(inputs({ items }), TODAY);
    assert.equal(alert.title, "Cash $2,000. Plan not confirmed");
    assert.match(alert.body, /^Cash is \$2,000\./);
    assert.match(alert.body, /The plan needs confirming/);
    assert.equal(alert.figures.spokenForPct, null);
    assert.doesNotMatch(`${alert.title}\n${alert.body}`, /%/);
    assert.match(alert.warning ?? "", /The plan needs confirming/);
  }
});

test("a card with no payment set is named", () => {
  const one = buildAlert(inputs({ items: [PAY, MORTGAGE, BLUE] }), TODAY);
  assert.match(one.body, /Green Card \(0003\)'s payment is not in the plan\./);
  assert.match(one.warning ?? "", /Green Card \(0003\)'s payment is not in the plan\./);
  // It is a gap, not a reason to distrust the rest.
  assert.equal(one.priority, "default");
  assert.equal(one.title, "62% of cash is spoken for");
  const two = buildAlert(inputs({ items: [PAY, MORTGAGE] }), TODAY);
  assert.match(two.body, /Payments for Blue Card \(0002\) and Green Card \(0003\) are not in the plan\./);
});

// ---- Private mode ----

test("the private text has no amount or percentage in any case", () => {
  const cases: [AlertInputs, string][] = [
    [inputs({ txs: CHARGES }), "Cash covers what is due"],
    [inputs({ cashCents: 100_000 }), "Cash is short before payday"],
    [inputs({ items: [] }), "The plan needs confirming"],
    [inputs({ sync: { lastSuccessAt: "2026-12-10T00:00:00.000Z", problems: [] } }), "Today's numbers need a look"],
  ];
  for (const [input, title] of cases) {
    const alert = buildAlert(input, TODAY);
    assert.equal(alert.privateTitle, title);
    assert.doesNotMatch(`${alert.privateTitle}\n${alert.privateBody}`, /[$%\d]/);
    assert.match(alert.privateBody, /Open the app for today's figures\.$/);
  }
});

test("money is written with separators, and cents only when there are some", () => {
  assert.equal(money(124_000), "$1,240");
  assert.equal(money(124_050), "$1,240.50");
  assert.equal(money(5), "$0.05");
  assert.equal(money(-30_000), "-$300");
  assert.equal(money(123_456_789), "$1,234,567.89");
});

// ---- When the cash was read ----

test("the cash line carries the day the bank read the balance, in the owner's zone", () => {
  // 03:59 UTC on Dec 14 is still Dec 13 in New York.
  const alert = buildAlert(inputs({ balanceDate: "2026-12-14T03:59:35.000Z" }), TODAY);
  assert.equal(alert.figures.cashAsOf, "2026-12-13");
  assert.match(alert.body, /^\$760 free until payday on Tue, Dec 22\. Cash \$2,000 as of Dec 13, due \$1,240\./);
  // The title stays short, and the version with no amounts does not change.
  assert.equal(alert.title, "62% of cash is spoken for");
  assert.doesNotMatch(alert.privateBody, /as of/);

  const short = buildAlert(inputs({ cashCents: 100_000, balanceDate: "2026-12-14T15:00:00.000Z" }), TODAY);
  assert.match(short.body, /^Cash \$1,000 as of Dec 14 does not cover /);

  const noPlan = buildAlert(inputs({ items: [], balanceDate: "2026-12-14T15:00:00.000Z" }), TODAY);
  assert.match(noPlan.body, /Cash is \$2,000 as of Dec 14\./);
});

test("with no date on the balance the cash line has none, and several accounts give the oldest", () => {
  const plain = buildAlert(inputs({}), TODAY);
  assert.equal(plain.figures.cashAsOf, null);
  assert.doesNotMatch(plain.body, /as of/);

  const base = inputs({});
  const two = buildAlert(
    {
      ...base,
      cash: [
        { id: "ACT-cash", label: "Checking (0001)", amountCents: 150_000, balanceDate: "2026-12-15T15:00:00.000Z" },
        { id: "ACT-save", label: "Savings (0002)", amountCents: 50_000, balanceDate: "2026-12-12T15:00:00.000Z" },
        // An account with no balance has no reading to date.
        { id: "ACT-none", label: "Other (0003)", amountCents: null, balanceDate: "2026-12-01T15:00:00.000Z" },
      ],
    },
    TODAY,
  );
  assert.equal(two.figures.cashAsOf, "2026-12-12");
  assert.match(two.body, /Cash \$2,000 as of Dec 12, due/);
});
