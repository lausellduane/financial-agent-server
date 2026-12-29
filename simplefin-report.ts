import type { SimplefinAccount, SimplefinAccountSet } from "./simplefin.js";

// A plain-text description of what SimpleFIN returned, for checking a new
// bank connection by eye. It shows the shape of the data and never an amount:
// balances are reduced to their sign, and digits in descriptions are masked.

function day(seconds: number): string {
  if (!seconds) return "unknown";
  return new Date(seconds * 1000).toISOString().slice(0, 10);
}

function sign(amount: string): string {
  if (!amount) return "not given";
  const value = Number(amount);
  if (value > 0) return "positive";
  if (value < 0) return "negative";
  return "zero";
}

// Hides reference and account numbers that banks put in descriptions.
export function maskDigits(description: string): string {
  return description.replace(/\d/g, "#").replace(/\s+/g, " ").trim();
}

// The first two words of a description, digits masked: enough to tell kinds of
// rows apart ("PURCHASE INTO", "DEBIT CARD") without the rest.
function leadingWords(description: string): string {
  return maskDigits(description).split(" ").slice(0, 2).join(" ").toUpperCase();
}

function commonest(descriptions: string[], limit: number): [string, number][] {
  const counts = new Map<string, number>();
  for (const description of descriptions) {
    const key = leadingWords(description);
    if (key) counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, limit);
}

// How the available balance compares with the balance, as a share. It says
// whether the two are the same figure without showing either.
function availableShare(account: SimplefinAccount): string {
  if (account.availableBalance === null) return "not given";
  const balance = Number(account.balance);
  const available = Number(account.availableBalance);
  if (!account.balance || !Number.isFinite(balance) || !Number.isFinite(available)) return "given";
  if (available === balance) return "same as balance";
  if (balance === 0) return "differs from a zero balance";
  return `${Math.round((available / balance) * 100)}% of balance`;
}

export type DescribeOptions = {
  // List the distinct descriptions of money-in rows (how payments and refunds
  // read), with digits masked. Off leaves descriptions out entirely.
  descriptions?: boolean;
  maxDescriptions?: number;
};

function describeAccount(account: SimplefinAccount, options: DescribeOptions): string[] {
  const lines: string[] = [];
  const posted = account.transactions.filter((tx) => !tx.pending);
  const pending = account.transactions.length - posted.length;
  const moneyIn = posted.filter((tx) => Number(tx.amount) > 0);
  const moneyOut = posted.filter((tx) => Number(tx.amount) < 0);
  const dates = posted.map((tx) => tx.posted).sort((a, b) => a - b);
  const withTime = posted.filter((tx) => tx.transactedAt !== null).length;
  const blank = posted.filter((tx) => !tx.description.trim()).length;

  lines.push(`${account.institution || "(no bank name)"} / ${account.name || "(no account name)"}`);
  lines.push(
    `  currency ${account.currency || "not given"}; balance sign: ${sign(account.balance)}; ` +
      `available balance: ${availableShare(account)}; ` +
      `balance date: ${day(account.balanceDate)}`,
  );
  if (!account.transactions.length) {
    lines.push("  transactions: none in this window");
    return lines;
  }
  lines.push(
    `  transactions: ${posted.length} posted, ${pending} pending; ` +
      `earliest ${day(dates[0] ?? 0)}, latest ${day(dates[dates.length - 1] ?? 0)}`,
  );
  lines.push(`  money in: ${moneyIn.length} rows; money out: ${moneyOut.length} rows`);
  lines.push(
    `  time of purchase given on ${withTime} of ${posted.length}; empty descriptions: ${blank}`,
  );
  if (options.descriptions) {
    for (const [label, rows] of [["money-out", moneyOut], ["money-in", moneyIn]] as const) {
      if (!rows.length) continue;
      const kinds = commonest(rows.map((tx) => tx.description), 10)
        .map(([words, count]) => `${words} (${count})`)
        .join(", ");
      lines.push(`  commonest first words of ${label} rows: ${kinds}`);
    }
  }
  if (options.descriptions && moneyIn.length) {
    const distinct = [...new Set(moneyIn.map((tx) => maskDigits(tx.description)).filter(Boolean))];
    const shown = distinct.slice(0, options.maxDescriptions ?? 8);
    lines.push("  how money-in rows read (digits masked, amounts not shown):");
    for (const description of shown) lines.push(`    - ${description}`);
    if (distinct.length > shown.length) {
      lines.push(`    (and ${distinct.length - shown.length} more)`);
    }
  }
  return lines;
}

export function describeAccountSet(set: SimplefinAccountSet, options: DescribeOptions = {}): string {
  const lines: string[] = [];
  const banks = new Set(set.accounts.map((account) => account.institution).filter(Boolean));
  lines.push(`Accounts: ${set.accounts.length} across ${banks.size} bank(s)`);
  if (set.problems.length) {
    lines.push("Problems reported:");
    for (const problem of set.problems) {
      const where = problem.connectionId
        ? ` (connection ${set.connections.find((c) => c.id === problem.connectionId)?.name ?? "unknown"})`
        : problem.accountId
          ? ` (account ${set.accounts.find((a) => a.id === problem.accountId)?.name ?? "unknown"})`
          : "";
      lines.push(`  - ${problem.code}: ${problem.message}${where}`);
    }
  } else {
    lines.push("Problems reported: none");
  }
  for (const account of set.accounts) {
    lines.push("");
    lines.push(...describeAccount(account, options));
  }
  return lines.join("\n");
}

// Earliest posted date per account, merged across several fetched windows.
export function earliestByAccount(sets: SimplefinAccountSet[]): Map<string, { name: string; earliest: number }> {
  const out = new Map<string, { name: string; earliest: number }>();
  for (const set of sets) {
    for (const account of set.accounts) {
      const label = `${account.institution || "(no bank name)"} / ${account.name || "(no account name)"}`;
      for (const tx of account.transactions) {
        if (tx.pending || !tx.posted) continue;
        const known = out.get(account.id);
        if (!known || tx.posted < known.earliest) out.set(account.id, { name: label, earliest: tx.posted });
      }
      if (!out.has(account.id)) out.set(account.id, { name: label, earliest: 0 });
    }
  }
  return out;
}
