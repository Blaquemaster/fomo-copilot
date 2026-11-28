-- Rows eligible for the scoped export. Recent history plus one older example
-- for each venue, parser source, parser version, migration kind, and decode failure.
-- This statement does not remove rows.

create or replace function export_raw_event_ids(clock timestamptz)
returns setof bigint
language sql
stable
as $$
  select id from raw_events
  where received_at >= clock - interval '7 days'
  union
  (
    select distinct on (event_kind) id
    from raw_events
    where received_at < clock - interval '7 days'
    order by event_kind, received_at asc, id asc
  )
  union
  (
    select distinct on (program_id) id
    from raw_events
    where received_at < clock - interval '7 days'
    order by program_id, received_at asc, id asc
  )
  union
  (
    select distinct on (source) id
    from raw_events
    where received_at < clock - interval '7 days'
    order by source, received_at asc, id asc
  )
  union
  (
    select distinct on (payload->>'parserVersion') id
    from raw_events
    where received_at < clock - interval '7 days'
      and payload ? 'parserVersion'
    order by payload->>'parserVersion', received_at asc, id asc
  )
  union
  select id from raw_events
  where received_at < clock - interval '7 days'
    and (
      event_kind in ('pump_migrate', 'launchlab_migrate', 'dbc_migration_damm_v2')
      or signature in (select signature from decode_failure)
    );
$$;
