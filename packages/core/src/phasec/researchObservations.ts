import { randomUUID } from "node:crypto";
import type pg from "pg";
import {
  SOL_MINT,
  USDC_MINT,
  sizeEntryLamports,
  REFERENCE_SLIPPAGE_BPS,
  SWAP_SLIPPAGE_BPS,
  ENTRY_EXTERNAL_CASH_CAP_MICRO_USD,
  REFERENCE_FRESHNESS_MS,
  REFERENCE_ORDER_SKEW_MS,
} from "../execution/entrySizing.js";
import { researchRunSchema } from "./researchEnrollment.js";
import type {
  ResearchQuote,
  ResearchQuoteRequest,
  ResearchQuoteResponse,
} from "./researchQuote.js";

export interface ResearchObservationJob {
  run_id: string;
  mint: string;
  label: string;
  due_at: Date;
  latest_at: Date;
  config: unknown;
}
type QueryClient = pg.PoolClient;
type Provider = (request: ResearchQuoteRequest) => Promise<ResearchQuoteResponse>;
interface Captured {
  id: string;
  quote: ResearchQuote;
  startedAt: Date;
  receivedAt: Date;
}

export function waitResearch(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted || ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}

/** One session owns collection. Every evidence write uses that session; no reconnect fallback. */
export async function lockResearchObserver(client: QueryClient): Promise<void> {
  const role = await client.query<{
    name: string;
    superuser: boolean;
    dangerous: boolean;
  }>(`select current_user as name,
    r.rolsuper as superuser,(r.rolcreatedb or r.rolcreaterole or r.rolbypassrls or
      exists(select 1 from pg_auth_members where member=r.oid) or
      has_table_privilege(current_user,'cash_entry','INSERT,UPDATE,DELETE') or
      has_table_privilege(current_user,'risk_authorization','INSERT,UPDATE,DELETE') or
      has_table_privilege(current_user,'research_run','INSERT,UPDATE,DELETE')) as dangerous
    from pg_roles r where r.rolname=session_user`);
  if (
    role.rows[0]?.name !== "fomo_research_observer" ||
    role.rows[0].superuser ||
    role.rows[0].dangerous
  )
    throw new Error("research observer database role refused");
  const locked = await client.query<{ acquired: boolean }>(
    "select pg_try_advisory_lock(19376,2) as acquired",
  );
  if (!locked.rows[0]?.acquired) throw new Error("research observer already running");
}

async function databaseNow(client: QueryClient): Promise<Date> {
  const result = await client.query<{ at: Date }>("select clock_timestamp() as at");
  if (!result.rows[0]) throw new Error("research database clock unavailable");
  return result.rows[0].at;
}
async function defer(
  client: QueryClient,
  job: ResearchObservationJob,
  reason: string,
  at: Date,
): Promise<void> {
  await client.query(
    `update research_observation set next_attempt_at=$4,evidence=$5::jsonb
    where run_id=$1 and mint=$2 and label=$3 and state='pending'`,
    [
      job.run_id,
      job.mint,
      job.label,
      at,
      JSON.stringify({ lastFailure: reason, externalFees: "unknown" }),
    ],
  );
}
async function reserve(
  client: QueryClient,
  limits: { perMinute: number; perDay: number },
): Promise<{
  allowed: boolean;
  reason: string | null;
  retryAt: Date | null;
  pace: boolean;
}> {
  try {
    await client.query("begin");
    // Same lock as the durable allowance: spacing is checked atomically with reservation.
    await client.query("select pg_advisory_xact_lock(19375,2)");
    const pacing = await client.query<{ next: Date | null; at: Date }>(`select
      max(reserved_at)+interval '2500 milliseconds' as next,clock_timestamp() as at
      from outcome_quote_request where reserved_at>clock_timestamp()-interval '3 seconds'`);
    const row = pacing.rows[0];
    if (row?.next && row.next > row.at) {
      await client.query("commit");
      return { allowed: false, reason: "pacing", retryAt: row.next, pace: true };
    }
    const allowance = await client.query<{
      allowed: boolean;
      reason: string | null;
      retry_at: Date | null;
    }>("select * from reserve_outcome_quote($1,$2)", [limits.perMinute, limits.perDay]);
    await client.query("commit");
    const result = allowance.rows[0];
    if (!result) throw new Error("research budget unavailable");
    return {
      allowed: result.allowed,
      reason: result.reason,
      retryAt: result.retry_at,
      pace: false,
    };
  } catch (error) {
    await client.query("rollback");
    throw error;
  }
}

/** Quote observations only: no primary return, signed transaction, holding or execution claim. */
export async function runResearchObservationOnce(input: {
  client: QueryClient;
  provider: Provider;
  signal: AbortSignal;
  limits: { perMinute: number; perDay: number };
}): Promise<{ worked: boolean; state: string }> {
  const { client, provider, signal, limits } = input;
  signal.throwIfAborted();
  await client.query(`insert into research_observation(run_id,mint,label,due_at,latest_at)
    select e.run_id,e.mint,'entry',e.entry_due_at,e.latest_entry_at
    from research_enrollment e join research_run r on r.id=e.run_id
    where r.config->>'mode'='shadow' on conflict do nothing`);
  const due =
    await client.query<ResearchObservationJob>(`select o.run_id,o.mint,o.label,o.due_at,o.latest_at,r.config
    from research_observation o join research_run r on r.id=o.run_id
    where o.state='pending' and o.due_at<=clock_timestamp() and r.config->>'mode'='shadow'
      and (o.next_attempt_at<=clock_timestamp() or o.latest_at<clock_timestamp())
    order by o.due_at,md5((r.config->>'seed')||o.run_id||o.mint||o.label) limit 1`);
  const job = due.rows[0];
  if (!job) return { worked: false, state: "idle" };
  const config = researchRunSchema.parse(job.config);
  if (config.mode !== "shadow") throw new Error("research observer refuses scored mode");
  if ((await databaseNow(client)) > job.latest_at) {
    const state = job.label === "entry" ? "unfilled" : "unresolved";
    await client.query(
      `update research_observation set state=$4
      where run_id=$1 and mint=$2 and label=$3 and state='pending'`,
      [job.run_id, job.mint, job.label, state],
    );
    return { worked: true, state };
  }
  const capture = async (step: string, request: ResearchQuoteRequest): Promise<Captured | null> => {
    for (;;) {
      signal.throwIfAborted();
      const now = await databaseNow(client);
      if (now > job.latest_at) return null;
      const permission = await reserve(client, limits);
      if (permission.allowed) break;
      if (!permission.pace) {
        await defer(
          client,
          job,
          `budget:${permission.reason ?? "unavailable"}`,
          permission.retryAt ?? new Date(now.getTime() + 5000),
        );
        return null;
      }
      await waitResearch(
        Math.max(1, (permission.retryAt?.getTime() ?? now.getTime()) - now.getTime()),
        signal,
      );
    }
    signal.throwIfAborted();
    const id = randomUUID();
    const saved = await client.query<{ started_at: Date }>(
      `insert into research_quote_attempt
      (id,run_id,mint,label,step,request) values($1,$2,$3,$4,$5,$6) returning started_at`,
      [id, job.run_id, job.mint, job.label, step, JSON.stringify(request)],
    );
    // Attempt persistence and the budget both precede sending. Failure sends nothing.
    const response = await provider(request);
    const received = await client.query<{ received_at: Date }>(
      `insert into research_quote_response
      (attempt_id,status,http_status,body,quote) values($1,$2,$3,$4,$5) returning received_at`,
      [
        id,
        response.status,
        response.httpStatus,
        response.body,
        response.quote ? JSON.stringify(response.quote) : null,
      ],
    );
    const receivedAt = received.rows[0]?.received_at,
      startedAt = saved.rows[0]?.started_at;
    if (!receivedAt || !startedAt) throw new Error("research attempt persistence failed");
    if (!response.quote) {
      await defer(client, job, response.status, new Date(receivedAt.getTime() + 5000));
      return null;
    }
    if (response.quote.expireAt && Date.parse(response.quote.expireAt) < receivedAt.getTime()) {
      await defer(client, job, "expired_quote", new Date(receivedAt.getTime() + 5000));
      return null;
    }
    return { id, quote: response.quote, startedAt, receivedAt };
  };
  let evidence: Record<string, unknown>;
  if (job.label === "entry") {
    const reference = await capture("reference", {
      inputMint: SOL_MINT,
      outputMint: USDC_MINT,
      amount: "1000000000",
      slippageBps: REFERENCE_SLIPPAGE_BPS,
    });
    if (!reference) return { worked: true, state: "pending" };
    const amount = sizeEntryLamports({ usdcAtomsOut: reference.quote.outAmount });
    if (!amount || amount <= 0n) {
      await defer(
        client,
        job,
        "invalid_reference",
        new Date(reference.receivedAt.getTime() + 5000),
      );
      return { worked: true, state: "pending" };
    }
    const buy = await capture("buy", {
      inputMint: SOL_MINT,
      outputMint: job.mint,
      amount: amount.toString(),
      slippageBps: SWAP_SLIPPAGE_BPS,
    });
    if (!buy) return { worked: true, state: "pending" };
    if (BigInt(buy.quote.outAmount) <= 0n) {
      await defer(client, job, "zero_entry_quantity", new Date(buy.receivedAt.getTime() + 5000));
      return { worked: true, state: "pending" };
    }
    const reverse = await capture("reverse", {
      inputMint: job.mint,
      outputMint: SOL_MINT,
      amount: buy.quote.outAmount,
      slippageBps: SWAP_SLIPPAGE_BPS,
    });
    if (!reverse) return { worked: true, state: "pending" };
    if (
      reverse.receivedAt.getTime() - reference.startedAt.getTime() > REFERENCE_FRESHNESS_MS ||
      buy.startedAt.getTime() - reference.receivedAt.getTime() > REFERENCE_ORDER_SKEW_MS
    ) {
      await defer(client, job, "stale_reference", new Date(reverse.receivedAt.getTime() + 5000));
      return { worked: true, state: "pending" };
    }
    evidence = {
      provider: "jupiter_swap_v2_quote_only",
      attempts: [reference.id, buy.id, reverse.id],
      inLamports: amount.toString(),
      quantity: buy.quote.outAmount,
      threshold: buy.quote.otherAmountThreshold,
      referenceUsdcAtoms: reference.quote.outAmount,
      reverseLamports: reverse.quote.outAmount,
      sizingFeeReserveMicroUsd: ENTRY_EXTERNAL_CASH_CAP_MICRO_USD,
      externalFees: "unknown",
      allInCapPass: null,
      primaryEligible: false,
    };
  } else {
    const entry = await client.query<{ evidence: { quantity?: unknown } }>(
      `select evidence from research_observation
      where run_id=$1 and mint=$2 and label='entry' and state='quoted'`,
      [job.run_id, job.mint],
    );
    const quantity = entry.rows[0]?.evidence.quantity;
    if (typeof quantity !== "string" || !/^[1-9][0-9]*$/.test(quantity))
      throw new Error("research quoted inventory missing");
    const sell = await capture("sell", {
      inputMint: job.mint,
      outputMint: SOL_MINT,
      amount: quantity,
      slippageBps: SWAP_SLIPPAGE_BPS,
    });
    if (!sell) return { worked: true, state: "pending" };
    let usdAtoms = "0";
    const attempts = [sell.id];
    if (BigInt(sell.quote.outAmount) > 0n) {
      const value = await capture("valuation", {
        inputMint: SOL_MINT,
        outputMint: USDC_MINT,
        amount: sell.quote.outAmount,
        slippageBps: REFERENCE_SLIPPAGE_BPS,
      });
      if (!value) return { worked: true, state: "pending" };
      if (value.receivedAt.getTime() - sell.startedAt.getTime() > REFERENCE_FRESHNESS_MS) {
        await defer(client, job, "stale_valuation", new Date(value.receivedAt.getTime() + 5000));
        return { worked: true, state: "pending" };
      }
      usdAtoms = value.quote.outAmount;
      attempts.push(value.id);
    }
    evidence = {
      provider: "jupiter_swap_v2_quote_only",
      attempts,
      quantity,
      grossUsdcAtoms: usdAtoms,
      externalFees: "unknown",
      primaryEligible: false,
    };
  }
  try {
    await client.query("begin");
    const saved = await client.query<{ state: string; observed_at: Date }>(
      `update research_observation
      set state=case when clock_timestamp()>latest_at then 'late' else 'quoted' end,evidence=$4
      where run_id=$1 and mint=$2 and label=$3 and state='pending' returning state,observed_at`,
      [job.run_id, job.mint, job.label, JSON.stringify(evidence)],
    );
    const result = saved.rows[0];
    if (!result) throw new Error("research observation already final");
    if (job.label === "entry" && result.state === "quoted") {
      await client.query(
        `insert into research_observation(run_id,mint,label,due_at,latest_at)
        select $1,$2,(minutes::text||'m'),entry.observed_at+minutes*interval '1 minute',
          entry.observed_at+minutes*interval '1 minute'+interval '3 minutes'
        from research_observation entry cross join unnest(array[15,30,45,60]) minutes
        where entry.run_id=$1 and entry.mint=$2 and entry.label='entry' and entry.state='quoted'
        on conflict do nothing`,
        [job.run_id, job.mint],
      );
    }
    await client.query("commit");
    return { worked: true, state: result.state };
  } catch (error) {
    await client.query("rollback");
    throw error;
  }
}
