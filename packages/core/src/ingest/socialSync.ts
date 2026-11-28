import type pg from "pg";

import { SocialMeter } from "./socialMeter.js";
import { collectAdmittedMints } from "./socialCollect.js";

/** The ingestor calls this on a timer. The live cap stays zero. */
export async function syncSocialObservations(
  pool: pg.Pool,
  now: Date,
): Promise<{ mints: number; chargedReads: number }> {
  const recent = await pool.query<{ mint: string }>(
    `select mint from raw_events where mint is not null group by mint order by max(received_at) desc limit 200`,
  );
  const mints = recent.rows.map((row) => row.mint);
  const meter = new SocialMeter(20);
  const rows = collectAdmittedMints(mints, now);
  let charged = 0;
  for (const row of rows) {
    const read = meter.read({
      endpoint: "search",
      mint: row.observation.mint,
      posts: [],
      now: now.getTime(),
      cacheMs: 15 * 60 * 1000,
    });
    charged += read.chargedReads;
    await pool.query(
      `insert into social_observation (mint, observed_at, status, mentions)
       values ($1,$2,$3,$4)
       on conflict (mint, observed_at) do nothing`,
      [row.observation.mint, now, row.observation.status, row.observation.mentions],
    );
  }
  return { mints: mints.length, chargedReads: charged };
}
