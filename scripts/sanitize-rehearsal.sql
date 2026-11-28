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
  end loop;
end
$sanitize$;
