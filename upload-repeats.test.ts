import assert from "node:assert/strict";
import { test } from "node:test";
import { findUploadRepeats, type SyncedRepeatRow, type UploadedRow } from "./upload-repeats.ts";

// Invented rows. Ids 1-99 are uploaded, 100 and up are synced.
const up = (id: number, date: string, outCents: number, uploadId = 1): UploadedRow => ({ id, date, outCents, uploadId });
const sy = (id: number, date: string, outCents: number, accountId = "ACT-cash"): SyncedRepeatRow => ({
  id,
  date,
  outCents,
  accountId,
});

const SYNCED = [
  sy(100, "2026-11-02", 4000),
  sy(101, "2026-11-05", 1850),
  sy(102, "2026-11-09", 8620),
  sy(103, "2026-11-20", -250000),
  sy(104, "2026-11-28", 1200),
];

test("a statement of a synced account loses the rows the sync also holds", () => {
  const uploaded = [
    up(1, "2026-11-02", 4000),
    up(2, "2026-11-05", 1850),
    up(3, "2026-11-09", 8620),
    up(4, "2026-11-20", -250000),
    // Only in the file: it stays.
    up(5, "2026-11-21", 999),
  ];
  assert.deepEqual(findUploadRepeats(uploaded, SYNCED), [1, 2, 3, 4]);
});

test("a date a few days apart still pairs, and one further apart does not", () => {
  const uploaded = [
    up(1, "2026-11-01", 4000),
    up(2, "2026-11-08", 1850),
    up(3, "2026-11-09", 8620),
    up(4, "2026-11-24", -250000),
    up(5, "2026-11-28", 1200),
  ];
  assert.deepEqual(findUploadRepeats(uploaded, SYNCED), [1, 2, 3, 5]);
});

test("money in never pairs with the same amount going out", () => {
  const uploaded = [up(1, "2026-11-02", -4000), up(2, "2026-11-05", -1850), up(3, "2026-11-09", -8620)];
  assert.deepEqual(findUploadRepeats(uploaded, SYNCED), []);
});

test("two equal charges need two synced rows", () => {
  const synced = [sy(100, "2026-11-02", 500), sy(101, "2026-11-03", 700), sy(102, "2026-11-04", 900)];
  const uploaded = [
    up(1, "2026-11-02", 500),
    up(2, "2026-11-02", 500),
    up(3, "2026-11-03", 700),
    up(4, "2026-11-04", 900),
  ];
  assert.deepEqual(findUploadRepeats(uploaded, synced), [1, 3, 4]);
});

test("another bank's statement keeps its rows when a few amounts happen to agree", () => {
  // Two chance matches, then three among ten rows: neither is a statement.
  const few = [up(1, "2026-11-02", 4000), up(2, "2026-11-05", 1850), up(3, "2026-11-10", 333)];
  assert.deepEqual(findUploadRepeats(few, SYNCED), []);

  const many = [
    up(1, "2026-11-02", 4000),
    up(2, "2026-11-05", 1850),
    up(3, "2026-11-09", 8620),
    ...[11, 12, 13, 14, 15, 16, 17].map((n) => up(n, `2026-11-${n}`, 10000 + n)),
  ];
  assert.deepEqual(findUploadRepeats(many, SYNCED), []);
});

test("rows outside the synced dates do not count against a statement", () => {
  const uploaded = [
    ...[1, 2, 3, 4, 5, 6, 7, 8].map((n) => up(n, `2026-10-0${n}`, 2000 + n)),
    up(20, "2026-11-02", 4000),
    up(21, "2026-11-05", 1850),
    up(22, "2026-11-09", 8620),
  ];
  assert.deepEqual(findUploadRepeats(uploaded, SYNCED), [20, 21, 22]);
});

test("each upload is judged by itself, against the account it pairs with most", () => {
  const card = [sy(200, "2026-11-03", 2500, "ACT-card"), sy(201, "2026-11-06", 3100, "ACT-card"), sy(202, "2026-11-12", 4700, "ACT-card")];
  const uploaded = [
    up(1, "2026-11-02", 4000, 1),
    up(2, "2026-11-05", 1850, 1),
    up(3, "2026-11-09", 8620, 1),
    up(4, "2026-11-03", 2500, 2),
    up(5, "2026-11-06", 3100, 2),
    up(6, "2026-11-12", 4700, 2),
    // A third file with one chance match.
    up(7, "2026-11-28", 1200, 3),
    up(8, "2026-11-27", 5555, 3),
  ];
  assert.deepEqual(findUploadRepeats(uploaded, [...SYNCED, ...card]), [1, 2, 3, 4, 5, 6]);
});

test("rows with no date or no amount are left alone", () => {
  const uploaded = [up(1, "", 4000), up(2, "2026-11-05", 0), up(3, "not a date", 8620)];
  assert.deepEqual(findUploadRepeats(uploaded, SYNCED), []);
  assert.deepEqual(findUploadRepeats([], SYNCED), []);
  assert.deepEqual(findUploadRepeats([up(1, "2026-11-02", 4000)], []), []);
});
