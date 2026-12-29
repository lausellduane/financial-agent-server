// The plan, from the server's shell: review suggestions, set card payments,
// add and change items, and see today's alert without sending it.
//
// Run by `finance-plan`, as the ledger's own user, with LEDGER_DB naming the
// ledger. `finance-plan help` lists the commands. It shows amounts. It calls
// no model and sends nothing.
import { openNodeLedger } from "../node-ledger.js";
import { quietOnClosedPipe, runPlanCommand } from "../plan-cli.js";
import { toPlanTxs } from "../server.js";

// `finance-plan | head` closes the output early. That is not an error.
quietOnClosedPipe(process.stdout, () => process.exit(process.exitCode ?? 0));
quietOnClosedPipe(process.stderr, () => process.exit(process.exitCode ?? 0));

const location = process.env.LEDGER_DB?.trim();
if (!location) {
  console.error("LEDGER_DB is not set, so there is no ledger to open.");
  process.exit(2);
}

const { store, close } = await openNodeLedger(location);
try {
  const result = runPlanCommand(store, toPlanTxs(store.load().records), process.argv.slice(2));
  const print = result.code === 0 ? console.log : console.error;
  for (const line of result.lines) print(line);
  process.exitCode = result.code;
} finally {
  close();
}
