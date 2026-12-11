import { readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const source = readFileSync(path.join(root, "packages/core/src/db/ingest.ts"), "utf8");
const start = source.indexOf("export async function migrate");
if (start < 0) {
  process.stderr.write("sequence stopped: packaged migrate function was not found\n");
  process.exit(1);
}
const ids = [];
const seen = new Set();
for (const match of source.slice(start).matchAll(/\["(0\d{2}_[a-z0-9_]+)"\]/g)) {
  const id = match[1];
  if (id === undefined || seen.has(id)) continue;
  seen.add(id);
  ids.push(id);
}
if (ids.length === 0 || ids.at(-1) !== "041_research_observations") {
  process.stderr.write(
    "sequence stopped: migration registry does not end at 041_research_observations\n",
  );
  process.exit(1);
}
const required = [
  "031_run_identity",
  "032_completion_records",
  "033_owner_records",
  "034_execution_records",
  "035_market_evidence",
  "036_startup_halt",
  "037_receipt_fee_evidence",
  "038_outcome_quote_budget",
  "039_screen_decisions",
  "040_research_enrollment",
  "041_research_observations",
];
const tail = ids.slice(ids.indexOf("031_run_identity"));
if (tail.join(",") !== required.join(",")) {
  process.stderr.write(
    "sequence stopped: migrations 031 through 041 are missing or out of order\n",
  );
  process.exit(1);
}
if (process.argv.includes("--last")) process.stdout.write(`${ids.at(-1)}\n`);
else process.stdout.write(`${JSON.stringify(ids)}\n`);
