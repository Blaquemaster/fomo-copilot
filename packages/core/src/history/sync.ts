import type pg from "pg";

import { minuteAggregates } from "./minutes.js";
import { monitoredUniverse } from "./universe.js";

export interface MinuteObservation {
  /** PUMP_SUBSCRIBE_TRADES. Without the trade stream no minute is observed. */
  tradesSubscribed: boolean;
}

/**
 * Connection after a minute ends is not mint or venue coverage. Without that evidence a
 * minute stays a gap and volume stays null, including when the trade stream is subscribed.
 */
export async function minuteObserved(
  _pool: pg.Pool,
  _minuteEnd: Date,
  _observation: MinuteObservation,
): Promise<boolean> {
  return false;
}

/**
 * The ingestor calls this on a timer. It writes the last complete minute for the monitored
 * universe. A minute counts as covered only when minuteObserved says so.
 */
export async function syncMarketMinutes(
  pool: pg.Pool,
  now: Date,
  observation: MinuteObservation,
): Promise<{ universe: number; observed: boolean }> {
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
  const next = new Date(Math.floor(now.getTime() / 60_000) * 60_000);
  const minute = new Date(next.getTime() - 60_000);
  const observed = await minuteObserved(pool, next, observation);
  for (const mint of universe) {
    const events = await pool.query<{
      observed_at: Date;
      kind: string;
      signature: string;
      event_index: number;
    }>(
      `select received_at as observed_at, event_kind as kind, signature, event_index
       from raw_events
       where mint = $1 and received_at >= $2 and received_at < $3
         and (event_kind like '%buy%' or event_kind like '%sell%' or event_kind like '%swap%'
              or event_kind like '%liquidity%')`,
      [mint, minute, next],
    );
    for (const event of events.rows) {
      const kind = event.kind.includes("liquidity") ? "liquidity" : "swap";
      // volume is 1 per event: an event count, not traded volume.
      await pool.query(
        `insert into raw_market_evidence (mint, observed_at, volume, kind, event_signature, event_index)
         values ($1,$2,1,$3,$4,$5)
         on conflict (event_signature, event_index) do nothing`,
        [mint, event.observed_at, kind, event.signature, event.event_index],
      );
    }
    const bars = minuteAggregates({
      mint,
      from: minute,
      to: minute,
      trades: observed ? events.rows.map((event) => ({ at: event.observed_at, volume: 1 })) : [],
      coveredMinutes: observed ? [minute] : [],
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
  return { universe: universe.length, observed };
}
