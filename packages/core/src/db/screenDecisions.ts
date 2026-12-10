import type pg from "pg";
import type { CandidateLogRow } from "../phasec/outcomes.js";

/** Call inside the transaction which owns the decision's downstream records. */
export async function recordScreenDecision(
  client: pg.PoolClient,
  row: CandidateLogRow,
  at: Date,
): Promise<string> {
  const body = JSON.stringify({ ...row, decidedAt: at.toISOString() });
  const history = await client.query<{ id: string }>(
    `with source as (
       select 'decision:'||encode(sha256(convert_to($1::jsonb::text,'UTF8')),'hex') as id
     ), saved as (
       insert into phasec_screen_decision
         (id,mint,stage,decided_at,verdict,group_name,body,source)
       select source.id,$2,$3,$4,$5,$6,$1::jsonb,'screen' from source
       on conflict(id) do nothing
     ) select id from source`,
    [body, row.mint, row.stage, at.toISOString(), row.verdict, row.group],
  );
  const id = history.rows[0]?.id;
  if (!id) throw new Error("screen decision identity missing");
  return id;
}

/** Decision history is evidence. Only a selected admission owns the mint's quote plan. */
export async function migrateScreenDecisions(client: pg.PoolClient): Promise<void> {
  await client.query(`
    create table if not exists phasec_screen_decision (
      id text primary key,
      mint text not null,
      stage text not null,
      decided_at timestamptz not null,
      verdict text not null,
      group_name text not null,
      body jsonb not null,
      source text not null check (source in ('screen', 'legacy_candidate')),
      recorded_at timestamptz not null default clock_timestamp()
    );
    create index if not exists phasec_screen_decision_mint_time_idx
      on phasec_screen_decision(mint, decided_at);
    create or replace function screen_decision_immutable() returns trigger
    language plpgsql set search_path=pg_catalog, public, pg_temp as $$
    begin
      raise exception 'screen decision history is immutable' using errcode='42501';
    end $$;
    drop trigger if exists screen_decision_immutable on phasec_screen_decision;
    create trigger screen_decision_immutable before update or delete on phasec_screen_decision
      for each row execute function screen_decision_immutable();
  `);
  const applied = await client.query(
    "select 1 from schema_migrations where id='039_screen_decisions'",
  );
  if (!applied.rowCount) {
    // Preserve every pre-upgrade record, including outcomes. Nothing is deleted or rewritten
    // except the new selection flag. A row with a plan or enrollment keeps its original slot.
    await client.query(`
      insert into phasec_screen_decision
        (id,mint,stage,decided_at,verdict,group_name,body,source)
      select 'legacy:'||c.id::text,c.mint,c.stage,c.pass_at,c.verdict,c.group_name,
             to_jsonb(c),'legacy_candidate'
      from phasec_candidate c on conflict(id) do nothing;
      update phasec_candidate c set is_admission=false
      where not (c.verdict='pass' and not c.recorded_only)
        and not exists (select 1 from phasec_execution x where x.mint=c.mint)
        and not exists (select 1 from frozen_enrollment e
                        where e.id='exec:candidate:'||c.id::text);
    `);
  }
  await client.query(`
    -- Content-addressed linkage is committed with the history row by the admission writer.
    -- No FK: older scoped exports include candidates but not this new evidence table.
    alter table phasec_candidate add column if not exists decision_id text;
    create unique index if not exists phasec_candidate_decision_idx
      on phasec_candidate(decision_id);
    drop index if exists phasec_candidate_mint_idx;
    create unique index if not exists phasec_candidate_admission_mint_idx
      on phasec_candidate(mint) where is_admission;
  `);
}
