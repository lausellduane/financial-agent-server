// The daily alert's timing and sending: one alert each morning, built from
// the ledger as it stands, published once. alert.ts decides what it says.

import { DEFAULT_ALERT_ZONE, buildAlert, type Alert } from "./alert.js";
import type { LedgerStore } from "./ledger-store.js";
import type { Notification, NtfyConfig, NtfyConfigRead, PublishResult } from "./notify.js";
import type { PlanTx } from "./plan.js";
import { matchPlan } from "./plan-match.js";
import { addMonths, isTimeZone, monthOf, todayIn } from "./plan-schedule.js";
import { accountLabel } from "./sync.js";

export const DEFAULT_ALERT_TIME = "08:00";
// A day's alert that was missed is not sent after this local time.
const CATCH_UP_UNTIL = "20:00";
// A sync is asked for before the alert when the last good one is older.
export const FRESH_SYNC_HOURS = 6;
const RETRY_MS = 3_600_000;
// The alert does not wait longer than this for that sync.
const SYNC_WAIT_MS = 5 * 60_000;

export type AlertSettings = { time: string; zone: string; privateMode: boolean };

const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

export function isAlertTime(value: unknown): value is string {
  return typeof value === "string" && TIME.test(value);
}

export function readAlertSettings(store: LedgerStore): AlertSettings {
  const saved = store.alertSettings();
  return {
    time: isAlertTime(saved.time) ? saved.time : DEFAULT_ALERT_TIME,
    zone: isTimeZone(saved.zone) ? saved.zone : DEFAULT_ALERT_ZONE,
    privateMode: saved.private === "1",
  };
}

export function saveAlertSettings(store: LedgerStore, change: Partial<AlertSettings>): void {
  if (change.time !== undefined) store.setAlertSetting("time", change.time);
  if (change.zone !== undefined) store.setAlertSetting("zone", change.zone);
  if (change.privateMode !== undefined) store.setAlertSetting("private", change.privateMode ? "1" : "0");
}

// HH:MM on the clock in a time zone.
export function clockIn(zone: string, now: Date): string {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: zone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now);
  const part = (type: string) => parts.find((entry) => entry.type === type)?.value ?? "00";
  return `${part("hour")}:${part("minute")}`;
}

// Today's alert from the ledger as it stands. Sends nothing.
export function buildAlertFor(store: LedgerStore, txs: PlanTx[], now: Date, zone: string): Alert {
  const today = todayIn(zone, now);
  const month = monthOf(today);
  const months = [month, addMonths(month, 1)];
  const accounts = store.listAccounts();
  const sync = store.syncState();
  return buildAlert(
    {
      cash: accounts
        .filter((account) => account.role === "cash")
        .map((account) => ({
          id: account.id,
          label: accountLabel(account),
          amountCents: account.balance ? account.balance.amountCents : null,
          balanceDate: account.balance ? account.balance.balanceDate : null,
        })),
      cards: accounts
        .filter((account) => account.role === "card")
        .map((account) => ({ id: account.id, label: accountLabel(account) })),
      plan: matchPlan({
        items: store.listPlanItems(),
        txs,
        accounts,
        months,
        status: months.flatMap((entry) => store.planStatus(entry)),
        taken: store.planTransactionsBefore(addMonths(month, -1)),
      }),
      txs,
      sync: { lastSuccessAt: sync.lastSuccessAt, problems: sync.last?.problems ?? [] },
      now: now.toISOString(),
      zone,
    },
    today,
  );
}

// What goes to the phone: the full text, or the one with no amounts.
export function toNotification(alert: Alert, privateMode: boolean, click: string | undefined): Notification {
  return {
    title: privateMode ? alert.privateTitle : alert.title,
    body: privateMode ? alert.privateBody : alert.body,
    priority: alert.priority,
    ...(click ? { click } : {}),
  };
}

export const TEST_NOTIFICATION: Notification = {
  title: "Test from your finance app",
  body: "This is a test. If you can read it, the daily alert will reach this phone.",
  priority: "default",
};

export type AlertDeps = {
  store: LedgerStore;
  // The ledger's rows as the plan reads them.
  txs: () => PlanTx[] | Promise<PlanTx[]>;
  ntfy: NtfyConfigRead;
  publish: (config: NtfyConfig, note: Notification) => Promise<PublishResult>;
  // Asks for a sync and waits for it. Absent when sync is not set up or the
  // day's allowance is spent.
  sync?: () => Promise<unknown>;
  // Opened when the notification is tapped.
  click?: string;
  now?: () => Date;
};

export type AlertTick =
  | "not-configured"
  | "before-time"
  | "too-late"
  | "already-sent"
  // A failed try is waiting for its next hour.
  | "waiting"
  // An earlier try was cut short, so whether it arrived is unknown. It is not
  // tried again: a missing alert is better than two.
  | "interrupted"
  | "busy"
  | "sent"
  | "failed";

let sending = false;

// For tests that leave a send hanging on purpose.
export function resetAlertSendingForTests(): void {
  sending = false;
}

async function waitFor(work: Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      work.catch(() => undefined),
      new Promise((resolve) => {
        timer = setTimeout(resolve, ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// Called each minute, and once at start. Sends today's alert when its time
// has come and it has not gone out, and retries a failed send once an hour
// for the rest of that day.
export async function alertTick(deps: AlertDeps): Promise<AlertTick> {
  if (!deps.ntfy.configured) return "not-configured";
  if (sending) return "busy";
  const clock = deps.now ?? (() => new Date());
  const { store } = deps;
  const settings = readAlertSettings(store);
  const started = clock();
  const day = todayIn(settings.zone, started);
  const time = clockIn(settings.zone, started);
  if (time < settings.time) return "before-time";

  const row = store.alertDay(day);
  if (row?.deliveredAt) return "already-sent";
  if (row) {
    if (row.lastError === null) return "interrupted";
    if (started.getTime() < Date.parse(row.recordedAt) + row.attempts * RETRY_MS) return "waiting";
  } else if (time >= (settings.time > CATCH_UP_UNTIL ? "24:00" : CATCH_UP_UNTIL)) {
    // The server was off through the day. Tonight is too late for a morning alert.
    return "too-late";
  }

  sending = true;
  try {
    // Fresh numbers for the first try of the day. The alert goes out whether
    // or not the sync works; a stale one says so itself.
    if (!row && deps.sync) {
      const last = store.syncState().lastSuccessAt;
      const ageHours = last ? (started.getTime() - Date.parse(last)) / 3_600_000 : Infinity;
      if (!(ageHours <= FRESH_SYNC_HOURS)) {
        try {
          await waitFor(deps.sync(), SYNC_WAIT_MS);
        } catch {
          // Not being able to ask is the same as the sync failing.
        }
      }
    }
    // The day is recorded before anything is published, so a crash or a
    // restart from here on cannot send it a second time.
    store.startAlertAttempt(day, clock().toISOString());
    let result: PublishResult;
    try {
      const alert = buildAlertFor(store, await deps.txs(), clock(), settings.zone);
      result = await deps.publish(deps.ntfy.config, toNotification(alert, settings.privateMode, deps.click));
    } catch {
      result = { ok: false, kind: "unreachable", message: "The alert could not be built or sent." };
    }
    if (result.ok) {
      store.markAlertDelivered(day, clock().toISOString());
      console.log(`Daily alert sent for ${day}.`);
      return "sent";
    }
    store.noteAlertFailure(day, result.message);
    console.error(`Daily alert for ${day} was not sent: ${result.message}`);
    return "failed";
  } finally {
    sending = false;
  }
}
