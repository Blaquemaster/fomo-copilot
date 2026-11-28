import { createHash } from "node:crypto";

import { decodeBase58, encodeBase58 } from "../ingest/base58.js";

/**
 * Decodes a Solana transaction message. Address-lookup accounts are rejected
 * because the signer would not see every referenced account.
 * A program whose data layout is not decoded here is rejected.
 */

export const COMPUTE_BUDGET_PROGRAM = "ComputeBudget111111111111111111111111111111";
export const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
export const SYSTEM_PROGRAM = "11111111111111111111111111111111";
export const ASSOCIATED_TOKEN_PROGRAM = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";

const DECODABLE_PROGRAMS = new Set([
  COMPUTE_BUDGET_PROGRAM,
  TOKEN_PROGRAM,
  SYSTEM_PROGRAM,
  ASSOCIATED_TOKEN_PROGRAM,
]);

export interface DecodedInstruction {
  programId: string;
  accounts: readonly string[];
  destination: string | null;
  amount: number | null;
  computeUnitLimit: number | null;
  computeUnitPrice: number | null;
}

export interface DecodedMessage {
  version: "legacy" | "v0";
  feePayer: string;
  accountKeys: readonly string[];
  instructions: readonly DecodedInstruction[];
  spend: number;
  feeLamports: number;
}

export function hashMessage(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** Stable 32-byte account for a label. It is not a funded address. */
export function accountFromLabel(label: string): Uint8Array {
  return createHash("sha256").update(`fomo-account:${label}`).digest();
}

export function buildTokenTransferMessage(input: {
  feePayer: Uint8Array;
  source: Uint8Array;
  destination: Uint8Array;
  amount: number;
  computeUnitLimit: number;
  computeUnitPrice: number;
}): Uint8Array {
  const tokenProgram = decodeBase58(TOKEN_PROGRAM);
  const computeProgram = decodeBase58(COMPUTE_BUDGET_PROGRAM);
  if (
    input.feePayer.length !== 32 ||
    input.source.length !== 32 ||
    input.destination.length !== 32 ||
    tokenProgram.length !== 32 ||
    computeProgram.length !== 32
  ) {
    throw new Error("account_length");
  }
  const limit = new Uint8Array(5);
  limit[0] = 2;
  new DataView(limit.buffer).setUint32(1, input.computeUnitLimit, true);
  const price = new Uint8Array(9);
  price[0] = 3;
  new DataView(price.buffer).setBigUint64(1, BigInt(input.computeUnitPrice), true);
  const transfer = new Uint8Array(9);
  transfer[0] = 3;
  new DataView(transfer.buffer).setBigUint64(1, BigInt(input.amount), true);
  return encodeLegacyMessage({
    feePayer: input.feePayer,
    writable: [input.source, input.destination],
    readonlyUnsigned: [tokenProgram, computeProgram],
    recentBlockhash: new Uint8Array(32),
    instructions: [
      { programIndex: 4, accounts: [], data: limit },
      { programIndex: 4, accounts: [], data: price },
      { programIndex: 3, accounts: [1, 2, 0], data: transfer },
    ],
  });
}

/** A one-instruction message used to prove an unknown layout is rejected. */
export function buildProbeMessage(program: Uint8Array, data: Uint8Array): Uint8Array {
  const feePayer = new Uint8Array(32);
  feePayer[0] = 1;
  return encodeLegacyMessage({
    feePayer,
    writable: [],
    readonlyUnsigned: [program],
    recentBlockhash: new Uint8Array(32),
    instructions: [{ programIndex: 1, accounts: [], data }],
  });
}

export function decodeTransactionMessage(
  bytes: Uint8Array,
): { ok: true; message: DecodedMessage } | { ok: false; reason: string } {
  let offset = 0;
  let version: DecodedMessage["version"] = "legacy";
  const first = bytes[0];
  if (first !== undefined && (first & 0x80) !== 0) {
    const messageVersion = first & 0x7f;
    if (messageVersion !== 0) return { ok: false, reason: "unsupported_version" };
    version = "v0";
    offset = 1;
  }
  if (offset + 3 > bytes.length) return { ok: false, reason: "truncated_message" };
  const requiredSignatures = bytes[offset] ?? 0;
  const readonlySigned = bytes[offset + 1] ?? 0;
  const readonlyUnsigned = bytes[offset + 2] ?? 0;
  offset += 3;
  if (requiredSignatures < 1) return { ok: false, reason: "fee_payer_missing" };
  const keys = readCompact(bytes, offset);
  if (!keys) return { ok: false, reason: "truncated_message" };
  offset = keys.next;
  if (keys.value > 64) return { ok: false, reason: "too_many_accounts" };
  const accountKeys: string[] = [];
  for (let index = 0; index < keys.value; index += 1) {
    const raw = bytes.subarray(offset, offset + 32);
    if (raw.length !== 32) return { ok: false, reason: "truncated_message" };
    accountKeys.push(encodeBase58(raw));
    offset += 32;
  }
  if (readonlySigned + readonlyUnsigned > accountKeys.length) {
    return { ok: false, reason: "account_header" };
  }
  if (offset + 32 > bytes.length) return { ok: false, reason: "truncated_message" };
  offset += 32;
  const instructions = readCompact(bytes, offset);
  if (!instructions) return { ok: false, reason: "truncated_message" };
  offset = instructions.next;
  const decoded: DecodedInstruction[] = [];
  for (let index = 0; index < instructions.value; index += 1) {
    const programIndex = bytes[offset];
    if (programIndex === undefined || programIndex >= accountKeys.length) {
      return { ok: false, reason: "program_index" };
    }
    offset += 1;
    const accounts = readCompact(bytes, offset);
    if (!accounts) return { ok: false, reason: "truncated_message" };
    offset = accounts.next;
    const accountIndexes = [...bytes.subarray(offset, offset + accounts.value)];
    if (accountIndexes.length !== accounts.value) return { ok: false, reason: "truncated_message" };
    offset += accounts.value;
    const dataLength = readCompact(bytes, offset);
    if (!dataLength) return { ok: false, reason: "truncated_message" };
    offset = dataLength.next;
    const data = bytes.subarray(offset, offset + dataLength.value);
    if (data.length !== dataLength.value) return { ok: false, reason: "truncated_message" };
    offset += dataLength.value;
    const programId = accountKeys[programIndex] ?? "";
    const named = accountIndexes.map((item) => accountKeys[item] ?? "");
    if (named.some((item) => item.length === 0)) return { ok: false, reason: "account_index" };
    const instruction = decodeInstruction(programId, named, data);
    if (!instruction.ok) return instruction;
    decoded.push(instruction.instruction);
  }
  if (version === "v0") {
    const lookups = readCompact(bytes, offset);
    if (!lookups) return { ok: false, reason: "truncated_message" };
    if (lookups.value !== 0) return { ok: false, reason: "unsupported_address_lookup" };
    offset = lookups.next;
  }
  if (offset !== bytes.length) return { ok: false, reason: "trailing_bytes" };
  const feePayer = accountKeys[0];
  if (!feePayer) return { ok: false, reason: "fee_payer_missing" };
  const limits = decoded.filter((item) => item.computeUnitLimit !== null);
  const prices = decoded.filter((item) => item.computeUnitPrice !== null);
  if (limits.length > 1 || prices.length > 1) return { ok: false, reason: "fee_ambiguous" };
  if (limits.length !== prices.length) return { ok: false, reason: "fee_incomplete" };
  let feeLamports = 0;
  if (limits.length === 1 && prices.length === 1) {
    const limit = limits[0]?.computeUnitLimit ?? 0;
    const price = prices[0]?.computeUnitPrice ?? 0;
    const product = limit * price;
    if (!Number.isSafeInteger(product)) return { ok: false, reason: "fee_unreadable" };
    feeLamports = Math.ceil(product / 1_000_000);
  }
  const spend = decoded.reduce((sum, item) => sum + (item.amount ?? 0), 0);
  return {
    ok: true,
    message: { version, feePayer, accountKeys, instructions: decoded, spend, feeLamports },
  };
}

export function reviewDecodedMessage(input: {
  message: DecodedMessage;
  wallet: string;
  assets: readonly string[];
  maxSpend: number;
  maxFees: number;
}): { ok: true } | { ok: false; reason: string } {
  if (input.message.feePayer !== input.wallet) return { ok: false, reason: "wallet_mismatch" };
  if (input.message.instructions.length === 0) return { ok: false, reason: "empty_message" };
  const allowed = new Set([input.wallet, ...input.assets, ...DECODABLE_PROGRAMS]);
  for (const account of input.message.accountKeys) {
    if (!allowed.has(account)) return { ok: false, reason: "account_not_allowed" };
  }
  for (const instruction of input.message.instructions) {
    if (instruction.destination !== null && !allowed.has(instruction.destination)) {
      return { ok: false, reason: "destination_not_allowed" };
    }
  }
  if (input.message.spend > input.maxSpend) return { ok: false, reason: "above_max_spend" };
  if (input.message.feeLamports > input.maxFees) return { ok: false, reason: "above_max_fees" };
  return { ok: true };
}

function encodeLegacyMessage(input: {
  feePayer: Uint8Array;
  writable: readonly Uint8Array[];
  readonlyUnsigned: readonly Uint8Array[];
  recentBlockhash: Uint8Array;
  instructions: readonly { programIndex: number; accounts: readonly number[]; data: Uint8Array }[];
}): Uint8Array {
  const keys = [input.feePayer, ...input.writable, ...input.readonlyUnsigned];
  const body: number[] = [1, 0, input.readonlyUnsigned.length, ...encodeCompact(keys.length)];
  for (const key of keys) body.push(...key);
  body.push(...input.recentBlockhash);
  body.push(...encodeCompact(input.instructions.length));
  for (const instruction of input.instructions) {
    body.push(instruction.programIndex, ...encodeCompact(instruction.accounts.length));
    body.push(
      ...instruction.accounts,
      ...encodeCompact(instruction.data.length),
      ...instruction.data,
    );
  }
  return Uint8Array.from(body);
}

function decodeInstruction(
  programId: string,
  accounts: readonly string[],
  data: Uint8Array,
): { ok: true; instruction: DecodedInstruction } | { ok: false; reason: string } {
  if (!DECODABLE_PROGRAMS.has(programId)) return { ok: false, reason: "unsupported_instruction" };
  const base = {
    programId,
    accounts,
    destination: null,
    amount: null,
    computeUnitLimit: null,
    computeUnitPrice: null,
  };
  if (programId === COMPUTE_BUDGET_PROGRAM) {
    if (data[0] === 2 && data.length === 5) {
      return {
        ok: true,
        instruction: {
          ...base,
          computeUnitLimit: new DataView(data.buffer, data.byteOffset + 1, 4).getUint32(0, true),
        },
      };
    }
    if (data[0] === 3 && data.length === 9) {
      const price = readU64(data, 1);
      if (price === null) return { ok: false, reason: "fee_unreadable" };
      return { ok: true, instruction: { ...base, computeUnitPrice: price } };
    }
    return { ok: false, reason: "unsupported_instruction" };
  }
  if (programId === TOKEN_PROGRAM) {
    if ((data[0] === 3 || data[0] === 12) && data.length >= 9 && accounts.length >= 3) {
      const amount = readU64(data, 1);
      if (amount === null) return { ok: false, reason: "amount_unreadable" };
      const destination = data[0] === 12 ? accounts[2] : accounts[1];
      if (!destination) return { ok: false, reason: "destination_missing" };
      return { ok: true, instruction: { ...base, destination, amount } };
    }
    return { ok: false, reason: "unsupported_instruction" };
  }
  if (programId === SYSTEM_PROGRAM) {
    if (
      data.length === 12 &&
      new DataView(data.buffer, data.byteOffset, 4).getUint32(0, true) === 2
    ) {
      const amount = readU64(data, 4);
      if (amount === null) return { ok: false, reason: "amount_unreadable" };
      const destination = accounts[1];
      if (!destination) return { ok: false, reason: "destination_missing" };
      return { ok: true, instruction: { ...base, destination, amount } };
    }
    return { ok: false, reason: "unsupported_instruction" };
  }
  if (data.length === 0 || (data.length === 1 && (data[0] === 0 || data[0] === 1))) {
    return { ok: true, instruction: base };
  }
  return { ok: false, reason: "unsupported_instruction" };
}

function readCompact(bytes: Uint8Array, offset: number): { value: number; next: number } | null {
  let value = 0;
  let shift = 0;
  let cursor = offset;
  for (let i = 0; i < 3; i += 1) {
    const byte = bytes[cursor];
    if (byte === undefined) return null;
    cursor += 1;
    value += (byte & 0x7f) * 2 ** shift;
    if ((byte & 0x80) === 0) {
      if (value > 65_535) return null;
      return { value, next: cursor };
    }
    shift += 7;
  }
  return null;
}

function encodeCompact(value: number): number[] {
  const out: number[] = [];
  let rest = value;
  while (true) {
    const elem = rest & 0x7f;
    rest >>= 7;
    if (rest === 0) {
      out.push(elem);
      break;
    }
    out.push(elem | 0x80);
  }
  return out;
}

function readU64(data: Uint8Array, offset: number): number | null {
  if (offset + 8 > data.length) return null;
  const value = new DataView(data.buffer, data.byteOffset + offset, 8).getBigUint64(0, true);
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  return Number(value);
}
