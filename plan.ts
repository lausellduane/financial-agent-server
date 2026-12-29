// The monthly plan: the owner's recurring money in and out. This file holds
// the item's shape and the rules a new or edited item must pass. Storage is in
// ledger-store.ts.

import type { AccountRecord } from "./ledger-store.js";
import { parsePlanSchedule, type PlanSchedule } from "./plan-schedule.js";

export const PLAN_KINDS = ["bill", "subscription", "card-payment", "income"] as const;
export type PlanKind = (typeof PLAN_KINDS)[number];

// suggested: found in the ledger's history, not yet counted by anything.
// confirmed: the owner's. dismissed: a suggestion the owner turned down.
export type PlanState = "suggested" | "confirmed" | "dismissed";

// What a suggestion was based on.
export type PlanBasis = { date: string; amountCents: number }[];

export type PlanItem = {
  id: number;
  name: string;
  kind: PlanKind;
  // The expected amount, always positive.
  amountCents: number;
  schedule: PlanSchedule;
  // The merchant text a transaction must carry to pay this item. For a card
  // that is not synced, how its payment reads where it leaves the cash account.
  match: string;
  state: PlanState;
  // card-payment only: the synced card account, or null for a card that is
  // not synced.
  accountId: string | null;
  basis: PlanBasis | null;
  createdAt: string;
  updatedAt: string;
  // Set when the owner removed it. Kept so earlier months still read.
  removedAt: string | null;
};

// An item as it is stored: everything but what the ledger assigns.
export type PlanItemFields = {
  name: string;
  kind: PlanKind;
  amountCents: number;
  schedule: PlanSchedule;
  match: string;
  accountId: string | null;
};

export type PlanStatus = {
  itemId: number;
  // YYYY-MM
  month: string;
  paidCents: number;
  // The item's expected amount when this was recorded.
  expectedCents: number;
  // The ledger row that paid it, when one transaction did.
  transactionId: number | null;
  paidOn: string | null;
  // Set by the owner. Matching never overwrites it.
  manual: "paid" | "skipped" | null;
  updatedAt: string;
};

export type PlanCheck =
  | { ok: true; fields: PlanItemFields }
  | { ok: false; message: string };

function isKind(value: unknown): value is PlanKind {
  return typeof value === "string" && (PLAN_KINDS as readonly string[]).includes(value);
}

function cardLabel(account: AccountRecord): string {
  return `${account.institution} / ${account.name}`;
}

function sameText(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

// Checks a new item, or an existing item with its changes applied. `items` is
// the plan as stored; pass `editingId` so an item is not compared with itself.
export function checkPlanItem(
  input: unknown,
  context: { accounts: AccountRecord[]; items: PlanItem[]; editingId?: number },
): PlanCheck {
  if (!input || typeof input !== "object") return { ok: false, message: "A plan item is an object." };
  const raw = input as Record<string, unknown>;

  const name = typeof raw.name === "string" ? raw.name.trim() : "";
  if (!name) return { ok: false, message: "A plan item needs a name." };
  if (name.length > 120) return { ok: false, message: "A plan item's name is at most 120 characters." };

  if (!isKind(raw.kind)) {
    return { ok: false, message: `A plan item's kind is one of: ${PLAN_KINDS.join(", ")}.` };
  }
  const kind = raw.kind;

  const amountCents = raw.amountCents;
  if (typeof amountCents !== "number" || !Number.isSafeInteger(amountCents) || amountCents <= 0) {
    return { ok: false, message: "A plan item's amount is a whole number of cents above zero." };
  }

  const schedule = parsePlanSchedule(raw.schedule);
  if (!schedule) {
    return {
      ok: false,
      message:
        "A plan item's schedule is monthly with one or two days from 1 to 31, or biweekly with an anchor date.",
    };
  }

  if (raw.match !== undefined && raw.match !== null && typeof raw.match !== "string") {
    return { ok: false, message: "A plan item's match rule is text." };
  }
  const givenMatch = typeof raw.match === "string" ? raw.match.trim() : "";
  if (givenMatch.length > 120) {
    return { ok: false, message: "A plan item's match rule is at most 120 characters." };
  }

  if (raw.accountId !== undefined && raw.accountId !== null && typeof raw.accountId !== "string") {
    return { ok: false, message: "A plan item's account is an account id." };
  }
  const accountId = typeof raw.accountId === "string" && raw.accountId ? raw.accountId : null;

  if (kind !== "card-payment") {
    if (accountId) return { ok: false, message: "Only a card payment belongs to a card account." };
    return {
      ok: true,
      fields: { name, kind, amountCents, schedule, match: givenMatch || name, accountId: null },
    };
  }

  const cards = context.accounts.filter((account) => account.role === "card");
  const cardList = cards.length
    ? `The card accounts are: ${cards.map((card) => `${cardLabel(card)} (${card.id})`).join("; ")}.`
    : "No account has the role card yet.";
  const others = context.items.filter(
    (item) =>
      item.kind === "card-payment" &&
      item.state === "confirmed" &&
      item.removedAt === null &&
      item.id !== context.editingId,
  );

  if (accountId) {
    const card = cards.find((account) => account.id === accountId);
    if (!card) {
      return {
        ok: false,
        message: `That is not a card account. ${cardList} A card that is not synced can be named instead, with how its payment reads on the cash account.`,
      };
    }
    const existing = others.find((item) => item.accountId === accountId);
    if (existing) {
      return {
        ok: false,
        message: `${cardLabel(card)} already has a payment in the plan ("${existing.name}"). Edit that item instead.`,
      };
    }
    return { ok: true, fields: { name, kind, amountCents, schedule, match: givenMatch, accountId } };
  }

  if (!givenMatch) {
    return {
      ok: false,
      message: `A card payment needs its card. ${cardList} A card that is not synced can be named instead, with how its payment reads on the cash account.`,
    };
  }
  const existing = others.find(
    (item) => item.accountId === null && (sameText(item.match, givenMatch) || sameText(item.name, name)),
  );
  if (existing) {
    return {
      ok: false,
      message: `That card already has a payment in the plan ("${existing.name}"). Edit that item instead.`,
    };
  }
  return { ok: true, fields: { name, kind, amountCents, schedule, match: givenMatch, accountId: null } };
}

// A ledger row as the plan reads it. server.ts builds these from stored rows,
// so the plan's own rules need no column or sign handling.
export type PlanTx = {
  // The ledger row's id.
  id: number;
  // YYYY-MM-DD, or "" when the row has no readable date.
  date: string;
  // The cleaned merchant name, as reports show it.
  merchant: string;
  // The row's text, upper-cased.
  narrative: string;
  // A category, or "unknown".
  category: string;
  // Money leaving the account is positive: a purchase, a bill, a payment sent.
  // Money arriving is negative: pay, a refund, a payment received on a card.
  outCents: number;
  // The synced account the row is on, or null for an uploaded row.
  accountId: string | null;
};

// True when a row carries an item's match rule: the cleaned merchant is the
// rule, or the row's text contains it.
export function rowMatches(tx: PlanTx, match: string): boolean {
  const rule = match.trim().toUpperCase();
  if (!rule) return false;
  if (tx.merchant.trim().toUpperCase() === rule) return true;
  return rule.length >= 3 && tx.narrative.includes(rule);
}
