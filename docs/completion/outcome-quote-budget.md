# Outcome quote collection budget

The independent outcome worker reserves one request before every provider transmission. Migration
`038_outcome_quote_budget` keeps the allowance in PostgreSQL, so restarting the process or running
competing callers cannot reset it. A provider error, timeout or cancelled request does not refund
the reservation. A refused reservation or unavailable budget database sends nothing.

The internal ceilings are 24 requests per rolling 60 seconds and 2,000 requests per UTC day.
`OUTCOMES_QUOTES_PER_MINUTE` and `OUTCOMES_QUOTES_PER_DAY` can lower these ceilings, including to
zero. The first attempted request freezes both limits for that UTC day; a different configuration
is refused until the next day. A session cannot supply the budget's clock. These are collection
policy limits, not a statement about Jupiter's current plan, prices or service guarantees.

The allowance covers this process's SOL reference, entry, fill, exit, conversion and scheduled
horizon quote requests. A retry requires another reservation. When there are no pending horizon
observations or due legacy candidates, that loop does not fetch a SOL reference price. Execution
observations continue on their independent schedule. Denials and budget database failures are
logged when the state changes; they do not stop the ingestor or fabricate a quote.

Only the screening role can execute the reservation function. It cannot directly insert, edit,
delete or truncate the budget tables. The report role can read daily usage and reservation events.
No URLs, tokens, mint addresses or provider response bodies are stored in these tables. Export
permission covers their schema locks only; the existing export data allowlist remains unchanged.

## Validation

The PostgreSQL tests exercise concurrent attempts at a small daily cap, rolling-minute enforcement
across date records, restart and migration rerun, configuration changes, disabled limits and denied
direct writes. Request tests verify no transmission on refusal or a database error, charging a retry
after a 429 or transport error, and shutdown during reservation.

The real-process acceptance run uses the retained image, shipped service roles and a loopback mock.
It observes an idle worker across both schedules, then a 429 followed by a quote-backed simulated
fill. It checks every transmission against the durable count, restarts at exhaustion, and removes
the reservation permission to prove database failure sends nothing. No transaction is broadcast.

## Scope and holds

This is the outcome worker's budget, not a shared account limit for every application service.
The older screener's other requests and the diagnostic collector retain their separate behavior;
diagnostics keep their existing spending rules. No paid service or new collection run is authorized.
Live throughput, provider quota sufficiency and representative outcome coverage remain unvalidated.
Publishing, deployment, production changes and live trading remain held.
