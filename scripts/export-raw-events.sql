-- Filtered raw_events copy. Read-only. This file creates no function, view, or table.
-- :clock is the snapshot transaction time, passed by psql -v clock=...
COPY (
  SELECT * FROM raw_events
  WHERE id IN (
    SELECT id FROM raw_events
    WHERE received_at >= timestamptz :'clock' - interval '7 days'
    UNION
    (
      SELECT DISTINCT ON (event_kind) id
      FROM raw_events
      WHERE received_at < timestamptz :'clock' - interval '7 days'
      ORDER BY event_kind, received_at ASC, id ASC
    )
    UNION
    (
      SELECT DISTINCT ON (program_id) id
      FROM raw_events
      WHERE received_at < timestamptz :'clock' - interval '7 days'
      ORDER BY program_id, received_at ASC, id ASC
    )
    UNION
    (
      SELECT DISTINCT ON (source) id
      FROM raw_events
      WHERE received_at < timestamptz :'clock' - interval '7 days'
      ORDER BY source, received_at ASC, id ASC
    )
    UNION
    (
      SELECT DISTINCT ON (payload->>'parserVersion') id
      FROM raw_events
      WHERE received_at < timestamptz :'clock' - interval '7 days'
        AND payload ? 'parserVersion'
      ORDER BY payload->>'parserVersion', received_at ASC, id ASC
    )
    UNION
    (
      SELECT DISTINCT ON (event_kind) id
      FROM raw_events
      WHERE received_at < timestamptz :'clock' - interval '7 days'
        AND event_kind IN ('pump_migrate', 'launchlab_migrate', 'dbc_migration_damm_v2')
      ORDER BY event_kind, received_at ASC, id ASC
    )
    UNION
    (
      SELECT DISTINCT ON (signature) id
      FROM raw_events
      WHERE received_at < timestamptz :'clock' - interval '7 days'
        AND signature IN (SELECT signature FROM decode_failure)
      ORDER BY signature, received_at ASC, id ASC
    )
  )
) TO STDOUT;
