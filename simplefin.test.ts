import assert from "node:assert/strict";
import { test } from "node:test";
import { inspect } from "node:util";
import {
  SimplefinError,
  claimSetupToken,
  fetchAccounts,
  parseAccessUrl,
  readAccountSet,
} from "./simplefin.ts";

// Invented credentials. Nothing here is a real token.
const USER = "demo-user-7f3a";
const PASSWORD = "demo-pass-91c2e";
const ACCESS_URL = `https://${USER}:${PASSWORD}@bridge.example/simplefin`;

type Seen = { url?: string; init?: RequestInit };

function fake(status: number, body: unknown, seen?: Seen): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    if (seen) {
      seen.url = String(input);
      if (init) seen.init = init;
    }
    return new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
  }) as typeof fetch;
}

function failing(error: Error): typeof fetch {
  return (async () => {
    throw error;
  }) as typeof fetch;
}

function noSecret(textToCheck: string): void {
  assert.ok(!textToCheck.includes(USER), "leaked the user");
  assert.ok(!textToCheck.includes(PASSWORD), "leaked the password");
  assert.ok(!textToCheck.includes(Buffer.from(`${USER}:${PASSWORD}`).toString("base64")), "leaked the header");
}

const reply = {
  errlist: [],
  connections: [
    { conn_id: "CON-1", name: "Example Brokerage", org_id: "ORG-1", sfin_url: "https://x" },
    { conn_id: "CON-2", name: "Example Card Bank", org_id: "ORG-2", sfin_url: "https://x" },
  ],
  accounts: [
    {
      id: "ACT-cash",
      name: "Cash Management",
      conn_id: "CON-1",
      currency: "USD",
      balance: "2000.00",
      "available-balance": "1950.00",
      "balance-date": 1798400000,
      transactions: [
        { id: "T1", posted: 1798300000, amount: "-33.04", description: "CHIPOTLE 1234" },
        { id: "T2", posted: 0, amount: "-5.00", description: "PENDING COFFEE", pending: true },
        { id: "T3", posted: 1798310000, amount: "2785.11", description: "DIRECT DEPOSIT", transacted_at: 1798300500 },
        { id: "", posted: 1798310000, amount: "-1.00", description: "no id" },
        { id: "T5", posted: 1798310000, amount: "abc", description: "bad amount" },
      ],
    },
    {
      id: "ACT-card",
      name: "Rewards Card",
      conn_id: "CON-2",
      currency: "USD",
      balance: "-1250.40",
      "balance-date": 1798400000,
    },
  ],
};

test("parseAccessUrl takes the credential apart and hides it everywhere", () => {
  const access = parseAccessUrl(`  ${ACCESS_URL}/  `);
  assert.equal(access.origin, "https://bridge.example");
  assert.equal(access.path, "/simplefin");
  assert.equal(access.authorization, `Basic ${Buffer.from(`${USER}:${PASSWORD}`).toString("base64")}`);
  noSecret(String(access));
  noSecret(`${access}`);
  noSecret(JSON.stringify({ access }));
  noSecret(inspect(access, { showHidden: false, depth: 5 }));
  noSecret(inspect({ nested: { access } }, { depth: 5 }));
});

test("parseAccessUrl refuses a bad setting without repeating it", () => {
  for (const bad of ["", "not a url", `http://${USER}:${PASSWORD}@bridge.example/simplefin`, "https://bridge.example/simplefin"]) {
    assert.throws(
      () => parseAccessUrl(bad),
      (error: Error) => {
        assert.ok(error instanceof SimplefinError);
        assert.equal(error.kind, "malformed");
        noSecret(error.message);
        return true;
      },
    );
  }
});

test("claimSetupToken posts once to the decoded address and returns the access URL", async () => {
  const seen: Seen = {};
  const token = Buffer.from("https://bridge.example/simplefin/claim/DEMO").toString("base64");
  const accessUrl = await claimSetupToken(`${token}\n`, fake(200, `${ACCESS_URL}\n`, seen));
  assert.equal(accessUrl, ACCESS_URL);
  assert.equal(seen.url, "https://bridge.example/simplefin/claim/DEMO");
  assert.equal(seen.init?.method, "POST");
  assert.equal(seen.init?.body, undefined);
});

test("claimSetupToken says when a token was already used, and refuses junk", async () => {
  const token = Buffer.from("https://bridge.example/simplefin/claim/DEMO").toString("base64");
  await assert.rejects(
    () => claimSetupToken(token, fake(403, "Forbidden")),
    (error: SimplefinError) => error.kind === "claimed" && /already claimed/.test(error.message),
  );
  await assert.rejects(
    () => claimSetupToken("definitely not a token", fake(200, ACCESS_URL)),
    (error: SimplefinError) => error.kind === "malformed",
  );
  // A token that decodes to plain http is refused before any request.
  const plain = Buffer.from("http://bridge.example/claim/DEMO").toString("base64");
  await assert.rejects(
    () => claimSetupToken(plain, failing(new Error("must not be called"))),
    (error: SimplefinError) => error.kind === "malformed",
  );
  // A claim that returns something other than an access URL is refused, and
  // the error does not repeat what came back.
  await assert.rejects(
    () => claimSetupToken(token, fake(200, "https://bridge.example/no-credentials")),
    (error: SimplefinError) => error.kind === "malformed" && !error.message.includes("no-credentials"),
  );
});

test("fetchAccounts asks for the window and reads accounts, balances and transactions", async () => {
  const seen: Seen = {};
  const set = await fetchAccounts(
    parseAccessUrl(ACCESS_URL),
    { startDate: 1798000000.9, endDate: 1798400000, accountIds: ["ACT-cash", "ACT-card"] },
    fake(200, reply, seen),
  );
  const url = new URL(seen.url ?? "");
  assert.equal(`${url.origin}${url.pathname}`, "https://bridge.example/simplefin/accounts");
  assert.equal(url.username, "");
  assert.equal(url.password, "");
  assert.equal(url.searchParams.get("version"), "2");
  assert.equal(url.searchParams.get("start-date"), "1798000000");
  assert.equal(url.searchParams.get("end-date"), "1798400000");
  assert.deepEqual(url.searchParams.getAll("account"), ["ACT-cash", "ACT-card"]);
  assert.equal(url.searchParams.get("pending"), null);
  assert.equal(url.searchParams.get("balances-only"), null);
  assert.equal(
    (seen.init?.headers as Record<string, string>).Authorization,
    `Basic ${Buffer.from(`${USER}:${PASSWORD}`).toString("base64")}`,
  );

  assert.deepEqual(set.problems, []);
  assert.deepEqual(set.connections, [
    { id: "CON-1", name: "Example Brokerage" },
    { id: "CON-2", name: "Example Card Bank" },
  ]);
  const [cash, card] = set.accounts;
  assert.ok(cash && card);
  assert.equal(cash.institution, "Example Brokerage");
  assert.equal(cash.balance, "2000.00");
  assert.equal(cash.availableBalance, "1950.00");
  assert.equal(cash.balanceDate, 1798400000);
  // The row with no id and the row with an unreadable amount are dropped.
  assert.deepEqual(
    cash.transactions.map((tx) => [tx.id, tx.amount, tx.pending, tx.transactedAt]),
    [
      ["T1", "-33.04", false, null],
      ["T2", "-5.00", true, null],
      ["T3", "2785.11", false, 1798300500],
    ],
  );
  assert.equal(card.balance, "-1250.40");
  assert.equal(card.availableBalance, null);
  assert.deepEqual(card.transactions, []);
});

test("fetchAccounts can ask for balances only", async () => {
  const seen: Seen = {};
  await fetchAccounts(parseAccessUrl(ACCESS_URL), { balancesOnly: true }, fake(200, reply, seen));
  assert.equal(new URL(seen.url ?? "").searchParams.get("balances-only"), "1");
});

test("a bank that needs a sign-in and an incomplete account are reported, not thrown", async () => {
  const set = await fetchAccounts(
    parseAccessUrl(ACCESS_URL),
    {},
    fake(200, {
      ...reply,
      errlist: [
        { code: "con.auth", msg: "Authentication failed for Example Card Bank", conn_id: "CON-2" },
        { code: "act.missingdata", msg: "Incomplete transaction listing. Try again later.", account_id: "ACT-cash" },
      ],
      errors: ["Authentication failed for Example Card Bank", "You are making a lot of requests."],
    }),
  );
  assert.deepEqual(set.problems, [
    { code: "con.auth", message: "Authentication failed for Example Card Bank", connectionId: "CON-2", accountId: null },
    { code: "act.missingdata", message: "Incomplete transaction listing. Try again later.", connectionId: null, accountId: "ACT-cash" },
    // From the older list, without repeating the one already reported.
    { code: "legacy", message: "You are making a lot of requests.", connectionId: null, accountId: null },
  ]);
  assert.equal(set.accounts.length, 2);
});

test("protocol 1 replies, with the bank on the account, still read", () => {
  const set = readAccountSet({
    errors: [],
    accounts: [
      { org: { domain: "bank.example", name: "Old Style Bank" }, id: "A1", name: "Checking", currency: "USD", balance: "10.00", "balance-date": 1798400000 },
    ],
  });
  assert.equal(set.accounts[0]?.institution, "Old Style Bank");
  assert.equal(set.accounts[0]?.connectionId, null);
});

test("revoked access, a lapsed subscription and other failures each say what happened", async () => {
  const access = parseAccessUrl(ACCESS_URL);
  const cases: [typeof fetch, string][] = [
    [fake(403, "Forbidden"), "revoked"],
    [fake(402, "Payment Required"), "payment"],
    [fake(500, "oops"), "unavailable"],
    [fake(200, "<html>not json"), "unavailable"],
    [fake(200, [1, 2, 3]), "unavailable"],
  ];
  for (const [impl, kind] of cases) {
    await assert.rejects(
      () => fetchAccounts(access, {}, impl),
      (error: SimplefinError) => {
        assert.ok(error instanceof SimplefinError);
        assert.equal(error.kind, kind);
        noSecret(error.message);
        return true;
      },
    );
  }
});

test("a failed request never carries the credential in its error or log text", async () => {
  // A network error that itself mentions the full URL, as some clients do.
  const noisy = new Error(`connect ECONNREFUSED ${ACCESS_URL}/accounts`);
  (noisy as Error & { cause?: unknown }).cause = { url: ACCESS_URL };
  const access = parseAccessUrl(ACCESS_URL);
  const logged: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => {
    logged.push(args.map((arg) => (typeof arg === "string" ? arg : inspect(arg, { depth: 6 }))).join(" "));
  };
  try {
    await assert.rejects(
      () => fetchAccounts(access, {}, failing(noisy)),
      (error: SimplefinError) => {
        assert.equal(error.kind, "unavailable");
        noSecret(error.message);
        noSecret(String(error.stack));
        noSecret(inspect(error, { depth: 6 }));
        assert.equal((error as Error & { cause?: unknown }).cause, undefined);
        // What a caller would write to the log.
        console.error("Sync failed:", error, { access });
        return true;
      },
    );
  } finally {
    console.error = original;
  }
  assert.equal(logged.length, 1);
  noSecret(logged.join("\n"));
});
