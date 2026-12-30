import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { afterEach, test } from "node:test";
import type { LedgerStore } from "./ledger-store.ts";
import { setCompleteChatForTests } from "./llm.ts";
import { openNodeLedger } from "./node-ledger.ts";
import { quietOnClosedPipe, runPlanCommand } from "./plan-cli.ts";
import { toPlanTxs } from "./server.ts";
import { dedupeKeys } from "./statement.ts";

// 10:00 in New York on Tuesday, December 15.
const NOW = new Date("2026-12-15T15:00:00.000Z");

type Row = [date: string, description: string, amount: string, category: string];

function add(store: LedgerStore, accountId: string, rows: Row[], balance?: { balance: number; available: number | null }) {
  const payloads = rows.map(([Date, Description, Amount]) => ({ Date, Description, Amount, Account: accountId }));
  const keys = dedupeKeys(payloads);
  store.appendSynced(
    accountId,
    payloads.map((payload, index) => ({
      sourceId: `${accountId}-${payload.Date}-${index}`,
      payload,
      category: rows[index]?.[3] ?? "other",
      key: keys[index] ?? "",
    })),
    balance ? { balanceCents: balance.balance, availableCents: balance.available, balanceDate: NOW.toISOString() } : null,
  );
}

// A cash account and two cards with invented history from September on.
async function ledger() {
  const { store, close } = await openNodeLedger(":memory:");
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
    ],
    { balance: 900_000, available: 200_000 },
  );
  add(store, "ACT-blue", [
    ["2026-12-06", "ONLINE PAYMENT - THANK YOU", "100.00", "credit-cards"],
  ]);
  store.recordSyncRun({ startedAt: "2026-12-15T12:56:00.000Z", finishedAt: "2026-12-15T12:56:04.000Z", outcome: "ok", added: 16, problems: [], manual: false });
  const run = (...args: string[]) => runPlanCommand(store, toPlanTxs(store.load().records), args, NOW);
  return { store, close, run };
}

afterEach(() => setCompleteChatForTests(null));

test("suggestions are listed with what they came from, and the cards that need a payment", async () => {
  let modelCalls = 0;
  setCompleteChatForTests(async () => {
    modelCalls += 1;
    return "{}";
  });
  const { run, close } = await ledger();
  const result = run("suggestions");
  assert.equal(result.code, 0);
  const text = result.lines.join("\n");
  assert.match(text, /From 2026-09, 2026-10, 2026-11:/);
  assert.match(text, /\d+\. HOME LOANS MORTGAGE: \$1,400 on the 1st \(bill\)/);
  assert.match(text, /seen: Sep 1 \$1,400, Oct 1 \$1,400, Nov 2 \$1,400/);
  assert.match(text, /STREAMCO: \$15\.49 on the 14th \(subscription\)/);
  assert.match(text, /ACME INC PAYROLL: \$2,500 every two weeks from 2026-11-20 \(income\)/);
  assert.match(text, /1\. Example Card Bank \/ Blue Card \(0002\)    finance-plan card 1 <amount> <day>/);
  assert.match(text, /2\. Example Card Bank \/ Green Card \(0003\)/);
  assert.match(text, /reads as "STORE CARD PAYMENT"  \(seen: Oct 19 \$100, Nov 19 \$100\)/);
  // The same ids the second time.
  assert.deepEqual(run("suggestions").lines, result.lines);
  assert.equal(modelCalls, 0);
  close();
});

test("a suggestion is confirmed as is or with changes, or dismissed for good", async () => {
  const { run, store, close } = await ledger();
  run("suggestions");
  const byName = (name: RegExp) => store.listPlanItems().find((item) => name.test(item.name));
  const mortgage = byName(/HOME LOANS/);
  const stream = byName(/STREAMCO/);
  const pay = byName(/ACME/);

  assert.deepEqual(run("confirm", String(mortgage?.id)).lines, ["In the plan: HOME LOANS MORTGAGE: $1,400 on the 1st"]);
  assert.deepEqual(run("confirm", String(pay?.id), "2,600.50", "15,31").lines, [
    "In the plan: ACME INC PAYROLL: $2,600.50 on the 15th and the last day",
  ]);
  assert.deepEqual(run("dismiss", String(stream?.id)).lines, ["Dismissed: STREAMCO. It will not be suggested again."]);
  const again = run("suggestions").lines.join("\n");
  assert.doesNotMatch(again, /STREAMCO|HOME LOANS|ACME/);
  assert.match(again, /Nothing new to suggest\./);

  // Things that are not suggestions, and changes that make no sense.
  assert.equal(run("confirm", String(mortgage?.id)).code, 1);
  assert.equal(run("dismiss", "999").code, 1);
  assert.equal(run("confirm", "abc").code, 1);
  close();

  const second = await ledger();
  second.run("suggestions");
  const id = String(second.store.listPlanItems()[0]?.id);
  assert.match(second.run("confirm", id, "lots").lines.join("\n"), /is not an amount/);
  assert.match(second.run("confirm", id, "100", "soon").lines.join("\n"), /is not a day/);
  assert.match(second.run("confirm", id, "100", "45").lines.join("\n"), /schedule is monthly/);
  assert.equal(second.store.listPlanItems().filter((item) => item.state === "confirmed").length, 0);
  second.close();
});

test("an item charged to a card is shown as covered by the card's payment", async () => {
  const { store, run, close } = await ledger();
  add(store, "ACT-blue", [["2026-11-09", "PODCASTCO", "-7.00", "subscriptions"]]);
  assert.equal(run("add", "subscription", "Podcasts", "7", "9", "PODCASTCO").code, 0);
  const text = run().lines.join("\n");
  assert.match(
    text,
    /Podcasts: \$7 on the 9th \(subscription\)\. charged to Example Card Bank \/ Blue Card \(0002\), so it is not counted: the card's payment covers it/,
  );
  assert.match(text, /Still due: \$0\. Paid: \$0\./);
  close();
});

test("a card's payment is set by its number, changed the same way, and matched at once", async () => {
  const { run, store, close } = await ledger();
  assert.deepEqual(run("cards").lines, [
    "  1. Example Card Bank / Blue Card (0002): no payment set",
    "  2. Example Card Bank / Green Card (0003): no payment set",
  ]);
  assert.deepEqual(run("card", "1", "250", "20").lines, ["Example Card Bank / Blue Card (0002): $250 on the 20th"]);
  // The $100 that arrived on Dec 6 already counts.
  const item = store.listPlanItems()[0];
  assert.equal(store.planStatusFor(item?.id ?? 0, "2026-12")?.paidCents, 10_000);
  assert.match(run().lines.join("\n"), /Blue Card \(0002\): \$250 on the 20th \(card-payment\)\. \$100 paid, \$150 still due/);

  // Setting it again changes the one item rather than adding a second.
  assert.deepEqual(run("card", "1", "$300.00", "22").lines, ["Example Card Bank / Blue Card (0002): $300 on the 22nd"]);
  assert.equal(store.listPlanItems().length, 1);
  assert.match(run("cards").lines[0] ?? "", /Blue Card \(0002\): \$300 on the 22nd \(item \d+\)/);

  for (const bad of [["card", "9", "250", "20"], ["card", "1", "0", "20"], ["card", "1", "-5", "20"], ["card", "1", "250"], ["card", "x", "250", "20"]]) {
    assert.equal(run(...bad).code, 1, bad.join(" "));
  }
  assert.equal(store.listPlanItems().length, 1);
  close();
});

test("a card that is not synced goes in by its name and how its payment reads", async () => {
  const { run, store, close } = await ledger();
  const added = run("unsynced", "Store Card", "STORE CARD PAYMENT", "100", "19");
  assert.equal(added.code, 0, added.lines.join("\n"));
  assert.match(added.lines[0] ?? "", /^In the plan as item \d+: Store Card: \$100 on the 19th$/);
  const item = store.listPlanItems()[0];
  assert.deepEqual([item?.kind, item?.accountId, item?.match], ["card-payment", null, "STORE CARD PAYMENT"]);
  assert.match(run("cards").lines.join("\n"), /Store Card \(not synced, reads as "STORE CARD PAYMENT"\): \$100 on the 19th/);
  assert.doesNotMatch(run("suggestions").lines.join("\n"), /arrive on no synced card/);
  // A second one for the same card, or one with nothing to match on, is refused.
  assert.match(run("unsynced", "Store Card", "STORE CARD PAYMENT", "50", "19").lines.join("\n"), /already has a payment/);
  assert.equal(run("unsynced", "Other Card", "", "50", "19").code, 1);
  close();
});

test("items are added, changed, marked, cleared and removed", async () => {
  const { run, store, close } = await ledger();
  const added = run("add", "bill", "Electric", "120", "22", "POWER CO");
  assert.match(added.lines[0] ?? "", /^In the plan as item \d+: Electric: \$120 on the 22nd$/);
  const id = String(store.listPlanItems()[0]?.id);
  assert.equal(run("add", "income", "Pay", "2500", "biweekly:2026-12-04", "ACME INC").code, 0);
  assert.match(run().lines.join("\n"), /Pay: \$2,500 every two weeks from 2026-12-04 \(income\)\. 1 of 2 received/);
  assert.match(run().lines.join("\n"), /Electric: \$120 on the 22nd \(bill\)\. due Dec 22/);
  assert.match(run().lines.join("\n"), /Still due: \$120\. Paid: \$0\./);

  assert.deepEqual(run("set", id, "135.50").lines, ["Changed: Electric: $135.50 on the 22nd. It applies from this month on."]);
  assert.deepEqual(run("set", id, "135.50", "25").lines, ["Changed: Electric: $135.50 on the 25th. It applies from this month on."]);
  assert.deepEqual(run("paid", id).lines, ["Electric: marked paid for 2026-12."]);
  assert.match(run().lines.join("\n"), /Electric: .*marked paid by hand/);
  assert.match(run().lines.join("\n"), /Still due: \$0\. Paid: \$135\.50\./);
  assert.deepEqual(run("skipped", id, "2026-11").lines, ["Electric: marked skipped for 2026-11."]);
  assert.deepEqual(run("clear", id).lines, ["Electric: the mark for 2026-12 is taken back."]);
  assert.equal(store.planStatusFor(Number(id), "2026-12")?.manual, null);
  assert.equal(store.planStatusFor(Number(id), "2026-11")?.manual, "skipped");
  assert.equal(run("paid", id, "December").code, 1);

  assert.deepEqual(run("remove", id).lines, ["Removed: Electric. Earlier months keep what they recorded."]);
  assert.doesNotMatch(run().lines.join("\n"), /Electric/);
  assert.equal(store.planStatusFor(Number(id), "2026-11")?.manual, "skipped");
  for (const bad of [["remove", id], ["set", id, "10"], ["paid", id], ["add", "card-payment", "X", "10", "5"], ["add", "bill", "X", "ten", "5"], ["add", "bill", "X", "10"], ["add", "bill", "", "10", "5"]]) {
    assert.equal(run(...bad).code, 1, bad.join(" "));
  }
  close();
});

test("an empty plan says so and names the cards that need a payment", async () => {
  const { run, close } = await ledger();
  assert.deepEqual(run().lines, [
    "The plan for Dec 2026",
    "  Nothing is confirmed yet. See: finance-plan suggestions",
    "  Still due: $0. Paid: $0.",
    "  No payment set for Example Card Bank / Blue Card (0002). See: finance-plan cards",
    "  No payment set for Example Card Bank / Green Card (0003). See: finance-plan cards",
  ]);
  close();
});

test("with too little history, suggestions say so and still list the cards", async () => {
  const { store, close } = await openNodeLedger(":memory:");
  store.noteAccounts([{ id: "ACT-blue", institution: "Example Card Bank", name: "Blue Card (0002)", currency: "USD" }]);
  store.setAccount("ACT-blue", { role: "card" });
  const result = runPlanCommand(store, [], ["suggestions"], NOW);
  assert.match(result.lines[0] ?? "", /More history is needed/);
  assert.match(result.lines.join("\n"), /finance-plan card 1 <amount> <day>/);
  close();
});

test("the preview is today's alert and records nothing", async () => {
  const { run, store, close } = await ledger();
  run("add", "bill", "Mortgage", "1400", "1", "HOME LOANS");
  run("add", "bill", "Electric", "120", "22", "POWER CO");
  run("add", "income", "Pay", "2500", "biweekly:2026-12-04", "ACME INC");
  const preview = run("preview");
  assert.equal(preview.code, 0);
  assert.equal(preview.lines[0], "0% of cash is spoken for");
  assert.match(preview.lines[1] ?? "", /^\$2,000 free until payday on Fri, Dec 18\. Cash \$2,000 as of Dec 15, due \$0\./);
  assert.equal(preview.lines.at(-1), "Nothing was sent.");
  assert.equal(store.alertDay("2026-12-15"), null);
  close();
});

test("help lists the commands, and an unknown command is refused with them", async () => {
  const { run, close } = await ledger();
  assert.equal(run("help").code, 0);
  assert.match(run("help").lines.join("\n"), /finance-plan card <number> <amount> <day>/);
  const unknown = run("delete-everything");
  assert.equal(unknown.code, 1);
  assert.match(unknown.lines.join("\n"), /is not a finance-plan command/);
  close();
});

test("output cut short ends the command quietly, and other errors are kept", () => {
  const stream = new EventEmitter();
  let exits = 0;
  quietOnClosedPipe(stream, () => {
    exits += 1;
  });

  stream.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
  assert.equal(exits, 1);

  assert.throws(() => stream.emit("error", Object.assign(new Error("disk"), { code: "EIO" })), /disk/);
  assert.equal(exits, 1);
});
