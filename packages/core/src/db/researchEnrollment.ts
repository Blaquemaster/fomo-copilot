import type pg from "pg";

/** Research opportunities never create execution authorizations or spend reservations. */
export async function migrateResearchEnrollment(client: pg.PoolClient): Promise<void> {
  await client.query(`
    create table if not exists research_run (
      id text primary key,
      config jsonb not null,
      config_hash text not null,
      registered_at timestamptz not null default clock_timestamp()
    );
    create table if not exists research_batch (
      run_id text not null references research_run(id),
      id text not null,
      observed_at timestamptz not null,
      decided_at timestamptz not null,
      result jsonb not null,
      primary key(run_id,id),
      unique(run_id,id,decided_at)
    );
    create table if not exists research_enrollment (
      run_id text not null references research_run(id),
      mint text not null,
      batch_id text not null,
      decision_id text not null references phasec_screen_decision(id),
      arm text not null check(arm in ('wallet','screened_control','pre_screen')),
      decided_at timestamptz not null,
      entry_due_at timestamptz not null,
      latest_entry_at timestamptz not null,
      allocated_usd numeric not null check(allocated_usd=20),
      exit_delay_seconds integer not null check(exit_delay_seconds=3600),
      during_pause boolean not null,
      facts jsonb not null,
      primary key(run_id,mint),
      unique(run_id,mint,arm),
      foreign key(run_id,batch_id,decided_at) references research_batch(run_id,id,decided_at),
      check(entry_due_at=decided_at+interval '180 seconds'),
      check(latest_entry_at=entry_due_at+interval '60 seconds')
    );
    create table if not exists research_match (
      run_id text not null,
      wallet_mint text not null,
      wallet_arm text not null default 'wallet' check(wallet_arm='wallet'),
      kind text not null check(kind in ('screened_control','pre_screen')),
      comparator_mint text,
      tier text not null check(tier in ('exact','age_adjacent','liquidity_wider','unmatched')),
      liquidity_gap double precision,
      reason text,
      primary key(run_id,wallet_mint,kind),
      unique(run_id,comparator_mint),
      foreign key(run_id,wallet_mint,wallet_arm) references research_enrollment(run_id,mint,arm),
      foreign key(run_id,comparator_mint,kind) references research_enrollment(run_id,mint,arm),
      check(comparator_mint is null or comparator_mint<>wallet_mint),
      check((comparator_mint is null)=(tier='unmatched'))
    );
    create or replace function research_record_immutable() returns trigger
    language plpgsql set search_path=pg_catalog, public, pg_temp as $$
    begin
      raise exception 'research enrollment is immutable' using errcode='42501';
    end $$;
    do $$ declare item text; begin
      foreach item in array array['research_run','research_batch','research_enrollment','research_match'] loop
        execute format('drop trigger if exists research_record_immutable on %I',item);
        execute format('create trigger research_record_immutable before update or delete on %I
          for each row execute function research_record_immutable()',item);
      end loop;
    end $$;
  `);
}
