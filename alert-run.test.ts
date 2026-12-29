import assert from "node:assert/strict";
import { test } from "node:test";
import {
  alertTick,
  clockIn,
  readAlertSettings,
  resetAlertSendingForTests,
  saveAlertSettings,
  type AlertDeps,
} from "./alert-run.ts";
import type { LedgerStore } from "./ledger-store.ts";
import { openNodeLedger } from "./node-ledger.ts";
import type { Notification, NtfyConfigRead, PublishResult } from "./notify.ts";

const NTFY: NtfyConfigRead = {
  configured: true,
  config: { url: "http://127.0.0.1:2586", topic: "money-demo", token: "tk_demo0000000000000000000000000" },
};
const OK: PublishResult = { ok: true };
const DOWN: PublishResult = { ok: false, kind: "unreachable", message: "The notification service could not be reached." };

// December: New York is five hours behind UTC, so 08:00 there is 13:00 UTC.
const at = (day: string, time: string) => new Date(`${day}T${time}:00.000Z`);

type Rig = {
  store: LedgerStore;
  sent: Notification[];
  syncs: number;
  results: PublishResult[];
  tick: (now: Date, over?: Partial<AlertDeps>) => ReturnType<typeof alertTick>;
  close: () => void;
};

async function rig(options: { lastSync?: string | null; syncWorks?: boolean } = {}): Promise<Rig> {
  const { store, close } = await openNodeLedger(":memory:");
  const recordSync = (finishedAt: string, outcome: "ok" | "failed") =>
    store.recordSyncRun({ startedAt: finishedAt, finishedAt, outcome, added: 0, problems: [], manual: false });
  if (options.lastSync !== null) recordSync(options.lastSync ?? "2026-12-15T12:56:00.000Z", "ok");
  const state: Rig = {
    store,
    sent: [],
    syncs: 0,
    results: [],
    close,
    tick: (now, over = {}) =>
      alertTick({
        store,
        txs: () => [],
        ntfy: NTFY,
        publish: async (_config, note) => {
          state.sent.push(note);
          return state.results.shift() ?? OK;
        },
        sync: async () => {
          state.syncs += 1;
          recordSync(now.toISOString(), options.syncWorks === false ? "failed" : "ok");
        },
        now: () => now,
        ...over,
      }),
  };
  return state;
}

test("a normal morning: nothing before 8:00, one alert at 8:00, none after", async () => {
  const r = await rig();
  assert.equal(await r.tick(at("2026-12-15", "12:59")), "before-time");
  assert.equal(r.sent.length, 0);
  assert.equal(await r.tick(at("2026-12-15", "13:00")), "sent");
  assert.equal(r.sent.length, 1);
  assert.equal(r.sent[0]?.title, "Cash $0. Plan not confirmed");
  assert.equal(await r.tick(at("2026-12-15", "13:01")), "already-sent");
  assert.equal(await r.tick(at("2026-12-15", "23:30")), "already-sent");
  assert.equal(r.sent.length, 1);
  const row = r.store.alertDay("2026-12-15");
  assert.equal(row?.attempts, 1);
  assert.equal(row?.deliveredAt, "2026-12-15T13:00:00.000Z");
  assert.equal(r.store.lastAlertDeliveredAt(), "2026-12-15T13:00:00.000Z");
  // The next morning gets its own.
  assert.equal(await r.tick(at("2026-12-16", "12:00")), "before-time");
  assert.equal(await r.tick(at("2026-12-16", "13:00")), "sent");
  assert.equal(r.sent.length, 2);
  r.close();
});

test("the server was down: a start at 10:00 sends today's alert then", async () => {
  const r = await rig();
  assert.equal(await r.tick(at("2026-12-15", "15:00")), "sent");
  assert.equal(r.sent.length, 1);
  r.close();
});

test("a start after 8:00 p.m. does not send the morning's alert", async () => {
  const r = await rig();
  // 19:59 New York is still in time; 20:00 is not.
  assert.equal(await r.tick(at("2026-12-16", "01:00")), "too-late");
  assert.equal(r.sent.length, 0);
  assert.equal(r.store.alertDay("2026-12-15"), null);
  const early = await rig();
  assert.equal(await early.tick(at("2026-12-16", "00:59")), "sent");
  r.close();
  early.close();
});

test("never twice: a restart after today's alert sends nothing", async () => {
  const { store, close } = await openNodeLedger(":memory:");
  store.startAlertAttempt("2026-12-15", "2026-12-15T13:00:00.000Z");
  store.markAlertDelivered("2026-12-15", "2026-12-15T13:00:01.000Z");
  let published = 0;
  const status = await alertTick({
    store,
    txs: () => [],
    ntfy: NTFY,
    publish: async () => {
      published += 1;
      return OK;
    },
    now: () => at("2026-12-15", "15:00"),
  });
  assert.equal(status, "already-sent");
  assert.equal(published, 0);
  close();
});

test("the day is recorded before publishing, and a try that was cut short is not repeated", async () => {
  const r = await rig();
  let rowWhilePublishing: ReturnType<LedgerStore["alertDay"]> = null;
  const crash = r.tick(at("2026-12-15", "13:00"), {
    publish: async () => {
      rowWhilePublishing = r.store.alertDay("2026-12-15");
      // The process dies here: neither delivered nor failed is written.
      return new Promise<PublishResult>(() => undefined);
    },
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal((rowWhilePublishing as { attempts: number } | null)?.attempts, 1);
  void crash;
  // A second server over the same ledger, after the restart.
  let published = 0;
  const after = (time: string) =>
    alertTick({
      store: r.store,
      txs: () => [],
      ntfy: NTFY,
      publish: async () => {
        published += 1;
        return OK;
      },
      now: () => at("2026-12-15", time),
    });
  // The first server is still "sending" in this process, so the guard answers first.
  assert.equal(await after("13:05"), "busy");
  assert.equal(published, 0);
  // After the restart nothing is "sending", and the day is still not repeated.
  resetAlertSendingForTests();
  assert.equal(await after("13:06"), "interrupted");
  assert.equal(await after("14:06"), "interrupted");
  assert.equal(published, 0);
  r.close();
});

test("an interrupted day stays unsent after a restart", async () => {
  const { store, close } = await openNodeLedger(":memory:");
  // What a crash mid-send leaves: a try counted, no result.
  store.startAlertAttempt("2026-12-17", "2026-12-17T13:00:00.000Z");
  let published = 0;
  for (const time of ["13:05", "14:05", "18:00"]) {
    const status = await alertTick({
      store,
      txs: () => [],
      ntfy: NTFY,
      publish: async () => {
        published += 1;
        return OK;
      },
      now: () => at("2026-12-17", time),
    });
    assert.equal(status, "interrupted");
  }
  assert.equal(published, 0);
  close();
});

test("delivery fails: recorded, tried again each hour that day, and at most one arrives", async () => {
  const { store, close } = await openNodeLedger(":memory:");
  store.recordSyncRun({ startedAt: "2026-12-18T12:56:00.000Z", finishedAt: "2026-12-18T12:56:00.000Z", outcome: "ok", added: 0, problems: [], manual: false });
  const results: PublishResult[] = [DOWN, DOWN, OK];
  let published = 0;
  const tick = (day: string, time: string) =>
    alertTick({
      store,
      txs: () => [],
      ntfy: NTFY,
      publish: async () => {
        published += 1;
        return results.shift() ?? OK;
      },
      now: () => at(day, time),
    });
  assert.equal(await tick("2026-12-18", "13:00"), "failed");
  assert.deepEqual(
    [store.alertDay("2026-12-18")?.attempts, store.alertDay("2026-12-18")?.lastError, store.alertDay("2026-12-18")?.deliveredAt],
    [1, "The notification service could not be reached.", null],
  );
  assert.equal(await tick("2026-12-18", "13:01"), "waiting");
  assert.equal(await tick("2026-12-18", "13:59"), "waiting");
  assert.equal(published, 1);
  assert.equal(await tick("2026-12-18", "14:00"), "failed");
  assert.equal(await tick("2026-12-18", "14:30"), "waiting");
  assert.equal(await tick("2026-12-18", "15:00"), "sent");
  assert.equal(published, 3);
  assert.equal(store.alertDay("2026-12-18")?.attempts, 3);
  assert.equal(await tick("2026-12-18", "16:00"), "already-sent");
  assert.equal(published, 3);
  assert.equal(store.lastAlertDeliveredAt(), "2026-12-18T15:00:00.000Z");
  close();
});

test("a day that never got through is not sent the next day", async () => {
  const { store, close } = await openNodeLedger(":memory:");
  let published = 0;
  const tick = (day: string, time: string, result: PublishResult) =>
    alertTick({
      store,
      txs: () => [],
      ntfy: NTFY,
      publish: async () => {
        published += 1;
        return result;
      },
      now: () => at(day, time),
    });
  assert.equal(await tick("2026-12-19", "13:00", DOWN), "failed");
  // Retries go on past 8 p.m. that day, and stop at midnight.
  assert.equal(await tick("2026-12-20", "02:00", DOWN), "failed");
  assert.equal(await tick("2026-12-20", "06:00", OK), "before-time");
  assert.equal(await tick("2026-12-20", "13:00", OK), "sent");
  assert.equal(published, 3);
  assert.equal(store.alertDay("2026-12-19")?.deliveredAt, null);
  assert.ok(store.alertDay("2026-12-20")?.deliveredAt);
  close();
});

test("with delivery not set up, no daily alert is attempted", async () => {
  const r = await rig();
  const status = await r.tick(at("2026-12-15", "13:00"), { ntfy: { configured: false, problem: null } });
  assert.equal(status, "not-configured");
  assert.equal(r.sent.length, 0);
  assert.equal(r.store.alertDay("2026-12-15"), null);
  r.close();
});

test("a sync is asked for first when the last good one is over 6 hours old, and the alert waits for it", async () => {
  const stale = await rig({ lastSync: "2026-12-15T06:59:00.000Z" });
  const order: string[] = [];
  const status = await stale.tick(at("2026-12-15", "13:00"), {
    sync: async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
      order.push("sync");
    },
    publish: async () => {
      order.push("publish");
      return OK;
    },
  });
  assert.equal(status, "sent");
  assert.deepEqual(order, ["sync", "publish"]);
  stale.close();

  // Exactly 6 hours old is fresh enough.
  const fresh = await rig({ lastSync: "2026-12-15T07:00:00.000Z" });
  assert.equal(await fresh.tick(at("2026-12-15", "13:00")), "sent");
  assert.equal(fresh.syncs, 0);
  fresh.close();

  const never = await rig({ lastSync: null });
  assert.equal(await never.tick(at("2026-12-15", "13:00")), "sent");
  assert.equal(never.syncs, 1);
  never.close();
});

test("the alert still goes out when that sync fails, throws, or cannot be asked for", async () => {
  const failing = await rig({ lastSync: "2026-12-13T12:56:00.000Z", syncWorks: false });
  assert.equal(await failing.tick(at("2026-12-15", "13:00")), "sent");
  assert.equal(failing.syncs, 1);
  // It says its numbers are old rather than looking normal.
  assert.equal(failing.sent[0]?.title, "Numbers are from Dec 13");
  assert.equal(failing.sent[0]?.priority, "high");
  failing.close();

  const throwing = await rig({ lastSync: "2026-12-13T12:56:00.000Z" });
  const thrown = await throwing.tick(at("2026-12-15", "13:00"), {
    sync: async () => {
      throw new Error("boom");
    },
  });
  assert.equal(thrown, "sent");
  throwing.close();

  // No allowance left: the server offers no sync at all.
  const none = await rig({ lastSync: "2026-12-13T12:56:00.000Z" });
  const deps: AlertDeps = {
    store: none.store,
    txs: () => [],
    ntfy: NTFY,
    publish: async (_config, note) => {
      none.sent.push(note);
      return OK;
    },
    now: () => at("2026-12-15", "13:00"),
  };
  assert.equal(await alertTick(deps), "sent");
  assert.equal(none.sent.length, 1);
  none.close();
});

test("a retry does not ask for another sync", async () => {
  const r = await rig({ lastSync: "2026-12-13T12:56:00.000Z", syncWorks: false });
  r.results.push(DOWN);
  assert.equal(await r.tick(at("2026-12-15", "13:00")), "failed");
  assert.equal(await r.tick(at("2026-12-15", "14:00")), "sent");
  assert.equal(r.syncs, 1);
  r.close();
});

test("the time, the zone and private mode come from the settings", async () => {
  const r = await rig();
  assert.deepEqual(readAlertSettings(r.store), { time: "08:00", zone: "America/New_York", privateMode: false });
  saveAlertSettings(r.store, { time: "06:30", zone: "America/Chicago", privateMode: true });
  assert.deepEqual(readAlertSettings(r.store), { time: "06:30", zone: "America/Chicago", privateMode: true });
  // 06:30 in Chicago is 12:30 UTC in December.
  assert.equal(await r.tick(at("2026-12-15", "12:29")), "before-time");
  assert.equal(await r.tick(at("2026-12-15", "12:30"), { click: "https://money.example/" }), "sent");
  const note = r.sent[0];
  // This ledger has no cash account, which the private text flags without figures.
  assert.equal(note?.title, "Today's numbers need a look");
  assert.doesNotMatch(`${note?.title}\n${note?.body}`, /[$%\d]/);
  assert.equal(note?.click, "https://money.example/");
  // Settings that cannot be read fall back to the defaults.
  r.store.setAlertSetting("time", "25:99");
  r.store.setAlertSetting("zone", "Mars/Olympus");
  assert.deepEqual(readAlertSettings(r.store), { time: "08:00", zone: "America/New_York", privateMode: true });
  r.close();
});

test("the clock follows daylight saving", () => {
  assert.equal(clockIn("America/New_York", new Date("2026-12-15T13:00:00Z")), "08:00");
  assert.equal(clockIn("America/New_York", new Date("2027-07-15T12:00:00Z")), "08:00");
  assert.equal(clockIn("America/New_York", new Date("2027-07-15T04:05:00Z")), "00:05");
});
