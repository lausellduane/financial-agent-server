// When a plan item falls: on one or two days of each month, or every two
// weeks from a known date. All dates are calendar dates (YYYY-MM-DD) and the
// arithmetic is done on whole days, so a daylight-saving change cannot move
// one. The only clock reading is todayIn.

export type PlanSchedule =
  | { type: "monthly"; days: number[] }
  | { type: "biweekly"; anchor: string };

const DAY_MS = 86_400_000;
const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_MONTH = /^(\d{4})-(\d{2})$/;

function pad(value: number): string {
  return String(value).padStart(2, "0");
}

// Days since 1970-01-01, or null when the text is not a real date.
function dayNumber(date: string): number | null {
  const match = ISO_DATE.exec(date);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const time = Date.UTC(year, month - 1, day);
  const back = new Date(time);
  if (back.getUTCFullYear() !== year || back.getUTCMonth() !== month - 1 || back.getUTCDate() !== day) {
    return null;
  }
  return Math.round(time / DAY_MS);
}

function fromDayNumber(days: number): string {
  const date = new Date(days * DAY_MS);
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`;
}

export function isIsoDate(value: unknown): value is string {
  return typeof value === "string" && dayNumber(value) !== null;
}

export function isIsoMonth(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const match = ISO_MONTH.exec(value);
  if (!match) return false;
  const month = Number(match[2]);
  return month >= 1 && month <= 12;
}

export function monthOf(date: string): string {
  return date.slice(0, 7);
}

export function addDays(date: string, days: number): string {
  const start = dayNumber(date);
  if (start === null) throw new Error(`not a date: ${date}`);
  return fromDayNumber(start + days);
}

export function addMonths(month: string, count: number): string {
  const match = ISO_MONTH.exec(month);
  if (!match) throw new Error(`not a month: ${month}`);
  const index = Number(match[1]) * 12 + (Number(match[2]) - 1) + count;
  return `${Math.floor(index / 12)}-${pad((index % 12) + 1)}`;
}

function daysInMonth(month: string): number {
  const match = ISO_MONTH.exec(month);
  if (!match) throw new Error(`not a month: ${month}`);
  return new Date(Date.UTC(Number(match[1]), Number(match[2]), 0)).getUTCDate();
}

// Reads a schedule from stored or posted JSON. Null when it is not one of the
// shapes above.
export function parsePlanSchedule(value: unknown): PlanSchedule | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  if (raw.type === "monthly") {
    const days = raw.days;
    if (!Array.isArray(days) || days.length < 1 || days.length > 2) return null;
    if (!days.every((day) => Number.isInteger(day) && day >= 1 && day <= 31)) return null;
    const sorted = [...new Set(days as number[])].sort((a, b) => a - b);
    return { type: "monthly", days: sorted };
  }
  if (raw.type === "biweekly") {
    if (!isIsoDate(raw.anchor)) return null;
    return { type: "biweekly", anchor: raw.anchor };
  }
  return null;
}

// The dates a schedule falls on within one month, earliest first. A day the
// month does not have is its last day.
export function datesInMonth(schedule: PlanSchedule, month: string): string[] {
  const length = daysInMonth(month);
  if (schedule.type === "monthly") {
    const days = new Set(schedule.days.map((day) => Math.min(day, length)));
    return [...days].sort((a, b) => a - b).map((day) => `${month}-${pad(day)}`);
  }
  const anchor = dayNumber(schedule.anchor);
  const first = dayNumber(`${month}-01`);
  if (anchor === null || first === null) throw new Error("not a date");
  const dates: string[] = [];
  // The first day of the series on or after the 1st.
  let day = anchor + Math.ceil((first - anchor) / 14) * 14;
  for (; day < first + length; day += 14) dates.push(fromDayNumber(day));
  return dates;
}

// The first date in the schedule strictly after the given date.
export function nextDate(schedule: PlanSchedule, after: string): string {
  const from = dayNumber(after);
  if (from === null) throw new Error(`not a date: ${after}`);
  if (schedule.type === "biweekly") {
    const anchor = dayNumber(schedule.anchor);
    if (anchor === null) throw new Error("not a date");
    return fromDayNumber(anchor + (Math.floor((from - anchor) / 14) + 1) * 14);
  }
  // A monthly schedule has a date every month, so the next one is in this
  // month or the one after.
  for (const month of [monthOf(after), addMonths(monthOf(after), 1)]) {
    const found = datesInMonth(schedule, month).find((date) => date > after);
    if (found) return found;
  }
  throw new Error("a monthly schedule has no next date");
}

// Today's calendar date in a time zone such as America/New_York.
export function todayIn(zone: string, now: Date = new Date()): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: zone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(now);
  const part = (type: string) => parts.find((entry) => entry.type === type)?.value ?? "";
  return `${part("year")}-${part("month")}-${part("day")}`;
}

export function isTimeZone(zone: unknown): zone is string {
  if (typeof zone !== "string" || !zone) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}
