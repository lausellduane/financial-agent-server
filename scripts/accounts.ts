// Lists the synced accounts and sets what each is used for, on the server.
//
//   accounts.ts list
//   accounts.ts set <number> <cash|card|ignored>
//
// The number is the one `list` shows. Run by `finance-accounts`, as the
// ledger's own user, with LEDGER_DB naming the ledger. It shows no amounts.
// Setting a role stores nothing by itself: the next sync fetches the history.
import { openNodeLedger } from "../node-ledger.js";
import { quietOnClosedPipe } from "../plan-cli.js";

// `finance-accounts | head` closes the pipe early: stop without a stack trace.
quietOnClosedPipe(process.stdout, () => process.exit(process.exitCode ?? 0));
quietOnClosedPipe(process.stderr, () => process.exit(process.exitCode ?? 0));

const location = process.env.LEDGER_DB?.trim();
if (!location) {
  console.error("LEDGER_DB is not set, so there is no ledger to open.");
  process.exit(2);
}

const [command, pick, role] = process.argv.slice(2);
const { store, close } = await openNodeLedger(location);
try {
  const accounts = store.listAccounts();
  if (command === "set") {
    const account = accounts[Number(pick) - 1];
    if (!account || !/^\d+$/.test(pick ?? "")) {
      console.error(`There is no account number ${pick ?? ""}. Run "list" to see the numbers.`);
      process.exitCode = 1;
    } else if (role !== "cash" && role !== "card" && role !== "ignored") {
      console.error("The role must be cash, card or ignored.");
      process.exitCode = 1;
    } else {
      store.setAccount(account.id, { role });
      console.log(`${account.institution} / ${account.name} is now: ${role}`);
      if (role !== "ignored") console.log("Its history arrives with the next sync.");
    }
  } else if (command === "list" || command === undefined) {
    if (!accounts.length) {
      console.log("No accounts yet. They appear after the first sync.");
    }
    accounts.forEach((account, index) => {
      const state = account.role ?? "no role yet (nothing is stored)";
      const synced = account.earliestSynced ? `, synced back to ${account.earliestSynced}` : "";
      const balance = account.balance ? `, balance read ${account.balance.fetchedAt.slice(0, 10)}` : "";
      console.log(`${index + 1}. ${account.institution} / ${account.name}: ${state}${synced}${balance}`);
    });
  } else {
    console.error('Use "list", or "set <number> <cash|card|ignored>".');
    process.exitCode = 1;
  }
} finally {
  close();
}
