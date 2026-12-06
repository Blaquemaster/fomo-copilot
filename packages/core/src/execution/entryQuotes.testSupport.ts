/**
 * Test support only. Integration tests stand in for the quote service: before each executor
 * pass they record a reference and an order through record_entry_quotes, connected as the
 * database owner (never as the executor). Production has no such path; the executor reads
 * quotes and cannot write them.
 */
import pg from "pg";

import { runExecutorOnce as runExecutorPass } from "../workflow/servicePass.js";
import { sizeEntryLamports } from "./entrySizing.js";

/**
 * One SOL in USDC atoms used by the stand-in quote service. It sizes an entry to 1,000,000
 * lamports, the size the integration fixtures sign.
 */
export const TEST_SOL_USDC_ATOMS = "19980000000";

const owners = new Map<string, pg.Pool>();

function ownerPoolFor(pool: pg.Pool): pg.Pool {
  const base = process.env["PHASEC_TEST_DATABASE_URL"];
  const target = (pool as unknown as { options: { connectionString?: string } }).options
    .connectionString;
  if (!base || !target) throw new Error("test quotes need PHASEC_TEST_DATABASE_URL");
  const url = new URL(base);
  url.pathname = new URL(target).pathname;
  const key = url.toString();
  let owner = owners.get(key);
  if (!owner) {
    owner = new pg.Pool({ connectionString: key, max: 2, allowExitOnIdle: true });
    owners.set(key, owner);
  }
  return owner;
}

/** Records fresh entry quotes for every qualified mint, as the owner. */
export async function recordTestEntryQuotes(
  pool: pg.Pool,
  options: { solUsdcAtoms?: string; tokensPerLamport?: bigint; mints?: readonly string[] } = {},
): Promise<void> {
  const owner = ownerPoolFor(pool);
  const solUsdc = options.solUsdcAtoms ?? TEST_SOL_USDC_ATOMS;
  const lamports = sizeEntryLamports({ usdcAtomsOut: solUsdc });
  if (lamports === null) throw new Error("test reference does not size");
  const out = (lamports * (options.tokensPerLamport ?? 1n)).toString();
  const mints = options.mints
    ? { rows: options.mints.map((mint) => ({ mint })) }
    : await owner.query<{ mint: string }>(
        `select distinct q.mint from qualification q
         where not exists (
           select 1 from reference_quote o
           where o.kind = 'order' and o.output_mint = q.mint
             and o.request_at >= clock_timestamp() - interval '5 seconds'
             and not exists (select 1 from risk_authorization a where a.order_quote_id = o.id)
         )`,
      );
  for (const { mint } of mints.rows) {
    // A mint the quote service would refuse (for example WSOL itself) gets no quote.
    await owner
      .query(
        `select record_entry_quotes($1, $2, clock_timestamp(), clock_timestamp(), null, 'test-ref',
                                  $3, $4, clock_timestamp(), clock_timestamp(), null, 'test-order',
                                  'test')`,
        [mint, solUsdc, lamports.toString(), out],
      )
      .catch(() => undefined);
  }
}

/** runExecutorOnce with the stand-in quote service run first. */
export async function runExecutorOnce(
  pool: pg.Pool,
  input: Parameters<typeof runExecutorPass>[1],
): ReturnType<typeof runExecutorPass> {
  await recordTestEntryQuotes(pool);
  return runExecutorPass(pool, input);
}
