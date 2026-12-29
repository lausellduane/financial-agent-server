import assert from "node:assert/strict";
import { test } from "node:test";
import {
  categorizeNarrative,
  isCardFinanceCharge,
  isCardPaymentReceived,
  isCoreSweep,
  isSecurityTrade,
} from "./categories.ts";
import { MAX_LEDGER_ROWS } from "./constants.ts";
import { parseCsv } from "./server.ts";
import {
  bareReturnMatchesPurchase,
  cleanMerchantName,
  purchaseMerchants,
} from "./statement.ts";

const statement = `Bank export
Account number,123
Date,Description,Amount
2026-01-02,DEBIT CARD PURCHASE CHIPOTLE 1234 NC,-12.50
2026-01-04,COSTCO WHSE #123 RALEIGH NC,-86.20
`;

test("parseCsv skips the preamble and keeps the data rows", async () => {
  const rows = await parseCsv(statement);
  assert.equal(rows.length, 2);
  assert.equal(rows[0]?.Description, "DEBIT CARD PURCHASE CHIPOTLE 1234 NC");
  assert.equal(rows[1]?.Amount, "-86.20");
  assert.ok(rows.length <= MAX_LEDGER_ROWS);
});

test("parseCsv strips a UTF-8 BOM from the header", async () => {
  const rows = await parseCsv(
    "\uFEFFDate,Description,Amount\n2026-01-03,PIEDMONT NATURAL GAS,-40.00\n",
  );
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.Description, "PIEDMONT NATURAL GAS");
  assert.equal(Object.keys(rows[0] ?? {})[0], "Date");
});

test("cleanMerchantName strips DEBIT CARD RETURN always, and bare RETURN only when signed money-in", () => {
  const purchase = cleanMerchantName(
    "DEBIT CARD PURCHASE CHIPOTLE 2210 RALEIGH NC",
  );
  const debitReturn = cleanMerchantName(
    "DEBIT CARD RETURN CHIPOTLE 2210 RALEIGH NC",
  );
  const debitReturnUnsigned = cleanMerchantName(
    "DEBIT CARD RETURN CHIPOTLE 2210 RALEIGH NC",
    1000,
    false,
  );
  assert.equal(purchase, "CHIPOTLE");
  assert.equal(debitReturn, "CHIPOTLE");
  assert.equal(debitReturnUnsigned, "CHIPOTLE");
  // Unsigned or missing sign: keep the bare RETURN prefix.
  assert.equal(
    cleanMerchantName("RETURN CHIPOTLE 2210 RALEIGH NC"),
    "RETURN CHIPOTLE",
  );
  assert.equal(
    cleanMerchantName("RETURN CHIPOTLE 2210 RALEIGH NC", 1000, false),
    "RETURN CHIPOTLE",
  );
  // Signed money-in: strip so it merges with the purchase.
  assert.equal(
    cleanMerchantName("RETURN CHIPOTLE 2210 RALEIGH NC", 1000, true),
    "CHIPOTLE",
  );
  // Signed charges that just start with RETURN keep their names.
  assert.equal(cleanMerchantName("RETURN ITEM FEE", -1200, true), "RETURN ITEM FEE");
  assert.equal(
    cleanMerchantName("RETURN OF THE MAC CAFE", -1800, true),
    "RETURN OF THE MAC CAFE",
  );
});

test("cleanMerchantName does not strip RETURNED or RETURNS as a bare RETURN", () => {
  assert.equal(cleanMerchantName("RETURNED CHECK FEE"), "RETURNED CHECK FEE");
  assert.equal(cleanMerchantName("RETURNS INC RALEIGH NC"), "RETURNS INC RALEIGH");
});

test("cleanMerchantName: an unsigned bare RETURN merges only with a matching purchase", () => {
  assert.equal(
    cleanMerchantName("RETURN CHIPOTLE 2210 RALEIGH NC", 1000, false, true),
    "CHIPOTLE",
  );
  assert.equal(cleanMerchantName("RETURN COSTCO WHSE #123", 2000, false, true), "Costco");
  // Sign-aware RETURN handling runs before brand aliases.
  assert.equal(cleanMerchantName("RETURN COSTCO WHSE #123", 2000, false), "RETURN COSTCO WHSE");
  assert.equal(cleanMerchantName("RETURN TARGET T-1234", 1500, false), "RETURN TARGET T-1234");
  assert.equal(cleanMerchantName("RETURN COSTCO WHSE #123", -2000, true), "RETURN COSTCO WHSE");
  assert.equal(cleanMerchantName("RETURN COSTCO WHSE #123", 2000, true), "Costco");
  assert.equal(cleanMerchantName("DEBIT CARD RETURN TARGET T-1234", 1500, false), "Target");
});

test("cleanMerchantName keeps RETURN on income lines so the income list is distinguishable", () => {
  assert.equal(
    cleanMerchantName("RETURN DIRECT DEPOSIT ACME PAYROLL", 200000, true),
    "RETURN DIRECT DEPOSIT ACME PAYROLL",
  );
  assert.equal(
    cleanMerchantName("DEBIT CARD RETURN PAYROLL CARD", 2500, true),
    "DEBIT CARD RETURN PAYROLL CARD",
  );
});

test("purchase matching uses cleaned merchants and skips returns and deposits", () => {
  const purchases = purchaseMerchants([
    { narrative: "DEBIT CARD PURCHASE CHIPOTLE 2210 RALEIGH NC", amountCents: 3304, signedLedger: false },
    { narrative: "COSTCO WHSE #123", amountCents: 8620, signedLedger: false },
    { narrative: "RETURN ITEM FEE", amountCents: 1200, signedLedger: false },
    { narrative: "DIRECT DEPOSIT ACME PAYROLL", amountCents: 200000, signedLedger: false },
    { narrative: "TARGET T-1234", amountCents: 5000, signedLedger: true },
  ]);
  assert.equal(bareReturnMatchesPurchase("RETURN CHIPOTLE 2210 RALEIGH NC", false, purchases), true);
  assert.equal(bareReturnMatchesPurchase("RETURN COSTCO WHSE #999", false, purchases), true);
  assert.equal(bareReturnMatchesPurchase("RETURN ITEM FEE", false, purchases), false);
  assert.equal(bareReturnMatchesPurchase("RETURN OF THE MAC CAFE", false, purchases), false);
  assert.equal(bareReturnMatchesPurchase("RETURN DIRECT DEPOSIT ACME PAYROLL", false, purchases), false);
  // A signed money-in TARGET row is not a purchase.
  assert.equal(bareReturnMatchesPurchase("RETURN TARGET T-1234", false, purchases), false);
  // Signed files never use purchase matching.
  assert.equal(bareReturnMatchesPurchase("RETURN CHIPOTLE", true, purchases), false);
  assert.equal(bareReturnMatchesPurchase("RETURNS INC STORE", false, purchases), false);
});

test("cleanMerchantName names the Toyota lenders", () => {
  assert.equal(
    cleanMerchantName("DIRECT DEBIT SETOYOTA FIN/EAUTO FINAN (Cash)", -45191, true),
    "Southeast Toyota Finance",
  );
  assert.equal(cleanMerchantName("SE TOYOTA FIN AUTO PAY", -45191, true), "Southeast Toyota Finance");
  assert.equal(cleanMerchantName("TOYOTA FINANCIAL RETAIL PYMT", -30000, true), "Toyota Financial");
  // A dealer or a parts counter is not the lender.
  assert.notEqual(cleanMerchantName("FRED ANDERSON TOYOTA SERVICE", -8900, true), "Toyota Financial");
});

test("isSecurityTrade reads Fidelity's buy, sell and reinvestment rows only", () => {
  assert.equal(isSecurityTrade("YOU BOUGHT NVIDIA CORPORATION COM (NVDA) (CASH)"), true);
  assert.equal(isSecurityTrade("You Sold APPLE INC (AAPL) (Cash)"), true);
  assert.equal(isSecurityTrade("REINVESTMENT FIDELITY GOVERNMENT MONEY MARKET (SPAXX) (CASH)"), true);
  assert.equal(isSecurityTrade("DIVIDEND RECEIVED FIDELITY GOVERNMENT MONEY MARKET (SPAXX) (CASH)"), false);
  // The words must open the line: a merchant that merely contains them is a purchase.
  assert.equal(isSecurityTrade("DEBIT CARD PURCHASE THANK YOU BOUGHT IT LLC"), false);
  assert.equal(isSecurityTrade("YOU BOUGHT"), false);
  assert.equal(categorizeNarrative("YOU BOUGHT NVIDIA CORPORATION COM (NVDA) (CASH)", -81025, true), "transfers");
  assert.equal(categorizeNarrative("YOU SOLD NVIDIA CORPORATION COM (NVDA) (CASH)", 90000, true), "transfers");
  // Unsigned files too, where the amount carries no direction.
  assert.equal(categorizeNarrative("YOU BOUGHT NVIDIA CORPORATION COM (NVDA) (CASH)", 81025, false), "transfers");
});

test("car loan and lease payments are car-payment, and look-alikes are not", () => {
  const paid = (text: string) => categorizeNarrative(text, -10000, true);
  for (const text of [
    "DIRECT DEBIT SETOYOTA FIN/EAUTO FINAN (Cash)",
    "TOYOTA FINANCIAL RETAIL PYMT",
    "AMERICAN HONDA FINANCE PMT",
    "FORD MOTOR CR FORDCREDIT",
    "GM FINANCIAL PAYMENT",
    "CHASE AUTO FINANCE",
    "CAPITAL ONE AUTO FINANCE",
    "ALLY AUTO PYMT",
    "AUTO LOAN PAYMENT CREDIT UNION",
  ]) {
    assert.equal(paid(text), "car-payment", text);
  }
  // A dealer, a parts counter, insurance, fuel, a card autopay and a bank transfer.
  assert.notEqual(paid("FRED ANDERSON TOYOTA SERVICE"), "car-payment");
  assert.notEqual(paid("HONDA OF RALEIGH PARTS"), "car-payment");
  assert.equal(paid("GEICO AUTO INS"), "insurance/auto");
  assert.equal(paid("SHELL OIL"), "gas/auto");
  assert.equal(paid("AUTOZONE 1234"), "gas/auto");
  assert.equal(paid("CAPITAL ONE AUTOPAY"), "credit-cards");
  assert.equal(paid("ALLY BANK TRANSFER"), "transfers");
  assert.equal(paid("DIRECT DEBIT PLANET HOME LENDING MTG PMT"), "housing/mortgage");
});

test("sweeps to and from a brokerage core position are transfers", () => {
  const into = "PURCHASE INTO CORE ACCOUNT FDIC INSURED DEPOSIT AT WELLS FARGO BK NOT COVERED BY SIPC (QPIQQ) MORNING TRADE (Cash)";
  const from = "REDEMPTION FROM CORE ACCOUNT FDIC INSURED DEPOSIT AT WELLS FARGO BK NOT COVERED BY SIPC (QPIQQ) (Cash)";
  assert.equal(isCoreSweep(into), true);
  assert.equal(isCoreSweep(from), true);
  assert.equal(isCoreSweep("Redemption from core account fund (Cash)"), true);
  // Not spending and not a deposit, on a signed feed and an unsigned file.
  assert.equal(categorizeNarrative(into, -50000, true), "transfers");
  assert.equal(categorizeNarrative(from, 50000, true), "transfers");
  assert.equal(categorizeNarrative(into, 50000, false), "transfers");
  // Money the swept cash earns is still income, though it names the same bank.
  const interest = "INTEREST EARNED FDIC INSURED DEPOSIT AT WELLS FARGO BK NOT COVERED BY SIPC (QPIQQ) (Cash)";
  assert.equal(isCoreSweep(interest), false);
  assert.equal(categorizeNarrative(interest, 216, true), "income");
  // The words must open the line.
  assert.equal(isCoreSweep("DEBIT CARD PURCHASE INTO CORE ACCOUNT GYM"), false);
});

test("card interest and fees are spending under other, by rule", () => {
  for (const text of ["INTEREST CHARGE ON PURCHASES", "Interest Charged", "LATE FEE", "ANNUAL MEMBERSHIP FEE", "RETURNED PAYMENT FEE"]) {
    assert.equal(isCardFinanceCharge(text), true, text);
    assert.equal(categorizeNarrative(text, -3900, true), "other", text);
  }
  // Interest earned is income, and a fee rebate is a transfer, as before.
  assert.equal(isCardFinanceCharge("INTEREST EARNED FDIC INSURED DEPOSIT"), false);
  assert.equal(categorizeNarrative("ADJUST FEE CHARGED ATM FEE REBATE (Cash)", 300, true), "transfers");
  assert.equal(isCardFinanceCharge("DEBIT CARD PURCHASE LATE FEE RECORDS"), false);
});

test("a payment arriving on a card is credit-cards, and a merchant credit is still a refund", () => {
  // The three wordings the real cards use, one of them cut short by the bank.
  for (const text of ["AUTOMATIC PAYMENT - THANK", "MOBILE PAYMENT - THANK YOU", "ONLINE PAYMENT - THANK YOU", "Payment Thank You-Mobile"]) {
    assert.equal(isCardPaymentReceived(text), true, text);
    assert.equal(categorizeNarrative(text, 25000, true), "credit-cards", text);
  }
  // A statement credit for a merchant offer keeps that merchant's category,
  // so it reduces that spending like a refund.
  assert.equal(isCardPaymentReceived("$7 Disney Streaming Credit"), false);
  assert.equal(categorizeNarrative("$7 Disney Streaming Credit", 700, true), "subscriptions");
  // A refund from a merchant with no rule is still left as a refund, not a payment.
  assert.notEqual(categorizeNarrative("ZOOPLEX SNACKBAR REFUND", 950, true, true), "credit-cards");
  // On a signed feed a charge is never a payment received, whatever it says.
  assert.notEqual(categorizeNarrative("THANK YOU PAYMENT - THANK YOU CARDS LLC", -1299, true), "credit-cards");
  // An ordinary payment that does not thank anyone is not one.
  assert.equal(isCardPaymentReceived("PAYMENT RECEIVED FROM JANE"), false);
});
