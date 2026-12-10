# Mint safety refresh

The database loads token-extension status as unknown on each pass. Previously the cycle only
fetched a mint when authority or holder facts were missing, or when a sniper measurement was
due. Cached authorities/holders could therefore keep a coin on WATCH forever without reading
its extensions. Missing freeze authority had the same selection problem. A separate screen
bug treated an omitted extension field differently from explicit null/unknown.

The cycle now selects a mint read for any unknown extension or missing mint/freeze authority
or holder supply requirement. It retains the 16-mint enrichment bound and cheap hard-failure
checks. Sniper share is advisory and no longer prevents the extension read. An RPC failure or
invalid account leaves the extension unknown; it does not produce a PASS. Omitted extension
facts also produce WATCH. Positive test fixtures now explicitly provide their classic-token
evidence instead of relying on that omission.

Account reads require base64 data, a recognized token-program owner, a non-executable account,
an initialized 82-byte mint base and valid authority-option tags. Classic-program mints must
be exactly 82 bytes. Token-2022 extension policy remains conservative: unrecognized extensions
stay unknown. Each mint RPC attempt has a 10-second timeout, rejects redirects and is counted
even if it fails. These attempt counts are telemetry; this change does not introduce a shared
Helius spend reservation or claim a provider bill was measured.

The base layout and ownership distinction follow the primary sources:

- [SPL Mint state](https://github.com/solana-program/token/blob/main/interface/src/state.rs)
- [Token-2022 mint and extension layout](https://www.solana-program.com/docs/token-2022)

`scripts/accept-mint-screen.mjs` invokes the compiled `runPhaseCCycle` with synthetic responses
and an in-memory store. CI runs it against the retained image with network disabled. It checks
cached-fact refresh, missing freeze authority, safe metadata/classic tokens, a transfer hook,
an unknown extension, missing/failed reads, wrong owners, executable accounts, bad encoding,
uninitialized/truncated layouts and the 16-read cap. No alert or live request is permitted.
Unit tests also exercise omitted extension fields and a timed-out read.

This is bounded screening acceptance, not full-service acceptance. Restricted startup, the
legacy paper-position path, cached holder/authority freshness, durable experiment matching,
and complete collector budgets remain separate integration work in `current-status.md`.
Nothing enables a service, changes production, funds an account or starts trading.
