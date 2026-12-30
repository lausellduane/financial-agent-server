// The plan and alert routes. They sit under /api, so the Access check in
// server.ts covers every one of them.

import type { Express, Request, Response } from "express";
import {
  TEST_NOTIFICATION,
  buildAlertFor,
  isAlertTime,
  readAlertSettings,
  saveAlertSettings,
  type AlertSettings,
} from "./alert-run.js";
import type { LedgerStore } from "./ledger-store.js";
import { publish, readNtfyConfig, type NtfyConfig, type Notification, type PublishResult } from "./notify.js";
import { checkPlanItem, type PlanItem, type PlanTx } from "./plan.js";
import { dueOccurrences, matchPlan, monthTotals, recordPlanMatches, type PlanItemMonth } from "./plan-match.js";
import { addMonths, isIsoMonth, isTimeZone, monthOf, todayIn } from "./plan-schedule.js";
import { suggestPlan, type PlanSuggestions } from "./plan-suggest.js";

export type PlanRouteDeps = {
  store: () => Promise<LedgerStore>;
  // The ledger's rows as the plan reads them.
  txs: () => Promise<PlanTx[]>;
  now?: () => Date;
};

// Tests set this to stand in for ntfy, so no test publishes anything.
let testPublish: ((config: NtfyConfig, note: Notification) => Promise<PublishResult>) | null = null;

export function setNtfyPublishForTests(fn: typeof testPublish): void {
  testPublish = fn;
}

// Tests set this so "today" does not move under them.
let testNow: (() => Date) | null = null;

export function setPlanClockForTests(fn: (() => Date) | null): void {
  testNow = fn;
}

export function publishNotification(config: NtfyConfig, note: Notification): Promise<PublishResult> {
  return testPublish ? testPublish(config, note) : publish(config, note);
}

function itemId(req: Request): number | null {
  const id = Number(req.params.id);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

function fieldsOf(item: PlanItem) {
  return {
    name: item.name,
    kind: item.kind,
    amountCents: item.amountCents,
    schedule: item.schedule,
    match: item.match,
    accountId: item.accountId,
  };
}

// A plan item with its month, as the app shows it.
function itemView(entry: PlanItemMonth, txs: Map<number, PlanTx>) {
  const due = dueOccurrences(entry);
  const dueCents = due.reduce((sum, one) => sum + one.dueCents, 0);
  const paying = entry.transactionId === null ? undefined : txs.get(entry.transactionId);
  let status: "paid" | "skipped" | "part-paid" | "due" | "received" | "expected" | "on-card";
  if (entry.manual) status = entry.manual;
  else if (entry.onCard) status = "on-card";
  else if (entry.item.kind === "income") status = entry.occurrences.every((one) => one.paidCents !== null) ? "received" : "expected";
  else if (dueCents === 0) status = "paid";
  else status = entry.paidCents > 0 ? "part-paid" : "due";
  return {
    ...entry.item,
    // card-payment only: whether its card is a synced account.
    synced: entry.item.kind === "card-payment" ? entry.item.accountId !== null : null,
    month: entry.month,
    dates: entry.occurrences.map((one) => one.date),
    occurrences: entry.occurrences,
    status,
    manual: entry.manual,
    // The synced card a bill or subscription is charged to, or null.
    onCard: entry.onCard,
    paidCents: entry.paidCents,
    dueCents,
    paidOn: entry.paidOn,
    paidBy: paying ? { date: paying.date, description: paying.merchant, amountCents: Math.abs(paying.outCents) } : null,
  };
}

function findSuggestions(store: LedgerStore, txs: PlanTx[], today: string): PlanSuggestions {
  return suggestPlan({
    txs,
    today,
    accounts: store.listAccounts(),
    // Stored suggestions are not "in the plan": only confirmed items keep a
    // merchant from being suggested.
    items: store.listPlanItems().filter((item) => item.state === "confirmed"),
    dismissed: store.dismissedPlanMerchants(),
  });
}

// Works out the suggestions and stores them, so each has an id to confirm or
// dismiss. One that is no longer suggested, or whose figures changed, is
// replaced; the rest keep their ids.
export function refreshSuggestions(
  store: LedgerStore,
  txs: PlanTx[],
  today: string,
): { found: PlanSuggestions; suggestions: PlanItem[] } {
  const found = findSuggestions(store, txs, today);
  const key = (kind: string, match: string) => `${kind}|${match.trim().toUpperCase()}`;
  const wanted = new Map(found.suggestions.map((one) => [key(one.kind, one.match), one]));
  const kept = new Set<string>();
  for (const item of store.listPlanItems().filter((one) => one.state === "suggested")) {
    const want = wanted.get(key(item.kind, item.match));
    const same =
      want &&
      want.amountCents === item.amountCents &&
      JSON.stringify(want.schedule) === JSON.stringify(item.schedule) &&
      JSON.stringify(want.basis) === JSON.stringify(item.basis);
    if (same) kept.add(key(item.kind, item.match));
    else store.removePlanItem(item.id);
  }
  for (const [id, one] of wanted) {
    if (kept.has(id)) continue;
    store.addPlanItem(
      { name: one.name, kind: one.kind, amountCents: one.amountCents, schedule: one.schedule, match: one.match, accountId: null },
      { state: "suggested", basis: one.basis },
    );
  }
  return { found, suggestions: store.listPlanItems().filter((item) => item.state === "suggested") };
}

export function registerPlanRoutes(app: Express, deps: PlanRouteDeps): void {
  const clock = () => testNow?.() ?? deps.now?.() ?? new Date();
  const today = (store: LedgerStore) => todayIn(readAlertSettings(store).zone, clock());

  const fail = (res: Response, what: string, error: unknown) => {
    console.error(`${what} failed:`, error instanceof Error ? error.message : "unknown error");
    res.status(500).json({ error: "Internal server error." });
  };

  const suggestionsFor = (store: LedgerStore, txs: PlanTx[]) => findSuggestions(store, txs, today(store));

  app.get("/api/plan", async (_req: Request, res: Response) => {
    res.set("Cache-Control", "no-store");
    try {
      const store = await deps.store();
      const txs = await deps.txs();
      const month = monthOf(today(store));
      const entries = matchPlan({
        items: store.listPlanItems(),
        txs,
        accounts: store.listAccounts(),
        months: [month],
        status: store.planStatus(month),
        taken: store.planTransactionsBefore(addMonths(month, -1)),
      });
      const byId = new Map(txs.map((tx) => [tx.id, tx]));
      const found = await suggestionsFor(store, txs);
      res.json({
        month,
        items: entries.map((entry) => itemView(entry, byId)),
        totals: monthTotals(entries),
        cardsNeedingPayment: found.cardsNeedingPayment,
        unsyncedCards: found.unsyncedCards,
      });
    } catch (error) {
      fail(res, "Plan read", error);
    }
  });

  app.post("/api/plan", async (req: Request, res: Response) => {
    try {
      const store = await deps.store();
      const checked = checkPlanItem(req.body, { accounts: store.listAccounts(), items: store.listPlanItems() });
      if (!checked.ok) {
        res.status(400).json({ error: checked.message });
        return;
      }
      const item = store.addPlanItem(checked.fields);
      recordPlanMatches(store, await deps.txs(), today(store));
      res.status(201).json({ item });
    } catch (error) {
      fail(res, "Plan add", error);
    }
  });

  // The suggestion routes come before /api/plan/:id so "suggestions" is not
  // read as an id.
  app.get("/api/plan/suggestions", async (_req: Request, res: Response) => {
    res.set("Cache-Control", "no-store");
    try {
      const store = await deps.store();
      const { found, suggestions } = refreshSuggestions(store, await deps.txs(), today(store));
      res.json({
        enoughHistory: found.enoughHistory,
        message: found.message,
        months: found.months,
        suggestions,
        cardsNeedingPayment: found.cardsNeedingPayment,
        unsyncedCards: found.unsyncedCards,
      });
    } catch (error) {
      fail(res, "Plan suggestions", error);
    }
  });

  app.post("/api/plan/suggestions/:id", async (req: Request, res: Response) => {
    try {
      const store = await deps.store();
      const id = itemId(req);
      const item = id === null ? null : store.planItem(id);
      if (!item || item.removedAt || item.state !== "suggested") {
        res.status(404).json({ error: "There is no such suggestion." });
        return;
      }
      const body = (req.body ?? {}) as Record<string, unknown>;
      if (body.action === "dismiss") {
        store.dismissPlanMerchant(item.kind, item.match);
        store.updatePlanItem(item.id, fieldsOf(item), { state: "dismissed" });
        res.json({ dismissed: true });
        return;
      }
      if (body.action !== "confirm") {
        res.status(400).json({ error: "The action must be confirm or dismiss." });
        return;
      }
      const changes = body.changes && typeof body.changes === "object" ? (body.changes as Record<string, unknown>) : {};
      const checked = checkPlanItem(
        { ...fieldsOf(item), ...changes },
        { accounts: store.listAccounts(), items: store.listPlanItems(), editingId: item.id },
      );
      if (!checked.ok) {
        res.status(400).json({ error: checked.message });
        return;
      }
      const saved = store.updatePlanItem(item.id, checked.fields, { state: "confirmed" });
      recordPlanMatches(store, await deps.txs(), today(store));
      res.json({ item: saved });
    } catch (error) {
      fail(res, "Plan suggestion", error);
    }
  });

  app.put("/api/plan/:id", async (req: Request, res: Response) => {
    try {
      const store = await deps.store();
      const id = itemId(req);
      const item = id === null ? null : store.planItem(id);
      if (!item || item.removedAt || item.state !== "confirmed") {
        res.status(404).json({ error: "There is no such plan item." });
        return;
      }
      const body = req.body && typeof req.body === "object" ? (req.body as Record<string, unknown>) : {};
      // Any field left out keeps its value.
      const checked = checkPlanItem(
        { ...fieldsOf(item), ...body },
        { accounts: store.listAccounts(), items: store.listPlanItems(), editingId: item.id },
      );
      if (!checked.ok) {
        res.status(400).json({ error: checked.message });
        return;
      }
      const saved = store.updatePlanItem(item.id, checked.fields);
      recordPlanMatches(store, await deps.txs(), today(store));
      res.json({ item: saved });
    } catch (error) {
      fail(res, "Plan edit", error);
    }
  });

  app.delete("/api/plan/:id", async (req: Request, res: Response) => {
    try {
      const store = await deps.store();
      const id = itemId(req);
      const item = id === null ? null : store.planItem(id);
      if (!item || item.state !== "confirmed" || !store.removePlanItem(item.id)) {
        res.status(404).json({ error: "There is no such plan item." });
        return;
      }
      res.json({ removed: true });
    } catch (error) {
      fail(res, "Plan remove", error);
    }
  });

  app.put("/api/plan/:id/status", async (req: Request, res: Response) => {
    try {
      const store = await deps.store();
      const id = itemId(req);
      const item = id === null ? null : store.planItem(id);
      if (!item || item.removedAt || item.state !== "confirmed") {
        res.status(404).json({ error: "There is no such plan item." });
        return;
      }
      const body = (req.body ?? {}) as Record<string, unknown>;
      const status = body.status;
      if (status !== "paid" && status !== "skipped" && status !== "clear") {
        res.status(400).json({ error: "The status must be paid, skipped or clear." });
        return;
      }
      const month = body.month === undefined ? monthOf(today(store)) : body.month;
      if (!isIsoMonth(month)) {
        res.status(400).json({ error: "The month is written YYYY-MM." });
        return;
      }
      store.setPlanManual(item.id, month, status === "clear" ? null : status);
      // Clearing a mark lets matching have the month again.
      if (status === "clear") recordPlanMatches(store, await deps.txs(), today(store));
      res.json({ status: store.planStatusFor(item.id, month) });
    } catch (error) {
      fail(res, "Plan status", error);
    }
  });

  // ---- The alert ----

  function settingsView(store: LedgerStore) {
    const ntfy = readNtfyConfig();
    return {
      ...readAlertSettings(store),
      deliveryConfigured: ntfy.configured,
      // Set when the delivery settings are present but cannot be used.
      deliveryProblem: ntfy.configured ? null : ntfy.problem,
      lastSentAt: store.lastAlertDeliveredAt(),
    };
  }

  app.get("/api/alert/preview", async (_req: Request, res: Response) => {
    res.set("Cache-Control", "no-store");
    try {
      const store = await deps.store();
      const alert = buildAlertFor(store, await deps.txs(), clock(), readAlertSettings(store).zone);
      res.json(alert);
    } catch (error) {
      fail(res, "Alert preview", error);
    }
  });

  app.post("/api/alert/test", async (_req: Request, res: Response) => {
    try {
      const ntfy = readNtfyConfig();
      if (!ntfy.configured) {
        res.status(503).json({
          delivered: false,
          message: ntfy.problem ?? "Delivery is not set up on this server.",
        });
        return;
      }
      // A test is not recorded as the day's alert.
      const result = await publishNotification(ntfy.config, TEST_NOTIFICATION);
      if (result.ok) res.json({ delivered: true, message: "The test was handed to the notification service." });
      else res.status(502).json({ delivered: false, message: result.message });
    } catch (error) {
      fail(res, "Alert test", error);
    }
  });

  app.get("/api/alert/settings", async (_req: Request, res: Response) => {
    res.set("Cache-Control", "no-store");
    try {
      res.json(settingsView(await deps.store()));
    } catch (error) {
      fail(res, "Alert settings read", error);
    }
  });

  app.put("/api/alert/settings", async (req: Request, res: Response) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const change: Partial<AlertSettings> = {};
      if (body.time !== undefined) {
        if (!isAlertTime(body.time)) {
          res.status(400).json({ error: "The time is written HH:MM on a 24-hour clock, such as 08:00." });
          return;
        }
        change.time = body.time;
      }
      if (body.zone !== undefined) {
        if (!isTimeZone(body.zone)) {
          res.status(400).json({ error: "The time zone is a name such as America/New_York." });
          return;
        }
        change.zone = body.zone;
      }
      if (body.privateMode !== undefined) {
        if (typeof body.privateMode !== "boolean") {
          res.status(400).json({ error: "privateMode must be true or false." });
          return;
        }
        change.privateMode = body.privateMode;
      }
      if (!Object.keys(change).length) {
        res.status(400).json({ error: "Nothing to change. Send time, zone or privateMode." });
        return;
      }
      const store = await deps.store();
      saveAlertSettings(store, change);
      res.json(settingsView(store));
    } catch (error) {
      fail(res, "Alert settings change", error);
    }
  });
}
