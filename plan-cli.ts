// The `finance-plan` command: the plan, from the server's own shell, for as
// long as the app has no plan screen. scripts/plan.ts opens the ledger and
// calls runPlanCommand. Unlike finance-accounts it shows amounts: the plan is
// amounts. It sends nothing and calls no model.

import { money } from "./alert.js";
import { buildAlertFor, readAlertSettings } from "./alert-run.js";
import type { LedgerStore } from "./ledger-store.js";
import { checkPlanItem, type PlanItem, type PlanTx } from "./plan.js";
import { dueOccurrences, matchPlan, monthTotals, recordPlanMatches } from "./plan-match.js";
import { refreshSuggestions } from "./plan-routes.js";
import { addMonths, isIsoMonth, monthOf, todayIn, type PlanSchedule } from "./plan-schedule.js";
import { parseAmountCents } from "./statement.js";
import { accountLabel } from "./sync.js";

export const PLAN_HELP = `finance-plan                                   this month's plan
finance-plan suggestions                       what the ledger suggests, and the cards that need a payment
finance-plan confirm <id> [amount] [when]      put a suggestion in the plan, as is or with changes
finance-plan dismiss <id>                      turn a suggestion down for good
finance-plan cards                             the card accounts, numbered, with their payments
finance-plan card <number> <amount> <day>      set a synced card's monthly payment
finance-plan unsynced "<name>" "<reads as>" <amount> <day>
                                               a card that is not synced: its name, and how its
                                               payment reads where it leaves the cash account
finance-plan add <bill|subscription|income> "<name>" <amount> <when> ["<match>"]
finance-plan set <id> <amount> [when]          change an item's amount, and when it falls
finance-plan remove <id>                       take an item out of the plan
finance-plan paid <id> [YYYY-MM]               mark a month paid by hand (this month unless given)
finance-plan skipped <id> [YYYY-MM]            mark a month skipped
finance-plan clear <id> [YYYY-MM]              take a mark back
finance-plan preview                           today's alert, as it would be sent. Sends nothing

<amount> is dollars: 250, 250.00 or 1,250.40
<when>   is a day of the month (15), two days (15,31; 31 is the last day), or biweekly:2026-12-04`;

export type PlanCommandResult = { code: number; lines: string[] };

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function shortDay(date: string): string {
  return `${MONTHS[Number(date.slice(5, 7)) - 1] ?? ""} ${Number(date.slice(8, 10))}`;
}

function ordinal(day: number): string {
  if (day === 31) return "last day";
  const tail = day % 10;
  const teen = day % 100 >= 11 && day % 100 <= 13;
  return `${day}${teen ? "th" : tail === 1 ? "st" : tail === 2 ? "nd" : tail === 3 ? "rd" : "th"}`;
}

function describeSchedule(schedule: PlanSchedule): string {
  if (schedule.type === "biweekly") return `every two weeks from ${schedule.anchor}`;
  return `on the ${schedule.days.map(ordinal).join(" and the ")}`;
}

function parseAmount(text: string | undefined): number | null {
  if (!text || !/^\$?[\d,]+(\.\d{1,2})?$/.test(text.trim())) return null;
  const cents = parseAmountCents(text);
  return cents > 0 ? cents : null;
}

// "15", "15,31" or "biweekly:2026-12-04". Checked properly by checkPlanItem.
function parseWhen(text: string | undefined): unknown {
  if (!text) return null;
  const biweekly = /^biweekly:(\d{4}-\d{2}-\d{2})$/i.exec(text.trim());
  if (biweekly) return { type: "biweekly", anchor: biweekly[1] };
  if (!/^\d{1,2}(,\d{1,2})?$/.test(text.trim())) return null;
  return { type: "monthly", days: text.split(",").map((day) => Number(day)) };
}

function fieldsOf(item: PlanItem) {
  return {
    name: item.name,
    kind: item.kind,
    amountCents: item.amountCents,
    schedule: item.schedule as unknown,
    match: item.match,
    accountId: item.accountId,
  };
}

export function runPlanCommand(
  store: LedgerStore,
  txs: PlanTx[],
  args: string[],
  now: Date = new Date(),
): PlanCommandResult {
  const lines: string[] = [];
  const say = (line = "") => lines.push(line);
  const ok = (): PlanCommandResult => ({ code: 0, lines });
  const refuse = (message: string): PlanCommandResult => ({ code: 1, lines: [...lines, message] });

  const zone = readAlertSettings(store).zone;
  const today = todayIn(zone, now);
  const month = monthOf(today);
  const accounts = store.listAccounts();
  const cards = accounts.filter((account) => account.role === "card");
  const context = (editingId?: number) => ({
    accounts,
    items: store.listPlanItems(),
    ...(editingId === undefined ? {} : { editingId }),
  });
  const rematch = () => recordPlanMatches(store, txs, today, now.toISOString());
  const confirmedItem = (text: string | undefined): PlanItem | null => {
    const item = /^\d+$/.test(text ?? "") ? store.planItem(Number(text)) : null;
    return item && !item.removedAt && item.state === "confirmed" ? item : null;
  };
  const describe = (item: PlanItem) => `${item.name}: ${money(item.amountCents)} ${describeSchedule(item.schedule)}`;

  const [command, ...rest] = args;

  if (command === undefined || command === "show") {
    const entries = matchPlan({
      items: store.listPlanItems(),
      txs,
      accounts,
      months: [month],
      status: store.planStatus(month),
      taken: store.planTransactionsBefore(addMonths(month, -1)),
    });
    say(`The plan for ${MONTHS[Number(month.slice(5, 7)) - 1] ?? ""} ${month.slice(0, 4)}`);
    if (!entries.length) say('  Nothing is confirmed yet. See: finance-plan suggestions');
    for (const entry of entries) {
      const item = entry.item;
      const due = dueOccurrences(entry).reduce((sum, one) => sum + one.dueCents, 0);
      let state: string;
      const card = entry.onCard ? accounts.find((account) => account.id === entry.onCard) : undefined;
      if (entry.manual) state = `marked ${entry.manual} by hand`;
      else if (entry.onCard) {
        state = `charged to ${card ? accountLabel(card) : "a card"}, so it is not counted: the card's payment covers it`;
      } else if (item.kind === "income") {
        const got = entry.occurrences.filter((one) => one.paidCents !== null).length;
        state = `${got} of ${entry.occurrences.length} received`;
      } else if (due === 0) state = `paid ${money(entry.paidCents)}${entry.paidOn ? ` on ${shortDay(entry.paidOn)}` : ""}`;
      else if (entry.paidCents > 0) state = `${money(entry.paidCents)} paid, ${money(due)} still due`;
      else state = `due ${entry.occurrences.map((one) => shortDay(one.date)).join(", ")}`;
      const kind = item.kind === "card-payment" && item.accountId === null ? "card-payment, not synced" : item.kind;
      say(`  ${String(item.id).padStart(3)}. ${describe(item)} (${kind}). ${state}`);
    }
    const totals = monthTotals(entries);
    say(`  Still due: ${money(totals.dueCents)}. Paid: ${money(totals.paidCents)}.`);
    const missing = cards.filter(
      (card) => !entries.some((entry) => entry.item.kind === "card-payment" && entry.item.accountId === card.id),
    );
    for (const card of missing) say(`  No payment set for ${accountLabel(card)}. See: finance-plan cards`);
    return ok();
  }

  if (command === "suggestions") {
    const { found, suggestions } = refreshSuggestions(store, txs, today);
    if (!found.enoughHistory) say(found.message ?? "More history is needed.");
    else {
      say(`From ${found.months.join(", ")}:`);
      if (!suggestions.length) say("  Nothing new to suggest.");
      for (const item of suggestions) {
        say(`  ${String(item.id).padStart(3)}. ${describe(item)} (${item.kind})`);
        const seen = (item.basis ?? []).map((row) => `${shortDay(row.date)} ${money(row.amountCents)}`).join(", ");
        say(`       seen: ${seen}`);
      }
      if (suggestions.length) say("  To accept one: finance-plan confirm <id>    To turn one down: finance-plan dismiss <id>");
    }
    if (found.cardsNeedingPayment.length) {
      say();
      say("Cards with no payment in the plan (amounts are never guessed):");
      for (const card of found.cardsNeedingPayment) {
        const number = cards.findIndex((one) => one.id === card.accountId) + 1;
        say(`  ${number}. ${card.label}    finance-plan card ${number} <amount> <day>`);
      }
    }
    if (found.unsyncedCards.length) {
      say();
      say("Card payments leaving cash that arrive on no synced card:");
      for (const card of found.unsyncedCards) {
        const seen = card.basis.map((row) => `${shortDay(row.date)} ${money(row.amountCents)}`).join(", ");
        say(`  reads as "${card.match}"  (seen: ${seen})`);
        say(`       finance-plan unsynced "<the card's name>" "${card.match}" <amount> <day>`);
      }
    }
    return ok();
  }

  if (command === "confirm" || command === "dismiss") {
    const item = /^\d+$/.test(rest[0] ?? "") ? store.planItem(Number(rest[0])) : null;
    if (!item || item.removedAt || item.state !== "suggested") {
      return refuse(`There is no suggestion ${rest[0] ?? ""}. Run "finance-plan suggestions" to see the ids.`);
    }
    if (command === "dismiss") {
      store.dismissPlanMerchant(item.kind, item.match);
      store.updatePlanItem(item.id, { ...fieldsOf(item), schedule: item.schedule }, { state: "dismissed", at: now.toISOString() });
      say(`Dismissed: ${item.name}. It will not be suggested again.`);
      return ok();
    }
    const changes: Record<string, unknown> = {};
    if (rest[1] !== undefined) {
      const amount = parseAmount(rest[1]);
      if (amount === null) return refuse(`"${rest[1]}" is not an amount. Write dollars, such as 120 or 120.50.`);
      changes.amountCents = amount;
    }
    if (rest[2] !== undefined) {
      const when = parseWhen(rest[2]);
      if (!when) return refuse(`"${rest[2]}" is not a day. Write 15, or 15,31, or biweekly:2026-12-04.`);
      changes.schedule = when;
    }
    const checked = checkPlanItem({ ...fieldsOf(item), ...changes }, context(item.id));
    if (!checked.ok) return refuse(checked.message);
    const saved = store.updatePlanItem(item.id, checked.fields, { state: "confirmed", at: now.toISOString() });
    rematch();
    say(`In the plan: ${saved ? describe(saved) : item.name}`);
    return ok();
  }

  if (command === "cards") {
    if (!cards.length) say("No account has the role card. See: finance-accounts");
    cards.forEach((card, index) => {
      const item = store
        .listPlanItems()
        .find((one) => one.kind === "card-payment" && one.state === "confirmed" && one.accountId === card.id);
      say(
        `  ${index + 1}. ${accountLabel(card)}: ${
          item ? `${money(item.amountCents)} ${describeSchedule(item.schedule)} (item ${item.id})` : "no payment set"
        }`,
      );
    });
    for (const item of store.listPlanItems()) {
      if (item.kind === "card-payment" && item.state === "confirmed" && item.accountId === null) {
        say(`  -  ${item.name} (not synced, reads as "${item.match}"): ${money(item.amountCents)} ${describeSchedule(item.schedule)} (item ${item.id})`);
      }
    }
    return ok();
  }

  if (command === "card") {
    const card = /^\d+$/.test(rest[0] ?? "") ? cards[Number(rest[0]) - 1] : undefined;
    if (!card) return refuse(`There is no card number ${rest[0] ?? ""}. Run "finance-plan cards" to see the numbers.`);
    const amount = parseAmount(rest[1]);
    if (amount === null) return refuse("Give the monthly payment in dollars, such as 250.");
    const when = parseWhen(rest[2]);
    if (!when) return refuse("Give the day of the month the payment is made, such as 20.");
    const existing = store
      .listPlanItems()
      .find((one) => one.kind === "card-payment" && one.state === "confirmed" && one.accountId === card.id);
    const input = {
      name: existing?.name ?? card.name,
      kind: "card-payment",
      amountCents: amount,
      schedule: when,
      match: existing?.match ?? "",
      accountId: card.id,
    };
    const checked = checkPlanItem(input, context(existing?.id));
    if (!checked.ok) return refuse(checked.message);
    const saved = existing
      ? store.updatePlanItem(existing.id, checked.fields, { at: now.toISOString() })
      : store.addPlanItem(checked.fields, { at: now.toISOString() });
    rematch();
    say(`${accountLabel(card)}: ${saved ? `${money(saved.amountCents)} ${describeSchedule(saved.schedule)}` : ""}`);
    return ok();
  }

  if (command === "unsynced" || command === "add") {
    const kind = command === "unsynced" ? "card-payment" : rest[0];
    const [name, third, fourth, fifth] = command === "unsynced" ? rest : rest.slice(1);
    // unsynced: name, reads-as, amount, day.   add: name, amount, when, [match].
    const match = command === "unsynced" ? third : fifth;
    const amount = parseAmount(command === "unsynced" ? fourth : third);
    const when = parseWhen(command === "unsynced" ? fifth : fourth);
    if (command === "add" && kind !== "bill" && kind !== "subscription" && kind !== "income") {
      return refuse('The kind is bill, subscription or income. For a card: "finance-plan card" or "finance-plan unsynced".');
    }
    if (command === "unsynced" && !match?.trim()) {
      return refuse('Say how the payment reads where it leaves the cash account: finance-plan unsynced "<name>" "<reads as>" <amount> <day>');
    }
    if (amount === null) return refuse("Give the amount in dollars, such as 120 or 120.50.");
    if (!when) return refuse("Say when it falls: 15, or 15,31, or biweekly:2026-12-04.");
    const checked = checkPlanItem(
      { name, kind, amountCents: amount, schedule: when, ...(match?.trim() ? { match } : {}) },
      context(),
    );
    if (!checked.ok) return refuse(checked.message);
    const saved = store.addPlanItem(checked.fields, { at: now.toISOString() });
    rematch();
    say(`In the plan as item ${saved.id}: ${describe(saved)}`);
    return ok();
  }

  if (command === "set") {
    const item = confirmedItem(rest[0]);
    if (!item) return refuse(`There is no plan item ${rest[0] ?? ""}. Run "finance-plan" to see the ids.`);
    const amount = parseAmount(rest[1]);
    if (amount === null) return refuse("Give the new amount in dollars, such as 300.");
    const changes: Record<string, unknown> = { amountCents: amount };
    if (rest[2] !== undefined) {
      const when = parseWhen(rest[2]);
      if (!when) return refuse(`"${rest[2]}" is not a day. Write 15, or 15,31, or biweekly:2026-12-04.`);
      changes.schedule = when;
    }
    const checked = checkPlanItem({ ...fieldsOf(item), ...changes }, context(item.id));
    if (!checked.ok) return refuse(checked.message);
    const saved = store.updatePlanItem(item.id, checked.fields, { at: now.toISOString() });
    rematch();
    say(`Changed: ${saved ? describe(saved) : item.name}. It applies from this month on.`);
    return ok();
  }

  if (command === "remove") {
    const item = confirmedItem(rest[0]);
    if (!item) return refuse(`There is no plan item ${rest[0] ?? ""}. Run "finance-plan" to see the ids.`);
    store.removePlanItem(item.id, now.toISOString());
    say(`Removed: ${item.name}. Earlier months keep what they recorded.`);
    return ok();
  }

  if (command === "paid" || command === "skipped" || command === "clear") {
    const item = confirmedItem(rest[0]);
    if (!item) return refuse(`There is no plan item ${rest[0] ?? ""}. Run "finance-plan" to see the ids.`);
    const which = rest[1] ?? month;
    if (!isIsoMonth(which)) return refuse("The month is written YYYY-MM, such as 2026-12.");
    store.setPlanManual(item.id, which, command === "clear" ? null : command, now.toISOString());
    if (command === "clear") rematch();
    say(command === "clear" ? `${item.name}: the mark for ${which} is taken back.` : `${item.name}: marked ${command} for ${which}.`);
    return ok();
  }

  if (command === "preview") {
    const alert = buildAlertFor(store, txs, now, zone);
    say(alert.title);
    for (const line of alert.body.split("\n")) say(line);
    say();
    say("Nothing was sent.");
    return ok();
  }

  if (command === "help" || command === "--help" || command === "-h") {
    for (const line of PLAN_HELP.split("\n")) say(line);
    return ok();
  }

  return refuse(`"${command}" is not a finance-plan command.\n\n${PLAN_HELP}`);
}

// Output that is cut short (`finance-plan | head`) closes the pipe while lines
// are still being written. Node reports that as an EPIPE error on the stream;
// unhandled, it ends the command with a stack trace. Any other error is kept.
export const quietOnClosedPipe = (
  stream: { on(event: "error", listener: (error: NodeJS.ErrnoException) => void): unknown },
  exit: () => void,
): void => {
  stream.on("error", (error) => {
    if (error.code === "EPIPE") return exit();
    throw error;
  });
};
