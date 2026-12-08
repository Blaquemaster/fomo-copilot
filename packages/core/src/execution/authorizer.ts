import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { timingSafeEqual } from "node:crypto";

import type pg from "pg";

import { ENTRY_DEADLINE_MS, ENTRY_DUE_MS } from "./entryWindow.js";
import {
  PRIMARY_ALLOCATION_MICRO_USD,
  REFERENCE_FRESHNESS_MS,
  REFERENCE_ORDER_SKEW_MS,
  SOL_MINT,
  SWAP_SLIPPAGE_BPS,
  USDC_MINT,
  sizeEntryLamports,
} from "./entrySizing.js";
import { exposureKey, PRIMARY_CLUSTER, PRIMARY_EXECUTION_DOMAIN } from "./exposure.js";
import { fomoFeeUsd } from "../phasec/quote.js";
import { LIVE_FEE_RESERVE_LAMPORTS, type FeeFundingRpc } from "./feeFunding.js";
import { readRiskMode, type RiskMode } from "./ledger.js";
import { hashMessage } from "./message.js";
import { reviewSwapMessage, type SwapTerms } from "./swapReview.js";
import type { LookupTableResolver } from "./envelope.js";

const AUTHORIZATION_TTL_MS = 30_000;

export interface DurableAuthorization {
  intentId: string;
  reservationId: string;
  txHash: string;
  wallet: string;
  assets: readonly string[];
  maxSpend: number;
  maxFees: number;
  minOut: number;
  outputMint: string;
  destination: string;
  altPins: readonly string[];
  programs: readonly string[];
  expiresAt: number;
  /** Immutable entry deadline bound at authorization. Null for exits. */
  entryDeadline: number | null;
  /** T0+180s. Null for exits. A new signature is refused before this. */
  entryDue?: number | null;
  /** Durable signature. Consumption alone does not set this. */
  signature: string | null;
}

export interface RiskControl {
  mode: RiskMode;
  bankroll: number;
  exitReserve: number;
  maxFee: number;
}

/** The entry quotes an authorization is bound to, or why there is no binding. */
export type EntryQuoteBinding =
  | { ok: true; lamports: number; minOutFloor: number; referenceId: string; orderId: string }
  | { ok: false; reason: string };

/** Row shape the binding check reads: an order quote and the reference it was sized from. */
export interface EntryQuoteRows {
  order: {
    id: string;
    inputMint: string;
    outputMint: string;
    inAmount: string;
    outAmount: string;
    requestAt: number;
    responseAt: number;
    expiresAt: number | null;
    recordedByExecutor: boolean;
    usedByOtherIntent: boolean;
  };
  reference: {
    id: string;
    kind: string;
    inputMint: string;
    outputMint: string;
    inAmount: string;
    outAmount: string;
    requestAt: number;
    responseAt: number;
    expiresAt: number | null;
    recordedByExecutor: boolean;
  } | null;
  now: number;
}

/**
 * Checks an order quote against the reference it names. The reference is taken from the order
 * row, never from the executor. Freshness counts from request dispatch.
 */
export function bindEntryQuotes(rows: EntryQuoteRows | null, mint: string): EntryQuoteBinding {
  if (!rows) return { ok: false, reason: "order_quote_missing" };
  const { order, reference, now } = rows;
  if (!reference || reference.kind !== "reference") {
    return { ok: false, reason: "reference_quote_missing" };
  }
  if (order.recordedByExecutor || reference.recordedByExecutor) {
    return { ok: false, reason: "executor_supplied_quote" };
  }
  if (
    reference.inputMint !== SOL_MINT ||
    reference.outputMint !== USDC_MINT ||
    reference.inAmount !== "1000000000"
  ) {
    return { ok: false, reason: "reference_wrong_currency" };
  }
  if (order.inputMint !== SOL_MINT || order.outputMint !== mint) {
    return { ok: false, reason: "order_wrong_mint" };
  }
  if (reference.requestAt < now - REFERENCE_FRESHNESS_MS || reference.responseAt > now + 5_000) {
    return { ok: false, reason: "reference_stale" };
  }
  if (order.requestAt < now - REFERENCE_FRESHNESS_MS || order.responseAt > now + 5_000) {
    return { ok: false, reason: "order_stale" };
  }
  if (
    (reference.expiresAt !== null && reference.expiresAt <= now) ||
    (order.expiresAt !== null && order.expiresAt <= now)
  ) {
    return { ok: false, reason: "quote_expired" };
  }
  if (Math.abs(order.responseAt - reference.responseAt) > REFERENCE_ORDER_SKEW_MS) {
    return { ok: false, reason: "quote_skew" };
  }
  if (order.usedByOtherIntent) return { ok: false, reason: "quote_reused" };
  const lamports = sizeEntryLamports({ usdcAtomsOut: reference.outAmount });
  if (lamports === null || lamports > BigInt(Number.MAX_SAFE_INTEGER)) {
    return { ok: false, reason: "reference_quote_missing" };
  }
  if (order.inAmount !== lamports.toString()) {
    return { ok: false, reason: "order_size_mismatch" };
  }
  let quotedOut: bigint;
  try {
    quotedOut = BigInt(order.outAmount);
  } catch {
    return { ok: false, reason: "order_quote_missing" };
  }
  if (quotedOut <= 0n || quotedOut > BigInt(Number.MAX_SAFE_INTEGER)) {
    return { ok: false, reason: "order_quote_missing" };
  }
  const floor = (quotedOut * BigInt(10_000 - SWAP_SLIPPAGE_BPS)) / 10_000n;
  return {
    ok: true,
    lamports: Number(lamports),
    minOutFloor: Number(floor),
    referenceId: reference.id,
    orderId: order.id,
  };
}

export interface AuthorizationStore {
  control(): Promise<RiskControl | null>;
  /** Frozen eligible-decision time for this intent. The authorizer derives the deadline from it. */
  enrollmentT0(intentId: string): Promise<number | null>;
  /** Total reserved cash, excluding the named intent's own reservation when given. */
  reservedTotal(excludeIntentId?: string): Promise<number>;
  save(input: {
    reservation: {
      id: string;
      mint: string;
      purpose: "entry" | "exit" | "reconciliation";
      amount: number;
    };
    authorization: DurableAuthorization;
    /** Entry quotes this authorization is bound to. Recorded with it. */
    quotes?: { referenceId: string; orderId: string } | null;
  }): Promise<"created" | "exists" | "exposure">;
  consume(
    intentId: string,
    txHash: string,
    at: number,
    currentBlockHeight?: number | null,
  ): Promise<DurableAuthorization | null>;
  /**
   * True when an unconsumed, valid grant for this exact message exists but its bound entry
   * deadline has passed at `at`, so consumption was refused for the deadline and nothing was
   * consumed. Used only to name the refusal.
   */
  entryNotDue?(intentId: string, txHash: string, at: number): Promise<boolean>;
  entryDeadlinePassed?(intentId: string, txHash: string, at: number): Promise<boolean>;
  /**
   * Returns an authorization that was already consumed for this exact message and never
   * invalidated, so a signer whose response was lost re-signs the same message (Ed25519 is
   * deterministic, so the signature is identical). It never consumes anything.
   */
  replay(intentId: string, txHash: string): Promise<DurableAuthorization | null>;
  /** Atomic competitor of consume: invalidates only an unconsumed, unsigned authorization. */
  cancel(intentId: string): Promise<boolean>;
  /** Records the signature the signer produced for a consumed authorization. */
  recordSignature(intentId: string, txHash: string, signature: string): Promise<boolean>;
  refuse(input: { intentId: string; txHash: string; disposition: "refused" }): Promise<boolean>;
  noteSigner(input: {
    intentId: string;
    signer: "refused" | "unknown" | "signed";
    signature: string | null;
    lastValidBlockHeight: number | null;
  }): Promise<boolean>;
  /** Fee lamports still committed by other open reservations for this payer. */
  outstandingFeeLamports?(wallet: string, exceptIntentId: string): Promise<number>;
  /** Records the authorizer's own balance observation. Not supplied by the executor. */
  recordFeeObservation?(input: {
    intentId: string;
    slot: number;
    observedAt: number;
    commitLamports: number;
  }): Promise<void>;
  feeCommitment?(intentId: string): Promise<{ wallet: string; commitLamports: number } | null>;
  /** The domain this authorizer writes. It does not come from the request. */
  configuredDomain(): string;
  configuredCluster(): string;
  /** The trading account this authorizer signs for, when configured. Requests for another are refused. */
  configuredAccount?(): string | null;
  /** Qualification for this run, when the admission path recorded one. */
  qualificationFor?(runId: string): Promise<{ mint: string; policy: string } | null>;
  /**
   * The entry quotes this message was built from, chosen by the authorizer from recorded quote
   * evidence and checked by bindEntryQuotes. The executor supplies no quote, id or price; the
   * reference comes from the order row, and neither row can be executor-written.
   */
  boundEntry?(input: {
    mint: string;
    intentId: string;
    inAmount: number;
    minOut: number;
  }): Promise<EntryQuoteBinding>;
}

export function issueAuthorization(
  control: RiskControl,
  reserved: number,
  input: {
    intentId: string;
    mint: string;
    purpose: "entry" | "exit" | "reconciliation";
    txMessage: Uint8Array;
    wallet: string;
    at: number;
    reservationUsd: number;
    terms: SwapTerms;
    /** Entry deadline copied into the grant. Exits omit it. */
    entryDeadline?: number | null;
    entryDue?: number | null;
  },
):
  | {
      ok: true;
      authorization: DurableAuthorization;
      reservationAmount: number;
    }
  | { ok: false; reason: string } {
  if (control.mode === "signing_halt") return { ok: false, reason: "signing_halt" };
  if (
    input.purpose === "entry" &&
    (control.mode === "entries_paused" || control.mode === "exits_only")
  ) {
    return { ok: false, reason: control.mode };
  }
  if (
    control.mode === "exits_only" &&
    input.purpose !== "exit" &&
    input.purpose !== "reconciliation"
  ) {
    return { ok: false, reason: "exits_only" };
  }
  if (input.purpose === "entry") {
    // The entry deadline is bound into the grant. An entry without one is never authorized,
    // and one whose deadline has already passed is refused before anything is reserved.
    const deadline = input.entryDeadline;
    if (deadline === null || deadline === undefined || !Number.isFinite(deadline)) {
      return { ok: false, reason: "entry_deadline_missing" };
    }
    if (input.at > deadline) return { ok: false, reason: "entry_deadline" };
  }
  if (input.terms.wallet !== input.wallet) return { ok: false, reason: "wallet_mismatch" };
  if (input.terms.txHash !== hashMessage(input.txMessage))
    return { ok: false, reason: "hash_mismatch" };
  // fee_shortfall is the configured fee cap, not a wallet-balance or funding check.
  if (input.purpose === "exit") {
    if (input.terms.feeLamports > control.maxFee) return { ok: false, reason: "fee_shortfall" };
  } else if (input.terms.feeLamports > control.maxFee) {
    return { ok: false, reason: "above_max_fees" };
  }
  const protectedCash = input.purpose === "entry" ? control.exitReserve : 0;
  if (
    input.purpose !== "exit" &&
    reserved + input.reservationUsd + protectedCash > control.bankroll
  ) {
    return { ok: false, reason: "reserved_for_exit" };
  }
  const authorization: DurableAuthorization = {
    intentId: input.intentId,
    reservationId: input.intentId,
    txHash: input.terms.txHash,
    wallet: input.wallet,
    assets: [
      input.terms.inputMint,
      input.terms.outputMint,
      input.terms.destination,
      input.terms.source,
    ],
    maxSpend: input.terms.inAmount,
    maxFees: input.terms.feeLamports,
    minOut: input.terms.minOut,
    outputMint: input.terms.outputMint,
    destination: input.terms.destination,
    altPins: input.terms.altPins,
    programs: input.terms.programs,
    expiresAt: input.at + AUTHORIZATION_TTL_MS,
    entryDeadline: input.purpose === "entry" ? (input.entryDeadline ?? null) : null,
    entryDue: input.purpose === "entry" ? (input.entryDue ?? null) : null,
    signature: null,
  };
  return { ok: true, authorization, reservationAmount: input.reservationUsd };
}

export async function authorizeIntent(
  store: AuthorizationStore,
  input: {
    intentId: string;
    mint: string;
    purpose: "entry" | "exit" | "reconciliation";
    txMessage: Uint8Array;
    wallet: string;
    at: number;
    reservationUsd: number;
    entryDeadline?: number | null;
    entryDue?: number | null;
    slot?: number;
    resolver?: LookupTableResolver;
  },
): Promise<{ ok: true; txHash: string; expiresAt: number } | { ok: false; reason: string }> {
  let control: RiskControl | null;
  try {
    control = await store.control();
  } catch {
    return { ok: false, reason: "control_unreadable" };
  }
  if (!control) return { ok: false, reason: "control_missing" };
  if (control.mode !== readRiskMode(control.mode)) {
    return { ok: false, reason: "signing_halt" };
  }
  const reviewed = await reviewSwapMessage(
    input.txMessage,
    input.resolver ?? { load: () => Promise.resolve(null) },
    input.slot ?? 0,
  );
  if (!reviewed.ok) return reviewed;
  let entryDeadline: number | null = null;
  let entryDue: number | null = null;
  let entryQuotes: { referenceId: string; orderId: string } | null = null;
  if (input.purpose === "entry") {
    let t0: number | null;
    try {
      t0 = await store.enrollmentT0(input.intentId);
    } catch {
      return { ok: false, reason: "control_unreadable" };
    }
    entryDeadline = t0 === null ? null : t0 + ENTRY_DEADLINE_MS;
    entryDue = t0 === null ? null : t0 + ENTRY_DUE_MS;
    // The frozen schedule enters at T0+180s. Before that the run is scheduled, not signable,
    // whatever the executor's clock says. Nothing is reserved.
    if (entryDue !== null && input.at < entryDue) return { ok: false, reason: "entry_not_due" };
    if (store.boundEntry) {
      let bound: EntryQuoteBinding;
      try {
        bound = await store.boundEntry({
          mint: input.mint,
          intentId: input.intentId,
          inAmount: reviewed.terms.inAmount,
          minOut: reviewed.terms.minOut,
        });
      } catch {
        return { ok: false, reason: "control_unreadable" };
      }
      if (!bound.ok) return bound;
      if (reviewed.terms.inAmount !== bound.lamports) return { ok: false, reason: "size_mismatch" };
      if (reviewed.terms.minOut < bound.minOutFloor) {
        return { ok: false, reason: "min_out_below_order" };
      }
      if (input.reservationUsd !== PRIMARY_ALLOCATION_MICRO_USD / 1_000_000) {
        return { ok: false, reason: "allocation_mismatch" };
      }
      entryQuotes = { referenceId: bound.referenceId, orderId: bound.orderId };
    }
  }
  const issued = issueAuthorization(control, await store.reservedTotal(input.intentId), {
    ...input,
    entryDeadline,
    entryDue,
    terms: reviewed.terms,
  });
  if (!issued.ok) return issued;
  const saved = await store.save({
    reservation: {
      id: input.intentId,
      mint: input.mint,
      purpose: input.purpose,
      amount: issued.reservationAmount,
    },
    authorization: issued.authorization,
    quotes: entryQuotes,
  });
  if (saved === "exists") return { ok: false, reason: "single_intent" };
  if (saved === "exposure") return { ok: false, reason: "exposure_open" };
  return {
    ok: true,
    txHash: issued.authorization.txHash,
    expiresAt: issued.authorization.expiresAt,
  };
}

export async function consumeAuthorization(
  store: AuthorizationStore,
  input: { intentId: string; txHash: string; at: number; replay?: boolean },
): Promise<
  { ok: true; authorization: DurableAuthorization; replayed?: true } | { ok: false; reason: string }
> {
  if (input.replay) {
    const replayed = await store.replay(input.intentId, input.txHash);
    if (!replayed) return { ok: false, reason: "not_signed" };
    return { ok: true, authorization: replayed, replayed: true };
  }
  const row = await store.consume(input.intentId, input.txHash, input.at);
  if (!row) {
    if (await store.entryNotDue?.(input.intentId, input.txHash, input.at)) {
      return { ok: false, reason: "entry_not_due" };
    }
    if (await store.entryDeadlinePassed?.(input.intentId, input.txHash, input.at)) {
      return { ok: false, reason: "entry_deadline" };
    }
    return { ok: false, reason: "authorization_not_usable" };
  }
  return { ok: true, authorization: row };
}

type MemoryGrant = DurableAuthorization & {
  consumed: boolean;
  invalidated: boolean;
  signer: "none" | "refused" | "unknown" | "signed";
  signature: string | null;
  lastValidBlockHeight: number | null;
  reservationAmount: number;
};

export class MemoryAuthorizationStore implements AuthorizationStore {
  private controlRow: RiskControl | null;
  private reserved = 0;
  private rows = new Map<string, MemoryGrant>();
  private held = new Map<string, number>();
  private enrollmentT0s = new Map<string, number>();
  private exposures = new Map<string, string>();
  private readonly executionDomain: string;
  private readonly cluster: string;

  constructor(
    control: RiskControl | null,
    exposure?: { executionDomain?: string; cluster?: string },
  ) {
    this.controlRow = control;
    this.executionDomain = exposure?.executionDomain ?? PRIMARY_EXECUTION_DOMAIN;
    this.cluster = exposure?.cluster ?? PRIMARY_CLUSTER;
  }

  setControl(control: RiskControl | null): void {
    this.controlRow = control;
  }

  /** Records the frozen T0. A deadline passed to authorize is ignored. */
  setEnrollment(intentId: string, t0: number): void {
    this.enrollmentT0s.set(intentId, t0);
  }

  enrollmentT0(intentId: string): Promise<number | null> {
    const t0 = this.enrollmentT0s.get(intentId);
    return Promise.resolve(t0 === undefined ? null : t0);
  }

  control(): Promise<RiskControl | null> {
    return Promise.resolve(this.controlRow);
  }

  reservedTotal(excludeIntentId?: string): Promise<number> {
    const own = excludeIntentId === undefined ? 0 : (this.held.get(excludeIntentId) ?? 0);
    return Promise.resolve(this.reserved - own);
  }

  /** Test hook mirroring a reservation released by the executor (e.g. a terminal refusal). */
  releaseReservation(intentId: string): void {
    this.reserved -= this.held.get(intentId) ?? 0;
    this.held.delete(intentId);
    for (const [key, holder] of this.exposures) {
      if (holder === intentId) this.exposures.delete(key);
    }
  }

  save(input: {
    reservation: {
      id: string;
      mint: string;
      purpose: "entry" | "exit" | "reconciliation";
      amount: number;
    };
    authorization: DurableAuthorization;
    /** Entry quotes this authorization is bound to. Recorded with it. */
    quotes?: { referenceId: string; orderId: string } | null;
  }): Promise<"created" | "exists" | "exposure"> {
    if (input.reservation.purpose === "entry") {
      const key = exposureKey({
        executionDomain: this.executionDomain,
        cluster: this.cluster,
        account: input.authorization.wallet,
        mint: input.reservation.mint,
      });
      const holder = this.exposures.get(key);
      if (holder !== undefined && holder !== input.authorization.intentId) {
        return Promise.resolve("exposure");
      }
      this.exposures.set(key, input.authorization.intentId);
    }
    const existing = this.rows.get(input.authorization.intentId);
    if (existing) {
      const now = input.authorization.expiresAt - AUTHORIZATION_TTL_MS;
      const refused =
        existing.invalidated &&
        existing.signer === "refused" &&
        existing.signature === null &&
        !existing.consumed;
      // An unconsumed grant that expired by time (no block height recorded) never signed.
      const lapsed =
        !existing.invalidated &&
        !existing.consumed &&
        existing.signature === null &&
        existing.lastValidBlockHeight === null &&
        existing.expiresAt <= now;
      const recoverable = refused || lapsed;
      if (!recoverable) return Promise.resolve("exists");
      this.reserved +=
        input.reservation.amount - (this.held.get(input.authorization.intentId) ?? 0);
      this.held.set(input.authorization.intentId, input.reservation.amount);
      this.rows.set(input.authorization.intentId, {
        ...input.authorization,
        consumed: false,
        invalidated: false,
        signer: "none",
        signature: null,
        lastValidBlockHeight: null,
        reservationAmount: input.reservation.amount,
      });
      return Promise.resolve("created");
    }
    this.rows.set(input.authorization.intentId, {
      ...input.authorization,
      consumed: false,
      invalidated: false,
      signer: "none",
      signature: null,
      lastValidBlockHeight: null,
      reservationAmount: input.reservation.amount,
    });
    this.reserved += input.reservation.amount;
    this.held.set(input.authorization.intentId, input.reservation.amount);
    return Promise.resolve("created");
  }

  replay(intentId: string, txHash: string): Promise<DurableAuthorization | null> {
    const row = this.rows.get(intentId);
    if (!row || !row.consumed || row.invalidated || row.txHash !== txHash)
      return Promise.resolve(null);
    return Promise.resolve({ ...row });
  }

  cancel(intentId: string): Promise<boolean> {
    const row = this.rows.get(intentId);
    if (!row || row.consumed || row.invalidated || row.signature !== null)
      return Promise.resolve(false);
    row.invalidated = true;
    row.signer = "none";
    return Promise.resolve(true);
  }

  recordSignature(intentId: string, txHash: string, signature: string): Promise<boolean> {
    const row = this.rows.get(intentId);
    if (!row || !row.consumed || row.invalidated || row.txHash !== txHash)
      return Promise.resolve(false);
    if (row.signature !== null && row.signature !== signature) return Promise.resolve(false);
    row.signature = signature;
    row.signer = "signed";
    return Promise.resolve(true);
  }

  consume(
    intentId: string,
    txHash: string,
    at: number,
    currentBlockHeight?: number | null,
  ): Promise<DurableAuthorization | null> {
    const row = this.rows.get(intentId);
    if (!row || row.consumed || row.invalidated || row.txHash !== txHash)
      return Promise.resolve(null);
    if (row.lastValidBlockHeight !== null) {
      if (currentBlockHeight !== null && currentBlockHeight !== undefined) {
        if (currentBlockHeight > row.lastValidBlockHeight) return Promise.resolve(null);
      }
    } else if (at > row.expiresAt) {
      return Promise.resolve(null);
    }
    // The bound entry deadline is enforced at consumption, on the authorizer's clock.
    if (row.entryDue != null && at < row.entryDue) return Promise.resolve(null);
    if (row.entryDeadline !== null && at > row.entryDeadline) return Promise.resolve(null);
    row.consumed = true;
    return Promise.resolve({ ...row });
  }

  entryNotDue(intentId: string, txHash: string, at: number): Promise<boolean> {
    const row = this.rows.get(intentId);
    return Promise.resolve(
      !!row &&
        row.txHash === txHash &&
        !row.consumed &&
        !row.invalidated &&
        row.entryDue != null &&
        at < row.entryDue,
    );
  }

  entryDeadlinePassed(intentId: string, txHash: string, at: number): Promise<boolean> {
    const row = this.rows.get(intentId);
    return Promise.resolve(
      !!row &&
        row.txHash === txHash &&
        !row.consumed &&
        !row.invalidated &&
        row.entryDeadline !== null &&
        at > row.entryDeadline,
    );
  }

  refuse(input: { intentId: string; txHash: string; disposition: "refused" }): Promise<boolean> {
    if (input.disposition !== "refused") return Promise.resolve(false);
    const row = this.rows.get(input.intentId);
    if (
      !row ||
      row.txHash !== input.txHash ||
      row.consumed ||
      row.invalidated ||
      row.signature !== null ||
      row.signer === "signed" ||
      row.signer === "unknown"
    ) {
      return Promise.resolve(false);
    }
    row.invalidated = true;
    row.signer = "refused";
    return Promise.resolve(true);
  }

  noteSigner(input: {
    intentId: string;
    signer: "refused" | "unknown" | "signed";
    signature: string | null;
    lastValidBlockHeight: number | null;
  }): Promise<boolean> {
    const row = this.rows.get(input.intentId);
    if (!row || row.consumed || row.invalidated) return Promise.resolve(false);
    row.signer = input.signer;
    row.signature = input.signature;
    row.lastValidBlockHeight = input.lastValidBlockHeight;
    if (input.signer === "refused" && input.signature === null) row.invalidated = true;
    return Promise.resolve(true);
  }

  outstandingFeeLamports(): Promise<number> {
    return Promise.resolve(0);
  }

  recordFeeObservation(): Promise<void> {
    return Promise.resolve();
  }

  feeCommitment(): Promise<{ wallet: string; commitLamports: number } | null> {
    return Promise.resolve(null);
  }

  configuredDomain(): string {
    return this.executionDomain;
  }

  configuredCluster(): string {
    return this.cluster;
  }

  qualificationFor(): Promise<{ mint: string; policy: string } | null> {
    return Promise.resolve(null);
  }
}

interface AuthorizationRow {
  intent_id: string;
  reservation_id: string;
  tx_hash: string;
  wallet: string;
  assets: string;
  max_spend: number;
  max_fees: number;
  min_out: number;
  output_mint: string;
  destination: string;
  alt_pins: string;
  programs: string;
  expires_at: Date;
  entry_deadline: Date | null;
  entry_due: Date | null;
  signature: string | null;
}

function fromAuthorizationRow(row: AuthorizationRow): DurableAuthorization {
  return {
    intentId: row.intent_id,
    reservationId: row.reservation_id,
    txHash: row.tx_hash,
    wallet: row.wallet,
    assets: row.assets.length === 0 ? [] : row.assets.split(","),
    maxSpend: Number(row.max_spend),
    maxFees: Number(row.max_fees),
    minOut: Number(row.min_out),
    outputMint: row.output_mint,
    destination: row.destination,
    altPins: row.alt_pins.length === 0 ? [] : row.alt_pins.split(","),
    programs: row.programs.length === 0 ? [] : row.programs.split(","),
    expiresAt: row.expires_at.getTime(),
    entryDeadline: row.entry_deadline ? row.entry_deadline.getTime() : null,
    entryDue: row.entry_due ? row.entry_due.getTime() : null,
    signature: row.signature,
  };
}

export function createPostgresAuthorizationStore(
  pool: pg.Pool,
  exposure?: { executionDomain?: string; cluster?: string; account?: string | null },
): AuthorizationStore {
  const executionDomain = exposure?.executionDomain ?? PRIMARY_EXECUTION_DOMAIN;
  const cluster = exposure?.cluster ?? PRIMARY_CLUSTER;
  const account = exposure?.account ?? null;
  return {
    async enrollmentT0(intentId) {
      const result = await pool.query<{ t0: Date }>(
        "select t0 from frozen_enrollment where id = $1",
        [intentId],
      );
      const t0 = result.rows[0]?.t0;
      return t0 ? t0.getTime() : null;
    },
    async control() {
      try {
        const result = await pool.query<{
          mode: string;
          bankroll: number;
          exit_reserve: number;
          max_fee: number;
        }>("select mode, bankroll, exit_reserve, max_fee from risk_control where id = 1");
        const row = result.rows[0];
        const mode = readRiskMode(row?.mode);
        const explicit = row?.mode === mode;
        return {
          mode,
          bankroll: explicit ? Number(row.bankroll) : 0,
          exitReserve: explicit ? Number(row.exit_reserve) : 0,
          maxFee: explicit ? Number(row.max_fee) : 0,
        };
      } catch {
        return { mode: "signing_halt", bankroll: 0, exitReserve: 0, maxFee: 0 };
      }
    },
    async reservedTotal(excludeIntentId) {
      // Committed cash in this domain: open reservations, plus the cost of holdings that were
      // fully sold, less the net proceeds of every settled exit. The settled figures come from
      // the settlement audit, which only apply_simulated_settlement writes.
      const result = await pool.query<{ total: string }>(
        `select (
           coalesce((select sum(amount) from risk_reservation
                     where execution_domain = $1 and cluster = $2
                       and ($3::text is null or id <> $3)), 0)
         + coalesce((select sum(amount) from risk_reservation_audit
                     where execution_domain = $1 and cluster = $2
                       and transition in ('settled_exit', 'entry_cost_correction')), 0)
         - coalesce((select sum(proceeds - fee) from risk_reservation_audit
                     where execution_domain = $1 and cluster = $2
                       and transition in ('settled_exit', 'partial_exit')), 0)
         )::text as total`,
        [executionDomain, cluster, excludeIntentId ?? null],
      );
      return Number(result.rows[0]?.total ?? "0");
    },
    async boundEntry(input) {
      const found = await pool.query<{
        o_id: string;
        o_input: string;
        o_output: string;
        o_in: string;
        o_out: string;
        o_request: Date;
        o_response: Date;
        o_expires: Date | null;
        o_exec: boolean;
        o_used: boolean;
        r_id: string | null;
        r_kind: string | null;
        r_input: string | null;
        r_output: string | null;
        r_in: string | null;
        r_out: string | null;
        r_request: Date | null;
        r_response: Date | null;
        r_expires: Date | null;
        r_exec: boolean | null;
        now: Date;
      }>(
        `select o.id as o_id, o.input_mint as o_input, o.output_mint as o_output,
                o.in_amount as o_in, o.out_amount as o_out, o.request_at as o_request,
                o.response_at as o_response, o.expires_at as o_expires,
                is_execution_worker(o.recorded_by) as o_exec,
                exists (
                  select 1 from risk_authorization a
                  where a.order_quote_id = o.id and a.intent_id <> $2
                ) as o_used,
                r.id as r_id, r.kind as r_kind, r.input_mint as r_input, r.output_mint as r_output,
                r.in_amount as r_in, r.out_amount as r_out, r.request_at as r_request,
                r.response_at as r_response, r.expires_at as r_expires,
                is_execution_worker(r.recorded_by) as r_exec,
                clock_timestamp() as now
         from reference_quote o
         left join reference_quote r on r.id = o.reference_id
         where o.kind = 'order' and o.output_mint = $1
         order by o.response_at desc
         limit 5`,
        [input.mint, input.intentId],
      );
      let first: EntryQuoteBinding | null = null;
      for (const row of found.rows) {
        const bound = bindEntryQuotes(
          {
            order: {
              id: row.o_id,
              inputMint: row.o_input,
              outputMint: row.o_output,
              inAmount: row.o_in,
              outAmount: row.o_out,
              requestAt: row.o_request.getTime(),
              responseAt: row.o_response.getTime(),
              expiresAt: row.o_expires?.getTime() ?? null,
              recordedByExecutor: row.o_exec,
              usedByOtherIntent: row.o_used,
            },
            reference:
              row.r_id && row.r_request && row.r_response
                ? {
                    id: row.r_id,
                    kind: row.r_kind ?? "",
                    inputMint: row.r_input ?? "",
                    outputMint: row.r_output ?? "",
                    inAmount: row.r_in ?? "",
                    outAmount: row.r_out ?? "",
                    requestAt: row.r_request.getTime(),
                    responseAt: row.r_response.getTime(),
                    expiresAt: row.r_expires?.getTime() ?? null,
                    recordedByExecutor: row.r_exec ?? true,
                  }
                : null,
            now: row.now.getTime(),
          },
          input.mint,
        );
        first ??= bound;
        // The message must match one valid recorded order exactly: its size and its floor.
        if (bound.ok && bound.lamports === input.inAmount && input.minOut >= bound.minOutFloor) {
          return bound;
        }
      }
      return first ?? { ok: false, reason: "order_quote_missing" };
    },
    async save(input) {
      const client = await pool.connect();
      const values = [
        input.authorization.intentId,
        input.authorization.reservationId,
        input.authorization.txHash,
        input.authorization.wallet,
        input.authorization.assets.join(","),
        input.authorization.maxSpend,
        input.authorization.maxFees,
        input.authorization.minOut,
        input.authorization.outputMint,
        input.authorization.destination,
        input.authorization.altPins.join(","),
        input.authorization.programs.join(","),
        input.authorization.expiresAt,
        input.authorization.entryDeadline,
        input.authorization.entryDue ?? null,
      ];
      try {
        await client.query("begin");
        const existing = await client.query<{
          invalidated_at: Date | null;
          signature: string | null;
          signer_status: string | null;
          consumed_at: Date | null;
          lapsed: boolean;
        }>(
          `select invalidated_at, signature, signer_status, consumed_at,
             (last_valid_block_height is null and expires_at <= now()) as lapsed
           from risk_authorization where intent_id = $1 for update`,
          [input.authorization.intentId],
        );
        const prior = existing.rows[0];
        if (prior) {
          // A durable signer refusal, or an unconsumed grant that lapsed unsigned, may be
          // replaced under the same intent; the row lock serializes this against consume.
          const recoverable =
            prior.signature === null &&
            prior.consumed_at === null &&
            ((prior.invalidated_at !== null && prior.signer_status === "refused") ||
              (prior.invalidated_at === null && prior.lapsed));
          if (!recoverable) {
            await client.query("rollback");
            return "exists";
          }
          // A refused attempt may already have released its reservation; a recovered
          // attempt re-reserves under the same intent, so it can never run unreserved.
          // fomo_auth holds INSERT (not UPDATE) on risk_reservation, and an intent's
          // reservation amount is fixed by its purpose, so an existing row is kept as is.
          await client.query(
            `insert into risk_reservation
               (id, mint, purpose, amount, created_at, execution_domain, cluster, account)
             values ($1,$2,$3,$4,now(),$5,$6,$7)
             on conflict (id) do nothing`,
            [
              input.reservation.id,
              input.reservation.mint,
              input.reservation.purpose,
              input.reservation.amount,
              executionDomain,
              cluster,
              input.authorization.wallet,
            ],
          );
          await client.query(
            `update risk_authorization set
               tx_hash = $3, wallet = $4, assets = $5, max_spend = $6, max_fees = $7,
               min_out = $8, output_mint = $9, destination = $10, alt_pins = $11, programs = $12,
               expires_at = to_timestamp($13 / 1000.0),
               entry_deadline = to_timestamp($14::double precision / 1000.0),
               entry_due = to_timestamp($15::double precision / 1000.0),
               invalidated_at = null, consumed_at = null, signature = null,
               signer_status = 'none', last_valid_block_height = null
             where intent_id = $1 and reservation_id = $2`,
            values,
          );
          if (input.reservation.purpose === "entry") {
            await client.query("select reserve_entry_fees($1, $2, $3, $4)", [
              input.authorization.intentId,
              5_000,
              fomoFeeUsd(20, "solana_other"),
              fomoFeeUsd(20, "solana_lowest_fee"),
            ]);
          }
          if (input.quotes) {
            await client.query(
              `update risk_authorization set reference_quote_id = $2, order_quote_id = $3
               where intent_id = $1`,
              [input.authorization.intentId, input.quotes.referenceId, input.quotes.orderId],
            );
          }
          await client.query("commit");
          return "created";
        }
        if (input.reservation.purpose === "entry") {
          const open = await client.query(
            `select id from risk_reservation
             where execution_domain = $1 and cluster = $2 and account in ($3, '') and mint = $4
               and purpose in ('entry', 'simulated_holding')
               and id <> $5`,
            [
              executionDomain,
              cluster,
              input.authorization.wallet,
              input.reservation.mint,
              input.authorization.intentId,
            ],
          );
          if ((open.rowCount ?? 0) > 0) {
            await client.query("rollback");
            return "exposure";
          }
        }
        await client.query(
          `insert into risk_reservation
             (id, mint, purpose, amount, created_at, execution_domain, cluster, account)
           values ($1,$2,$3,$4,now(),$5,$6,$7)`,
          [
            input.reservation.id,
            input.reservation.mint,
            input.reservation.purpose,
            input.reservation.amount,
            executionDomain,
            cluster,
            input.authorization.wallet,
          ],
        );
        await client.query(
          `insert into risk_authorization
            (intent_id, reservation_id, tx_hash, wallet, assets, max_spend, max_fees,
             min_out, output_mint, destination, alt_pins, programs, expires_at, entry_deadline,
             entry_due, created_at)
           values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,to_timestamp($13 / 1000.0),
             to_timestamp($14::double precision / 1000.0),
             to_timestamp($15::double precision / 1000.0), now())`,
          values,
        );
        if (input.reservation.purpose === "entry") {
          await client.query("select reserve_entry_fees($1, $2, $3, $4)", [
            input.authorization.intentId,
            5_000,
            fomoFeeUsd(20, "solana_other"),
            fomoFeeUsd(20, "solana_lowest_fee"),
          ]);
        }
        if (input.quotes) {
          await client.query(
            `update risk_authorization set reference_quote_id = $2, order_quote_id = $3
             where intent_id = $1`,
            [input.authorization.intentId, input.quotes.referenceId, input.quotes.orderId],
          );
        }
        await client.query("commit");
        return "created";
      } catch (error) {
        await client.query("rollback");
        if (
          typeof error === "object" &&
          error !== null &&
          "code" in error &&
          error.code === "23505"
        ) {
          const constraint = "constraint" in error ? String(error.constraint) : "";
          return constraint === "risk_reservation_exposure_idx" ? "exposure" : "exists";
        }
        throw error;
      } finally {
        client.release();
      }
    },
    async consume(intentId, txHash, at, currentBlockHeight = null) {
      const result = await pool.query<{
        intent_id: string;
        reservation_id: string;
        tx_hash: string;
        wallet: string;
        assets: string;
        max_spend: number;
        max_fees: number;
        min_out: number;
        output_mint: string;
        destination: string;
        alt_pins: string;
        programs: string;
        expires_at: Date;
        entry_deadline: Date | null;
        entry_due: Date | null;
        signature: string | null;
      }>(
        `update risk_authorization
         set consumed_at = now()
         where intent_id = $1 and tx_hash = $2 and consumed_at is null and invalidated_at is null
           and (entry_due is null or entry_due <= to_timestamp($3 / 1000.0))
           and (entry_deadline is null or entry_deadline >= to_timestamp($3 / 1000.0))
           and (
             (last_valid_block_height is null and expires_at > to_timestamp($3 / 1000.0))
             or (
               last_valid_block_height is not null
               and ($4::bigint is null or last_valid_block_height >= $4::bigint)
             )
           )
         returning intent_id, reservation_id, tx_hash, wallet, assets, max_spend, max_fees,
           min_out, output_mint, destination, alt_pins, programs, expires_at, entry_deadline,
           entry_due, signature`,
        [intentId, txHash, at, currentBlockHeight],
      );
      const row = result.rows[0];
      return row ? fromAuthorizationRow(row) : null;
    },
    async entryNotDue(intentId, txHash, at) {
      const result = await pool.query(
        `select 1 from risk_authorization
         where intent_id = $1 and tx_hash = $2 and consumed_at is null and invalidated_at is null
           and entry_due is not null and entry_due > to_timestamp($3 / 1000.0)`,
        [intentId, txHash, at],
      );
      return (result.rowCount ?? 0) > 0;
    },
    async entryDeadlinePassed(intentId, txHash, at) {
      const result = await pool.query(
        `select 1 from risk_authorization
         where intent_id = $1 and tx_hash = $2 and consumed_at is null and invalidated_at is null
           and entry_deadline is not null and entry_deadline < to_timestamp($3 / 1000.0)`,
        [intentId, txHash, at],
      );
      return (result.rowCount ?? 0) > 0;
    },
    async replay(intentId, txHash) {
      const result = await pool.query<AuthorizationRow>(
        `select intent_id, reservation_id, tx_hash, wallet, assets, max_spend, max_fees,
           min_out, output_mint, destination, alt_pins, programs, expires_at, entry_deadline,
           entry_due, signature
         from risk_authorization
         where intent_id = $1 and tx_hash = $2 and consumed_at is not null and invalidated_at is null`,
        [intentId, txHash],
      );
      const row = result.rows[0];
      return row ? fromAuthorizationRow(row) : null;
    },
    async cancel(intentId) {
      const result = await pool.query(
        `update risk_authorization
         set invalidated_at = now(), signer_status = 'cancelled'
         where intent_id = $1 and consumed_at is null and invalidated_at is null and signature is null
         returning intent_id`,
        [intentId],
      );
      return (result.rowCount ?? 0) > 0;
    },
    async recordSignature(intentId, txHash, signature) {
      const client = await pool.connect();
      try {
        await client.query("begin");
        const result = await client.query(
          `update risk_authorization
           set signature = $3, signer_status = 'signed'
           where intent_id = $1 and tx_hash = $2 and consumed_at is not null
             and invalidated_at is null and (signature is null or signature = $3)
           returning intent_id`,
          [intentId, txHash, signature],
        );
        if ((result.rowCount ?? 0) === 0) {
          await client.query("rollback");
          return false;
        }
        // Bind the leg only when it matches the signed message: fee payer, sold mint,
        // and sold quantity. Those columns were taken from the message at authorization.
        await client.query(
          `update risk_authorization a set
             bound_position = leg.position_id,
             bound_leg = leg.id,
             bound_quantity = a.max_spend,
             bound_mint = split_part(a.assets, ',', 1),
             bound_domain = x.execution_domain,
             bound_account = a.wallet
           from exit_leg leg
           join risk_reservation r on r.id = leg.position_id
           join risk_reservation x on x.purpose = 'exit'
           where a.intent_id = $1 and leg.id = a.intent_id and a.signature = $2
             and x.id = a.reservation_id
             and leg.quantity = a.max_spend
             and leg.mint = split_part(a.assets, ',', 1)
             and r.account = a.wallet
             and r.mint = split_part(a.assets, ',', 1)
             and a.output_mint = 'So11111111111111111111111111111111111111112'`,
          [intentId, signature],
        );
        await client.query("commit");
        return true;
      } catch (error) {
        await client.query("rollback");
        throw error;
      } finally {
        client.release();
      }
    },
    async refuse(input) {
      if (input.disposition !== "refused") return false;
      const result = await pool.query(
        `update risk_authorization
         set invalidated_at = now(), signer_status = 'refused'
         where intent_id = $1 and tx_hash = $2
           and consumed_at is null and invalidated_at is null and signature is null
           and coalesce(signer_status, 'none') not in ('signed', 'unknown', 'signing_unknown')
         returning intent_id`,
        [input.intentId, input.txHash],
      );
      return (result.rowCount ?? 0) > 0;
    },
    async noteSigner(input) {
      const result = await pool.query(
        `update risk_authorization
         set signer_status = $2,
             signature = $3,
             last_valid_block_height = $4,
             invalidated_at = case
               when $2 = 'refused' and $3::text is null then now()
               else invalidated_at
             end
         where intent_id = $1 and consumed_at is null and invalidated_at is null
         returning intent_id`,
        [input.intentId, input.signer, input.signature, input.lastValidBlockHeight],
      );
      return (result.rowCount ?? 0) > 0;
    },
    async outstandingFeeLamports(wallet, exceptIntentId) {
      const result = await pool.query<{ total: string }>(
        `select coalesce(sum(fee_commit_lamports), 0)::text as total
         from risk_authorization a
         where a.wallet = $1
           and a.invalidated_at is null
           and a.fee_commit_lamports is not null
           and ($2 = '' or a.intent_id <> $2)
           and not exists (
             select 1 from receipt_fee_revision r
             where r.intent_id = a.intent_id and r.signature = a.signature
               and r.outcome in ('confirmed', 'failed')
           )
           -- A simulated holding's entry was never broadcast, so its fee is not outstanding.
           and exists (
             select 1 from risk_reservation r
             where r.id = a.intent_id and r.purpose <> 'simulated_holding'
           )`,
        [wallet, exceptIntentId],
      );
      return Number(result.rows[0]?.total ?? "0");
    },
    async recordFeeObservation(input) {
      await pool.query(
        `update risk_authorization
         set fee_slot = $2, fee_observed_at = to_timestamp($3 / 1000.0), fee_commit_lamports = $4
         where intent_id = $1`,
        [input.intentId, input.slot, input.observedAt, input.commitLamports],
      );
    },
    async feeCommitment(intentId) {
      const result = await pool.query<{ wallet: string; commit: string | null }>(
        `select wallet, fee_commit_lamports::text as commit
         from risk_authorization where intent_id = $1`,
        [intentId],
      );
      const row = result.rows[0];
      if (!row || row.commit === null) return null;
      return { wallet: row.wallet, commitLamports: Number(row.commit) };
    },
    configuredDomain() {
      return executionDomain;
    },
    configuredCluster() {
      return cluster;
    },
    configuredAccount() {
      return account;
    },
    async qualificationFor(runId) {
      const result = await pool.query<{ mint: string; policy_version: string }>(
        `select mint, policy_version from qualification where run_id = $1 and chain = $2`,
        [runId, cluster],
      );
      const row = result.rows[0];
      if (!row) return null;
      if (row.policy_version !== "2026-11-28.3") return { mint: "", policy: "" };
      return { mint: row.mint, policy: row.policy_version };
    },
  };
}

export async function startAuthorizer(input: {
  port?: number;
  token: string;
  store: AuthorizationStore;
  now?: () => number;
  resolver?: LookupTableResolver;
  slot?: number;
  /** When set, the authorizer reads the fee payer's balance itself. A request cannot say ready. */
  feeFunding?: FeeFundingRpc;
}): Promise<{ url: string; close: () => Promise<void> }> {
  if (!input.token) throw new Error("authorizer token is required");
  const now = input.now ?? Date.now;
  const server = createServer(async (request, response) => {
    try {
      await handleAuthorizer(
        request,
        response,
        input.token,
        input.store,
        now,
        input.resolver,
        input.slot,
        input.feeFunding,
      );
    } catch {
      json(response, 500, { ok: false, reason: "unavailable" });
    }
  });
  await listenLocal(server, input.port ?? 0);
  return bound(server);
}

/**
 * The authorizer's own balance read. Executor fields such as `ready` are not consulted.
 * The required amount is this authorization's fee commitment plus other open commitments
 * for the same fee payer.
 */
async function assessFeeFunding(
  feeFunding: FeeFundingRpc,
  store: AuthorizationStore,
  wallet: string,
  exceptIntentId: string,
  at: number,
): Promise<
  | { ok: true; slot: number; observedAt: number; commitLamports: number }
  | { ok: false; reason: string }
> {
  let balance: { lamports: number; slot: number } | null;
  try {
    balance = (await feeFunding.getBalance?.(wallet)) ?? null;
  } catch {
    balance = null;
  }
  if (!balance) return { ok: false, reason: "fee_funding_unknown" };
  const observedAt = at;
  if (!Number.isSafeInteger(balance.slot) || balance.slot < 0) {
    return { ok: false, reason: "fee_funding_unknown" };
  }
  const outstanding = (await store.outstandingFeeLamports?.(wallet, exceptIntentId)) ?? 0;
  const commitLamports = LIVE_FEE_RESERVE_LAMPORTS;
  if (balance.lamports < commitLamports + outstanding) {
    return { ok: false, reason: "fee_funding_shortfall" };
  }
  return { ok: true, slot: balance.slot, observedAt, commitLamports };
}

async function handleAuthorizer(
  request: IncomingMessage,
  response: ServerResponse,
  token: string,
  store: AuthorizationStore,
  now: () => number,
  resolver: LookupTableResolver | undefined,
  slot: number | undefined,
  feeFunding: FeeFundingRpc | undefined,
): Promise<void> {
  if (!authorized(request, token)) {
    json(response, 401, { ok: false, reason: "unauthorized" });
    return;
  }
  const url = new URL(request.url ?? "/", "http://127.0.0.1");
  const routes = ["/authorize", "/consume", "/refuse", "/cancel", "/signature"];
  if (request.method !== "POST" || !routes.includes(url.pathname)) {
    json(response, 404, { ok: false, reason: "not_found" });
    return;
  }
  const body = await readBody(request);
  if (body === null) {
    json(response, 400, { ok: false, reason: "body" });
    return;
  }
  let parsed: {
    intentId?: string;
    mint?: string;
    purpose?: "entry" | "exit" | "reconciliation";
    txMessageBase64?: string;
    wallet?: string;
    txHash?: string;
    reservationUsd?: number;
    replay?: boolean;
    signature?: string;
    disposition?: string;
    entryDeadline?: number | null;
    /** Ignored. Readiness is the authorizer's own balance read. */
    ready?: boolean;
    /** Ignored as a choice of domain. Compared with this authorizer's domain when set. */
    configuredDomain?: string;
    configuredCluster?: string;
    configuredAccount?: string;
    /** Ignored. The domain is the authorizer process configuration. */
    executionDomain?: string;
  };
  try {
    parsed = JSON.parse(body) as typeof parsed;
  } catch {
    json(response, 400, { ok: false, reason: "body" });
    return;
  }
  if (url.pathname === "/consume") {
    if (!parsed.intentId || !parsed.txHash) {
      json(response, 400, { ok: false, reason: "body" });
      return;
    }
    if (feeFunding && parsed.replay !== true) {
      const commitment = await store.feeCommitment?.(parsed.intentId);
      if (commitment && commitment.commitLamports > 0) {
        // Same requirement as at authorization: this grant's own commitment plus the other open
        // commitments for the payer. Counting this grant among the "others" would ask twice.
        const again = await assessFeeFunding(
          feeFunding,
          store,
          commitment.wallet,
          parsed.intentId,
          now(),
        );
        if (!again.ok) {
          json(response, 200, { ok: false, reason: again.reason });
          return;
        }
      }
    }
    json(
      response,
      200,
      await consumeAuthorization(store, {
        intentId: parsed.intentId,
        txHash: parsed.txHash,
        at: now(),
        replay: parsed.replay === true,
      }),
    );
    return;
  }
  if (url.pathname === "/refuse" || url.pathname === "/cancel") {
    if (!parsed.intentId) {
      json(response, 400, { ok: false, reason: "body" });
      return;
    }
    if (url.pathname === "/refuse") {
      if (parsed.disposition !== "refused" || !parsed.txHash) {
        json(response, 400, { ok: false, reason: "disposition" });
        return;
      }
      json(response, 200, {
        ok: await store.refuse({
          intentId: parsed.intentId,
          txHash: parsed.txHash,
          disposition: "refused",
        }),
      });
      return;
    }
    const won = await store.cancel(parsed.intentId);
    json(response, 200, { ok: won });
    return;
  }
  if (url.pathname === "/signature") {
    if (!parsed.intentId || !parsed.txHash || !parsed.signature) {
      json(response, 400, { ok: false, reason: "body" });
      return;
    }
    json(response, 200, {
      ok: await store.recordSignature(parsed.intentId, parsed.txHash, parsed.signature),
    });
    return;
  }
  if (
    !parsed.intentId ||
    !parsed.mint ||
    !parsed.purpose ||
    !parsed.txMessageBase64 ||
    !parsed.wallet
  ) {
    json(response, 400, { ok: false, reason: "body" });
    return;
  }
  const serverDomain = store.configuredDomain();
  const serverCluster = store.configuredCluster();
  if (parsed.configuredDomain && parsed.configuredDomain !== serverDomain) {
    json(response, 200, { ok: false, reason: "domain_mismatch", executionDomain: serverDomain });
    return;
  }
  if (parsed.configuredCluster && parsed.configuredCluster !== serverCluster) {
    json(response, 200, { ok: false, reason: "cluster_mismatch", executionDomain: serverDomain });
    return;
  }
  const serverAccount = store.configuredAccount?.() ?? null;
  if (
    (parsed.configuredAccount && parsed.wallet && parsed.configuredAccount !== parsed.wallet) ||
    (serverAccount !== null && parsed.wallet !== serverAccount)
  ) {
    json(response, 200, { ok: false, reason: "account_mismatch", executionDomain: serverDomain });
    return;
  }
  if (parsed.purpose === "entry" && parsed.intentId && parsed.mint) {
    const qualification = await store.qualificationFor?.(parsed.intentId);
    if (qualification && (qualification.mint !== parsed.mint || qualification.policy === "")) {
      json(response, 200, {
        ok: false,
        reason: "qualification_mismatch",
        executionDomain: serverDomain,
      });
      return;
    }
  }
  const txMessage = Buffer.from(parsed.txMessageBase64, "base64");
  const at = now();
  let feeRecord: { slot: number; observedAt: number; commitLamports: number } | null = null;
  if (feeFunding && (parsed.purpose === "entry" || parsed.purpose === "exit")) {
    const decision = await assessFeeFunding(feeFunding, store, parsed.wallet, parsed.intentId, at);
    if (!decision.ok) {
      json(response, 200, { ok: false, reason: decision.reason });
      return;
    }
    feeRecord = decision;
  }
  const issued = await authorizeIntent(store, {
    intentId: parsed.intentId,
    mint: parsed.mint,
    purpose: parsed.purpose,
    txMessage,
    wallet: parsed.wallet,
    at,
    reservationUsd:
      parsed.reservationUsd ??
      (parsed.purpose === "entry" ? PRIMARY_ALLOCATION_MICRO_USD / 1_000_000 : 0),
    resolver,
    slot,
  });
  if (issued.ok && feeRecord) {
    await store.recordFeeObservation?.({
      intentId: parsed.intentId,
      slot: feeRecord.slot,
      observedAt: feeRecord.observedAt,
      commitLamports: feeRecord.commitLamports,
    });
  }
  json(response, 200, issued.ok ? { ...issued, executionDomain: serverDomain } : issued);
}

function authorized(request: IncomingMessage, token: string): boolean {
  const header = request.headers.authorization;
  if (typeof header !== "string" || !header.startsWith("Bearer ")) return false;
  const got = Buffer.from(header.slice("Bearer ".length));
  const want = Buffer.from(token);
  return got.length === want.length && timingSafeEqual(got, want);
}

function readBody(request: IncomingMessage): Promise<string | null> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    request.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > 65_536) {
        resolve(null);
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    request.on("error", reject);
  });
}

function json(response: ServerResponse, status: number, body: unknown): void {
  if (response.writableEnded) return;
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
}

function listenLocal(server: ReturnType<typeof createServer>, port: number): Promise<void> {
  return new Promise((resolve) => {
    server.listen(port, "127.0.0.1", () => resolve());
  });
}

function bound(server: ReturnType<typeof createServer>): {
  url: string;
  close: () => Promise<void>;
} {
  const address = server.address();
  const port = address && typeof address === "object" ? address.port : 0;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}
