// SimpleFIN Bridge: the read-only aggregator the server fetches bank data
// through. This module is the only place that talks to it.
//
// The credential is an "Access URL" with a user and password inside it. It is
// taken apart once, here, and the parts are kept in a closed-over object, so
// the URL itself is never logged, thrown, or put in an error message.

export const SIMPLEFIN_TIMEOUT_MS = 60_000;

export type SimplefinFailure =
  // The access was revoked, or the credentials are wrong.
  | "revoked"
  // The subscription has lapsed.
  | "payment"
  // The setup token does not exist or was already claimed.
  | "claimed"
  // The setup token or the access URL is not in the expected form.
  | "malformed"
  // SimpleFIN could not be reached, or answered with something unexpected.
  | "unavailable";

export class SimplefinError extends Error {
  constructor(
    readonly kind: SimplefinFailure,
    message: string,
  ) {
    super(message);
    this.name = "SimplefinError";
  }
}

// What a bank or SimpleFIN reported as wrong, in its own words.
export type SimplefinProblem = {
  // "con.auth", "act.failed", "act.missingdata", "gen.api", ... or "legacy"
  // for an entry from the older `errors` list, which has no code.
  code: string;
  message: string;
  connectionId: string | null;
  accountId: string | null;
};

export type SimplefinConnection = {
  id: string;
  name: string;
};

export type SimplefinTransaction = {
  id: string;
  // Unix seconds. 0 when the bank has not posted it yet.
  posted: number;
  // A numeric string. Positive is money into the account.
  amount: string;
  description: string;
  transactedAt: number | null;
  pending: boolean;
};

export type SimplefinAccount = {
  id: string;
  name: string;
  connectionId: string | null;
  // The bank or card issuer's name, from the connection.
  institution: string;
  currency: string;
  // Numeric strings, as the bank reported them.
  balance: string;
  availableBalance: string | null;
  // Unix seconds.
  balanceDate: number;
  transactions: SimplefinTransaction[];
};

export type SimplefinAccountSet = {
  accounts: SimplefinAccount[];
  connections: SimplefinConnection[];
  problems: SimplefinProblem[];
};

// The credential, taken apart. `toString` and JSON never show the secret.
export type SimplefinAccess = {
  readonly origin: string;
  readonly path: string;
  readonly authorization: string;
  toString(): string;
  toJSON(): string;
};

type FetchLike = typeof fetch;

const HIDDEN = "[SimpleFIN access]";

export function parseAccessUrl(raw: string): SimplefinAccess {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new SimplefinError("malformed", "The SimpleFIN access setting is not a URL.");
  }
  if (url.protocol !== "https:") {
    throw new SimplefinError("malformed", "The SimpleFIN access setting must be an https URL.");
  }
  if (!url.username || !url.password) {
    throw new SimplefinError("malformed", "The SimpleFIN access setting has no credentials in it.");
  }
  const user = decodeURIComponent(url.username);
  const password = decodeURIComponent(url.password);
  const access = {
    origin: url.origin,
    path: url.pathname.replace(/\/+$/, ""),
    authorization: `Basic ${Buffer.from(`${user}:${password}`).toString("base64")}`,
    toString: () => HIDDEN,
    toJSON: () => HIDDEN,
  };
  // Keeps the secret out of console.log(access) and util.inspect too.
  Object.defineProperty(access, "authorization", { enumerable: false });
  Object.defineProperty(access, Symbol.for("nodejs.util.inspect.custom"), {
    value: () => HIDDEN,
    enumerable: false,
  });
  return access;
}

// Turns a one-time setup token into the Access URL. A token can be claimed
// once. A second claim is refused, which can also mean someone else used it.
export async function claimSetupToken(
  setupToken: string,
  fetchImpl: FetchLike = fetch,
): Promise<string> {
  let claimUrl: URL;
  try {
    const decoded = Buffer.from(setupToken.trim(), "base64").toString("utf8").trim();
    claimUrl = new URL(decoded);
  } catch {
    throw new SimplefinError("malformed", "That is not a SimpleFIN setup token.");
  }
  if (claimUrl.protocol !== "https:") {
    throw new SimplefinError("malformed", "That is not a SimpleFIN setup token.");
  }
  let response: Response;
  try {
    response = await fetchImpl(claimUrl, {
      method: "POST",
      headers: { "Content-Length": "0" },
      signal: AbortSignal.timeout(SIMPLEFIN_TIMEOUT_MS),
    });
  } catch {
    throw new SimplefinError("unavailable", "SimpleFIN could not be reached to claim the token.");
  }
  if (response.status === 403) {
    throw new SimplefinError(
      "claimed",
      "SimpleFIN refused the token: it does not exist or was already claimed. If you did not claim it, disable it at SimpleFIN and make a new one.",
    );
  }
  if (!response.ok) {
    throw new SimplefinError(
      "unavailable",
      `SimpleFIN answered the claim with HTTP ${response.status}.`,
    );
  }
  const accessUrl = (await response.text()).trim();
  // Checks the form, and throws without echoing what was returned.
  parseAccessUrl(accessUrl);
  return accessUrl;
}

export type FetchWindow = {
  // Unix seconds. Transactions on or after this.
  startDate?: number;
  // Unix seconds. Transactions before this, not on it.
  endDate?: number;
  // Only these accounts. Uses the per-account request allowance.
  accountIds?: string[];
  // Accounts and balances with no transactions.
  balancesOnly?: boolean;
};

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function seconds(value: unknown): number {
  const parsed = typeof value === "number" ? value : Number(text(value));
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 0;
}

// A numeric string such as "-33.04", or "" when the bank sent something else.
function numeric(value: unknown): string {
  const raw = typeof value === "number" ? String(value) : text(value).trim();
  return /^-?\d+(\.\d+)?$/.test(raw) ? raw : "";
}

function readProblems(body: Record<string, unknown>): SimplefinProblem[] {
  const problems: SimplefinProblem[] = [];
  if (Array.isArray(body.errlist)) {
    for (const item of body.errlist) {
      const record = asRecord(item);
      if (!record) continue;
      problems.push({
        code: text(record.code) || "gen.",
        message: text(record.msg),
        connectionId: text(record.conn_id) || null,
        accountId: text(record.account_id) || null,
      });
    }
  }
  // The older list of plain strings, which the Bridge may still send.
  if (Array.isArray(body.errors)) {
    for (const item of body.errors) {
      const message = text(item);
      if (message && !problems.some((problem) => problem.message === message)) {
        problems.push({ code: "legacy", message, connectionId: null, accountId: null });
      }
    }
  }
  return problems;
}

function readTransactions(value: unknown): SimplefinTransaction[] {
  if (!Array.isArray(value)) return [];
  const out: SimplefinTransaction[] = [];
  for (const item of value) {
    const record = asRecord(item);
    if (!record) continue;
    const id = text(record.id);
    const amount = numeric(record.amount);
    // A transaction with no id or no readable amount cannot be stored safely.
    if (!id || !amount) continue;
    const posted = seconds(record.posted);
    out.push({
      id,
      posted,
      amount,
      description: text(record.description),
      transactedAt: seconds(record.transacted_at) || null,
      pending: record.pending === true || posted === 0,
    });
  }
  return out;
}

export function readAccountSet(body: unknown): SimplefinAccountSet {
  const record = asRecord(body);
  if (!record) {
    throw new SimplefinError("unavailable", "SimpleFIN answered with something that is not JSON data.");
  }
  const connections: SimplefinConnection[] = [];
  if (Array.isArray(record.connections)) {
    for (const item of record.connections) {
      const connection = asRecord(item);
      const id = connection ? text(connection.conn_id) : "";
      if (!connection || !id) continue;
      connections.push({ id, name: text(connection.name) || text(connection.org_name) });
    }
  }
  const nameOf = new Map(connections.map((connection) => [connection.id, connection.name]));
  const accounts: SimplefinAccount[] = [];
  if (Array.isArray(record.accounts)) {
    for (const item of record.accounts) {
      const account = asRecord(item);
      const id = account ? text(account.id) : "";
      if (!account || !id) continue;
      const connectionId = text(account.conn_id) || null;
      // Protocol 1 put the bank on the account as `org`.
      const org = asRecord(account.org);
      accounts.push({
        id,
        name: text(account.name),
        connectionId,
        institution:
          (connectionId ? nameOf.get(connectionId) : undefined) ||
          (org ? text(org.name) || text(org.domain) : ""),
        currency: text(account.currency),
        balance: numeric(account.balance),
        availableBalance: numeric(account["available-balance"]) || null,
        balanceDate: seconds(account["balance-date"]),
        transactions: readTransactions(account.transactions),
      });
    }
  }
  return { accounts, connections, problems: readProblems(record) };
}

// One request for accounts, balances and (unless balancesOnly) transactions.
// A problem with one bank or account comes back in `problems`. Only a failure
// of the whole request throws.
export async function fetchAccounts(
  access: SimplefinAccess,
  window: FetchWindow = {},
  fetchImpl: FetchLike = fetch,
): Promise<SimplefinAccountSet> {
  const query = new URLSearchParams({ version: "2" });
  if (window.startDate !== undefined) query.set("start-date", String(Math.floor(window.startDate)));
  if (window.endDate !== undefined) query.set("end-date", String(Math.floor(window.endDate)));
  if (window.balancesOnly) query.set("balances-only", "1");
  for (const id of window.accountIds ?? []) query.append("account", id);

  let response: Response;
  try {
    response = await fetchImpl(`${access.origin}${access.path}/accounts?${query.toString()}`, {
      method: "GET",
      headers: { Authorization: access.authorization, Accept: "application/json" },
      signal: AbortSignal.timeout(SIMPLEFIN_TIMEOUT_MS),
    });
  } catch {
    // The underlying error can carry the request, so it is not passed on.
    throw new SimplefinError("unavailable", "SimpleFIN could not be reached.");
  }
  if (response.status === 403) {
    throw new SimplefinError(
      "revoked",
      "SimpleFIN refused the access: it was revoked or is no longer valid. Claim a new setup token.",
    );
  }
  if (response.status === 402) {
    throw new SimplefinError("payment", "SimpleFIN says payment is required. Check the subscription.");
  }
  if (!response.ok) {
    throw new SimplefinError("unavailable", `SimpleFIN answered with HTTP ${response.status}.`);
  }
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new SimplefinError("unavailable", "SimpleFIN answered with something that is not JSON.");
  }
  return readAccountSet(body);
}
