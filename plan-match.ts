// Which transactions paid which plan items. Pure: it reads rows and items and
// returns what it found. Recording the result is recordPlanMatches' job.

import type { AccountRecord, LedgerStore } from "./ledger-store.js";
import { rowMatches, type PlanItem, type PlanStatus, type PlanTx } from "./plan.js";
import { addDays, addMonths, datesInMonth, monthOf } from "./plan-schedule.js";

// A transaction pays an item when it is dated from this many days before the
// item's day to this many days after.
export const MATCH_DAYS_BEFORE = 7;
export const MATCH_DAYS_AFTER = 10;

// A payment leaving the cash account is the same payment as one arriving on a
// synced card when the amounts are equal and the card's date is within these
// days of the cash date.
const PAIR_DAYS_BEFORE = 2;
const PAIR_DAYS_AFTER = 5;

export type PlanOccurrence = {
  // The day the item falls on.
  date: string;
  // What posted, or null while nothing has paid it.
  paidCents: number | null;
  transactionId: number | null;
  paidOn: string | null;
};

// One item in one month.
export type PlanItemMonth = {
  item: PlanItem;
  month: string;
  // A bill, subscription or income item has one per date in the month. A card
  // payment has one, on its first date.
  occurrences: PlanOccurrence[];
  // Everything paid toward it in the month.
  paidCents: number;
  // The first transaction that paid it, when there is one.
  transactionId: number | null;
  paidOn: string | null;
  manual: "paid" | "skipped" | null;
  // A bill or subscription whose latest charge was made on a synced card: that
  // card's id. It is paid through the card's payment, so it is never due from
  // cash. Null for everything else.
  onCard: string | null;
};

function isOutflow(item: PlanItem): boolean {
  return item.kind !== "income";
}

function roleOf(accounts: AccountRecord[]): (id: string | null) => AccountRecord["role"] {
  const roles = new Map(accounts.map((account) => [account.id, account.role]));
  return (id) => (id ? roles.get(id) ?? null : null);
}

// Card payments leaving a cash account that arrive on no synced card. Each
// arriving payment cancels one leaving payment of the same amount.
export function unpairedCashCardPayments(txs: PlanTx[], accounts: AccountRecord[]): PlanTx[] {
  const role = roleOf(accounts);
  const dated = txs.filter((tx) => tx.date && tx.category === "credit-cards");
  const leaving = dated
    .filter((tx) => role(tx.accountId) === "cash" && tx.outCents > 0)
    .sort((a, b) => a.date.localeCompare(b.date) || a.id - b.id);
  const arriving = dated
    .filter((tx) => role(tx.accountId) === "card" && tx.outCents < 0)
    .sort((a, b) => a.date.localeCompare(b.date) || a.id - b.id);
  const taken = new Set<number>();
  return leaving.filter((sent) => {
    const from = addDays(sent.date, -PAIR_DAYS_BEFORE);
    const to = addDays(sent.date, PAIR_DAYS_AFTER);
    const pair = arriving.find(
      (got) => !taken.has(got.id) && -got.outCents === sent.outCents && got.date >= from && got.date <= to,
    );
    if (!pair) return true;
    taken.add(pair.id);
    return false;
  });
}

// Payments toward a card-payment item in one calendar month.
function cardPayments(item: PlanItem, month: string, txs: PlanTx[], unpaired: PlanTx[]): PlanTx[] {
  const rows = item.accountId
    ? // A synced card: payments arriving on it. A refund arrives too, but in
      // a spending category, so it is not counted.
      txs.filter((tx) => tx.accountId === item.accountId && tx.category === "credit-cards" && tx.outCents < 0)
    : // A card that is not synced: the cash side, less anything that also
      // arrived on a synced card.
      unpaired.filter((tx) => rowMatches(tx, item.match));
  return rows
    .filter((tx) => tx.date && monthOf(tx.date) === month)
    .sort((a, b) => a.date.localeCompare(b.date) || a.id - b.id);
}

// Works out, for each confirmed item and each month asked for, what has paid
// it. One transaction pays one occurrence of one item, the earliest first.
// `taken` holds transactions that already paid something in a month not asked
// for. `status` supplies marks the owner set by hand.
export function matchPlan(input: {
  items: PlanItem[];
  txs: PlanTx[];
  accounts: AccountRecord[];
  months: string[];
  status?: PlanStatus[];
  taken?: number[];
}): PlanItemMonth[] {
  const items = input.items.filter((item) => item.state === "confirmed" && item.removedAt === null);
  const manual = new Map(
    (input.status ?? []).map((status) => [`${status.itemId}:${status.month}`, status.manual]),
  );
  const unpaired = unpairedCashCardPayments(input.txs, input.accounts);
  const role = roleOf(input.accounts);
  // The card a bill or subscription is charged to, read from its latest charge.
  const chargedTo = (item: PlanItem): string | null => {
    if (item.kind !== "bill" && item.kind !== "subscription") return null;
    let latest: PlanTx | null = null;
    for (const tx of input.txs) {
      if (!tx.date || tx.outCents <= 0 || !rowMatches(tx, item.match)) continue;
      if (!latest || tx.date > latest.date || (tx.date === latest.date && tx.id > latest.id)) latest = tx;
    }
    return latest && role(latest.accountId) === "card" ? latest.accountId : null;
  };
  const cardOf = new Map(items.map((item) => [item.id, chargedTo(item)]));
  const used = new Set<number>(input.taken ?? []);
  const result: PlanItemMonth[] = [];
  const pending: { entry: PlanItemMonth; occurrence: PlanOccurrence }[] = [];

  for (const month of input.months) {
    for (const item of items) {
      const dates = datesInMonth(item.schedule, month);
      const entry: PlanItemMonth = {
        item,
        month,
        occurrences: [],
        paidCents: 0,
        transactionId: null,
        paidOn: null,
        manual: manual.get(`${item.id}:${month}`) ?? null,
        onCard: cardOf.get(item.id) ?? null,
      };
      result.push(entry);
      if (item.kind === "card-payment") {
        const date = dates[0];
        if (!date) continue;
        const payments = cardPayments(item, month, input.txs, unpaired);
        const paid = payments.reduce((sum, tx) => sum + Math.abs(tx.outCents), 0);
        const first = payments[0];
        entry.paidCents = paid;
        entry.transactionId = payments.length === 1 && first ? first.id : null;
        entry.paidOn = payments[payments.length - 1]?.date ?? null;
        entry.occurrences.push({
          date,
          paidCents: paid > 0 ? paid : null,
          transactionId: entry.transactionId,
          paidOn: entry.paidOn,
        });
        continue;
      }
      for (const date of dates) {
        const occurrence: PlanOccurrence = { date, paidCents: null, transactionId: null, paidOn: null };
        entry.occurrences.push(occurrence);
        pending.push({ entry, occurrence });
      }
    }
  }

  // Earliest day first, so a transaction goes to the occurrence it is nearest
  // in time, and ties go to the item written first.
  pending.sort(
    (a, b) => a.occurrence.date.localeCompare(b.occurrence.date) || a.entry.item.id - b.entry.item.id,
  );
  const candidates = input.txs
    .filter((tx) => tx.date && tx.outCents !== 0)
    .sort((a, b) => a.date.localeCompare(b.date) || a.id - b.id);
  for (const { entry, occurrence } of pending) {
    const from = addDays(occurrence.date, -MATCH_DAYS_BEFORE);
    const to = addDays(occurrence.date, MATCH_DAYS_AFTER);
    const outflow = isOutflow(entry.item);
    const found = candidates.find(
      (tx) =>
        !used.has(tx.id) &&
        tx.date >= from &&
        tx.date <= to &&
        (outflow ? tx.outCents > 0 : tx.outCents < 0) &&
        rowMatches(tx, entry.item.match),
    );
    if (!found) continue;
    used.add(found.id);
    occurrence.paidCents = Math.abs(found.outCents);
    occurrence.transactionId = found.id;
    occurrence.paidOn = found.date;
    entry.paidCents += occurrence.paidCents;
    if (entry.transactionId === null) {
      entry.transactionId = found.id;
      entry.paidOn = found.date;
    }
  }
  return result;
}

// What is still due from cash for an item in a month: nothing when the owner
// marked it or it is charged to a card, the remainder for a card payment, and
// the expected amount for each unpaid occurrence otherwise. Income is never due.
export function dueOccurrences(entry: PlanItemMonth): { date: string; dueCents: number }[] {
  if (entry.manual || entry.onCard || !isOutflow(entry.item)) return [];
  if (entry.item.kind === "card-payment") {
    const date = entry.occurrences[0]?.date;
    const left = entry.item.amountCents - entry.paidCents;
    return date && left > 0 ? [{ date, dueCents: left }] : [];
  }
  return entry.occurrences
    .filter((occurrence) => occurrence.paidCents === null)
    .map((occurrence) => ({ date: occurrence.date, dueCents: entry.item.amountCents }));
}

// The month's totals: confirmed outflow items still due, and already paid. A
// month marked paid by hand counts its expected amount as paid when no
// transaction did.
export function monthTotals(entries: PlanItemMonth[]): { dueCents: number; paidCents: number } {
  let dueCents = 0;
  let paidCents = 0;
  for (const entry of entries) {
    // An item charged to a card left cash through the card's payment.
    if (!isOutflow(entry.item) || entry.onCard) continue;
    dueCents += dueOccurrences(entry).reduce((sum, due) => sum + due.dueCents, 0);
    paidCents +=
      entry.manual === "paid" && entry.paidCents === 0 ? entry.item.amountCents : entry.paidCents;
  }
  return { dueCents, paidCents };
}

// Runs matching for last month and this one and records what it found. Run
// after each sync and each upload. A month the owner set by hand is left
// alone, and so is last month for any item changed since it ended, so an
// edit or a newly linked card never rewrites an earlier month.
export function recordPlanMatches(
  store: LedgerStore,
  txs: PlanTx[],
  today: string,
  at: string = new Date().toISOString(),
): PlanItemMonth[] {
  const current = monthOf(today);
  const previous = addMonths(current, -1);
  const months = [previous, current];
  const status = months.flatMap((month) => store.planStatus(month));
  const matched = matchPlan({
    items: store.listPlanItems(),
    txs,
    accounts: store.listAccounts(),
    months,
    status,
    taken: store.planTransactionsBefore(previous),
  });
  const stored = new Map(status.map((entry) => [`${entry.itemId}:${entry.month}`, entry]));
  for (const entry of matched) {
    if (entry.month === previous && entry.item.updatedAt.slice(0, 7) >= current) continue;
    const before = stored.get(`${entry.item.id}:${entry.month}`);
    if (before?.manual) continue;
    const same =
      before &&
      before.paidCents === entry.paidCents &&
      before.transactionId === entry.transactionId &&
      before.paidOn === entry.paidOn &&
      before.expectedCents === entry.item.amountCents;
    if (same || (!before && entry.paidCents === 0)) continue;
    store.recordPlanPayment(
      entry.item.id,
      entry.month,
      { paidCents: entry.paidCents, transactionId: entry.transactionId, paidOn: entry.paidOn },
      at,
    );
  }
  return matched;
}
