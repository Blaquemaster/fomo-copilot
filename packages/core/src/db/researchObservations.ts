import type pg from "pg";

export async function migrateResearchObservations(client: pg.PoolClient): Promise<void> {
  await client.query(`
    create table if not exists research_observation (
      run_id text not null,
      mint text not null,
      label text not null check(label in ('entry','15m','30m','45m','60m')),
      due_at timestamptz not null,
      latest_at timestamptz not null,
      state text not null default 'pending' check(state in ('pending','quoted','unfilled','unresolved','late')),
      next_attempt_at timestamptz not null default clock_timestamp(),
      observed_at timestamptz,
      evidence jsonb,
      primary_net_return numeric check(primary_net_return is null),
      primary_eligible boolean not null default false check(not primary_eligible),
      primary key(run_id,mint,label),
      foreign key(run_id,mint) references research_enrollment(run_id,mint),
      check(latest_at>=due_at),
      check((state='pending')=(observed_at is null))
    );
    create index if not exists research_observation_due_idx on research_observation(due_at)
      where state='pending';
    create table if not exists research_quote_attempt (
      id uuid primary key,
      run_id text not null,
      mint text not null,
      label text not null,
      step text not null check(step in ('reference','buy','reverse','sell','valuation')),
      request jsonb not null,
      started_at timestamptz not null default clock_timestamp(),
      foreign key(run_id,mint,label) references research_observation(run_id,mint,label)
    );
    create table if not exists research_quote_response (
      attempt_id uuid primary key references research_quote_attempt(id),
      received_at timestamptz not null default clock_timestamp(),
      status text not null check(status in ('quote','http_error','transport_error','invalid_response')),
      http_status integer,
      body text,
      quote jsonb
    );
    create or replace function research_observation_guard() returns trigger
    language plpgsql set search_path=pg_catalog, public, pg_temp as $$
    declare expected_due timestamptz; expected_latest timestamptz;
    begin
      if tg_op='INSERT' then
        if new.state<>'pending' or new.observed_at is not null or new.evidence is not null then
          raise exception 'research observation must begin pending' using errcode='42501';
        end if;
        if new.label='entry' then
          select entry_due_at,latest_entry_at into expected_due,expected_latest
            from public.research_enrollment where run_id=new.run_id and mint=new.mint;
        else
          select observed_at+replace(new.label,'m','')::integer*interval '1 minute'
            into expected_due from public.research_observation
            where run_id=new.run_id and mint=new.mint and label='entry' and state='quoted';
          expected_latest:=expected_due+interval '3 minutes';
        end if;
        if expected_due is null or new.due_at<>expected_due or new.latest_at<>expected_latest then
          raise exception 'research observation clock is not bound to enrollment or entry' using errcode='22000';
        end if;
        return new;
      end if;
      if tg_op='DELETE' then raise exception 'research observation cannot be deleted' using errcode='42501'; end if;
      if old.state<>'pending' or new.run_id<>old.run_id or new.mint<>old.mint or new.label<>old.label
        or new.due_at<>old.due_at or new.latest_at<>old.latest_at then
        raise exception 'research observation is final or identity changed' using errcode='42501';
      end if;
      if new.state<>'pending' then
        new.observed_at:=clock_timestamp();
        if new.state='quoted' and (new.observed_at<new.due_at or new.observed_at>new.latest_at) then
          raise exception 'research quote outside observation window' using errcode='22000';
        end if;
      end if;
      return new;
    end $$;
    drop trigger if exists research_observation_guard on research_observation;
    create trigger research_observation_guard before insert or update or delete on research_observation
      for each row execute function research_observation_guard();
    do $$ declare item text; begin
      foreach item in array array['research_quote_attempt','research_quote_response'] loop
        execute format('drop trigger if exists research_record_immutable on %I',item);
        execute format('create trigger research_record_immutable before update or delete on %I
          for each row execute function research_record_immutable()',item);
      end loop;
    end $$;
  `);
}
