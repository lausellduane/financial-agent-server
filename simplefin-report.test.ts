import assert from "node:assert/strict";
import { test } from "node:test";
import { readAccountSet } from "./simplefin.ts";
import { describeAccountSet, earliestByAccount, maskDigits } from "./simplefin-report.ts";

const set = readAccountSet({
  errlist: [{ code: "con.auth", msg: "Authentication failed for Example Card Bank", conn_id: "CON-2" }],
  connections: [
    { conn_id: "CON-1", name: "Example Brokerage" },
    { conn_id: "CON-2", name: "Example Card Bank" },
  ],
  accounts: [
    {
      id: "A1",
      name: "Cash Management",
      conn_id: "CON-1",
      currency: "USD",
      balance: "2000.17",
      "available-balance": "1950.00",
      "balance-date": 1798416000,
      transactions: [
        { id: "T1", posted: 1798243200, amount: "-33.04", description: "CHIPOTLE 1234" },
        { id: "T2", posted: 1798329600, amount: "2785.11", description: "DIRECT DEPOSIT ACME PAYROLL 99812", transacted_at: 1798329000 },
        { id: "T3", posted: 0, amount: "-5.00", description: "COFFEE", pending: true },
      ],
    },
    { id: "A2", name: "Rewards Card", conn_id: "CON-2", currency: "USD", balance: "-1250.40", "balance-date": 1798416000 },
  ],
});

test("the description shows the shape of the data and no amounts", () => {
  const out = describeAccountSet(set, { descriptions: true });
  assert.match(out, /Accounts: 2 across 2 bank\(s\)/);
  assert.match(out, /con\.auth: Authentication failed for Example Card Bank \(connection Example Card Bank\)/);
  assert.match(out, /Example Brokerage \/ Cash Management/);
  // 1950.00 of 2000.17 is 97%. The share shows without either figure.
  assert.match(out, /balance sign: positive; available balance: 97% of balance; balance date: 2026-12-/);
  assert.match(out, /commonest first words of money-out rows: CHIPOTLE #### \(1\)/);
  assert.match(out, /commonest first words of money-in rows: DIRECT DEPOSIT \(1\)/);
  assert.match(out, /transactions: 2 posted, 1 pending; earliest 2026-12-\d\d, latest 2026-12-\d\d/);
  assert.match(out, /money in: 1 rows; money out: 1 rows/);
  assert.match(out, /time of purchase given on 1 of 2; empty descriptions: 0/);
  assert.match(out, /- DIRECT DEPOSIT ACME PAYROLL #####/);
  assert.match(out, /Example Card Bank \/ Rewards Card/);
  assert.match(out, /balance sign: negative; available balance: not given/);
  assert.match(out, /transactions: none in this window/);
  // No amount, balance or reference number appears anywhere.
  for (const secret of ["2000", "1950", "1250", "33.04", "2785", "99812", "1234"]) {
    assert.ok(!out.includes(secret), `shows ${secret}`);
  }
});

test("descriptions can be left out entirely", () => {
  const out = describeAccountSet(set);
  assert.ok(!out.includes("DIRECT DEPOSIT"));
  assert.ok(!out.includes("CHIPOTLE"));
});

test("maskDigits hides every digit and tidies spaces", () => {
  assert.equal(maskDigits("  PAYMENT   THANK YOU 4471 REF 00912 "), "PAYMENT THANK YOU #### REF #####");
});

test("earliestByAccount merges windows and ignores pending rows", () => {
  const older = readAccountSet({
    accounts: [
      { id: "A1", name: "Cash Management", currency: "USD", balance: "1", "balance-date": 1, transactions: [
        { id: "T0", posted: 1790000000, amount: "-1.00", description: "X" },
        { id: "TP", posted: 0, amount: "-1.00", description: "Y", pending: true },
      ] },
    ],
  });
  const result = earliestByAccount([set, older]);
  assert.equal(result.get("A1")?.earliest, 1790000000);
  assert.equal(result.get("A2")?.earliest, 0);
});

test("the available balance is described against the balance without showing either", () => {
  const describe = (balance: string, available?: string) =>
    describeAccountSet(
      readAccountSet({
        accounts: [
          {
            id: "A",
            name: "N",
            currency: "USD",
            balance,
            ...(available === undefined ? {} : { "available-balance": available }),
            "balance-date": 1798416000,
          },
        ],
      }),
    );
  assert.match(describe("500.00", "500.00"), /available balance: same as balance/);
  assert.match(describe("-1250.40", "3749.60"), /available balance: -300% of balance/);
  assert.match(describe("0.00", "5000.00"), /available balance: differs from a zero balance/);
  assert.match(describe("500.00"), /available balance: not given/);
});

test("first words group rows by kind, commonest first", () => {
  const out = describeAccountSet(
    readAccountSet({
      accounts: [
        {
          id: "A",
          name: "N",
          currency: "USD",
          balance: "1",
          "balance-date": 1798416000,
          transactions: [
            { id: "1", posted: 1798243200, amount: "-10.00", description: "PURCHASE INTO CORE ACCOUNT X (Cash)" },
            { id: "2", posted: 1798243200, amount: "-11.00", description: "Purchase into core account Y (Cash)" },
            { id: "3", posted: 1798243200, amount: "-12.00", description: "DEBIT CARD PURCHASE STORE 4471" },
            { id: "4", posted: 1798243200, amount: "9.00", description: "REDEMPTION FROM CORE ACCOUNT X (Cash)" },
          ],
        },
      ],
    }),
    { descriptions: true },
  );
  assert.match(out, /money-out rows: PURCHASE INTO \(2\), DEBIT CARD \(1\)/);
  assert.match(out, /money-in rows: REDEMPTION FROM \(1\)/);
  assert.ok(!out.includes("4471"));
});
