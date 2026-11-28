import type pg from "pg";

import { creatorRecord, type CreatorRecord } from "./record.js";

export interface CreatorFacts {
  launches: readonly { creator: string; mint: string }[];
  sales: readonly { creator: string; mint: string; signature: string }[];
  funding: readonly { funder: string; wallet: string }[];
}

/** Holdings, sales, launches, and shared-funder links from stored rows. A shared funder is not common control. */
export function creatorSnapshots(facts: CreatorFacts): CreatorRecord[] {
  const byCreator = new Map<
    string,
    { launches: string[]; sales: { mint: string; signature: string }[] }
  >();
  const ensure = (creator: string) => {
    const found = byCreator.get(creator);
    if (found) return found;
    const created = {
      launches: [] as string[],
      sales: [] as { mint: string; signature: string }[],
    };
    byCreator.set(creator, created);
    return created;
  };
  for (const launch of facts.launches) ensure(launch.creator).launches.push(launch.mint);
  for (const sale of facts.sales) ensure(sale.creator).sales.push(sale);
  const creators = [...byCreator.keys()];
  return creators.map((creator) => {
    const row = ensure(creator);
    const sold = new Set(row.sales.map((sale) => sale.mint));
    const holdings = [...new Set([...row.launches, ...row.sales.map((sale) => sale.mint)])].filter(
      (mint) => !sold.has(mint),
    );
    const shared = facts.funding
      .filter((link) => link.funder === creator || link.wallet === creator)
      .map((link) => (link.funder === creator ? link.wallet : link.funder))
      .filter((other) => other !== creator);
    return creatorRecord({
      creator,
      holdings,
      sales: [...new Set(row.sales.map((sale) => sale.mint))],
      launches: [...new Set(row.launches)],
      sharedFunderWith: [...new Set(shared)],
    });
  });
}

export async function collectCreatorRecords(
  pool: pg.Pool,
  now: Date,
): Promise<{
  creators: number;
  holdings: number;
  sales: number;
  launches: number;
  relationships: number;
}> {
  const launches = await pool.query<{ creator: string; mint: string }>(
    "select creator, mint from pump_coin where creator is not null",
  );
  const sales = await pool.query<{ creator: string; mint: string; signature: string }>(
    `select trader as creator, mint, signature
     from pump_trade
     where side = 'sell' and is_creator and trader is not null`,
  );
  const funding = await pool.query<{ funder: string; wallet: string }>(
    "select funder, wallet from wallet_shared_funding",
  );
  const snapshots = creatorSnapshots({
    launches: launches.rows,
    sales: sales.rows,
    funding: funding.rows,
  });
  let holdingCount = 0;
  let saleCount = 0;
  let launchCount = 0;
  let relationshipCount = 0;
  for (const snapshot of snapshots) {
    for (const mint of snapshot.launches) {
      await pool.query(
        `insert into creator_launch (creator, mint, recorded_at) values ($1,$2,$3)
         on conflict (creator, mint) do update set recorded_at = excluded.recorded_at`,
        [snapshot.creator, mint, now],
      );
      launchCount += 1;
    }
    const sold = new Set(snapshot.sales);
    for (const mint of [...snapshot.holdings, ...snapshot.sales]) {
      const status = sold.has(mint) ? "sold" : "observed_unsold";
      if (status === "observed_unsold") holdingCount += 1;
      await pool.query(
        `insert into creator_holding (creator, mint, status, recorded_at) values ($1,$2,$3,$4)
         on conflict (creator, mint) do update set status = excluded.status, recorded_at = excluded.recorded_at`,
        [snapshot.creator, mint, status, now],
      );
    }
    for (const sale of sales.rows.filter((row) => row.creator === snapshot.creator)) {
      await pool.query(
        `insert into creator_sale (creator, mint, signature, recorded_at) values ($1,$2,$3,$4)
         on conflict (signature) do update set recorded_at = excluded.recorded_at`,
        [sale.creator, sale.mint, sale.signature, now],
      );
      saleCount += 1;
    }
    for (const relationship of snapshot.relationships) {
      await pool.query(
        `insert into creator_relationship (creator, other_wallet, evidence, common_control, recorded_at)
         values ($1,$2,$3,false,$4)
         on conflict (creator, other_wallet, evidence) do update set recorded_at = excluded.recorded_at`,
        [relationship.creator, relationship.other, relationship.evidence, now],
      );
      relationshipCount += 1;
    }
  }
  return {
    creators: snapshots.length,
    holdings: holdingCount,
    sales: saleCount,
    launches: launchCount,
    relationships: relationshipCount,
  };
}
