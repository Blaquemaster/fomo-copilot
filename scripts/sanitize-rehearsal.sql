-- Redact credentials in place. Keep every row, identifier, timestamp, and null.
-- This file must not remove rows.

create table if not exists rehearsal_sanitization (
  id bigserial primary key,
  relation text not null,
  column_name text not null,
  rows_changed integer not null,
  note text not null,
  recorded_at timestamptz not null
);

insert into rehearsal_sanitization (relation, column_name, rows_changed, note, recorded_at)
select 'risk_control', 'mode', count(*)::integer,
       'mode set to signing_halt from ' || mode, now()
from risk_control
where mode <> 'signing_halt'
group by mode;

update risk_control set mode = 'signing_halt' where mode <> 'signing_halt';

do $sanitize$
declare
  rec record;
  changed integer;
begin
  for rec in
    select table_name, column_name
    from information_schema.columns
    where table_schema = 'public'
      and data_type in ('text', 'character varying')
      and table_name <> 'rehearsal_sanitization'
  loop
    execute format(
      'update %I set %I = regexp_replace(%I, %L, %L, %L) where %I ~ %L',
      rec.table_name,
      rec.column_name,
      rec.column_name,
      'postgres://[^[:space:]]+:[^[:space:]]+@',
      'postgres://redacted@',
      'g',
      rec.column_name,
      'postgres://[^[:space:]]+:[^[:space:]]+@'
    );
    get diagnostics changed = row_count;
    if changed > 0 then
      insert into rehearsal_sanitization (relation, column_name, rows_changed, note, recorded_at)
      values (rec.table_name, rec.column_name, changed, 'redacted connection userinfo', now());
    end if;

    execute format(
      'update %I set %I = regexp_replace(%I, %L, %L, %L) where %I ~ %L',
      rec.table_name,
      rec.column_name,
      rec.column_name,
      '[0-9]{6,}:[A-Za-z0-9_-]{20,}',
      'redacted-token',
      'g',
      rec.column_name,
      '[0-9]{6,}:[A-Za-z0-9_-]{20,}'
    );
    get diagnostics changed = row_count;
    if changed > 0 then
      insert into rehearsal_sanitization (relation, column_name, rows_changed, note, recorded_at)
      values (rec.table_name, rec.column_name, changed, 'redacted bot token', now());
    end if;

    execute format(
      'update %I set %I = %L where %I like %L',
      rec.table_name,
      rec.column_name,
      'redacted-key',
      rec.column_name,
      '%PRIVATE KEY%'
    );
    get diagnostics changed = row_count;
    if changed > 0 then
      insert into rehearsal_sanitization (relation, column_name, rows_changed, note, recorded_at)
      values (rec.table_name, rec.column_name, changed, 'redacted private key', now());
    end if;

    execute format(
      'update %I set %I = regexp_replace(%I, %L, %L, %L) where %I ~ %L',
      rec.table_name,
      rec.column_name,
      rec.column_name,
      'session[=:][A-Za-z0-9._-]{16,}',
      'session=redacted',
      'g',
      rec.column_name,
      'session[=:][A-Za-z0-9._-]{16,}'
    );
    get diagnostics changed = row_count;
    if changed > 0 then
      insert into rehearsal_sanitization (relation, column_name, rows_changed, note, recorded_at)
      values (rec.table_name, rec.column_name, changed, 'redacted session', now());
    end if;

    execute format(
      'update %I set %I = regexp_replace(%I, %L, %L, %L) where %I ~ %L',
      rec.table_name,
      rec.column_name,
      rec.column_name,
      '"chat_id"\s*:\s*-?[0-9]+',
      '"chat_id":0',
      'g',
      rec.column_name,
      '"chat_id"\s*:\s*-?[0-9]+'
    );
    get diagnostics changed = row_count;
    if changed > 0 then
      insert into rehearsal_sanitization (relation, column_name, rows_changed, note, recorded_at)
      values (rec.table_name, rec.column_name, changed, 'redacted notification destination', now());
    end if;
  end loop;

  for rec in
    select table_name, column_name
    from information_schema.columns
    where table_schema = 'public'
      and data_type = 'jsonb'
      and table_name <> 'rehearsal_sanitization'
  loop
    execute format(
      'update %I set %I = regexp_replace(%I::text, %L, %L, %L)::jsonb where %I::text ~ %L',
      rec.table_name,
      rec.column_name,
      rec.column_name,
      '[0-9]{6,}:[A-Za-z0-9_-]{20,}',
      'redacted-token',
      'g',
      rec.column_name,
      '[0-9]{6,}:[A-Za-z0-9_-]{20,}'
    );
    get diagnostics changed = row_count;
    if changed > 0 then
      insert into rehearsal_sanitization (relation, column_name, rows_changed, note, recorded_at)
      values (rec.table_name, rec.column_name, changed, 'redacted token in json', now());
    end if;
  end loop;
end
$sanitize$;

-- The same address always becomes the same alias, so cohort joins stay intact.
-- Public trade payloads and transaction signatures are not rewritten.
create or replace function rehearsal_cohort_alias(address text)
returns text
language sql
immutable
as $$
  select case
    when address is null or address like 'cohort-%' then address
    else 'cohort-' || substr(md5(address), 1, 16)
  end
$$;

do $cohort$
declare
  changed integer;
  rel text[];
  targets text[][] := array[
    array['tracked_wallet', 'address'],
    array['wallet_fill', 'wallet'],
    array['wallet_early_buy', 'wallet'],
    array['wallet_early_buy', 'funder'],
    array['wallet_measure', 'wallet'],
    array['wallet_evidence_report', 'wallet'],
    array['wallet_shared_funding', 'wallet'],
    array['wallet_shared_funding', 'funder']
  ];
begin
  foreach rel slice 1 in array targets loop
    if to_regclass(format('%I.%I', 'public', rel[1])) is null then
      continue;
    end if;
    if not exists (
      select 1 from information_schema.columns
      where table_schema = 'public' and table_name = rel[1] and column_name = rel[2]
    ) then
      continue;
    end if;
    execute format(
      'update %I set %I = rehearsal_cohort_alias(%I) where %I is not null and %I not like %L',
      rel[1], rel[2], rel[2], rel[2], rel[2], 'cohort-%'
    );
    get diagnostics changed = row_count;
    insert into rehearsal_sanitization (relation, column_name, rows_changed, note, recorded_at)
    values (
      rel[1],
      rel[2],
      changed,
      'consistent cohort alias; public trade payloads were left unchanged',
      now()
    );
  end loop;
end
$cohort$;
