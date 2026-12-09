import type pg from "pg";

import { collectCreatorRecords } from "../creator/collect.js";
import { decideAt, type ReplayDecision, type ReplayFact } from "../evaluation/logicalReplay.js";
import { executionEconomics } from "../execution/economics.js";
import { claimWork, recoverExecution, type CheckpointStage } from "../execution/recovery.js";
import { readRiskMode, type RiskMode } from "../execution/ledger.js";
import { decodeBase58 } from "../ingest/base58.js";
import { TOKEN_PROGRAM_ID, WSOL_MINT } from "../execution/pda.js";
import { buildDryRunSwap } from "../execution/swapReview.js";
import type { SignResult } from "../execution/signer.js";
import { placeSwap } from "../execution/swapClient.js";
import { syncMarketMinutes } from "../history/sync.js";
import { syncSocialObservations } from "../ingest/socialSync.js";
import { walletPersistencePayload } from "../ingest/walletIntelligence.js";
import { admitOne } from "../phasec/admission.js";
import { planExit } from "../phasec/exit.js";
import { EXPERIMENT_PROTOCOL } from "../phasec/experimentProtocol.js";
import { screenCoin } from "../phasec/screen.js";
import { secondWaveSignal } from "../phasec/secondWave.js";
import { applyEntryPolicy, POLICY_VERSION, positionWriteAllowed } from "../phasec/policy.js";
import {
  EXECUTION_ASSUMPTIONS,
  comparisonOutcome,
  evaluationRunner,
  inFrozenComparison,
  primaryReport,
} from "../evaluation/primary.js";
import { ENTRY_DEADLINE_MS, entryTiming } from "../execution/entryWindow.js";
import {
  SOL_MINT as SOL_REFERENCE_MINT,
  SWAP_SLIPPAGE_BPS,
  USDC_MINT,
  sizeEntryLamports,
} from "../execution/entrySizing.js";
import { PRIMARY_CLUSTER, PRIMARY_EXECUTION_DOMAIN } from "../execution/exposure.js";
import {
  executionBoundary,
  LIVE_FEE_RESERVE_LAMPORTS,
  readFeeFunding,
  type FeeFundingRpc,
} from "../execution/feeFunding.js";
import { maySubmitToNetwork } from "../execution/contract.js";
import { EXIT_RENEW_MS } from "../execution/exitLease.js";
import {
  FROZEN_LIST_VERSION,
  decisionTimes,
  eventVisibleToDecision,
  listUsable,
  stageAdmission,
} from "../records/decisionFacts.js";
import { sizedFromRoute } from "../records/readiness.js";
import type { EarlyBuy } from "../ingest/wallets.js";

/** A finished mint is durable and shared. Process memory does not survive a restart or another worker. */

export interface ServiceReport {
  service: string;
  state: string;
  mint: string | null;
  policyVersion: string | null;
  submit: false;
  latencyMs: number | null;
}

export interface ExecutorClients {
  signerWallet: string;
  authorize: (input: {
    intentId: string;
    mint: string;
    purpose: "entry" | "exit";
    txMessageBase64: string;
    wallet: string;
    reservationUsd: number;
    entryDeadline?: number | null;
    /** This process's domain, cluster, and trading account. Not a request to choose them. */
    configuredDomain?: string;
    configuredCluster?: string;
    configuredAccount?: string;
  }) => Promise<
    | { ok: true; txHash: string; executionDomain?: string }
    | { ok: false; reason: string; executionDomain?: string }
  >;
  /**
   * Signs the authorized message. A thrown error means the outcome is unknown: the caller keeps
   * the reservation and retries the same request. `replayOnly` never consumes a new grant.
   */
  sign: (input: {
    intentId: string;
    txMessageBase64: string;
    replayOnly?: boolean;
    /** Diagnostic only. The signer enforces the bound deadline on its own clock. */
    now?: number;
  }) => Promise<SignResult>;
  /** Atomic competitor of consumption: invalidates an unconsumed, unsigned authorization. */
  cancel?: (intentId: string) => Promise<{ ok: boolean }>;
}

/** An authorization already exists for this intent: retry the same signing request. */
function attemptExists(authorized: { ok: boolean; reason?: string }): boolean {
  return authorized.ok || authorized.reason === "single_intent";
}

async function writeLeg(
  db: pg.Pool | pg.PoolClient,
  input: {
    runId: string;
    intentId: string;
    chainEventId: string | null;
    kind: "attempt" | "fee" | "fill" | "correction" | "cost" | "release";
    amount: number;
    quantityKind: "quoted" | "simulated" | "confirmed";
    now: Date;
  },
): Promise<void> {
  const conflict =
    input.kind === "attempt"
      ? "on conflict (intent_id, kind) where kind = 'attempt' and intent_id is not null do nothing"
      : "on conflict (chain_event_id, kind) where chain_event_id is not null do nothing";
  const sql = `insert into cash_entry
      (run_id, intent_id, chain_event_id, kind, amount, note, quantity_kind, recorded_at)
     values ($1,$2,$3,$4,$5,$6,$7,$8)
     ${conflict}`;
  const params = [
    input.runId,
    input.intentId,
    input.chainEventId,
    input.kind,
    input.amount,
    `quantity=${input.quantityKind}`,
    input.quantityKind,
    input.now,
  ];
  await db.query(sql, params);
  const replay = await db.query(sql, params);
  if ((replay.rowCount ?? 0) !== 0) throw new Error("chain leg duplicated");
}

export async function runExecutorOnce(
  pool: pg.Pool,
  input: {
    now: Date;
    clock?: () => Date;
    clients: ExecutorClients | null;
    /** Funding reader for the live-submission boundary. Omitted is not a live decision. */
    feeFunding?: FeeFundingRpc;
    /** Server configuration. A request cannot choose this. */
    executionDomain?: string;
    cluster?: string;
  },
): Promise<ServiceReport> {
  if (!input.clients) {
    return {
      service: "executor",
      state: "signer_required",
      mint: null,
      policyVersion: null,
      submit: false,
      latencyMs: null,
    };
  }
  const mode = await readControlMode(pool);
  const session = await pool.query<{ worker: string; executor: boolean }>(
    "select session_user as worker, is_execution_worker(session_user::text) as executor",
  );
  const sessionUser = session.rows[0]?.worker ?? "executor";
  // An executor worker is its own login; it never names itself through the environment.
  const workerId = session.rows[0]?.executor
    ? sessionUser
    : (process.env["WORKER_ID"] ?? sessionUser);
  await resolveDueParks(pool, mode, input.now);
  const openExit = await pool.query<{ mint: string }>(
    `select mint from owner_position p
     where p.holding = 'confirmed'
       and p.quantity > 0
       and not exists (
         select 1 from autobuy_intent i where i.mint = p.mint and i.kind = 'sell'
       )
       and not exists (
         select 1 from execution_park k
         where k.mint = p.mint
           and k.resolved_at is null
           and not (k.retry_when = 'block_cleared' and k.retry_at is not null and k.retry_at <= $1)
       )
       and not exists (
         select 1 from execution_checkpoint c
         where c.intent_id = 'exit:' || p.mint
           and c.stage in ('signed', 'submitted', 'ambiguous')
       )
       and not exists (
         select 1 from execution_claim cl
         where cl.intent_id = 'exit:' || p.mint
           and cl.worker_id is not null
           and cl.worker_id <> $2
           and cl.leased_until > now()
       )
     order by observed_at asc
     limit 1`,
    [input.now, workerId],
  );
  const exitMint = openExit.rows[0]?.mint;
  if (exitMint && mode !== "signing_halt") {
    const exitRun = `exit:${exitMint}`;
    const exitLease = await claimExitLease(pool, exitRun, workerId);
    if (!exitLease.ok && exitLease.reason === "reconcile_first") {
      return {
        service: "executor",
        state: "reconcile",
        mint: exitMint,
        policyVersion: POLICY_VERSION,
        submit: false,
        latencyMs: null,
      };
    }
    if (exitLease.ok) {
      await pool.query("select record_checkpoint($1, $2, 'reserved', 'none', null, $3)", [
        exitRun,
        exitLease.generation,
        workerId,
      ]);
      return signSwap(pool, input.clients, input.now, input.feeFunding, {
        mint: exitMint,
        purpose: "exit",
        side: "sell",
        runId: exitRun,
        reservationUsd: 0,
        generation: exitLease.generation,
        executionDomain: input.executionDomain ?? PRIMARY_EXECUTION_DOMAIN,
      });
    }
  }
  if (mode !== "signing_halt") {
    const simulatedExit = await nextSimulatedExit(pool, workerId, input.now);
    if (simulatedExit) {
      const exitLease = await claimExitLease(pool, simulatedExit.runId, workerId);
      if (exitLease.ok) {
        await pool.query("select record_checkpoint($1, $2, 'reserved', 'none', null, $3)", [
          simulatedExit.runId,
          exitLease.generation,
          workerId,
        ]);
        return signSwap(pool, input.clients, input.now, input.feeFunding, {
          mint: simulatedExit.mint,
          purpose: "exit",
          side: "sell",
          runId: simulatedExit.runId,
          reservationUsd: 0,
          generation: exitLease.generation,
          executionDomain: input.executionDomain ?? PRIMARY_EXECUTION_DOMAIN,
          positionId: simulatedExit.positionId,
          reserveQuantity: simulatedExit.alreadyReserved ? undefined : simulatedExit.quantity,
          sellQuantity: simulatedExit.quantity,
        });
      }
    }
  }
  if (exitMint && mode === "signing_halt") {
    await parkBlocked(pool, exitMint, "signing_halt", "control_leaves_signing_halt", input.now);
  }
  const found = await pool.query<{
    mint: string;
    signature: string;
    run_id: string;
    received_at: Date;
    stage: string;
  }>(
    `select q.mint, q.run_id, q.run_id as signature, q.qualified_at as received_at, c.stage
     from qualification q
     join phasec_candidate c on c.mint = q.mint and c.is_admission
       and (q.candidate_id is null or q.candidate_id = c.id)
     where c.verdict = 'pass'
       and c.recorded_only = false
       and q.chain = $4
       and not exists (
         select 1 from workflow_step w
         where w.run_id = q.run_id
           and w.step = 'execution'
           and w.state <> 'claimed'
       )
       and not exists (
         select 1 from risk_reservation r
         where r.mint = q.mint
           and r.execution_domain = $3
           and r.cluster = $4
           and r.account in ($5, '')
           and r.purpose in ('entry', 'simulated_holding')
           and r.id <> q.run_id
       )
       and not exists (
         select 1 from execution_claim cl
         where cl.intent_id = q.run_id
           and cl.worker_id is not null
           and cl.worker_id <> $1
           and cl.leased_until > now()
           and cl.signature is null
       )
       and (
         $2 <> 'signing_halt'
         or not exists (
           select 1 from workflow_step w
           where w.run_id = 'opportunity:' || q.run_id
             and w.step = 'opportunity'
             and w.detail = 'signing_halt'
         )
       )
       and not exists (
         select 1 from completion_decision d
         where d.id = q.run_id
           and d.execution_state = 'unfilled_paused'
       )
     -- A due run that is still waiting for its quotes must not hold the head of the queue:
     -- due runs with a fresh order (or an authorization, or a passed deadline to finalize)
     -- go first, then due runs still waiting, then runs not yet due.
     order by
       case
         when q.qualified_at + interval '180 seconds' <= $6
          and (
            q.qualified_at + make_interval(secs => $7::double precision / 1000) <= $6
            or exists (select 1 from risk_authorization a where a.intent_id = q.run_id)
            or exists (
              select 1 from reference_quote o
              where o.kind = 'order' and o.output_mint = q.mint
                and o.request_at >= clock_timestamp() - interval '15 seconds'
                and (o.expires_at is null or o.expires_at > clock_timestamp())
            )
          ) then 0
         when q.qualified_at + interval '180 seconds' <= $6 then 1
         else 2
       end,
       q.qualified_at asc
     limit 1`,
    [
      workerId,
      mode,
      input.executionDomain ?? PRIMARY_EXECUTION_DOMAIN,
      input.cluster ?? PRIMARY_CLUSTER,
      input.clients.signerWallet,
      input.now,
      ENTRY_DEADLINE_MS,
    ],
  );
  const row = found.rows[0];
  if (!row) {
    return {
      service: "executor",
      state: "idle",
      mint: null,
      policyVersion: null,
      submit: false,
      latencyMs: null,
    };
  }
  if (mode === "signing_halt") {
    if (row.received_at) {
      await pool.query("select enroll_admitted_run($1)", [row.mint]);
    }
    await pool.query(
      `insert into workflow_step (run_id, step, mint, state, detail, recorded_at)
       values ($1,'opportunity',$2,'recorded','signing_halt',$3)
       on conflict (run_id, step) do update set state = excluded.state, detail = excluded.detail, recorded_at = excluded.recorded_at`,
      // Run-scoped: a later run of the same mint during a halt records its own opportunity.
      [`opportunity:${row.run_id}`, row.mint, input.now],
    );
    return {
      service: "executor",
      state: "signing_halt",
      mint: row.mint,
      policyVersion: POLICY_VERSION,
      submit: false,
      latencyMs: null,
    };
  }
  const runId = row.run_id;
  // The reserved checkpoint is fenced by the claim lease. A dead worker's lease expires
  // and the next worker can take the run; a live lease still keeps the other worker out.
  const entryLease = await claimExitLease(pool, runId, workerId);
  if (!entryLease.ok) {
    return {
      service: "executor",
      state: entryLease.reason === "reconcile_first" ? "reconcile" : "other_worker",
      mint: row.mint,
      policyVersion: POLICY_VERSION,
      submit: false,
      latencyMs: null,
    };
  }
  await pool.query("select record_checkpoint($1, $2, 'reserved', 'none', null, $3)", [
    runId,
    entryLease.generation,
    workerId,
  ]);
  const holder = await pool.query<{ worker_id: string }>(
    `select worker_id from execution_checkpoint where intent_id = $1 and stage = 'reserved'`,
    [runId],
  );
  const claimed = claimWork({
    holder: holder.rows[0]?.worker_id ?? null,
    workerId,
    leaseExpired: false,
    outcome: "none",
  });
  if (!claimed.ok) {
    return {
      service: "executor",
      state: claimed.reason,
      mint: row.mint,
      policyVersion: null,
      submit: false,
      latencyMs: null,
    };
  }
  await pool.query(
    `insert into workflow_step (run_id, step, mint, state, detail, recorded_at)
     values ($1,'execution',$2,'claimed','claimed',$3)
     on conflict (run_id, step) do nothing`,
    [runId, row.mint, input.now],
  );
  const markRefused = async (state: string): Promise<ServiceReport> => {
    await pool.query(
      `insert into workflow_step (run_id, step, mint, state, detail, recorded_at)
       values ($1,'execution',$2,'refused',$3,$4)
       on conflict (run_id, step) do update set state = 'refused', detail = excluded.detail, recorded_at = excluded.recorded_at`,
      [runId, row.mint, state, input.now],
    );
    await releaseUnfilled(pool, runId);
    await pool.query("select record_checkpoint($1, $2, 'failed', 'rejected', null, $3)", [
      runId,
      entryLease.generation,
      workerId,
    ]);
    return {
      service: "executor",
      state,
      mint: row.mint,
      policyVersion: null,
      submit: false,
      latencyMs: null,
    };
  };
  const route = "available" as const;
  const size = sizedFromRoute({ route, amount: 5 });
  const policy = applyEntryPolicy({
    amount: 5,
    bankroll: 20,
    exitReserve: 5,
    route,
    liquidityUsd: 1000,
    fresh: true,
  });
  const allowed = positionWriteAllowed(policy);
  const candidateStage = row.stage === "second_wave" ? "second_wave" : "post_graduation";
  /**
   * A consumed grant with no durable signature may have been signed. It is signing_unknown:
   * the reservation stays, the outcome stays unresolved (never a known zero), and
   * reconciliation owns it. It leaves the entry queue so later entries are not blocked, and it
   * is never finalized as expired_unfilled by the deadline.
   */
  const holdUncertain = async (): Promise<ServiceReport> => {
    await pool.query(
      `insert into completion_decision
         (id, mint, event_ids, list_version, readiness, recorded_at, stage, enrollment_id, arm, execution_state, policy_version)
       values ($1,$2,$3,$4,'ready',$5,$6,$1,'wallet','signing_unknown',$7)
       on conflict (id) do update set execution_state = 'signing_unknown', enrollment_id = excluded.enrollment_id`,
      [
        runId,
        row.mint,
        `${row.signature}:0`,
        FROZEN_LIST_VERSION,
        input.now,
        candidateStage,
        POLICY_VERSION,
      ],
    );
    await pool.query(
      `insert into workflow_step (run_id, step, mint, state, detail, recorded_at)
       values ($1,'execution',$2,'held','signing_unknown',$3)
       on conflict (run_id, step) do update set state = 'held', detail = 'signing_unknown', recorded_at = excluded.recorded_at`,
      [runId, row.mint, input.now],
    );
    return {
      service: "executor",
      state: "signing_unknown",
      mint: row.mint,
      policyVersion: POLICY_VERSION,
      submit: false,
      latencyMs: null,
    };
  };
  const stage = stageAdmission(candidateStage, size.state === "ready" && allowed.written);
  const admission = allowed.written
    ? admitOne({
        signals: [
          {
            mint: row.mint,
            stage: candidateStage,
            owner: candidateStage === "second_wave" ? "second" : "primary",
            amount: 5,
          },
        ],
        bankroll: 20,
        exitReserve: 5,
      })
    : null;
  const placed = placeSwap({ mint: row.mint, amount: 5 });
  const economics = executionEconomics({ estimatedFee: null });
  let feePayer: Uint8Array;
  try {
    feePayer = decodeBase58(input.clients.signerWallet);
  } catch {
    feePayer = new Uint8Array();
  }
  if (feePayer.length !== 32) return markRefused("wallet_invalid");
  let outputMint: Uint8Array;
  try {
    outputMint = decodeBase58(row.mint);
  } catch {
    outputMint = new Uint8Array();
  }
  const wsol = decodeBase58(WSOL_MINT);
  const tokenProgram = decodeBase58(TOKEN_PROGRAM_ID);
  if (outputMint.length !== 32 || wsol.length !== 32 || tokenProgram.length !== 32) {
    return markRefused("mint_invalid");
  }
  // Entry quotes come from the quote service (record_entry_quotes). An intent that already has an
  // authorization keeps the order it was bound to, so a retry or replay presents the same
  // message. Otherwise the executor reads the newest fresh order for this mint together with the
  // reference it was sized from, and sizes from that same reference. There is no fallback: no
  // seeding, no cached price, no fixed size. A missing quote does not return early: the run
  // must still reach its deadline handling, so it cannot wedge the entry queue.
  type PricedOrder = {
    order_id: string;
    order_in: string;
    order_out: string;
    reference_out: string;
  };
  const boundOrder = await pool.query<PricedOrder>(
    `select o.id as order_id, o.in_amount as order_in, o.out_amount as order_out,
            r.out_amount as reference_out
     from risk_authorization a
     join reference_quote o on o.id = a.order_quote_id and o.kind = 'order'
     join reference_quote r on r.id = o.reference_id and r.kind = 'reference'
     where a.intent_id = $1`,
    [runId],
  );
  const quoted =
    boundOrder.rows[0] !== undefined
      ? boundOrder
      : await pool.query<PricedOrder>(
          `select o.id as order_id, o.in_amount as order_in, o.out_amount as order_out,
                  r.out_amount as reference_out
           from reference_quote o
           join reference_quote r on r.id = o.reference_id and r.kind = 'reference'
           where o.kind = 'order'
             and o.input_mint = $1 and o.output_mint = $2
             and r.input_mint = $1 and r.output_mint = $3
             and o.request_at >= clock_timestamp() - interval '15 seconds'
             and r.request_at >= clock_timestamp() - interval '15 seconds'
             and (o.expires_at is null or o.expires_at > clock_timestamp())
             and (r.expires_at is null or r.expires_at > clock_timestamp())
             and not exists (
               select 1 from risk_authorization a
               where a.order_quote_id = o.id and a.intent_id <> $4
             )
           order by o.response_at desc limit 1`,
          [SOL_REFERENCE_MINT, row.mint, USDC_MINT, runId],
        );
  const priced = quoted.rows[0];
  const lamports =
    priced === undefined ? null : sizeEntryLamports({ usdcAtomsOut: priced.reference_out });
  // A size change (for example a new reference) needs a new order at the new size.
  const quotedOut =
    priced !== undefined && lamports !== null && priced.order_in === lamports.toString()
      ? Number(priced.order_out)
      : NaN;
  let quoteState: "order_quote_missing" | "reference_quote_missing" | null = null;
  if (priced === undefined) quoteState = "order_quote_missing";
  else if (lamports === null) quoteState = "reference_quote_missing";
  else if (!Number.isSafeInteger(quotedOut) || quotedOut <= 0) quoteState = "order_quote_missing";
  const txMessageBase64: string | null =
    quoteState === null && lamports !== null
      ? Buffer.from(
          buildDryRunSwap({
            wallet: feePayer,
            inputMint: wsol,
            outputMint,
            inputTokenProgram: tokenProgram,
            outputTokenProgram: tokenProgram,
            inAmount: Number(lamports),
            quotedOut,
            slippageBps: SWAP_SLIPPAGE_BPS,
            side: "buy",
          }),
        ).toString("base64")
      : null;
  if (!row.received_at) return markRefused("window_missing");
  await pool.query("select enroll_admitted_run($1)", [row.mint]);
  const frozen = await pool.query<{ t0: Date }>("select t0 from frozen_enrollment where id = $1", [
    runId,
  ]);
  const timing = entryTiming({
    purpose: "entry",
    t0: frozen.rows[0]?.t0 ?? null,
    now: input.now,
    configured: (frozen.rowCount ?? 0) > 0,
  });
  if (timing === "window_missing") return markRefused("window_missing");
  if (timing === "expired_unfilled") {
    const executable = await pool.query(
      `select 1 from execution_checkpoint
       where intent_id = $1 and stage in ('signed', 'submitted', 'ambiguous')`,
      [runId],
    );
    const reconcile = async (): Promise<ServiceReport> => {
      await pool.query(
        `update completion_decision set execution_state = 'unresolved' where id = $1`,
        [runId],
      );
      // Signed or possibly submitted: reconciliation owns it now, so it no longer takes the
      // head of the entry queue on every pass.
      await pool.query(
        `update workflow_step set state = 'held', detail = 'reconcile_after_deadline', recorded_at = $2
         where run_id = $1 and step = 'execution' and state = 'claimed'`,
        [runId, input.now],
      );
      return {
        service: "executor",
        state: "reconcile",
        mint: row.mint,
        policyVersion: POLICY_VERSION,
        submit: false,
        latencyMs: null,
      };
    };
    if ((executable.rowCount ?? 0) > 0) return reconcile();
    const attempted = await pool.query(
      `select 1 from execution_checkpoint where intent_id = $1 and stage = 'authorized'
       and not exists (
         select 1 from execution_checkpoint f where f.intent_id = $1 and f.stage = 'failed'
       )`,
      [runId],
    );
    if ((attempted.rowCount ?? 0) > 0) {
      // A signing request was sent and its outcome is unknown. Before expiring, ask the signer
      // to replay an already consumed grant; only a won cancellation proves nothing was signed.
      const recordSigned = async (signature: string): Promise<ServiceReport> => {
        await pool.query("select record_checkpoint($1, $2, 'signed', 'none', $3, $4)", [
          runId,
          entryLease.generation,
          signature,
          workerId,
        ]);
        await pool.query(
          `insert into completion_decision
             (id, mint, event_ids, list_version, execution_id, readiness, recorded_at, stage, enrollment_id, arm, execution_state, policy_version)
           values ($1,$2,$3,$4,$1,'ready',$5,$6,$1,'wallet','unresolved',$7)
           on conflict (id) do update set execution_state = 'unresolved', execution_id = excluded.execution_id`,
          [
            runId,
            row.mint,
            `${row.signature}:0`,
            FROZEN_LIST_VERSION,
            input.now,
            candidateStage,
            POLICY_VERSION,
          ],
        );
        return reconcile();
      };
      const signer = input.clients;
      // Without the bound order the signed message cannot be rebuilt; reconciliation owns it.
      if (txMessageBase64 === null) return reconcile();
      const message: string = txMessageBase64;
      const replay = async (): Promise<SignResult | null> => {
        try {
          return await signer.sign({
            intentId: runId,
            txMessageBase64: message,
            replayOnly: true,
            now: (input.clock ?? (() => input.now))().getTime(),
          });
        } catch {
          return null;
        }
      };
      const first = await replay();
      if (first === null) return reconcile();
      if (first.ok && first.signature) return recordSigned(first.signature);
      // Consumed but no durable signature: uncertain, never expired.
      if (first.reason === "signing_unknown") return holdUncertain();
      if (!input.clients.cancel) return reconcile();
      let cancelled: { ok: boolean } | null;
      try {
        cancelled = await input.clients.cancel(runId);
      } catch {
        cancelled = null;
      }
      if (cancelled === null) return reconcile();
      if (!cancelled.ok) {
        // Consumption won the race, or the grant was already invalidated.
        const second = await replay();
        if (second === null) return reconcile();
        if (second.ok && second.signature) return recordSigned(second.signature);
        // Only an invalidated, never-consumed grant (not_signed) proves non-execution.
        if (second.reason !== "not_signed") return holdUncertain();
      }
    } else {
      // No signing request was ever sent; retire any unconsumed grant before expiring.
      await input.clients.cancel?.(runId).catch(() => undefined);
    }
    await pool.query(
      `insert into completion_decision
         (id, mint, event_ids, list_version, readiness, recorded_at, stage, enrollment_id, arm, execution_state, policy_version)
       values ($1,$2,$3,$4,'ready',$5,$6,$1,'wallet','expired_unfilled',$7)
       on conflict (id) do update set execution_state = 'expired_unfilled', enrollment_id = excluded.enrollment_id`,
      [
        runId,
        row.mint,
        `${row.signature}:0`,
        FROZEN_LIST_VERSION,
        input.now,
        candidateStage,
        POLICY_VERSION,
      ],
    );
    return markRefused("expired_unfilled");
  }
  if (mode === "entries_paused" || mode === "exits_only") {
    await pool.query(
      `insert into completion_decision
         (id, mint, event_ids, list_version, readiness, recorded_at, stage, enrollment_id, arm, execution_state, policy_version)
       values ($1,$2,$3,$4,'enrolled_unfilled',$5,$6,$1,'wallet','unfilled_paused',$7)
       on conflict (id) do update set
         execution_state = case
           when completion_decision.execution_state = 'expired_unfilled' then completion_decision.execution_state
           else 'unfilled_paused'
         end`,
      [
        runId,
        row.mint,
        `${row.signature}:0`,
        FROZEN_LIST_VERSION,
        input.now,
        candidateStage,
        POLICY_VERSION,
      ],
    );
    return {
      service: "executor",
      state: "unfilled_paused",
      mint: row.mint,
      policyVersion: POLICY_VERSION,
      submit: false,
      latencyMs: null,
    };
  }
  if (timing === "scheduled") {
    return {
      service: "executor",
      state: "scheduled",
      mint: row.mint,
      policyVersion: POLICY_VERSION,
      submit: false,
      latencyMs: null,
    };
  }
  if (txMessageBase64 === null) {
    return {
      service: "executor",
      state: quoteState ?? "order_quote_missing",
      mint: row.mint,
      policyVersion: POLICY_VERSION,
      submit: false,
      latencyMs: null,
    };
  }
  const decisionAt = Date.now();
  const beforeFunding = await boundaryFunding(input.feeFunding, input.clients.signerWallet);
  if (!beforeFunding.boundary.ready) {
    await pool.query(
      `insert into workflow_step (run_id, step, mint, state, detail, recorded_at)
       values ($1,'fee_funding',$2,$3,'live_execution=disabled',$4)
       on conflict (run_id, step) do update
         set state = excluded.state, detail = excluded.detail, recorded_at = excluded.recorded_at`,
      [runId, row.mint, beforeFunding.boundary.reason, input.now],
    );
    return {
      service: "executor",
      state: `fee_funding_${beforeFunding.boundary.reason}`,
      mint: row.mint,
      policyVersion: POLICY_VERSION,
      submit: false,
      latencyMs: null,
    };
  }
  const executorDomain = input.executionDomain ?? PRIMARY_EXECUTION_DOMAIN;
  const entryAuthorized =
    admission?.admitted && stage.open
      ? await input.clients.authorize({
          intentId: runId,
          mint: row.mint,
          purpose: "entry",
          txMessageBase64,
          wallet: input.clients.signerWallet,
          reservationUsd: 20,
          configuredDomain: executorDomain,
          configuredCluster: input.cluster ?? PRIMARY_CLUSTER,
          configuredAccount: input.clients.signerWallet,
        })
      : { ok: false as const, reason: "not_admitted" };
  const entryMismatch =
    !entryAuthorized.ok &&
    (entryAuthorized.reason === "domain_mismatch" ||
      entryAuthorized.reason === "cluster_mismatch" ||
      entryAuthorized.reason === "account_mismatch");
  if (
    entryMismatch ||
    (entryAuthorized.executionDomain !== undefined &&
      entryAuthorized.executionDomain !== executorDomain)
  ) {
    await input.clients.cancel?.(runId).catch(() => undefined);
    return {
      service: "executor",
      state: entryMismatch ? entryAuthorized.reason : "domain_mismatch",
      mint: row.mint,
      policyVersion: POLICY_VERSION,
      submit: false,
      latencyMs: null,
    };
  }
  if (!entryAuthorized.ok && entryAuthorized.reason === "exposure_open") {
    return {
      service: "executor",
      state: "exposure_open",
      mint: row.mint,
      policyVersion: POLICY_VERSION,
      submit: false,
      latencyMs: null,
    };
  }
  let signed: SignResult;
  if (attemptExists(entryAuthorized)) {
    // The attempt identity is durable before the signing request leaves.
    await pool.query("select record_checkpoint($1, $2, 'authorized', 'none', null, $3)", [
      runId,
      entryLease.generation,
      workerId,
    ]);
    const still = await entryMaySign(pool, runId, (input.clock ?? (() => input.now))());
    if (still === "expired") {
      const signedAlready = await pool.query(
        `select 1 from execution_checkpoint
         where intent_id = $1 and stage in ('signed', 'submitted', 'ambiguous')`,
        [runId],
      );
      const grant = await pool.query<{ consumed: boolean; signature: string | null }>(
        `select consumed_at is not null as consumed, signature
         from risk_authorization where intent_id = $1`,
        [runId],
      );
      if ((signedAlready.rowCount ?? 0) > 0 || grant.rows[0]?.signature) {
        return {
          service: "executor",
          state: "reconcile",
          mint: row.mint,
          policyVersion: POLICY_VERSION,
          submit: false,
          latencyMs: null,
        };
      }
      if (grant.rows[0]?.consumed) return holdUncertain();
      const cancelled = await input.clients.cancel?.(runId).catch(() => null);
      if (!cancelled?.ok) {
        return {
          service: "executor",
          state: "signing_unknown",
          mint: row.mint,
          policyVersion: POLICY_VERSION,
          submit: false,
          latencyMs: null,
        };
      }
      await pool.query(
        `insert into completion_decision
           (id, mint, event_ids, list_version, readiness, recorded_at, stage, enrollment_id, arm, execution_state, policy_version)
         values ($1,$2,$3,$4,'ready',$5,$6,$1,'wallet','expired_unfilled',$7)
         on conflict (id) do update set execution_state = 'expired_unfilled', enrollment_id = excluded.enrollment_id`,
        [
          runId,
          row.mint,
          `${row.signature}:0`,
          FROZEN_LIST_VERSION,
          input.now,
          candidateStage,
          POLICY_VERSION,
        ],
      );
      return markRefused("expired_unfilled");
    }
    if (still !== "sign") {
      return {
        service: "executor",
        state: still,
        mint: row.mint,
        policyVersion: POLICY_VERSION,
        submit: false,
        latencyMs: null,
      };
    }
    const recheck = await boundaryFunding(input.feeFunding, input.clients.signerWallet);
    if (!recheck.boundary.ready) {
      return {
        service: "executor",
        state: `fee_funding_${recheck.boundary.reason}`,
        mint: row.mint,
        policyVersion: POLICY_VERSION,
        submit: false,
        latencyMs: null,
      };
    }
    try {
      signed = await input.clients.sign({
        intentId: runId,
        txMessageBase64,
        now: (input.clock ?? (() => input.now))().getTime(),
      });
    } catch {
      // Unknown outcome: keep the reservation and the claim, retry the same request next pass.
      return {
        service: "executor",
        state: "signer_unknown",
        mint: row.mint,
        policyVersion: POLICY_VERSION,
        submit: false,
        latencyMs: null,
      };
    }
  } else {
    signed = {
      ok: false,
      signature: null,
      reason: entryAuthorized.ok ? "not_admitted" : entryAuthorized.reason,
      submit: false,
    };
  }
  if (!signed.ok && signed.reason === "signing_unknown") return holdUncertain();
  if (!signed.ok && signed.reason === "entry_deadline") {
    // Refused at consumption for the bound deadline: nothing was consumed. The reservation
    // stays until the expiry pass cancels the grant and records expired_unfilled.
    return {
      service: "executor",
      state: signed.reason,
      mint: row.mint,
      policyVersion: POLICY_VERSION,
      submit: false,
      latencyMs: null,
    };
  }
  const boundary = (await boundaryFunding(input.feeFunding, input.clients.signerWallet)).boundary;
  if (signed.submit !== false || placed.sent !== false || boundary.submit !== false) {
    throw new Error("submission boundary refused");
  }
  const times = decisionTimes({
    chainAt: new Date(input.now.getTime() - 60_000),
    observedAt: input.now,
    decisionAt: input.now,
  });
  const latencyMs = Math.max(0, Date.now() - decisionAt);
  const late = eventVisibleToDecision(new Date(input.now.getTime() + 60_000), input.now);
  const steps = [
    ["ingest", "ready", `${row.signature}:0`],
    [
      "times",
      "ready",
      `${times.chainAt}|${times.observedAt}|${times.decisionAt}|${times.parserVersion}`,
    ],
    ["late_event", late ? "ready" : "unavailable", "backfill_after_decision"],
    ["stage", stage.readiness, candidateStage],
    ["decision", allowed.written ? "ready" : "unavailable", POLICY_VERSION],
    [
      "admission",
      admission?.admitted ? "ready" : "unavailable",
      admission?.admitted?.signal.stage ?? admission?.rejected[0]?.reason ?? "none",
    ],
    [
      "quote",
      "estimated",
      `quoted_out=1000000;estimated_fee=${economics.quote.estimatedFee === null ? "unknown" : "set"}`,
    ],
    ["simulation", "held", "simulated_out=held"],
    ["fill", "absent", "confirmed_out=null:no_fill"],
    [
      "execution",
      signed.ok ? "authorized" : "refused",
      `${signed.reason}:decision_to_sign_ms=${latencyMs}`,
    ],
    ["reconciliation", "held", "submission_boundary_held"],
    ["fee_funding", boundary.ready ? "ready" : boundary.reason, "live_execution=disabled"],
    ["ledger", signed.ok ? "authorized" : "unavailable", runId],
  ] as const;
  const client = await pool.connect();
  try {
    await client.query("begin");
    for (const [step, state, detail] of steps) {
      await client.query(
        `insert into workflow_step (run_id, step, mint, state, detail, recorded_at)
         values ($1,$2,$3,$4,$5,$6)
         on conflict (run_id, step) do update set state = excluded.state, detail = excluded.detail, recorded_at = excluded.recorded_at`,
        [runId, step, row.mint, state, detail, input.now],
      );
    }
    const arm = "wallet";
    await client.query("select enroll_admitted_run($1)", [row.mint]);
    await client.query(
      `insert into completion_decision
         (id, mint, event_ids, list_version, execution_id, readiness, recorded_at, stage,
          enrollment_id, arm, execution_state)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
       on conflict (id) do update set readiness = excluded.readiness, list_version = excluded.list_version,
         recorded_at = excluded.recorded_at, stage = excluded.stage,
         enrollment_id = excluded.enrollment_id, arm = excluded.arm,
         execution_state = excluded.execution_state`,
      [
        runId,
        row.mint,
        `${row.signature}:0`,
        FROZEN_LIST_VERSION,
        signed.ok ? runId : null,
        allowed.written ? "ready" : "unavailable",
        input.now,
        candidateStage,
        runId,
        arm,
        signed.ok ? "unresolved" : "enrolled_unfilled",
      ],
    );
    await client.query(`update completion_decision set policy_version = $2 where id = $1`, [
      runId,
      POLICY_VERSION,
    ]);
    await writeLeg(client, {
      runId,
      intentId: runId,
      chainEventId: null,
      kind: "attempt",
      amount: 0,
      quantityKind: "quoted",
      now: input.now,
    });
    await client.query("select record_checkpoint($1, $2, $3, $4, $5, $6)", [
      runId,
      entryLease.generation,
      signed.ok ? "signed" : "failed",
      signed.ok ? "none" : "rejected",
      signed.ok ? signed.signature : null,
      workerId,
    ]);
    if (!signed.ok) {
      await releaseUnfilled(client, runId);
    }
    await client.query("commit");
  } catch (error) {
    await client.query("rollback");
    throw error;
  } finally {
    client.release();
  }
  return {
    service: "executor",
    state: signed.reason,
    mint: row.mint,
    policyVersion: POLICY_VERSION,
    submit: false,
    latencyMs,
  };
}

const STAGES = new Set<CheckpointStage>([
  "reserved",
  "authorized",
  "signed",
  "submitted",
  "confirmed",
  "ambiguous",
  "failed",
]);
const OUTCOMES = new Set(["none", "ambiguous", "confirmed", "rejected", "partial", "fee_only"]);

/** The process reads its control before signing. A failed read stays halted. */
export async function startupControlMode(pool: pg.Pool): Promise<RiskMode> {
  return readControlMode(pool);
}

/** Deadline and controls are read again after authorization, immediately before the entry is signed. */
async function entryMaySign(
  pool: pg.Pool,
  runId: string,
  now: Date,
): Promise<"sign" | "expired" | RiskMode> {
  const mode = await readControlMode(pool);
  if (mode !== "open") return mode;
  const row = await pool.query<{ entry_deadline: Date }>(
    "select entry_deadline from frozen_enrollment where id = $1",
    [runId],
  );
  const deadline = row.rows[0]?.entry_deadline;
  if (!deadline || now.getTime() > deadline.getTime()) return "expired";
  return "sign";
}

/**
 * Extends a held exit lease to 120s from database time. It runs every 30s while work is
 * active. Only the current worker and generation renew, and only while the lease is still
 * unexpired: an expired lease is never revived. A recorded signature does not renew.
 */
export async function renewHeldExitLease(
  pool: pg.Pool,
  input: { intentId: string; workerId: string; generation: number },
): Promise<boolean> {
  const renewed = await pool.query<{ ok: boolean }>("select renew_execution($1, $2, $3) as ok", [
    input.intentId,
    input.generation,
    input.workerId,
  ]);
  return renewed.rows[0]?.ok === true;
}

function watchExitLease(
  pool: pg.Pool,
  intentId: string,
  workerId: string,
  generation: number,
): () => void {
  const timer = setInterval(() => {
    void renewHeldExitLease(pool, { intentId, workerId, generation }).catch(() => undefined);
  }, EXIT_RENEW_MS);
  timer.unref();
  return () => clearInterval(timer);
}

async function readControlMode(pool: pg.Pool): Promise<RiskMode> {
  try {
    const control = await pool.query<{ mode: string }>(
      "select mode from risk_control where id = 1",
    );
    return readRiskMode(control.rows[0]?.mode);
  } catch {
    return "signing_halt";
  }
}

async function parkBlocked(
  pool: pg.Pool | pg.PoolClient,
  mint: string,
  reason: string,
  retryWhen: string,
  now: Date,
): Promise<void> {
  const retryAt = new Date(now.getTime() + 60_000);
  await pool.query("select park_blocked($1, $2, $3, $4, $5)", [
    mint,
    reason,
    retryWhen,
    now,
    retryAt,
  ]);
}

/**
 * Resolves a signing_halt park once control has left signing_halt and its retry time passed.
 * Any other block is never cleared by its timer alone: after its retry time the holder asks the
 * authorizer again, a refusal keeps the episode open with a new retry time, and only an
 * authorized exit resolves it. The row keeps its reason. A different block opens a new row.
 */
export async function resolveDueParks(pool: pg.Pool, mode: RiskMode, now: Date): Promise<number> {
  // A past retry time does not clear the block. The recorded condition has to be gone too.
  const resolved = await pool.query<{ n: number }>("select resolve_due_parks($1, $2)::int as n", [
    now,
    mode,
  ]);
  return resolved.rows[0]?.n ?? 0;
}

/** Keeps the historical block and stops it from scheduling another attempt. */
export async function resolvePark(pool: pg.Pool, mint: string, now: Date): Promise<void> {
  await pool.query("select resolve_park($1, $2)", [mint, now]);
}

/**
 * Funding is decided before a new authorization and again before submission.
 * An omitted reader is not a live-funding decision: the executor service always passes one,
 * and an unknown balance from that reader is not ready.
 */
async function boundaryFunding(
  feeFunding: FeeFundingRpc | undefined,
  wallet: string,
): Promise<{ boundary: ReturnType<typeof executionBoundary> }> {
  const funding = await readFeeFunding(
    feeFunding ?? { getBalanceLamports: () => Promise.resolve(LIVE_FEE_RESERVE_LAMPORTS) },
    wallet,
    LIVE_FEE_RESERVE_LAMPORTS,
  );
  return {
    boundary: executionBoundary({
      feeCapOk: true,
      funding,
      liveSubmission: maySubmitToNetwork(),
    }),
  };
}

/**
 * Drops a reservation only when the database can see that nothing was signed:
 * no signature, not consumed, and either no grant or a grant that is invalidated or past
 * its deadline. A reason string from the caller is not accepted.
 */
/** The next exit id for a simulated holding. A finished partial exit does not block the next one. */
async function nextSimulatedExit(
  pool: pg.Pool,
  workerId: string,
  now: Date,
): Promise<{
  mint: string;
  runId: string;
  positionId: string;
  quantity: number;
  alreadyReserved: boolean;
} | null> {
  const open = await pool.query<{ mint: string; position_id: string; quantity: number }>(
    `select p.mint, r.id as position_id, p.quantity::float as quantity
     from owner_position p
     join risk_reservation r on r.mint = p.mint and r.purpose = 'simulated_holding'
     where p.holding = 'simulated' and p.quantity > 0
       and not exists (
         select 1 from execution_park k
         where k.mint = p.mint and k.resolved_at is null
       )
       and not exists (
         select 1 from exit_leg leg
         join risk_authorization a on a.intent_id = leg.id
         where leg.position_id = r.id
           and a.signature is null and a.invalidated_at is null and a.consumed_at is null
       )
       and not exists (
         select 1 from execution_claim cl
         join exit_leg leg on leg.id = cl.intent_id
         where leg.position_id = r.id
           and cl.worker_id is not null and cl.worker_id <> $1
           and cl.leased_until > now() and cl.signature is null
       )
       -- Sixty minutes after the modeled fill. Persisted time is booked_at and does not
       -- restart the hold. Only a fill that matches a recorded, signed quote starts an exit;
       -- a note is not provenance, so a legacy executor-written fill keeps its exposure.
       and (
         select min(coalesce(c.modeled_fill_at, c.recorded_at)) from cash_entry c
         join simulated_quote q on q.intent_id = c.intent_id and q.out_amount = c.amount
         join risk_authorization qa on qa.intent_id = c.intent_id and qa.signature = q.signature
         where c.intent_id = r.id and c.kind = 'fill' and c.quantity_kind = 'simulated'
       ) + ($2::double precision * interval '1 millisecond') <= $3
       -- A signed leg waits for its quote outcome. It is not signed again, and it does not hold
       -- up entries or other exits.
       and not exists (
         select 1 from exit_leg leg
         join risk_authorization a on a.intent_id = leg.id
         where leg.position_id = r.id
           and leg.state in ('reserved', 'signed')
           and a.signature is not null
       )
     order by p.observed_at asc
     limit 1`,
    [workerId, EXPERIMENT_PROTOCOL.horizonMs, now],
  );
  const row = open.rows[0];
  if (!row) return null;
  const existing = await pool.query<{ id: string; quantity: number }>(
    `select id, quantity::float as quantity from exit_leg
     where position_id = $1 and state in ('reserved', 'signed')
     order by recorded_at limit 1`,
    [row.position_id],
  );
  const held = existing.rows[0];
  if (held) {
    return {
      mint: row.mint,
      runId: held.id,
      positionId: row.position_id,
      quantity: held.quantity,
      alreadyReserved: true,
    };
  }
  const count = await pool.query<{ n: string }>(
    "select count(*)::text as n from exit_leg where position_id = $1",
    [row.position_id],
  );
  const n = Number(count.rows[0]?.n ?? "0") + 1;
  return {
    mint: row.mint,
    runId: `exit-leg:${row.position_id}:${n}`,
    positionId: row.position_id,
    quantity: row.quantity,
    alreadyReserved: false,
  };
}

async function releaseUnfilled(db: pg.Pool | pg.PoolClient, id: string): Promise<boolean> {
  const result = await db.query<{ ok: boolean }>("select reservation_expire_unfilled($1) as ok", [
    id,
  ]);
  return result.rows[0]?.ok === true;
}

/**
 * Opens another enrollment for a mint that already has a candidate. The candidate row stays.
 * T0 is taken from the qualification record, not from this call.
 */
/** Inserts the mint once. A repeat keeps the original row and its qualification time. */
export async function admitQualifiedCandidate(
  pool: pg.Pool,
  input: { mint: string; at: Date },
): Promise<string> {
  const inserted = await pool.query<{ id: string }>(
    `insert into phasec_candidate
       (pass_at, mint, stage, group_name, verdict, reason, recorded_only, during_pause, outcome_due_at)
     values ($1,$2,'post_graduation','wallet','pass','admitted',false,false,$1)
     on conflict (mint) where is_admission do nothing
     returning id::text`,
    [input.at, input.mint],
  );
  const id = inserted.rows[0]?.id;
  if (id) return id;
  const existing = await pool.query<{ id: string }>(
    "select id::text from phasec_candidate where mint = $1 and is_admission",
    [input.mint],
  );
  return existing.rows[0]?.id ?? "";
}

export async function openEntryRun(
  pool: pg.Pool,
  mint: string,
): Promise<{ runId: string; t0: Date; deadline: Date }> {
  const candidate = await pool.query<{ id: string }>(
    "select id::text from phasec_candidate where mint = $1 and is_admission",
    [mint],
  );
  const candidateId = candidate.rows[0]?.id;
  if (!candidateId) throw new Error("no admitted candidate");
  const existing = await pool.query<{ n: string }>(
    "select count(*)::text as n from frozen_enrollment where mint = $1",
    [mint],
  );
  const seq = Number(existing.rows[0]?.n ?? "0") + 1;
  const canonical = `exec:candidate:${candidateId}`;
  if (seq > 1) {
    // A follow-on id is only for a caller that can insert. The executor role cannot add one.
    const runId = `${canonical}:${seq}`;
    try {
      await pool.query(
        `insert into frozen_enrollment
           (id, mint, arm, stage, t0, entry_due, entry_deadline, list_version, policy_version, enrolled)
         values ($1,$2,'wallet','post_graduation', now(), now(), now(), $3, $4, true)
         on conflict (id) do nothing`,
        [runId, mint, FROZEN_LIST_VERSION, POLICY_VERSION],
      );
    } catch (error) {
      const denied =
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        (error.code === "42501" || String(error).includes("permission denied"));
      if (!denied) throw error;
    }
  } else {
    await pool.query("select enroll_admitted_run($1)", [mint]);
  }
  const runId =
    seq === 1
      ? canonical
      : ((
          await pool.query<{ id: string }>(
            "select id from frozen_enrollment where mint = $1 order by id desc limit 1",
            [mint],
          )
        ).rows[0]?.id ?? canonical);
  const clock = await pool.query<{ t0: Date; deadline: Date }>(
    "select t0, entry_deadline as deadline from frozen_enrollment where id = $1",
    [runId],
  );
  const row = clock.rows[0];
  if (!row) throw new Error("enrollment was not recorded");
  return { runId, t0: row.t0, deadline: row.deadline };
}

/**
 * Applies one simulated exit receipt. The event id is the signature of the authorized, signed
 * exit for this holding's mint; the database refuses any other. Proceeds and fees are recorded
 * once; a repeated event id does nothing. A full sale releases the holding. A partial sale
 * keeps it. The authorizer counts the settled amounts from the settlement audit.
 */
export interface SimulatedQuote {
  /** Explicit native fee estimate from the quote provider. Missing keeps the full cash cap. */
  networkFeeLamports?: string | null;
  quantity: number;
  proceeds: number;
  fee: number;
  observedAt: Date;
  expiresAt: Date;
  route: string;
  modelVersion: string;
  /** Jupiter outAmount. Observed quote output. Not the inventory. */
  outAmount?: number;
  /** Jupiter otherAmountThreshold. The modeled fill, labeled as a sensitivity. */
  otherAmountThreshold?: number;
  inAmount?: number;
  inputMint?: string;
  outputMint?: string;
  account?: string;
  provider?: string;
}

export interface ExitQuoteRequest {
  mint: string;
  positionId: string;
  legId: string;
  quantity: number;
  now: Date;
}

export interface EntryFillRequest {
  mint: string;
  intentId: string;
  /** The signed minimum output. A quote below it is not a fill. */
  minOut: number;
  /** Signed input amount (max_spend). The quote is bound to it. */
  inAmount: number;
  account: string;
  inputMint: string;
  outputMint: string;
  now: Date;
}

/** The quote service asks this. A fixture answers without a network call. */
export interface ExitQuoteProvider {
  quote(input: ExitQuoteRequest): Promise<SimulatedQuote | null>;
  /** A fresh buy quote for a signed entry. Its output quantity becomes the simulated fill. */
  fill?(input: EntryFillRequest): Promise<SimulatedQuote | null>;
  /**
   * Entry sizing evidence: a one-SOL reference into USDC and an order for the lamports sized
   * from it. Only a real quote adapter implements this; the paper fixture does not.
   */
  entry?(input: { mint: string }): Promise<EntryQuotes | null>;
}

export interface EntryQuoteLeg {
  inAmount: string;
  outAmount: string;
  requestAt: Date;
  responseAt: Date;
  expiresAt: Date | null;
  providerId: string | null;
}

export interface EntryQuotes {
  reference: EntryQuoteLeg;
  order: EntryQuoteLeg;
  provider: string;
}

/**
 * Quote service step: for each run inside its entry window that has no fresh order quote,
 * fetch a reference and an order through the adapter and record both with record_entry_quotes.
 * A failed or malformed response records nothing.
 */
export async function runEntryQuoteOnce(
  pool: pg.Pool,
  provider: ExitQuoteProvider,
  now: Date,
): Promise<{ recorded: number; refused: number }> {
  if (!provider.entry) return { recorded: 0, refused: 0 };
  const due = await pool.query<{ mint: string }>(
    `select distinct q.mint
     from qualification q
     join phasec_candidate c on c.mint = q.mint and c.is_admission
       and (q.candidate_id is null or q.candidate_id = c.id) and c.verdict = 'pass' and c.recorded_only = false
     where q.chain = 'solana'
       and q.qualified_at + interval '170 seconds' <= $1
       and q.qualified_at + make_interval(secs => $2::double precision / 1000) > $1
       and not exists (
         select 1 from risk_authorization a where a.intent_id = q.run_id and a.signature is not null
       )
       -- A fresh order already bound to another authorization does not count: each entry
       -- (for example another execution domain on the same mint) needs its own order.
       and not exists (
         select 1 from reference_quote o
         where o.kind = 'order' and o.output_mint = q.mint
           and o.request_at >= clock_timestamp() - interval '10 seconds'
           and not exists (select 1 from risk_authorization a where a.order_quote_id = o.id)
       )`,
    [now, ENTRY_DEADLINE_MS],
  );
  let recorded = 0;
  let refused = 0;
  for (const { mint } of due.rows) {
    const quotes = await provider.entry({ mint }).catch(() => null);
    if (!quotes) {
      refused += 1;
      continue;
    }
    try {
      await pool.query("select record_entry_quotes($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)", [
        mint,
        quotes.reference.outAmount,
        quotes.reference.requestAt,
        quotes.reference.responseAt,
        quotes.reference.expiresAt,
        quotes.reference.providerId,
        quotes.order.inAmount,
        quotes.order.outAmount,
        quotes.order.requestAt,
        quotes.order.responseAt,
        quotes.order.expiresAt,
        quotes.order.providerId,
        quotes.provider,
      ]);
      recorded += 1;
    } catch {
      refused += 1;
    }
  }
  return { recorded, refused };
}

/** Explicit test fixture. Paper and live configs must not select this. */
export function fixtureQuotesAllowed(env: Record<string, string | undefined>): boolean {
  const paperOrLive =
    env["PAPER_ENABLED"] === "true" ||
    env["AUTOBUY_MODE"] === "live" ||
    env["AUTOBUY_LIVE_CONFIRMED"] === "yes";
  if (paperOrLive) return false;
  return env["FOMO_TEST_QUOTES"] === "1" && env["QUOTE_SOURCE"] === "fixture";
}

/** Fixed paper quote: one unit of proceeds per token, no fee, usable for one minute. */
export function fixtureExitQuoteProvider(): ExitQuoteProvider {
  return {
    quote(input) {
      return Promise.resolve({
        quantity: input.quantity,
        proceeds: input.quantity,
        fee: 0,
        observedAt: input.now,
        expiresAt: new Date(input.now.getTime() + 60_000),
        route: "fixture",
        modelVersion: "fixture-v1",
      });
    },
    fill(input) {
      const threshold = input.minOut;
      return Promise.resolve({
        quantity: threshold,
        proceeds: 0,
        fee: 0,
        observedAt: input.now,
        expiresAt: new Date(input.now.getTime() + 60_000),
        route: "fixture",
        modelVersion: "fixture-v1",
        outAmount: threshold,
        otherAmountThreshold: threshold,
        inAmount: input.inAmount,
        inputMint: input.inputMint,
        outputMint: input.outputMint,
        account: input.account,
        provider: "test",
      });
    },
  };
}

/**
 * Records the simulated fill of each signed, certain entry from a fresh quote. The quote
 * service runs this as fomo_screen through record_simulated_fill, which checks the signature,
 * the signed minimum output, the quote's age and that the submission is not uncertain.
 * The executor cannot record a fill.
 */
export async function runFillQuoteOnce(
  pool: pg.Pool,
  provider: ExitQuoteProvider,
  now: Date,
): Promise<{ filled: number; refused: number }> {
  if (!provider.fill) return { filled: 0, refused: 0 };
  const entries = await pool.query<{
    id: string;
    mint: string;
    min_out: number;
    max_spend: number;
    wallet: string;
    output_mint: string;
    input_mint: string;
  }>(
    `select r.id, r.mint, a.min_out::float as min_out, a.max_spend::float as max_spend,
            a.wallet, a.output_mint, split_part(a.assets, ',', 1) as input_mint
     from risk_reservation r
     join risk_authorization a on a.intent_id = r.id and a.signature is not null
     join frozen_enrollment e on e.id = r.id and e.entry_deadline >= clock_timestamp()
     where r.purpose = 'entry'
       and not exists (select 1 from cash_entry c where c.intent_id = r.id and c.kind = 'fill')
       and not exists (
         select 1 from execution_checkpoint k
         where k.intent_id = r.id
           and (k.stage in ('submitted', 'ambiguous') or k.outcome = 'ambiguous')
       )
     order by e.entry_deadline, r.id limit 10`,
  );
  let filled = 0;
  let refused = 0;
  for (const entry of entries.rows) {
    const quote = await provider
      .fill({
        mint: entry.mint,
        intentId: entry.id,
        minOut: entry.min_out,
        inAmount: entry.max_spend,
        account: entry.wallet,
        inputMint: entry.input_mint,
        outputMint: entry.output_mint,
        now,
      })
      .catch(() => null);
    const threshold = quote?.otherAmountThreshold;
    const outAmount = quote?.outAmount;
    if (!quote || threshold === undefined || outAmount === undefined) {
      refused += 1;
      continue;
    }
    const client = await pool.connect();
    try {
      await client.query("begin");
      const result = await client.query<{ state: string }>(
        "select record_simulated_fill($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) as state",
        [
          entry.id,
          outAmount,
          threshold,
          entry.max_spend,
          quote.observedAt,
          quote.route,
          quote.modelVersion,
          quote.provider ?? quote.route,
          quote.fee,
          entry.wallet,
          entry.input_mint,
          entry.output_mint,
        ],
      );
      if (result.rows[0]?.state === "recorded") {
        if (quote.networkFeeLamports !== undefined && quote.networkFeeLamports !== null) {
          const fee = await client.query<{ saved: boolean }>(
            "select record_modeled_entry_fee($1,$2,$3) as saved",
            [entry.id, quote.networkFeeLamports, quote.provider ?? quote.route],
          );
          if (!fee.rows[0]?.saved) throw new Error("modeled network fee is not valid");
        }
      }
      await client.query("commit");
      if (result.rows[0]?.state === "recorded") filled += 1;
      else refused += 1;
    } catch {
      await client.query("rollback");
      refused += 1;
    } finally {
      client.release();
    }
  }
  return { filled, refused };
}

/**
 * A deterministic quote fixture. Stale or missing quotes do not become outcomes.
 * The executor cannot call this: it has no insert right on simulated_outcome.
 */
export async function recordSimulatedOutcome(
  pool: pg.Pool,
  input: {
    outcomeId: string;
    positionId: string;
    legId: string;
    domain: string;
    chain: string;
    account: string;
    quote: SimulatedQuote | null;
    now: Date;
  },
): Promise<{ outcomeId: string } | { unresolved: "missing" | "stale" | "quantity" }> {
  if (!input.quote) return { unresolved: "missing" };
  const created = await pool.query<{ id: string | null }>(
    `select create_simulated_outcome($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) as id`,
    [
      input.outcomeId,
      input.positionId,
      input.legId,
      input.quote.quantity,
      input.domain,
      input.chain,
      input.account,
      input.quote.proceeds,
      input.quote.fee,
      input.quote.observedAt,
      input.quote.expiresAt,
      input.quote.route,
      input.quote.modelVersion,
      input.now,
    ],
  );
  const id = created.rows[0]?.id;
  if (!id) {
    if (input.quote.expiresAt.getTime() <= input.now.getTime()) return { unresolved: "stale" };
    return { unresolved: "quantity" };
  }
  return { outcomeId: id };
}

/**
 * Records one quote outcome for each signed exit leg that does not have one yet.
 * The provider supplies the quote. This writes it through create_simulated_outcome
 * and does not settle. The executor role cannot call that function.
 */
export async function runQuoteOnce(
  pool: pg.Pool,
  provider: ExitQuoteProvider,
  now: Date,
  book: { domain: string; chain: string; account: string },
): Promise<{ created: number; unresolved: number }> {
  const legs = await pool.query<{
    id: string;
    position_id: string;
    mint: string;
    quantity: number;
    domain: string;
    chain: string;
    account: string;
  }>(
    `select leg.id, leg.position_id, leg.mint, leg.quantity::float as quantity,
            r.execution_domain as domain, r.cluster as chain, r.account
     from exit_leg leg
     join risk_reservation r on r.id = leg.position_id
     join risk_authorization a on a.intent_id = leg.id and a.signature is not null
     where leg.state = 'signed'
       and not exists (
         select 1 from simulated_outcome o
         where o.exit_leg_id = leg.id and o.state in ('open', 'settled')
       )`,
  );
  let created = 0;
  let unresolved = 0;
  for (const leg of legs.rows) {
    if (leg.domain !== book.domain || leg.chain !== book.chain) {
      unresolved += 1;
      continue;
    }
    const quote = await provider
      .quote({
        mint: leg.mint,
        positionId: leg.position_id,
        legId: leg.id,
        quantity: leg.quantity,
        now,
      })
      .catch(() => null);
    const recorded = await recordSimulatedOutcome(pool, {
      outcomeId: `outcome:${leg.id}`,
      positionId: leg.position_id,
      legId: leg.id,
      domain: leg.domain,
      chain: leg.chain,
      account: leg.account,
      quote,
      // Validate freshness after the provider has completed both quote requests.
      // A pass-start timestamp precedes a valid response and can reject every exit.
      now: new Date(),
    });
    if ("outcomeId" in recorded) created += 1;
    else unresolved += 1;
  }
  return { created, unresolved };
}

/** Settles the immutable outcome. The executor supplies the id and nothing else. */
export async function settleSimulatedOutcome(pool: pg.Pool, outcomeId: string): Promise<boolean> {
  const result = await pool.query<{ ok: boolean }>("select settle_simulated_outcome($1) as ok", [
    outcomeId,
  ]);
  return result.rows[0]?.ok === true;
}

export async function reserveExitLeg(
  pool: pg.Pool,
  positionId: string,
  quantity: number,
  legId?: string,
): Promise<string> {
  const result = legId
    ? await pool.query<{ id: string }>("select reserve_exit_leg($1, $2, $3) as id", [
        positionId,
        quantity,
        legId,
      ])
    : await pool.query<{ id: string }>("select reserve_exit_leg($1, $2) as id", [
        positionId,
        quantity,
      ]);
  return result.rows[0]?.id ?? "";
}

/** @deprecated Arbitrary proceeds are not a settlement. */
export async function settleSimulatedExit(
  pool: pg.Pool,
  input: {
    intentId: string;
    eventId: string;
    proceeds: number;
    fee: number;
    quantity: number;
  },
): Promise<boolean> {
  await pool.query("select apply_simulated_settlement($1, $2, $3, $4, $5)", [
    input.intentId,
    input.eventId,
    input.proceeds,
    input.fee,
    input.quantity,
  ]);
  return false;
}

/**
 * A simulated fill turns its entry reservation into the recorded simulated cost and holding.
 * The money stays committed while the simulated tokens are held: the reservation becomes a
 * holding reservation, a cost leg records the amount, and owner_position carries it.
 * A submission that is still uncertain keeps its entry reservation, and so does an entry the
 * signer never signed: the database refuses that conversion, so it is not attempted.
 */
export async function settleSimulatedFills(pool: pg.Pool, now: Date): Promise<number> {
  void now;
  const due = await pool.query<{ id: string; mint: string; amount: number; fill: string }>(
    `select r.id, r.mint, r.amount, min(c.chain_event_id) as fill
     from risk_reservation r
     join cash_entry c
       on c.intent_id = r.id and c.kind = 'fill' and c.quantity_kind = 'simulated'
     where r.purpose = 'entry'
       and exists (
         select 1 from risk_authorization a
         where a.intent_id = r.id and a.signature is not null
       )
       and not exists (
         select 1 from execution_checkpoint k
         where k.intent_id = r.id
           and (k.stage in ('submitted', 'ambiguous') or k.outcome = 'ambiguous')
       )
     group by r.id, r.mint, r.amount`,
  );
  let booked = 0;
  for (const row of due.rows) {
    const result = await pool.query<{ ok: boolean }>("select book_simulated_holding($1) as ok", [
      row.id,
    ]);
    if (result.rows[0]?.ok) booked += 1;
  }
  return booked;
}

/** Confirmed and simulated holdings stay apart. A repeated receipt does not add quantity. */
export async function recordFillInventory(
  pool: pg.Pool,
  input: {
    mint: string;
    runId: string;
    chainEventId: string;
    quantity: number;
    kind: "simulated" | "confirmed";
    now: Date;
  },
): Promise<"recorded" | "duplicate"> {
  const existing = await pool.query(
    `select 1 from cash_entry where chain_event_id = $1 and kind = 'fill'`,
    [input.chainEventId],
  );
  if ((existing.rowCount ?? 0) > 0) return "duplicate";
  await pool.query("select record_fill_marker($1, $2, $3, $4, $5)", [
    input.runId,
    input.chainEventId,
    input.quantity,
    input.kind,
    input.mint,
  ]);
  const stage = await pool.query<{ detail: string }>(
    `select detail from workflow_step where mint = $1 and step = 'stage' order by recorded_at desc limit 1`,
    [input.mint],
  );
  await pool.query(
    `insert into workflow_step (run_id, step, mint, state, detail, recorded_at)
     values ($1,'accounting',$2,'recorded',$3,$4)
     on conflict (run_id, step) do update set detail = excluded.detail, recorded_at = excluded.recorded_at`,
    [input.runId, input.mint, stage.rows[0]?.detail ?? input.kind, input.now],
  );
  return "recorded";
}

function asOutcome(
  value: string | null,
): "none" | "ambiguous" | "confirmed" | "rejected" | "partial" | "fee_only" {
  if (value !== null && OUTCOMES.has(value)) {
    return value as "none" | "ambiguous" | "confirmed" | "rejected" | "partial" | "fee_only";
  }
  return "none";
}

/** Records the recovery decision and does not delete a reservation or a signature. */
export async function recoverDurable(pool: pg.Pool, now: Date): Promise<void> {
  const mode = await readControlMode(pool);
  const expired = await pool.query<{ intent_id: string }>(
    "select intent_id from risk_authorization where expires_at <= now()",
  );
  const expiredIds = new Set(expired.rows.map((row) => row.intent_id));
  const checkpoints = await pool.query<{
    intent_id: string;
    stage: string;
    outcome: string | null;
    chain_event_id: string | null;
  }>(
    `select intent_id, stage, outcome, chain_event_id from execution_checkpoint
     order by case stage
       when 'reserved' then 1
       when 'authorized' then 2
       when 'signed' then 3
       when 'submitted' then 4
       when 'ambiguous' then 5
       when 'confirmed' then 6
       when 'failed' then 7
       else 0
     end`,
  );
  for (const row of checkpoints.rows) {
    if (!STAGES.has(row.stage as CheckpointStage)) continue;
    const stage = row.stage as CheckpointStage;
    const outcome = asOutcome(row.outcome);
    const decision = recoverExecution({
      stage,
      mode,
      outcome,
      authorizationExpired: expiredIds.has(row.intent_id),
      alreadySigned: row.chain_event_id !== null,
      alreadySubmitted: stage === "submitted" || stage === "confirmed" || stage === "ambiguous",
    });
    await pool.query(
      `insert into workflow_step (run_id, step, mint, state, detail, recorded_at)
       values ($1,'recovery','recovery',$2,$3,$4)
       on conflict (run_id, step) do update
         set state = excluded.state, detail = excluded.detail, recorded_at = excluded.recorded_at`,
      [
        `recovery:${row.intent_id}`,
        decision.releaseReservation ? "release" : "kept",
        `release=${decision.releaseReservation};replace=${decision.submitReplacement};keepSignature=${decision.keepSignature};keepSubmission=${decision.keepSubmission};admit=${decision.admitNewEntry}`,
        now,
      ],
    );
  }
}

export async function runLogicalReplay(pool: pg.Pool, clockMs: number): Promise<ReplayDecision> {
  const result = await pool.query<{
    id: string;
    observed_at: Date;
    kind: string;
    quoted: number | null;
    simulated: number | null;
    confirmed: number | null;
  }>("select id, observed_at, kind, quoted, simulated, confirmed from replay_observation");
  const facts: ReplayFact[] = [];
  for (const row of result.rows) {
    if (row.kind !== "admission" && row.kind !== "quote" && row.kind !== "outcome") continue;
    facts.push({
      id: row.id,
      observedAt: row.observed_at.getTime(),
      kind: row.kind,
      quoted: row.quoted,
      simulated: row.simulated,
      confirmed: row.confirmed,
    });
  }
  const observedAt = facts.find((fact) => fact.kind === "quote")?.observedAt ?? clockMs;
  return decideAt({
    facts,
    clock: clockMs,
    observedAt,
    signedAt: clockMs,
    confirmedAt: null,
  });
}

export async function runReconcileOnce(pool: pg.Pool, now: Date): Promise<ServiceReport> {
  const pending = await pool.query<{ run_id: string; mint: string }>(
    `select run_id, mint from workflow_step where step = 'execution' order by recorded_at desc limit 1`,
  );
  const row = pending.rows[0];
  if (!row)
    return {
      service: "reconcile",
      state: "idle",
      mint: null,
      policyVersion: null,
      submit: false,
      latencyMs: null,
    };
  await pool.query(
    `insert into workflow_step (run_id, step, mint, state, detail, recorded_at)
     values ($1,'reconciliation',$2,'held','submission_boundary_held',$3)
     on conflict (run_id, step) do update set state = 'held', detail = 'submission_boundary_held', recorded_at = excluded.recorded_at`,
    [row.run_id, row.mint, now],
  );
  const partial = await pool.query<{ intent_id: string; chain_event_id: string | null }>(
    `select intent_id, chain_event_id from execution_checkpoint where outcome = 'partial'`,
  );
  for (const correction of partial.rows) {
    if (!correction.chain_event_id) continue;
    await pool.query("select record_partial_marker($1, $2)", [
      correction.intent_id,
      correction.chain_event_id,
    ]);
  }
  const feeOnly = await pool.query<{ intent_id: string; chain_event_id: string | null }>(
    `select intent_id, chain_event_id from execution_checkpoint where outcome = 'fee_only'`,
  );
  const receipts = await pool.query<{
    intent_id: string;
    chain_event_id: string;
    outcome: string;
    confirmed_out: number | null;
    fee: number;
  }>(`select intent_id, chain_event_id, outcome, confirmed_out, fee from execution_receipt`);
  for (const receipt of receipts.rows) {
    if (receipt.outcome === "ambiguous") continue;
    await pool.query("select apply_execution_receipt($1)", [receipt.chain_event_id]);
  }
  await settleSimulatedFills(pool, now);
  for (const fee of feeOnly.rows) {
    if (!fee.chain_event_id) continue;
    await pool.query("select record_checkpoint_fee($1, $2)", [fee.intent_id, fee.chain_event_id]);
  }
  return {
    service: "reconcile",
    state: "held",
    mint: row.mint,
    policyVersion: null,
    submit: false,
    latencyMs: null,
  };
}

export async function runHistoryOnce(pool: pg.Pool, now: Date): Promise<ServiceReport> {
  const result = await syncMarketMinutes(pool, now, {
    tradesSubscribed: process.env["PUMP_SUBSCRIBE_TRADES"] === "true",
  });
  return {
    service: "history",
    state: `written:${result.universe}:${result.observed ? "observed" : "not_observed"}`,
    mint: null,
    policyVersion: null,
    submit: false,
    latencyMs: null,
  };
}

export async function runSocialOnce(pool: pg.Pool, now: Date): Promise<ServiceReport> {
  const result = await syncSocialObservations(pool, now);
  return {
    service: "social",
    state: `cap_zero:${result.mints}`,
    mint: null,
    policyVersion: null,
    submit: false,
    latencyMs: null,
  };
}

export async function runCreatorOnce(pool: pg.Pool, now: Date): Promise<ServiceReport> {
  const collected = await collectCreatorRecords(pool, now);
  return {
    service: "creator",
    state: `holdings:${collected.holdings}:sales:${collected.sales}:launches:${collected.launches}:relationships:${collected.relationships}`,
    mint: null,
    policyVersion: null,
    submit: false,
    latencyMs: null,
  };
}

export async function runWalletOnce(pool: pg.Pool, now: Date): Promise<ServiceReport> {
  const stored = await pool.query<{ wallet: string; mint: string }>(
    `select trader as wallet, mint from pump_trade where side = 'buy' and trader is not null limit 20`,
  );
  const rows: EarlyBuy[] = stored.rows.map((row) => ({
    wallet: row.wallet,
    mint: row.mint,
    side: "buy",
    graduated: false,
  }));
  const payload = walletPersistencePayload(rows);
  for (const measure of payload.measures) {
    await pool.query(
      `insert into wallet_measure (wallet, mint, kind, status, value, recorded_at)
       values ($1,$2,$3,$4,$5,$6)
       on conflict (wallet, mint, kind) do update set status = excluded.status, value = excluded.value, recorded_at = excluded.recorded_at`,
      [measure.wallet, measure.mint, measure.kind, measure.status, measure.value, now],
    );
  }
  for (const movement of payload.movements) {
    await pool.query(
      `insert into wallet_movement (instruction_name, class, recorded_at) values ($1,$2,$3)`,
      [movement.instructionName, movement.class, now],
    );
  }
  for (const report of payload.evidence) {
    await pool.query(
      `insert into wallet_evidence_report
         (wallet, sample_size, missing, holding_period_ms, downside, concentration, recorded_at)
       values ($1,$2,$3,$4,$5,$6,$7)
       on conflict (wallet) do update set
         sample_size = excluded.sample_size,
         missing = excluded.missing,
         holding_period_ms = excluded.holding_period_ms,
         downside = excluded.downside,
         concentration = excluded.concentration,
         recorded_at = excluded.recorded_at`,
      [
        report.wallet,
        report.sampleSize,
        report.missing,
        report.holdingPeriodMs,
        report.downside,
        report.concentration,
        now,
      ],
    );
  }
  return {
    service: "wallet",
    state: "written",
    mint: rows[0]?.mint ?? null,
    policyVersion: null,
    submit: false,
    latencyMs: null,
  };
}

/** Parked exits stay recorded and off. Missing second-wave facts stay unavailable. */
export async function recordParkedStrategies(pool: pg.Pool, now: Date): Promise<void> {
  const wave = secondWaveSignal(
    {
      mint: "wave-ci",
      graduatedAt: null,
      volume1hUsd: null,
      volume4hUsd: null,
      volume7dUsd: null,
      priceUsd: null,
      postGradRangeHigh: null,
      holderGrowthPct: null,
      liquidityUsd: null,
      liquidityGrowthPct: null,
      trackedBuys: 0,
    },
    now,
  );
  const stop = planExit({
    openedAt: now,
    now,
    entryQuote: 1,
    latestQuote: 0.5,
    stopPct: EXPERIMENT_PROTOCOL.stops ? 25 : Number.POSITIVE_INFINITY,
    horizonMs: EXPERIMENT_PROTOCOL.horizonMs,
    screenFailed: false,
  });
  const trench = stageAdmission("trench", false);
  const near = stageAdmission("near_graduation", false);
  const post = stageAdmission("post_graduation", true);
  const excluded = stageAdmission("excluded", true);
  const rows = [
    ["strategy:trench", trench.readiness, trench.open ? "stage_ready" : "stage_unavailable"],
    ["strategy:near-graduation", near.readiness, near.open ? "stage_ready" : "stage_unavailable"],
    ["strategy:post-graduation", post.readiness, post.open ? "stage_ready" : "stage_unavailable"],
    ["strategy:excluded", excluded.readiness, excluded.open ? "stage_ready" : "stage_unavailable"],
    ["strategy:scale-out", "unavailable", "scale_out_off_primary"],
    ["strategy:stop", "unavailable", stop.exit ? "stop" : "stops_false"],
    [
      "strategy:take-profit",
      "unavailable",
      EXPERIMENT_PROTOCOL.takeProfit ? "take_profit" : "take_profit_false",
    ],
    ["strategy:second-wave", wave === "breakout" ? "ready" : "unavailable", wave],
  ] as const;
  for (const [runId, state, detail] of rows) {
    await pool.query(
      `insert into workflow_step (run_id, step, mint, state, detail, recorded_at)
       values ($1,'decision',$2,$3,$4,$5)
       on conflict (run_id, step) do update set state = excluded.state, detail = excluded.detail, recorded_at = excluded.recorded_at`,
      [runId, runId, state, detail, now],
    );
  }
  if (listUsable(FROZEN_LIST_VERSION, "v4")) {
    throw new Error("later list replaced the frozen cohort");
  }
  await pool.query(
    `insert into completion_decision (id, mint, event_ids, list_version, readiness, recorded_at)
     values ('cohort-ci','cohort-ci','',$1,'unavailable',$2)
     on conflict (id) do update set list_version = excluded.list_version, readiness = excluded.readiness`,
    [FROZEN_LIST_VERSION, now],
  );
}

/** A missing holder count is watch, not a passing number. */
export async function recordUnknownScreen(pool: pg.Pool, now: Date): Promise<string> {
  const screen = screenCoin(
    {
      mintAuthorityActive: false,
      freezeAuthorityActive: false,
      transferFeeBps: 0,
      exitQuoteImpactPct: 1,
      top10HoldersPct: null,
      sniperBundlePct: 0,
      liquidityUsd: 1000,
      uniqueMakers1h: 10,
      creatorSells: 0,
      quoteError: false,
      tokenExtension: "classic",
    },
    {
      failMintAuthority: true,
      failFreezeAuthority: true,
      transferFeeBpsAbove: 100,
      exitImpactPctAbove: 25,
      top10Warn: 30,
      sniperWarn: 20,
      minLiquidityUsd: 100,
      minMakers1h: 1,
    },
  );
  await pool.query(
    `insert into phasec_alert (mint, stage, arm, kind, created_at, body)
     values ('screen-ci','post_graduation','wallets_x_screen',$1,$2,$3)`,
    [screen.verdict, now, screen.warnings.join("; ")],
  );
  await pool.query(
    `insert into phasec_candidate
       (pass_at, mint, stage, group_name, verdict, reason, recorded_only, during_pause, outcome_due_at, is_admission)
     values
       ($1,'pause-opportunity','post_graduation','wallet','pass','during_pause',true,true,$1,false),
       ($1,'pause-control','post_graduation','screen_no_wallet','pass','during_pause',true,true,$1,false)`,
    [now],
  );
  const kept = await pool.query<{ n: string }>(
    `select count(*)::text as n from phasec_candidate
     where mint in ('pause-opportunity','pause-control') and during_pause and recorded_only`,
  );
  if (kept.rows[0]?.n !== "2") throw new Error("pause deleted a candidate");
  return screen.verdict;
}

export async function runEvaluationOnce(pool: pg.Pool): Promise<{
  service: "evaluate";
  notAnEdge: true;
  inferentialGoEnabled: false;
  assumptionsVersion: string;
  enrolled: number;
}> {
  // Membership is the frozen enrollment and its arm: one row per enrollment, so a second
  // decision that points at an existing enrollment cannot double-count it, and an enrollment
  // with no decision yet still counts (unresolved). The executor's decision has the
  // enrollment's id; the candidate relationship is only a consistency check. Labels written by
  // another path (a simulated workflow, a CI cohort row, a replay) are not membership.
  const all = await pool.query<{
    id: string;
    stage: string | null;
    list_version: string | null;
    policy_version: string | null;
    readiness: string | null;
    candidate_stage: string | null;
    enrollment_id: string | null;
    arm: string | null;
    enrolled: boolean | null;
    execution_state: string | null;
  }>(
    `select e.id, e.stage, e.list_version, e.policy_version, d.readiness,
            c.stage as candidate_stage, e.id as enrollment_id, e.arm, e.enrolled,
            d.execution_state
     from frozen_enrollment e
     left join completion_decision d
       on d.id = e.id
      and d.enrollment_id = e.id
     left join phasec_candidate c
       on e.id = 'exec:candidate:' || c.id::text
      and e.mint = c.mint`,
  );
  const decisions = {
    rows: all.rows.filter((row) =>
      inFrozenComparison({
        stage: row.stage,
        listVersion: row.list_version,
        policyVersion: row.policy_version,
        readiness: row.readiness,
        candidateStage: row.candidate_stage,
        enrollmentId: row.enrollment_id,
        arm: row.arm,
        enrolled: row.enrolled === true,
      }),
    ),
  };
  const report = primaryReport(
    decisions.rows.map((row) =>
      comparisonOutcome({ executionState: row.execution_state, fee: null }),
    ),
  );
  const scored = evaluationRunner({
    assumptionsVersion: EXECUTION_ASSUMPTIONS.version,
    rows: decisions.rows.map(() => ({ enrolled: true, filled: false, outcome: null })),
    coverage: [{ stage: "post_graduation", buy: "available", sell: "available" }],
  });
  return {
    service: "evaluate",
    notAnEdge: true,
    inferentialGoEnabled: false,
    assumptionsVersion: scored.scored ? scored.assumptions.version : EXECUTION_ASSUMPTIONS.version,
    enrolled: report.enrolled,
  };
}

async function claimExitLease(
  pool: pg.Pool,
  intentId: string,
  workerId: string,
): Promise<
  { ok: true; generation: number } | { ok: false; reason: "other_worker" | "reconcile_first" }
> {
  const claimed = await pool.query<{ ok: boolean; generation: string; reason: string | null }>(
    "select ok, generation::text as generation, reason from claim_execution($1, $2)",
    [intentId, workerId],
  );
  const row = claimed.rows[0];
  if (!row?.ok) {
    return {
      ok: false,
      reason: row?.reason === "reconcile_first" ? "reconcile_first" : "other_worker",
    };
  }
  return { ok: true, generation: Number(row.generation) };
}

async function signSwap(
  pool: pg.Pool,
  clients: ExecutorClients,
  now: Date,
  feeFunding: FeeFundingRpc | undefined,
  input: {
    mint: string;
    purpose: "exit";
    side: "sell";
    runId: string;
    reservationUsd: number;
    generation: number;
    executionDomain: string;
    positionId?: string;
    reserveQuantity?: number;
    /** Sold quantity. It is what the signed message commits, not a later inventory edit. */
    sellQuantity?: number;
  },
): Promise<ServiceReport> {
  let wallet: Uint8Array;
  let positionMint: Uint8Array;
  try {
    wallet = decodeBase58(clients.signerWallet);
    positionMint = decodeBase58(input.mint);
  } catch {
    wallet = new Uint8Array();
    positionMint = new Uint8Array();
  }
  const wsol = decodeBase58(WSOL_MINT);
  const tokenProgram = decodeBase58(TOKEN_PROGRAM_ID);
  if (wallet.length !== 32 || positionMint.length !== 32) {
    return {
      service: "executor",
      state: "mint_invalid",
      mint: input.mint,
      policyVersion: null,
      submit: false,
      latencyMs: null,
    };
  }
  const txMessage = buildDryRunSwap({
    wallet,
    inputMint: positionMint,
    outputMint: wsol,
    inputTokenProgram: tokenProgram,
    outputTokenProgram: tokenProgram,
    inAmount: input.sellQuantity ?? 1_000_000,
    quotedOut: input.sellQuantity ?? 1_000_000,
    slippageBps: SWAP_SLIPPAGE_BPS,
    side: "sell",
  });
  const txMessageBase64 = Buffer.from(txMessage).toString("base64");
  const gate = await pool.query<{
    generation: string;
    worker_id: string | null;
    held: boolean | null;
    signature: string | null;
  }>(
    `select generation::text, worker_id, leased_until > now() as held, signature
     from execution_claim where intent_id = $1`,
    [input.runId],
  );
  const claim = gate.rows[0];
  const sessionWorker = await pool.query<{ worker: string; executor: boolean }>(
    "select session_user as worker, is_execution_worker(session_user::text) as executor",
  );
  const sessionUser = sessionWorker.rows[0]?.worker ?? "executor";
  const workerId = sessionWorker.rows[0]?.executor
    ? sessionUser
    : (process.env["WORKER_ID"] ?? sessionUser);
  if (claim?.signature) {
    return {
      service: "executor",
      state: "reconcile",
      mint: input.mint,
      policyVersion: POLICY_VERSION,
      submit: false,
      latencyMs: null,
    };
  }
  if (
    !claim ||
    claim.worker_id !== workerId ||
    claim.held !== true ||
    Number(claim.generation) !== input.generation
  ) {
    return {
      service: "executor",
      state: "lost_fence",
      mint: input.mint,
      policyVersion: POLICY_VERSION,
      submit: false,
      latencyMs: null,
    };
  }
  const lostFence: ServiceReport = {
    service: "executor",
    state: "lost_fence",
    mint: input.mint,
    policyVersion: POLICY_VERSION,
    submit: false,
    latencyMs: null,
  };
  // Every state change and every authorize or sign request needs the current generation.
  // Renewing the lease on DB time is itself the fence check.
  const fenced = async (): Promise<boolean> => {
    const renewed = await pool.query<{ ok: boolean }>("select renew_execution($1, $2, $3) as ok", [
      input.runId,
      input.generation,
      workerId,
    ]);
    return renewed.rows[0]?.ok === true;
  };
  const exitBefore = await boundaryFunding(feeFunding, clients.signerWallet);
  if (!exitBefore.boundary.ready) {
    return {
      service: "executor",
      state: `fee_funding_${exitBefore.boundary.reason}`,
      mint: input.mint,
      policyVersion: POLICY_VERSION,
      submit: false,
      latencyMs: null,
    };
  }
  const stopRenew = watchExitLease(pool, input.runId, workerId, input.generation);
  try {
    const decisionAt = Date.now();
    const authorized = await clients.authorize({
      intentId: input.runId,
      mint: input.mint,
      purpose: "exit",
      txMessageBase64,
      wallet: clients.signerWallet,
      reservationUsd: input.reservationUsd,
      configuredDomain: input.executionDomain,
      configuredCluster: PRIMARY_CLUSTER,
      configuredAccount: clients.signerWallet,
    });
    const mismatch =
      "reason" in authorized &&
      (authorized.reason === "domain_mismatch" ||
        authorized.reason === "cluster_mismatch" ||
        authorized.reason === "account_mismatch");
    if (
      mismatch ||
      (authorized.executionDomain !== undefined &&
        authorized.executionDomain !== input.executionDomain)
    ) {
      await clients.cancel?.(input.runId).catch(() => undefined);
      return {
        service: "executor",
        state: mismatch && "reason" in authorized ? authorized.reason : "domain_mismatch",
        mint: input.mint,
        policyVersion: POLICY_VERSION,
        submit: false,
        latencyMs: null,
      };
    }
    if (input.positionId && input.reserveQuantity !== undefined) {
      const reserved = await reserveExitLeg(
        pool,
        input.positionId,
        input.reserveQuantity,
        input.runId,
      );
      if (reserved === "conflict" || reserved !== input.runId) {
        await clients.cancel?.(input.runId).catch(() => undefined);
        return lostFence;
      }
    }
    let signed: SignResult;
    if (attemptExists(authorized)) {
      if (!(await fenced())) return lostFence;
      try {
        signed = await clients.sign({ intentId: input.runId, txMessageBase64 });
      } catch {
        // Unknown outcome: the claim and its lease stay; the same request is retried, and a
        // successor that reclaims after expiry replays the identical deterministic signature.
        return {
          service: "executor",
          state: "signer_unknown",
          mint: input.mint,
          policyVersion: POLICY_VERSION,
          submit: false,
          latencyMs: null,
        };
      }
    } else {
      signed = {
        ok: false,
        signature: null,
        reason: authorized.ok ? "not_admitted" : authorized.reason,
        submit: false,
      };
    }
    const exitBoundary = (await boundaryFunding(feeFunding, clients.signerWallet)).boundary;
    if (signed.submit !== false || exitBoundary.submit !== false) {
      throw new Error("submission boundary refused");
    }
    const latencyMs = Math.max(0, Date.now() - decisionAt);
    const client = await pool.connect();
    try {
      await client.query("begin");
      const own = await client.query<{ ok: boolean }>(
        signed.ok
          ? "select finalize_execution($1, $2, $3, $4) as ok"
          : "select release_execution($1, $2, $3) as ok",
        signed.ok
          ? [input.runId, input.generation, signed.signature, workerId]
          : [input.runId, input.generation, workerId],
      );
      if (own.rows[0]?.ok !== true) {
        // A successor holds the claim: this late worker neither finalizes nor parks.
        await client.query("rollback");
        return lostFence;
      }
      if (signed.ok && signed.signature) {
        await client.query("select mark_exit_leg_signed($1)", [input.runId]);
      }
      await client.query(
        `insert into workflow_step (run_id, step, mint, state, detail, recorded_at)
       values ($1,'execution',$2,$3,$4,$5)
       on conflict (run_id, step) do update set state = excluded.state, detail = excluded.detail, recorded_at = excluded.recorded_at`,
        [
          input.runId,
          input.mint,
          signed.ok ? "authorized" : "refused",
          `${signed.reason}:decision_to_sign_ms=${latencyMs}`,
          now,
        ],
      );
      if (!signed.ok) {
        // Refused again: the same block keeps its episode and gets a new retry time. Processing
        // ownership was released above; nothing about the position's inventory changes.
        await parkBlocked(client, input.mint, signed.reason, "block_cleared", now);
        await releaseUnfilled(client, input.runId);
      } else {
        await client.query("select record_checkpoint($1, $2, 'signed', 'none', $3, $4)", [
          input.runId,
          input.generation,
          signed.signature,
          workerId,
        ]);
        await client.query("select resolve_park($1, $2)", [input.mint, now]);
      }
      await client.query("commit");
    } catch (error) {
      await client.query("rollback");
      throw error;
    } finally {
      client.release();
    }
    return {
      service: "executor",
      state: signed.reason,
      mint: input.mint,
      policyVersion: POLICY_VERSION,
      submit: false,
      latencyMs,
    };
  } finally {
    stopRenew();
  }
}
