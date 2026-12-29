// Claims a SimpleFIN setup token.
//
// Reads the setup token from standard input and writes the Access URL to
// standard output, and nothing else there. It is meant to be run by
// `finance-simplefin-claim` on the server, which keeps both off the screen
// and puts the Access URL into the server's settings. A setup token can be
// claimed once.
import { SimplefinError, claimSetupToken } from "../simplefin.js";

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8").trim();
}

const token = await readStdin();
if (!token) {
  console.error("No setup token was given.");
  process.exit(2);
}
try {
  process.stdout.write(await claimSetupToken(token));
} catch (error) {
  console.error(error instanceof SimplefinError ? error.message : "The claim failed.");
  process.exit(1);
}
