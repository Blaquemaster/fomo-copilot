import type pg from "pg";

/** Collection requests, not trade fees. The worker cannot edit or reset these counters. */
export async function migrateQuoteBudget(client: pg.PoolClient): Promise<void> {
  await client.query(`
    create table if not exists outcome_quote_day (
      day date primary key,
      minute_limit integer not null check (minute_limit between 0 and 24),
      day_limit integer not null check (day_limit between 0 and 2000),
      used integer not null default 0 check (used >= 0),
      denied bigint not null default 0,
      last_denial text,
      updated_at timestamptz not null default clock_timestamp()
    );
    create table if not exists outcome_quote_request (
      id bigserial primary key,
      day date not null references outcome_quote_day(day),
      reserved_at timestamptz not null,
      collector text not null
    );
    create index if not exists outcome_quote_request_time_idx
      on outcome_quote_request(reserved_at);

    create or replace function reserve_outcome_quote(p_minute integer, p_day integer)
    returns table(allowed boolean, reason text, used integer, remaining integer,
                  retry_at timestamptz)
    language plpgsql security definer
    set search_path = pg_catalog, public, pg_temp as $$
    declare
      stamp timestamptz;
      today date;
      budget public.outcome_quote_day%rowtype;
      recent integer;
      next_minute timestamptz;
      refused text;
      retry timestamptz;
    begin
      if p_minute is null or p_minute < 0 or p_minute > 24
         or p_day is null or p_day < 0 or p_day > 2000 then
        raise exception 'outcome quote limits exceed collection ceilings';
      end if;
      -- One lock covers both sides of UTC midnight and competing/restarted processes.
      perform pg_catalog.pg_advisory_xact_lock(19375, 2);
      stamp := clock_timestamp();
      today := timezone('UTC', stamp)::date;
      insert into public.outcome_quote_day(day, minute_limit, day_limit)
        values(today, p_minute, p_day) on conflict(day) do nothing;
      select * into strict budget from public.outcome_quote_day b
        where b.day=today for update;
      select count(*)::integer, min(r.reserved_at) + interval '60 seconds'
        into recent, next_minute
        from public.outcome_quote_request r
        where r.reserved_at > stamp - interval '60 seconds';
      retry := (today + 1)::timestamp at time zone 'UTC';
      if budget.minute_limit <> p_minute or budget.day_limit <> p_day then
        refused := 'configuration_changed';
      elsif budget.used >= budget.day_limit then
        refused := 'daily_limit';
      elsif recent >= budget.minute_limit then
        refused := 'minute_limit';
        retry := coalesce(next_minute, stamp + interval '60 seconds');
      end if;
      if refused is not null then
        update public.outcome_quote_day b set denied=b.denied+1,
          last_denial=refused, updated_at=stamp where b.day=today;
        return query select false, refused, budget.used,
          greatest(0,budget.day_limit-budget.used), retry;
        return;
      end if;
      -- Reserve before any transmission. A timeout, malformed response, cancelled send
      -- or crash never refunds a unit whose transmission cannot be disproved.
      insert into public.outcome_quote_request(day,reserved_at,collector)
        values(today,stamp,session_user);
      update public.outcome_quote_day b set used=b.used+1,
        last_denial=null, updated_at=stamp where b.day=today;
      return query select true, null::text, budget.used+1,
        budget.day_limit-budget.used-1, null::timestamptz;
    end $$;
    revoke all on function reserve_outcome_quote(integer, integer) from public;
  `);
}
