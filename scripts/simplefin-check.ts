// Shows what SimpleFIN returns for the linked accounts, without amounts.
//
// Reads the Access URL from standard input (or from SIMPLEFIN_ACCESS_URL when
// run by hand in development). Run by `finance-simplefin-check` on the server.
//
//   --balances        accounts and balances only (one request)
//   --history         also walk back in 90-day windows, up to a year, and say
//                     how far back each account goes (up to 4 more requests)
//   --no-descriptions leave out how money-in rows read
//
// Each run uses requests from SimpleFIN's daily allowance (24), so run it a
// few times, not in a loop.
import {
  SimplefinError,
  fetchAccounts,
  parseAccessUrl,
  type SimplefinAccountSet,
} from "../simplefin.js";
import { describeAccountSet, earliestByAccount } from "../simplefin-report.js";

const DAY = 86_400;

async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) return "";
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8").trim();
}

const flags = new Set(process.argv.slice(2));
const raw = (await readStdin()) || (process.env.SIMPLEFIN_ACCESS_URL ?? "").trim();
if (!raw) {
  console.error("No SimpleFIN access is set. Claim a setup token first.");
  process.exit(2);
}

try {
  const access = parseAccessUrl(raw);
  const now = Math.floor(Date.now() / 1000);
  if (flags.has("--balances")) {
    console.log(describeAccountSet(await fetchAccounts(access, { balancesOnly: true })));
    process.exit(0);
  }
  const recent = await fetchAccounts(access, { startDate: now - 30 * DAY, endDate: now + DAY });
  console.log("Last 30 days");
  console.log(describeAccountSet(recent, { descriptions: !flags.has("--no-descriptions") }));

  if (flags.has("--history")) {
    const sets: SimplefinAccountSet[] = [recent];
    // Four 90-day windows reach back about a year. Stop at the first empty one.
    for (let step = 0; step < 4; step += 1) {
      const end = now - step * 90 * DAY;
      const older = await fetchAccounts(access, { startDate: end - 90 * DAY, endDate: end });
      sets.push(older);
      if (!older.accounts.some((account) => account.transactions.length)) break;
    }
    console.log("\nHow far back each account goes (up to a year)");
    for (const { name, earliest } of earliestByAccount(sets).values()) {
      const when = earliest ? new Date(earliest * 1000).toISOString().slice(0, 10) : "no transactions";
      console.log(`  ${name}: ${when}`);
    }
  }
} catch (error) {
  console.error(error instanceof SimplefinError ? error.message : "The check failed.");
  process.exit(1);
}
