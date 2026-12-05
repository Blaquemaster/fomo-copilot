# Viral-potential rating: revised design (shadow research feature)

Status: **design only. Not built, not frozen, not scheduled.** Version `viral-shadow-design v1`, 2026-12-05.

This document replaces the first plan for the viral-potential rating after the reviewer's verdict "change the plan, then proceed as a separate shadow research feature". Every change in that review is applied below. A follow-on review's corrections are applied in the same document. Appendix A maps each change to a section.

What this document is not: a collector, a migration, a role change, a deploy, a restart, an alert, a signing path, or a spend. It writes nothing to production. It contains no secrets and no raw production records. Only aggregate figures from earlier read-only analyses are quoted, and each says where it came from.

Hard holds that stay in force: no merge, deploy, publish, restart or production database write. The screener and alerter stay stopped. `AUTOBUY_MODE=dry_run`. No live trading, no real signing keys, no alerts. No new paid service, including paid X reads, without Arvin's explicit yes. REL-009 keeps its existing acceptance requirements and goes first.

## 1. Scope and plain-language summary

- The feature produces a **ranking score** for each candidate coin at detection time. It never gates admissions, sizing, execution or alerts.
- The first question is narrow: among the existing strategy's eligible opportunities, does a frozen score-based pick beat a score-blind pick, after executable costs, by at least 5 percentage points?
- **Verification result, in one paragraph.** The on-chain inputs the first plan called "free, from existing ingestion" mostly do not exist in the stored data. Ingestion keeps coin lifecycle events (create, graduation) market-wide, and keeps trades only for up to 300 tracked wallets. There is no market-wide trade tape, no holder count, and no holder history. Only coarse third-party volume and liquidity (rolling windows, polled about every 10 minutes) and a latest-value top-10 holder share are available for candidates. One stored activity series, `minute_aggregate`, is quarantined. It can write a zero where nothing was observed, and those unobserved zeros cannot support a score or a coverage claim. Any existing REL-009 consumer of `minute_aggregate` is flagged separately for REL-009 release review and is not changed here. So today only a thin on-chain score is possible, and the planned momentum features need a new, isolated, candidate-scoped collector. They stay **unscored** until that collector passes a coverage check in the pilot. Section 3 has the feature-by-feature table.
- Order of work: finish REL-009, then ship schema and the isolated collector as a separate versioned change, run a return-blind pilot, then run a development period and a fresh held-out period under a frozen rule. X is a later add-on, gated on Arvin's yes.

## 2. What the score means

1. **The 0–100 score is a ranking, not a probability.** An 80 does not mean an 80% chance of going viral or an 80% chance of profit. No calibration to a probability is claimed, attempted or reported. The score is used only through ranks and one frozen cutoff.
2. **Two sub-scores stay separate.** Social attention and on-chain momentum are logged as separate 0–100 sub-scores. A coin can attract attention and still be an unprofitable entry, so neither is allowed to hide in the other.
3. **How a sub-score is built.** Each input feature is mapped to 0–100 by a monotone transform fitted on the development period only, then combined with fixed weights. The transforms, weights and cutoff are frozen before the held-out period starts. Raw features are always stored next to the score, so a score can be recomputed under its version.
4. **Missing is not zero.** A sub-score is computed only when every feature that version requires was observed. Otherwise that sub-score is `unscored` and carries the reason. Missing weight is never redistributed over the features that remain.
5. **Score versions** (immutable strings; any change is a new string with its own holdout):

| Version       | Meaning                             | Inputs                                                            |
| ------------- | ----------------------------------- | ----------------------------------------------------------------- |
| `vir-oc-v0`   | On-chain only                       | On-chain features that pass the Section 3 check                   |
| `vir-soc-v0`  | Social sub-score only (exploratory) | Exact-mint X features, Section 4                                  |
| `vir-comb-v0` | Combined                            | Both sub-scores, fixed weights, only when both are fully observed |

On-chain-only and combined scores are never pooled into one tier list, and a combined row is never filled in from an on-chain-only row. Tiers are defined per version.

## 3. On-chain input verification

Method: read-only inspection of `Blaquemaster/fomo-copilot`. Primary reference is the REL-009 candidate branch `cursor/acceptance-1-8ff7` at `eec90b9`. Some items exist only there (marked **[REL-009]**; they are not on `main` at `cdbf6e7`). Nothing was run against production or the box services. Where a number comes from an earlier owner analysis it says so and was not re-run here.

### 3.1 What ingestion actually stores

- **Market-wide lifecycle stream.** One Helius websocket filtered to create, create_v2, migrate, migrate_v2 (Pump), create_pool (PumpSwap, only inside a migrate unless `PUMP_SUBSCRIBE_CREATE_POOL=true`), LaunchLab initialize and migrate, and Meteora DBC and DAMM v2 initialize and migrate (`apps/ingestor/src/loop.ts`, `packages/core/src/ingest/programs.ts`). Buys and sells are **not** subscribed unless `PUMP_SUBSCRIBE_TRADES=true`. The default is `false`, `docs/decisions.md` says it stays off, and the deploy workflow defaults it to `false`. The production value cannot be read from the repo.
- **If trades were turned on**, retention is partial by design (`pumpTradeRetention`). A trade is stored as a row only within `PUMP_TRADE_DETAIL_SLOTS` (default 150 slots, about a minute) after that coin's create, or when the trader is the creator. Later trades only bump cumulative counts in `pump_coin_stats` (no time windows, no amounts, no distinct-buyer memory). Trades for a coin the ingestor never saw created are dropped. LaunchLab, DBC and DAMM trades are never ingested.
- **Tracked-wallet fills only.** `wallet_fill` holds buys and sells by the proven-wallet list (`WALLET_MAX_WALLETS`, default 300), through up to three filtered subscriptions of 100 addresses. It covers Pump, PumpSwap, LaunchLab, DBC and DAMM v2 programs. The Raydium pools that LaunchLab coins migrate into (CP-Swap or AMM) are not in `WALLET_TRACK_PROGRAMS`.
- **Amounts are partial.** `wallet_fill.sol_amount` and `token_amount` are the wallet's own balance deltas. The SOL delta includes fees and rent, and misses a wrapped-SOL leg. In an earlier owner analysis of pre-freeze fills (`/workspace/fomo-rebuild/q10_coverage.out`, freeze slot 472172236), 264 of 83,831 fills carried both amounts. Later code was not re-measured.
- **Earlier measurements (aggregate, not re-run):** block-time to stored lag on a 600-event sample of stored lifecycle events (2026-11-22 and 11-23) had median 0.84 s, p95 1.3 s, p99 29 s, max 124 s (`q5_latency.out`). Live capture against an independent audit for 2026-11-18 to 11-24 was 100% on audited windows for Pump, LaunchLab and DBC. 13 of 22 DAMM v2 windows were incomplete (`q4_recall.out`). Independent recall for the venues is "built, not scheduled" (`docs/coverage-design.md`).

### 3.2 Feature table

Labels: **TRACKED-ONLY** (real, but a narrow population), **PARTIAL** (coarse, usable with the caveats stated), **UNSAFE** (exists but can mislead; do not use), **QUARANTINED** (unobserved zeros; cannot support a score or a coverage claim), **UNAVAILABLE** (not collected; unscored), **NEW** (needs new collection; unscored until the pilot proves coverage).

| #   | Feature (from the first plan)                                                                                                           | Source today                                                                                                                                  | Population                                                                                                                 | Freshness                                                                      | Missingness                                                                                                                                                                                                             | Incremental cost                                                                                                                                                                                                                                                                                                           | Label and v0 treatment                                                                                                                                                                                          |
| --- | --------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| O1  | Tracked-wallet buys and sells per mint                                                                                                  | `wallet_fill`, `coin_wallet_signal` (ingestor wallet subscription)                                                                            | Up to 300 tracked wallets only, on 5 programs; not the post-LaunchLab Raydium pools                                        | Seconds when the socket is up                                                  | Amounts mostly null (see 3.1); coverage gaps follow socket gaps                                                                                                                                                         | Already paid: 1 credit per delivered event, capped at 25% of the monthly allowance                                                                                                                                                                                                                                         | **TRACKED-ONLY.** This is also the existing strategy's eligibility gate, so it carries no extra information inside the eligible set. Logged as a covariate, **not scored**                                      |
| O2  | Market-wide buy/sell ratio and swap count per window                                                                                    | None. `pump_trade` and `pump_coin_stats` fill only if `PUMP_SUBSCRIBE_TRADES=true`, and then only as in 3.1                                   | Pump and PumpSwap only, early window or cumulative only                                                                    | n/a                                                                            | Not windowed, no side-by-window split, other venues absent                                                                                                                                                              | A market-wide tape: the repo's own 2026-11-17 sample was about 200 Pump and 200 PumpSwap transactions per second, so about 144–150 million credits a month. That is about 14 times the Developer allowance and 144 times Free. At the documented $5 per million overage that is on the order of $670 a month plus the plan | **UNAVAILABLE.** Unscored. Option A (full tape) is rejected on cost                                                                                                                                             |
| O3  | Unique new buyers per minute                                                                                                            | Same as O2. `pump_trade.trader` is the instruction signer, not necessarily the token owner                                                    | Same as O2                                                                                                                 | n/a                                                                            | "New" cannot be defined without full history from mint creation                                                                                                                                                         | Same as O2                                                                                                                                                                                                                                                                                                                 | **UNAVAILABLE.** Unscored                                                                                                                                                                                       |
| O4  | Holder-count growth                                                                                                                     | Not collected anywhere                                                                                                                        | None                                                                                                                       | n/a                                                                            | Total                                                                                                                                                                                                                   | Needs a holder enumeration per candidate and per time point. Historical holder state is a Business-plan beta, so growth can only be observed forward, between our own snapshots                                                                                                                                            | **UNAVAILABLE** now. **NEW** in the pilot (Section 3.3, C2)                                                                                                                                                     |
| O5  | Top-holder concentration level                                                                                                          | `phasec_mint_cache.top10_pct`, method `wallets_v3`, from `getTokenLargestAccounts` plus owner lookups (`apps/screener/src/accounts.ts`)       | Screened candidates only. `getTokenLargestAccounts` returns at most 20 token accounts, so this is the top 10 of the top 20 | Refreshed at most every 6 hours; one latest row per mint, overwritten in place | Null until fetched; excludes program-owned owners (curve, pool PDAs), which also drops program-owned wallets                                                                                                            | About 6 one-credit RPC calls per new mint per the repo's own projection; free if the screener already ran it                                                                                                                                                                                                               | **PARTIAL (level only).** Usable only if its fetch time is at or before the snapshot and its age is inside a frozen limit. Not a time series                                                                    |
| O6  | Concentration _shift_                                                                                                                   | Not stored. The cache is overwritten                                                                                                          | None                                                                                                                       | n/a                                                                            | Total                                                                                                                                                                                                                   | Needs two timed holder reads                                                                                                                                                                                                                                                                                               | **UNAVAILABLE.** Unscored                                                                                                                                                                                       |
| O7  | Price change, liquidity, rolling 1h and 24h USD volume                                                                                  | `phasec_market_snapshot` from DexScreener, GeckoTerminal (free hosts), polled every `MARKET_POLL_MINUTES` (5–15, default 10); 8-day retention | Market-wide per pair, as aggregated by a third party; only for mints the screener polls                                    | Poll time, plus the aggregator's own unmeasured lag                            | Gaps when the screener is stopped; the legacy screener is stopped right now; a mint is absent until first polled                                                                                                        | $0 in credits. Bound by the free-host quotas (60 requests a minute on DexScreener, 30 mints a batch)                                                                                                                                                                                                                       | **PARTIAL.** Rolling windows cannot make a 5-minute vs preceding 15-minute split. Usable only as coarse context with a frozen max snapshot age. Third-party routed-swap deduplication is unverified             |
| O8  | Swap-event activity per minute                                                                                                          | `minute_aggregate` **[REL-009]**, written by `syncMarketMinutes`                                                                              | Raw events of the 300 most recent mints                                                                                    | Per minute                                                                     | The writer passes every minute as "covered", and counts stored buy/sell rows (volume = 1 each). With trades off there are no such rows, so it records `volume = 0, gap = false`: an observed zero with nothing observed | n/a                                                                                                                                                                                                                                                                                                                        | **QUARANTINED. Do not use.** Unobserved zeros cannot support a score or a coverage claim. Any existing REL-009 consumer of this series is flagged separately for REL-009 release review and is not changed here |
| O9  | Lifecycle facts: age, venue and launchpad, graduation time, creator sells, sniper bundle share, mint and freeze authority, transfer fee | `ingest_coin`, `candidates`, `phasec_mint_cache`, `phasec_candidate.decision_facts`                                                           | Market-wide for coins the ingestor saw created or migrated                                                                 | Median under 1 s (3.1)                                                         | Sniper share is null until fetched; venue coverage differs                                                                                                                                                              | Already paid                                                                                                                                                                                                                                                                                                               | **AVAILABLE** as matching covariates and eligibility, **not as momentum**                                                                                                                                       |
| O10 | Social mentions                                                                                                                         | `coin_x_mention` (fixture only, never stored in production), `social_observation` **[REL-009]** (status `unknown`, mentions null, live cap 0) | None live                                                                                                                  | n/a                                                                            | Total. The existing code already treats missing and stale as unknown, not zero                                                                                                                                          | `socialMeter.ts` plans 384,000 reads a month, which is $1,920 at $0.005. Not authorized                                                                                                                                                                                                                                    | **UNAVAILABLE.** The stored schema also lacks author id, post type, followers and engagement, so it cannot support Section 4                                                                                    |

### 3.3 New collection needed to score the momentum features

All of these are **proposals**, off by default, and covered by the isolation rules in Section 8. Each feature below stays unscored until the pilot shows the coverage gate in Section 9 is met.

- **C1. Candidate-scoped swap reads.** For each candidate pool, read the transactions in the window ending at the snapshot time and decode swaps. Rules fixed in advance:
  - Count **swaps and transfers separately**. A swap is a transaction in which the candidate pool's program executed a swap and the candidate mint's balance moved against the quote asset. Plain token transfers are counted as transfers and never as buys or sells.
  - **Deduplicate routed swaps.** One transaction signature counts once per mint per owner, however many pool hops or instructions it contains.
  - A buyer is the owner of a token account whose balance of the mint rose. Buys below the dust threshold are counted as dust, not as buyers.
  - Report `distinct_buyers_in_window` and, separately, `first_seen_buyers_since_observed_history_start`. The second is labelled with the date the observed history starts. It is not "new buyers", because history before graduation is not observed.
  - Venues whose swaps the decoder cannot parse (for example the Raydium pools after a LaunchLab migration) are `not_observed: parser_unsupported`, never zero.
- **C2. Candidate-scoped holder snapshots.** Holder count and top-holder share, taken at detection and at later snapshot times, so growth and shift exist only between our own timed reads. Dust threshold (proposal, frozen after development): a holding is dust below the larger of $1 at the snapshot price and one millionth of supply. Pool and vault exclusion: reuse the existing rule (token accounts whose owner is not a System-Program wallet are excluded, which covers curve and pool PDAs), plus known burn addresses. The creator is flagged separately, not excluded.
- **C3. Source and credit cost.** `getTransactionsForAddress` and `getTransfersByAddress` are Developer-plan features. Arvin's Helius plan moves to Free on 2026-12-07. On Free the method is one `getSignaturesForAddress` plus one `getTransaction` credit per transaction. Free is 1,000,000 credits a month and 10 requests a second. The repo's own estimate puts the existing ingest stream at about 778,000 credits a month, so Free has little headroom (this is an ops note, outside this design's scope). Illustrative candidate-scoped cost, assuming 8 eligible candidates a day and N transactions per 20-minute window. **N is unmeasured; the pilot measures it.**

| N per 20-min window | Detection snapshot only, Free (credits per month, share of Free) | Four snapshots a mint, Free (cache by signature, about 2.5N unique) | Detection only, Developer (about 0.1 credit per transaction) |
| ------------------- | ---------------------------------------------------------------- | ------------------------------------------------------------------- | ------------------------------------------------------------ |
| 300                 | about 72,000 (7%)                                                | about 181,000 (18%)                                                 | about 7,000                                                  |
| 1,500               | about 360,000 (36%)                                              | about 901,000 (90%)                                                 | about 36,000                                                 |
| 6,000               | about 1.44 million (144%)                                        | about 3.6 million (360%)                                            | about 144,000                                                |

Conclusion: detection-snapshot-only reads for the eligible set are affordable if N is small and the collector has its own hard monthly cap. Four snapshots a mint on Free are not affordable at the middle or high N. Before pilot start the credit cap is set against the actual headroom, not this table.

## 4. Social signal specification

X is **not needed** to test whether on-chain momentum adds value. This section defines the X half so it is ready when Arvin approves spend. Nothing here calls X.

### 4.1 Identification: exact mint first

- **Primary signal:** a post that contains the exact mint address, or a URL whose resolved target is mint-linked (a token or pair page whose path contains the exact mint). Short links are resolved from the post's own expanded-URL entities, which come with the post.
- **Ticker or name only** matches are `ambiguous`. They are stored, flagged, and excluded from the primary score and from `vir-soc-v0`. They can feed one exploratory variant that is reported separately.
- Search recall on raw base58 strings is not assumed. The pilot checks it against a hand-labelled sample before any X feature is scored.

### 4.2 Windows

At snapshot time `t`:

- **Recent window:** `(t − 5 min, t]`.
- **Baseline window:** `(t − 20 min, t − 5 min]`. It is exactly 15 minutes and does not overlap the recent window.
- Post time is the post's own creation time. Posts created after `t` are excluded even if a late read returns them.
- **Insufficient history is missing, not zero.** If the mint did not exist for the full baseline window (`t − 20 min` is before the mint's first on-chain creation), the baseline-window features and every velocity feature are `not_observed: insufficient_history`. The recent-window levels can still be observed.

### 4.3 Author breadth versus repost amplification

Posts are classified as original, quote, reply or repost.

- **Original-author breadth:** distinct authors with at least one original or quote post in the window, reported per window.
- **Repost and engagement amplification:** the public repost, quote, like and reply counts on those original posts, as at read time. Reposters are not enumerated. That would be a per-user read at the user-read price, so amplification is read from post metrics, which cost nothing extra.
- **Velocity:** `rate_recent = n_recent / 5` and `rate_baseline = n_baseline / 15` per minute, kept as separate raw features, with their difference as acceleration. A ratio is only defined when the baseline count is observed and above a frozen minimum. A new-attention flag covers baseline zero. No infinite ratios.
- **Suspected coordination:** near-duplicate text clusters (after stripping links, mentions and emoji), single-author burst share and tight timing produce a `suspected_coordination_share` feature. It can discount a score. It is always labelled **suspected**. It is never called proof of independence or of genuine buyers.
- **Weights:** follower influence is capped (`min(log10(1 + followers), cap)`, cap frozen after development, proposal about 100,000 followers). Account age and engagement ratio enter as bounded features.
- **Caller history** uses only outcomes that had matured before `t`, meaning the 60-minute executable outcome of an earlier exact-mint call has resolved. Graduation alone is not an outcome. With no matured history yet, the feature is unscored.

### 4.4 Stored fields the current schema lacks

Author id, post id, post type, created-at, collection time, follower count and account age at read time, public metrics at read time, text hash (not text), mint-link method (`address` or `url`), and `ambiguous` flag. The existing `coin_x_mention` and `social_observation` tables hold none of these beyond a handle, a URL and a mention count.

## 5. Per-feature coverage logging

Coverage is logged **per feature and per snapshot**, not as a single `x_live` flag. Tables are append-only and prefixed `vir_` (sketch in Appendix B).

Each feature observation records:

- `state`: `observed`, or `not_observed` with a reason: `not_attempted_budget`, `rate_limited`, `source_error`, `pagination_incomplete`, `insufficient_history`, `stale`, `parser_unsupported`, `source_unavailable`, `coverage_unproven`, `late_score`.
- `value` (null unless observed), window start and end, `observed_at`, `read_started_at`, `read_finished_at`, `collection_lag_ms`.
- `pagination_complete`, pages read, whether a rate-limit or budget refusal happened, source and parser versions, a hash of the raw response (the raw response itself stays in the shadow store).

**Observed zero versus not observed.** A count is stored as an observed `0` only if all hold: the query finished including every page, the source covered the whole window, and the read lag was inside its frozen limit. Anything else is stored as `not_observed` with its reason and a null value. Coverage reports show the two counts separately, per feature and per day.

**Snapshots are preserved.** A later fact (a late-indexed post, a corrected parse) is written as a new row that points back to the original. Nothing is updated or deleted. Raw features, the score and the scoring version are separate rows, so a re-score under a new version never overwrites an old one.

**Daily coverage report**, per feature and per version: attempts, observed, observed zero, each not-observed reason, median and p95 lag, incomplete pagination, rate-limit and budget refusals, and spend.

## 6. Timing-leakage rules

These are testable rules, checked by a leakage audit before any held-out result is read.

1. **As-of rule.** A feature enters a snapshot at time `t` only if the underlying fact existed at `t` and was read by our collector by the score's availability time. Chain facts use `received_at` as well as block time. The existing `eventVisibleToDecision` check (observed at or before the decision) is reused.
2. **Detection time** is the existing strategy's signal time `T0` (first moment the decision was possible with facts in hand, as in the experiment-v2 timeline), not the chain time of an earlier event.
3. **Availability before entry.** The score is available at `read_finished_at`. The existing protocol enters at `T0 + 180 s`. A score finished after `T0 + 180 s − 60 s` (margin frozen in the pilot) is `not_observed: late_score` and cannot be selected. It stays in the eligible set and can be drawn as a score-blind comparator.
4. **Later scores start later.** A score at `T0 + 5, 15 or 30 min` can only be tested against a hypothetical entry **after that score became available**, plus the realistic entry delay, plus its own 60-minute exit. It is never tested against a return that began at `T0`.
5. **One mint is one observation.** Four snapshots of one mint are not four independent rows. The unit is the mint. The bootstrap resamples days, so repeated snapshots and same-day clustering stay together.
6. **No retrospective rows in the primary test.** Anything read after the fact (a backfill, a late read) is flagged `retrospective` and excluded from the primary test. It may appear in exploratory tables.
7. **Normalization and weights come from development data only.** Percentile transforms, weights, caps and the cutoff are fitted on the development period and frozen. No statistic from the held-out period enters a score.
8. **Caller history and any learned table are point-in-time.** Only matured outcomes before `t` count.
9. **Cached values** (top-10, DexScreener rows) count only if fetched at or before `t` and younger than a frozen maximum age. Their age is logged.
10. **Survivorship.** A candidate enters at detection whatever happens later. Coins that die, get delisted or lose their posts stay in the sample.
11. **No peeking.** The pilot is return-blind (Section 9). Nothing about returns reaches the frozen experiment or this design before its stated unlock.

## 7. Primary test

**Question.** Does a frozen score-based selection rule improve net returns over score-blind selection from the existing strategy's eligible opportunities?

### 7.1 Eligible set and unit

The eligible set is the existing strategy's opportunities exactly as the experiment-v2 protocol defines them: freshly graduated pool, inside the 30-minute enrollment window, screened, with a qualifying net buyer from the frozen wallet list, one enrollment per mint. The wallet and screen requirements are **kept**. A comparison against coins without them would only rediscover the baseline's advantage. The broader benchmark in 7.6 is secondary.

### 7.2 Score, rule and outcome

- **Score:** the detection-time score (`snapshot_kind = detect`) of the one version named in the frozen test plan. Default `vir-oc-v0`, if its inputs pass the Section 3 and Section 9 checks. The combined score is tested only afterwards (7.7).
- **Rule:** select an opportunity when its score is at or above one cutoff `c`, frozen from the development period. One rule, one cutoff. No tier search.
- **Outcome `R`:** the **60-minute executable net return on allocated cash**, using the experiment-v2 definitions without change: $20 allocated, entry at `T0 + 180 s` on a fresh quote, round-trip cap, primary fee stress on both arms, exit quote for the acquired quantity at the first valid observation at or after the 60-minute deadline and no more than 3 minutes late. An unfilled entry is a known 0. An unresolved exit is missing, not 0 and not −100%. Failed entries and unresolved liquidations stay as outcomes under those rules.
- **Identical execution assumptions** for selected and comparator rows. The collector's incremental cost is charged against the score (7.4).
- **No new quotes needed during the frozen experiment.** Every eligible opportunity already gets its entry and exit quotes from the frozen experiment. The viral study reads those outcomes. It never requests a quote, so it cannot use the experiment's quote capacity. Outcome production after that window needs its own worker and quota, set in the later preregistration (Section 9).

### 7.3 Matched score-blind comparators

For each selected opportunity, one comparator is drawn **without looking at any score**, from the eligible set, in the same matching cell:

- Same venue, same stage (freshly graduated), same minutes-since-graduation band, same liquidity band, and contemporaneous inside a bounded window measured in minutes. **Proposal:** the comparator's detection time is within ±15 minutes of the selected opportunity's detection time. That window is the same order as the execution delay in the comparison (entry at `T0 + 180 s`). It replaces a same-UTC-day match. The window is not widened to a calendar day.
- The comparator must already have been eligible at the moment the selection choice was possible. A coin that becomes eligible only later is not a comparator.
- The selected mint itself is excluded. A random eligible comparator may itself be a high scorer. That is intended. The question is score-based selection versus score-blind selection, not a high score versus a low score.
- Comparator reuse follows one predefined rule, frozen with the matching rules at pilot end. **Proposal:** a mint may be the comparator for more than one selected opportunity, because the eligible set is small, and it is never the comparator for itself. A drawn comparator is kept. It is never redrawn because of its score or its return.
- The draw is seeded and deterministic (the same seed and timestamp give the same draw). Widening follows the experiment-v2 fallback for age (the next band within 10 minutes) and liquidity (the next band) only. The contemporaneous window is not widened. If no comparator satisfies the frozen cell, the opportunity is unmatched and the reason is stored.
- When one mint appears both as a selection and as a comparator, resampling preserves that dependence. Those rows stay together in the same block (7.5).
- **Feasibility warning.** With about 3–8 eligible opportunities a day, strict cells will often hold no comparator. The matchable-pair rate is a pilot output (Section 9). If it is too low, that is a feasibility result, not evidence about the score. No suitable comparator means unmatched.

### 7.4 Estimator

- `Δ` = mean over pairs of `R_selected − R_comparator`, in percentage points of allocated cash, with the experiment-v2 missing-data handling: unfilled is 0, unresolved is missing, the complete-case mean is a diagnostic, and if a stated missing-data assumption would change the call the result is Inconclusive.
- **Incremental cost:** `c_pts = collector marginal cost per day ÷ (selected trades per day × $20) × 100`. Illustration only: $1 a day, 2 selected trades a day gives 2.5 points. `Δ_net = Δ − c_pts`.
- **Provisional minimum worthwhile advantage: +5 percentage points on `Δ_net`.** Subject to the cost calculation above.

### 7.5 Inference

- **Chronological split.** The sequence is pilot, then development, then held-out, as spelled out in 9.3. Matching rules freeze at pilot end. Development fits the score (transforms and weights) and estimates variability and dependence, including the bootstrap block length. It does not refit the matching rules. Development observations do not count toward the held-out sample target. Before the first held-out enrollment, freeze the sample target, the score, the cutoff, the matching rules, the inference procedure, and the exact stopping rule. The held-out period then uses that frozen set: weights, cutoff, matching rule, horizon (60 minutes), score timestamp (detection), stopping rule, and decision rules.
- **Interval.** A studentized day-block bootstrap on the paired differences. Pairs stay together. Blocks are days, or consecutive days if daily autocorrelation in the development period says so (the block length is frozen at development end, before held-out enrollment). When a mint appears both as a selection and as a comparator, that dependence stays inside the resampled blocks. A bootstrap or t-test that treats pairs as independent is not the interval, because clustered returns make it too narrow.
- **Calibration by simulation before the held-out period.** Simulate paired differences that copy the development period's volume, dependence and heavy tails, with true advantages of 0, 5 and 15 points. The interval must cover the truth near 95% and must not declare Go at a true +5 more often than about 2.5% of runs. If it fails, use a more conservative procedure and re-check. The pass criteria are frozen first.
- **Sample size is planned in hundreds of pairs, possibly thousands.** Illustration with a 95% two-sided interval and 80% power to put the lower end above +5:

| Standard deviation of paired differences | True advantage 15 points | True advantage 10 points |
| ---------------------------------------- | ------------------------ | ------------------------ |
| 50 points                                | about 200 pairs          | about 800 pairs          |
| 100 points                               | about 800 pairs          | about 3,100 pairs        |
| 150 points                               | about 1,800 pairs        | about 7,000 pairs        |

This is `n = (2.8 × SD ÷ (true advantage − 5))²`. It assumes independent pairs. Clustering, missing outcomes and heavy tails raise it. These are planning illustrations, not the sample target and not acceptance thresholds. The held-out sample target comes from conservative cluster-aware power simulations, not from this independent-pairs formula (9.4). Development observations do not count toward that target.

- **Volume check.** At 3–8 _eligible_ opportunities a day, and one pair per _selected_ opportunity, pairs a day are fewer than 3–8. At a one-in-three selection rate that is about 1–2.7 pairs a day, so 800 pairs would take about 300–800 days. At 100% selection it would be 100–267 days. **A feasibility gate decides whether a held-out test can run at all** (Section 9). If the target cannot be reached inside the frozen maximum duration and budget, the result is recorded as infeasible. The threshold is not relaxed, and the duration is not extended, after held-out results are seen. A ceiling near 270 days is only a planning proposal (9.4): it is not validated and it is not a spending approval.

### 7.6 Secondary comparisons

- The broader random benchmark (same-stage, pre-screen, same count) as a secondary comparison. Beating it while losing money is not a reason to trade.
- **Equal-bankroll portfolio check.** Two portfolio policies under the same bankroll, risk limits and the same execution assumptions: A trades only score-selected opportunities, B trades eligible opportunities score-blind. Compare total net dollars per day after the collector's cost, using the same day-block bootstrap. Better returns per selected trade can still give a worse total through lower participation.
- Missing-data sensitivity and the fee scenarios (both-high primary, both-lowest). Both arms use one route, so the adverse-assignment case does not apply.

### 7.7 Exploratory only

Reported, labelled exploratory, and never used to pick a result: scores at `T0 + 5, 15, 30 min`, 15-minute returns, any tier or cutoff other than the frozen one, social sub-score alone, the combined score versus the on-chain-only score, ticker-matched social variants. A change to any of these, or choosing a best tier, timestamp or horizon after seeing the held-out result, needs a **new held-out period**.

### 7.8 Decisions

| Result           | Rule                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Go**           | All of: the lower end of the calibrated 95% interval for `Δ_net` is above **+5 points**; the selected arm's mean net return is positive after overhead; the equal-bankroll portfolio check is positive after overhead; the call survives the missing-data sensitivity and both fee scenarios; coverage and leakage-audit gates passed; isolation had no breach. Go permits a **controlled paper evaluation of the revised strategy**. It does not permit production scoring or live trading |
| **No-go**        | Any of: the upper end of the 95% interval for `Δ_net` is below +5 points (the worthwhile advantage is ruled out); the selected arm's own mean net return is ruled out as positive; the portfolio check fails with the interval excluding zero                                                                                                                                                                                                                                               |
| **Inconclusive** | Everything else, including: interval straddles +5, maximum duration reached before the target, coverage or calibration gate failed, missing-data assumption flips the call, too few matchable pairs. If the target cannot be reached inside the frozen duration and budget, record infeasible. Do not relax the +5 threshold, and do not extend the period after seeing held-out results. No extension of the held-out period. A new attempt needs a new preregistered held-out period      |

An integrity failure (leakage, isolation breach, budget stop) stops new collection. It is not a statistical No-go, and outcomes already scheduled are still collected.

## 8. Collector isolation

Goal: the collector can be wrong, slow, rate-limited or stopped and nothing else changes.

1. **Off by default.** A separate process behind its own compose profile that a normal `up` does not include. It exits unless `VIRAL_SHADOW_ENABLED` is exactly `true`. The repo already uses this pattern (`docs/shadow-isolation.md`), and rolling back to an older image would remove that protection, so flags are left unset instead.
2. **Restricted writes (proposal; not applied).** A dedicated database role (working name `fomo_viral`, connection limit 2, no inherit). It can `INSERT` only into `vir_*` tables. No `UPDATE` or `DELETE` on snapshot tables. It reads only the tables it needs to find candidates (`candidates`, `ingest_coin`, `phasec_candidate`, `wallet_fill`, `coin_wallet_signal`). It has **no write** to `phasec_position`, `phasec_alert`, `autobuy_intent`, `phasec_execution`, `raw_events` or any experiment table. Appendix B gives the sketch. It follows `infra/db/shadow-roles.sql` and stays unapplied until Arvin says so.
3. **Outcome access is locked.** Outcome and quote tables are not readable by the collector. A separate analysis role is granted outcome reads only at the unlock in Section 9, so nobody can peek at the frozen experiment's returns early.
4. **Its own quotas.**
   - _Helius credits:_ a hard monthly cap for the collector alone, sized from measured headroom (Section 3.3). The collector counts its own calls, stops when its cap is reached, and never retries with extra spend. Credits are account-wide, so a separate API key helps attribution and revocation but does not isolate rate limits. Isolation comes from the client-side cap and the stop switch below. A runaway collector must not push the account toward the ingestor's 60%, 80% or 90% guards.
   - _Quote capacity:_ the collector never calls the Jupiter quote API and never touches the experiment's quote budget (the planning limit is 10 quotes per 3 minutes).
   - _Free hosts:_ it reads `phasec_market_snapshot` instead of polling DexScreener again. If it must poll, it has its own small client-side bucket well under the 60-requests-a-minute host limit. Hosts rate-limit by address, so this is a courtesy limit, not a hard wall.
   - _Public RPC:_ if used, a low client-side rate. It is shared with the ingestor's recall and recovery jobs and is best-effort.
5. **Stop switches.** The collector pauses itself on ingest lag above a frozen threshold, on its own cap, on repeated write errors, and on any rate-limit storm. Pausing is logged as `not_attempted_budget` or `source_error`, never as zero.
6. **No path back into decisions.** No admission, sizing, execution, alerter or experiment code reads `vir_*` tables or imports collector code. Add repo guard tests, in the style of the existing `repoGuards.test.ts`, that fail the build if that changes. The CI compose job also gets the shadow-role style check that an insert into `phasec_position` is denied for the collector role.
7. **No Telegram token, no signer, no wallet keys** reach the collector. It sends no alerts. Its own failures show in its coverage report, not as alerts.
8. **Schema ships separately.** The ingestor runs `migrate()` at startup, and REL-009's release check requires the migration registry to end at `036_startup_halt`. The viral tables therefore must not go into REL-009. They go in a later release as their own numbered migration, with that release's checks updated deliberately.

## 9. Pilot, freezing, and the development and held-out periods

### 9.1 Candidate universe and sampling rule (fixed in advance)

- **Universe U1 (primary):** the existing strategy's eligible opportunities, as in 7.1, at detection time. No sampling. Every one is scored.
- **Universe U2 (secondary, off until the pilot sets it):** a seeded hash sample of at most `K` screened graduations a day without a wallet signal, for the broader benchmark. `K` is frozen at the end of the pilot and is zero until then.
- Any candidate outside U1 and U2 is never collected. The collector cannot add a mint to a universe because a score looks interesting.

### 9.2 Collection pilot

- **Length:** at least 14 and at most 28 consecutive days, starting only after the Section 10 prerequisites. It runs next to the frozen experiment without touching it.
- **Return-blind.** The pilot reports coverage, cost, availability, and recruitment only. It does not read returns, and its design choices are not allowed to depend on returns. This keeps the frozen experiment's endpoints, scores and decision rule untouched. Availability is whether a score is in hand before the entry deadline. Recruitment is eligible opportunities a day and the matchable-pair rate. The pilot sets the maximum duration and the collector budget. It does not approve spend.
- **What it measures:** eligible opportunities a day; matchable-pair rate under 7.3; transactions per candidate window `N`; per-feature observed, observed-zero and not-observed rates by reason; collection lag; incomplete pagination; spend against every cap; decoder coverage by venue; collector interference checks (ingest lag with the collector on and off); and, if X is approved, exact-mint search recall on a hand-labelled sample and the real cost per post and per user.
- **Coverage gate (frozen at pilot end; proposal):** a feature is scoreable only if at least 90% of eligible opportunities have it observed with lag inside its limit, and the not-observed reasons are not concentrated in one venue. A feature that fails stays unscored.

### 9.3 What freezes when

The sequence is fixed. Later steps do not reopen earlier ones.

1. **Pilot (return-blind).** It measures coverage, cost, availability, and recruitment. It does not read returns. At pilot end it sets the **maximum duration** and the collector **budget**. Also frozen then, before any return is read: the matching rules (venue, stage, age band, liquidity band, the contemporaneous window, the fallback, and the comparator-reuse rule), the universes and sampling rule, the list of scoreable features, the score-availability margin, maximum snapshot ages, dust thresholds, collector caps, and the coverage gates. Matching rules are not refit in development.
2. **Development.** Fit the score (transforms and weights) and estimate variability and dependence, including the bootstrap block length. Development observations are for that fitting only. They do not count toward the held-out sample target.
3. **Before held-out enrollment.** Freeze the sample target, the score, the cutoff, the matching rules (already frozen at pilot end), the inference procedure, and the exact stopping rule. Held-out enrollment does not start until that list is frozen. Nothing on the list changes after the first held-out enrollment.

### 9.4 Sample target and maximum duration

- **Maximum duration and budget** are frozen at pilot end from the measured recruitment rate. A ceiling of about 270 days (the earlier review's 100–267 day range) is a **planning proposal**. It is not a validated duration and it is not a spending approval.
- **Sample target.** Frozen at development end, before held-out enrollment, and before any held-out return is seen. It comes from **conservative cluster-aware power simulations** that copy the development period's volume, dependence, and heavy tails. It is not taken from the independent-pairs formula in 7.5. That formula is an illustration only. The calibration pass criteria in 7.5 are stated before those simulations. The block length the simulations use is part of the inference procedure frozen here.
- **Development observations do not count** toward the held-out target.
- **Feasibility gate.** If the target cannot be reached inside the frozen maximum duration and budget at the measured recruitment rate, the held-out test does not start. The result is recorded as "infeasible at current volume". That is a feasibility result, not evidence against the score. The +5 point threshold is not relaxed, and the duration is not extended, after any held-out result has been seen. A later attempt needs a new preregistration.

### 9.5 Periods and outcome sources

| Period      | Scores                                              | Outcomes                                                                                                                                  | Use                                                                                                    |
| ----------- | --------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| Pilot       | Live, collected                                     | **None read**                                                                                                                             | Coverage, cost, availability, recruitment; freeze matching, maximum duration, and budget               |
| Development | Live, collected during the frozen experiment window | Read from the frozen experiment's ledger, **only after that experiment's scored window closes and its decision is recorded**              | Fit the score; estimate variability and dependence. These rows do not count toward the held-out target |
| Held-out    | Live, collected                                     | Produced by a separate outcome worker under the same execution assumptions, with its own quote quota set in the follow-on preregistration | The one test in Section 7                                                                              |

The held-out test, and any promotion of a score, belong to a **separately preregistered follow-on experiment**. This design cannot extend, re-score or change the frozen experiment.

## 10. X cost estimate (gated on Arvin's yes)

**No X call, no X credit purchase and no developer-console setup happens until Arvin gives an explicit yes with a monthly dollar cap.** The figures below are estimates.

Prices, from X's pay-per-usage pricing page (read 2026-12-05, page dated 2026-12-02): **Posts: Read $0.005 per resource. User: Read $0.010 per resource.** Reads are charged per resource returned. The same resource requested again inside one UTC day is not charged again (a soft guarantee). Pay-per-usage plans are capped at 3 million post reads a month. Spending limits can be set in the developer console. The page also lists `Counts: Recent` at $0.005 per request. That could give cheap exact-mint volume counts later, but counts do not give authors or metrics, so it is not assumed here.

Model: `cost = posts_returned × $0.005 + unique_users_returned × $0.010`. It budgets **returned resources and profile enrichment**, not polling frequency. It conservatively assumes user objects returned alongside posts are billed as user reads. The pilot checks that against the console.

Assumptions (stated, not measured): `p` exact-mint posts per 20-minute window; unique authors about 0.6 `p`; 8 or 3 eligible opportunities a day; 30-day month. Cost per mint at detection only is `p × $0.011`.

| Posts per window `p` | Per mint, detection only | 8 a day, detection only (per day, per month) | 3 a day, detection only (per month) | 8 a day, four snapshots (per month, union window about 2.5×) |
| -------------------- | ------------------------ | -------------------------------------------- | ----------------------------------- | ------------------------------------------------------------ |
| 5                    | $0.06                    | $0.44, $13                                   | $5                                  | $33                                                          |
| 25                   | $0.28                    | $2.20, $66                                   | $25                                 | $165                                                         |
| 100                  | $1.10                    | $8.80, $264                                  | $99                                 | $660                                                         |
| 400                  | $4.40                    | $35.20, $1,056                               | $396                                | $2,640                                                       |

- Wider universe (U2 sample, detection only, `p` = 25): 50 mints a day is about $13.75 a day (about $413 a month); 200 a day is about $55 a day (about $1,650 a month). For scale, the unused plan in `socialMeter.ts` (384,000 reads a month) would cost $1,920 a month.
- A 14-day pilot at 8 a day, `p` = 25: about $31 for detection only, about $77 with four snapshots.
- **Proposed ask, for Arvin's decision (not yet asked):** an X pilot cap of $100 with a hard stop, set both in the developer console and in the collector's own meter. This sits inside, or beside, the $150 research budget proposal in the experiment-v2 preregistration. That proposal is itself not yet approved, and Arvin decides how they relate.
- If the cap is reached mid-window the feature is `not_observed: not_attempted_budget`. It is not zero, and it is not back-filled later.

## 11. Placement after REL-009

1. **Now (this change):** documentation only, on a draft pull request. It changes no code, config, schema or workflow.
2. **REL-009** completes under its existing acceptance requirements and its deploy hold. Nothing in this design is added to it.
3. **Then, a separate versioned change:** the `vir_*` schema as its own numbered migration (after `036_startup_halt`), the unapplied role SQL, repo guard tests, and the isolated collector with the on-chain candidate-scoped features. Each lands as its own reviewed pull request. Applying roles, enabling the flag and starting the pilot each need Arvin's yes.
4. **Pilot, then development, then held-out period**, as in Section 9, running alongside the frozen experiment only if the interference checks pass. Its results never change that experiment's scores, endpoints or decision rule, and the frozen experiment is not extended to chase this result.
5. **X add-on** only after Arvin approves spend and the on-chain-only test has a result. Then test whether X improves on the on-chain-only model (7.7).
6. **Any promotion** to scoring that affects the strategy belongs to a separately preregistered follow-on experiment.

## 12. Decisions needed and open points

For Arvin:

1. Whether to approve any X spend, and at what monthly cap (Section 10). Default: none.
2. Later, separately: applying the collector role, setting `VIRAL_SHADOW_ENABLED`, and starting the pilot.
3. Whether the Helius plan change on 2026-12-07 should leave any credit headroom for a collector (Section 3.3).

Resolved by the follow-on review (no longer open):

1. Matching rules freeze at pilot end. Score fitting, the bootstrap block length, and the sample target freeze at development end, before held-out enrollment (7.5, 9.3, 9.4). The sample target uses cluster-aware simulations, not the independent-pairs formula. Development observations do not count toward it. If the target is infeasible inside the frozen duration and budget, that result is recorded. The threshold is not relaxed and the duration is not extended after held-out results.
2. A random eligible comparator may be a high scorer. The question is score-based selection versus score-blind selection (7.3). The selected mint is excluded. Reuse follows a predefined rule. A draw is never redrawn. Resampling keeps the dependence when a mint is both a selection and a comparator.
3. Contemporaneous matching is a bounded window in minutes. The proposal is ±15 minutes, not the same UTC day. The comparator must already have been eligible. Otherwise the opportunity is unmatched (7.3).
4. `minute_aggregate` is quarantined. Its unobserved zeros support neither scores nor coverage claims. Any REL-009 consumer is flagged for REL-009 release review, not for this pull request (1, 3.2).
5. The ceiling of about 270 days is a planning proposal. It is not validated and it is not a spending approval (9.4).

Still a feasibility result, not a design choice:

1. At 3–8 eligible opportunities a day, a score-based selection may leave too few pairs for a held-out test (7.5). If so, the result is recorded as infeasible. The threshold is not relaxed and the duration is not extended after held-out results.

## Appendix A. Review change to section

| Review change                                                                                                                                                                                                                                                                                                                                                                                                          | Where                   |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------- |
| 0–100 is a ranking, not a probability; separate social and on-chain sub-scores                                                                                                                                                                                                                                                                                                                                         | 2                       |
| Verify on-chain inputs: source, population, freshness, missingness, incremental cost; label tracked-wallet-only; swaps vs transfers; routed-swap dedup; dust and pool/vault exclusions; collection cost is not zero                                                                                                                                                                                                    | 3                       |
| Exact mint and mint-linked URLs primary; ticker-only needs disambiguation                                                                                                                                                                                                                                                                                                                                              | 4.1                     |
| Latest 5 minutes vs preceding non-overlapping 15; insufficient history is missing                                                                                                                                                                                                                                                                                                                                      | 4.2                     |
| Author breadth vs repost amplification; deduplication shows suspected coordination only                                                                                                                                                                                                                                                                                                                                | 4.3                     |
| Capped follower weights; engagement and caller history as of that moment; matured outcomes                                                                                                                                                                                                                                                                                                                             | 4.3                     |
| Feature-level coverage beyond `x_live`; observation times, lag, incomplete pagination, rate-limit and budget failures, raw features, scoring versions; observed zero vs not observed; preserve original snapshot                                                                                                                                                                                                       | 5                       |
| Distinct on-chain-only and combined versions; no silent redistribution or pooling                                                                                                                                                                                                                                                                                                                                      | 2                       |
| Timing leakage; detection-time score to 60-minute net return primary; later scores and 15-minute returns exploratory; later score starts later; snapshots not independent                                                                                                                                                                                                                                              | 6, 7.2, 7.7             |
| Bound and isolate collection; universe and sampling rule in advance; own quotas; restricted writes; cannot affect admissions, sizing, execution or alerts                                                                                                                                                                                                                                                              | 8, 9.1                  |
| Primary question; match on venue, stage, age, liquidity; keep wallet and screen requirements; broader benchmark secondary                                                                                                                                                                                                                                                                                              | 7.1, 7.3, 7.6           |
| Identical execution assumptions; collector cost; equal-bankroll portfolio comparison                                                                                                                                                                                                                                                                                                                                   | 7.2, 7.4, 7.6           |
| Chronological development, fresh held-out period, frozen weights, cutoff, matching, horizon, stopping rule                                                                                                                                                                                                                                                                                                             | 7.5, 9.5                |
| Paired interval with time clustering; day-block or studentized bootstrap calibrated by simulation                                                                                                                                                                                                                                                                                                                      | 7.5                     |
| +5 point provisional advantage subject to cost; lower 95% bound above it; positive absolute economics; missing-data sensitivity                                                                                                                                                                                                                                                                                        | 7.4, 7.8                |
| No choosing best tier, timestamp or horizon after the holdout                                                                                                                                                                                                                                                                                                                                                          | 7.7                     |
| Go, No-go, Inconclusive; Go means controlled paper evaluation only                                                                                                                                                                                                                                                                                                                                                     | 7.8                     |
| Sample size in hundreds to thousands; 100–267 days is a planning range only; matching freezes at pilot end; sample target and block length freeze at development end; do not extend the frozen experiment                                                                                                                                                                                                              | 7.5, 9.3, 9.4           |
| Follow-on: matching rules freeze at pilot end; score fitting, bootstrap block length, and the sample target freeze at development end, before held-out enrollment; sample target from cluster-aware simulations, not the independent-pairs formula; development observations do not count; if infeasible inside duration and budget, record infeasible and do not relax the threshold or extend after held-out results | 7.5, 7.8, 9.3, 9.4, 9.5 |
| Follow-on: a random eligible comparator may be a high scorer (score-selection versus score-blind selection); exclude the selected mint; predefined comparator-reuse rule; never redraw; preserve dependence when a mint is both a selection and a comparator                                                                                                                                                           | 7.3, 7.5                |
| Follow-on: contemporaneous match is a bounded window in minutes (proposal ±15 minutes), not the same UTC day; the comparator was already eligible when the choice was possible; otherwise unmatched                                                                                                                                                                                                                    | 7.3                     |
| Follow-on: quarantine `minute_aggregate`; unobserved zeros cannot support scores or coverage claims; any REL-009 consumer is flagged for REL-009 release review                                                                                                                                                                                                                                                        | 1, 3.2, Appendix C      |
| Follow-on: the 270-day ceiling is a planning proposal, not validated and not a spending approval                                                                                                                                                                                                                                                                                                                       | 9.4                     |
| On-chain first, conditionally; otherwise schema and isolated collection with unavailable features unscored                                                                                                                                                                                                                                                                                                             | 1, 3, 11                |
| X: pay-per-use $0.005 per post and $0.010 per user; budget returned resources and enrichment; Arvin's approval first                                                                                                                                                                                                                                                                                                   | 10                      |
| Placement: finish REL-009, then a separate versioned change; later promotion by separate preregistration                                                                                                                                                                                                                                                                                                               | 11                      |

## Appendix B. Schema and role sketch (not applied; for the later change)

Illustrative only. Nothing here runs from this pull request.

```text
vir_candidate      (detection_id pk, mint, venue, universe 'U1'|'U2', detected_at, enrollment_ref)
vir_snapshot       (snapshot_id pk, detection_id, snapshot_kind 'detect'|'t05'|'t15'|'t30',
                    t_asof, read_started_at, read_finished_at, retrospective bool)
vir_feature_obs    (snapshot_id, feature_key, state, not_observed_reason, value_num, value_json,
                    window_start, window_end, observed_at, collection_lag_ms,
                    pagination_complete, pages_read, rate_limited, budget_blocked,
                    source_version, parser_version, raw_hash, supersedes_id)
vir_score          (snapshot_id, scoring_version, subscore_social, subscore_onchain,
                    composite, unscored_reason, computed_at)
vir_spend          (day, source, calls, credits, usd_estimate)
vir_coverage_daily (day, feature_key, scoring_version, attempted, observed, observed_zero,
                    not_observed_by_reason jsonb, lag_p50_ms, lag_p95_ms)
```

```text
-- DO NOT APPLY. Role shape only, in the style of infra/db/shadow-roles.sql.
-- CREATE ROLE fomo_viral LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT CONNECTION LIMIT 2;
-- GRANT SELECT ON candidates, ingest_coin, phasec_candidate, wallet_fill, coin_wallet_signal TO fomo_viral;
-- GRANT INSERT ON vir_candidate, vir_snapshot, vir_feature_obs, vir_score, vir_spend, vir_coverage_daily TO fomo_viral;
-- REVOKE UPDATE, DELETE, TRUNCATE ON ALL TABLES IN SCHEMA public FROM fomo_viral;
-- No grant on phasec_position, phasec_alert, autobuy_intent, phasec_execution, phasec_observation, raw_events.
```

## Appendix C. Evidence index

Repository, REL-009 candidate `eec90b9` unless noted. `main` is `cdbf6e7`.

- Subscription and stored events: `apps/ingestor/src/loop.ts` (`subscribe`, `storeObservation`), `packages/core/src/ingest/programs.ts` (names, `pumpTradeRetention`, `WALLET_TRACK_PROGRAMS`), `packages/core/src/config/env.ts` (`PUMP_SUBSCRIBE_TRADES`, `WALLET_MAX_WALLETS`, `X_MENTION_SOURCE`).
- Tracked wallets and amounts: `packages/core/src/ingest/wallets.ts` (`walletFillsFromParsed`, `walletBalanceDeltas`), `apps/ingestor/src/walletSubs.ts`.
- Credits and plans: `packages/core/src/ingest/budget.ts`, `docs/decisions.md` (trade-firehose estimate, stream cost, Free-plan note), `docs/runbook.md`.
- Holders and market inputs: `apps/screener/src/accounts.ts` (`walletTopHolderPct`, `loadTopHolders`, 6-hour refresh), `packages/core/src/db/phasec.ts` (`phasec_mint_cache` upsert, `saveSnapshots`), `apps/screener/src/cycle.ts` (8-day prune), `packages/core/src/phasec/market.ts`.
- Quarantined series **[REL-009]**: `minute_aggregate` in `packages/core/src/history/sync.ts`, `history/minutes.ts`. Unobserved zeros cannot support scores or coverage claims. Any existing REL-009 consumer is flagged separately for REL-009 release review.
- Social placeholders: `packages/core/src/ingest/xMentions.ts`, `socialCollect.ts`, `socialMeter.ts`, `socialSync.ts`.
- Experiment protocol and outcomes **[REL-009]**: `docs/experiment-v2-preregistration.md`, `packages/core/src/phasec/experimentProtocol.ts`, `records/decisionFacts.ts`.
- Isolation pattern **[REL-009]**: `docs/shadow-isolation.md`, `infra/db/shadow-roles.sql`, `packages/core/src/db/permissions.ts`, `scripts/migration-registry.mjs`.
- Earlier aggregate analyses (not re-run): `q5_latency.out`, `q4_recall.out`, `q10_coverage.out` under the owner's rebuild notes folder.
- External pages read 2026-12-05: X pay-per-usage pricing (`docs.x.com/x-api/getting-started/pricing`); Helius plans and credits (`helius.dev/docs/billing/plans`, `/credits`).
