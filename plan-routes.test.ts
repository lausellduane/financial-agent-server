import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { after, afterEach, before, beforeEach, test } from "node:test";
import { alertTick, resetAlertSendingForTests } from "./alert-run.ts";
import type { LedgerStore } from "./ledger-store.ts";
import { setCompleteChatForTests } from "./llm.ts";
import type { Notification } from "./notify.ts";
import { setNtfyPublishForTests, setPlanClockForTests } from "./plan-routes.ts";
import { alertDeps, app, nodeLedgerForTests, resetMemoryLedgerForTests } from "./server.ts";
import { dedupeKeys } from "./statement.ts";

// An invented token. Nothing here is a real credential.
const TOKEN = "tk_demo0000000000000000000000000";
// 10:00 in New York on Tuesday, December 15.
const NOW = new Date("2026-12-15T15:00:00.000Z");

let base = "";
let server: http.Server;
let modelCalls = 0;
let published: Notification[] = [];

before(async () => {
  server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

beforeEach(() => {
  resetMemoryLedgerForTests();
  resetAlertSendingForTests();
  modelCalls = 0;
  published = [];
  setCompleteChatForTests(async () => {
    modelCalls += 1;
    return "{}";
  });
  setPlanClockForTests(() => NOW);
  setNtfyPublishForTests(async (_config, note) => {
    published.push(note);
    return { ok: true };
  });
});

afterEach(() => {
  setCompleteChatForTests(null);
  setPlanClockForTests(null);
  setNtfyPublishForTests(null);
  for (const key of ["ACCESS_REQUIRED", "NTFY_URL", "NTFY_TOPIC", "NTFY_TOKEN", "ALERT_CLICK_URL"]) delete process.env[key];
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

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

type Row = [date: string, description: string, amount: string, category: string];

function add(store: LedgerStore, accountId: string, rows: Row[], balance?: { balance: number; available: number | null }) {
  const payloads = rows.map(([Date, Description, Amount]) => ({ Date, Description, Amount, Account: accountId }));
  const keys = dedupeKeys(payloads);
  const result = store.appendSynced(
    accountId,
    payloads.map((payload, index) => ({
      sourceId: `${accountId}-${payload.Date}-${index}-${payload.Description}`,
      payload,
      category: rows[index]?.[3] ?? "other",
      key: keys[index] ?? "",
    })),
    balance ? { balanceCents: balance.balance, availableCents: balance.available, balanceDate: NOW.toISOString() } : null,
  );
  assert.equal(result.ok, true);
}

// A cash account and two cards, with invented history from September on.
async function seed(): Promise<LedgerStore> {
  const { store } = await nodeLedgerForTests();
  store.noteAccounts([
    { id: "ACT-cash", institution: "Example Bank", name: "Checking (0001)", currency: "USD" },
    { id: "ACT-blue", institution: "Example Card Bank", name: "Blue Card (0002)", currency: "USD" },
    { id: "ACT-green", institution: "Example Card Bank", name: "Green Card (0003)", currency: "USD" },
  ]);
  store.setAccount("ACT-cash", { role: "cash" });
  store.setAccount("ACT-blue", { role: "card" });
  store.setAccount("ACT-green", { role: "card" });
  add(
    store,
    "ACT-cash",
    [
      ["2026-09-01", "HOME LOANS MORTGAGE", "-1400.00", "housing/mortgage"],
      ["2026-10-01", "HOME LOANS MORTGAGE", "-1400.00", "housing/mortgage"],
      ["2026-11-02", "HOME LOANS MORTGAGE", "-1400.00", "housing/mortgage"],
      ["2026-12-01", "HOME LOANS MORTGAGE", "-1400.00", "housing/mortgage"],
      ["2026-10-22", "POWER CO ELECTRIC", "-118.00", "utilities/telecom"],
      ["2026-11-23", "POWER CO ELECTRIC", "-121.00", "utilities/telecom"],
      ["2026-09-11", "ACME INC PAYROLL", "2500.00", "income"],
      ["2026-09-25", "ACME INC PAYROLL", "2500.00", "income"],
      ["2026-10-09", "ACME INC PAYROLL", "2500.00", "income"],
      ["2026-10-23", "ACME INC PAYROLL", "2500.00", "income"],
      ["2026-11-06", "ACME INC PAYROLL", "2500.00", "income"],
      ["2026-11-20", "ACME INC PAYROLL", "2500.00", "income"],
      ["2026-12-04", "ACME INC PAYROLL", "2500.00", "income"],
      ["2026-10-19", "STORE CARD PAYMENT", "-100.00", "credit-cards"],
      ["2026-10-14", "STREAMCO", "-15.49", "subscriptions"],
      ["2026-11-14", "STREAMCO", "-15.49", "subscriptions"],
      ["2026-11-19", "STORE CARD PAYMENT", "-100.00", "credit-cards"],
      ["2026-12-05", "BLUE CARD PAYMENT", "-100.00", "credit-cards"],
    ],
    { balance: 900_000, available: 200_000 },
  );
  add(
    store,
    "ACT-blue",
    [
      ["2026-12-06", "ONLINE PAYMENT - THANK YOU", "100.00", "credit-cards"],
      ["2026-12-08", "GROCER 0412", "-900.00", "groceries"],
    ],
    { balance: -125_040, available: 0 },
  );
  store.recordSyncRun({ startedAt: "2026-12-15T12:56:00.000Z", finishedAt: "2026-12-15T12:56:04.000Z", outcome: "ok", added: 20, problems: [], manual: false });
  return store;
}

const MORTGAGE = { name: "Mortgage", kind: "bill", amountCents: 140_000, schedule: { type: "monthly", days: [1] }, match: "HOME LOANS" };
const ELECTRIC = { name: "Electric", kind: "bill", amountCents: 12_000, schedule: { type: "monthly", days: [22] }, match: "POWER CO" };
const BLUE = { name: "Blue Card", kind: "card-payment", amountCents: 25_000, schedule: { type: "monthly", days: [20] }, accountId: "ACT-blue" };
const PAY = { name: "Pay", kind: "income", amountCents: 250_000, schedule: { type: "biweekly", anchor: "2026-12-04" }, match: "ACME INC" };

test("an empty plan reads as empty, with the cards that still need a payment", async () => {
  await seed();
  const plan = await call("GET", "/api/plan");
  assert.equal(plan.status, 200);
  assert.equal(plan.body.month, "2026-12");
  assert.deepEqual(plan.body.items, []);
  assert.deepEqual(plan.body.totals, { dueCents: 0, paidCents: 0 });
  assert.deepEqual(plan.body.cardsNeedingPayment.map((card: any) => card.accountId), ["ACT-blue", "ACT-green"]);
  assert.deepEqual(plan.body.unsyncedCards.map((card: any) => card.match), ["STORE CARD PAYMENT"]);
});

test("items are added and the month's totals equal the sum of the items", async () => {
  await seed();
  for (const item of [MORTGAGE, ELECTRIC, BLUE, PAY]) {
    const added = await call("POST", "/api/plan", item);
    assert.equal(added.status, 201, added.text);
    assert.equal(added.body.item.state, "confirmed");
  }
  const plan = await call("GET", "/api/plan");
  const byName = new Map<string, any>(plan.body.items.map((item: any) => [item.name, item]));
  // The $1,400 mortgage is paid, the $120 bill is due, and $100 of the $250 card payment is made.
  assert.deepEqual(plan.body.totals, { dueCents: 27_000, paidCents: 150_000 });
  const outflows = plan.body.items.filter((item: any) => item.kind !== "income");
  assert.equal(outflows.reduce((sum: number, item: any) => sum + item.dueCents, 0), plan.body.totals.dueCents);
  assert.equal(outflows.reduce((sum: number, item: any) => sum + item.paidCents, 0), plan.body.totals.paidCents);

  assert.deepEqual(
    [byName.get("Mortgage").status, byName.get("Mortgage").paidCents, byName.get("Mortgage").dates],
    ["paid", 140_000, ["2026-12-01"]],
  );
  assert.deepEqual(byName.get("Mortgage").paidBy, { date: "2026-12-01", description: byName.get("Mortgage").paidBy.description, amountCents: 140_000 });
  assert.match(byName.get("Mortgage").paidBy.description, /home loans/i);
  assert.deepEqual([byName.get("Electric").status, byName.get("Electric").dueCents], ["due", 12_000]);
  assert.deepEqual(
    [byName.get("Blue Card").status, byName.get("Blue Card").paidCents, byName.get("Blue Card").dueCents, byName.get("Blue Card").synced],
    ["part-paid", 10_000, 15_000, true],
  );
  assert.deepEqual([byName.get("Pay").status, byName.get("Pay").dates], ["expected", ["2026-12-04", "2026-12-18"]]);
  assert.equal(byName.get("Pay").dueCents, 0);
  assert.deepEqual(plan.body.cardsNeedingPayment.map((card: any) => card.accountId), ["ACT-green"]);
});

test("an item charged to a card reads as on the card and adds nothing to what is due", async () => {
  await seed();
  const club = { name: "Grocer club", kind: "subscription", amountCents: 90_000, schedule: { type: "monthly", days: [8] }, match: "GROCER" };
  assert.equal((await call("POST", "/api/plan", club)).status, 201);
  assert.equal((await call("POST", "/api/plan", ELECTRIC)).status, 201);
  const plan = await call("GET", "/api/plan");
  const item = plan.body.items.find((one: any) => one.name === "Grocer club");
  assert.deepEqual([item.status, item.onCard, item.dueCents], ["on-card", "ACT-blue", 0]);
  const electric = plan.body.items.find((one: any) => one.name === "Electric");
  assert.deepEqual([electric.status, electric.onCard], ["due", null]);
  // Only the bill paid from cash is counted.
  assert.deepEqual(plan.body.totals, { dueCents: 12_000, paidCents: 0 });
});

test("a card payment needs its card, and a card has one payment", async () => {
  await seed();
  const none = await call("POST", "/api/plan", { name: "Card", kind: "card-payment", amountCents: 5_000, schedule: { type: "monthly", days: [5] } });
  assert.equal(none.status, 400);
  assert.match(none.body.error, /needs its card/);
  assert.match(none.body.error, /Blue Card \(0002\) \(ACT-blue\)/);
  assert.equal((await call("POST", "/api/plan", BLUE)).status, 201);
  const second = await call("POST", "/api/plan", { ...BLUE, name: "Blue again" });
  assert.equal(second.status, 400);
  assert.match(second.body.error, /already has a payment in the plan \("Blue Card"\)/);
  // A card that is not synced goes in by name and how its payment reads.
  const store = await call("POST", "/api/plan", { name: "Store Card", kind: "card-payment", amountCents: 10_000, schedule: { type: "monthly", days: [19] }, match: "STORE CARD" });
  assert.equal(store.status, 201);
  const plan = await call("GET", "/api/plan");
  const item = plan.body.items.find((one: any) => one.name === "Store Card");
  assert.equal(item.synced, false);
  assert.deepEqual(plan.body.unsyncedCards, []);
  assert.equal((await call("POST", "/api/plan", { name: "", kind: "bill" })).status, 400);
});

test("an item is edited, marked by hand, cleared and removed", async () => {
  await seed();
  const electric = (await call("POST", "/api/plan", ELECTRIC)).body.item;
  const blue = (await call("POST", "/api/plan", BLUE)).body.item;

  // Raising the card's payment mid-month: the new amount is what is due.
  const raised = await call("PUT", `/api/plan/${blue.id}`, { amountCents: 30_000 });
  assert.equal(raised.status, 200);
  assert.deepEqual([raised.body.item.amountCents, raised.body.item.name, raised.body.item.accountId], [30_000, "Blue Card", "ACT-blue"]);
  let plan = await call("GET", "/api/plan");
  assert.equal(plan.body.items.find((one: any) => one.id === blue.id).dueCents, 20_000);
  assert.equal((await call("PUT", `/api/plan/${blue.id}`, { amountCents: -1 })).status, 400);

  // Paid some other way.
  const paid = await call("PUT", `/api/plan/${electric.id}/status`, { status: "paid" });
  assert.equal(paid.status, 200);
  assert.deepEqual([paid.body.status.month, paid.body.status.manual], ["2026-12", "paid"]);
  plan = await call("GET", "/api/plan");
  assert.deepEqual(
    [plan.body.items.find((one: any) => one.id === electric.id).status, plan.body.items.find((one: any) => one.id === electric.id).dueCents],
    ["paid", 0],
  );
  await call("PUT", `/api/plan/${electric.id}/status`, { status: "skipped" });
  plan = await call("GET", "/api/plan");
  assert.equal(plan.body.items.find((one: any) => one.id === electric.id).status, "skipped");
  const cleared = await call("PUT", `/api/plan/${electric.id}/status`, { status: "clear" });
  assert.equal(cleared.body.status.manual, null);
  plan = await call("GET", "/api/plan");
  assert.equal(plan.body.items.find((one: any) => one.id === electric.id).status, "due");
  // Another month can be named; nonsense is refused.
  assert.equal((await call("PUT", `/api/plan/${electric.id}/status`, { status: "paid", month: "2026-11" })).body.status.month, "2026-11");
  assert.equal((await call("PUT", `/api/plan/${electric.id}/status`, { status: "done" })).status, 400);
  assert.equal((await call("PUT", `/api/plan/${electric.id}/status`, { status: "paid", month: "December" })).status, 400);

  assert.deepEqual((await call("DELETE", `/api/plan/${electric.id}`)).body, { removed: true });
  plan = await call("GET", "/api/plan");
  assert.deepEqual(plan.body.items.map((one: any) => one.name), ["Blue Card"]);
  // Gone means gone for every route, and earlier months keep their record.
  for (const [method, path, body] of [
    ["DELETE", `/api/plan/${electric.id}`, undefined],
    ["PUT", `/api/plan/${electric.id}`, { amountCents: 1 }],
    ["PUT", `/api/plan/${electric.id}/status`, { status: "paid" }],
    ["PUT", "/api/plan/999", { amountCents: 1 }],
    ["DELETE", "/api/plan/abc", undefined],
  ] as const) {
    assert.equal((await call(method, path, body)).status, 404, `${method} ${path}`);
  }
  const { store } = await nodeLedgerForTests();
  assert.equal(store.planStatusFor(electric.id, "2026-11")?.manual, "paid");
});

test("suggestions carry their evidence, keep their ids, and are confirmed or dismissed", async () => {
  await seed();
  const first = await call("GET", "/api/plan/suggestions");
  assert.equal(first.status, 200);
  assert.equal(first.body.enoughHistory, true);
  const names = first.body.suggestions.map((one: any) => [one.kind, one.name, one.state]);
  assert.equal(names.length, 4, JSON.stringify(names));
  assert.ok(first.body.suggestions.every((one: any) => one.state === "suggested" && one.basis.length >= 2));
  assert.ok(first.body.suggestions.every((one: any) => one.kind !== "card-payment"));
  const pay = first.body.suggestions.find((one: any) => one.kind === "income");
  assert.deepEqual(pay.schedule, { type: "biweekly", anchor: "2026-11-20" });
  assert.deepEqual(first.body.unsyncedCards.map((card: any) => card.match), ["STORE CARD PAYMENT"]);

  // Nothing suggested is in the plan or the totals until it is confirmed.
  assert.deepEqual((await call("GET", "/api/plan")).body.items, []);
  // Asking again gives the same suggestions with the same ids.
  const again = await call("GET", "/api/plan/suggestions");
  assert.deepEqual(again.body.suggestions.map((one: any) => one.id), first.body.suggestions.map((one: any) => one.id));

  const mortgage = first.body.suggestions.find((one: any) => /home loans/i.test(one.name));
  const confirmed = await call("POST", `/api/plan/suggestions/${mortgage.id}`, { action: "confirm", changes: { name: "Mortgage" } });
  assert.equal(confirmed.status, 200, confirmed.text);
  assert.deepEqual([confirmed.body.item.state, confirmed.body.item.name, confirmed.body.item.amountCents], ["confirmed", "Mortgage", 140_000]);
  const plan = await call("GET", "/api/plan");
  assert.deepEqual(plan.body.items.map((one: any) => [one.name, one.status]), [["Mortgage", "paid"]]);

  const stream = first.body.suggestions.find((one: any) => one.kind === "subscription");
  assert.deepEqual((await call("POST", `/api/plan/suggestions/${stream.id}`, { action: "dismiss" })).body, { dismissed: true });
  const later = await call("GET", "/api/plan/suggestions");
  assert.equal(later.body.suggestions.length, 2);
  assert.ok(later.body.suggestions.every((one: any) => one.id !== stream.id && one.id !== mortgage.id));

  assert.equal((await call("POST", `/api/plan/suggestions/${stream.id}`, { action: "confirm" })).status, 404);
  assert.equal((await call("POST", `/api/plan/suggestions/${mortgage.id}`, { action: "dismiss" })).status, 404);
  assert.equal((await call("POST", `/api/plan/suggestions/${pay.id}`, { action: "maybe" })).status, 400);
  assert.equal((await call("POST", `/api/plan/suggestions/${pay.id}`, { action: "confirm", changes: { amountCents: 0 } })).status, 400);
  // No ledger row or merchant went to the model on any of these.
  assert.equal(modelCalls, 0);
});

test("with too little history the suggestions say so", async () => {
  const { store } = await nodeLedgerForTests();
  store.noteAccounts([{ id: "ACT-cash", institution: "Example Bank", name: "Checking (0001)", currency: "USD" }]);
  store.setAccount("ACT-cash", { role: "cash" });
  add(store, "ACT-cash", [["2026-12-01", "HOME LOANS MORTGAGE", "-1400.00", "housing/mortgage"]]);
  const reply = await call("GET", "/api/plan/suggestions");
  assert.equal(reply.body.enoughHistory, false);
  assert.match(reply.body.message, /More history is needed/);
  assert.deepEqual(reply.body.suggestions, []);
});

test("a preview has the text, the warning on its own and the figures, and sends nothing", async () => {
  await seed();
  for (const item of [MORTGAGE, ELECTRIC, BLUE, PAY]) await call("POST", "/api/plan", item);
  process.env.NTFY_URL = "http://127.0.0.1:2586";
  process.env.NTFY_TOPIC = "money-demo";
  process.env.NTFY_TOKEN = TOKEN;
  const preview = await call("GET", "/api/alert/preview");
  assert.equal(preview.status, 200);
  // Cash is the $2,000 available, not the $9,000 balance. Due before Dec 18: nothing.
  assert.equal(preview.body.figures.cashCents, 200_000);
  assert.deepEqual(preview.body.figures.cashAccounts, [{ id: "ACT-cash", label: "Example Bank / Checking (0001)", amountCents: 200_000, balanceDate: NOW.toISOString() }]);
  assert.equal(preview.body.figures.cashAsOf, "2026-12-15");
  assert.equal(preview.body.figures.nextPayday, "2026-12-18");
  assert.deepEqual(preview.body.figures.dueItems, []);
  assert.equal(preview.body.title, "0% of cash is spoken for");
  assert.deepEqual(preview.body.figures.cards, { chargedCents: 90_000, paidCents: 10_000, changeCents: 80_000 });
  assert.match(preview.body.body, /Cards this month: charged \$900, paid \$100\. Up \$800\./);
  // The green card has no payment in the plan: a warning, given apart from the body too.
  assert.match(preview.body.warning, /Green Card \(0003\)'s payment is not in the plan/);
  assert.equal(typeof preview.body.privateTitle, "string");
  assert.equal(published.length, 0);
  const { store } = await nodeLedgerForTests();
  assert.equal(store.alertDay("2026-12-15"), null);
  assert.doesNotMatch(preview.text, /tk_/);
});

test("a test notification is sent when delivery is set up, and does not count as the day's alert", async () => {
  await seed();
  const unset = await call("POST", "/api/alert/test");
  assert.equal(unset.status, 503);
  assert.deepEqual(unset.body, { delivered: false, message: "Delivery is not set up on this server." });
  let settings = await call("GET", "/api/alert/settings");
  assert.deepEqual(settings.body, {
    time: "08:00",
    zone: "America/New_York",
    privateMode: false,
    deliveryConfigured: false,
    deliveryProblem: null,
    lastSentAt: null,
  });

  process.env.NTFY_URL = "http://127.0.0.1:2586";
  process.env.NTFY_TOPIC = "money-demo";
  process.env.NTFY_TOKEN = TOKEN;
  const sent = await call("POST", "/api/alert/test");
  assert.equal(sent.status, 200);
  assert.equal(sent.body.delivered, true);
  assert.equal(published.length, 1);
  assert.match(published[0]?.title ?? "", /^Test/);
  assert.doesNotMatch(`${published[0]?.title}${published[0]?.body}`, /\$/);
  settings = await call("GET", "/api/alert/settings");
  assert.deepEqual([settings.body.deliveryConfigured, settings.body.lastSentAt], [true, null]);

  // The daily send sets the last-sent time; a test afterwards leaves it.
  process.env.ALERT_CLICK_URL = "https://money.example/";
  assert.equal(await alertTick({ ...(await alertDeps()), now: () => NOW }), "sent");
  assert.equal(published.length, 2);
  assert.equal(published[1]?.click, "https://money.example/");
  settings = await call("GET", "/api/alert/settings");
  assert.equal(settings.body.lastSentAt, NOW.toISOString());
  await call("POST", "/api/alert/test");
  assert.equal(published.length, 3);
  assert.equal((await call("GET", "/api/alert/settings")).body.lastSentAt, NOW.toISOString());
  assert.equal(await alertTick({ ...(await alertDeps()), now: () => NOW }), "already-sent");

  // A failed test says so, without the token.
  setNtfyPublishForTests(async () => ({ ok: false, kind: "unreachable", message: "The notification service could not be reached." }));
  const failed = await call("POST", "/api/alert/test");
  assert.equal(failed.status, 502);
  assert.deepEqual(failed.body, { delivered: false, message: "The notification service could not be reached." });
  assert.doesNotMatch(settings.text + failed.text + sent.text, /tk_/);
});

test("delivery settings that point off this machine are reported and not used", async () => {
  process.env.NTFY_URL = "https://ntfy.sh";
  process.env.NTFY_TOPIC = "money-demo";
  process.env.NTFY_TOKEN = TOKEN;
  const settings = await call("GET", "/api/alert/settings");
  assert.equal(settings.body.deliveryConfigured, false);
  assert.match(settings.body.deliveryProblem, /address on this machine/);
  const sent = await call("POST", "/api/alert/test");
  assert.equal(sent.status, 503);
  assert.equal(published.length, 0);
  assert.equal(await alertTick({ ...(await alertDeps()), now: () => NOW }), "not-configured");
});

test("the alert's time, zone and private mode can be changed", async () => {
  const changed = await call("PUT", "/api/alert/settings", { time: "06:30", zone: "America/Chicago", privateMode: true });
  assert.equal(changed.status, 200);
  assert.deepEqual([changed.body.time, changed.body.zone, changed.body.privateMode], ["06:30", "America/Chicago", true]);
  assert.deepEqual(
    [(await call("GET", "/api/alert/settings")).body.time, (await call("GET", "/api/alert/settings")).body.privateMode],
    ["06:30", true],
  );
  const one = await call("PUT", "/api/alert/settings", { privateMode: false });
  assert.deepEqual([one.body.time, one.body.privateMode], ["06:30", false]);
  for (const bad of [{ time: "8am" }, { time: "24:00" }, { zone: "Mars/Olympus" }, { privateMode: "yes" }, {}, { lastSentAt: "now" }]) {
    assert.equal((await call("PUT", "/api/alert/settings", bad)).status, 400, JSON.stringify(bad));
  }
});

test("on a hosted server, every plan and alert route refuses a request with no sign-in", async () => {
  await seed();
  process.env.ACCESS_REQUIRED = "1";
  const routes: [string, string][] = [
    ["GET", "/api/plan"],
    ["POST", "/api/plan"],
    ["PUT", "/api/plan/1"],
    ["DELETE", "/api/plan/1"],
    ["PUT", "/api/plan/1/status"],
    ["GET", "/api/plan/suggestions"],
    ["POST", "/api/plan/suggestions/1"],
    ["GET", "/api/alert/preview"],
    ["POST", "/api/alert/test"],
    ["GET", "/api/alert/settings"],
    ["PUT", "/api/alert/settings"],
  ];
  for (const [method, path] of routes) {
    const reply = await call(method, path, method === "GET" || method === "DELETE" ? undefined : {});
    assert.equal(reply.status, 401, `${method} ${path}`);
  }
  assert.equal(published.length, 0);
});
