import assert from "node:assert/strict";
import { test } from "node:test";
import {
  addDays,
  addMonths,
  datesInMonth,
  isIsoDate,
  isIsoMonth,
  isTimeZone,
  nextDate,
  parsePlanSchedule,
  todayIn,
  type PlanSchedule,
} from "./plan-schedule.ts";

const TWICE: PlanSchedule = { type: "monthly", days: [15, 31] };
// 2026-12-04 is a Friday.
const FRIDAYS: PlanSchedule = { type: "biweekly", anchor: "2026-12-04" };

test("paid twice a month: after the 16th the next payday is the month's last day", () => {
  assert.equal(nextDate(TWICE, "2026-12-16"), "2026-12-31");
  assert.equal(nextDate(TWICE, "2026-11-16"), "2026-11-30");
  assert.equal(nextDate(TWICE, "2026-12-14"), "2026-12-15");
  // The day itself is not "next".
  assert.equal(nextDate(TWICE, "2026-12-15"), "2026-12-31");
  assert.equal(nextDate(TWICE, "2026-12-31"), "2027-01-15");
  assert.deepEqual(datesInMonth(TWICE, "2026-12"), ["2026-12-15", "2026-12-31"]);
});

test("paid every two weeks: the next payday is the first date in the series after today", () => {
  assert.equal(nextDate(FRIDAYS, "2026-12-04"), "2026-12-18");
  assert.equal(nextDate(FRIDAYS, "2026-12-05"), "2026-12-18");
  assert.equal(nextDate(FRIDAYS, "2026-12-17"), "2026-12-18");
  assert.equal(nextDate(FRIDAYS, "2026-12-18"), "2027-01-01");
  // The series also runs back from its anchor.
  assert.equal(nextDate(FRIDAYS, "2026-11-01"), "2026-11-06");
  assert.equal(nextDate(FRIDAYS, "2026-12-03"), "2026-12-04");
  assert.deepEqual(datesInMonth(FRIDAYS, "2026-12"), ["2026-12-04", "2026-12-18"]);
  assert.deepEqual(datesInMonth(FRIDAYS, "2026-11"), ["2026-11-06", "2026-11-20"]);
  // Some months have three.
  assert.deepEqual(datesInMonth(FRIDAYS, "2027-01"), ["2027-01-01", "2027-01-15", "2027-01-29"]);
});

test("a day the month does not have falls on its last day", () => {
  const last: PlanSchedule = { type: "monthly", days: [31] };
  assert.deepEqual(datesInMonth(last, "2026-11"), ["2026-11-30"]);
  assert.deepEqual(datesInMonth(last, "2026-12"), ["2026-12-31"]);
  assert.equal(nextDate(last, "2026-11-29"), "2026-11-30");
  assert.equal(nextDate(last, "2026-11-30"), "2026-12-31");
});

test("February, in a common year and a leap year", () => {
  const late: PlanSchedule = { type: "monthly", days: [30] };
  assert.deepEqual(datesInMonth(late, "2027-02"), ["2027-02-28"]);
  assert.deepEqual(datesInMonth(late, "2028-02"), ["2028-02-29"]);
  assert.equal(nextDate(late, "2027-01-30"), "2027-02-28");
  assert.equal(nextDate(late, "2027-02-28"), "2027-03-30");
  // Two days that land on the same day are one date.
  assert.deepEqual(datesInMonth({ type: "monthly", days: [29, 31] }, "2027-02"), ["2027-02-28"]);
  assert.deepEqual(datesInMonth(TWICE, "2027-02"), ["2027-02-15", "2027-02-28"]);
});

test("a daylight-saving change moves no date", () => {
  // New York's clocks go forward on 2027-03-14 and back on 2027-11-07.
  const series: PlanSchedule = { type: "biweekly", anchor: "2027-03-05" };
  assert.deepEqual(datesInMonth(series, "2027-03"), ["2027-03-05", "2027-03-19"]);
  assert.equal(nextDate(series, "2027-03-13"), "2027-03-19");
  assert.equal(addDays("2027-03-13", 1), "2027-03-14");
  assert.equal(addDays("2027-03-14", 1), "2027-03-15");
  assert.equal(addDays("2027-11-06", 2), "2027-11-08");
  // 23:30 the night before the change, and 23:30 the night of it.
  assert.equal(todayIn("America/New_York", new Date("2027-03-14T04:30:00Z")), "2027-03-13");
  assert.equal(todayIn("America/New_York", new Date("2027-03-15T03:30:00Z")), "2027-03-14");
  assert.equal(todayIn("America/New_York", new Date("2027-03-15T04:30:00Z")), "2027-03-15");
  assert.equal(todayIn("America/New_York", new Date("2027-11-08T04:30:00Z")), "2027-11-07");
});

test("today depends on the time zone", () => {
  const now = new Date("2027-01-01T02:00:00Z");
  assert.equal(todayIn("America/New_York", now), "2026-12-31");
  assert.equal(todayIn("UTC", now), "2027-01-01");
});

test("a schedule is read only when it is one of the shapes", () => {
  assert.deepEqual(parsePlanSchedule({ type: "monthly", days: [31, 15] }), { type: "monthly", days: [15, 31] });
  assert.deepEqual(parsePlanSchedule({ type: "monthly", days: [5, 5] }), { type: "monthly", days: [5] });
  assert.deepEqual(parsePlanSchedule({ type: "biweekly", anchor: "2026-12-04" }), FRIDAYS);
  for (const bad of [
    null,
    "monthly",
    { type: "monthly" },
    { type: "monthly", days: [] },
    { type: "monthly", days: [1, 2, 3] },
    { type: "monthly", days: [0] },
    { type: "monthly", days: [32] },
    { type: "monthly", days: [1.5] },
    { type: "monthly", days: ["1"] },
    { type: "biweekly" },
    { type: "biweekly", anchor: "2026-02-30" },
    { type: "biweekly", anchor: "12/04/2026" },
    { type: "weekly", anchor: "2026-12-04" },
  ]) {
    assert.equal(parsePlanSchedule(bad), null, JSON.stringify(bad));
  }
});

test("date helpers", () => {
  assert.equal(addMonths("2026-12", 1), "2027-01");
  assert.equal(addMonths("2027-01", -1), "2026-12");
  assert.equal(addMonths("2026-12", -3), "2026-09");
  assert.equal(addDays("2026-12-31", 1), "2027-01-01");
  assert.equal(addDays("2027-03-01", -1), "2027-02-28");
  assert.equal(isIsoDate("2028-02-29"), true);
  assert.equal(isIsoDate("2027-02-29"), false);
  assert.equal(isIsoMonth("2026-12"), true);
  assert.equal(isIsoMonth("2026-13"), false);
  assert.equal(isTimeZone("America/New_York"), true);
  assert.equal(isTimeZone("Mars/Olympus"), false);
});
