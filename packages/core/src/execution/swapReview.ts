import { decodeBase58, encodeBase58 } from "../ingest/base58.js";
import { parseEnvelope, resolveAccountKeys, type LookupTableResolver } from "./envelope.js";
import { hashMessage } from "./message.js";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  WSOL_MINT,
  matchingTokenAccount,
  tokenAccountFor,
} from "./pda.js";

export const JUPITER_PROGRAM = "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4";
export const JUPITER_EVENT_AUTHORITY = "D8cy77BBepLMngZx6ZukaTff5hCt1HrWyKk3Hnd9oitf";
export const COMPUTE_BUDGET_PROGRAM = "ComputeBudget111111111111111111111111111111";
export const SYSTEM_PROGRAM = "11111111111111111111111111111111";
export const MEMO_PROGRAM = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr";

const ROUTE_DISC = Uint8Array.of(229, 23, 203, 151, 122, 227, 173, 42);
const ROUTE_V2_DISC = Uint8Array.of(187, 100, 250, 204, 49, 196, 175, 20);

const OUTER_PROGRAMS = new Set([
  COMPUTE_BUDGET_PROGRAM,
  SYSTEM_PROGRAM,
  TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
  ASSOCIATED_TOKEN_PROGRAM_ID,
  JUPITER_PROGRAM,
  MEMO_PROGRAM,
]);

const AMM_PROGRAMS = new Set([
  "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P",
  "pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA",
  "675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8",
  "CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK",
  "CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C",
  "whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc",
  "LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo",
]);

export interface SwapTerms {
  wallet: string;
  inputMint: string;
  outputMint: string;
  inAmount: number;
  quotedOut: number;
  slippageBps: number;
  minOut: number;
  source: string;
  destination: string;
  feeLamports: number;
  programs: readonly string[];
  amms: readonly string[];
  altPins: readonly string[];
  txHash: string;
}

export async function reviewSwapMessage(
  bytes: Uint8Array,
  resolver: LookupTableResolver,
  slot: number,
): Promise<{ ok: true; terms: SwapTerms } | { ok: false; reason: string }> {
  const parsed = parseEnvelope(bytes);
  if (!parsed.ok) return parsed;
  const resolved = await resolveAccountKeys(parsed.envelope, resolver, slot);
  if (!resolved.ok) return resolved;
  const keys = resolved.keys;
  const wallet = keys[0];
  if (!wallet) return { ok: false, reason: "fee_payer_missing" };
  let feeLamports = parsed.envelope.priorityFeeLamports;
  let route: ReturnType<typeof readRoute> = null;
  const programs = new Set<string>();
  for (const instruction of parsed.envelope.instructions) {
    const program = keys[instruction.programIndex];
    if (!program) return { ok: false, reason: "program_index" };
    if (!OUTER_PROGRAMS.has(program)) return { ok: false, reason: "program_not_allowed" };
    programs.add(program);
    const accounts = instruction.accountIndexes.map((index) => keys[index] ?? "");
    if (accounts.some((account) => account.length === 0))
      return { ok: false, reason: "account_index" };
    if (program === JUPITER_PROGRAM) {
      if (route) return { ok: false, reason: "multiple_routes" };
      route = readRoute(accounts, instruction.data);
      if (!route) return { ok: false, reason: "unsupported_route" };
      if (route.wallet !== wallet) return { ok: false, reason: "wallet_mismatch" };
    } else if (program === COMPUTE_BUDGET_PROGRAM && parsed.envelope.version !== "v1") {
      const fee = computeBudgetFee(instruction.data, feeLamports);
      if (!fee.ok) return fee;
      feeLamports = fee.feeLamports;
    } else {
      const checked = reviewOuterInstruction(program, accounts, instruction.data, wallet);
      if (!checked.ok) return checked;
    }
  }
  if (!route) return { ok: false, reason: "route_missing" };
  if (!matchingTokenAccount(wallet, route.outputMint, route.destination)) {
    return { ok: false, reason: "destination_not_owned" };
  }
  if (!matchingTokenAccount(wallet, route.inputMint, route.source)) {
    return { ok: false, reason: "source_not_owned" };
  }
  const amms = keys.filter((key) => AMM_PROGRAMS.has(key));
  return {
    ok: true,
    terms: {
      wallet,
      inputMint: route.inputMint,
      outputMint: route.outputMint,
      inAmount: route.inAmount,
      quotedOut: route.quotedOut,
      slippageBps: route.slippageBps,
      minOut: minOut(route.quotedOut, route.slippageBps),
      source: route.source,
      destination: route.destination,
      feeLamports,
      programs: [...programs].sort(),
      amms: [...new Set(amms)].sort(),
      altPins: resolved.altPins,
      txHash: hashMessage(parsed.envelope.message),
    },
  };
}

export function buildDryRunSwap(input: {
  wallet: Uint8Array;
  inputMint: Uint8Array;
  outputMint: Uint8Array;
  inputTokenProgram: Uint8Array;
  outputTokenProgram: Uint8Array;
  inAmount: number;
  quotedOut: number;
  slippageBps: number;
  side: "buy" | "sell";
}): Uint8Array {
  const wallet = encodeBase58(input.wallet);
  const inputMint = encodeBase58(input.inputMint);
  const outputMint = encodeBase58(input.outputMint);
  const source = tokenAccountFor(wallet, inputMint, encodeBase58(input.inputTokenProgram));
  const destination = tokenAccountFor(wallet, outputMint, encodeBase58(input.outputTokenProgram));
  if (!source || !destination) throw new Error("token account");
  const keys = [
    input.wallet,
    must32(source),
    must32(destination),
    input.inputMint,
    input.outputMint,
    input.inputTokenProgram,
    input.outputTokenProgram,
    must32(JUPITER_PROGRAM),
    must32(JUPITER_EVENT_AUTHORITY),
  ];
  const data = routeV2Data(input.inAmount, input.quotedOut, input.slippageBps);
  return encodeV1({
    keys,
    programIndex: 7,
    accountIndexes: [0, 1, 2, 3, 4, 5, 6, 7, 8],
    data,
    priorityFeeLamports: 1,
  });
}

function readRoute(
  accounts: readonly string[],
  data: Uint8Array,
): {
  wallet: string;
  source: string;
  destination: string;
  inputMint: string;
  outputMint: string;
  inAmount: number;
  quotedOut: number;
  slippageBps: number;
} | null {
  if (startsWith(data, ROUTE_V2_DISC)) return readRouteV2(accounts, data);
  if (startsWith(data, ROUTE_DISC)) return readRouteV1(accounts, data);
  return null;
}

function readRouteV2(accounts: readonly string[], data: Uint8Array) {
  if (accounts.length < 5 || data.length < 8 + 19) return null;
  const amounts = readAmounts(data, 8);
  if (!amounts) return null;
  const wallet = accounts[0];
  const source = accounts[1];
  const destination = accounts[2];
  const inputMint = accounts[3];
  const outputMint = accounts[4];
  if (!wallet || !source || !destination || !inputMint || !outputMint) return null;
  return { wallet, source, destination, inputMint, outputMint, ...amounts };
}

function readRouteV1(accounts: readonly string[], data: Uint8Array) {
  if (accounts.length < 8) return null;
  const count = readU32(data, 8);
  if (count === null || count > 8) return null;
  const tail = 8 + 4 + count * 5;
  if (tail + 19 !== data.length) return null;
  const amounts = readAmounts(data, tail);
  if (!amounts) return null;
  const wallet = accounts[1];
  const source = accounts[2];
  const destination = accounts[3];
  const outputMint = accounts[5];
  if (!wallet || !source || !destination || !outputMint) return null;
  if (accounts[4] !== JUPITER_PROGRAM || accounts[7] !== JUPITER_EVENT_AUTHORITY) return null;
  const inputMint =
    mintForAccount(wallet, source, accounts) ??
    (matchingTokenAccount(wallet, WSOL_MINT, source) ? WSOL_MINT : null);
  if (!inputMint) return null;
  return { wallet, source, destination, inputMint, outputMint, ...amounts };
}

function mintForAccount(
  wallet: string,
  address: string,
  accounts: readonly string[],
): string | null {
  for (const account of accounts) {
    if (matchingTokenAccount(wallet, account, address)) return account;
  }
  if (matchingTokenAccount(wallet, WSOL_MINT, address)) return WSOL_MINT;
  return null;
}

function reviewOuterInstruction(
  program: string,
  accounts: readonly string[],
  data: Uint8Array,
  wallet: string,
): { ok: true } | { ok: false; reason: string } {
  if (program === MEMO_PROGRAM) {
    return accounts.length === 0 ? { ok: true } : { ok: false, reason: "memo_accounts" };
  }
  if (program === ASSOCIATED_TOKEN_PROGRAM_ID) {
    const owner = accounts[2];
    const created = accounts[1];
    const mint = accounts[3];
    if (!owner || !created || !mint) return { ok: false, reason: "associated_account" };
    if (owner !== wallet) return { ok: false, reason: "associated_owner" };
    if (!matchingTokenAccount(wallet, mint, created))
      return { ok: false, reason: "associated_address" };
    return data.length === 0 || data[0] === 0 || data[0] === 1
      ? { ok: true }
      : { ok: false, reason: "unsupported_instruction" };
  }
  if (program === SYSTEM_PROGRAM) {
    if (data.length === 12 && readU32(data, 0) === 2) {
      const destination = accounts[1];
      if (!destination) return { ok: false, reason: "destination_missing" };
      if (destination !== wallet && !matchingTokenAccount(wallet, WSOL_MINT, destination)) {
        return { ok: false, reason: "third_party_transfer" };
      }
      return { ok: true };
    }
    return { ok: false, reason: "unsupported_instruction" };
  }
  if (program === TOKEN_PROGRAM_ID || program === TOKEN_2022_PROGRAM_ID) {
    const kind = data[0];
    if (kind === 17) {
      const account = accounts[0];
      if (!account || !matchingTokenAccount(wallet, WSOL_MINT, account)) {
        return { ok: false, reason: "third_party_transfer" };
      }
      return { ok: true };
    }
    if (kind === 9) {
      const destination = accounts[1];
      if (destination !== wallet) return { ok: false, reason: "third_party_close" };
      return { ok: true };
    }
    if (kind === 3 || kind === 12 || kind === 4 || kind === 13) {
      return { ok: false, reason: "third_party_transfer" };
    }
    return { ok: false, reason: "unsupported_instruction" };
  }
  if (program === COMPUTE_BUDGET_PROGRAM) return { ok: true };
  return { ok: false, reason: "program_not_allowed" };
}

function computeBudgetFee(
  data: Uint8Array,
  current: number,
): { ok: true; feeLamports: number } | { ok: false; reason: string } {
  if (data[0] === 2 && data.length === 5) return { ok: true, feeLamports: current };
  if (data[0] === 3 && data.length === 9) {
    const price = readU64(data, 1);
    if (price === null) return { ok: false, reason: "fee_unreadable" };
    const product = current === 0 ? price : current;
    return { ok: true, feeLamports: product };
  }
  return { ok: false, reason: "unsupported_instruction" };
}

function readAmounts(data: Uint8Array, offset: number) {
  const inAmount = readU64(data, offset);
  const quotedOut = readU64(data, offset + 8);
  const slippageBps = readU16(data, offset + 16);
  if (inAmount === null || quotedOut === null || slippageBps === null || slippageBps > 10_000)
    return null;
  return { inAmount, quotedOut, slippageBps };
}

function minOut(quotedOut: number, slippageBps: number): number {
  return Math.floor((quotedOut * (10_000 - slippageBps)) / 10_000);
}

function routeV2Data(inAmount: number, quotedOut: number, slippageBps: number): Uint8Array {
  const data = new Uint8Array(8 + 8 + 8 + 2 + 1 + 14);
  data.set(ROUTE_V2_DISC, 0);
  writeU64(data, 8, inAmount);
  writeU64(data, 16, quotedOut);
  new DataView(data.buffer).setUint16(24, slippageBps, true);
  data.set(Uint8Array.of(0, 0, 0, 0, 1, 0, 0, 0, 0xbf, 1, 1, 0x10, 0x27, 0), 27);
  return data;
}

function encodeV1(input: {
  keys: Uint8Array[];
  programIndex: number;
  accountIndexes: number[];
  data: Uint8Array;
  priorityFeeLamports: number;
}): Uint8Array {
  const mask = 0b1111;
  const body: number[] = [0x81, 1, 0, input.keys.length - 1];
  body.push(mask & 0xff, (mask >> 8) & 0xff, (mask >> 16) & 0xff, (mask >> 24) & 0xff);
  body.push(...new Uint8Array(32));
  body.push(1, input.keys.length);
  for (const key of input.keys) body.push(...key);
  body.push(...u64(input.priorityFeeLamports), ...u32(200_000), ...u32(1_000_000));
  body.push(
    input.programIndex,
    input.accountIndexes.length,
    input.data.length & 0xff,
    (input.data.length >> 8) & 0xff,
  );
  body.push(...input.accountIndexes, ...input.data);
  return Uint8Array.from(body);
}

function startsWith(data: Uint8Array, prefix: Uint8Array): boolean {
  if (data.length < prefix.length) return false;
  return prefix.every((byte, index) => data[index] === byte);
}

function must32(value: string): Uint8Array {
  const bytes = decodeBase58(value);
  if (bytes.length !== 32) throw new Error("account");
  return bytes;
}

function readU16(bytes: Uint8Array, offset: number): number | null {
  if (offset + 2 > bytes.length) return null;
  return new DataView(bytes.buffer, bytes.byteOffset + offset, 2).getUint16(0, true);
}

function readU32(bytes: Uint8Array, offset: number): number | null {
  if (offset + 4 > bytes.length) return null;
  return new DataView(bytes.buffer, bytes.byteOffset + offset, 4).getUint32(0, true);
}

function readU64(bytes: Uint8Array, offset: number): number | null {
  if (offset + 8 > bytes.length) return null;
  const value = new DataView(bytes.buffer, bytes.byteOffset + offset, 8).getBigUint64(0, true);
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  return Number(value);
}

function writeU64(bytes: Uint8Array, offset: number, value: number): void {
  new DataView(bytes.buffer).setBigUint64(offset, BigInt(value), true);
}

function u32(value: number): number[] {
  return [value & 0xff, (value >> 8) & 0xff, (value >> 16) & 0xff, (value >> 24) & 0xff];
}

function u64(value: number): number[] {
  const out = u32(value);
  out.push(0, 0, 0, 0);
  return out;
}
