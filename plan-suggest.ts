// Suggested plan items, worked out from the ledger's own history by fixed
// rules. Nothing here calls the model, and nothing is counted until the owner
// confirms it.

import type { AccountRecord } from "./ledger-store.js";
import { isSpendingCategory } from "./monthly-spend.js";
import { rowMatches, type PlanBasis, type PlanItem, type PlanKind, type PlanTx } from "./plan.js";
import { unpairedCashCardPayments } from "./plan-match.js";
import { addMonths, monthOf, type PlanSchedule } from "./plan-schedule.js";

// Amounts within this share of each other count as the same bill.
const AMOUNT_SPREAD = 0.2;
// A month counts as full when the ledger's first row is on or before this day
// of it. A statement rarely has a row on the 1st itself.
const FULL_MONTH_START_DAY = 3;

export type PlanSuggestion = {
  kind: Exclude<PlanKind, "card-payment">;
  name: string;
  // The cleaned merchant a transaction must carry.
  match: string;
  amountCents: number;
  schedule: PlanSchedule;
  // The rows it came from.
  basis: PlanBasis;
};

export type CardNeedingPayment = { accountId: string; label: string };

// A card the ledger only sees from the cash side.
export type UnsyncedCard = { match: string; basis: PlanBasis };

export type PlanSuggestions = {
  enoughHistory: boolean;
  // Set when there is too little history to suggest from.
  message: string | null;
  // The full months looked at, oldest first.
  months: string[];
  suggestions: PlanSuggestion[];
  // Card payments are never guessed: these need an amount from the owner.
  cardsNeedingPayment: CardNeedingPayment[];
  unsyncedCards: UnsyncedCard[];
};

export type Dismissed = { kind: string; merchant: string };

function key(text: string): string {
  return text.trim().toUpperCase();
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  const high = sorted[middle] ?? 0;
  if (sorted.length % 2) return high;
  return Math.round(((sorted[middle - 1] ?? high) + high) / 2);
}

function similar(amounts: number[]): boolean {
  const low = Math.min(...amounts);
  const high = Math.max(...amounts);
  return low > 0 && high <= low * (1 + AMOUNT_SPREAD);
}

function dayOf(date: string): number {
  return Number(date.slice(8, 10));
}

function isLastDay(date: string): boolean {
  const next = new Date(`${date}T00:00:00Z`);
  next.setUTCDate(next.getUTCDate() + 1);
  return next.getUTCDate() === 1;
}

// The usual day among dates: 31 (the month's last day) when every one of them
// was a last day, otherwise the median day.
function usualDay(dates: string[]): number {
  if (dates.every(isLastDay)) return 31;
  return median(dates.map(dayOf));
}

function groupBy<T>(rows: T[], keyOf: (row: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const group = groups.get(keyOf(row));
    if (group) group.push(row);
    else groups.set(keyOf(row), [row]);
  }
  return groups;
}

function basisOf(rows: PlanTx[]): PlanBasis {
  return rows.map((row) => ({ date: row.date, amountCents: Math.abs(row.outCents) }));
}

function byDate(a: PlanTx, b: PlanTx): number {
  return a.date.localeCompare(b.date) || a.id - b.id;
}

// A charge once a month from one merchant, in at least two of the months, for
// about the same amount.
// A charge made on a card is left out: it is paid through the card's payment,
// which is its own plan item, so suggesting it would count it twice.
function billSuggestions(rows: PlanTx[], cardIds: Set<string>): PlanSuggestion[] {
  const spending = rows.filter(
    (row) =>
      row.outCents > 0 &&
      row.category !== "unknown" &&
      isSpendingCategory(row.category) &&
      !(row.accountId && cardIds.has(row.accountId)),
  );
  const out: PlanSuggestion[] = [];
  for (const group of groupBy(spending, (row) => key(row.merchant)).values()) {
    const perMonth = groupBy(group, (row) => monthOf(row.date));
    if (perMonth.size < 2) continue;
    // More than one charge in a month is shopping, not a bill.
    if ([...perMonth.values()].some((month) => month.length > 1)) continue;
    const amounts = group.map((row) => row.outCents);
    if (!similar(amounts)) continue;
    const sorted = [...group].sort(byDate);
    const latest = sorted[sorted.length - 1];
    if (!latest) continue;
    const kind =
      latest.category === "subscriptions" || latest.category === "cloud/software" ? "subscription" : "bill";
    out.push({
      kind,
      name: latest.merchant,
      match: latest.merchant,
      amountCents: median(amounts),
      schedule: { type: "monthly", days: [usualDay(sorted.map((row) => row.date))] },
      basis: basisOf(sorted),
    });
  }
  return out;
}

// Pay from one source in at least two of the months, for about the same
// amount: every two weeks, or on one or two days of the month.
function incomeSuggestions(rows: PlanTx[]): PlanSuggestion[] {
  const income = rows.filter((row) => row.category === "income" && row.outCents < 0);
  const out: PlanSuggestion[] = [];
  for (const group of groupBy(income, (row) => key(row.merchant)).values()) {
    const sorted = [...group].sort(byDate);
    const latest = sorted[sorted.length - 1];
    const perMonth = groupBy(sorted, (row) => monthOf(row.date));
    if (!latest || perMonth.size < 2) continue;
    const amounts = sorted.map((row) => -row.outCents);
    if (!similar(amounts)) continue;

    let schedule: PlanSchedule;
    const gaps = sorted.slice(1).map((row, index) => {
      const earlier = sorted[index];
      return earlier ? Math.round((Date.parse(row.date) - Date.parse(earlier.date)) / 86_400_000) : 0;
    });
    const counts = [...perMonth.values()].map((month) => month.length);
    if (gaps.length >= 2 && gaps.every((gap) => gap >= 13 && gap <= 15)) {
      schedule = { type: "biweekly", anchor: latest.date };
    } else if (counts.every((count) => count === 2)) {
      const firsts = [...perMonth.values()].flatMap((month) => month[0]?.date ?? []);
      const seconds = [...perMonth.values()].flatMap((month) => month[1]?.date ?? []);
      schedule = { type: "monthly", days: [usualDay(firsts), usualDay(seconds)] };
    } else if (counts.every((count) => count === 1)) {
      schedule = { type: "monthly", days: [usualDay(sorted.map((row) => row.date))] };
    } else {
      // No pattern these schedules can hold.
      continue;
    }
    out.push({
      kind: "income",
      name: latest.merchant,
      match: latest.merchant,
      amountCents: median(amounts),
      schedule,
      basis: basisOf(sorted),
    });
  }
  return out;
}

export function suggestPlan(input: {
  txs: PlanTx[];
  // YYYY-MM-DD
  today: string;
  accounts: AccountRecord[];
  // The plan as stored, so nothing already in it is suggested again.
  items: PlanItem[];
  dismissed: Dismissed[];
}): PlanSuggestions {
  const live = input.items.filter((item) => item.removedAt === null && item.state !== "dismissed");
  const confirmed = live.filter((item) => item.state === "confirmed");
  const cardsNeedingPayment = input.accounts
    .filter((account) => account.role === "card")
    .filter((card) => !confirmed.some((item) => item.kind === "card-payment" && item.accountId === card.id))
    .map((card) => ({ accountId: card.id, label: [card.institution, card.name].filter(Boolean).join(" / ") }));

  const current = monthOf(input.today);
  const lastThree = [addMonths(current, -3), addMonths(current, -2), addMonths(current, -1)];
  const dated = input.txs.filter((tx) => tx.date);
  const earliest = dated.reduce<string | null>(
    (first, tx) => (first === null || tx.date < first ? tx.date : first),
    null,
  );
  const months = lastThree.filter(
    (month) => earliest !== null && earliest <= `${month}-${String(FULL_MONTH_START_DAY).padStart(2, "0")}`,
  );
  if (months.length < 2) {
    return {
      enoughHistory: false,
      message: "More history is needed: suggestions start once the ledger holds two full months.",
      months,
      suggestions: [],
      cardsNeedingPayment,
      unsyncedCards: [],
    };
  }

  const inMonths = dated.filter((tx) => months.includes(monthOf(tx.date)));
  const dismissedSpending = new Set(
    input.dismissed.filter((entry) => entry.kind !== "income" && entry.kind !== "card-payment").map((entry) => key(entry.merchant)),
  );
  const dismissedIncome = new Set(
    input.dismissed.filter((entry) => entry.kind === "income").map((entry) => key(entry.merchant)),
  );
  const dismissedCards = new Set(
    input.dismissed.filter((entry) => entry.kind === "card-payment").map((entry) => key(entry.merchant)),
  );
  const planned = new Set(live.map((item) => key(item.match)));

  const cardIds = new Set(input.accounts.filter((account) => account.role === "card").map((account) => account.id));
  const suggestions = [...billSuggestions(inMonths, cardIds), ...incomeSuggestions(inMonths)]
    .filter((suggestion) => !planned.has(key(suggestion.match)))
    .filter((suggestion) =>
      suggestion.kind === "income"
        ? !dismissedIncome.has(key(suggestion.match))
        : !dismissedSpending.has(key(suggestion.match)),
    )
    .sort((a, b) => a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name));

  // Pairing looks at every row, so a payment sent on the 30th and received on
  // the 2nd is still seen as arriving.
  const unpaired = unpairedCashCardPayments(dated, input.accounts).filter((tx) =>
    months.includes(monthOf(tx.date)),
  );
  const unsyncedCards: UnsyncedCard[] = [];
  for (const group of groupBy(unpaired, (row) => key(row.merchant)).values()) {
    const sorted = [...group].sort(byDate);
    const latest = sorted[sorted.length - 1];
    if (!latest || new Set(sorted.map((row) => monthOf(row.date))).size < 2) continue;
    if (dismissedCards.has(key(latest.merchant))) continue;
    // Already in the plan when a card payment's rule reads these rows.
    if (confirmed.some((item) => item.kind === "card-payment" && item.accountId === null && rowMatches(latest, item.match))) continue;
    unsyncedCards.push({ match: latest.merchant, basis: basisOf(sorted) });
  }
  unsyncedCards.sort((a, b) => a.match.localeCompare(b.match));

  return { enoughHistory: true, message: null, months, suggestions, cardsNeedingPayment, unsyncedCards };
}
