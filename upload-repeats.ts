// Finds uploaded rows that a sync has also brought, so one transaction is not
// counted twice.
//
// A bank's export and the sync word one charge differently, so wording cannot
// pair them. Day and amount can, but two different banks can also show the
// same amount on the same day. So a single match proves nothing. An upload is
// read as a statement of a synced account only when most of its rows inside
// that account's synced dates pair with that account's rows. Then the paired
// uploaded rows are the repeats, and the synced copies stay: they carry the
// account and the bank's own id.

export type RepeatRow = {
  id: number;
  // ISO day.
  date: string;
  // Positive for money leaving the account.
  outCents: number;
};

export type UploadedRow = RepeatRow & { uploadId: number };
export type SyncedRepeatRow = RepeatRow & { accountId: string };

// A bank may date one charge a few days apart in its export and in the sync.
export const REPEAT_DAY_TOLERANCE = 3;
// Fewer pairs than this is too little to call an upload a statement.
export const REPEAT_MIN_PAIRS = 3;
// The share of an upload's rows, inside the synced dates, that must pair.
export const REPEAT_MIN_SHARE = 0.5;

const dayNumber = (iso: string): number => Math.round(Date.parse(`${iso}T00:00:00Z`) / 86_400_000);

const isDay = (value: string): boolean => /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(dayNumber(value));

// Pairs each uploaded row with at most one synced row of the same amount, the
// nearest in date first, so two equal charges need two synced rows.
function pair(uploaded: UploadedRow[], synced: SyncedRepeatRow[]): number[] {
  const byAmount = new Map<number, { day: number; used: boolean }[]>();
  for (const row of synced) {
    const list = byAmount.get(row.outCents) ?? [];
    list.push({ day: dayNumber(row.date), used: false });
    byAmount.set(row.outCents, list);
  }
  const paired: number[] = [];
  for (let gap = 0; gap <= REPEAT_DAY_TOLERANCE; gap += 1) {
    for (const row of uploaded) {
      if (paired.includes(row.id)) continue;
      const day = dayNumber(row.date);
      const match = (byAmount.get(row.outCents) ?? []).find(
        (candidate) => !candidate.used && Math.abs(candidate.day - day) === gap,
      );
      if (!match) continue;
      match.used = true;
      paired.push(row.id);
    }
  }
  return paired;
}

// The ids of uploaded rows to remove.
export function findUploadRepeats(uploaded: UploadedRow[], synced: SyncedRepeatRow[]): number[] {
  const accounts = new Map<string, SyncedRepeatRow[]>();
  for (const row of synced) {
    if (!isDay(row.date) || !row.outCents) continue;
    const list = accounts.get(row.accountId) ?? [];
    list.push(row);
    accounts.set(row.accountId, list);
  }
  const uploads = new Map<number, UploadedRow[]>();
  for (const row of uploaded) {
    if (!isDay(row.date) || !row.outCents) continue;
    const list = uploads.get(row.uploadId) ?? [];
    list.push(row);
    uploads.set(row.uploadId, list);
  }

  const repeats: number[] = [];
  for (const rows of uploads.values()) {
    // One upload is one account's statement: the account that pairs the most.
    let best: number[] = [];
    for (const accountRows of accounts.values()) {
      // The synced dates, widened by the days a pair may be apart.
      const days = accountRows.map((row) => dayNumber(row.date));
      const first = Math.min(...days) - REPEAT_DAY_TOLERANCE;
      const last = Math.max(...days) + REPEAT_DAY_TOLERANCE;
      const inRange = rows.filter((row) => dayNumber(row.date) >= first && dayNumber(row.date) <= last);
      if (!inRange.length) continue;
      const paired = pair(inRange, accountRows);
      if (paired.length < REPEAT_MIN_PAIRS) continue;
      if (paired.length < inRange.length * REPEAT_MIN_SHARE) continue;
      if (paired.length > best.length) best = paired;
    }
    repeats.push(...best);
  }
  return repeats.sort((a, b) => a - b);
}
