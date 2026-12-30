// The daily alert's arithmetic and wording. buildAlert is a pure function of
// balances, the plan, transactions and a date: no clock, no network, no
// ledger. Sending is notify.ts's job.

import type { SyncProblem } from "./ledger-store.js";
import type { PlanItem, PlanTx } from "./plan.js";
import { dueOccurrences, type PlanItemMonth } from "./plan-match.js";
import { addDays, addMonths, monthOf, nextDate } from "./plan-schedule.js";

// Where the owner's day starts and ends, until the alert settings say otherwise.
export const DEFAULT_ALERT_ZONE = "America/New_York";
// Numbers older than this are not presented as current.
export const STALE_AFTER_HOURS = 36;
// The notification names this many due items; the figures list them all.
const NAMED_ITEMS = 4;

export type AlertInputs = {
  // Every account with the role cash. `amountCents` is the spendable cash, or
  // null when the bank has given no balance. `balanceDate` is when the bank
  // says that balance was read, which can be days before the last sync.
  cash: { id: string; label: string; amountCents: number | null; balanceDate: string | null }[];
  // Every account with the role card.
  cards: { id: string; label: string }[];
  // The plan for this month and next, from matchPlan. Next month is needed
  // when the next payday falls in it.
  plan: PlanItemMonth[];
  // The ledger's rows, for what was charged to and paid on the cards.
  txs: PlanTx[];
  sync: { lastSuccessAt: string | null; problems: SyncProblem[] };
  // The time the alert is built, for judging how old the numbers are.
  now: string;
  // For dates the reader sees, such as when the numbers are from.
  zone: string;
};

export type AlertDueItem = {
  itemId: number;
  name: string;
  kind: PlanItem["kind"];
  date: string;
  dueCents: number;
  overdue: boolean;
};

export type AlertFigures = {
  today: string;
  cashCents: number;
  // The day the cash was read at the bank, in the owner's zone: the oldest
  // reading when there are several. Null when no balance carries a date.
  cashAsOf: string | null;
  cashAccounts: { id: string; label: string; amountCents: number | null; balanceDate: string | null }[];
  // The next confirmed payday, or null when the plan has none.
  nextPayday: string | null;
  // The last day the alert covers.
  horizonEnd: string;
  dueCents: number;
  dueItems: AlertDueItem[];
  // Null when there is no cash or no confirmed plan to measure against.
  spokenForPct: number | null;
  // Cash less what is due. Negative when cash is short.
  freeCents: number;
  // Null when no card is synced.
  cards: { chargedCents: number; paidCents: number; changeCents: number } | null;
  // Cards in the plan that are not synced, so the card totals leave them out.
  cardsLeftOut: string[];
};

export type Alert = {
  title: string;
  body: string;
  // The same alert with no dollar amount or percentage in it.
  privateTitle: string;
  privateBody: string;
  // Anything that makes the numbers untrustworthy or incomplete. The body
  // starts with it; it is also given apart for the app to show on its own.
  warning: string | null;
  priority: "default" | "high";
  figures: AlertFigures;
};

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

// $1,240 for whole dollars, $1,240.50 otherwise.
export function money(cents: number): string {
  const abs = Math.abs(cents);
  const dollars = Math.floor(abs / 100).toLocaleString("en-US");
  const rest = abs % 100;
  return `${cents < 0 ? "-" : ""}$${dollars}${rest ? `.${String(rest).padStart(2, "0")}` : ""}`;
}

// "Jan 8"
function shortDay(date: string): string {
  return `${MONTHS[Number(date.slice(5, 7)) - 1] ?? ""} ${Number(date.slice(8, 10))}`;
}

// "Fri, Jan 8"
function weekDay(date: string): string {
  const day = new Date(`${date}T00:00:00Z`).getUTCDay();
  return `${WEEKDAYS[day] ?? ""}, ${shortDay(date)}`;
}

function localDay(iso: string, zone: string): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: zone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date(iso));
  const part = (type: string) => parts.find((entry) => entry.type === type)?.value ?? "";
  return `${part("year")}-${part("month")}-${part("day")}`;
}

function list(names: string[]): string {
  if (names.length <= 1) return names.join("");
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1] ?? ""}`;
}

function lastDayOfMonth(month: string): string {
  return addDays(`${addMonths(month, 1)}-01`, -1);
}

export function buildAlert(inputs: AlertInputs, today: string): Alert {
  const month = monthOf(today);
  const confirmed = new Map<number, PlanItem>();
  for (const entry of inputs.plan) {
    if (entry.item.state === "confirmed" && entry.item.removedAt === null) {
      confirmed.set(entry.item.id, entry.item);
    }
  }
  const items = [...confirmed.values()];
  const outflows = items.filter((item) => item.kind !== "income");

  // ---- Cash ----
  const cashCents = inputs.cash.reduce((sum, account) => sum + (account.amountCents ?? 0), 0);
  let cashAsOf: string | null = null;
  for (const account of inputs.cash) {
    if (account.amountCents === null || !account.balanceDate) continue;
    if (Number.isNaN(Date.parse(account.balanceDate))) continue;
    const day = localDay(account.balanceDate, inputs.zone);
    if (cashAsOf === null || day < cashAsOf) cashAsOf = day;
  }

  // ---- The horizon ----
  const paydays = items
    .filter((item) => item.kind === "income")
    .map((item) => nextDate(item.schedule, today))
    .sort();
  const nextPayday = paydays[0] ?? null;
  const horizonEnd = nextPayday ? addDays(nextPayday, -1) : lastDayOfMonth(month);

  // ---- Due ----
  const dueItems: AlertDueItem[] = [];
  for (const entry of inputs.plan) {
    if (!confirmed.has(entry.item.id)) continue;
    for (const due of dueOccurrences(entry)) {
      // Nothing before this month is carried, and nothing after the horizon.
      if (monthOf(due.date) < month || due.date > horizonEnd) continue;
      dueItems.push({
        itemId: entry.item.id,
        name: entry.item.name,
        kind: entry.item.kind,
        date: due.date,
        dueCents: due.dueCents,
        overdue: due.date < today,
      });
    }
  }
  dueItems.sort((a, b) => a.date.localeCompare(b.date) || a.itemId - b.itemId);
  const dueCents = dueItems.reduce((sum, item) => sum + item.dueCents, 0);
  const hasPlan = outflows.length > 0;
  const freeCents = cashCents - dueCents;
  const short = hasPlan && freeCents < 0;
  const spokenForPct = hasPlan && cashCents > 0 ? Math.round((dueCents / cashCents) * 100) : null;

  // ---- Cards this month ----
  const cardIds = new Set(inputs.cards.map((card) => card.id));
  let cards: AlertFigures["cards"] = null;
  if (cardIds.size) {
    let chargedCents = 0;
    let paidCents = 0;
    for (const tx of inputs.txs) {
      if (!tx.accountId || !cardIds.has(tx.accountId) || !tx.date || monthOf(tx.date) !== month) continue;
      if (tx.date > today) continue;
      if (tx.category === "credit-cards") {
        // A payment arriving on the card. A reversed payment takes it back.
        paidCents -= tx.outCents;
      } else if (tx.category !== "transfers") {
        // A purchase, a fee or interest adds; a refund takes away.
        chargedCents += tx.outCents;
      }
    }
    cards = { chargedCents, paidCents, changeCents: chargedCents - paidCents };
  }
  const cardsLeftOut = items
    .filter((item) => item.kind === "card-payment" && item.accountId === null)
    .map((item) => item.name);

  // ---- What cannot be trusted ----
  const trouble: string[] = [];
  const lastSuccess = inputs.sync.lastSuccessAt;
  const ageHours = lastSuccess ? (Date.parse(inputs.now) - Date.parse(lastSuccess)) / 3_600_000 : Infinity;
  const stale = !(ageHours <= STALE_AFTER_HOURS);
  if (stale) {
    trouble.push(
      lastSuccess
        ? `These numbers are from ${shortDay(localDay(lastSuccess, inputs.zone))}: no sync has worked since.`
        : "No sync has worked yet, so there are no current numbers.",
    );
  }
  const signIn = new Set<string>();
  const failed = new Set<string>();
  for (const problem of inputs.sync.problems) {
    if (!problem.institution) continue;
    if (problem.code === "con.auth") signIn.add(problem.institution);
    else if (problem.code.startsWith("con.")) failed.add(problem.institution);
  }
  for (const bank of signIn) failed.delete(bank);
  if (signIn.size) trouble.push(`${list([...signIn])} ${signIn.size > 1 ? "need" : "needs"} you to sign in again on SimpleFIN.`);
  if (failed.size) trouble.push(`The connection to ${list([...failed])} failed, so its numbers may be old.`);
  const noBalance = inputs.cash.filter((account) => account.amountCents === null).map((account) => account.label);
  if (noBalance.length) trouble.push(`No balance for ${list(noBalance)}, so cash is understated.`);
  if (!inputs.cash.length) trouble.push("No account has the role cash, so there is no cash to measure.");
  const untrusted = trouble.length > 0;

  const gaps: string[] = [];
  if (!hasPlan) gaps.push("The plan needs confirming: no bill or payment is confirmed yet.");
  const unplanned = inputs.cards
    .filter((card) => !items.some((item) => item.kind === "card-payment" && item.accountId === card.id))
    .map((card) => card.label);
  if (hasPlan && unplanned.length) {
    gaps.push(
      unplanned.length === 1
        ? `${unplanned[0] ?? ""}'s payment is not in the plan.`
        : `Payments for ${list(unplanned)} are not in the plan.`,
    );
  }
  const warningLines = [...trouble, ...gaps];
  const warning = warningLines.length ? warningLines.join(" ") : null;

  // ---- Wording ----
  const until = nextPayday ? `payday on ${weekDay(nextPayday)}` : `${weekDay(horizonEnd)}, the end of the month`;
  // The cash with the day the bank read it, so an old figure is not taken for today's.
  const cashText = `${money(cashCents)}${cashAsOf ? ` as of ${shortDay(cashAsOf)}` : ""}`;
  let title: string;
  let lead: string;
  if (!hasPlan) {
    title = `Cash ${money(cashCents)}. Plan not confirmed`;
    lead = `Cash is ${cashText}.`;
  } else if (short) {
    title = `${money(-freeCents)} short before ${nextPayday ? "payday" : "month end"}`;
    lead = `Cash ${cashText} does not cover ${money(dueCents)} due before ${until}.`;
  } else if (spokenForPct === null) {
    title = `Cash ${money(cashCents)}, due ${money(dueCents)}`;
    lead = `Cash is ${cashText} and ${money(dueCents)} is due before ${until}.`;
  } else {
    title = `${spokenForPct}% of cash is spoken for`;
    lead = `${money(freeCents)} free until ${until}. Cash ${cashText}, due ${money(dueCents)}.`;
  }
  if (stale && lastSuccess) title = `Numbers are from ${shortDay(localDay(lastSuccess, inputs.zone))}`;
  else if (stale) title = "No current numbers";
  else if (signIn.size) title = `${list([...signIn])}: sign in again`;

  const lines: string[] = [];
  if (trouble.length) lines.push(trouble.join(" "));
  lines.push(lead);
  if (!nextPayday && hasPlan) lines.push("No payday is set, so this runs to the end of the month.");
  if (dueItems.length) {
    const named = dueItems
      .slice(0, NAMED_ITEMS)
      .map((item) => `${item.name} ${money(item.dueCents)} (${shortDay(item.date)}${item.overdue ? ", overdue" : ""})`);
    const more = dueItems.length - named.length;
    lines.push(`Due: ${named.join(", ")}${more > 0 ? `, and ${more} more` : ""}.`);
  } else if (hasPlan) {
    lines.push("Nothing in the plan is due before then.");
  }
  if (cards) {
    const change = cards.changeCents;
    const direction = change > 0 ? `Up ${money(change)}` : change < 0 ? `Down ${money(-change)}` : "No change";
    lines.push(
      `Cards this month: charged ${money(cards.chargedCents)}, paid ${money(cards.paidCents)}. ${direction}.`,
    );
    if (cardsLeftOut.length) lines.push(`Not counted: ${list(cardsLeftOut)} (not synced).`);
  } else {
    lines.push("No card is synced, so there is no charged and paid total.");
  }
  if (gaps.length) lines.push(gaps.join(" "));

  // ---- The same, with no amounts ----
  let privateTitle: string;
  if (untrusted) privateTitle = "Today's numbers need a look";
  else if (!hasPlan) privateTitle = "The plan needs confirming";
  else if (short) privateTitle = "Cash is short before payday";
  else privateTitle = "Cash covers what is due";
  const privateLines: string[] = [];
  if (stale) privateLines.push("The numbers are not current.");
  if (signIn.size) privateLines.push("A bank needs you to sign in again.");
  if (dueItems.some((item) => item.overdue)) privateLines.push("Something in the plan is overdue.");
  privateLines.push("Open the app for today's figures.");

  return {
    title,
    body: lines.join("\n"),
    privateTitle,
    privateBody: privateLines.join(" "),
    warning,
    priority: short || untrusted ? "high" : "default",
    figures: {
      today,
      cashCents,
      cashAsOf,
      cashAccounts: inputs.cash,
      nextPayday,
      horizonEnd,
      dueCents,
      dueItems,
      spokenForPct,
      freeCents,
      cards,
      cardsLeftOut,
    },
  };
}
