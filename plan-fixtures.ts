// Invented rows, accounts and items shared by the plan's tests. Not used by
// the server.

import type { AccountRecord } from "./ledger-store.js";
import type { PlanItem, PlanTx } from "./plan.js";

export function account(id: string, name: string, role: AccountRecord["role"]): AccountRecord {
  return {
    id,
    institution: "Example Bank",
    name,
    currency: "USD",
    role,
    owedIsNegative: true,
    cashIsAvailable: true,
    earliestSynced: null,
    hasTransactions: true,
    balance: null,
  };
}

export const ACCOUNTS: AccountRecord[] = [
  account("ACT-cash", "Checking (0001)", "cash"),
  account("ACT-blue", "Blue Card (0002)", "card"),
  account("ACT-green", "Green Card (0003)", "card"),
];

let nextId = 1;

// A row. `outCents` is positive for money leaving the account.
export function tx(
  date: string,
  merchant: string,
  outCents: number,
  category: string,
  accountId: string | null = "ACT-cash",
): PlanTx {
  return { id: nextId++, date, merchant, narrative: merchant.toUpperCase(), category, outCents, accountId };
}

export function item(id: number, fields: Partial<PlanItem>): PlanItem {
  return {
    id,
    name: "Item",
    kind: "bill",
    amountCents: 10_000,
    schedule: { type: "monthly", days: [12] },
    match: "",
    state: "confirmed",
    accountId: null,
    basis: null,
    createdAt: "2026-09-01T00:00:00.000Z",
    updatedAt: "2026-09-01T00:00:00.000Z",
    removedAt: null,
    ...fields,
  };
}
