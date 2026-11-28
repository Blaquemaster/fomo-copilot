import type pg from "pg";

import { minuteAggregates } from "./minutes.js";
import { monitoredUniverse } from "./universe.js";

/** The ingestor calls this on a timer. It writes the current minute for the monitored universe. */
export async function syncMarketMinutes(pool: pg.Pool, now: Date): Promise<{ universe: number }> {
  const protectedRows = await pool.query<{ mint: string }>(
    `select mint from owner_position
     union
     select mint from phasec_position where closed_at is null`,
  );
  const recentRows = await pool.query<{ mint: string }>(
    `select mint from raw_events
     where mint is not null
     group by mint
     order by max(received_at) asc
     limit 1000`,
  );
  const universe = monitoredUniverse({
    recent: recentRows.rows.map((row) => row.mint),
    protectedMints: protectedRows.rows.map((row) => row.mint),
  });
  const minute = new Date(Math.floor(now.getTime() / 60_000) * 60_000);
  const next = new Date(minute.getTime() + 60_000);
  for (const mint of universe) {
    const events = await pool.query<{ observed_at: Date; kind: string }>(
      `select received_at as observed_at, event_kind as kind
       from raw_events
       where mint = $1 and received_at >= $2 and received_at < $3
         and (event_kind like '%buy%' or event_kind like '%sell%' or event_kind like '%swap%'
              or event_kind like '%liquidity%')`,
      [mint, minute, next],
    );
    for (const event of events.rows) {
      const kind = event.kind.includes("liquidity") ? "liquidity" : "swap";
      await pool.query(
        `insert into raw_market_evidence (mint, observed_at, volume, kind) values ($1,$2,1,$3)`,
        [mint, event.observed_at, kind],
      );
    }
    const bars = minuteAggregates({
      mint,
      from: minute,
      to: minute,
      trades: events.rows.map((event) => ({ at: event.observed_at, volume: 1 })),
      coveredMinutes: [minute],
    });
    const bar = bars[0];
    if (!bar) continue;
    await pool.query(
      `insert into minute_aggregate (mint, minute, volume, gap)
       values ($1,$2,$3,$4)
       on conflict (mint, minute) do update set volume = excluded.volume, gap = excluded.gap`,
      [mint, bar.minute, bar.volume, bar.gap],
    );
  }
  return { universe: universe.length };
}
